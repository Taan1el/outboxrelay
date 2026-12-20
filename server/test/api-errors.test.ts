import { afterEach, describe, expect, it } from 'vitest';
import { Writable } from 'node:stream';
import request from 'supertest';
import { createLogger } from '../src/lib/logger.js';
import { MAX_EVENT_ID_LENGTH, MAX_RETRY_BATCH } from '../../shared/outbox-logic.js';
import { goodOrder, testApp } from './support.js';

let current: ReturnType<typeof testApp>;
afterEach(() => current?.close());

const PROBLEM = /^application\/problem\+json/;

describe('errors are problem+json', () => {
  it('carries type, title, status, detail and instance, and keeps success and error', async () => {
    current = testApp();
    const res = await request(current.app).post('/api/orders').set('X-Request-Id', 'req-abc').send({});
    expect(res.status).toBe(400);
    expect(res.headers['content-type']).toMatch(PROBLEM);
    expect(res.body).toEqual({
      type: 'about:blank',
      title: 'Bad Request',
      status: 400,
      detail: 'customerId and non-empty items array are required',
      instance: 'urn:outboxrelay:request:req-abc',
      success: false,
      error: 'customerId and non-empty items array are required',
    });
  });

  it('answers an unknown API route with a 404 problem, for any method', async () => {
    current = testApp();
    for (const res of [await request(current.app).get('/api/nope'), await request(current.app).post('/api/nope').send({})]) {
      expect(res.status).toBe(404);
      expect(res.headers['content-type']).toMatch(PROBLEM);
      expect(res.body.title).toBe('Not Found');
      expect(res.text).not.toMatch(/Cannot (GET|POST)/);
    }
  });

  it('answers a missing dead letter with a 404 problem that keeps the error field', async () => {
    current = testApp();
    const res = await request(current.app).post('/api/outbox/events/evt_missing/retry');
    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toMatch(PROBLEM);
    expect(res.body.error).toBe("Event 'evt_missing' not found in DEAD_LETTER status");
  });

  it('answers a broken JSON body with a 400 problem', async () => {
    current = testApp();
    const res = await request(current.app).post('/api/orders').set('Content-Type', 'application/json').send('{"customerId": ');
    expect(res.status).toBe(400);
    expect(res.headers['content-type']).toMatch(PROBLEM);
    expect(res.body.detail).toBe('The request body is not valid JSON.');
    expect(res.text).not.toMatch(/Unexpected|position|node_modules/);
  });
});

describe('a path that is not an API route', () => {
  it('keeps the security headers on a POST that nothing handles', async () => {
    current = testApp();
    const res = await request(current.app).post('/not-a-route').send({});
    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toMatch(PROBLEM);
    expect(res.headers['content-security-policy']).toContain("default-src 'self'");
    expect(res.text).not.toMatch(/Cannot POST/);
  });
});

describe('a server fault gives a generic body', () => {
  it('hides the message, SQL, paths and stack, and logs them with the request id', async () => {
    const lines: string[] = [];
    const destination = new Writable({ write(chunk, _e, done) { lines.push(String(chunk)); done(); } });
    current = testApp({ logger: createLogger({ level: 'info', destination }) });
    current.service.getOrders = () => {
      throw new Error('SQLITE_ERROR: no such table: orders in SELECT * FROM orders at C:\\secret\\outbox\\database.ts:42');
    };
    const res = await request(current.app).get('/api/orders').set('X-Request-Id', 'fault-1');
    expect(res.status).toBe(500);
    expect(res.headers['content-type']).toMatch(PROBLEM);
    expect(res.body).toEqual({
      type: 'about:blank',
      title: 'Internal Server Error',
      status: 500,
      detail: 'Internal server error',
      instance: 'urn:outboxrelay:request:fault-1',
      success: false,
      error: 'Internal server error',
    });
    expect(res.text).not.toMatch(/SQLITE|SELECT|secret|database\.ts|stack|at /);
    const logged = lines.map((line) => JSON.parse(line)).find((entry) => entry.event === 'request.failed');
    expect(logged.err.message).toContain('no such table');
    expect(logged.req.id).toBe('fault-1');
  });
});

describe('body size and content type', () => {
  it('rejects a body over the limit with 413', async () => {
    current = testApp();
    const res = await request(current.app).post('/api/orders').send({ ...goodOrder, customerId: 'x'.repeat(70_000) });
    expect(res.status).toBe(413);
    expect(res.headers['content-type']).toMatch(PROBLEM);
    expect(res.body.title).toBe('Payload Too Large');
  });

  it('accepts the largest legitimate request, a full batch replay', async () => {
    current = testApp();
    const ids = Array.from({ length: MAX_RETRY_BATCH }, (_, i) => `${String(i).padStart(4, '0')}${'e'.repeat(MAX_EVENT_ID_LENGTH - 4)}`);
    const body = JSON.stringify({ ids });
    expect(Buffer.byteLength(body)).toBeLessThan(64 * 1024);
    const res = await request(current.app).post('/api/outbox/dead-letters/retry').set('Content-Type', 'application/json').send(body);
    expect(res.status).toBe(200);
    expect(res.body.data.skipped).toHaveLength(MAX_RETRY_BATCH);
  });

  it.each([
    ['text/plain', 'customerId=cust'],
    ['application/x-www-form-urlencoded', 'customerId=cust'],
    ['application/xml', '<order/>'],
  ])('rejects a %s body with 415 before any route runs', async (type, body) => {
    current = testApp();
    const before = current.db.getStats();
    const res = await request(current.app).post('/api/orders').set('Content-Type', type).send(body);
    expect(res.status).toBe(415);
    expect(res.headers['content-type']).toMatch(PROBLEM);
    expect(current.db.getStats()).toEqual(before);
  });

  it('rejects a body with no Content-Type', async () => {
    current = testApp();
    const res = await request(current.app).post('/api/orders').set('Content-Type', '').send('{"customerId":"c"}');
    expect(res.status).toBe(415);
  });

  it('still accepts +json types and requests without a body', async () => {
    current = testApp();
    const vendor = await request(current.app).post('/api/orders').set('Content-Type', 'application/vnd.outbox+json').send(JSON.stringify(goodOrder));
    expect(vendor.status).toBe(201);
    expect((await request(current.app).post('/api/outbox/poll')).status).toBe(200);
    expect((await request(current.app).delete('/api/outbox/retry-policy')).status).toBe(200);
  });
});

describe('request ids', () => {
  it('are echoed from a plain X-Request-Id and created otherwise', async () => {
    current = testApp();
    expect((await request(current.app).get('/api/stats').set('X-Request-Id', 'trace.7')).headers['x-request-id']).toBe('trace.7');
    expect((await request(current.app).get('/api/stats').set('X-Request-Id', 'bad id')).headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect((await request(current.app).get('/api/stats')).headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });
});
