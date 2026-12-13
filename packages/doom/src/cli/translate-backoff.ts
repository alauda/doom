import type {
  AssistantMessage,
  SimpleStreamOptions,
} from '@earendil-works/pi-ai'

export const DEFAULT_REJECTION_MAX_RETRIES = 6
export const DEFAULT_REJECTION_MAX_WAIT_MS = 300_000
export const DEFAULT_REJECTION_BASE_DELAY_MS = 5_000
export const DEFAULT_REJECTION_JITTER_RATIO = 0.25

type RetryCategory = 'quota-or-concurrency' | 'transient-gateway'
type FailureCategory = RetryCategory | 'deterministic'

interface StreamError {
  type?: string
  code?: string
}

export interface RetryPolicy {
  maxRetries: number
  maxWaitMs: number
  baseDelayMs: number
  jitterRatio: number
  random?: () => number
  sleep?: (delayMs: number) => Promise<void>
}

export interface GatewayFailure {
  status?: number
  retryAfterMs?: number
  networkError?: boolean
  streamError?: StreamError
}

interface GatewayFailureDetails extends GatewayFailure {
  message: string
}

export interface RetryBudget {
  remainingMs: number
}

export const createRetryBudget = (policy: RetryPolicy): RetryBudget => ({
  remainingMs: policy.maxWaitMs,
})

export interface RetryEvent {
  category: RetryCategory
  status?: number
  attempt: number
  delayMs: number
  waitedMs: number
  source: 'retry-after' | 'exponential'
}

const formatFailureContext = ({
  status,
  streamError,
}: Pick<GatewayFailure, 'status' | 'streamError'>) => {
  const labels: string[] = []
  if (status !== undefined) {
    labels.push(`HTTP ${status}`)
  }
  if (streamError?.type !== undefined) {
    labels.push(`type=${JSON.stringify(streamError.type)}`)
  }
  if (streamError?.code !== undefined) {
    labels.push(`code=${JSON.stringify(streamError.code)}`)
  }
  return labels.length === 0 ? '' : ` [${labels.join(' ')}]`
}

// Created only at the original failure exit. Category and context are for the
// page summary; neither affects the provider, model, or document retry policy.
export class ModelRequestError extends Error {
  readonly category?: FailureCategory
  readonly status?: number
  readonly streamError?: StreamError
  readonly waitedMs: number

  constructor(
    modelRole: 'translation' | 'judge',
    failure: GatewayFailureDetails,
    waitedMs: number,
  ) {
    super(
      `The ${modelRole} model failed: ${failure.message}${formatFailureContext(failure)} (${waitedMs}ms of added backoff)`,
    )
    this.name = 'ModelRequestError'
    this.category = classifyRejection(failure)
    this.status = failure.status
    this.streamError = failure.streamError
    this.waitedMs = waitedMs
  }
}

const refusalMessage =
  /\b(?:concurrency\s+limit\s+exceeded|(?:gateway[ _])?queue[ _](?:is[ _])?full|queue\s+at\s+capacity|quota\s+exceeded|rate[ _]limit[ _]exceeded|insufficient_quota|too\s+many\s+requests)\b/iu

const nonRetryableServerStatuses = new Set([501, 505, 506, 508, 510, 511])
const terminalStreamTags = new Set([
  'authentication_error',
  'invalid_api_key',
  'permission_error',
  'permission_denied',
  'invalid_request_error',
  'invalid_parameter',
])
const refusalStreamTags = new Set([
  'rate_limit_error',
  'rate_limit_exceeded',
  'insufficient_quota',
  'quota_exceeded',
])
const transientStreamTags = new Set([
  'server_error',
  'overloaded',
  'overloaded_error',
])

export const classifyRejection = ({
  status,
  message,
  networkError,
  streamError,
}: GatewayFailureDetails): FailureCategory => {
  if (status !== undefined) {
    if (status === 429 || (status === 503 && refusalMessage.test(message))) {
      return 'quota-or-concurrency'
    }
    if (
      status === 408 ||
      status === 409 ||
      (status >= 500 &&
        status <= 599 &&
        !nonRetryableServerStatuses.has(status))
    ) {
      return 'transient-gateway'
    }
    return 'deterministic'
  }
  if (streamError) {
    const tags = [streamError.type, streamError.code].filter(
      (tag): tag is string => tag !== undefined,
    )
    if (tags.some((tag) => terminalStreamTags.has(tag))) {
      return 'deterministic'
    }
    if (tags.some((tag) => refusalStreamTags.has(tag))) {
      return 'quota-or-concurrency'
    }
    if (tags.some((tag) => transientStreamTags.has(tag))) {
      return 'transient-gateway'
    }
  }
  if (refusalMessage.test(message)) {
    return 'quota-or-concurrency'
  }
  if (
    networkError ||
    /\b(?:service\s+temporarily\s+unavailable|upstream\s+unavailable)\b/iu.test(
      message,
    ) ||
    message === 'terminated' ||
    message === 'Stream ended without finish_reason' ||
    message === 'Provider finish_reason: network_error'
  ) {
    return 'transient-gateway'
  }
  return 'deterministic'
}

