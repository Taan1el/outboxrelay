// Planning math for a retry policy and a lease: pure functions with no DOM, clock or
// randomness, shared by the browser planner and its tests. The delays come from the same
// `backoffDelayMs` and `retryOutcome` the relay and both stores use, so a plan with no jitter
// and a multiplier of 2 matches what the relay does.
import type { RetryPolicy } from './types.js';
import {
  DEFAULT_RETRY_POLICY,
  MAX_BATCH_SIZE,
  MAX_LEASE_SECONDS,
  RETRY_POLICY_LIMITS,
  ValidationError,
  applyRetryPolicy,
  backoffDelayMs,
  retryOutcome,
  validateRetryPolicy,
} from './outbox-logic.js';

export const JITTER_MODES = ['none', 'full', 'equal'] as const;
export type JitterMode = (typeof JITTER_MODES)[number];

export interface PlannerSettings extends RetryPolicy {
  /** Factor each delay is multiplied by after a failure. The relay in this repository uses 2. */
  backoffMultiplier: number;
  /** none: wait the whole delay. full: wait a random time from 0 to the delay. equal: half the delay plus a random half. */
  jitter: JitterMode;
  leaseSeconds: number;
  /** Time one delivery to the broker takes. */
  brokerLatencyMs: number;
  /** Share of delivery attempts that fail, each independently. */
  failureRatePercent: number;
  /** Events leased together; the relay delivers them one after another. */
  batchSize: number;
}

export const PLANNER_LIMITS = {
  backoffMultiplier: { min: 1, max: 10 },
  brokerLatencyMs: { min: 0, max: 60_000 },
  failureRatePercent: { min: 0, max: 100 },
  leaseSeconds: { min: 1, max: MAX_LEASE_SECONDS },
  batchSize: { min: 1, max: MAX_BATCH_SIZE },
} as const;

export const DEFAULT_PLANNER_SETTINGS: Readonly<PlannerSettings> = Object.freeze({
  maxAttempts: 3,
  backoffBaseMs: 2000,
  backoffMultiplier: 2,
  backoffMaxMs: 60_000,
  jitter: 'none',
  leaseSeconds: 5,
  brokerLatencyMs: 30,
  failureRatePercent: 10,
  batchSize: 10,
});

/** The lease must outlast one delivery by this much: a quarter of the latency, at least 250 ms. */
export function leaseMarginMs(brokerLatencyMs: number): number {
  return Math.max(250, Math.ceil(brokerLatencyMs * 0.25));
}

function whole(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new ValidationError(`${field} must be a whole number between ${min} and ${max}`);
  }
  return value;
}

function decimal(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new ValidationError(`${field} must be a number between ${min} and ${max}`);
  }
  return value;
}

/**
 * Reads planner settings from an object. Every field is required; the retry policy fields use
 * the relay's own limits and its rule that the cap is at least the first delay.
 */
export function validatePlannerSettings(input: unknown): PlannerSettings {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new ValidationError('Planner settings must be an object');
  }
  const body = input as Record<string, unknown>;
  const fields = Object.keys(RETRY_POLICY_LIMITS) as Array<keyof RetryPolicy>;
  const missing = [...fields, 'backoffMultiplier', 'jitter', 'leaseSeconds', 'brokerLatencyMs', 'failureRatePercent', 'batchSize'].filter((field) => body[field] === undefined);
  if (missing.length > 0) throw new ValidationError(`Planner settings are missing ${missing.join(', ')}`);
  const policy = applyRetryPolicy(
    DEFAULT_RETRY_POLICY,
    validateRetryPolicy({ maxAttempts: body.maxAttempts, backoffBaseMs: body.backoffBaseMs, backoffMaxMs: body.backoffMaxMs }),
  );
  if (typeof body.jitter !== 'string' || !(JITTER_MODES as readonly string[]).includes(body.jitter)) {
    throw new ValidationError(`jitter must be one of ${JITTER_MODES.join(', ')}`);
  }
  const limits = PLANNER_LIMITS;
  return {
    ...policy,
    backoffMultiplier: decimal(body.backoffMultiplier, 'backoffMultiplier', limits.backoffMultiplier.min, limits.backoffMultiplier.max),
    jitter: body.jitter as JitterMode,
    leaseSeconds: whole(body.leaseSeconds, 'leaseSeconds', limits.leaseSeconds.min, limits.leaseSeconds.max),
    brokerLatencyMs: whole(body.brokerLatencyMs, 'brokerLatencyMs', limits.brokerLatencyMs.min, limits.brokerLatencyMs.max),
    failureRatePercent: decimal(body.failureRatePercent, 'failureRatePercent', limits.failureRatePercent.min, limits.failureRatePercent.max),
    batchSize: whole(body.batchSize, 'batchSize', limits.batchSize.min, limits.batchSize.max),
  };
}

export interface DelayRange {
  minMs: number;
  typicalMs: number;
  maxMs: number;
}

export interface RetryStep extends DelayRange {
  /** 1 for the wait after the first failed attempt. */
  retry: number;
  /** The delay before jitter. */
  baseMs: number;
}

/** What jitter does to one delay: the spread it can wait and the average wait. */
export function jitterRange(delayMs: number, jitter: JitterMode): DelayRange {
  if (jitter === 'full') return { minMs: 0, typicalMs: delayMs / 2, maxMs: delayMs };
  if (jitter === 'equal') return { minMs: delayMs / 2, typicalMs: (delayMs * 3) / 4, maxMs: delayMs };
  return { minMs: delayMs, typicalMs: delayMs, maxMs: delayMs };
}

