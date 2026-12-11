import type { ProviderResponse } from '@earendil-works/pi-ai'

export const DEFAULT_REJECTION_MAX_RETRIES = 6
export const DEFAULT_REJECTION_MAX_WAIT_MS = 300_000
export const DEFAULT_REJECTION_BASE_DELAY_MS = 5_000
export const DEFAULT_REJECTION_JITTER_RATIO = 0.25

export type RejectionCategory = 'quota-or-concurrency' | 'deterministic'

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

export interface RetryAttemptFailure {
  ok: false
  message: string
  retryAfterMs?: number
}

export type RetryAttemptResult<T> = RetryAttemptSuccess<T> | RetryAttemptFailure

export interface RetryEvent {
  attempt: number
  delayMs: number
  waitedMs: number
  source: 'retry-after' | 'exponential'
}

export class RejectionRetryError extends Error {
  readonly category: RejectionCategory
  readonly reason: 'max-retries' | 'max-wait'
  readonly attempts: number
  readonly waitedMs: number

  constructor({
    message,
    reason,
    attempts,
    waitedMs,
  }: {
    message: string
    reason: 'max-retries' | 'max-wait'
    attempts: number
    waitedMs: number
  }) {
    super(
      `The model kept being refused for quota-or-concurrency reasons after ${attempts} attempt(s) and ${waitedMs}ms of backoff (${reason}): ${message}`,
    )
    this.name = 'RejectionRetryError'
    this.category = 'quota-or-concurrency'
    this.reason = reason
    this.attempts = attempts
    this.waitedMs = waitedMs
  }
}

export class DeterministicRejectionError extends Error {
  readonly category = 'deterministic' as const

  constructor(message: string) {
    super(
      `The model returned a deterministic error and was not retried: ${message}`,
    )
    this.name = 'DeterministicRejectionError'
  }
}

export const classifyRejection = (message: string): RejectionCategory => {
  if (
    /concurrency\s+limit\s+exceeded|(?:^|\b)429(?:\b|\s)|gateway_queue_full|service\s+temporarily\s+unavailable|(?:^|\b)503(?:\b|\s)/iu.test(
      message,
    )
  ) {
    return 'quota-or-concurrency'
  }
  return 'deterministic'
}

export const parseRetryAfter = (
  value: string | undefined,
  nowMs = Date.now(),
): number | undefined => {
  if (value == null || value.trim() === '') {
    return undefined
  }
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000)
  }
  const timestamp = Date.parse(value)
  if (Number.isNaN(timestamp)) {
    return undefined
  }
  return Math.max(0, timestamp - nowMs)
}

export const retryAfterFromResponse = (
  response: ProviderResponse,
  nowMs = Date.now(),
) => {
  const header = Object.entries(response.headers).find(
    ([name]) => name.toLowerCase() === 'retry-after',
  )?.[1]
  return parseRetryAfter(header, nowMs)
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

    if (classifyRejection(result.message) !== 'quota-or-concurrency') {
      throw new DeterministicRejectionError(result.message)
    }
    if (attemptNumber >= policy.maxRetries) {
      throw new RejectionRetryError({
        message: result.message,
        reason: 'max-retries',
        attempts: attemptNumber + 1,
        waitedMs,
      })
    }

    const fromHeader = result.retryAfterMs != null
    const exponential = policy.baseDelayMs * 2 ** attemptNumber
    const jitter = 1 - policy.jitterRatio + random() * policy.jitterRatio * 2
    const requestedDelay = fromHeader
      ? (result.retryAfterMs ?? 0)
      : Math.round(exponential * jitter)
    const delayMs = Math.max(0, requestedDelay)
    if (waitedMs + delayMs > policy.maxWaitMs) {
      throw new RejectionRetryError({
        message: result.message,
        reason: 'max-wait',
        attempts: attemptNumber + 1,
        waitedMs,
      })
    }

    waitedMs += delayMs
    const event: RetryEvent = {
      attempt: attemptNumber + 1,
      delayMs,
      waitedMs,
      source: fromHeader ? 'retry-after' : 'exponential',
    }
    onRetry?.(event)
    await sleep(delayMs)
  }
}