// HTTP-date has one preferred wire form and two obsolete forms recipients accept.
const imfFixdate =
  /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/u
const rfc850Date =
  /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-([A-Z][a-z]{2})-(\d{2}) (\d{2}:\d{2}:\d{2}) GMT$/u
const asctimeDate =
  /^([A-Z][a-z]{2}) ([A-Z][a-z]{2}) ( \d|\d{2}) (\d{2}:\d{2}:\d{2}) (\d{4})$/u

export const parseRetryAfter = (
  value: string | undefined,
  nowMs = Date.now(),
): number | undefined => {
  if (value === undefined) {
    return undefined
  }
  let date = value.trim()
  if (/^\d+$/u.test(date)) {
    return Number(date) * 1000
  }
  const rfc850 = rfc850Date.exec(date)
  const asctime = asctimeDate.exec(date)
  if (rfc850) {
    const [, weekday, day, month, year, time] = rfc850
    const horizon = new Date(nowMs)
    horizon.setUTCFullYear(horizon.getUTCFullYear() + 50)
    let fullYear =
      Math.floor(horizon.getUTCFullYear() / 100) * 100 + Number(year)
    if (
      Date.parse(`${day} ${month} ${fullYear} ${time} GMT`) > horizon.getTime()
    ) {
      fullYear -= 100
    }
    date = `${weekday.slice(0, 3)}, ${day} ${month} ${fullYear} ${time} GMT`
  } else if (asctime) {
    const [, weekday, month, day, time, year] = asctime
    date = `${weekday}, ${day.trim().padStart(2, '0')} ${month} ${year} ${time} GMT`
  }
  if (!imfFixdate.test(date)) {
    return undefined
  }
  const timestamp = Date.parse(date)
  if (
    !Number.isFinite(timestamp) ||
    new Date(timestamp).toUTCString() !== date
  ) {
    return undefined
  }
  return Math.max(0, timestamp - nowMs)
}

const readStreamError = (lines: string[]): StreamError | undefined => {
  if (!lines.some((line) => line.includes('"error"') || line.includes('\\u'))) {
    return undefined
  }
  const data = lines
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).replace(/^ /u, ''))
    .join('\n')
  if (!data.trimStart().startsWith('{')) {
    return undefined
  }
  try {
    const payload: unknown = JSON.parse(data)
    if (payload && typeof payload === 'object' && 'error' in payload) {
      const { error } = payload
      if (error && typeof error === 'object') {
        return {
          type:
            'type' in error && typeof error.type === 'string'
              ? error.type
              : undefined,
          code:
            'code' in error && typeof error.code === 'string'
              ? error.code
              : undefined,
        }
      }
    }
  } catch {
    // Leave JSON and transport errors to the provider's stream parser.
  }
}

const observeStreamErrors = (
  body: ReadableStream<Uint8Array>,
  onError: (error: StreamError) => void,
) => {
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const eventLines: string[] = []
  let pendingLine = ''
  let previousEndedWithCr = false
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        const text = decoder.decode(chunk, { stream: true })
        if (text === '') {
          return
        }
        // SSE permits LF, CR, and CRLF on each line. A CR already emitted
        // as LF can still absorb a leading LF from the next chunk.
        const start = previousEndedWithCr && text.startsWith('\n') ? 1 : 0
        previousEndedWithCr = text.endsWith('\r')
        const normalized = text.slice(start).replace(/\r\n?/gu, '\n')
        const lines = (pendingLine + normalized).split('\n')
        pendingLine = lines.pop() ?? ''
        for (const line of lines) {
          if (line !== '') {
            eventLines.push(line)
            continue
          }
          const error = readStreamError(eventLines)
          eventLines.length = 0
          if (error) {
            onError(error)
          }
        }
        // Give the SDK consistent delimiters so it can dispatch mixed-ending events immediately.
        if (normalized !== '') {
          controller.enqueue(encoder.encode(normalized))
        }
      },
      flush(controller) {
        const tail = decoder.decode()
        if (tail !== '') {
          controller.enqueue(encoder.encode(tail))
        }
      },
    }),
  )
}

/**
 * The provider's response callback only sees successful HTTP responses.
 * Preserve HTTP failures and transport errors before the SDK formats them.
 */
