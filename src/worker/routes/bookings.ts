// POST /api/bookings: validates input, spam guards, rate/email caps, pause switch, optional invite links
// (including VIP auto-approve with pending fallback), and inserts atomically in D1.
import {
  CALL_TYPES,
  expireBeforeStartMs,
  findCallType,
  HOST,
  isCallLanguage,
  languageChoiceMessage,
  MAX_EXTRA_GUESTS,
  PENDING_TTL_MS,
  PER_EMAIL_ACTIVE_CAP,
  type InviteCallMinutes,
  type TimeWindow,
} from '../../data/meet';
import { replyMinutes } from '../../data/reply-window';
import {
  atRateLimit,
  bookingByPublicId,
  countActiveForEmail,
  finishDecision,
  insertIfFree,
  insertIfFreeWithInvite,
  releaseDecision,
  type BookingRow,
  type InviteLinkRow,
} from '../lib/db';
import { isDev, json, type Env } from '../lib/env';
import { GoogleError, googleFor } from '../lib/google';
import { receivedEmail, sendMail } from '../lib/mail';
import { sendMail as sendDevMail } from '../lib/mail.fake';
import {
  clean,
  countLinks,
  errorName,
  manageToken,
  manageUrlsFor,
  randomId,
  readBodyText,
  resolveManageSecret,
  sameOrigin,
  sha256Hex,
  verifyTurnstile,
} from '../lib/security';
import { getBookingFlowSettings, isInQuietHours, type HostSettings } from '../lib/settings';
import { SlotsInputError } from '../lib/slots';
import { refreshPinnedStatusBar } from '../lib/pinned-status';
import { telegramFor } from '../lib/telegram';
import { MINUTE_MS } from '../lib/time';
import { resolveInviteLink } from './invite';
import { hostDate, hostDayBounds, openSlots } from './slots';

const MAX_BODY_BYTES = 20_000;
const MIN_FILL_MS = 2000;
const PUBLIC_ID_BYTES = 16;
const CANCEL_TOKEN_BYTES = 32;
const NAME_MAX = 60;
const EMAIL_MAX = 254;
const TOPIC_MIN = 20;
const TOPIC_MAX = 1000;
const TOPIC_MAX_LINKS = 2;
const LINK_MAX = 300;
const TZ_MAX = 64;

const START_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
const EMAIL_RE = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
const LINK_RE = /^https?:\/\/\S+$/i;
const TZ_RE = /^[A-Za-z][A-Za-z0-9_+\-/]*$/;

const MESSAGE = {
  bad_request: 'Something went wrong. Please try again.',
  origin: 'Request blocked.',
  too_large: 'That is too long.',
  too_fast: 'Please take a moment and try again.',
  captcha: 'The spam check failed. Please reload the page and try again.',
  rate: 'Too many requests. Please try again later.',
  slot_taken: 'That time was just taken.',
  link_invalid: 'This personal link is no longer active.',
  link_revoked: 'This personal link is no longer active.',
  link_expired: 'This personal link is no longer active.',
  link_used: 'This personal link has already been used.',
} as const;

const contactOf = (env: Env) => env.MAIL_FROM || HOST.contactEmail;
const emailLimitMessage = (env: Env) =>
  `You already have ${PER_EMAIL_ACTIVE_CAP} open requests. Cancel one, or email ${contactOf(env)}.`;
const pausedMessage = (env: Env) => `Bookings are currently paused. Please email ${contactOf(env)}.`;

const FIELD_MESSAGE = {
  type: 'Choose a call type.',
  start: 'Choose a time.',
  name: `Enter your name, up to ${NAME_MAX} characters, without links.`,
  email: 'Enter a full email address, like name@example.com.',
  language: languageChoiceMessage(),
  topic: `Write ${TOPIC_MIN} to ${TOPIC_MAX} characters, with at most ${TOPIC_MAX_LINKS} links.`,
  link: `Enter a link that starts with http:// or https://, up to ${LINK_MAX} characters.`,
  tz: 'Choose a valid time zone.',
  guests: `Add up to ${MAX_EXTRA_GUESTS} valid guest email addresses.`,
} as const;

type Field = keyof typeof FIELD_MESSAGE;
type FieldError = { field: Field; message: string };
type Fields = {
  type: InviteCallMinutes;
  start: number;
  name: string;
  email: string;
  language: string;
  topic: string;
  link: string | null;
  tz: string;
  guests: string[];
};

