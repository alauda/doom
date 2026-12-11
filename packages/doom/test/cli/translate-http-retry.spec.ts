import { once } from 'node:events'
import { createServer } from 'node:http'

import { expect, test } from '@rstest/core'

import type { RetryPolicy } from '#cli/translate-backoff.ts'
import { createSegmentTranslator } from '#cli/translate-call.ts'
import { createJudge } from '#cli/translate-judge.ts'
import {
  API_KEY_ENV,
  BASE_URL_ENV,
  createGateway,
} from '#cli/translate-models.ts'
import { planSegments } from '#cli/translate-segment.ts'
import { mdProcessor } from '#plugins/index.ts'

const source = 'Read the guide.'
const translated = '阅读指南。'

const withGateway = async (
  status: 429 | 503,
  text: string,
  run: (
    gateway: Awaited<ReturnType<typeof createGateway>>,
    retryPolicy: RetryPolicy,
  ) => Promise<void>,
) => {
  const paths: (string | undefined)[] = []
  const waits: number[] = []
  const server = createServer((request, response) => {
    request.resume()
    paths.push(request.url)
    if (paths.length === 1) {
      response.writeHead(status, {
        'Content-Type': 'application/json',
        'Retry-After': '2',
      })
      response.end(JSON.stringify({ error: { message: 'Busy' } }))
      return
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const chunk = JSON.stringify({
      choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }],
    })
    response.end(`data: ${chunk}\n\ndata: [DONE]\n\n`)
  })

  const saved = [API_KEY_ENV, BASE_URL_ENV].map(
    (name) => [name, process.env[name]] as const,
  )
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') {
      throw new Error('Expected a TCP listener')
    }

    process.env[API_KEY_ENV] = 'test-key'
    process.env[BASE_URL_ENV] = `http://127.0.0.1:${address.port}/v1`
    const gateway = await createGateway({
      modelId: 'test-translation',
      judgeModelId: 'test-judge',
    })
    await run(gateway, {
      maxRetries: 1,
      maxWaitMs: 3000,
      baseDelayMs: 5,
      jitterRatio: 0,
      sleep: (ms) => {
        waits.push(ms)
        return Promise.resolve()
      },
    })
    expect(paths).toEqual(['/v1/chat/completions', '/v1/chat/completions'])
    expect(waits).toEqual([2000])
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) {
        Reflect.deleteProperty(process.env, name)
      } else {
        process.env[name] = value
      }
    }
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error)
        } else {
          resolve()
        }
      })
      server.closeAllConnections()
    })
  }
}

test('translation honors Retry-After on an HTTP 429 refusal', async () => {
  await withGateway(429, translated, async ({ models, model }, retryPolicy) => {
    const translator = createSegmentTranslator({
      models,
      model,
      reasoningEffort: 'low',
      translationRules: '',
      sourceLanguage: 'English',
      targetLanguage: 'Chinese',
      processor: mdProcessor,
      limit: (call) => call(),
      retryPolicy,
    })
    const { segments } = planSegments({
      tree: mdProcessor.parse(source),
      processor: mdProcessor,
    })
    expect(
      await translator.translate({ segment: segments[0], attempt: 1 }),
    ).toBe(translated)
  })
})

test('judge honors Retry-After on an HTTP 503 refusal', async () => {
  await withGateway(503, '[]', async ({ models, judgeModel }, retryPolicy) => {
    const judge = createJudge({
      models,
      model: judgeModel,
      reasoningEffort: 'low',
      limit: (call) => call(),
      retryPolicy,
    })
    expect(
      await judge.review({
        sourceText: source,
        translationText: translated,
        sourceLanguage: 'English',
        targetLanguage: 'Chinese',
      }),
    ).toEqual([])
  })
})
