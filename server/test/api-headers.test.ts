import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { CLIENT_CSP, corsOriginsFromEnv, trustProxyFromEnv } from '../src/lib/security.js';
import { goodOrder, testApp } from './support.js';

let current: ReturnType<typeof testApp>;
afterEach(() => current?.close());

describe('security headers', () => {
  it.each(['/api/health', '/livez', '/definitely-not-a-page'])('are set on %s', async (url) => {
    current = testApp();
    const res = await request(current.app).get(url);
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(res.headers['strict-transport-security']).toMatch(/max-age=31536000/);
    expect(res.headers['cross-origin-opener-policy']).toBe('same-origin');
    expect(res.headers['permissions-policy']).toBe('camera=(), microphone=(), geolocation=()');
    expect(res.headers['content-security-policy']).toBe(CLIENT_CSP);
  });

  it('send the same Content-Security-Policy as the Pages build', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../../client/localBuild.ts'), 'utf8').replace(/\r\n/g, '\n');
    const pages = /export const LOCAL_CSP = "([^"]+)"/.exec(source)?.[1];
    expect(CLIENT_CSP).toBe(pages);
    expect(CLIENT_CSP).not.toMatch(/unsafe-eval|script-src[^;]*unsafe-inline/);
  });

  it('keep API responses out of shared caches, on success and on error', async () => {
    current = testApp();
    for (const res of [
      await request(current.app).get('/api/stats'),
      await request(current.app).post('/api/orders').send({}),
      await request(current.app).get('/api/nothing-here'),
    ]) {
      expect(res.headers['cache-control']).toBe('no-store');
    }
  });
});

describe('CORS', () => {
  it('is off by default: no CORS headers and no reflected Origin', async () => {
    current = testApp({ env: {} });
    const res = await request(current.app).get('/api/stats').set('Origin', 'https://evil.test');
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    const preflight = await request(current.app).options('/api/orders').set('Origin', 'https://evil.test').set('Access-Control-Request-Method', 'POST');
    expect(preflight.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('allows only the origins listed in CORS_ORIGINS', async () => {
    current = testApp({ env: { CORS_ORIGINS: 'https://app.example.com, http://localhost:5173' } });
    const allowed = await request(current.app).get('/api/stats').set('Origin', 'https://app.example.com');
    expect(allowed.headers['access-control-allow-origin']).toBe('https://app.example.com');
    expect(allowed.headers['access-control-allow-credentials']).toBeUndefined();
    for (const origin of ['https://evil.test', 'null', 'https://app.example.com.evil.test']) {
      const refused = await request(current.app).get('/api/stats').set('Origin', origin);
      expect(refused.headers['access-control-allow-origin']).toBeUndefined();
    }
  });

  it('never accepts a wildcard, null or a path as an origin', () => {
    expect(corsOriginsFromEnv(undefined)).toEqual([]);
    expect(corsOriginsFromEnv(' ,')).toEqual([]);
    for (const bad of ['*', 'null', 'https://app.example.com/path', 'ftp://files.example.com', 'not a url']) {
      expect(() => corsOriginsFromEnv(bad)).toThrow(/CORS_ORIGINS/);
    }
  });
});

describe('trust proxy', () => {
  it('is off unless a hop count is set, and never true', () => {
    expect(trustProxyFromEnv(undefined)).toBe(0);
    expect(trustProxyFromEnv('')).toBe(0);
    expect(trustProxyFromEnv('false')).toBe(0);
    expect(trustProxyFromEnv('2')).toBe(2);
    for (const bad of ['true', 'yes', '-1', '1.5', '99', 'loopback']) {
      expect(() => trustProxyFromEnv(bad)).toThrow(/TRUST_PROXY/);
    }
  });

  it('is not set in the app by default and carries the hop count when given', () => {
    current = testApp();
    expect(current.app.get('trust proxy')).toBeFalsy();
    current.close();
    current = testApp({ env: { TRUST_PROXY: '1' } });
    expect(current.app.get('trust proxy')).toBe(1);
  });

  it('stops the server at startup on a bad value', () => {
    expect(() => testApp({ env: { TRUST_PROXY: 'true' } })).toThrow(/TRUST_PROXY/);
  });
});

describe('order replay does not need CORS or proxies', () => {
  it('still creates an order through the stack', async () => {
    current = testApp();
    const res = await request(current.app).post('/api/orders').send(goodOrder);
    expect(res.status).toBe(201);
  });
});