const refuse = (status: number, error: keyof typeof MESSAGE) => json({ error, message: MESSAGE[error] }, status);
const refuseEmailLimit = (env: Env) => json({ error: 'email_limit', message: emailLimitMessage(env) }, 409);
const refusePaused = (env: Env) => json({ error: 'paused', message: pausedMessage(env) }, 409);

const text = (value: unknown) => (typeof value === 'string' ? clean(value) : undefined);

function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function parseGuestsField(
  raw: unknown,
  primaryEmail: string,
): { ok: true; guests: string[] } | { ok: false; message: string } {
  if (raw === undefined || raw === null) return { ok: true, guests: [] };
  if (!Array.isArray(raw)) return { ok: false, message: FIELD_MESSAGE.guests };
  if (raw.length > MAX_EXTRA_GUESTS) return { ok: false, message: `Add at most ${MAX_EXTRA_GUESTS} extra guest emails.` };
  const primaryLower = primaryEmail.toLowerCase();
  const seen = new Set<string>();
  const guests: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') return { ok: false, message: FIELD_MESSAGE.email };
    const guest = clean(item).trim();
    if (!guest || guest.length > EMAIL_MAX || !EMAIL_RE.test(guest)) {
      return { ok: false, message: FIELD_MESSAGE.email };
    }
    const lower = guest.toLowerCase();
    if (lower === primaryLower) return { ok: false, message: 'That’s already your email address.' };
    if (seen.has(lower)) return { ok: false, message: 'Duplicate guest email address.' };
    seen.add(lower);
    guests.push(guest);
  }
  return { ok: true, guests };
}

const fieldFail = (field: Field, message: string = FIELD_MESSAGE[field]): FieldError => ({ field, message });

function readFields(input: Record<string, unknown>, allowInviteTypes = false): Fields | FieldError {
  const rawType = input.type;
  const type =
    typeof rawType === 'number'
      ? allowInviteTypes
        ? findCallType(rawType)?.minutes
        : CALL_TYPES.find((t) => t.minutes === rawType)?.minutes
      : undefined;
  if (!type) return fieldFail('type');
  const iso = typeof input.start === 'string' && START_RE.test(input.start) ? input.start : '';
  const start = Date.parse(iso);
  const canonical = iso.includes('.') ? iso : iso.replace('Z', '.000Z');
  if (!Number.isFinite(start) || new Date(start).toISOString() !== canonical) return fieldFail('start');
  const name = text(input.name)?.replace(/\s+/g, ' ').trim() ?? '';
  if (!name || name.length > NAME_MAX || countLinks(name) > 0) return fieldFail('name');
  const email = text(input.email)?.trim() ?? '';
  if (email.length > EMAIL_MAX || !EMAIL_RE.test(email)) return fieldFail('email');
  const language = input.language;
  if (!isCallLanguage(language)) return fieldFail('language');
  const topic = text(input.topic)?.replace(/\n{3,}/g, '\n\n').trim() ?? '';
  if (topic.length < TOPIC_MIN || topic.length > TOPIC_MAX || countLinks(topic) > TOPIC_MAX_LINKS) return fieldFail('topic');
  const link = input.link == null ? '' : text(input.link)?.trim();
  if (link === undefined || (link && (link.length > LINK_MAX || !LINK_RE.test(link)))) return fieldFail('link');
  const tz = text(input.tz)?.trim() ?? '';
  if (tz.length > TZ_MAX || !TZ_RE.test(tz) || !isTimeZone(tz)) return fieldFail('tz');
  const parsedGuests = parseGuestsField(input.guests, email);
  if (!parsedGuests.ok) return fieldFail('guests', parsedGuests.message);
  return { type, start, name, email, language, topic, link: link || null, tz, guests: parsedGuests.guests };
}

async function isOffered(
  env: Env,
  request: Request,
  f: Fields,
  nowMs: number,
  settings: HostSettings,
  invite?: { row: InviteLinkRow; customWindows: TimeWindow[] | null },
): Promise<boolean> {
  const date = hostDate(f.start);
  try {
    const slots = await openSlots(env, request, {
      type: f.type,
      from: date,
      to: date,
      nowMs,
      noticeHours: settings.noticeHours,
      minNoticeMsOverride: invite?.row.ignore_notice === 1 ? 0 : undefined,
      openWindows: invite?.customWindows ?? undefined,
      dailyCap: settings.dailyCap,
      paused: settings.paused,
    });
    return slots.some((s) => s.start === f.start);
  } catch (error) {
    if (error instanceof SlotsInputError) return false;
    throw error;
  }
}

