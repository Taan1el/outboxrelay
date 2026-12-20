import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { MAX_CUSTOMER_ID_LENGTH, MAX_EVENT_ID_LENGTH, MAX_ITEM_NAME_LENGTH, MAX_ORDER_ITEMS, MAX_RETRY_BATCH } from '../../shared/outbox-logic.js';
import { goodOrder, testApp } from './support.js';

let current: ReturnType<typeof testApp>;
afterEach(() => current?.close());

const item = { name: 'Pack', quantity: 1, unitPriceEur: 1 };

describe('request bodies take a fixed shape', () => {
  it.each([
    ['orders', '/api/orders', { ...goodOrder, discount: 100 }, /Unknown order field: discount/],
    ['poll', '/api/outbox/poll', { batchSize: 5, leaseSeconds: 5, force: true }, /Unknown polling option: force/],
    ['fault config', '/api/broker/fault-config', { mode: 'HEALTHY', latency: 5 }, /Unknown fault configuration field: latency/],
    ['batch replay', '/api/outbox/dead-letters/retry', { ids: ['a'], all: true }, /Unknown replay field: all/],
    ['retry policy', '/api/outbox/retry-policy', { maxAttempts: 3, retries: 3 }, /Unknown retry policy field: retries/],
  ])('rejects an unknown field on %s without changing anything', async (_name, url, body, detail) => {
    current = testApp();
    const before = { stats: current.db.getStats(), policy: current.service.getRetryPolicy() };
    const res = await request(current.app).post(url).send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(detail);
    expect({ stats: current.db.getStats(), policy: current.service.getRetryPolicy() }).toEqual(before);
  });

  it('caps the length of a field it echoes back', async () => {
    current = testApp();
    const res = await request(current.app).post('/api/orders').send({ ...goodOrder, ['x'.repeat(500)]: 1 });
    expect(res.status).toBe(400);
    expect(res.body.error.length).toBeLessThan(100);
  });
});

describe('order limits', () => {
  it.each([
    ['a long customer id', { customerId: 'c'.repeat(MAX_CUSTOMER_ID_LENGTH + 1), items: [item] }, /customerId may have at most/],
    ['too many items', { customerId: 'c', items: Array.from({ length: MAX_ORDER_ITEMS + 1 }, () => item) }, /items may hold at most/],
    ['a long item name', { customerId: 'c', items: [{ ...item, name: 'n'.repeat(MAX_ITEM_NAME_LENGTH + 1) }] }, /name may have at most/],
    ['an item that is not an object', { customerId: 'c', items: ['pack'] }, /items\[0\] must be an object/],
    ['a currency that is not three letters', { customerId: 'c', items: [item], currency: 'euro' }, /currency/],
  ])('rejects %s', async (_name, body, detail) => {
    current = testApp();
    const res = await request(current.app).post('/api/orders').send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(detail);
  });

  it('accepts an order exactly at the limits', async () => {
    current = testApp();
    const res = await request(current.app).post('/api/orders').send({
      customerId: 'c'.repeat(MAX_CUSTOMER_ID_LENGTH),
      items: Array.from({ length: MAX_ORDER_ITEMS }, () => ({ ...item, name: 'n'.repeat(MAX_ITEM_NAME_LENGTH) })),
    });
    expect(res.status).toBe(201);
  });
});

describe('query strings and path parameters', () => {
  it.each([
    '/api/stats?debug=1',
    '/api/orders?limit=5',
    '/api/consumer/inbox?x=1',
    '/api/outbox/retry-policy?x=1',
    '/api/health?x=1',
    '/api/outbox/events?status=ALL&limit=5',
  ])('rejects an unknown query parameter on GET %s', async (url) => {
    current = testApp();
    const res = await request(current.app).get(url);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Unknown query parameter/);
  });

  it('still accepts the status filter and rejects a repeated or unknown value', async () => {
    current = testApp();
    expect((await request(current.app).get('/api/outbox/events?status=PENDING')).status).toBe(200);
    expect((await request(current.app).get('/api/outbox/events?status=NOPE')).status).toBe(400);
    expect((await request(current.app).get('/api/outbox/events?status=PENDING&status=LEASED')).status).toBe(400);
    expect((await request(current.app).get('/api/outbox/events?status[a]=1')).status).toBe(400);
  });

  it('rejects a query string on a POST that takes none', async () => {
    current = testApp();
    const res = await request(current.app).post('/api/outbox/poll?batchSize=500').send({});
    expect(res.status).toBe(400);
  });

  it('rejects an event id longer than the relay ever creates', async () => {
    current = testApp();
    const res = await request(current.app).post(`/api/outbox/events/${'e'.repeat(MAX_EVENT_ID_LENGTH + 1)}/retry`);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Event id/);
    expect((await request(current.app).post('/api/outbox/events/evt_missing/retry')).status).toBe(404);
  });
});

describe('batch replay sizes', () => {
  it('rejects more ids than one request may carry and accepts exactly the maximum', async () => {
    current = testApp();
    const ids = (count: number) => Array.from({ length: count }, (_, i) => `evt_${i}`);
    expect((await request(current.app).post('/api/outbox/dead-letters/retry').send({ ids: ids(MAX_RETRY_BATCH + 1) })).status).toBe(400);
    expect((await request(current.app).post('/api/outbox/dead-letters/retry').send({ ids: ids(MAX_RETRY_BATCH) })).status).toBe(200);
  });
});

describe('all SQL is parameterized', () => {
  it('has no template literal with a value inside a prepare or exec call', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const source = readFileSync(fileURLToPath(new URL('../src/db/database.ts', import.meta.url)), 'utf8');
    // The only interpolations allowed are the fixed PRAGMA settings and schema versions the code writes itself.
    const interpolated = [...source.matchAll(/(?:prepare|exec)\(\s*`[^`]*\$\{[^}]+\}[^`]*`/g)].map((m) => m[0]);
    for (const text of interpolated) expect(text).toMatch(/PRAGMA/);
    expect(source).not.toMatch(/prepare\(`[^`]*\$\{(?!pragma)/);
  });
});
