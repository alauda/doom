import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { expect, test } from '@rstest/core'

test('translate CLI writes recovered pages and reports each final failure rule', async () => {
  const httpFailures = [
    { page: 'Auth', status: 401, message: 'Invalid API key for account 429' },
    { page: 'Quota', status: 429, message: 'Concurrency limit exceeded' },
    { page: 'Upstream', status: 502, message: 'Bad Gateway' },
  ]
  const truncatedStreams = [
    { page: 'Bronze', model: 'local-test', recovered: true },
    { page: 'Cedar', model: 'local-judge', recovered: true },
    { page: 'Oak', model: 'local-test', recovered: false },
    { page: 'Pine', model: 'local-judge', recovered: false },
  ]
  const untaggedRefusals = [
    {
      page: 'WriterRefused',
      targetModel: 'local-test',
      message: 'Concurrency limit exceeded for user',
    },
    {
      page: 'JudgeRefused',
      targetModel: 'local-judge',
      message: '429 gateway_queue_full',
    },
  ]
  const cases = [
    ...httpFailures,
    ...truncatedStreams,
    ...untaggedRefusals,
    { page: 'Shared' },
  ]
  const requests = new Map<string, number>()
  const server = createServer(async (request, response) => {
    if (request.url === '/terms.yaml') {
      response.end('[]\n')
      return
    }
    if (request.url !== '/v1/chat/completions') {
      response.writeHead(404).end()
      return
    }
    request.setEncoding('utf8')
    let body = ''
    request.on('data', (chunk: string) => {
      body += chunk
    })
    await once(request, 'end')
    const sample = cases.find(({ page }) =>
      body.includes(`The ${page} sample is ready.`),
    )
    if (!sample) {
      response.writeHead(400).end()
      return
    }
    const parsed = JSON.parse(body) as { model: string }
    const key = [sample.page, parsed.model].join('/')
    const count = (requests.get(key) ?? 0) + 1
    requests.set(key, count)
    if ('status' in sample) {
      response.writeHead(sample.status, {
        'Content-Type': 'application/json',
        'Retry-After': '0',
      })
      response.end(JSON.stringify({ error: { message: sample.message } }))
      return
    }

    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    if ('targetModel' in sample && parsed.model === sample.targetModel) {
      const event = { error: { message: sample.message } }
      response.end(`data: ${JSON.stringify(event)}\n\n`)
      return
    }
    if (
      'model' in sample &&
      parsed.model === sample.model &&
      (count === 1 || !sample.recovered)
    ) {
      response.end('data: {"error":\n\n')
      return
    }
    if (sample.page === 'Shared' && count === 1) {
      response.end(
        'data: {"error":{"type":"server_error","message":"Temporary outage"}}\n\n',
      )
      return
    }
    const content =
      parsed.model === 'local-judge' ? '[]' : '# 指南\n\n示例已就绪。'
    const event = {
      choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }],
    }
    response.end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`)
  })
  const fixture = await mkdtemp(join(tmpdir(), 'doom-translate-cli-'))
  try {
    await mkdir(join(fixture, 'en'))
    await mkdir(join(fixture, 'zh'))
    for (const { page } of cases) {
      await writeFile(
        join(fixture, 'en', `${page}.md`),
        `# Guide\n\nThe ${page} sample is ready.\n`,
      )
    }
    const config = join(fixture, 'doom.config.yml')
    await writeFile(
      config,
      'lang: en\ntranslate:\n  requestsPerMinute: 1000\n  judge:\n    enabled: true\n',
    )

    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') {
      throw new Error('Expected a TCP listener')
    }
    const local = `http://127.0.0.1:${address.port}`
    const project = pathToFileURL(resolve('package.json')).href
    const preload = [
      "import { register } from 'node:module'",
      'const schedule = globalThis.setTimeout',
      // Keep the production retry counts and request ordering, without waiting
      // several minutes for the intentionally persistent gateway responses.
      "globalThis.setTimeout = (fn, ms, ...args) => schedule(fn, new Error().stack?.includes('/translate-backoff.ts:') ? 0 : ms, ...args)",
      `register('@swc-node/register/esm', ${JSON.stringify(project)})`,
    ].join('\n')
    const loader = `data:text/javascript,${encodeURIComponent(preload)}`
    const cli = resolve('packages/doom/src/cli/index.ts')
    const child = spawn(
      process.execPath,
      [
        '--import',
        loader,
        cli,
        '-c',
        config,
        'translate',
        fixture,
        '-s',
        'en',
        '-t',
        'zh',
        '-g',
        '*.md',
      ],
      {
        cwd: fixture,
        env: {
          ...process.env,
          SWC_NODE_PROJECT: resolve('tsconfig.json'),
          ALAUDA_OPENAI_API_KEY: 'test-key',
          ALAUDA_OPENAI_BASE_URL: `${local}/v1`,
          ALAUDA_OPENAI_MODEL: 'local-test',
          ALAUDA_OPENAI_JUDGE_MODEL: 'local-judge',
          ALAUDA_OPENAI_REJECTION_MAX_RETRIES: '1',
          ALAUDA_OPENAI_REJECTION_BASE_DELAY_MS: '5',
          ALAUDA_OPENAI_REJECTION_JITTER_RATIO: '0',
          ALAUDA_OPENAI_REJECTION_MAX_WAIT_MS: '5',
          RAW_TERMS_URL: `${local}/terms.yaml`,
          FORCE_COLOR: '0',
        },
        timeout: 60_000,
      },
    )
    let output = ''
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8')
      stream.on('data', (text: string) => {
        output += text
      })
    }
    const exit = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject).once('close', resolve)
    })
    expect(exit, output).toBe(1)
    expect(output).toContain('7 document(s) could not be translated')
    const rules = Object.fromEntries(
      Array.from(
        output.matchAll(
          /^zh\/(\w+)\.md — [^\n]*\n {2}(doom-translate:[\w-]+)/gmu,
        ),
        (match) => [match[1], match[2]] as const,
      ),
    )
    expect(rules.Auth).toBe('doom-translate:deterministic-error')
    expect(rules.Quota).toBe('doom-translate:quota-or-concurrency')
    expect(rules.Upstream).toBe('doom-translate:transient-gateway')
    expect(rules.Oak).toBe('doom-translate:deterministic-error')
    expect(rules.Pine).toBe('doom-translate:deterministic-error')
    expect(rules.WriterRefused).toBe('doom-translate:quota-or-concurrency')
    expect(rules.JudgeRefused).toBe('doom-translate:quota-or-concurrency')
    expect(output).toContain('Unexpected end of JSON input')
    expect(output).toContain('en/Shared.md: model request: transient-gateway')
    expect(output).not.toContain('Judge model: transient-gateway')
    expect(Object.fromEntries(requests)).toEqual({
      'Auth/local-test': 7,
      'Quota/local-test': 50,
      'Upstream/local-test': 50,
      'Bronze/local-test': 2,
      'Bronze/local-judge': 1,
      'Cedar/local-test': 1,
      'Cedar/local-judge': 2,
      'Oak/local-test': 7,
      'Pine/local-test': 1,
      'Pine/local-judge': 7,
      'Shared/local-test': 2,
      'Shared/local-judge': 2,
      'WriterRefused/local-test': 8,
      'JudgeRefused/local-test': 1,
      'JudgeRefused/local-judge': 8,
    })
    expect((await readdir(join(fixture, 'zh'))).sort()).toEqual([
      'Bronze.md',
      'Cedar.md',
      'Shared.md',
    ])
  } finally {
    if (server.listening) {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error)
          } else {
            resolve()
          }
        })
      })
    }
    await rm(fixture, { recursive: true, force: true })
  }
}, 70_000)
