import { once } from 'node:events'
import { createServer } from 'node:http'

import { expect, rstest, test } from '@rstest/core'

import {
  createRetryBudget,
  type RetryBudget,
  type RetryEvent,
  type RetryPolicy,
} from '#cli/translate-backoff.ts'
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
  endings?: readonly [line: string, blank: string]
  splitCrLf?: boolean
}
type Failure =
  | HttpFailure
  | StreamFailure
  | 'reset'
  | 'timeout'
  | 'missing-finish-reason'
  | 'incomplete-stream'
  | 'stream-reset'
  | 'truncated-json'
  | 'truncated-choices'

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

const streamEndings = [
  ['LF', ['\n', '\n'], false],
  ['CRLF', ['\r\n', '\r\n'], false],
  ['CR', ['\r', '\r'], false],
  ['LF then CRLF', ['\n', '\r\n'], false],
  ['CRLF then LF', ['\r\n', '\n'], false],
  ['CR then CRLF', ['\r', '\r\n'], false],
  ['CRLF then CR', ['\r\n', '\r'], false],
  ['LF then CR', ['\n', '\r'], false],
  ['CRLF split between chunks', ['\n', '\r\n'], true],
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
  let sendSplitLf: (() => void) | undefined
  let expectedSplits = 0
  let observedSplits = 0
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
      ...(typeof failure === 'object' &&
      'splitCrLf' in failure &&
      failure.splitCrLf
        ? { 'X-Fixture-Split-CRLF': '1' }
        : {}),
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
    } else if (failure === 'truncated-json') {
      response.end('data: {"error":\n\n')
    } else if (failure === 'truncated-choices') {
      response.end(
        'data: {"choices":[{"index":0,"delta":{"content":"first"}\n\n',
      )
    } else if (failure) {
      const [ending, blank] = failure.endings ?? ['\r\n', '\r\n']
      const dataEnding = failure.splitCrLf ? '\r\n' : ending
      const prefix = `event: error${ending}data: {"error":${dataEnding}`
      const frame = `${prefix}data: ${JSON.stringify(failure.streamError)}}${ending}${blank}`
      if (failure.splitCrLf) {
        // Send the LF only after the real fetch body hands the CR chunk to its reader.
        expectedSplits++
        const boundary = prefix.length - 1
        sendSplitLf = () => response.end(frame.slice(boundary))
        response.write(frame.slice(0, boundary))
      } else {
        response.end(frame)
      }
    } else {
      writeChunk(path === 'translation' ? translated : '[]', 'stop')
      response.end('data: [DONE]\n\n')
    }
  })

  const saved = [API_KEY_ENV, BASE_URL_ENV].map(
    (name) => [name, process.env[name]] as const,
  )
  const fetchResponse = globalThis.fetch
  try {
    globalThis.fetch = async (...args) => {
      const response = await fetchResponse(...args)
      if (!response.body || !response.headers.has('x-fixture-split-crlf')) {
        return response
      }
      let previousEndedWithCr = false
      const body = response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            if (previousEndedWithCr && chunk[0] === 10) {
              observedSplits++
            }
            previousEndedWithCr = chunk.at(-1) === 13
            controller.enqueue(chunk)
            if (previousEndedWithCr) {
              const send = sendSplitLf
              sendSplitLf = undefined
              send?.()
            }
          },
        }),
      )
      return new Response(body, response)
    }
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') {
      throw new Error('Expected a TCP listener')
    }
    process.env[API_KEY_ENV] = 'test-key'
    process.env[BASE_URL_ENV] = `http://127.0.0.1:${address.port}/v1`
    const result = await run((nextPath, failures) => {
      path = nextPath
      schedule = [...failures]
      requests = []
      return requests
    })
    expect(observedSplits).toBe(expectedSplits)
    return result
  } finally {
    globalThis.fetch = fetchResponse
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
    mainRetries = 0,
    retryBudget,
    timeoutMs,
    maxWaitMs = 3000,
    baseDelayMs = 5,
    random = () => 0.5,
  }: Pick<Partial<RetryPolicy>, 'maxWaitMs' | 'baseDelayMs' | 'random'> & {
    maxRetries?: number
    mainRetries?: number | 'default'
    retryBudget?: RetryBudget
    timeoutMs?: number
  } = {},
) => {
  const waits: number[] = []
  const activeWhileWaiting: number[] = []
  const retries: RetryEvent[] = []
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
    maxWaitMs,
    baseDelayMs,
    jitterRatio: 0.25,
    random,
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
    retryBudget,
    ...(mainRetries === 'default'
      ? {}
      : { maxRetries: mainRetries, retryDelayMs: 1 }),
    onRetry: (event: RetryEvent) => retries.push(event),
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
  return {
    outcome,
    requests,
    waits,
    limiterEntries,
    activeWhileWaiting,
    retries,
  }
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
  '%s adds no wait to HTTP %i when the body contains another status number',
  async (path, status, message) => {
    const failure = { status, message, retryAfter: '1' }
    const result = await exerciseGateway(path, [failure, failure], {
      mainRetries: 1,
    })
    expect(result.requests).toHaveLength(2)
    expect(result.limiterEntries).toBe(2)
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

  test.each(streamEndings)(
    `${path} recovers from server_error with %s`,
    async (_name, endings, splitCrLf) => {
      const streamError = transientStreamErrors[0]
      const result = await exerciseGateway(path, [
        { streamError, endings, splitCrLf },
      ])
      expect(result.requests).toHaveLength(2)
      expect(result.limiterEntries).toBe(2)
      expect(result.waits).toEqual([5])
      expect(result.outcome).toEqual({
        value: path === 'translation' ? translated : [],
      })
    },
  )

  test.each([
    ['Concurrency limit exceeded for user', 'quota-or-concurrency'],
    ['Service unavailable', 'transient-gateway'],
  ] as const)(
    `${path} classifies persistent HTTP 503 with %s`,
    async (message, category) => {
      const response = { status: 503, message }
      const result = await exerciseGateway(path, [response, response])
      expect(result.requests).toHaveLength(2)
      expect(result.waits).toEqual([5])
      expect(result.retries[0]?.category).toBe(category)
      expect(result.outcome).toMatchObject({
        error: { category, status: 503, waitedMs: 5 },
      })
    },
  )

  test.each([
    ['zero', '0'],
    ['past date', 'Sat, 01 Jan 2000 00:00:00 GMT'],
  ])(
    `${path} jitters local backoff for an expired Retry-After (%s)`,
    async (_name, retryAfter) => {
      const failure = { status: 429, message: 'Retry later', retryAfter }
      const result = await exerciseGateway(path, [failure], {
        baseDelayMs: 40,
        random: () => 0.9,
        maxWaitMs: 48,
      })
      expect(result.waits).toEqual([48])
      expect(result.requests).toHaveLength(2)
      expect(result.outcome).toEqual({
        value: path === 'translation' ? translated : [],
      })

      const exhausted = await exerciseGateway(path, [failure, failure], {
        maxRetries: 2,
        baseDelayMs: 40,
        random: () => 0.9,
        maxWaitMs: 100,
      })
      expect(exhausted.requests).toHaveLength(2)
      expect(exhausted.waits).toEqual([48])
      expect(exhausted.outcome).toMatchObject({
        error: {
          category: 'quota-or-concurrency',
          waitedMs: 48,
        },
      })
    },
  )

  test(`${path} reports stream type, code, and wait after persistent failure`, async () => {
    const streamError = transientStreamErrors[0]
    const result = await exerciseGateway(path, [
      { streamError },
      { streamError },
    ])
    expect(result.requests).toHaveLength(2)
    expect(result.outcome).toHaveProperty(
      'error.streamError.type',
      'server_error',
    )
    expect(result.outcome).toMatchObject({
      error: {
        category: 'transient-gateway',
        streamError: { code: streamError.code },
        waitedMs: 5,
      },
    })
    expect(result.outcome).toHaveProperty(
      'error.message',
      expect.stringMatching(
        /Retry later.*type="server_error" code="server_error".*5ms of added backoff/u,
      ),
    )
  })

  test(`${path} reports the terminal stream error after backing off`, async () => {
    const failure = { status: 503, message: 'Service unavailable' }
    const streamError = terminalStreamErrors[1]
    const result = await exerciseGateway(path, [failure, { streamError }], {
      maxRetries: 2,
    })
    expect(result.requests).toHaveLength(2)
    expect(result.waits).toEqual([5])
    expect(result.outcome).toMatchObject({
      error: {
        category: 'deterministic',
        waitedMs: 5,
        streamError: { type: streamError.type, code: streamError.code },
      },
    })
    expect(result.outcome).toHaveProperty(
      'error.message',
      expect.stringMatching(
        /Service temporarily unavailable for this parameter.*type="invalid_request_error" code="invalid_parameter".*5ms of added backoff/u,
      ),
    )
  })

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

for (const path of ['translation', 'judge'] as const) {
  const value = path === 'translation' ? translated : []

  test.each([
    ['Concurrency limit exceeded for user', 'quota-or-concurrency'],
    ['Service temporarily unavailable', 'transient-gateway'],
    ['429 gateway_queue_full', 'quota-or-concurrency'],
  ] as const)(
    `${path} waits for an SSE error containing only the message "%s"`,
    async (message, category) => {
      const failure = { streamError: { message } }
      const options = { baseDelayMs: 19 }
      const recovered = await exerciseGateway(path, [failure], options)
      expect(recovered.waits).toEqual([19])
      expect(recovered.requests).toHaveLength(2)
      expect(recovered.outcome).toEqual({ value })

      const exhausted = await exerciseGateway(path, [failure, failure], options)
      expect(exhausted.waits).toEqual([19])
      expect(exhausted.outcome).toMatchObject({
        error: { category, waitedMs: 19 },
      })
      expect(exhausted.outcome).toHaveProperty(
        'error.message',
        expect.stringContaining(message),
      )
    },
  )

  test(`${path} preserves main's six outer waits on persistent HTTP 401`, async () => {
    const outerWaits: number[] = []
    const schedule = globalThis.setTimeout
    const timer = rstest
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation((...args: [callback: () => void, delay?: number]) => {
        // Only accelerate Doom's outer retry timer. Fetch and limiter timers
        // still run normally, and the added backoff has its own sleep recorder.
        const [, delay] = args
        if (
          delay !== undefined &&
          new Error().stack?.includes('defaultSleep')
        ) {
          outerWaits.push(delay)
          args[1] = 0
        }
        return schedule(...args)
      })
    try {
      const failure = { status: 401, message: 'Invalid API key' }
      const result = await exerciseGateway(
        path,
        Array<Failure>(7).fill(failure),
        {
          mainRetries: 'default',
        },
      )
      // The default 5-second delay doubles for each of main's six retries.
      expect(outerWaits).toEqual([
        5_000, 10_000, 20_000, 40_000, 80_000, 160_000,
      ])
      expect(result.waits).toEqual([])
      expect(result.requests).toHaveLength(7)
      expect(result.limiterEntries).toBe(7)
      expect(result.outcome).toMatchObject({
        error: { category: 'deterministic', status: 401 },
      })
    } finally {
      timer.mockRestore()
    }
  })

  test.each(['truncated-json', 'truncated-choices'] as const)(
    `${path} retains main recovery and exhaustion for framed %s`,
    async (failure) => {
      const recovered = await exerciseGateway(path, [failure], {
        mainRetries: 1,
      })
      expect(recovered.waits).toEqual([])
      expect(recovered.requests).toHaveLength(2)
      expect(recovered.limiterEntries).toBe(2)
      expect(recovered.outcome).toEqual({ value })

      const exhausted = await exerciseGateway(path, [failure, failure], {
        mainRetries: 1,
      })
      expect(exhausted.waits).toEqual([])
      expect(exhausted.requests).toHaveLength(2)
      expect(exhausted.limiterEntries).toBe(2)
      expect(exhausted.outcome).toHaveProperty(
        'error.message',
        expect.stringContaining(
          failure === 'truncated-json'
            ? 'Unexpected end of JSON input'
            : "Expected ',' or '}' after property value in JSON",
        ),
      )
    },
  )

  test(`${path} sends an unrecognized stream error to main retries`, async () => {
    const failure = {
      streamError: {
        type: 'opaque_error',
        code: 'pool_other',
        message: 'Unknown failure',
      },
    }
    const recovered = await exerciseGateway(path, [failure], { mainRetries: 1 })
    expect(recovered.requests).toHaveLength(2)
    expect(recovered.limiterEntries).toBe(2)
    expect(recovered.waits).toEqual([])
    expect(recovered.outcome).toEqual({ value })

    const exhausted = await exerciseGateway(path, [failure, failure], {
      mainRetries: 1,
    })
    expect(exhausted.requests).toHaveLength(2)
    expect(exhausted.limiterEntries).toBe(2)
    expect(exhausted.waits).toEqual([])
    expect(exhausted.outcome).toMatchObject({
      error: {
        category: 'deterministic',
        streamError: { code: 'pool_other' },
        waitedMs: 0,
      },
    })
  })

  test(`${path} retains the provider retry within the original limiter slot`, async () => {
    const failure = {
      status: 501,
      message: 'Unsupported operation',
      retryAfter: '0',
    }
    const recovered = await exerciseGateway(path, [failure], { mainRetries: 1 })
    expect(recovered.requests).toHaveLength(2)
    expect(recovered.limiterEntries).toBe(1)
    expect(recovered.waits).toEqual([])
    expect(recovered.outcome).toEqual({ value })

    const exhausted = await exerciseGateway(
      path,
      Array<Failure>(4).fill(failure),
      { mainRetries: 1 },
    )
    expect(exhausted.requests).toHaveLength(4)
    expect(exhausted.limiterEntries).toBe(2)
    expect(exhausted.waits).toEqual([])
    expect(exhausted.outcome).toMatchObject({
      error: { category: 'deterministic', status: 501 },
    })
  })

  test(`${path} uses main retries after the added retry count is exhausted`, async () => {
    const failure = {
      streamError: { type: 'server_error', message: 'Try later' },
    }
    const result = await exerciseGateway(path, [failure, failure], {
      mainRetries: 1,
    })
    expect(result.requests).toHaveLength(3)
    expect(result.limiterEntries).toBe(3)
    expect(result.waits).toEqual([5])
    expect(result.outcome).toEqual({ value })
  })

  test(`${path} backs off for server_error with an opaque code before main retries`, async () => {
    const failure = {
      streamError: {
        type: 'server_error',
        code: 'pool_r5',
        message: 'The upstream failed',
      },
    }
    const recovered = await exerciseGateway(path, [failure], { mainRetries: 1 })
    expect(recovered.requests).toHaveLength(2)
    expect(recovered.limiterEntries).toBe(2)
    expect(recovered.waits).toEqual([5])
    expect(recovered.limiterEntries - recovered.waits.length).toBe(1)
    expect(recovered.retries.map((retry) => retry.category)).toEqual([
      'transient-gateway',
    ])
    expect(recovered.outcome).toEqual({ value })

    const exhausted = await exerciseGateway(path, [failure, failure, failure], {
      mainRetries: 1,
    })
    expect(exhausted.requests).toHaveLength(3)
    expect(exhausted.limiterEntries).toBe(3)
    expect(exhausted.waits).toEqual([5])
    expect(exhausted.limiterEntries - exhausted.waits.length).toBe(2)
    expect(exhausted.outcome).toMatchObject({
      error: {
        category: 'transient-gateway',
        streamError: { type: 'server_error', code: 'pool_r5' },
        waitedMs: 5,
      },
    })
  })
}

test('translation and judge share added wait across calls and main retries', async () => {
  const budget = createRetryBudget({
    maxRetries: 2,
    maxWaitMs: 5,
    baseDelayMs: 5,
    jitterRatio: 0,
  })
  const failure = {
    streamError: { type: 'server_error', message: 'Try later' },
  }
  const options = { maxRetries: 2, mainRetries: 1, retryBudget: budget }
  const [translation, judge] = await withGateway(async (prepare) => {
    const translation = await exercisePreparedGateway(
      'translation',
      prepare('translation', [failure, failure]),
      options,
    )
    const judge = await exercisePreparedGateway(
      'judge',
      prepare('judge', [failure]),
      options,
    )
    return [translation, judge] as const
  })
  expect(translation.outcome).toEqual({ value: translated })
  expect(translation.requests).toHaveLength(3)
  expect(translation.waits).toEqual([5])
  expect(judge.outcome).toEqual({ value: [] })
  expect(judge.requests).toHaveLength(2)
  expect(judge.waits).toEqual([])
  expect(budget.remainingMs).toBe(0)
})
