import { OutboxDatabase } from '../db/database.js';
import { createHash, randomUUID } from 'node:crypto';
import type {
  Order,
  OutboxEvent,
  CreateOrderPayload,
  BrokerFaultConfig,
  ConsumerInboxItem,
  OutboxStats,
  PollCycleResult,
  RetryBatchResult,
  RetryPolicy,
} from '../../../shared/types.js';
import {
  DEFAULT_BATCH_SIZE,
  DEFAULT_LEASE_SECONDS,
  PollOptionsError,
  applyFaultConfig,
  applyRetryPolicy,
  buildOrderWithEvent,
  retryPolicyFromEnv,
} from '../../../shared/outbox-logic.js';
import { runRelayCycle } from '../../../shared/relay.js';

export { PollOptionsError };

/** The Idempotency-Key was used before for a different order. */
export class IdempotencyKeyReuseError extends Error {
  constructor() {
    super('This Idempotency-Key was already used with a different order. Send a new key for a new order.');
  }
}

/** Same order, same hash: customer, items in order and currency, with the default currency filled in. */
export function orderFingerprint(payload: CreateOrderPayload): string {
  const canonical = JSON.stringify({
    customerId: payload.customerId,
    currency: payload.currency ?? 'EUR',
    items: payload.items.map((item) => ({ name: item.name, quantity: item.quantity, unitPriceEur: item.unitPriceEur })),
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export class OutboxService {
  private db: OutboxDatabase;
  private brokerFaultConfig: BrokerFaultConfig = {
    mode: 'HEALTHY',
    failureRatePercent: 0,
    simulatedLatencyMs: 30,
  };
  /** The policy used when none is saved: from the RETRY_* environment variables or built in. */
  private startupRetryPolicy: RetryPolicy;
  private retryPolicy: RetryPolicy;
  private pollTimer: NodeJS.Timeout | null = null;
  private isPolling = false;

  constructor(db?: OutboxDatabase, autoStart: boolean = true, env: Record<string, string | undefined> = process.env) {
    this.db = db || new OutboxDatabase();
    this.startupRetryPolicy = retryPolicyFromEnv(env);
    this.retryPolicy = this.db.getSavedRetryPolicy() ?? { ...this.startupRetryPolicy };
    if (autoStart) this.startBackgroundPoller(pollIntervalFromEnv(process.env.POLL_INTERVAL_MS));
  }

  public startBackgroundPoller(intervalMs: number = 2500): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(async () => {
      if (this.isPolling) return;
      this.isPolling = true;
      try {
        await this.pollAndRelay();
      } catch {
        // A failed background cycle is retried on the next tick.
      } finally {
        this.isPolling = false;
      }
    }, intervalMs);
  }

  public stopBackgroundPoller(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /**
   * Writes the order row and its outbox event in one SQLite transaction, so either both
   * exist or neither does.
   */
  public createOrder(payload: CreateOrderPayload): { order: Order; event: OutboxEvent } {
    return this.createOrderOnce(payload).result;
  }

  /**
   * Creates the order once per Idempotency-Key. A repeat with the same order returns the
   * first response (`replayed` is true) and writes nothing; a repeat with a different order
   * throws IdempotencyKeyReuseError. Without a key this is the same as createOrder. The check
   * and the insert run in one synchronous call, so two requests cannot both be in flight.
   */
  public createOrderOnce(
    payload: CreateOrderPayload,
    idempotencyKey?: string,
  ): { result: { order: Order; event: OutboxEvent }; replayed: boolean } {
    const fingerprint = idempotencyKey ? orderFingerprint(payload) : '';
    if (idempotencyKey) {
      const saved = this.db.findIdempotencyKey(idempotencyKey);
      if (saved) {
        if (saved.fingerprint !== fingerprint) throw new IdempotencyKeyReuseError();
        return { result: JSON.parse(saved.responseJson), replayed: true };
      }
    }
    const stamp = randomUUID();
    const result = buildOrderWithEvent(payload, { orderId: `ord_${stamp}`, eventId: `evt_${stamp}` }, new Date());
    this.db.createOrderWithOutboxEvent(
      result.order,
      result.event,
      idempotencyKey ? { key: idempotencyKey, fingerprint, responseJson: JSON.stringify(result) } : undefined,
    );
    return { result, replayed: false };
  }

  /**
   * One relay cycle: lease due events (pending, or leased with an expired lease), hand them to
   * the simulated broker and record the outcome. Delivery is at-least-once: an event whose
   * lease expires before it is marked published can be delivered again.
   */
  public async pollAndRelay(
    batchSize?: unknown,
    leaseDurationSeconds?: unknown,
  ): Promise<PollCycleResult> {
    return runRelayCycle(
      this.db,
      this.brokerFaultConfig,
      { batchSize, leaseSeconds: leaseDurationSeconds },
      {
        random: Math.random,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        now: () => performance.now(),
      },
      { batchSize: DEFAULT_BATCH_SIZE, leaseSeconds: DEFAULT_LEASE_SECONDS },
      this.retryPolicy,
    );
  }

  public retryDeadLetterEvent(eventId: string): boolean {
    return this.db.retryDeadLetterEvent(eventId);
  }

  public retryDeadLetterEvents(eventIds: string[]): RetryBatchResult {
    return this.db.retryDeadLetterEvents(eventIds);
  }

  public setBrokerFaultConfig(config: Partial<BrokerFaultConfig>): BrokerFaultConfig {
    this.brokerFaultConfig = applyFaultConfig(this.brokerFaultConfig, config);
    return this.brokerFaultConfig;
  }

  public getRetryPolicy(): RetryPolicy {
    return { ...this.retryPolicy };
  }

  /**
   * Changes how later failures are retried. Events already waiting keep their scheduled retry
   * time; the new attempt limit and backoff apply from their next failure on. The policy is
   * saved in the database, so a restart keeps it.
   */
  public setRetryPolicy(patch: Partial<RetryPolicy>): RetryPolicy {
    const next = applyRetryPolicy(this.retryPolicy, patch);
    this.db.saveRetryPolicy(next);
    this.retryPolicy = next;
    return this.getRetryPolicy();
  }

  /** Forgets the saved policy and goes back to the startup default (environment or built in). */
  public resetRetryPolicy(): RetryPolicy {
    this.db.clearSavedRetryPolicy();
    this.retryPolicy = { ...this.startupRetryPolicy };
    return this.getRetryPolicy();
  }

  /** Throws when the database cannot answer; used by the readiness probe. */
  public ping(): void {
    this.db.ping();
  }

  /** Stops the background poller and closes the database. A cycle cut short is retried: its leases expire. */
  public close(): void {
    this.stopBackgroundPoller();
    this.db.close();
  }

  public getOrders(): Order[] {
    return this.db.getOrders();
  }

  public getOutboxEvents(statusFilter?: string): OutboxEvent[] {
    return this.db.getOutboxEvents(statusFilter);
  }

  public getConsumerInbox(): ConsumerInboxItem[] {
    return this.db.getConsumerInbox();
  }

  public getStats(): OutboxStats {
    return { ...this.db.getStats(), brokerMode: this.brokerFaultConfig.mode, brokerFailureRatePercent: this.brokerFaultConfig.failureRatePercent, retryPolicy: this.getRetryPolicy() };
  }
}

export function pollIntervalFromEnv(value: string | undefined): number {
  if (value === undefined || !/^[1-9]\d*$/.test(value)) return 2500;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 100 && parsed <= 2_147_483_647 ? parsed : 2500;
}
