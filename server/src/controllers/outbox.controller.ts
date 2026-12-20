import type { Request, Response } from 'express';
import { OutboxService } from '../services/outbox.service.js';
import { sendProblem } from '../lib/problem.js';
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
    const payload = validateOrderPayload(req.body);
    const result = this.outboxService.createOrder(payload);
    res.status(201).json({ success: true, data: result });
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
    res.json({ success: true, data: this.outboxService.getRetryPolicy() });
  };

  public setRetryPolicy = (req: Request, res: Response) => {
    const patch = validateRetryPolicy(req.body);
    res.json({ success: true, data: this.outboxService.setRetryPolicy(patch) });
  };

  public resetRetryPolicy = (_req: Request, res: Response) => {
    res.json({ success: true, data: this.outboxService.resetRetryPolicy() });
  };

  public setBrokerFaultConfig = (req: Request, res: Response) => {
    const patch = validateFaultConfig(req.body);
    res.json({ success: true, data: this.outboxService.setBrokerFaultConfig(patch) });
  };
}

