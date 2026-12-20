import { rateLimit } from 'express-rate-limit';
import type { Request, RequestHandler } from 'express';
import { sendProblem } from './problem.js';

export interface RateLimitConfig {
  windowMs: number;
  /** Requests per window for relay cycles and batch replays; 0 turns the limit off. */
  expensiveMax: number;
  /** Requests per window for every other route that changes data; 0 turns the limit off. */
  writeMax: number;
}

export const DEFAULT_RATE_LIMITS: RateLimitConfig = { windowMs: 60_000, expensiveMax: 30, writeMax: 120 };

function integerFromEnv(env: Record<string, string | undefined>, name: string, fallback: number, min: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < min) {
    throw new Error(`${name} must be a whole number of at least ${min}, got "${raw}"`);
  }
  return value;
}

export function rateLimitsFromEnv(env: Record<string, string | undefined>): RateLimitConfig {
  return {
    windowMs: integerFromEnv(env, 'RATE_LIMIT_WINDOW_MS', DEFAULT_RATE_LIMITS.windowMs, 1000),
    expensiveMax: integerFromEnv(env, 'RATE_LIMIT_EXPENSIVE_MAX', DEFAULT_RATE_LIMITS.expensiveMax, 0),
    writeMax: integerFromEnv(env, 'RATE_LIMIT_WRITE_MAX', DEFAULT_RATE_LIMITS.writeMax, 0),
  };
}

const passThrough: RequestHandler = (_req, _res, next) => next();

/** One limiter per client address. Answers 429 as a problem with Retry-After in seconds. */
export function limiter(windowMs: number, max: number): RequestHandler {
  if (max === 0) return passThrough;
  return rateLimit({
    windowMs,
    limit: max,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    // Behind a proxy the operator sets TRUST_PROXY; the library's own console warning is not wanted in JSON logs.
    validate: { xForwardedForHeader: false },
    handler: (req, res) => {
      const resetTime = (req as Request & { rateLimit?: { resetTime?: Date } }).rateLimit?.resetTime;
      const seconds = resetTime ? Math.max(1, Math.ceil((resetTime.getTime() - Date.now()) / 1000)) : Math.ceil(windowMs / 1000);
      res.setHeader('Retry-After', String(seconds));
      req.log?.warn({ event: 'request.rate_limited', retryAfter: seconds }, 'rate limit reached');
      sendProblem(req, res, 429, `Too many requests. Try again in ${seconds} seconds.`, { retryAfterSeconds: seconds });
    },
  });
}

export function createLimiters(config: RateLimitConfig): { expensive: RequestHandler; write: RequestHandler } {
  return {
    expensive: limiter(config.windowMs, config.expensiveMax),
    write: limiter(config.windowMs, config.writeMax),
  };
}
