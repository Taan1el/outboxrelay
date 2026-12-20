import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { testApp } from './support.js';

let current: ReturnType<typeof testApp>;
afterEach(() => current?.close());

describe('health probes', () => {
  it('answers /livez without touching the database', async () => {
    current = testApp();
    current.service.ping = () => { throw new Error('database is down'); };
    const res = await request(current.app).get('/livez');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('answers /readyz after pinging the database', async () => {
    current = testApp();
    let pinged = 0;
    const ping = current.service.ping.bind(current.service);
    current.service.ping = () => { pinged += 1; ping(); };
    const res = await request(current.app).get('/readyz');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ready' });
    expect(pinged).toBe(1);
  });

  it('answers /readyz with 503 when the database cannot be reached, without saying why', async () => {
    current = testApp();
    current.db.close();
    const res = await request(current.app).get('/readyz');
    expect(res.status).toBe(503);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(res.body.detail).toBe('The database is not available.');
    expect(res.text).not.toMatch(/not open|sqlite/i);
    expect((await request(current.app).get('/livez')).status).toBe(200);
  });

  it('fails readiness while shutting down, keeps liveness and asks clients to close the connection', async () => {
    current = testApp();
    current.lifecycle.shuttingDown = true;
    const ready = await request(current.app).get('/readyz');
    expect(ready.status).toBe(503);
    expect(ready.body.detail).toBe('The server is shutting down.');
    expect(ready.headers.connection).toBe('close');
    expect((await request(current.app).get('/livez')).status).toBe(200);
  });

  it('keeps the existing /api/health route', async () => {
    current = testApp();
    const res = await request(current.app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok', service: 'OutboxRelay', brokerMode: 'HEALTHY' });
  });
});
