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

type Requests = (string | undefined)[]
type PrepareGateway = (path: Path, failures: Failure[]) => Requests
type Path = 'translation' | 'judge'
type HttpFailure = { status: number; message: string; retryAfter?: string }
type StreamFailure = {
  streamError: { type?: string; code?: string; message: string }
  retryAfter?: string
}
type Failure =
  | HttpFailure
  | StreamFailure
  | 'reset'
  | 'timeout'
  | 'missing-finish-reason'
  | 'incomplete-stream'
  | 'stream-reset'

const terminalStatuses = [
  [400, 'Invalid max_tokens: requested 503 tokens'],
  [401, 'Invalid API key for account 429'],
  [403, 'Forbidden'],
  [404, 'Unknown model'],
  [413, 'Request too large'],
  [422, 'Invalid request fields'],
  [501, 'Request method not implemented'],
  [505, 'HTTP version not supported'],
  [506, 'Variant also negotiates'],
  [508, 'Loop detected'],
  [510, 'Request needs further extensions'],
  [511, 'Network authentication required'],
] as const

const retryStatuses = [
  [408, 'Request timeout'],
  [409, 'Conflict'],
  [429, 'Rate limit exceeded'],
  [500, 'Internal server error'],
  [502, 'Bad Gateway'],
  [503, 'Service unavailable'],
  [504, 'Gateway timeout'],
  [507, 'Insufficient storage'],
] as const

const quotaStreamErrors = [
  { type: 'tokens', code: 'rate_limit_exceeded', message: 'Retry later' },
  { type: 'insufficient_quota', message: 'Retry later' },
] as const

const transientStreamErrors = [
  { type: 'server_error', code: 'server_error', message: 'Retry later' },
  { type: 'overloaded', message: 'Retry later' },
  { type: 'overloaded_error', message: 'Retry later' },
] as const

const terminalStreamErrors = [
  {
    type: 'authentication_error',
    code: 'invalid_api_key',
    message: 'Rate limit exceeded for account 429',
  },
  {
    type: 'invalid_request_error',
    code: 'invalid_parameter',
    message: 'Service temporarily unavailable for this parameter',
  },
] as const

const wireFailures = [
  'reset',
  'timeout',
  'missing-finish-reason',
  'incomplete-stream',
  'stream-reset',
] as const

