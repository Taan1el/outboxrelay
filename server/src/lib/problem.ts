import { STATUS_CODES } from 'node:http';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { PollOptionsError, ValidationError } from '../../../shared/outbox-logic.js';

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

/** A failure the caller caused, with the status it should see. */
export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/**
 * Sends an RFC 9457 problem. `success` and `error` stay in the body because the console and
 * existing callers read them.
 */
export function sendProblem(
  req: Request,
  res: Response,
  status: number,
  detail: string,
  extra: Record<string, unknown> = {},
): void {
  res.status(status);
  res.type(PROBLEM_CONTENT_TYPE);
  res.json({
    type: 'about:blank',
    title: STATUS_CODES[status] ?? 'Error',
    status,
    detail,
    instance: req.id ? `urn:outboxrelay:request:${req.id}` : undefined,
    success: false,
    error: detail,
    ...extra,
  });
}

interface ParserError extends Error {
  status?: number;
  statusCode?: number;
  type?: string;
}

/** Wraps an async handler so a thrown error reaches the error handler. */
export function route(handler: (req: Request, res: Response) => unknown): RequestHandler {
  return (req, res, next) => {
    Promise.resolve()
      .then(() => handler(req, res))
      .catch(next);
  };
}

export function apiNotFound(req: Request, res: Response): void {
  sendProblem(req, res, 404, 'No such API route');
}

/** The one place errors become responses. Stack traces, SQL and paths go to the log, never to the caller. */
export function errorHandler(error: unknown, req: Request, res: Response, next: NextFunction): void {
  if (res.headersSent) {
    next(error);
    return;
  }
  const failure = error as ParserError;
  let status = 500;
  let detail = 'Internal server error';
  let extra: Record<string, unknown> = {};

  if (error instanceof HttpError) {
    status = error.status;
    detail = error.message;
    extra = error.extra;
  } else if (error instanceof ValidationError || error instanceof PollOptionsError) {
    status = 400;
    detail = error.message;
  } else if (failure.type === 'entity.too.large') {
    status = 413;
    detail = 'The request body is too large.';
  } else if (failure.type === 'entity.parse.failed') {
    status = 400;
    detail = 'The request body is not valid JSON.';
  } else if (failure.type === 'encoding.unsupported' || failure.type === 'charset.unsupported') {
    status = 415;
    detail = 'The request body uses an unsupported encoding.';
  } else if (failure.type === 'request.aborted' || failure.type === 'request.size.invalid') {
    status = 400;
    detail = 'The request body could not be read.';
  }

  if (status >= 500) {
    req.log?.error({ err: error, event: 'request.failed' }, 'request failed');
  } else {
    req.log?.warn({ event: 'request.rejected', status }, detail);
  }
  sendProblem(req, res, status, detail, extra);
}
