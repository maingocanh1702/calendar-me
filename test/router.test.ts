import { createExecutionContext, createScheduledController } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import worker from '../src/worker/index';
import type { Env } from '../src/worker/lib/env';

// Calls the Worker's fetch with a fake ASSETS binding that records what reaches it.
function call(path: string, init?: RequestInit) {
  const assets = { fetch: vi.fn(async (_request: Request) => new Response('asset')) };
  const request = new Request(`http://localhost${path}`, init);
  const response = worker.fetch(request, { ASSETS: assets } as unknown as Env);
  return { assets, request, response };
}

async function expectJson(res: Response, status: number, body: unknown) {
  expect(res.status).toBe(status);
  expect(res.headers.get('content-type')).toMatch(/^application\/json/);
  expect(res.headers.get('cache-control')).toBe('no-store');
  expect(await res.json()).toEqual(body);
}

describe('router (spec §5.1)', () => {
  it('R1 GET /api/health -> 200 {"ok":true}', async () => {
    const { assets, response } = call('/api/health');
    await expectJson(await response, 200, { ok: true });
    expect(assets.fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['GET', '/api/nope'],
    ['POST', '/api/health'],
    ['GET', '/api/health/'],
    ['GET', '/api/health/x'],
    ['GET', '/api/'],
  ])('R2 %s %s -> 404 {"error":"not_found"}', async (method, path) => {
    const { assets, response } = call(path, { method });
    const res = await response;
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toMatch(/^application\/json/);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ error: 'not_found' });
    expect(assets.fetch).not.toHaveBeenCalled();
  });

  it.each(['/', '/book/30', '/api', '/apiary', '/x/api/health'])('R3 GET %s goes unchanged to ASSETS', async (path) => {
    const { assets, request, response } = call(path);
    const res = await response;
    expect(assets.fetch).toHaveBeenCalledTimes(1);
    expect(assets.fetch.mock.calls[0][0]).toBe(request);
    expect(await res.text()).toBe('asset');
  });

  // DD-26: the cron reads D1 now (L7); with no rows it has nothing to send. Imports are local to keep the other lines.
  it('R4 scheduled resolves on an empty migrated D1 and makes no outbound call', async () => {
    const { applyD1Migrations } = await import('cloudflare:test');
    const { env } = await import('cloudflare:workers');
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    await env.DB.batch([env.DB.prepare('DELETE FROM bookings'), env.DB.prepare('DELETE FROM dev_outbox')]);
    const outbound = vi.fn(async (_resource: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 500 }));
    vi.stubGlobal('fetch', outbound);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const handler: ExportedHandler<Env> = worker;
    const controller = createScheduledController({ cron: '*/15 * * * *', scheduledTime: Date.now() });
    const live: Env = { ...env, DEV_MODE: undefined, TELEGRAM_BOT_TOKEN: 'test-bot-token', TELEGRAM_CHAT_ID: '424242' };
    try {
      await expect(handler.scheduled!(controller, live, createExecutionContext())).resolves.toBeUndefined();
      expect(outbound).not.toHaveBeenCalled();
      expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM dev_outbox').first('n')).toBe(0);
    } finally {
      vi.unstubAllGlobals();
      log.mockRestore();
    }
  });
});