const withGateway = async <T>(run: (prepare: PrepareGateway) => Promise<T>) => {
  let path: Path = 'translation'
  let schedule: Failure[] = []
  let requests: Requests = []
  const server = createServer((request, response) => {
    request.resume()
    const failure = schedule.shift()
    requests.push(request.url)
    if (failure === 'reset') {
      request.socket.resetAndDestroy()
      return
    }
    if (failure === 'timeout') {
      // Leave the response open until the SDK times out.
      return
    }
    if (typeof failure === 'object' && 'status' in failure) {
      response.writeHead(failure.status, {
        'Content-Type': 'application/json',
        ...(failure.retryAfter === undefined
          ? {}
          : { 'Retry-After': failure.retryAfter }),
      })
      response.end(JSON.stringify({ error: { message: failure.message } }))
      return
    }
    response.writeHead(200, {
      'Content-Type': 'text/event-stream',
      ...(typeof failure === 'object' && failure.retryAfter !== undefined
        ? { 'Retry-After': failure.retryAfter }
        : {}),
    })
    const writeChunk = (content: string, finishReason: string | null) => {
      const chunk = JSON.stringify({
        choices: [
          { index: 0, delta: { content }, finish_reason: finishReason },
        ],
      })
      response.write(`data: ${chunk}\n\n`)
    }
    if (failure) {
      writeChunk('partial', null)
    }
    if (failure === 'missing-finish-reason') {
      response.end('data: [DONE]\n\n')
    } else if (failure === 'incomplete-stream') {
      response.end('data: {"choices":[{"index":0,')
    } else if (failure === 'stream-reset') {
      response.socket?.destroySoon()
    } else if (failure) {
      // Split the JSON across SSE data lines and the frame across writes.
      response.write('event: error\r\ndata: {"error":\r\n')
      response.end(`data: ${JSON.stringify(failure.streamError)}}\r\n\r\n`)
    } else {
      writeChunk(path === 'translation' ? translated : '[]', 'stop')
      response.end('data: [DONE]\n\n')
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
    return await run((nextPath, failures) => {
      path = nextPath
      schedule = [...failures]
      requests = []
      return requests
    })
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

const exercisePreparedGateway = async (
  path: Path,
  requests: Requests,
  {
    maxRetries = 1,
    timeoutMs,
  }: { maxRetries?: number; timeoutMs?: number } = {},
) => {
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
}

const exerciseGateway = (
  path: Path,
  failures: Failure[],
  options?: Parameters<typeof exercisePreparedGateway>[2],
) =>
  withGateway((prepare) =>
    exercisePreparedGateway(path, prepare(path, failures), options),
  )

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
  test.each(retryStatuses)(
    `${path} recovers after HTTP %i`,
    async (status, message) => {
      const failure = { status, message }
      const result = await exerciseGateway(path, [failure])
      expect(result.requests).toHaveLength(2)
      expect(result.limiterEntries).toBe(2)
      expect(result.activeWhileWaiting).toEqual([0])
      expect(result.outcome).toEqual({
        value: path === 'translation' ? translated : [],
      })
      expect(result.waits).toEqual([5])

      const exhausted = await exerciseGateway(path, [failure], {
        maxRetries: 0,
      })
      expect(exhausted.outcome).toMatchObject({
        error: {
          category:
            status === 429 ? 'quota-or-concurrency' : 'transient-gateway',
          status,
        },
      })
    },
  )
  test.each(terminalStatuses)(
    `${path} stops on HTTP %i`,
    async (status, message) => {
      const result = await exerciseGateway(path, [{ status, message }])
      expect(result.requests).toHaveLength(1)
      expect(result.waits).toEqual([])
      expect(result.outcome).toMatchObject({
        error: { category: 'deterministic', status },
      })
      expect(result.outcome).toHaveProperty(
        'error.message',
        expect.stringContaining(message),
      )
    },
  )

  test.each(wireFailures)(
    `${path} recovers after a wire failure (%s)`,
    async (failure) => {
      const result = await exerciseGateway(path, [failure], { timeoutMs: 750 })
      expect(result.requests).toHaveLength(2)
      expect(result.limiterEntries).toBe(2)
      expect(result.activeWhileWaiting).toEqual([0])
      expect(result.outcome).toEqual({
        value: path === 'translation' ? translated : [],
      })
      expect(result.waits).toEqual([5])

      const exhausted = await exerciseGateway(path, [failure], {
        maxRetries: 0,
        timeoutMs: 750,
      })
      expect(exhausted.outcome).toMatchObject({
        error: { category: 'transient-gateway' },
      })
    },
  )

  test.each([
    ...transientStreamErrors.map(
      (error) => [error.type, error, 'transient-gateway'] as const,
    ),
    ...quotaStreamErrors.map(
      (error) => [error.type, error, 'quota-or-concurrency'] as const,
    ),
  ])(
    `${path} recovers after a stream error (%s)`,
    async (_type, streamError, category) => {
      const failure = { streamError, retryAfter: '2' }
      const result = await exerciseGateway(path, [failure])
      expect(result.requests).toHaveLength(2)
      expect(result.limiterEntries).toBe(2)
      expect(result.activeWhileWaiting).toEqual([0])
      expect(result.outcome).toEqual({
        value: path === 'translation' ? translated : [],
      })
      expect(result.waits).toEqual([2250])

      const exhausted = await exerciseGateway(path, [failure], {
        maxRetries: 0,
      })
      expect(exhausted.outcome).toMatchObject({ error: { category } })
    },
  )

  test.each(terminalStreamErrors.map((error) => [error.type, error] as const))(
    `${path} stops on a stream error (%s)`,
    async (_type, streamError) => {
      const result = await exerciseGateway(path, [{ streamError }])
      expect(result.requests).toHaveLength(1)
      expect(result.waits).toEqual([])
      expect(result.outcome).toMatchObject({
        error: { category: 'deterministic' },
      })
      expect(result.outcome).toHaveProperty(
        'error.message',
        expect.stringContaining(streamError.message),
      )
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
