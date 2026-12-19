import { EMBED_ALLOWED_ORIGINS } from '../data/meet';
import { json, type Env } from './lib/env';
import { errorName } from './lib/security';
import { handleBookings } from './routes/bookings';
import { handleCancelGet, handleCancelPost } from './routes/cancel';
import { handleInviteGet } from './routes/invite';
import { handleRescheduleGet, handleReschedulePost, handleRescheduleSlots } from './routes/reschedule';
import { handleSlots } from './routes/slots';
import { handleTelegram } from './routes/telegram';
import {
  handleTgBookingApprove,
  handleTgBookingDecline,
  handleTgBusyCreate,
  handleTgBusyDelete,
  handleTgDayGet,
} from './routes/tg-webapp';
import { runCron } from './scheduled';

const NO_FRAME_PREFIXES = ['/cancel', '/reschedule', '/invite'];
const TG_WEBAPP_PREFIXES = ['/tg/calendar'];

/**
 * Clickjacking policy for asset responses reaching the Worker fallback.
 * Production static assets in dist/ are served directly by Workers Static Assets using `public/_headers`
 * (since `run_worker_first = ["/api/*"]`); this mirrors those rules for any non-API request falling through
 * to the Worker (including direct worker.fetch tests).
 */
export function assetFrameCsp(pathname: string): string {
  const normalized = pathname.replace(/\/+$/, '') || '/';
  const blocked = NO_FRAME_PREFIXES.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`));
  if (blocked) return "frame-ancestors 'none'";
  const tgWebApp = TG_WEBAPP_PREFIXES.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`));
  if (tgWebApp) {
    return "frame-ancestors 'self' https://web.telegram.org https://webk.telegram.org https://webz.telegram.org";
  }
  const origins = EMBED_ALLOWED_ORIGINS.filter(Boolean);
  return origins.length ? `frame-ancestors 'self' ${origins.join(' ')}` : "frame-ancestors 'self'";
}

export default {
  // wrangler.toml routes /api/* here first (run_worker_first); anything else is a static asset.
  async fetch(request: Request, env: Env, ctx?: ExecutionContext) {
    const { pathname } = new URL(request.url);
    if (!pathname.startsWith('/api/')) {
      const assetRes = await env.ASSETS.fetch(request);
      const headers = new Headers(assetRes.headers);
      if (!headers.has('content-security-policy')) {
        headers.set('content-security-policy', assetFrameCsp(pathname));
      }
      return new Response(assetRes.body, {
        status: assetRes.status,
        statusText: assetRes.statusText,
        headers,
      });
    }
    if (request.method === 'GET' && pathname === '/api/health') return json({ ok: true });
    try {
      if (request.method === 'GET' && pathname === '/api/invite') return await handleInviteGet(request, env);
      if (request.method === 'GET' && pathname === '/api/slots') return await handleSlots(request, env);
      if (request.method === 'POST' && pathname === '/api/bookings') return await handleBookings(request, env, ctx);
      if (request.method === 'POST' && pathname === '/api/telegram') return await handleTelegram(request, env);
      if (request.method === 'GET' && pathname === '/api/cancel') return await handleCancelGet(request, env);
      if (request.method === 'POST' && pathname === '/api/cancel') return await handleCancelPost(request, env);
      if (request.method === 'GET' && pathname === '/api/reschedule') return await handleRescheduleGet(request, env);
      if (request.method === 'GET' && pathname === '/api/reschedule/slots') return await handleRescheduleSlots(request, env);
      if (request.method === 'POST' && pathname === '/api/reschedule') return await handleReschedulePost(request, env);
      if (request.method === 'GET' && pathname === '/api/tg/day') return await handleTgDayGet(request, env);
      if (request.method === 'POST' && pathname === '/api/tg/busy') return await handleTgBusyCreate(request, env, ctx);
      if (request.method === 'DELETE' && pathname.startsWith('/api/tg/busy/')) {
        const rawSegment = pathname.slice('/api/tg/busy/'.length);
        if (rawSegment && !rawSegment.includes('/')) {
          let publicId = rawSegment;
          try {
            publicId = decodeURIComponent(rawSegment);
          } catch {
            // Leave rawSegment so handleTgBusyDelete enforces auth first, then rejects invalid_id (400).
          }
          return await handleTgBusyDelete(request, env, publicId, ctx);
        }
      }
      if (request.method === 'POST' && pathname.startsWith('/api/tg/bookings/')) {
        const rest = pathname.slice('/api/tg/bookings/'.length);
        const parts = rest.split('/');
        if (parts.length === 2 && parts[0] && (parts[1] === 'approve' || parts[1] === 'decline')) {
          let publicId = parts[0];
          try {
            publicId = decodeURIComponent(parts[0]);
          } catch {
            // Leave raw segment so handler enforces auth first, then rejects invalid_id (400).
          }
          if (parts[1] === 'approve') return await handleTgBookingApprove(request, env, publicId, ctx);
          return await handleTgBookingDecline(request, env, publicId, ctx);
        }
      }
    } catch (error) {
      console.error(`${request.method} ${pathname} failed (${errorName(error)})`);
      return json({ error: 'server', message: 'Something went wrong. Please try again.' }, 500);
    }
    return json({ error: 'not_found' }, 404);
  },

  // Cron every 15 min: expiry, Telegram retries, host pre-call brief, and 90-day retention cleanup.
  async scheduled(_controller: ScheduledController, env: Env) {
    await runCron(env);
  },
} satisfies ExportedHandler<Env>;
