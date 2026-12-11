import { once } from 'node:events'
import { createServer } from 'node:http'

import { expect, test } from '@rstest/core'

import type { RetryPolicy } from '#cli/translate-backoff.ts'
import { createSegmentTranslator } from '#cli/translate-call.ts'
import type { TranslationFinding } from '#cli/translate-checker.ts'
import { createJudge } from '#cli/translate-judge.ts'
import { createLimits } from '#cli/translate-limits.ts'
import {
  API_KEY_ENV,
  BASE_URL_ENV,
  createGateway,
} from '#cli/translate-models.ts'
import { planSegments } from '#cli/translate-segment.ts'
import { mdProcessor } from '#plugins/index.ts'

const source = 'Read the guide.'
const translated = '阅读指南。'
const { segments } = planSegments({
  tree: mdProcessor.parse(source),
  processor: mdProcessor,
})

type Path = 'translation' | 'judge'
type Failure =
  | { status: number; message: string; retryAfter?: string }
  | 'reset'
  | 'timeout'
  | 'incomplete-stream'

const exerciseGateway = async (
  path: Path,
  failures: Failure[],
  {
    maxRetries = 1,
    timeoutMs,
  }: { maxRetries?: number; timeoutMs?: number } = {},
) => {
  const requests: (string | undefined)[] = []
  const waits: number[] = []
  const activeWhileWaiting: number[] = []
  const { modelCallLimit } = createLimits({
    concurrency: 1,
    requestsPerMinute: 25,
  })
  let limiterEntries = 0
  let active = 0
  const limit = <T>(call: () => Promise<T>) =>
    modelCallLimit(async () => {
      limiterEntries++
      active++
      try {
        return await call()
      } finally {
        active--
      }
    })
  const retryPolicy: RetryPolicy = {
    maxRetries,
    maxWaitMs: 3000,
    baseDelayMs: 5,
    jitterRatio: 0.25,
    random: () => 0.5,
    sleep: async (ms) => {
      waits.push(ms)
      activeWhileWaiting.push(active)
      expect(active).toBe(0)
      // An unrelated request can acquire the single model slot during backoff.
      await modelCallLimit(() => Promise.resolve())
    },
  }
  const server = createServer((request, response) => {
    request.resume()
    const failure = failures.at(requests.length)
    requests.push(request.url)
    if (failure === 'reset') {
      request.socket.resetAndDestroy()
    } else if (failure === 'timeout') {
      // Leave the response open until the SDK times out.
    } else if (failure === 'incomplete-stream') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end('data: [DONE]\n\n')
    } else if (failure) {
      response.writeHead(failure.status, {
        'Content-Type': 'application/json',
        ...(failure.retryAfter === undefined
          ? {}
          : { 'Retry-After': failure.retryAfter }),
      })
      response.end(JSON.stringify({ error: { message: failure.message } }))
    } else {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const content = path === 'translation' ? translated : '[]'
      const chunk = JSON.stringify({
        choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }],
      })
      response.end(`data: ${chunk}\n\ndata: [DONE]\n\n`)
    }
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
    const { models, model, judgeModel } = await createGateway({
      modelId: 'test-translation',
      judgeModelId: 'test-judge',
    })
    // Exercise the SDK's own deadline against the local server.
    const completeSimple = models.completeSimple.bind(models)
    models.completeSimple = (model, context, options) =>
      completeSimple(model, context, { ...options, timeoutMs })
    const common = {
      models,
      reasoningEffort: 'low' as const,
      limit,
      retryPolicy,
    }
    const result: Promise<string | TranslationFinding[]> =
      path === 'translation'
        ? createSegmentTranslator({
            ...common,
            model,
            translationRules: '',
            sourceLanguage: 'English',
            targetLanguage: 'Chinese',
            processor: mdProcessor,
          }).translate({ segment: segments[0], attempt: 1 })
        : createJudge({ ...common, model: judgeModel }).review({
            sourceText: source,
            translationText: translated,
            sourceLanguage: 'English',
            targetLanguage: 'Chinese',
          })

    const outcome = await result.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    )
    return { outcome, requests, waits, limiterEntries, activeWhileWaiting }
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