export interface LeaseWarning {
  kind: 'latency-margin' | 'batch-attempt';
  message: string;
}

export interface LeaseCheck {
  leaseMs: number;
  marginMs: number;
  /** The last event of a batch is delivered after the ones before it: batch size times the latency. */
  longestAttemptMs: number;
  /** The shortest whole-second lease that clears both checks. */
  recommendedLeaseSeconds: number;
  warnings: LeaseWarning[];
}

function seconds(ms: number): string {
  const value = ms / 1000;
  return `${Number.isInteger(value) ? value : value.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')} s`;
}

export function checkLease(settings: Pick<PlannerSettings, 'leaseSeconds' | 'brokerLatencyMs' | 'batchSize'>): LeaseCheck {
  const leaseMs = settings.leaseSeconds * 1000;
  const marginMs = leaseMarginMs(settings.brokerLatencyMs);
  const longestAttemptMs = settings.batchSize * settings.brokerLatencyMs;
  const needed = Math.max(settings.brokerLatencyMs + marginMs, longestAttemptMs + marginMs);
  const recommendedLeaseSeconds = Math.max(1, Math.ceil(needed / 1000));
  const warnings: LeaseWarning[] = [];
  if (leaseMs < settings.brokerLatencyMs + marginMs) {
    warnings.push({
      kind: 'latency-margin',
      message: `The lease (${seconds(leaseMs)}) is shorter than one delivery (${seconds(settings.brokerLatencyMs)}) plus a margin of ${seconds(marginMs)}. A slow delivery can outlast its lease, and the event is delivered again.`,
    });
  }
  if (leaseMs < longestAttemptMs) {
    warnings.push({
      kind: 'batch-attempt',
      message: `The lease (${seconds(leaseMs)}) is shorter than the longest single attempt (${seconds(longestAttemptMs)}: ${settings.batchSize} events delivered one after another at ${seconds(settings.brokerLatencyMs)} each). The last events of a batch lose their lease before they are delivered, and another cycle delivers them again.`,
    });
  }
  return { leaseMs, marginMs, longestAttemptMs, recommendedLeaseSeconds, warnings };
}

export interface RetryPlan {
  schedule: RetryStep[];
  /** Total of the waits between attempts. */
  waits: DelayRange;
  /** From the start of the first attempt to the end of the last: the waits plus every attempt's latency. */
  timeToDeadLetter: DelayRange;
  /** Share of events (0 to 1) that fail every attempt. */
  deadLetterShare: number;
  averageAttempts: number;
  lease: LeaseCheck;
  /** Parts of the plan the relay in this repository does not do, so the plan is not what it runs. */
  notes: string[];
}

/** The retry schedule, time to dead-letter, dead-letter share and lease check for validated settings. */
export function planRetries(settings: PlannerSettings): RetryPlan {
  const policy: RetryPolicy = { maxAttempts: settings.maxAttempts, backoffBaseMs: settings.backoffBaseMs, backoffMaxMs: settings.backoffMaxMs };
  const schedule: RetryStep[] = Array.from({ length: settings.maxAttempts - 1 }, (_, index) => {
    const baseMs = backoffDelayMs(index + 1, policy, settings.backoffMultiplier);
    return { retry: index + 1, baseMs, ...jitterRange(baseMs, settings.jitter) };
  });
  const sum = (pick: (step: RetryStep) => number) => schedule.reduce((total, step) => total + pick(step), 0);
  const waits: DelayRange = { minMs: sum((s) => s.minMs), typicalMs: sum((s) => s.typicalMs), maxMs: sum((s) => s.maxMs) };
  const attemptsMs = settings.maxAttempts * settings.brokerLatencyMs;
  const outcome = retryOutcome(policy, settings.failureRatePercent);
  const notes: string[] = [];
  if (settings.backoffMultiplier !== 2) notes.push(`The relay in this repository doubles the delay after each failure; a multiplier of ${settings.backoffMultiplier} is for planning only.`);
  if (settings.jitter !== 'none') notes.push('The relay in this repository adds no jitter; the spread shown is what adding it would do.');
  return {
    schedule,
    waits,
    timeToDeadLetter: { minMs: waits.minMs + attemptsMs, typicalMs: waits.typicalMs + attemptsMs, maxMs: waits.maxMs + attemptsMs },
    deadLetterShare: outcome.deadLetterShare,
    averageAttempts: outcome.averageAttempts,
    lease: checkLease(settings),
    notes,
  };
}

/**
 * The chosen policy as JSON. `retryPolicy` is a valid body for `POST /api/outbox/retry-policy`;
 * the rest is planning detail the relay does not read.
 */
export function plannerPolicyJson(settings: PlannerSettings): string {
  return `${JSON.stringify({
    format: 'outboxrelay-retry-plan',
    version: 1,
    retryPolicy: { maxAttempts: settings.maxAttempts, backoffBaseMs: settings.backoffBaseMs, backoffMaxMs: settings.backoffMaxMs },
    leaseSeconds: settings.leaseSeconds,
    planning: {
      backoffMultiplier: settings.backoffMultiplier,
      jitter: settings.jitter,
      brokerLatencyMs: settings.brokerLatencyMs,
      failureRatePercent: settings.failureRatePercent,
      batchSize: settings.batchSize,
    },
  }, null, 2)}\n`;
}
