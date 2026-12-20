import { createHash } from 'node:crypto';
import type { Request, Response } from 'express';
import type { RetryPolicy } from '../../../shared/types.js';
import { IdempotencyKeyReuseError, OutboxService } from '../services/outbox.service.js';
import { HttpError, sendProblem } from '../lib/problem.js';
import {
  ValidationError,
  validateEventId,
  validateFaultConfig,
  validateOrderPayload,
  validatePollRequest,
  validateRetryBatch,
  validateRetryPolicy,
} from '../../../shared/outbox-logic.js';

const STATUS_FILTERS = ['ALL', 'PENDING', 'LEASED', 'PUBLISHED', 'DEAD_LETTER'];

/** Printable ASCII without spaces, up to 255 characters: a UUID or any token a client makes up. */
const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7e]{1,255}$/;

function idempotencyKeyFrom(req: Request): string | undefined {
  const key = req.headers['idempotency-key'];
  if (key === undefined) return undefined;
  if (typeof key !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(key)) {
    throw new ValidationError('Idempotency-Key must be 1 to 255 visible characters with no spaces');
  }
  return key;
}

/** A strong ETag for the retry policy: it changes exactly when one of the three values does. */
export function retryPolicyETag(policy: RetryPolicy): string {
  const digest = createHash('sha256').update(JSON.stringify([policy.maxAttempts, policy.backoffBaseMs, policy.backoffMaxMs])).digest('hex');
  return `"rp-${digest.slice(0, 24)}"`;
}

/**
 * Handlers throw instead of answering failures: the error handler in lib/problem.ts turns a
 * thrown error into the response, so no handler can leak one by accident.
 */
export class OutboxController {
  constructor(private outboxService: OutboxService) {}

  public getStats = (_req: Request, res: Response) => {
    res.json({ success: true, data: this.outboxService.getStats() });
  };

  public getOrders = (_req: Request, res: Response) => {
    res.json({ success: true, data: this.outboxService.getOrders() });
  };

  public createOrder = (req: Request, res: Response) => {
    const key = idempotencyKeyFrom(req);
    const payload = validateOrderPayload(req.body);
    try {
      const { result, replayed } = this.outboxService.createOrderOnce(payload, key);
      // A replay answers exactly as the first request did, and says so in a header.
      if (replayed) res.setHeader('Idempotent-Replayed', 'true');
      res.status(201).json({ success: true, data: result });
    } catch (error) {
      if (error instanceof IdempotencyKeyReuseError) throw new HttpError(422, error.message);
      throw error;
    }
  };

  public getOutboxEvents = (req: Request, res: Response) => {
    const status = req.query.status;
    if (status !== undefined && (typeof status !== 'string' || !STATUS_FILTERS.includes(status))) {
      throw new ValidationError(`status must be one of ${STATUS_FILTERS.join(', ')}`);
    }
    res.json({ success: true, data: this.outboxService.getOutboxEvents(status) });
  };

  public triggerPoll = async (req: Request, res: Response) => {
    const { batchSize, leaseSeconds } = validatePollRequest(req.body);
    const result = await this.outboxService.pollAndRelay(batchSize, leaseSeconds);
    res.json({ success: true, data: result });
  };

  public retryDeadLetter = (req: Request, res: Response) => {
    const eventId = validateEventId(req.params.id);
    if (!this.outboxService.retryDeadLetterEvent(eventId)) {
      sendProblem(req, res, 404, `Event '${eventId}' not found in DEAD_LETTER status`);
      return;
    }
    res.json({ success: true, message: `Event ${eventId} reset to PENDING for retry` });
  };

  public retryDeadLetters = (req: Request, res: Response) => {
    const ids = validateRetryBatch(req.body);
    res.json({ success: true, data: this.outboxService.retryDeadLetterEvents(ids) });
  };

  public getConsumerInbox = (_req: Request, res: Response) => {
    res.json({ success: true, data: this.outboxService.getConsumerInbox() });
  };

  public getRetryPolicy = (_req: Request, res: Response) => {
    const policy = this.outboxService.getRetryPolicy();
    res.setHeader('ETag', retryPolicyETag(policy));
    res.json({ success: true, data: policy });
  };

  /**
   * If-Match is optional: callers that send it get 412 when someone else changed the policy
   * after they read it; callers that do not keep the old last-write-wins behavior.
   */
  private requireCurrentPolicy(req: Request, res: Response): void {
    const header = req.headers['if-match'];
    if (header === undefined) return;
    const current = retryPolicyETag(this.outboxService.getRetryPolicy());
    const offered = header.split(',').map((tag) => tag.trim());
    if (offered.includes('*') || offered.includes(current)) return;
    res.setHeader('ETag', current);
    throw new HttpError(412, 'The retry policy changed since you read it. Read it again, then repeat your change.');
  }

  public setRetryPolicy = (req: Request, res: Response) => {
    this.requireCurrentPolicy(req, res);
    const patch = validateRetryPolicy(req.body);
    const policy = this.outboxService.setRetryPolicy(patch);
    res.setHeader('ETag', retryPolicyETag(policy));
    res.json({ success: true, data: policy });
  };

  public resetRetryPolicy = (req: Request, res: Response) => {
    this.requireCurrentPolicy(req, res);
    const policy = this.outboxService.resetRetryPolicy();
    res.setHeader('ETag', retryPolicyETag(policy));
    res.json({ success: true, data: policy });
  };

  public setBrokerFaultConfig = (req: Request, res: Response) => {
    const patch = validateFaultConfig(req.body);
    res.json({ success: true, data: this.outboxService.setBrokerFaultConfig(patch) });
  };
}

