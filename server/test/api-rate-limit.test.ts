import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { DEFAULT_RATE_LIMITS, rateLimitsFromEnv } from '../src/lib/rateLimit.js';
import { goodOrder, testApp } from './support.js';

let current: ReturnType<typeof testApp>;
afterEach(() => current?.close());

const limits = (expensiveMax: number, writeMax = 0) => ({ windowMs: 60_000, expensiveMax, writeMax });

describe('rate limits', () => {
  it('stop relay cycles after the limit with a 429 problem and Retry-After', async () => {
    current = testApp({ rateLimits: limits(3) });
    for (let i = 0; i < 3; i += 1) expect((await request(current.app).post('/api/outbox/poll').send({})).status).toBe(200);
    const res = await request(current.app).post('/api/outbox/poll').send({});
    expect(res.status).toBe(429);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(Number(res.headers['retry-after'])).toBeLessThanOrEqual(60);
    expect(res.body).toMatchObject({ status: 429, title: 'Too Many Requests', success: false });
    expect(res.body.error).toMatch(/Try again in \d+ seconds/);
  });

  it('stop batch replays on their own counter, not the order counter', async () => {
    current = testApp({ rateLimits: limits(2, 5) });
    for (let i = 0; i < 2; i += 1) expect((await request(current.app).post('/api/outbox/dead-letters/retry').send({ ids: ['a'] })).status).toBe(200);
    expect((await request(current.app).post('/api/outbox/dead-letters/retry').send({ ids: ['a'] })).status).toBe(429);
    expect((await request(current.app).post('/api/orders').send(goodOrder)).status).toBe(201);
  });

  it('limit writes such as orders, the retry policy and fault config', async () => {
    current = testApp({ rateLimits: limits(0, 2) });
    expect((await request(current.app).post('/api/orders').send(goodOrder)).status).toBe(201);
    expect((await request(current.app).delete('/api/outbox/retry-policy')).status).toBe(200);
    expect((await request(current.app).post('/api/orders').send(goodOrder)).status).toBe(429);
    expect((await request(current.app).post('/api/broker/fault-config').send({ mode: 'HEALTHY' })).status).toBe(429);
  });

  it('leave reads alone', async () => {
    current = testApp({ rateLimits: limits(1, 1) });
    for (let i = 0; i < 10; i += 1) expect((await request(current.app).get('/api/stats')).status).toBe(200);
  });

  it('count each client address separately only when a proxy is trusted', async () => {
    current = testApp({ rateLimits: limits(1), env: {} });
    expect((await request(current.app).post('/api/outbox/poll').set('X-Forwarded-For', '203.0.113.1').send({})).status).toBe(200);
    expect((await request(current.app).post('/api/outbox/poll').set('X-Forwarded-For', '203.0.113.2').send({})).status).toBe(429);
    current.close();

    current = testApp({ rateLimits: limits(1), env: { TRUST_PROXY: '1' } });
    expect((await request(current.app).post('/api/outbox/poll').set('X-Forwarded-For', '203.0.113.1').send({})).status).toBe(200);
    expect((await request(current.app).post('/api/outbox/poll').set('X-Forwarded-For', '203.0.113.2').send({})).status).toBe(200);
    expect((await request(current.app).post('/api/outbox/poll').set('X-Forwarded-For', '203.0.113.1').send({})).status).toBe(429);
  });
});

describe('rate limit settings', () => {
  it('use the defaults and read the environment', () => {
    expect(rateLimitsFromEnv({})).toEqual(DEFAULT_RATE_LIMITS);
    expect(rateLimitsFromEnv({ RATE_LIMIT_WINDOW_MS: '30000', RATE_LIMIT_EXPENSIVE_MAX: '5', RATE_LIMIT_WRITE_MAX: '0' })).toEqual({ windowMs: 30_000, expensiveMax: 5, writeMax: 0 });
  });

  it.each([{ RATE_LIMIT_WINDOW_MS: '10' }, { RATE_LIMIT_EXPENSIVE_MAX: '-1' }, { RATE_LIMIT_WRITE_MAX: 'many' }])('reject %j by name', (env) => {
    expect(() => rateLimitsFromEnv(env)).toThrow(/RATE_LIMIT_/);
  });
});
