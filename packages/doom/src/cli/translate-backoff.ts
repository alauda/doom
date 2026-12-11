export const DEFAULT_REJECTION_MAX_RETRIES = 6
export const DEFAULT_REJECTION_MAX_WAIT_MS = 300_000
export const DEFAULT_REJECTION_BASE_DELAY_MS = 5_000
export const DEFAULT_REJECTION_JITTER_RATIO = 0.25

type RetryCategory = 'quota-or-concurrency' | 'transient-gateway'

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

export interface RetryAttemptSuccess<T> {
  ok: true
  value: T
}

export interface GatewayFailure {
  status?: number
  retryAfterMs?: number
  networkError?: boolean
  streamError?: StreamError
}

export interface RetryAttemptFailure extends GatewayFailure {
  ok: false
  message: string
}

export type RetryAttemptResult<T> = RetryAttemptSuccess<T> | RetryAttemptFailure

export interface RetryEvent {
  category: RetryCategory
  status?: number
  attempt: number
  delayMs: number
  waitedMs: number
  source: 'retry-after' | 'exponential'
}

type FinalFailure = Pick<
  RetryAttemptFailure,
  'message' | 'status' | 'streamError'
> & {
  waitedMs: number
}

const formatFailureContext = ({
  status,
  streamError,
}: Pick<FinalFailure, 'status' | 'streamError'>) => {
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

export class RejectionRetryError extends Error {
  readonly category: RetryCategory
  readonly status?: number
  readonly streamError?: StreamError
  readonly reason: 'max-retries' | 'max-wait'
  readonly attempts: number
  readonly waitedMs: number

  constructor({
    message,
    category,
    status,
    streamError,
    reason,
    attempts,
    waitedMs,
  }: FinalFailure & {
    category: RetryCategory
    reason: 'max-retries' | 'max-wait'
    attempts: number
  }) {
    const cause =
      category === 'quota-or-concurrency'
        ? 'kept being refused for quota-or-concurrency reasons'
        : 'kept failing with a transient gateway or network error'
    super(
      `The model request ${cause} after ${attempts} attempt(s) and ${waitedMs}ms of backoff (${reason})${formatFailureContext({ status, streamError })}: ${message}`,
    )
    this.name = 'RejectionRetryError'
    this.category = category
    this.status = status
    this.streamError = streamError
    this.reason = reason
    this.attempts = attempts
    this.waitedMs = waitedMs
  }
}

export class DeterministicRejectionError extends Error {
  readonly category = 'deterministic' as const
  readonly status?: number
  readonly streamError?: StreamError
  readonly waitedMs: number

  constructor({ message, status, streamError, waitedMs }: FinalFailure) {
    super(
      `The model returned a deterministic error and was not retried after ${waitedMs}ms of backoff${formatFailureContext({ status, streamError })}: ${message}`,
    )
    this.name = 'DeterministicRejectionError'
    this.status = status
    this.streamError = streamError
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
}: Pick<
  RetryAttemptFailure,
  'status' | 'message' | 'networkError' | 'streamError'
>): RetryCategory | 'deterministic' => {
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
export const captureGatewayFailure =
  (onFailure: (failure: GatewayFailure) => void): typeof fetch =>
  async (input, init) => {
    let response: Response
    try {
      response = await globalThis.fetch(input, init)
    } catch (error) {
      // These calls supply no caller signal. An aborted fetch comes from the SDK deadline.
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
        onFailure({ networkError: true })
      }
      throw error
    }
    if (!response.ok) {
      onFailure({
        status: response.status,
        retryAfterMs: parseRetryAfter(
          response.headers.get('retry-after') ?? undefined,
        ),
      })
    } else if (
      response.body &&
      response.headers
        .get('content-type')
        ?.toLowerCase()
        .startsWith('text/event-stream')
    ) {
      // The OpenAI SDK's stream error message can omit its structured type and code.
      const body = observeStreamErrors(response.body, (streamError) => {
        onFailure({
          streamError,
          retryAfterMs: parseRetryAfter(
            response.headers.get('retry-after') ?? undefined,
          ),
        })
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

export const withRejectionBackoff = async <T>({
  attempt,
  policy,
  onRetry,
}: {
  attempt: () => Promise<RetryAttemptResult<T>>
  policy: RetryPolicy
  onRetry?: (event: RetryEvent) => void
}): Promise<T> => {
  const random = policy.random ?? Math.random
  const sleep = policy.sleep ?? defaultSleep
  let waitedMs = 0

  for (let attemptNumber = 0; ; attemptNumber++) {
    const result = await attempt()
    if (result.ok) {
      return result.value
    }

    const category = classifyRejection(result)
    const { status, message, streamError, retryAfterMs } = result
    const failure = { message, status, streamError, waitedMs }
    if (category === 'deterministic') {
      throw new DeterministicRejectionError(failure)
    }
    const attempts = attemptNumber + 1
    if (attemptNumber >= policy.maxRetries) {
      throw new RejectionRetryError({
        ...failure,
        category,
        reason: 'max-retries',
        attempts,
      })
    }

    const remainingMs = policy.maxWaitMs - waitedMs
    const sample = random()
    const exponential = policy.baseDelayMs * 2 ** attemptNumber
    const jitter = 1 + (2 * sample - 1) * policy.jitterRatio
    // A future Retry-After is a minimum. An elapsed minimum uses local jittered backoff.
    const useRetryAfter = retryAfterMs !== undefined && retryAfterMs > 0
    const delayMs = !useRetryAfter
      ? Math.round(exponential * jitter)
      : retryAfterMs > remainingMs
        ? retryAfterMs
        : retryAfterMs +
          Math.floor(
            sample *
              Math.min(
                retryAfterMs * policy.jitterRatio,
                remainingMs - retryAfterMs,
              ),
          )
    if (delayMs > remainingMs) {
      throw new RejectionRetryError({
        ...failure,
        category,
        reason: 'max-wait',
        attempts,
      })
    }

    waitedMs += delayMs
    const event: RetryEvent = {
      category,
      status,
      attempt: attempts,
      delayMs,
      waitedMs,
      source: useRetryAfter ? 'retry-after' : 'exponential',
    }
    onRetry?.(event)
    await sleep(delayMs)
  }
}
