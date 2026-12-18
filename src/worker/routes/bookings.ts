// POST /api/bookings (spec §3, §4, §5.1, §5.2; DD-04, DD-11, DD-31; L4 READINESS R5–R10). The checks run in the order
// of the comments system (C6); every refusal stores nothing. Guest text is stored as plain text.
import {
  CALL_TYPES,
  expireBeforeStartMs,
  HOST,
  isCallLanguage,
  languageChoiceMessage,
  PENDING_TTL_MS,
  PER_EMAIL_ACTIVE_CAP,
  type NoticeHours,
} from '../../data/meet';
import { replyMinutes } from '../../data/reply-window';
import { atRateLimit, countActiveForEmail, insertIfFree, type BookingRow } from '../lib/db';
import { isDev, json, type Env } from '../lib/env';
import { receivedEmail, sendMail } from '../lib/mail';
import { sendMail as sendDevMail } from '../lib/mail.fake';
import { clean, countLinks, errorName, randomId, readBodyText, sameOrigin, sha256Hex, verifyTurnstile } from '../lib/security';
import { getNoticeHours } from '../lib/settings';
import { SlotsInputError } from '../lib/slots';
import { telegramFor } from '../lib/telegram';
import { MINUTE_MS } from '../lib/time';
import { hostDate, hostDayBounds, openSlots, type CallMinutes } from './slots';

const MAX_BODY_BYTES = 20_000; // spec §5.1 "body ≤ 20 KB", the comments limit
const MIN_FILL_MS = 2000; // comments: a human needs at least 2 s to fill the form
const PUBLIC_ID_BYTES = 16; // spec §5.2: ≥ 128 bits, url-safe (22 chars)
const CANCEL_TOKEN_BYTES = 32; // R7 (43 chars)
// Field limits: spec §5.1 and DD-11; TZ_MAX from R6.
const NAME_MAX = 60;
const EMAIL_MAX = 254;
const TOPIC_MIN = 20;
const TOPIC_MAX = 1000;
const TOPIC_MAX_LINKS = 2;
const LINK_MAX = 300;
const TZ_MAX = 64;

const START_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
// The HTML Standard "valid e-mail address" (what <input type=email> accepts): ASCII, no space, <, >, comma, quote or line break.
const EMAIL_RE = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
const LINK_RE = /^https?:\/\/\S+$/i;
const TZ_RE = /^[A-Za-z][A-Za-z0-9_+\-/]*$/; // IANA name shape; offsets like +07:00 are not names

// API copy (C10, R3): design, spec or comments wording where it exists, else the shortest neutral English.
const MESSAGE = {
  bad_request: 'Something went wrong. Please try again.',
  origin: 'Request blocked.',
  too_large: 'That is too long.',
  too_fast: 'Please take a moment and try again.',
  captcha: 'The spam check failed. Please reload the page and try again.',
  rate: 'Too many requests. Please try again later.',
  slot_taken: 'That time was just taken.',
} as const;
const emailLimitMessage = (env: Env) =>
  `You already have ${PER_EMAIL_ACTIVE_CAP} open requests. Cancel one, or email ${env.MAIL_FROM || HOST.contactEmail}.`;
const FIELD_MESSAGE = {
  type: 'Choose a call type.',
  start: 'Choose a time.',
  name: `Enter your name, up to ${NAME_MAX} characters, without links.`,
  email: 'Enter a full email address, like name@example.com.',
  language: languageChoiceMessage(),
  topic: `Write ${TOPIC_MIN} to ${TOPIC_MAX} characters, with at most ${TOPIC_MAX_LINKS} links.`,
  link: `Enter a link that starts with http:// or https://, up to ${LINK_MAX} characters.`,
  tz: 'Choose a valid time zone.',
} as const;

type Field = keyof typeof FIELD_MESSAGE;
type Fields = { type: CallMinutes; start: number; name: string; email: string; language: string; topic: string; link: string | null; tz: string };

const refuse = (status: number, error: keyof typeof MESSAGE) => json({ error, message: MESSAGE[error] }, status);
const refuseEmailLimit = (env: Env) => json({ error: 'email_limit', message: emailLimitMessage(env) }, 409);

// A string field after clean(); any other JSON value is not text and fails its field.
const text = (value: unknown) => (typeof value === 'string' ? clean(value) : undefined);

function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** R6: the cleaned fields, or the first failing field in the order type, start, name, email, language, topic, link, tz. */
function readFields(input: Record<string, unknown>): Fields | Field {
  const type = CALL_TYPES.find((t) => t.minutes === input.type)?.minutes;
  if (!type) return 'type';
  const iso = typeof input.start === 'string' && START_RE.test(input.start) ? input.start : '';
  const start = Date.parse(iso);
  // It must round-trip (`.000` added when it has no fraction): V8 rolls 2027-02-30 over to 2 March (DD-25).
  const canonical = iso.includes('.') ? iso : iso.replace('Z', '.000Z');
  if (!Number.isFinite(start) || new Date(start).toISOString() !== canonical) return 'start';
  const name = text(input.name)?.replace(/\s+/g, ' ').trim() ?? '';
  if (!name || name.length > NAME_MAX || countLinks(name) > 0) return 'name';
  const email = text(input.email)?.trim() ?? '';
  if (email.length > EMAIL_MAX || !EMAIL_RE.test(email)) return 'email';
  const language = input.language;
  if (!isCallLanguage(language)) return 'language';
  const topic = text(input.topic)?.replace(/\n{3,}/g, '\n\n').trim() ?? '';
  if (topic.length < TOPIC_MIN || topic.length > TOPIC_MAX || countLinks(topic) > TOPIC_MAX_LINKS) return 'topic';
  const link = input.link == null ? '' : text(input.link)?.trim(); // absent, null or empty → NULL
  if (link === undefined || (link && (link.length > LINK_MAX || !LINK_RE.test(link)))) return 'link';
  const tz = text(input.tz)?.trim() ?? '';
  if (tz.length > TZ_MAX || !TZ_RE.test(tz) || !isTimeZone(tz)) return 'tz';
  return { type, start, name, email, language, topic, link: link || null, tz };
}

