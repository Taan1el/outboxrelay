import { afterEach, describe, expect, it, vi } from 'vitest';
import { OutboxDatabase } from '../src/db/database.js';
import { InMemoryOutbox } from '../../shared/in-memory-outbox.js';
import { backoffDelayMs, buildOrderWithEvent, retryOutcome, retrySchedule } from '../../shared/outbox-logic.js';
import { runRelayCycle } from '../../shared/relay.js';
import { checkLease, planRetries, type PlannerSettings } from '../../shared/retry-planner.js';
import type { RetryPolicy } from '../../shared/types.js';

const START = Date.parse('2026-12-01T08:00:00Z');

function settingsFor(policy: RetryPolicy, extra: Partial<PlannerSettings> = {}): PlannerSettings {
  return {
    ...policy,
    backoffMultiplier: 2,
    jitter: 'none',
    leaseSeconds: 5,
    brokerLatencyMs: 0,
    failureRatePercent: 50,
    batchSize: 10,
    ...extra,
  };
}

function newEvent(store: OutboxDatabase | InMemoryOutbox, id: string) {
  const { order, event } = buildOrderWithEvent(
    { customerId: 'plan', items: [{ name: 'Parcel', quantity: 1, unitPriceEur: 10 }] },
    { orderId: `order_${id}`, eventId: id },
    new Date(START),
  );
  store.createOrderWithOutboxEvent(order, event);
  return event;
}

describe.each(['sqlite', 'memory'] as const)('%s store and the retry planner', (kind) => {
  let db: OutboxDatabase | undefined;
  afterEach(() => { db?.close(); db = undefined; vi.useRealTimers(); });

  const make = () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(START);
    const store = kind === 'sqlite' ? (db = new OutboxDatabase(':memory:')) : new InMemoryOutbox();
    store.leasePendingEvents(300, 100);
    return store;
  };

  it.each<RetryPolicy>([
    { maxAttempts: 3, backoffBaseMs: 2000, backoffMaxMs: 60_000 },
    { maxAttempts: 6, backoffBaseMs: 500, backoffMaxMs: 3000 },
    { maxAttempts: 10, backoffBaseMs: 100, backoffMaxMs: 600_000 },
    { maxAttempts: 1, backoffBaseMs: 100, backoffMaxMs: 100 },
  ])('plans the same waits and the same dead-letter point the store runs for %j', (policy) => {
    const store = make();
    const event = newEvent(store, 'event_parity');
    const plan = planRetries(settingsFor(policy));
    expect(plan.schedule).toHaveLength(policy.maxAttempts - 1);

    const waits: number[] = [];
    let failures = 0;
    let status = 'PENDING';
    while (status !== 'DEAD_LETTER') {
      const leased = store.leasePendingEvents(5, 1);
      expect(leased).toHaveLength(1);
      status = store.markEventFailed(event.id, 'broker down', policy, leased[0].leasedUntil!).status;
      failures += 1;
      const row = store.getOutboxEvents().find((candidate) => candidate.id === event.id)!;
      if (status === 'PENDING') {
        waits.push(row.availableAt! - Date.now());
        vi.setSystemTime(row.availableAt!);
      }
    }
    expect(failures).toBe(policy.maxAttempts);
    expect(waits).toEqual(plan.schedule.map((step) => step.baseMs));
    expect(waits).toEqual(retrySchedule(policy));
    expect(Date.now() - START).toBe(plan.timeToDeadLetter.typicalMs);
    expect(plan.timeToDeadLetter.minMs).toBe(plan.timeToDeadLetter.maxMs);
  });

  it('loses the lease of the last event of a batch exactly when the plan warns, and not otherwise', async () => {
    const cases = [
      { leaseSeconds: 1, batchSize: 3, latency: 400, warns: true, delivered: 2 },
      { leaseSeconds: 2, batchSize: 3, latency: 400, warns: false, delivered: 3 },
      { leaseSeconds: 1, batchSize: 2, latency: 500, warns: false, delivered: 2 },
    ];
    for (const { leaseSeconds, batchSize, latency, warns, delivered } of cases) {
      db?.close();
      const store = make();
      for (let i = 0; i < batchSize; i += 1) newEvent(store, `event_batch_${i}`);
      const check = checkLease({ leaseSeconds, brokerLatencyMs: latency, batchSize });
      expect(check.warnings.some((warning) => warning.kind === 'batch-attempt')).toBe(warns);
      const result = await runRelayCycle(
        store,
        { mode: 'HEALTHY', failureRatePercent: 0, simulatedLatencyMs: latency },
        { batchSize, leaseSeconds },
        { now: Date.now, random: () => 0, sleep: async (ms) => { vi.setSystemTime(Date.now() + ms); } },
        { batchSize, leaseSeconds },
      );
      expect(result.dispatchedCount).toBe(delivered);
    }
  });
});

describe('the delay and outcome math the planner reuses', () => {
  it('keeps backoffDelayMs unchanged for the relay and only varies it when a multiplier is passed', () => {
    const policy = { maxAttempts: 5, backoffBaseMs: 2000, backoffMaxMs: 60_000 };
    expect([1, 2, 3, 4, 5, 6].map((attempt) => backoffDelayMs(attempt, policy))).toEqual([2000, 4000, 8000, 16_000, 32_000, 60_000]);
    expect([1, 2, 3].map((attempt) => backoffDelayMs(attempt, policy, 3))).toEqual([2000, 6000, 18_000]);
  });

  it('reports the same dead-letter share as retryOutcome', () => {
    const policy = { maxAttempts: 4, backoffBaseMs: 1000, backoffMaxMs: 8000 };
    const plan = planRetries(settingsFor(policy, { failureRatePercent: 30 }));
    const outcome = retryOutcome(policy, 30);
    expect(plan.deadLetterShare).toBe(outcome.deadLetterShare);
    expect(plan.averageAttempts).toBe(outcome.averageAttempts);
    expect(plan.waits.typicalMs).toBe(outcome.retryWindowMs);
  });
});
