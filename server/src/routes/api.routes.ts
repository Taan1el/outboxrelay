import { Router, type RequestHandler } from 'express';
import { OutboxController } from '../controllers/outbox.controller.js';
import { OutboxService } from '../services/outbox.service.js';
import { route } from '../lib/problem.js';
import { ValidationError } from '../../../shared/outbox-logic.js';

export interface ApiLimiters {
  /** Relay cycles and batch replays. */
  expensive: RequestHandler;
  /** Every other route that changes data. */
  write: RequestHandler;
}

/** Rejects a query string parameter that is not on the list, so a typo fails instead of being ignored. */
function allowQuery(...allowed: string[]): RequestHandler {
  return (req, _res, next) => {
    const unknown = Object.keys(req.query).find((key) => !allowed.includes(key));
    next(unknown === undefined ? undefined : new ValidationError(`Unknown query parameter: ${unknown.slice(0, 40)}`));
  };
}

export function createApiRouter(service: OutboxService, limiters: ApiLimiters): Router {
  const router = Router();
  const controller = new OutboxController(service);
  const noQuery = allowQuery();
  const { expensive, write } = limiters;

  // Health check
  router.get('/health', noQuery, (_req, res) => {
    const stats = service.getStats();
    res.json({
      status: 'ok',
      service: 'OutboxRelay',
      totalOrders: stats.totalOrders,
      pendingEvents: stats.pendingEvents,
      successRate: stats.deliverySuccessRate,
      brokerMode: stats.brokerMode,
    });
  });

  // Telemetry & Stats
  router.get('/stats', noQuery, route(controller.getStats));

  // Orders (Business Entity)
  router.get('/orders', noQuery, route(controller.getOrders));
  router.post('/orders', noQuery, write, route(controller.createOrder));

  // Outbox Events
  router.get('/outbox/events', allowQuery('status'), route(controller.getOutboxEvents));
  router.post('/outbox/poll', noQuery, expensive, route(controller.triggerPoll));
  router.post('/outbox/events/:id/retry', noQuery, write, route(controller.retryDeadLetter));
  router.post('/outbox/dead-letters/retry', noQuery, expensive, route(controller.retryDeadLetters));

  // Retry policy for failed deliveries
  router.get('/outbox/retry-policy', noQuery, route(controller.getRetryPolicy));
  router.post('/outbox/retry-policy', noQuery, write, route(controller.setRetryPolicy));
  router.delete('/outbox/retry-policy', noQuery, write, route(controller.resetRetryPolicy));

  // Consumer Inbox Audit
  router.get('/consumer/inbox', noQuery, route(controller.getConsumerInbox));

  // Broker Fault Injection
  router.post('/broker/fault-config', noQuery, write, route(controller.setBrokerFaultConfig));

  return router;
}
