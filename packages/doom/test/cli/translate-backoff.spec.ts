import { describe, expect, test } from '@rstest/core'

import {
  DEFAULT_REJECTION_JITTER_RATIO,
  DEFAULT_REJECTION_MAX_RETRIES,
  DEFAULT_REJECTION_MAX_WAIT_MS,
  classifyRejection,
  parseRetryAfter,
  createRetryBudget,
  reserveRetry,
  type RetryPolicy,
} from '#cli/translate-backoff.ts'

describe('classifying translation gateway refusals', () => {
  test.each([
    'Concurrency limit exceeded for user',
    'HTTP 429 gateway_queue_full',
    '429 Too Many Requests',
  ])('recognizes an explicit quota or concurrency refusal: %s', (message) => {
    expect(classifyRejection({ message })).toBe('quota-or-concurrency')
  })

  test.each([
    'Service temporarily unavailable',
    'HTTP 503 upstream unavailable',
    'Provider finish_reason: network_error',
  ])('recognizes a transient gateway failure: %s', (message) => {
    expect(classifyRejection({ message })).toBe('transient-gateway')
  })

  test.each([
    'doom-translate:unsplittable-block',
    'invalid API key for account 429',
    'requested 503 tokens',
  ])('does not retry deterministic failures: %s', (message) => {
    expect(classifyRejection({ message })).toBe('deterministic')
  })

  test('uses the HTTP status before matching refusal text', () => {
    expect(
      classifyRejection({ status: 403, message: 'Concurrency limit exceeded' }),
    ).toBe('deterministic')
  })
})

describe('Retry-After parsing', () => {
  test('accepts seconds and HTTP dates', () => {
    expect(parseRetryAfter('3', 1000)).toBe(3000)
    expect(parseRetryAfter('0', 1000)).toBe(0)
    expect(parseRetryAfter('Thu, 01 Jan 1970 00:00:05 GMT', 1000)).toBe(4000)
    expect(parseRetryAfter('Thursday, 01-Jan-70 00:00:05 GMT', 1000)).toBe(4000)
    expect(parseRetryAfter('Thu Jan  1 00:00:05 1970', 1000)).toBe(4000)
  })

  test('accepts past HTTP dates as zero delay', () => {
    expect(parseRetryAfter('Thu, 01 Jan 1970 00:00:00 GMT', 1000)).toBe(0)
  })

  test.each([
    '-1',
    '0.5',
    '0x20',
    'later',
    '2026-12-11',
    'Mon, 31 Feb 2025 00:00:00 GMT',
  ])('rejects malformed Retry-After: %s', (value) => {
    expect(parseRetryAfter(value, 1000)).toBeUndefined()
  })
})

describe('bounded rejection backoff', () => {
  const makePolicy = (options: Partial<RetryPolicy> = {}): RetryPolicy => ({
    maxRetries: 3,
    maxWaitMs: 100,
    baseDelayMs: 10,
    jitterRatio: 0,
    ...options,
  })
  const refusal = { message: '429 gateway_queue_full' }

  test('reserves exponential delays and reports the total', () => {
    const policy = makePolicy()
    const budget = createRetryBudget(policy)
    expect(
      reserveRetry({
        failure: refusal,
        attempt: 1,
        waitedMs: 0,
        policy,
        budget,
      }),
    ).toMatchObject({ delayMs: 10, waitedMs: 10, source: 'exponential' })
    expect(
      reserveRetry({
        failure: refusal,
        attempt: 2,
        waitedMs: 10,
        policy,
        budget,
      }),
    ).toMatchObject({ delayMs: 20, waitedMs: 30, source: 'exponential' })
    expect(budget.remainingMs).toBe(70)
  })

  test('uses Retry-After before jittered exponential delay', () => {
    const policy = makePolicy({ jitterRatio: 1, random: () => 0 })
    const budget = createRetryBudget(policy)
    expect(
      reserveRetry({
        failure: { ...refusal, retryAfterMs: 25 },
        attempt: 1,
        waitedMs: 0,
        policy,
        budget,
      }),
    ).toMatchObject({ delayMs: 25, source: 'retry-after' })
  })

  test.each([
    [0, 100, 40],
    [0.5, 100, 45],
    [0.9, 100, 49],
    [0.5, 46, 43],
  ])(
    'jitters Retry-After above its minimum within the wait budget',
    (random, maxWaitMs, expected) => {
      const policy = makePolicy({
        maxWaitMs,
        jitterRatio: 0.25,
        random: () => random,
      })
      const budget = createRetryBudget(policy)
      expect(
        reserveRetry({
          failure: { ...refusal, retryAfterMs: 40 },
          attempt: 1,
          waitedMs: 0,
          policy,
          budget,
        })?.delayMs,
      ).toBe(expected)
    },
  )

  test('returns no added delay when Retry-After exceeds the shared budget', () => {
    const policy = makePolicy()
    const budget = createRetryBudget(policy)
    const reserve = (retryAfterMs: number) =>
      reserveRetry({
        failure: { ...refusal, retryAfterMs },
        attempt: 1,
        waitedMs: 0,
        policy,
        budget,
      })
    expect(reserve(40)?.delayMs).toBe(40)
    expect(reserve(70)).toBeUndefined()
    expect(budget.remainingMs).toBe(60)
  })

  test('keeps jitter within the configured range', () => {
    const policy = makePolicy({
      baseDelayMs: 20,
      jitterRatio: 0.25,
      random: () => 1,
    })
    const budget = createRetryBudget(policy)
    expect(
      reserveRetry({
        failure: refusal,
        attempt: 1,
        waitedMs: 0,
        policy,
        budget,
      })?.delayMs,
    ).toBe(25)
  })

  test('returns no added delay after the configured retry count', () => {
    const policy = makePolicy({ maxRetries: 2, baseDelayMs: 7 })
    const budget = createRetryBudget(policy)
    const reserve = (attempt: number) =>
      reserveRetry({
        failure: refusal,
        attempt,
        waitedMs: 0,
        policy,
        budget,
      })
    expect(reserve(1)?.delayMs).toBe(7)
    expect(reserve(2)?.delayMs).toBe(14)
    expect(reserve(3)).toBeUndefined()
  })

  test('returns no added delay when even the first delay exceeds the budget', () => {
    const policy = makePolicy({ maxWaitMs: 9 })
    const budget = createRetryBudget(policy)
    expect(
      reserveRetry({
        failure: refusal,
        attempt: 1,
        waitedMs: 0,
        policy,
        budget,
      }),
    ).toBeUndefined()
  })

  test('does not wait on deterministic failures', () => {
    const policy = makePolicy()
    const budget = createRetryBudget(policy)
    expect(
      reserveRetry({
        failure: { message: 'doom-translate:unsplittable-block' },
        attempt: 1,
        waitedMs: 0,
        policy,
        budget,
      }),
    ).toBeUndefined()
    expect(budget.remainingMs).toBe(100)
  })

  test('publishes explicit defaults', () => {
    expect(DEFAULT_REJECTION_MAX_RETRIES).toBe(6)
    expect(DEFAULT_REJECTION_MAX_WAIT_MS).toBe(300_000)
    expect(DEFAULT_REJECTION_JITTER_RATIO).toBe(0.25)
  })
})
