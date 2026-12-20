import { describe, expect, it } from 'vitest';
import { Writable } from 'node:stream';
import express from 'express';
import request from 'supertest';
import { cleanForLog, createLogger, logLevelFromEnv, requestId, requestIdFrom, requestLogger } from '../src/lib/logger.js';

function capture() {
  const lines: string[] = [];
  const destination = new Writable({
    write(chunk, _encoding, done) {
      lines.push(...String(chunk).split('\n').filter(Boolean));
      done();
    },
  });
  return { destination, entries: () => lines.map((line) => JSON.parse(line) as Record<string, any>) };
}

describe('log level', () => {
  it('is silent under test, info otherwise, and follows LOG_LEVEL when it names a level', () => {
    expect(logLevelFromEnv({ NODE_ENV: 'test' })).toBe('silent');
    expect(logLevelFromEnv({ VITEST: 'true' })).toBe('silent');
    expect(logLevelFromEnv({ NODE_ENV: 'production' })).toBe('info');
    expect(logLevelFromEnv({ NODE_ENV: 'test', LOG_LEVEL: 'debug' })).toBe('debug');
    expect(logLevelFromEnv({ LOG_LEVEL: 'loud' })).toBe('info');
  });
});

describe('request ids', () => {
  it('keeps a plain id from the caller and replaces anything else', () => {
    expect(requestIdFrom('abc-123_x.y')).toBe('abc-123_x.y');
    expect(requestIdFrom('has space')).not.toBe('has space');
    expect(requestIdFrom('x'.repeat(65))).toHaveLength(36);
    expect(requestIdFrom(undefined)).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('cleans line breaks and caps length before a value is logged', () => {
    expect(cleanForLog('a\r\nb\tc')).toBe('a  b c');
    expect(cleanForLog('x'.repeat(300))).toHaveLength(203);
  });
});

describe('request logging', () => {
  function appWith(logger: ReturnType<typeof createLogger>) {
    const app = express();
    app.use(requestId());
    app.use(requestLogger(logger));
    app.get('/ok', (_req, res) => res.json({ ok: true }));
    app.post('/made', (_req, res) => res.status(201).json({ ok: true }));
    app.get('/denied', (_req, res) => res.status(403).json({ ok: false }));
    return app;
  }

  it('echoes the caller id and writes one JSON line per request with the same id', async () => {
    const out = capture();
    const app = appWith(createLogger({ level: 'info', destination: out.destination }));
    const res = await request(app).post('/made').set('X-Request-Id', 'trace-42');
    expect(res.headers['x-request-id']).toBe('trace-42');
    const [entry] = out.entries();
    expect(entry).toMatchObject({ level: 30, service: 'outboxrelay', req: { id: 'trace-42', method: 'POST', url: '/made' }, res: { statusCode: 201 } });
    expect(typeof entry.time).toBe('string');
  });

  it('generates an id when the caller sends none or a bad one', async () => {
    const out = capture();
    const app = appWith(createLogger({ level: 'info', destination: out.destination }));
    const none = await request(app).post('/made');
    const bad = await request(app).post('/made').set('X-Request-Id', 'bad id!');
    expect(none.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(bad.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('logs denied requests as warnings and successful reads only at debug', async () => {
    const quiet = capture();
    const app = appWith(createLogger({ level: 'info', destination: quiet.destination }));
    await request(app).get('/ok');
    await request(app).get('/denied');
    expect(quiet.entries().map((entry) => entry.level)).toEqual([40]);

    const loud = capture();
    await request(appWith(createLogger({ level: 'debug', destination: loud.destination }))).get('/ok');
    expect(loud.entries().map((entry) => entry.level)).toEqual([20]);
  });

  it('does not log headers, and redacts secrets that are logged on purpose', async () => {
    const out = capture();
    const logger = createLogger({ level: 'info', destination: out.destination });
    const app = appWith(logger);
    await request(app).post('/made').set('Authorization', 'Bearer secret-value').set('Cookie', 'sid=secret-cookie');
    logger.info({ req: { headers: { authorization: 'Bearer secret-value', cookie: 'sid=secret-cookie' } }, user: { password: 'hunter2', token: 'abc' }, password: 'p', connection: { connectionString: 'postgres://u:p@h/db' } }, 'check');
    const text = out.entries().map((entry) => JSON.stringify(entry)).join('\n');
    for (const secret of ['secret-value', 'secret-cookie', 'hunter2', 'postgres://u:p@h/db']) expect(text).not.toContain(secret);
    expect(text).toContain('[Redacted]');
  });

  it('keeps a forged line break in the URL out of the log line', async () => {
    const out = capture();
    const app = appWith(createLogger({ level: 'info', destination: out.destination }));
    await request(app).get('/missing%0d%0a{"level":60}');
    const entries = out.entries();
    expect(entries).toHaveLength(1);
    expect(entries[0].level).toBe(40);
    expect(entries[0].req.url).not.toMatch(/[\r\n]/);
  });
});
