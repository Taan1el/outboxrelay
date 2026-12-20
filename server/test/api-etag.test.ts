import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { testApp } from './support.js';

let current: ReturnType<typeof testApp>;
afterEach(() => current?.close());

const read = () => request(current.app).get('/api/outbox/retry-policy');

describe('retry policy ETag and If-Match', () => {
  it('sends a strong ETag that changes with the policy and not otherwise', async () => {
    current = testApp();
    const first = await read();
    const second = await read();
    expect(first.headers.etag).toMatch(/^"rp-[0-9a-f]{24}"$/);
    expect(second.headers.etag).toBe(first.headers.etag);

    const changed = await request(current.app).post('/api/outbox/retry-policy').send({ maxAttempts: 5 });
    expect(changed.headers.etag).not.toBe(first.headers.etag);
    expect((await read()).headers.etag).toBe(changed.headers.etag);
  });

  it('applies a change that carries the current ETag', async () => {
    current = testApp();
    const { etag } = (await read()).headers;
    const res = await request(current.app).post('/api/outbox/retry-policy').set('If-Match', etag).send({ maxAttempts: 4 });
    expect(res.status).toBe(200);
    expect(res.body.data.maxAttempts).toBe(4);
  });

  it('answers 412 to the second of two clients that read the same version, and changes nothing', async () => {
    current = testApp();
    const { etag } = (await read()).headers;
    const a = await request(current.app).post('/api/outbox/retry-policy').set('If-Match', etag).send({ maxAttempts: 4 });
    expect(a.status).toBe(200);
    const b = await request(current.app).post('/api/outbox/retry-policy').set('If-Match', etag).send({ maxAttempts: 9 });
    expect(b.status).toBe(412);
    expect(b.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(b.headers.etag).toBe(a.headers.etag);
    expect(b.body.title).toBe('Precondition Failed');
    expect(current.service.getRetryPolicy().maxAttempts).toBe(4);
  });

  it('checks If-Match on reset too, and accepts a list and *', async () => {
    current = testApp();
    const { etag } = (await read()).headers;
    await request(current.app).post('/api/outbox/retry-policy').send({ maxAttempts: 6 });
    expect((await request(current.app).delete('/api/outbox/retry-policy').set('If-Match', etag)).status).toBe(412);
    expect(current.service.getRetryPolicy().maxAttempts).toBe(6);
    const now = (await read()).headers.etag;
    expect((await request(current.app).post('/api/outbox/retry-policy').set('If-Match', `"other", ${now}`).send({ maxAttempts: 7 })).status).toBe(200);
    expect((await request(current.app).delete('/api/outbox/retry-policy').set('If-Match', '*')).status).toBe(200);
  });

  it('refuses a weak validator, because If-Match uses strong comparison', async () => {
    current = testApp();
    const { etag } = (await read()).headers;
    const res = await request(current.app).post('/api/outbox/retry-policy').set('If-Match', `W/${etag}`).send({ maxAttempts: 2 });
    expect(res.status).toBe(412);
  });

  it('does not require If-Match, so existing clients keep working', async () => {
    current = testApp();
    expect((await request(current.app).post('/api/outbox/retry-policy').send({ maxAttempts: 2 })).status).toBe(200);
    expect((await request(current.app).delete('/api/outbox/retry-policy')).status).toBe(200);
  });

  it('checks the precondition before it validates the body', async () => {
    current = testApp();
    const res = await request(current.app).post('/api/outbox/retry-policy').set('If-Match', '"stale"').send({ maxAttempts: 'many' });
    expect(res.status).toBe(412);
  });
});