const atEmailCap = async (env: Env, email: string, nowMs: number) =>
  (await countActiveForEmail(env.DB, email, nowMs)) >= PER_EMAIL_ACTIVE_CAP;

function inviteRefusal(error: 'not_found' | 'link_revoked' | 'link_expired' | 'link_used'): Response {
  if (error === 'not_found') return refuse(404, 'link_invalid');
  if (error === 'link_used') return refuse(409, 'link_used');
  return refuse(410, error);
}

async function afterInsert(
  env: Env,
  request: Request,
  dev: boolean,
  row: BookingRow,
  cancelToken: string,
  silent: boolean,
  pinnedMsgId: number | null,
): Promise<void> {
  const report = (what: string) => (error: unknown) =>
    console.error(`booking ${row.public_id}: ${what} failed (${errorName(error)})`);
  const { cancelUrl, rescheduleUrl } = manageUrlsFor(env.SITE_URL, row.public_id, cancelToken);
  const send = dev ? sendDevMail : sendMail;
  const mail = async () => send(env, { to: row.guest_email, ...receivedEmail(row, cancelUrl, rescheduleUrl) });
  const tg = telegramFor(env, request);
  await Promise.all([
    tg.notifyNew(env, row, { silent }).catch(report('telegram notice')),
    mail().catch(report('received email')),
  ]);
  await refreshPinnedStatusBar(env, tg, Date.now(), pinnedMsgId);
}

