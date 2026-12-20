import { afterEach, describe, expect, it, vi } from 'vitest';
import { errorMessage, fetchOrders, isJsonType, retryDeadLetters } from '../services/api.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

const reply = (status: number, type: string, body: string) =>
  vi.fn().mockResolvedValue(new Response(body, { status, statusText: 'Nope', headers: { 'Content-Type': type } }));

describe('error responses from the API', () => {
  it('reads application/problem+json and shows its message', async () => {
    vi.stubGlobal('fetch', reply(400, 'application/problem+json; charset=utf-8', JSON.stringify({
      type: 'about:blank', title: 'Bad Request', status: 400, detail: 'ids must be a non-empty array of event ids', success: false, error: 'ids must be a non-empty array of event ids',
    })));
    await expect(retryDeadLetters([])).rejects.toThrow('ids must be a non-empty array of event ids');
  });

  it('falls back to detail when a problem has no error field', async () => {
    vi.stubGlobal('fetch', reply(429, 'application/problem+json', JSON.stringify({ title: 'Too Many Requests', status: 429, detail: 'Too many requests. Try again in 30 seconds.' })));
    await expect(fetchOrders()).rejects.toThrow('Too many requests. Try again in 30 seconds.');
  });

  it('does not read an HTML error page as JSON and names the status instead', async () => {
    vi.stubGlobal('fetch', reply(502, 'text/html', '<html>{"error":"from a proxy"}</html>'));
    await expect(fetchOrders()).rejects.toThrow('Failed to fetch orders: Nope');
  });

  it('recognises JSON media types', () => {
    for (const type of ['application/json', 'application/json; charset=utf-8', 'application/problem+json', 'application/vnd.api+json']) expect(isJsonType(type)).toBe(true);
    for (const type of ['text/html', 'application/jsonp', 'text/json', '', null]) expect(isJsonType(type)).toBe(false);
    expect(errorMessage(null, 'fallback')).toBe('fallback');
  });
});
