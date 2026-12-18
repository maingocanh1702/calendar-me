import { json, type Env } from './lib/env';
import { errorName } from './lib/security';
import { handleBookings } from './routes/bookings';
import { handleCancelGet, handleCancelPost } from './routes/cancel';
import { handleSlots } from './routes/slots';
import { handleTelegram } from './routes/telegram';
import { runCron } from './scheduled';

export default {
  // wrangler.toml routes /api/* here first (run_worker_first); anything else is a static asset.
  // ctx is optional so direct callers without one still type-check; the runtime always passes it.
  async fetch(request: Request, env: Env, ctx?: ExecutionContext) {
    const { pathname } = new URL(request.url);
    if (!pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    if (request.method === 'GET' && pathname === '/api/health') return json({ ok: true });
    try {
      if (request.method === 'GET' && pathname === '/api/slots') return await handleSlots(request, env);
      if (request.method === 'POST' && pathname === '/api/bookings') return await handleBookings(request, env, ctx);
      if (request.method === 'POST' && pathname === '/api/telegram') return await handleTelegram(request, env);
      if (request.method === 'GET' && pathname === '/api/cancel') return await handleCancelGet(request, env);
      if (request.method === 'POST' && pathname === '/api/cancel') return await handleCancelPost(request, env);
    } catch (error) {
      // Fail closed (L4 READINESS R1): nothing stored, and the error text, which can name calendar ids, stays
      // out of the response and the log.
      console.error(`${request.method} ${pathname} failed (${errorName(error)})`);
      return json({ error: 'server', message: 'Something went wrong. Please try again.' }, 500);
    }
    return json({ error: 'not_found' }, 404);
  },

  // Cron every 15 min (spec §5.1): expiry, then Telegram retries (scheduled.ts). It never rejects.
  async scheduled(_controller: ScheduledController, env: Env) {
    await runCron(env);
  },
} satisfies ExportedHandler<Env>;
