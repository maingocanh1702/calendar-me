import { describe, expect, it } from 'vitest';
import { isDev, json } from '../src/worker/lib/env';

const at = (url: string) => new Request(url);

describe('isDev (C5)', () => {
  it.each([
    'http://localhost/',
    'http://localhost:8787/api/health',
    'http://127.0.0.1/',
    'http://127.0.0.1:4321/',
    'http://[::1]/',
    'http://[::1]:8787/',
  ])('D1 true with DEV_MODE "1" on %s', (url) => {
    expect(isDev({ DEV_MODE: '1' }, at(url))).toBe(true);
  });

  it.each([
    'https://book.example.com/',
    'http://localhost.evil.com/',
    'http://evil.localhost/',
  ])('D2 false with DEV_MODE "1" on %s', (url) => {
    expect(isDev({ DEV_MODE: '1' }, at(url))).toBe(false);
  });

  // The number 1 and boolean true (cast past the type) must not count: only the exact string "1" does (=== not ==).
  it.each([undefined, '0', 'true', '1 ', 1, true])('D3 false on localhost when DEV_MODE is %j', (DEV_MODE) => {
    expect(isDev({ DEV_MODE: DEV_MODE as string }, at('http://localhost:8787/'))).toBe(false);
  });
});

describe('json (J1)', () => {
  it('sets JSON content-type and no-store, status 200 by default', async () => {
    const res = json({ a: 1 });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ a: 1 });
  });

  it('uses the given status', () => {
    const res = json({ error: 'x' }, 409);
    expect(res.status).toBe(409);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });
});