const captureGatewayFailure =
  (
    observe: (failure: GatewayFailure | undefined) => void,
    retryBeforeProvider: (
      failure: GatewayFailure,
      response?: Response,
    ) => Promise<void>,
  ): typeof fetch =>
  async (input, init) => {
    // A subsequent SDK request must not inherit a previous response's details.
    observe(undefined)
    let response: Response
    try {
      response = await globalThis.fetch(input, init)
    } catch (error) {
      // The only other signal here cancels a request after we have a failure.
      // An aborted fetch at this point therefore came from the SDK deadline.
      const cause = error instanceof Error ? error.cause : undefined
      if (
        init?.signal?.aborted ||
        (cause instanceof Error &&
          'code' in cause &&
          typeof cause.code === 'string' &&
          /^(?:E(?:CONN|HOST|NET|PIPE|TIMEDOUT|AI_AGAIN|NOTFOUND)|UND_ERR_(?:CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET))/u.test(
            cause.code,
          ))
      ) {
        const failure = { networkError: true }
        observe(failure)
        await retryBeforeProvider(failure)
      }
      throw error
    }
    const retryAfterMs = parseRetryAfter(
      response.headers.get('retry-after') ?? undefined,
    )
    if (!response.ok) {
      const failure = { status: response.status, retryAfterMs }
      observe(failure)
      await retryBeforeProvider(failure, response)
    } else if (
      response.body &&
      response.headers
        .get('content-type')
        ?.toLowerCase()
        .startsWith('text/event-stream')
    ) {
      // The OpenAI SDK's stream error message can omit its structured type and code.
      const body = observeStreamErrors(response.body, (streamError) => {
        observe({ streamError, retryAfterMs })
      })
      return new Response(body, {
        headers: response.headers,
        status: response.status,
        statusText: response.statusText,
      })
    }
    return response
  }

const defaultSleep = (delayMs: number) =>
  new Promise<void>((resolve) => globalThis.setTimeout(resolve, delayMs))

export const reserveRetry = ({
  failure,
  attempt,
  waitedMs,
  policy,
  budget,
}: {
  failure: GatewayFailureDetails
  attempt: number
  waitedMs: number
  policy: RetryPolicy
  budget: RetryBudget
}): RetryEvent | undefined => {
  const category = classifyRejection(failure)
  if (category === 'deterministic' || attempt > policy.maxRetries) {
    return
  }

  const { status, retryAfterMs } = failure
  const sample = (policy.random ?? Math.random)()
  const exponential = policy.baseDelayMs * 2 ** (attempt - 1)
  const jitter = 1 + (2 * sample - 1) * policy.jitterRatio
  const useRetryAfter = retryAfterMs !== undefined && retryAfterMs > 0
  const delayMs = !useRetryAfter
    ? Math.round(exponential * jitter)
    : retryAfterMs > budget.remainingMs
      ? retryAfterMs
      : retryAfterMs +
        Math.floor(
          sample *
            Math.min(
              retryAfterMs * policy.jitterRatio,
              budget.remainingMs - retryAfterMs,
            ),
        )

  if (delayMs > budget.remainingMs) {
    return
  }
  // Reserve synchronously: segment calls and judge draws can sleep concurrently.
  budget.remainingMs -= delayMs
  return {
    category,
    status,
    attempt,
    delayMs,
    waitedMs: waitedMs + delayMs,
    source: useRetryAfter ? 'retry-after' : 'exponential',
  }
}

export const completeModelWithRetry = async ({
  modelRole,
  request,
  policy,
  budget = createRetryBudget(policy),
  maxRetries,
  retryDelayMs,
  onRetry,
}: {
  modelRole: 'translation' | 'judge'
  request: (options: SimpleStreamOptions) => Promise<AssistantMessage>
  policy: RetryPolicy
  budget?: RetryBudget
  maxRetries: number
  retryDelayMs: number
  onRetry?: (event: RetryEvent) => void
}): Promise<AssistantMessage> => {
  let addedRetries = 0
  let waitedMs = 0
  let backoffEnabled = true
  let failure: GatewayFailureDetails = { message: 'unknown' }

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    for (;;) {
      let gatewayFailure: GatewayFailure | undefined
      let retry: RetryEvent | undefined
      const controller = new AbortController()
      const planRetry = (details: GatewayFailureDetails) => {
        if (backoffEnabled) {
          retry = reserveRetry({
            failure: details,
            attempt: addedRetries + 1,
            waitedMs,
            policy,
            budget,
          })
          backoffEnabled = retry !== undefined
        }
      }

      const reply = await request({
        maxRetries,
        signal: controller.signal,
        fetch: captureGatewayFailure(
          (details) => {
            gatewayFailure = details
          },
          async (details, response) => {
            planRetry({ ...details, message: '' })
            if (!retry) {
              return
            }
            // The two classes of 503 use the same delay. Read the body only
            // when adding a retry, to label its log entry.
            if (response?.status === 503) {
              const message = await response
                .clone()
                .text()
                .catch(() => '')
              if (refusalMessage.test(message)) {
                retry.category = 'quota-or-concurrency'
              }
            }
            // Stop only this provider invocation. It is replaced by an
            // additional request, leaving all original retries available.
            controller.abort()
          },
        ),
      })

      if (!retry) {
        if (reply.stopReason !== 'error' && reply.stopReason !== 'aborted') {
          return reply
        }
        failure = {
          ...gatewayFailure,
          message: reply.errorMessage ?? reply.stopReason,
        }
        planRetry(failure)
      }

      if (!retry) {
        break
      }
      addedRetries++
      waitedMs = retry.waitedMs
      onRetry?.(retry)
      // The caller has released its limiter slot before the additional sleep.
      await (policy.sleep ?? defaultSleep)(retry.delayMs)
    }

    if (attempt < maxRetries) {
      await defaultSleep(retryDelayMs * 2 ** attempt)
    }
  }

  throw new ModelRequestError(modelRole, failure, waitedMs)
}
