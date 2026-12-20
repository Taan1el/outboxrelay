import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import type { Logger } from 'pino';
import { createApiRouter } from './routes/api.routes.js';
import { OutboxService } from './services/outbox.service.js';
import { repoRoot } from './lib/repoPaths.js';
import { createLogger, requestId, requestLogger } from './lib/logger.js';
import { apiNotFound, errorHandler, sendProblem } from './lib/problem.js';
import {
  JSON_BODY_LIMIT,
  JSON_MEDIA_TYPES,
  corsFor,
  corsOriginsFromEnv,
  requireJsonBody,
  securityHeaders,
  trustProxyFromEnv,
} from './lib/security.js';
import { createLimiters, rateLimitsFromEnv, type RateLimitConfig } from './lib/rateLimit.js';
import type { Lifecycle } from './lib/lifecycle.js';

export interface AppOptions {
  /** Where settings come from; defaults to process.env. */
  env?: Record<string, string | undefined>;
  logger?: Logger;
  /** Overrides the RATE_LIMIT_* variables. */
  rateLimits?: RateLimitConfig;
}

export function createApp(outboxService?: OutboxService, options: AppOptions = {}) {
  const env = options.env ?? process.env;
  const app = express();
  const service = outboxService || new OutboxService();
  const logger = options.logger ?? createLogger();
  const lifecycle: Lifecycle = { shuttingDown: false };

  app.disable('x-powered-by');
  // Off unless TRUST_PROXY names a number of hops; `true` would let any client claim any address.
  const hops = trustProxyFromEnv(env.TRUST_PROXY);
  if (hops > 0) app.set('trust proxy', hops);

  app.use(requestId());
  app.use(requestLogger(logger));
  app.use(securityHeaders());
  // While shutting down, ask clients to leave their keep-alive connections.
  app.use((_req, res, next) => {
    if (lifecycle.shuttingDown) res.setHeader('Connection', 'close');
    next();
  });

  // Cross-origin calls are refused unless CORS_ORIGINS lists the origin.
  const cross = corsFor(corsOriginsFromEnv(env.CORS_ORIGINS));
  if (cross) app.use('/api', cross);

  // Liveness never touches the database; readiness does, and fails while shutting down.
  app.get('/livez', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ status: 'ok' });
  });
  app.get('/readyz', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (lifecycle.shuttingDown) {
      sendProblem(req, res, 503, 'The server is shutting down.');
      return;
    }
    try {
      service.ping();
    } catch (error) {
      req.log?.error({ err: error, event: 'readiness.failed' }, 'database check failed');
      sendProblem(req, res, 503, 'The database is not available.');
      return;
    }
    res.json({ status: 'ready' });
  });

  const limiters = createLimiters(options.rateLimits ?? rateLimitsFromEnv(env));
  app.use('/api', requireJsonBody(), express.json({ limit: JSON_BODY_LIMIT, type: JSON_MEDIA_TYPES }));
  app.use('/api', createApiRouter(service, limiters));
  app.use('/api', apiNotFound);

  // Serve static client build if present
  // Located from the repository root, not process.cwd(), so it works from source, from
  // the compiled build and inside the Docker image.
  const clientDistPath = path.resolve(repoRoot(), 'client', 'dist');
  if (fs.existsSync(clientDistPath)) {
    app.use(express.static(clientDistPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(clientDistPath, 'index.html'));
    });
  }

  // Without a client build there is no page to serve; answer as a problem, not with the default HTML page that replaces our headers.
  app.use((req, res) => sendProblem(req, res, 404, 'Not found'));

  app.use(errorHandler);

  return { app, outboxService: service, lifecycle, logger };
}