async function afterVipConfirmed(
  env: Env,
  request: Request,
  row: BookingRow,
  label: string,
  silent: boolean,
  pinnedMsgId: number | null,
): Promise<void> {
  const tg = telegramFor(env, request);
  await tg
    .notifyVipConfirmed(env, row, label, { silent })
    .catch((error: unknown) => console.error(`booking ${row.public_id}: telegram vip notice failed (${errorName(error)})`));
  await refreshPinnedStatusBar(env, tg, Date.now(), pinnedMsgId);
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
  if (body.inviteCode !== undefined && body.inviteCode !== null && typeof body.inviteCode !== 'string') {
    return refuse(400, 'bad_request');
  }
  const inviteCode = typeof body.inviteCode === 'string' ? body.inviteCode.trim() : '';
  const fields = readFields(body, Boolean(inviteCode));
  if ('field' in fields) return json({ error: 'field', field: fields.field, message: fields.message }, 400);

  if (body.website) return json({ status: 'pending', publicId: randomId(PUBLIC_ID_BYTES) }, 201);
  if (!(Number(body.elapsed ?? 0) >= MIN_FILL_MS)) return refuse(400, 'too_fast');

  const ip = request.headers.get('cf-connecting-ip');
  const token = typeof body.token === 'string' ? body.token : '';
  if (!dev && !(await verifyTurnstile(env.TURNSTILE_SECRET, token, ip))) return refuse(403, 'captcha');

  const now = Date.now();
  const ipHash = await sha256Hex(`${ip ?? 'unknown'}:${env.IP_SALT ?? 'change-me-in-production'}`);
  if (await atRateLimit(env.DB, ipHash, now)) return refuse(429, 'rate');
  if (await atEmailCap(env, fields.email, now)) return refuseEmailLimit(env);

  let invite: { row: InviteLinkRow; customWindows: TimeWindow[] | null } | undefined;
  if (inviteCode) {
    const resolved = await resolveInviteLink(env.DB, inviteCode, now);
    if (!resolved.ok) return inviteRefusal(resolved.error);
    if (fields.type !== resolved.invite.type) {
      return json({ error: 'field', field: 'type', message: FIELD_MESSAGE.type }, 400);
    }
    invite = { row: resolved.invite, customWindows: resolved.customWindows };
  }

  const flowSettings = await getBookingFlowSettings(env.DB, now);
  const settings = flowSettings.host;
  const silentNotice = isInQuietHours(flowSettings.quiet, now);
  if (settings.paused) return refusePaused(env);
  if (!(await isOffered(env, request, fields, now, settings, invite))) return refuse(409, 'slot_taken');

  const publicId = randomId(PUBLIC_ID_BYTES);
  const manageSecret = resolveManageSecret(env, request);
  const cancelToken = manageSecret ? await manageToken(manageSecret, publicId) : randomId(CANCEL_TOKEN_BYTES);
  const isVip = invite?.row.auto_approve === 1;
  const expiresAt =
    invite?.row.ignore_notice === 1
      ? Math.max(now + MINUTE_MS, Math.min(now + PENDING_TTL_MS, fields.start))
      : Math.min(now + PENDING_TTL_MS, fields.start - expireBeforeStartMs(settings.noticeHours));

  const newBooking = {
    public_id: publicId,
    type: fields.type,
    start_utc: fields.start,
    end_utc: fields.start + fields.type * MINUTE_MS,
    guest_name: fields.name,
    guest_email: fields.email,
    guest_tz: fields.tz,
    language: fields.language,
    topic: fields.topic,
    link: fields.link,
    extra_guests_json: fields.guests.length ? JSON.stringify(fields.guests) : null,
    cancel_token_hash: await sha256Hex(cancelToken),
    ip_hash: ipHash,
    created_at: now,
    expires_at: expiresAt,
    decided_at: isVip ? now : null,
  };
  const dayBounds = hostDayBounds(hostDate(fields.start));
  const row = invite
    ? await insertIfFreeWithInvite(env.DB, newBooking, dayBounds, settings.dailyCap, invite.row.code, now)
    : await insertIfFree(env.DB, newBooking, dayBounds, settings.dailyCap);

  if (!row) {
    if (invite) {
      const recheck = await resolveInviteLink(env.DB, invite.row.code, now);
      if (!recheck.ok) return inviteRefusal(recheck.error);
    }
    if (await atRateLimit(env.DB, ipHash, now)) return refuse(429, 'rate');
    if (await atEmailCap(env, fields.email, now)) return refuseEmailLimit(env);
    return refuse(409, 'slot_taken');
  }

  // VIP links auto-approve immediately by creating the Google Calendar event; on GoogleError, fall back to pending.
  if (isVip && invite) {
    const google = googleFor(env, request);
    const manageUrls = manageUrlsFor(env.SITE_URL, row.public_id, cancelToken);
    let event: { eventId: string; meetUrl: string | null } | null = null;
    try {
      event = await google.createEvent(env, row, manageUrls);
    } catch (error) {
      await releaseDecision(env.DB, row).catch(() => {});
      if (!(error instanceof GoogleError)) throw error;
      console.error(`booking ${row.public_id}: vip createEvent failed (${errorName(error)})`);
    }

    if (event) {
      const takeBack = () =>
        google
          .deleteEvent(env, event.eventId)
          .catch((err) => console.error(`booking ${row.public_id}: vip event delete failed (${errorName(err)})`));
      const confirmed = await finishDecision(
        env.DB,
        row,
        { status: 'confirmed', gcal_event_id: event.eventId, meet_url: event.meetUrl, decline_note: null },
        Date.now(),
      ).catch(async (error: unknown) => {
        const held = await bookingByPublicId(env.DB, row.public_id).then(
          (cur) => cur?.gcal_event_id === event.eventId,
          () => true,
        );
        if (!held) {
          await takeBack();
          await releaseDecision(env.DB, row).catch(() => {});
        }
        throw error;
      });

      if (confirmed) {
        const effects = afterVipConfirmed(env, request, confirmed, invite.row.label, silentNotice, flowSettings.pinnedMsgId);
        if (ctx) ctx.waitUntil(effects);
        else await effects;
        return json({ status: 'confirmed', publicId: confirmed.public_id }, 201);
      }
      await takeBack();
      await releaseDecision(env.DB, row).catch(() => {});
      const current = await bookingByPublicId(env.DB, row.public_id).catch(() => null);
      if (current?.status !== 'pending') {
        throw new Error('vip booking lost claim during confirmation');
      }
    }
  }

  const pendingRow = row.decided_at === null ? row : { ...row, decided_at: null };
  const effects = afterInsert(env, request, dev, pendingRow, cancelToken, silentNotice, flowSettings.pinnedMsgId);
  if (ctx) ctx.waitUntil(effects);
  else await effects;
  return json({ status: 'pending', publicId: row.public_id, replyMinutes: replyMinutes(row) }, 201);
}
