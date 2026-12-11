import { describe, expect, test } from '@rstest/core'

import {
  DEFAULT_REJECTION_JITTER_RATIO,
  DEFAULT_REJECTION_MAX_RETRIES,
  DEFAULT_REJECTION_MAX_WAIT_MS,
  classifyRejection,
  parseRetryAfter,
  withRejectionBackoff,
  type RetryAttemptResult,
} from '#cli/translate-backoff.ts'

const ok = <T>(value: T): RetryAttemptResult<T> => ({ ok: true, value })
const refused = (
  message: string,
  retryAfterMs?: number,
): RetryAttemptResult<never> => ({ ok: false, message, retryAfterMs })

const immediate = async (ms: number) => {
  await Promise.resolve()
  void ms
}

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
  test('retries a refusal and then returns the page', async () => {
    const waits: number[] = []
    let calls = 0
    const result = await withRejectionBackoff({
      policy: {
        maxRetries: 3,
        maxWaitMs: 100,
        baseDelayMs: 10,
        jitterRatio: 0,
        sleep: (ms) => {
          waits.push(ms)
          return Promise.resolve()
        },
      },
      attempt: () => {
        calls++
        return Promise.resolve(
          calls < 3 ? refused('429 gateway_queue_full') : ok('translated'),
        )
      },
    })
    expect(result).toBe('translated')
    expect(calls).toBe(3)
    expect(waits).toEqual([10, 20])
  })

  test('uses Retry-After before jittered exponential delay', async () => {
    const waits: number[] = []
    let calls = 0
    await withRejectionBackoff({
      policy: {
        maxRetries: 2,
        maxWaitMs: 100,
        baseDelayMs: 10,
        jitterRatio: 1,
        random: () => 0,
        sleep: (ms) => {
          waits.push(ms)
          return Promise.resolve()
        },
      },
      attempt: () => {
        calls++
        return Promise.resolve(
          calls === 1
            ? refused('429 gateway_queue_full', 25)
            : ok('translated'),
        )
      },
    })
    expect(waits).toEqual([25])
  })

  test.each([
    [0, 100, 40],
    [0.5, 100, 45],
    [0.9, 100, 49],
    [0.5, 46, 43],
  ])(
    'jitters Retry-After above its minimum within the wait budget',
    async (random, maxWaitMs, expected) => {
      const waits: number[] = []
      const results = [refused('429 gateway_queue_full', 40), ok('translated')]
      await withRejectionBackoff({
        policy: {
          maxRetries: 1,
          maxWaitMs,
          baseDelayMs: 5,
          jitterRatio: 0.25,
          random: () => random,
          sleep: (ms) => {
            waits.push(ms)
            return Promise.resolve()
          },
        },
        attempt: () => Promise.resolve(results.shift()!),
      })
      expect(waits).toEqual([expected])
    },
  )

  test('stops immediately when Retry-After exceeds the remaining wait budget', async () => {
    const waits: number[] = []
    const results = [
      refused('429 gateway_queue_full', 40),
      refused('429 gateway_queue_full', 70),
    ]
    await expect(
      withRejectionBackoff({
        policy: {
          maxRetries: 2,
          maxWaitMs: 100,
          baseDelayMs: 5,
          jitterRatio: 0,
          sleep: (ms) => {
            waits.push(ms)
            return Promise.resolve()
          },
        },
        attempt: () => Promise.resolve(results.shift()!),
      }),
    ).rejects.toMatchObject({ reason: 'max-wait', waitedMs: 40, attempts: 2 })
    expect(waits).toEqual([40])
  })

  test('keeps jitter within the configured range', async () => {
    const waits: number[] = []
    let calls = 0
    await withRejectionBackoff({
      policy: {
        maxRetries: 1,
        maxWaitMs: 100,
        baseDelayMs: 20,
        jitterRatio: 0.25,
        random: () => 1,
        sleep: (ms) => {
          waits.push(ms)
          return Promise.resolve()
        },
      },
      attempt: () => {
        calls++
        return Promise.resolve(
          calls === 1
            ? refused('503 Service temporarily unavailable')
            : ok('ok'),
        )
      },
    })
    expect(waits[0]).toBe(25)
    expect(waits[0]).toBeGreaterThanOrEqual(15)
    expect(waits[0]).toBeLessThanOrEqual(25)
  })

  test('classifies attempt exhaustion as quota or concurrency', async () => {
    const maxRetries = 2
    let calls = 0
    const waits: number[] = []
    await expect(
      withRejectionBackoff({
        policy: {
          maxRetries,
          maxWaitMs: 100,
          baseDelayMs: 7,
          jitterRatio: 0,
          sleep: (ms) => {
            waits.push(ms)
            return Promise.resolve()
          },
        },
        attempt: () => {
          calls++
          return Promise.resolve(refused('Concurrency limit exceeded for user'))
        },
      }),
    ).rejects.toMatchObject({
      category: 'quota-or-concurrency',
      reason: 'max-retries',
    })
    expect(calls).toBe(1 + maxRetries)
    expect(waits).toHaveLength(maxRetries)
    expect(waits).toEqual([7, 14])
  })

  test('classifies total-wait exhaustion as quota or concurrency', async () => {
    await expect(
      withRejectionBackoff({
        policy: {
          maxRetries: 5,
          maxWaitMs: 9,
          baseDelayMs: 10,
          jitterRatio: 0,
          sleep: immediate,
        },
        attempt: () => Promise.resolve(refused('429 gateway_queue_full')),
      }),
    ).rejects.toMatchObject({
      category: 'quota-or-concurrency',
      reason: 'max-wait',
    })
  })

  test('does not wait on deterministic failures', async () => {
    const waits: number[] = []
    await expect(
      withRejectionBackoff({
        policy: {
          maxRetries: 5,
          maxWaitMs: 100,
          baseDelayMs: 10,
          jitterRatio: 0,
          sleep: (ms) => {
            waits.push(ms)
            return Promise.resolve()
          },
        },
        attempt: () =>
          Promise.resolve(refused('doom-translate:unsplittable-block')),
      }),
    ).rejects.toMatchObject({ category: 'deterministic' })
    expect(waits).toEqual([])
  })

  test('publishes explicit defaults', () => {
    expect(DEFAULT_REJECTION_MAX_RETRIES).toBe(6)
    expect(DEFAULT_REJECTION_MAX_WAIT_MS).toBe(300_000)
    expect(DEFAULT_REJECTION_JITTER_RATIO).toBe(0.25)
  })
})