test.each([
  ['translation', 429],
  ['judge', 503],
] as const)(
  '%s honors Retry-After and reacquires the limiter on HTTP %i',
  async (path, status) => {
    const result = await exerciseGateway(path, [
      { status, message: 'Gateway queue full', retryAfter: '2' },
    ])
    expect(result.outcome).toEqual({
      value: path === 'translation' ? translated : [],
    })
    expect(result.requests).toEqual([
      '/v1/chat/completions',
      '/v1/chat/completions',
    ])
    expect(result.limiterEntries).toBe(result.requests.length)
    expect(result.activeWhileWaiting).toEqual([0])
    expect(result.waits).toEqual([2250])
  },
)

test.each([
  ['translation', 400, 'Invalid max_tokens: requested 503 tokens'],
  ['judge', 401, 'Invalid API key for account 429'],
] as const)(
  '%s does not retry HTTP %i when the body contains another status number',
  async (path, status, message) => {
    const result = await exerciseGateway(path, [
      { status, message, retryAfter: '1' },
    ])
    expect(result.requests).toHaveLength(1)
    expect(result.waits).toEqual([])
    expect(result.outcome).toMatchObject({
      error: {
        category: 'deterministic',
        status,
      },
    })
    expect(result.outcome).toHaveProperty(
      'error.message',
      expect.stringContaining(message),
    )
  },
)

for (const path of ['translation', 'judge'] as const) {
  test.each([408, 409, 500, 502, 503, 504])(
    `${path} recovers after HTTP %i`,
    async (status) => {
      const result = await exerciseGateway(path, [
        { status, message: 'Upstream failed' },
      ])
      expect(result.requests).toHaveLength(2)
      expect(result.limiterEntries).toBe(2)
      expect(result.activeWhileWaiting).toEqual([0])
      expect(result.outcome).toEqual({
        value: path === 'translation' ? translated : [],
      })
      expect(result.waits).toEqual([5])
    },
  )

  test.each(['reset', 'timeout', 'incomplete-stream'] as const)(
    `${path} recovers after a wire failure (%s)`,
    async (failure) => {
      const result = await exerciseGateway(path, [failure], { timeoutMs: 500 })
      expect(result.requests).toHaveLength(2)
      expect(result.limiterEntries).toBe(2)
      expect(result.activeWhileWaiting).toEqual([0])
      expect(result.outcome).toEqual({
        value: path === 'translation' ? translated : [],
      })
      expect(result.waits).toEqual([5])
    },
  )
}

test('translation stops after exactly two retries on repeated HTTP 429', async () => {
  const failure = { status: 429, message: 'Rate limit exceeded' }
  const maxRetries = 2
  const result = await exerciseGateway(
    'translation',
    Array<Failure>(4).fill(failure),
    {
      maxRetries,
    },
  )
  expect(result.requests).toHaveLength(1 + maxRetries)
  expect(result.waits).toHaveLength(maxRetries)
  expect(result.waits).toEqual([5, 10])
  expect(result.outcome).toMatchObject({
    error: {
      category: 'quota-or-concurrency',
      status: 429,
      reason: 'max-retries',
    },
  })
})

test('judge reports persistent HTTP 502 as an upstream failure', async () => {
  const failure = { status: 502, message: 'Bad Gateway' }
  const result = await exerciseGateway('judge', [failure, failure])
  expect(result.requests).toHaveLength(2)
  expect(result.outcome).toMatchObject({
    error: {
      category: 'transient-gateway',
      status: 502,
      reason: 'max-retries',
      attempts: 2,
      waitedMs: 5,
    },
  })
  expect(result.outcome).toHaveProperty(
    'error.message',
    expect.stringContaining('Bad Gateway'),
  )
})

test('translation uses exponential backoff for a negative Retry-After header', async () => {
  const result = await exerciseGateway('translation', [
    { status: 429, message: 'Busy', retryAfter: '-1' },
  ])
  expect(result.outcome).toEqual({ value: translated })
  expect(result.requests).toHaveLength(2)
  expect(result.waits).toEqual([5])
})
