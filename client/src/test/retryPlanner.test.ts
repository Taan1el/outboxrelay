import { describe, it, expect } from 'vitest';
import { ValidationError } from '../../../shared/outbox-logic.js';
import {
  DEFAULT_PLANNER_SETTINGS,
  checkLease,
  jitterRange,
  leaseMarginMs,
  planRetries,
  plannerPolicyJson,
  validatePlannerSettings,
  type PlannerSettings,
} from '../../../shared/retry-planner.js';

const settings = (extra: Partial<PlannerSettings> = {}): PlannerSettings => ({ ...DEFAULT_PLANNER_SETTINGS, ...extra });

describe('plan for the default policy', () => {
  // 3 attempts, first retry after 2 s, doubling, capped at 60 s, no jitter, 30 ms per delivery, 10% of attempts fail.
  const plan = planRetries(settings());

  it('lists one wait per retry with the same minimum, typical and maximum when there is no jitter', () => {
    expect(plan.schedule).toEqual([
      { retry: 1, baseMs: 2000, minMs: 2000, typicalMs: 2000, maxMs: 2000 },
      { retry: 2, baseMs: 4000, minMs: 4000, typicalMs: 4000, maxMs: 4000 },
    ]);
    expect(plan.waits).toEqual({ minMs: 6000, typicalMs: 6000, maxMs: 6000 });
  });

  it('adds every attempt\'s delivery time to the time to dead-letter', () => {
    expect(plan.timeToDeadLetter).toEqual({ minMs: 6090, typicalMs: 6090, maxMs: 6090 });
  });

  it('puts 0.1% of events in the dead-letter queue at a 10% failure rate', () => {
    expect(plan.deadLetterShare).toBeCloseTo(0.001, 12);
    expect(plan.averageAttempts).toBeCloseTo(1.11, 12);
  });

  it('has no warnings and no notes', () => {
    expect(plan.lease).toMatchObject({ leaseMs: 5000, marginMs: 250, longestAttemptMs: 300, recommendedLeaseSeconds: 1, warnings: [] });
    expect(plan.notes).toEqual([]);
  });
});

describe('plan with a multiplier, a cap and jitter', () => {
  const base = settings({ maxAttempts: 5, backoffBaseMs: 1000, backoffMultiplier: 3, backoffMaxMs: 20_000, brokerLatencyMs: 800, failureRatePercent: 30 });

  it('caps the delays: 1 s, 3 s, 9 s, then 27 s cut to 20 s', () => {
    expect(planRetries(base).schedule.map((step) => step.baseMs)).toEqual([1000, 3000, 9000, 20_000]);
  });

  it('full jitter waits anywhere from nothing up to the delay, 0.5 of it on average', () => {
    const plan = planRetries({ ...base, jitter: 'full' });
    expect(plan.schedule[1]).toMatchObject({ minMs: 0, typicalMs: 1500, maxMs: 3000 });
    expect(plan.waits).toEqual({ minMs: 0, typicalMs: 16_500, maxMs: 33_000 });
    expect(plan.timeToDeadLetter).toEqual({ minMs: 4000, typicalMs: 20_500, maxMs: 37_000 });
  });

  it('equal jitter waits half the delay plus a random half, 0.75 of it on average', () => {
    const plan = planRetries({ ...base, jitter: 'equal' });
    expect(plan.schedule[1]).toMatchObject({ minMs: 1500, typicalMs: 2250, maxMs: 3000 });
    expect(plan.waits).toEqual({ minMs: 16_500, typicalMs: 24_750, maxMs: 33_000 });
  });

  it('shares 0.243% of events at a 30% failure rate over five attempts', () => {
    expect(planRetries(base).deadLetterShare).toBeCloseTo(0.00243, 12);
  });

  it('says which settings the relay in this repository does not run', () => {
    expect(planRetries(base).notes).toHaveLength(1);
    expect(planRetries({ ...base, jitter: 'full' }).notes).toHaveLength(2);
    expect(planRetries({ ...base, backoffMultiplier: 2 }).notes).toEqual([]);
  });

  it('has no waits when the first failure dead-letters the event', () => {
    const plan = planRetries(settings({ maxAttempts: 1, brokerLatencyMs: 100, failureRatePercent: 100 }));
    expect(plan.schedule).toEqual([]);
    expect(plan.timeToDeadLetter).toEqual({ minMs: 100, typicalMs: 100, maxMs: 100 });
    expect(plan.deadLetterShare).toBe(1);
  });

  it('spreads one delay by mode', () => {
    expect(jitterRange(1000, 'none')).toEqual({ minMs: 1000, typicalMs: 1000, maxMs: 1000 });
    expect(jitterRange(1000, 'full')).toEqual({ minMs: 0, typicalMs: 500, maxMs: 1000 });
    expect(jitterRange(1000, 'equal')).toEqual({ minMs: 500, typicalMs: 750, maxMs: 1000 });
  });
});

