import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { NextFunction, Request, Response } from 'express';
import pino, { type DestinationStream, type Logger } from 'pino';
import { pinoHttp } from 'pino-http';

const LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'];

/** Fields that must never reach a log line, wherever they appear one level down. */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'res.headers["set-cookie"]',
  'authorization',
  'cookie',
  'password',
  'token',
  'secret',
  'apiKey',
  '*.authorization',
  '*.cookie',
  '*.password',
  '*.token',
  '*.secret',
  '*.apiKey',
  '*.connectionString',
];

const MAX_LOGGED_URL = 200;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/** LOG_LEVEL when it names a level; otherwise silent under test and info everywhere else. */
export function logLevelFromEnv(env: Record<string, string | undefined>): string {
  const requested = env.LOG_LEVEL?.trim().toLowerCase();
  if (requested && LEVELS.includes(requested)) return requested;
  return env.NODE_ENV === 'test' || env.VITEST ? 'silent' : 'info';
}

export function createLogger(options: { level?: string; destination?: DestinationStream } = {}): Logger {
  return pino(
    {
      level: options.level ?? logLevelFromEnv(process.env),
      base: { service: 'outboxrelay' },
      redact: { paths: REDACT_PATHS, censor: '[Redacted]' },
      timestamp: pino.stdTimeFunctions.isoTime,
    },
    options.destination,
  );
}

/** Line breaks and control characters out, length capped, so one request cannot forge or flood a log line. */
export function cleanForLog(value: string, max: number = MAX_LOGGED_URL): string {
  // eslint-disable-next-line no-control-regex
  const flat = value.replace(/[\u0000-\u001f\u007f]/g, ' ');
  return flat.length > max ? `${flat.slice(0, max)}...` : flat;
}

/** A caller's X-Request-Id when it is short and plain; otherwise a new one. */
export function requestIdFrom(header: string | string[] | undefined): string {
  const candidate = Array.isArray(header) ? header[0] : header;
  return candidate && REQUEST_ID_PATTERN.test(candidate) ? candidate : randomUUID();
}

/** Gives every request an id, answers with it in X-Request-Id and makes it the log id. */
export function requestId() {
  return (req: Request, res: Response, next: NextFunction): void => {
    const id = requestIdFrom(req.headers['x-request-id']);
    req.id = id;
    res.setHeader('X-Request-Id', id);
    next();
  };
}

/** One log line per request. Reads that succeed are debug so the console's own polling stays quiet. */
export function requestLogger(logger: Logger) {
  return pinoHttp({
    logger,
    genReqId: (req: IncomingMessage) => (req as Request).id,
    customLogLevel: (req: IncomingMessage, res: ServerResponse, error?: Error) => {
      if (error || res.statusCode >= 500) return 'error';
      if (res.statusCode >= 400) return 'warn';
      return req.method === 'GET' || req.method === 'HEAD' ? 'debug' : 'info';
    },
    serializers: {
      req: (req: { id?: string | number; method?: string; url?: string }) => ({
        id: req.id,
        method: req.method,
        url: cleanForLog(req.url ?? ''),
      }),
      res: (res: { statusCode?: number }) => ({ statusCode: res.statusCode }),
    },
  });
}