/** R9: `start` is one of openSlots' answers for its host day (fresh Google busy, D1 rows, every slot rule). */
async function isOffered(env: Env, request: Request, f: Fields, nowMs: number, noticeHours: NoticeHours): Promise<boolean> {
  const date = hostDate(f.start);
  try {
    const slots = await openSlots(env, request, { type: f.type, from: date, to: date, nowMs, noticeHours });
    return slots.some((s) => s.start === f.start);
  } catch (error) {
    // A well-formed start whose host date computeSlots cannot take (e.g. year 0001) is simply not offered.
    if (error instanceof SlotsInputError) return false;
    throw error;
  }
}

const atEmailCap = async (env: Env, email: string, nowMs: number) =>
  (await countActiveForEmail(env.DB, email, nowMs)) >= PER_EMAIL_ACTIVE_CAP;

/** R10: Telegram notice and "received" email, each with its own catch; a failure never changes the answer. */
async function afterInsert(env: Env, request: Request, dev: boolean, row: BookingRow, cancelToken: string): Promise<void> {
  // Logged: the public id and the error class only, never guest fields or the token.
  const report = (what: string) => (error: unknown) =>
    console.error(`booking ${row.public_id}: ${what} failed (${errorName(error)})`);
  const cancelUrl = `${env.SITE_URL}/cancel?id=${row.public_id}&token=${cancelToken}`; // spec §6 page /cancel?id=&token=
  const send = dev ? sendDevMail : sendMail;
  const mail = async () => send(env, { to: row.guest_email, ...receivedEmail(row, cancelUrl) });
  await Promise.all([
    telegramFor(env, request).notifyNew(env, row).catch(report('telegram notice')),
    mail().catch(report('received email')), // no retry (spec §4 names retries for Telegram only)
  ]);
}

export async function handleBookings(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const dev = isDev(env, request);
  if (!sameOrigin(request, dev)) return refuse(403, 'origin');
  const raw = await readBodyText(request, MAX_BODY_BYTES);
  if (raw === null) return refuse(413, 'too_large');
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    input = null;
  }
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return refuse(400, 'bad_request');
  const body = input as Record<string, unknown>;
  const fields = readFields(body);
  if (typeof fields === 'string') return json({ error: 'field', field: fields, message: FIELD_MESSAGE[fields] }, 400);

  // Bots: honeypot filled → pretend success with an id of the real shape; impossibly fast → ask to wait (comments).
  if (body.website) return json({ status: 'pending', publicId: randomId(PUBLIC_ID_BYTES) }, 201);
  if (!(Number(body.elapsed ?? 0) >= MIN_FILL_MS)) return refuse(400, 'too_fast');

  const ip = request.headers.get('cf-connecting-ip');
  const token = typeof body.token === 'string' ? body.token : '';
  if (!dev && !(await verifyTurnstile(env.TURNSTILE_SECRET, token, ip))) return refuse(403, 'captcha');

  // Best-effort pre-checks, as comments; the insert guards below hold under concurrency.
  const now = Date.now();
  const ipHash = await sha256Hex(`${ip ?? 'unknown'}:${env.IP_SALT ?? 'change-me-in-production'}`);
  if (await atRateLimit(env.DB, ipHash, now)) return refuse(429, 'rate');
  if (await atEmailCap(env, fields.email, now)) return refuseEmailLimit(env);
  // One read of the owner's notice for the slot check and the expiry, so a change in between cannot split them (DD-31).
  const noticeHours = await getNoticeHours(env.DB);
  if (!(await isOffered(env, request, fields, now, noticeHours))) return refuse(409, 'slot_taken');

  const cancelToken = randomId(CANCEL_TOKEN_BYTES); // only ever in the email link; stored as its SHA-256 (R7)
  const row = await insertIfFree(
    env.DB,
    {
      public_id: randomId(PUBLIC_ID_BYTES),
      type: fields.type,
      start_utc: fields.start,
      end_utc: fields.start + fields.type * MINUTE_MS,
      guest_name: fields.name,
      guest_email: fields.email,
      guest_tz: fields.tz,
      language: fields.language,
      topic: fields.topic,
      link: fields.link,
      cancel_token_hash: await sha256Hex(cancelToken),
      ip_hash: ipHash,
      created_at: now,
      expires_at: Math.min(now + PENDING_TTL_MS, fields.start - expireBeforeStartMs(noticeHours)),
    },
    hostDayBounds(hostDate(fields.start)),
  );
  // A parallel request won a guard (R8): tell the rate limit, the email cap and the slot apart, in this order (R5 step 12).
  if (!row) {
    if (await atRateLimit(env.DB, ipHash, now)) return refuse(429, 'rate');
    if (await atEmailCap(env, fields.email, now)) return refuseEmailLimit(env);
    return refuse(409, 'slot_taken');
  }

  const effects = afterInsert(env, request, dev, row, cancelToken);
  // The runtime always passes ctx; without one (a direct call) the side effects finish before the answer.
  if (ctx) ctx.waitUntil(effects);
  else await effects;
  // replyMinutes: the window the /done page states, from the stored row like the received email (DD-31).
  return json({ status: 'pending', publicId: row.public_id, replyMinutes: replyMinutes(row) }, 201);
}