describe('lease warnings', () => {
  it('uses a margin of a quarter of the latency, at least 250 ms', () => {
    expect(leaseMarginMs(0)).toBe(250);
    expect(leaseMarginMs(800)).toBe(250);
    expect(leaseMarginMs(4000)).toBe(1000);
  });

  it('warns when the lease is shorter than one delivery plus the margin', () => {
    const check = checkLease({ leaseSeconds: 1, brokerLatencyMs: 800, batchSize: 1 });
    expect(check.warnings.map((warning) => warning.kind)).toEqual(['latency-margin']);
    expect(check.warnings[0].message).toBe('The lease (1 s) is shorter than one delivery (0.8 s) plus a margin of 0.25 s. A slow delivery can outlast its lease, and the event is delivered again.');
    expect(check.recommendedLeaseSeconds).toBe(2);
    expect(checkLease({ leaseSeconds: 2, brokerLatencyMs: 800, batchSize: 1 }).warnings).toEqual([]);
  });

  it('warns when the lease is shorter than the longest single attempt, a whole batch delivered one by one', () => {
    const check = checkLease({ leaseSeconds: 5, brokerLatencyMs: 800, batchSize: 10 });
    expect(check.longestAttemptMs).toBe(8000);
    expect(check.warnings.map((warning) => warning.kind)).toEqual(['batch-attempt']);
    expect(check.warnings[0].message).toContain('10 events delivered one after another at 0.8 s each');
    expect(check.recommendedLeaseSeconds).toBe(9);
  });

  it('gives both warnings when both hold and none when the lease equals the longest attempt', () => {
    expect(checkLease({ leaseSeconds: 1, brokerLatencyMs: 800, batchSize: 2 }).warnings.map((warning) => warning.kind)).toEqual(['latency-margin', 'batch-attempt']);
    expect(checkLease({ leaseSeconds: 2, brokerLatencyMs: 1000, batchSize: 2 }).warnings).toEqual([]);
    expect(checkLease({ leaseSeconds: 2, brokerLatencyMs: 500, batchSize: 4 }).warnings).toEqual([]);
  });
});

describe('settings validation', () => {
  it('accepts the defaults and a value at each limit', () => {
    expect(validatePlannerSettings({ ...DEFAULT_PLANNER_SETTINGS })).toEqual(DEFAULT_PLANNER_SETTINGS);
    expect(validatePlannerSettings({ ...DEFAULT_PLANNER_SETTINGS, maxAttempts: 10, backoffMultiplier: 10, leaseSeconds: 300, brokerLatencyMs: 60_000, failureRatePercent: 100, batchSize: 100 })).toBeTruthy();
  });

  it.each([
    [{ maxAttempts: 11 }, 'maxAttempts must be an integer between 1 and 10'],
    [{ backoffBaseMs: 99 }, 'backoffBaseMs must be an integer between 100 and 60000'],
    [{ backoffBaseMs: 5000, backoffMaxMs: 1000 }, 'backoffMaxMs (1000) must be at least backoffBaseMs (5000)'],
    [{ backoffMultiplier: 0.5 }, 'backoffMultiplier must be a number between 1 and 10'],
    [{ backoffMultiplier: Number.NaN }, 'backoffMultiplier must be a number between 1 and 10'],
    [{ jitter: 'decorrelated' }, 'jitter must be one of none, full, equal'],
    [{ leaseSeconds: 301 }, 'leaseSeconds must be a whole number between 1 and 300'],
    [{ leaseSeconds: 1.5 }, 'leaseSeconds must be a whole number between 1 and 300'],
    [{ brokerLatencyMs: -1 }, 'brokerLatencyMs must be a whole number between 0 and 60000'],
    [{ failureRatePercent: 101 }, 'failureRatePercent must be a number between 0 and 100'],
    [{ batchSize: 0 }, 'batchSize must be a whole number between 1 and 100'],
  ])('rejects %j', (patch, message) => {
    expect(() => validatePlannerSettings({ ...DEFAULT_PLANNER_SETTINGS, ...patch })).toThrow(ValidationError);
    expect(() => validatePlannerSettings({ ...DEFAULT_PLANNER_SETTINGS, ...patch })).toThrow(message);
  });

  it('names missing fields and a value that is not an object', () => {
    const { jitter: _jitter, batchSize: _batch, ...partial } = DEFAULT_PLANNER_SETTINGS;
    expect(() => validatePlannerSettings(partial)).toThrow('Planner settings are missing jitter, batchSize');
    expect(() => validatePlannerSettings(null)).toThrow('Planner settings must be an object');
  });
});

describe('policy export', () => {
  it('writes the three fields POST /api/outbox/retry-policy reads, then the planning detail', () => {
    const json = JSON.parse(plannerPolicyJson(settings({ jitter: 'equal', backoffMultiplier: 3 })));
    expect(json).toEqual({
      format: 'outboxrelay-retry-plan',
      version: 1,
      retryPolicy: { maxAttempts: 3, backoffBaseMs: 2000, backoffMaxMs: 60_000 },
      leaseSeconds: 5,
      planning: { backoffMultiplier: 3, jitter: 'equal', brokerLatencyMs: 30, failureRatePercent: 10, batchSize: 10 },
    });
  });
});
