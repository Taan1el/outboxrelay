import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { orderFingerprint } from '../src/services/outbox.service.js';
import { goodOrder, testApp } from './support.js';

let current: ReturnType<typeof testApp>;
afterEach(() => current?.close());

const post = (body: unknown, key?: string) => {
  const call = request(current.app).post('/api/orders');
  if (key !== undefined) call.set('Idempotency-Key', key);
  return call.send(body as object);
};

describe('Idempotency-Key on POST /api/orders', () => {
  it('returns the first response again and writes nothing on a replay', async () => {
    current = testApp();
    const first = await post(goodOrder, 'key-0001');
    const orders = current.db.getStats().totalOrders;
    const events = current.db.getStats().totalEvents;
    const second = await post(goodOrder, 'key-0001');
    expect(first.status).toBe(201);
    expect(first.headers['idempotent-replayed']).toBeUndefined();
    expect(second.status).toBe(201);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.body).toEqual(first.body);
    expect(current.db.getStats().totalOrders).toBe(orders);
    expect(current.db.getStats().totalEvents).toBe(events);
  });

  it('answers 422 when the same key comes with a different order, and creates nothing', async () => {
    current = testApp();
    await post(goodOrder, 'key-0002');
    const orders = current.db.getStats().totalOrders;
    const changed = await post({ ...goodOrder, items: [{ name: 'Pack', quantity: 3, unitPriceEur: 12.5 }] }, 'key-0002');
    expect(changed.status).toBe(422);
    expect(changed.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(changed.body.title).toBe('Unprocessable Entity');
    expect(changed.body.detail).toMatch(/already used with a different order/);
    expect(current.db.getStats().totalOrders).toBe(orders);
  });

  it('treats the same order written with another key order or the default currency as the same order', async () => {
    current = testApp();
    const first = await post({ customerId: 'cust_api', items: [{ name: 'Pack', quantity: 2, unitPriceEur: 12.5 }] }, 'key-0003');
    const again = await post({ items: [{ unitPriceEur: 12.5, quantity: 2, name: 'Pack' }], currency: 'EUR', customerId: ' cust_api ' }, 'key-0003');
    expect(again.status).toBe(201);
    expect(again.body).toEqual(first.body);
  });

  it('creates a new order for each different key and for every request without a key', async () => {
    current = testApp();
    const before = current.db.getStats().totalOrders;
    const ids = new Set([
      (await post(goodOrder, 'key-a-001')).body.data.order.id,
      (await post(goodOrder, 'key-b-001')).body.data.order.id,
      (await post(goodOrder)).body.data.order.id,
      (await post(goodOrder)).body.data.order.id,
    ]);
    expect(ids.size).toBe(4);
    expect(current.db.getStats().totalOrders).toBe(before + 4);
  });

  it('does not use up a key on an invalid order', async () => {
    current = testApp();
    expect((await post({ customerId: 'c', items: [] }, 'key-0004')).status).toBe(400);
    expect((await post(goodOrder, 'key-0004')).status).toBe(201);
  });

  it.each(['has space', 'x'.repeat(256), 'tab\tkey', 'ünï'])('rejects the key %j', async (key) => {
    current = testApp();
    const res = await request(current.app).post('/api/orders').set('Idempotency-Key', key).send(goodOrder);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Idempotency-Key/);
  });

  it('stores the order fingerprint and the first response in the database', async () => {
    current = testApp();
    const first = await post(goodOrder, 'key-0005');
    const saved = current.db.findIdempotencyKey('key-0005');
    expect(saved?.fingerprint).toBe(orderFingerprint({ customerId: 'cust_api', currency: 'EUR', items: goodOrder.items }));
    expect(JSON.parse(saved!.responseJson)).toEqual(first.body.data);
  });
});
