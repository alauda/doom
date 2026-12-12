import {
  afterEach,
  beforeEach,
  describe,
  expect,
  rstest,
  test,
} from '@rstest/core'

import {
  CONCURRENCY_ENV,
  DEFAULT_CONCURRENCY,
  DEFAULT_REQUESTS_PER_MINUTE,
  REQUESTS_PER_MINUTE_ENV,
  REJECTION_BASE_DELAY_MS_ENV,
  REJECTION_JITTER_RATIO_ENV,
  REJECTION_MAX_RETRIES_ENV,
  REJECTION_MAX_WAIT_MS_ENV,
  createLimits,
  positiveIntFromEnv,
  rejectionPolicyFromEnv,
} from '#cli/translate-limits.ts'

const NAME = CONCURRENCY_ENV

describe('positiveIntFromEnv', () => {
  const saved = process.env[NAME]
  // A block body on purpose: an arrow that *returns* something makes the
  // runner treat the value as a teardown callback, and a boolean is not one.
  beforeEach(() => {
    Reflect.deleteProperty(process.env, NAME)
  })
  afterEach(() => {
    if (saved === undefined) {
      Reflect.deleteProperty(process.env, NAME)
    } else {
      process.env[NAME] = saved
    }
  })

  test('unset means the default', () => {
    expect(positiveIntFromEnv(NAME, 7)).toBe(7)
  })

  test('empty means the default — an unset variable often arrives this way', () => {
    process.env[NAME] = ''
    expect(positiveIntFromEnv(NAME, 7)).toBe(7)
  })

  test('a whole number is used', () => {
    process.env[NAME] = '4'
    expect(positiveIntFromEnv(NAME, 7)).toBe(4)
  })

  // Falling back on a malformed value would run something other than what was
  // asked for, and say nothing — the worst of the three outcomes.
  test.each(['twenty', '0', '-1', '2.5', 'NaN'])(
    '`%s` fails, naming the variable',
    (value) => {
      process.env[NAME] = value
      expect(() => positiveIntFromEnv(NAME, 7)).toThrow(NAME)
    },
  )
})

describe('the defaults', () => {
  test('are the ones the gateway was asked for', () => {
    expect(DEFAULT_CONCURRENCY).toBe(2)
    expect(DEFAULT_REQUESTS_PER_MINUTE).toBe(25)
  })

  test('name both variables', () => {
    expect(CONCURRENCY_ENV).toBe('ALAUDA_OPENAI_CONCURRENCY')
    expect(REQUESTS_PER_MINUTE_ENV).toBe('ALAUDA_OPENAI_REQUESTS_PER_MINUTE')
  })
})

describe('createLimits', () => {
  test('never lets more than `concurrency` documents run at once', async () => {
    const { documentLimit } = createLimits({
      concurrency: 2,
      requestsPerMinute: DEFAULT_REQUESTS_PER_MINUTE,
    })
    let inFlight = 0
    let peak = 0
    await Promise.all(
      Array.from({ length: 8 }, () =>
        documentLimit(async () => {
          inFlight++
          peak = Math.max(peak, inFlight)
          await new Promise((resolve) => globalThis.setTimeout(resolve, 5))
          inFlight--
        }),
      ),
    )
    expect(peak).toBe(2)
  })

  test('bounds model calls by the same number', async () => {
    const { modelCallLimit } = createLimits({
      concurrency: 1,
      requestsPerMinute: DEFAULT_REQUESTS_PER_MINUTE,
    })
    let inFlight = 0
    let peak = 0
    await Promise.all(
      Array.from({ length: 4 }, () =>
        modelCallLimit(async () => {
          inFlight++
          peak = Math.max(peak, inFlight)
          await new Promise((resolve) => globalThis.setTimeout(resolve, 5))
          inFlight--
        }),
      ),
    )
    expect(peak).toBe(1)
  })

  test('keeps the 26th model call outside the first 60-second window', async () => {
    rstest.useFakeTimers()
    try {
      const { modelCallLimit } = createLimits({
        concurrency: DEFAULT_CONCURRENCY,
        requestsPerMinute: DEFAULT_REQUESTS_PER_MINUTE,
      })
      const entered: number[] = []
      const start = Date.now()
      const calls = Array.from({ length: 26 }, () =>
        modelCallLimit(() => {
          entered.push(Date.now() - start)
          return Promise.resolve()
        }),
      )

      await rstest.advanceTimersByTimeAsync(59_999)
      expect(entered).toHaveLength(25)
      // Allow one polling interval for the queued call after the window closes.
      await rstest.advanceTimersByTimeAsync(101)
      expect(entered).toHaveLength(26)
      expect(entered[25]).toBeGreaterThanOrEqual(60_000)
      await Promise.all(calls)
    } finally {
      rstest.useRealTimers()
    }
  })
})

describe('rejectionPolicyFromEnv', () => {
  const names = [
    REJECTION_MAX_RETRIES_ENV,
    REJECTION_MAX_WAIT_MS_ENV,
    REJECTION_BASE_DELAY_MS_ENV,
    REJECTION_JITTER_RATIO_ENV,
  ]
  const saved = new Map(names.map((name) => [name, process.env[name]]))

  beforeEach(() => {
    for (const name of names) {
      Reflect.deleteProperty(process.env, name)
    }
  })
  afterEach(() => {
    for (const [name, value] of saved) {
      if (value === undefined) {
        Reflect.deleteProperty(process.env, name)
      } else {
        process.env[name] = value
      }
    }
  })

  test('uses bounded defaults', () => {
    expect(rejectionPolicyFromEnv()).toMatchObject({
      maxRetries: 6,
      maxWaitMs: 300_000,
      baseDelayMs: 5_000,
      jitterRatio: 0.25,
    })
  })

  test('accepts configured legal values', () => {
    process.env[REJECTION_MAX_RETRIES_ENV] = '3'
    process.env[REJECTION_MAX_WAIT_MS_ENV] = '90000'
    process.env[REJECTION_BASE_DELAY_MS_ENV] = '250'
    process.env[REJECTION_JITTER_RATIO_ENV] = '0.5'
    expect(rejectionPolicyFromEnv()).toEqual({
      maxRetries: 3,
      maxWaitMs: 90_000,
      baseDelayMs: 250,
      jitterRatio: 0.5,
    })
  })

  test.each([
    [REJECTION_MAX_RETRIES_ENV, '0'],
    [REJECTION_MAX_WAIT_MS_ENV, '-1'],
    [REJECTION_BASE_DELAY_MS_ENV, 'nope'],
    [REJECTION_JITTER_RATIO_ENV, '1.1'],
  ])('rejects illegal %s value', (name, value) => {
    process.env[name] = value
    expect(() => rejectionPolicyFromEnv()).toThrow(name)
  })
})
