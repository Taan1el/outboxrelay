import cors from 'cors';
import helmet from 'helmet';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { HttpError } from './problem.js';

/**
 * The Content-Security-Policy of the Pages build (client/localBuild.ts, LOCAL_CSP), so the
 * client behaves the same when this server hands out its HTML. A test keeps the two equal.
 */
export const CLIENT_CSP = "default-src 'self'; connect-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self'; script-src 'self'; base-uri 'self'; form-action 'none'";

/** Largest JSON body any route accepts. A full batch replay (500 ids of 100 characters) is about 52 KB. */
export const JSON_BODY_LIMIT = '64kb';

/** The media types a body may use: JSON and any structured-syntax +json type. */
export const JSON_MEDIA_TYPES = ['application/json', 'application/*+json'];

const helmetHeaders = helmet({
  contentSecurityPolicy: false,
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  crossOriginOpenerPolicy: { policy: 'same-origin' },
  strictTransportSecurity: { maxAge: 31_536_000, includeSubDomains: true },
});

/** Security headers on every response, and `no-store` on the API so a proxy never keeps its data. */
export function securityHeaders(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    helmetHeaders(req, res, () => {
      res.setHeader('Content-Security-Policy', CLIENT_CSP);
      res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
      if (req.path.startsWith('/api') || req.originalUrl.startsWith('/api')) {
        res.setHeader('Cache-Control', 'no-store');
      }
      next();
    });
  };
}

/** A request that carries a body must say it is JSON; anything else gets 415 before a route sees it. */
export function requireJsonBody(): RequestHandler {
  return (req, _res, next) => {
    const length = Number(req.headers['content-length'] ?? 0);
    const hasBody = req.headers['transfer-encoding'] !== undefined || length > 0;
    if (hasBody && !req.is(JSON_MEDIA_TYPES)) {
      next(new HttpError(415, 'Send the body as application/json.'));
      return;
    }
    next();
  };
}

/** The number of proxy hops to trust for the client address. Unset, 0 or false means none; `true` is never accepted. */
export function trustProxyFromEnv(value: string | undefined): number {
  const raw = value?.trim().toLowerCase();
  if (!raw || raw === '0' || raw === 'false') return 0;
  if (!/^\d+$/.test(raw) || Number(raw) > 32) {
    throw new Error(`TRUST_PROXY must be a number of proxy hops between 0 and 32, got "${value}"`);
  }
  return Number(raw);
}

/** Origins allowed to call the API from another site. Empty (the default) means CORS stays off. */
export function corsOriginsFromEnv(value: string | undefined): string[] {
  const origins = (value ?? '').split(',').map((item) => item.trim()).filter(Boolean);
  for (const origin of origins) {
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      throw new Error(`CORS_ORIGINS entry "${origin}" is not a URL`);
    }
    if (!/^https?:$/.test(parsed.protocol) || parsed.origin !== origin) {
      throw new Error(`CORS_ORIGINS entry "${origin}" must be an origin such as https://app.example.com`);
    }
  }
  return origins;
}

/** CORS for exactly the listed origins; never `*`, never a reflected Origin. */
export function corsFor(origins: string[]): RequestHandler | null {
  if (origins.length === 0) return null;
  return cors({
    origin: origins,
    methods: ['GET', 'POST', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Idempotency-Key', 'If-Match', 'X-Request-Id'],
    exposedHeaders: ['ETag', 'Retry-After', 'X-Request-Id', 'Idempotent-Replayed'],
    credentials: false,
    maxAge: 600,
  });
}
