import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { expect, test } from '@rstest/core'

test('translate CLI reports the final rule for each failed page', async () => {
  const cases = [
    { page: 'Auth', status: 401, message: 'Invalid API key for account 429' },
    { page: 'Quota', status: 429, message: 'Concurrency limit exceeded' },
    { page: 'Upstream', status: 502, message: 'Bad Gateway' },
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
    requests.set(sample.page, (requests.get(sample.page) ?? 0) + 1)
    response.writeHead(sample.status, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ error: { message: sample.message } }))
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
      'lang: en\ntranslate:\n  judge:\n    enabled: false\n',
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
          ALAUDA_OPENAI_REJECTION_MAX_RETRIES: '1',
          ALAUDA_OPENAI_REJECTION_BASE_DELAY_MS: '5',
          ALAUDA_OPENAI_REJECTION_JITTER_RATIO: '0',
          ALAUDA_OPENAI_REJECTION_MAX_WAIT_MS: '20',
          RAW_TERMS_URL: `${local}/terms.yaml`,
          FORCE_COLOR: '0',
        },
        timeout: 20_000,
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
    expect(output).toContain('3 document(s) could not be translated')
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
    expect(Object.fromEntries(requests)).toEqual({
      Auth: 1,
      Quota: 2,
      Upstream: 2,
    })
    expect(await readdir(join(fixture, 'zh'))).toEqual([])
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
}, 25_000)
