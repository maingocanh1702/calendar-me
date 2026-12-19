// GET and POST /api/cancel: guest self-service cancellation via private SHA-256-verified token link.
import { bookingByPublicId, cancelConfirmed, cancelPending, type BookingRow, type BookingStatus } from '../lib/db';
import { isDev, json, type Env } from '../lib/env';
import { googleFor } from '../lib/google';
import { clean, errorName, readBodyText, safeEqual, sameOrigin, sha256Hex } from '../lib/security';
import { refreshPinnedStatusBar } from '../lib/pinned-status';
import { hostSlot, telegramFor } from '../lib/telegram';

const MAX_BODY_BYTES = 20_000;
const TELEGRAM_NOTE_MAX = 1700;

const SOMETHING_WRONG = 'Something went wrong. Please try again.';
const notFound = () => json({ error: 'not_found' }, 404);
const badRequest = () => json({ error: 'bad_request', message: SOMETHING_WRONG }, 400);
const byStatus = (status: BookingStatus) => json({ status }, status === 'cancelled' ? 200 : 409);

const isoSeconds = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');

/**
 * Verifies `(id, token)` in constant time against `row.cancel_token_hash`.
 * Works identically for legacy random tokens and deterministic HMAC manage tokens.
 */
export async function authorised(db: D1Database, id: unknown, token: unknown): Promise<BookingRow | null> {
  if (typeof id !== 'string' || typeof token !== 'string' || !id || !token) return null;
  const row = await bookingByPublicId(db, id);
  return safeEqual(await sha256Hex(token), row?.cancel_token_hash ?? '') ? row : null;
}

/** GET /api/cancel?id&token: read-only, so no same-origin check. */
export async function handleCancelGet(request: Request, env: Env): Promise<Response> {
  const query = new URL(request.url).searchParams;
  const row = await authorised(env.DB, query.get('id'), query.get('token'));
  if (!row) return notFound();
  return json({ status: row.status, type: row.type, start: isoSeconds(row.start_utc), end: isoSeconds(row.end_utc) });
}

/** POST /api/cancel {id, token, note?}. */
export async function handleCancelPost(request: Request, env: Env): Promise<Response> {
  if (!sameOrigin(request, isDev(env, request))) return json({ error: 'origin', message: 'Request blocked.' }, 403);
  const raw = await readBodyText(request, MAX_BODY_BYTES);
  if (raw === null) return json({ error: 'too_large', message: 'That is too long.' }, 413);
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    input = null;
  }
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return badRequest();
  const body = input as Record<string, unknown>;
  if (body.note != null && typeof body.note !== 'string') return badRequest();
  const note = typeof body.note === 'string' ? clean(body.note).trim() : '';
  const row = await authorised(env.DB, body.id, body.token);
  return row ? cancel(env, request, row, note) : notFound();
}

async function cancel(env: Env, request: Request, row: BookingRow, note: string): Promise<Response> {
  const now = Date.now();
  let done: BookingRow | null;
  if (row.status === 'pending') {
    done = await cancelPending(env.DB, row.id, now);
  } else if (row.status === 'confirmed') {
    await googleFor(env, request).deleteEvent(env, row.gcal_event_id ?? '');
    done = await cancelConfirmed(env.DB, row.id, now);
  } else {
    return byStatus(row.status);
  }
  if (!done) {
    const current = await bookingByPublicId(env.DB, row.public_id);
    return current ? byStatus(current.status) : notFound();
  }
  await tellOwner(env, request, row.status, done, note);
  return byStatus('cancelled');
}

function telegramNote(note: string) {
  if (note.length <= TELEGRAM_NOTE_MAX) return note;
  let end = TELEGRAM_NOTE_MAX - 1;
  const last = note.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${note.slice(0, end)}…`;
}

async function tellOwner(env: Env, request: Request, was: 'pending' | 'confirmed', done: BookingRow, note: string) {
  const tg = telegramFor(env, request);
  const shown = telegramNote(note);
  const attempt = async (what: string, step: () => Promise<void>) => {
    try {
      await step();
    } catch (error) {
      console.error(`cancel ${done.public_id}: ${what} failed (${errorName(error)})`);
    }
  };
  if (was === 'pending') {
    await attempt('telegram edit', () => tg.editStatus(env, done, 'cancelled', shown));
    await refreshPinnedStatusBar(env, tg, Date.now());
    return;
  }
  await attempt('telegram edit', () => tg.editStatus(env, done, 'cancelled'));
  await attempt('telegram notice', async () => {
    const slot = hostSlot(done);
    const text = `${done.guest_name} cancelled ${slot.times} on ${slot.day}${shown ? `\n${shown}` : ''}`;
    await tg.sendText(env, text, done.tg_message_id ?? undefined, { honorQuietHours: true });
  });
  await refreshPinnedStatusBar(env, tg, Date.now());
}
