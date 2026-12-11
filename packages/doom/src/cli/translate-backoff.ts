export const DEFAULT_REJECTION_MAX_RETRIES = 6
export const DEFAULT_REJECTION_MAX_WAIT_MS = 300_000
export const DEFAULT_REJECTION_BASE_DELAY_MS = 5_000
export const DEFAULT_REJECTION_JITTER_RATIO = 0.25

type RetryCategory = 'quota-or-concurrency' | 'transient-gateway'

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

export class RejectionRetryError extends Error {
  readonly category: RetryCategory
  readonly status?: number
  readonly reason: 'max-retries' | 'max-wait'
  readonly attempts: number
  readonly waitedMs: number

  constructor({
    message,
    category,
    status,
    reason,
    attempts,
    waitedMs,
  }: {
    message: string
    category: RetryCategory
    status?: number
    reason: 'max-retries' | 'max-wait'
    attempts: number
    waitedMs: number
  }) {
    const cause =
      category === 'quota-or-concurrency'
        ? 'kept being refused for quota-or-concurrency reasons'
        : 'kept failing with a transient gateway or network error'
    super(
      `The model request ${cause} after ${attempts} attempt(s) and ${waitedMs}ms of backoff (${reason})${status === undefined ? '' : ` [HTTP ${status}]`}: ${message}`,
    )
    this.name = 'RejectionRetryError'
    this.category = category
    this.status = status
    this.reason = reason
    this.attempts = attempts
    this.waitedMs = waitedMs
  }
}

export class DeterministicRejectionError extends Error {
  readonly category = 'deterministic' as const
  readonly status?: number

  constructor(message: string, status?: number) {
    super(
      `The model returned a deterministic error and was not retried${status === undefined ? '' : ` [HTTP ${status}]`}: ${message}`,
    )
    this.name = 'DeterministicRejectionError'
    this.status = status
  }
}

const refusalMessage =
  /\b(?:concurrency\s+limit\s+exceeded|(?:gateway[ _])?queue[ _](?:is[ _])?full|queue\s+at\s+capacity|quota\s+exceeded|rate[ _]limit[ _]exceeded|insufficient_quota|too\s+many\s+requests)\b/iu

export const classifyRejection = ({
  status,
  message,
  networkError,
}: Pick<RetryAttemptFailure, 'status' | 'message' | 'networkError'>):
  | RetryCategory
  | 'deterministic' => {
  if (status !== undefined) {
    if (status === 429 || (status === 503 && refusalMessage.test(message))) {
      return 'quota-or-concurrency'
    }
    if (status === 408 || status === 409 || (status >= 500 && status <= 599)) {
      return 'transient-gateway'
    }
    return 'deterministic'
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
    const { status, message, retryAfterMs } = result
    if (category === 'deterministic') {
      throw new DeterministicRejectionError(message, status)
    }
    const attempts = attemptNumber + 1
    if (attemptNumber >= policy.maxRetries) {
      throw new RejectionRetryError({
        message,
        category,
        status,
        reason: 'max-retries',
        attempts,
        waitedMs,
      })
    }

    const remainingMs = policy.maxWaitMs - waitedMs
    const sample = random()
    const exponential = policy.baseDelayMs * 2 ** attemptNumber
    const jitter = 1 + (2 * sample - 1) * policy.jitterRatio
    // Retry-After is the earliest the gateway wants to see this request again.
    // If it fits, spread retries over the remaining budget without going early.
    const delayMs =
      retryAfterMs === undefined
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
        message,
        category,
        status,
        reason: 'max-wait',
        attempts,
        waitedMs,
      })
    }

    waitedMs += delayMs
    const event: RetryEvent = {
      category,
      status,
      attempt: attempts,
      delayMs,
      waitedMs,
      source: retryAfterMs === undefined ? 'exponential' : 'retry-after',
    }
    onRetry?.(event)
    await sleep(delayMs)
  }
}
