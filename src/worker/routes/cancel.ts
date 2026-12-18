// GET and POST /api/cancel: guest self-service cancellation via private SHA-256-verified token link.
import { bookingByPublicId, cancelConfirmed, cancelPending, type BookingRow, type BookingStatus } from '../lib/db';
import { isDev, json, type Env } from '../lib/env';
import { googleFor } from '../lib/google';
import { clean, errorName, readBodyText, sameOrigin, sha256Hex } from '../lib/security';
import { hostSlot, telegramFor } from '../lib/telegram';

const MAX_BODY_BYTES = 20_000; // spec §5.1 "body ≤ 20 KB", the comments limit bookings.ts uses (P3)
// P10: Telegram's 4096-character message limit minus the longest request text the booking field limits allow
// (bookings.ts: name 60, email 254, link 300, topic 1000, time zone 64; with the "Cancelled…" line 1857 UTF-16 units),
// rounded down. A transport limit only: the API takes the whole note (P4).
const TELEGRAM_NOTE_MAX = 2000;

const SOMETHING_WRONG = 'Something went wrong. Please try again.'; // comments
const notFound = () => json({ error: 'not_found' }, 404); // the router's own body (P1)
const badRequest = () => json({ error: 'bad_request', message: SOMETHING_WRONG }, 400);
// P9: 200 only for `cancelled` (now or before); any other state is 409 and names it.
const byStatus = (status: BookingStatus) => json({ status }, status === 'cancelled' ? 200 : 409);

// Constant-time string comparison.
function safeEqual(a: string, b: string) {
  const enc = new TextEncoder();
  const x = enc.encode(a), y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

// Times as /api/slots shows them: ISO UTC without milliseconds (P2).
const isoSeconds = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');

/** P1: the row when `id` and `token` are non-empty strings and the token's SHA-256 matches the row's hash, else null.
 * An unknown id is compared with '' (the same 64-step loop), so it takes the same path as a wrong token. */
async function authorised(db: D1Database, id: unknown, token: unknown): Promise<BookingRow | null> {
  if (typeof id !== 'string' || typeof token !== 'string' || !id || !token) return null;
  const row = await bookingByPublicId(db, id);
  return safeEqual(await sha256Hex(token), row?.cancel_token_hash ?? '') ? row : null;
}

/** GET /api/cancel?id&token (P2): read-only, so no same-origin check. */
export async function handleCancelGet(request: Request, env: Env): Promise<Response> {
  const query = new URL(request.url).searchParams;
  const row = await authorised(env.DB, query.get('id'), query.get('token'));
  if (!row) return notFound();
  return json({ status: row.status, type: row.type, start: isoSeconds(row.start_utc), end: isoSeconds(row.end_utc) });
}

/** POST /api/cancel {id, token, note?}: P3's checks, then the decision table. */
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
  // '' = no note. No length limit of its own (P4): the body limit bounds it.
  const note = typeof body.note === 'string' ? clean(body.note).trim() : '';
  const row = await authorised(env.DB, body.id, body.token);
  return row ? cancel(env, request, row, note) : notFound();
}

// P6–P9. A Google or D1 error propagates: index.ts answers 500 and logs the class; the row is unchanged, so a retry is
// safe (P7, residual R4).
async function cancel(env: Env, request: Request, row: BookingRow, note: string): Promise<Response> {
  const now = Date.now();
  let done: BookingRow | null;
  if (row.status === 'pending') {
    done = await cancelPending(env.DB, row.id, now);
  } else if (row.status === 'confirmed') {
    // Google emails the guest the cancellation (spec §2 item 8); 404 and 410 count as deleted, an empty id throws.
    await googleFor(env, request).deleteEvent(env, row.gcal_event_id ?? '');
    done = await cancelConfirmed(env.DB, row.id, now);
  } else {
    return byStatus(row.status); // cancelled: 200, nothing done; declined, expired: 409
  }
  if (!done) {
    // P8: the row moved after it was read (a parallel decision or cancel); answer by its state and send nothing.
    const current = await bookingByPublicId(env.DB, row.public_id);
    return current ? byStatus(current.status) : notFound();
  }
  await tellOwner(env, request, row.status, done, note);
  return byStatus('cancelled');
}

/** P10: the note as Telegram shows it: whole up to TELEGRAM_NOTE_MAX units, else its first TELEGRAM_NOTE_MAX − 1 (one
 * fewer rather than split a surrogate pair) and "…". */
function telegramNote(note: string) {
  if (note.length <= TELEGRAM_NOTE_MAX) return note;
  let end = TELEGRAM_NOTE_MAX - 1;
  const last = note.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1; // a high surrogate: its pair would be split
  return `${note.slice(0, end)}…`;
}

// P10: through the request's client, each message best effort; a failure is logged with its class and never changes
// the answer. A pending request gets its message edited with the note; a confirmed call also gets a reply, since an
// edit is silent. Both texts carry the note cut for Telegram's length limit.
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
  if (was === 'pending') return attempt('telegram edit', () => tg.editStatus(env, done, 'cancelled', shown));
  await attempt('telegram edit', () => tg.editStatus(env, done, 'cancelled'));
  await attempt('telegram notice', async () => {
    const slot = hostSlot(done);
    const text = `${done.guest_name} cancelled ${slot.times} on ${slot.day}${shown ? `\n${shown}` : ''}`;
    await tg.sendText(env, text, done.tg_message_id ?? undefined);
  });
}
