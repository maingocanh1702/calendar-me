// GET /api/reschedule, GET /api/reschedule/slots, POST /api/reschedule (DD-36 Option A, Phase 3).
// Pending requests update atomically in D1, edit their Telegram card (keeping Approve/Decline) and send
// rescheduledEmail. Confirmed calls move directly via Google Calendar events.patch (sendUpdates=all, keeping
// the Meet link), update D1 optimistically with compensation, and reply to the owner's Telegram thread.
import {
  expireBeforeStartMs,
  findCallType,
  HOST,
  HOST_TIME_ZONE,
  MAX_RESCHEDULES,
  PENDING_TTL_MS,
  RESCHEDULE_NOTE_MAX,
  type InviteCallMinutes,
  type NoticeHours,
} from '../../data/meet';
import { noticeText, replyMinutes } from '../../data/reply-window';
import {
  bookingByPublicId,
  CLAIM_MS,
  claimConfirmedMutation,
  releaseConfirmedMutation,
  rescheduleConfirmed,
  reschedulePending,
  type BookingRow,
  type BookingStatus,
} from '../lib/db';
import { isDev, json, type Env } from '../lib/env';
import { googleFor } from '../lib/google';
import { rescheduledEmail, sendMail } from '../lib/mail';
import { sendMail as sendDevMail } from '../lib/mail.fake';
import { clean, errorName, manageUrlsFor, readBodyText, sameOrigin } from '../lib/security';
import { getHostSettings } from '../lib/settings';
import { SlotsInputError, validateRangeBounds } from '../lib/slots';
import { refreshPinnedStatusBar } from '../lib/pinned-status';
import { hostSlot, telegramFor } from '../lib/telegram';
import { MINUTE_MS } from '../lib/time';
import { authorised } from './cancel';
import { hostDate, hostDayBounds, openSlots } from './slots';

const MAX_BODY_BYTES = 20_000;
const TZ_MAX = 64;
const START_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
const TZ_RE = /^[A-Za-z][A-Za-z0-9_+\-/]*$/;

const SOMETHING_WRONG = 'Something went wrong. Please try again.';

export type RescheduleBlockReason = 'past' | 'too_close' | 'limit_reached';

const notFound = () => json({ error: 'not_found' }, 404);
const badRequest = () => json({ error: 'bad_request', message: SOMETHING_WRONG }, 400);
const isoSeconds = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');

function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function parseStartIso(value: unknown): number | null {
  if (typeof value !== 'string' || !START_RE.test(value)) return null;
  const ms = Date.parse(value);
  const canonical = value.includes('.') ? value : value.replace('Z', '.000Z');
  return Number.isFinite(ms) && new Date(ms).toISOString() === canonical ? ms : null;
}

function terminalMessage(status: BookingStatus): string {
  if (status === 'cancelled') return 'This call was cancelled.';
  if (status === 'declined') return 'This request was declined.';
  if (status === 'expired') return 'This request expired.';
  return 'This call cannot be rescheduled.';
}

/**
 * Pure eligibility rule for DD-36 Option A + DD-31 expiry:
 * - Terminal statuses (declined/expired/cancelled) and pending rows already past `expires_at` cannot reschedule
 *   (reason = null; effectiveStatus becomes 'expired' for due pending rows even before the 15-min cron runs).
 * - Active rows (non-expired pending / confirmed) are checked in priority order: past -> limit_reached -> too_close.
 */
export function checkRescheduleEligibility(
  row: Pick<BookingRow, 'status' | 'start_utc' | 'reschedule_count' | 'expires_at'>,
  nowMs: number,
  noticeHours: NoticeHours,
): { canReschedule: boolean; reason: RescheduleBlockReason | null; effectiveStatus: BookingStatus } {
  if (row.status !== 'pending' && row.status !== 'confirmed') {
    return { canReschedule: false, reason: null, effectiveStatus: row.status };
  }
  if (row.status === 'pending' && row.expires_at <= nowMs) {
    return { canReschedule: false, reason: null, effectiveStatus: 'expired' };
  }
  if (row.start_utc <= nowMs) return { canReschedule: false, reason: 'past', effectiveStatus: row.status };
  if (row.reschedule_count >= MAX_RESCHEDULES) {
    return { canReschedule: false, reason: 'limit_reached', effectiveStatus: row.status };
  }
  if (row.start_utc - nowMs < noticeHours * 60 * MINUTE_MS) {
    return { canReschedule: false, reason: 'too_close', effectiveStatus: row.status };
  }
  return { canReschedule: true, reason: null, effectiveStatus: row.status };
}

function blockResponse(reason: RescheduleBlockReason, status: BookingStatus, noticeHours: NoticeHours): Response {
  if (reason === 'past') {
    return json({ error: 'past', status, message: 'This call has already started.' }, 409);
  }
  if (reason === 'limit_reached') {
    return json(
      { error: 'limit_reached', status, message: `This call has reached the maximum of ${MAX_RESCHEDULES} reschedules.` },
      409,
    );
  }
  return json(
    {
      error: 'too_close',
      status,
      message: `Calls can’t be rescheduled within ${noticeText(noticeHours)} of the start time.`,
    },
    409,
  );
}

/** GET /api/reschedule?id=<publicId>&token=<token>: read-only status & reschedule eligibility. */
export async function handleRescheduleGet(request: Request, env: Env): Promise<Response> {
  const query = new URL(request.url).searchParams;
  const row = await authorised(env.DB, query.get('id'), query.get('token'));
  if (!row) return notFound();
  const now = Date.now();
  const settings = await getHostSettings(env.DB);
  const { canReschedule, reason, effectiveStatus } = checkRescheduleEligibility(row, now, settings.noticeHours);
  return json({
    status: effectiveStatus,
    canReschedule,
    reason,
    type: row.type,
    start: isoSeconds(row.start_utc),
    end: isoSeconds(row.end_utc),
    guestTz: row.guest_tz,
    rescheduleCount: row.reschedule_count,
    maxReschedules: MAX_RESCHEDULES,
    noticeHours: settings.noticeHours,
  });
}

/**
 * GET /api/reschedule/slots?id=<publicId>&token=<token>&from=YYYY-MM-DD&to=YYYY-MM-DD
 * Returns free slots for this booking's call type with this booking excluded from overlap & dailyCap
 * (and its own exact Google busy block excluded when confirmed), omitting its current start time.
 */
export async function handleRescheduleSlots(request: Request, env: Env): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const row = await authorised(env.DB, params.get('id'), params.get('token'));
  if (!row) return notFound();
  const call = findCallType(row.type);
  if (!call) throw new Error(`reschedule slots: unknown call type ${row.type}`);

  const nowMs = Date.now();
  const settings = await getHostSettings(env.DB);
  const { canReschedule } = checkRescheduleEligibility(row, nowMs, settings.noticeHours);
  const from = params.get('from') ?? '';
  const to = params.get('to') ?? '';

  let slots: Array<{ start: number; end: number }> = [];
  try {
    if (canReschedule) {
      const offered = await openSlots(env, request, {
        type: call.minutes,
        from,
        to,
        nowMs,
        noticeHours: settings.noticeHours,
        dailyCap: settings.dailyCap,
        paused: settings.paused,
        excludeBookingId: row.id,
        excludeBusyBlock: row.status === 'confirmed' ? { start: row.start_utc, end: row.end_utc } : undefined,
      });
      slots = offered.filter((s) => s.start !== row.start_utc);
    } else {
      validateRangeBounds(from, to);
    }
  } catch (error) {
    if (error instanceof SlotsInputError) return json({ error: 'bad_request', message: error.message }, 400);
    throw error;
  }

  return json({
    timezone: HOST_TIME_ZONE,
    type: call.minutes,
    slots: slots.map((s) => ({ start: isoSeconds(s.start), end: isoSeconds(s.end) })),
    noticeHours: settings.noticeHours,
    paused: settings.paused,
    pauseMessage: settings.paused ? settings.pauseMessage : '',
    generatedAt: new Date(nowMs).toISOString(),
  });
}

async function attempt(publicId: string, what: string, step: () => Promise<void>): Promise<void> {
  try {
    await step();
  } catch (error) {
    console.error(`reschedule ${publicId}: ${what} failed (${errorName(error)})`);
  }
}

async function notifyPendingMoved(
  env: Env,
  request: Request,
  dev: boolean,
  before: BookingRow,
  updated: BookingRow,
  token: string,
  note: string,
  nowMs: number,
): Promise<void> {
  const tg = telegramFor(env, request);
  const oldSlot = hostSlot(before);
  const newSlot = hostSlot(updated);
  const { cancelUrl, rescheduleUrl } = manageUrlsFor(env.SITE_URL, updated.public_id, token);
  const send = dev ? sendDevMail : sendMail;

  const tasks: Array<Promise<void>> = [
    attempt(updated.public_id, 'rescheduled email', () =>
      send(env, { to: updated.guest_email, ...rescheduledEmail(updated, cancelUrl, rescheduleUrl, nowMs) }),
    ),
  ];
  if (updated.tg_message_id != null) {
    const replyLine = `${updated.guest_name} moved their request: ${oldSlot.times} on ${oldSlot.day} → ${newSlot.times} on ${newSlot.day}${note ? `\n${note}` : ''}`;
    tasks.push(
      (async () => {
        await attempt(updated.public_id, 'telegram edit', () => tg.editPending(env, updated));
        await attempt(updated.public_id, 'telegram notice', () =>
          tg.sendText(env, replyLine, updated.tg_message_id!, { honorQuietHours: true }),
        );
      })(),
    );
  }
  await Promise.all(tasks);
  await refreshPinnedStatusBar(env, tg, Date.now());
}

async function notifyConfirmedMoved(
  env: Env,
  request: Request,
  before: BookingRow,
  updated: BookingRow,
  note: string,
): Promise<void> {
  const tg = telegramFor(env, request);
  const oldSlot = hostSlot(before);
  const newSlot = hostSlot(updated);
  const replyLine = `${updated.guest_name} rescheduled ${oldSlot.times} on ${oldSlot.day} → ${newSlot.times} on ${newSlot.day}${note ? `\n${note}` : ''}`;

  await attempt(updated.public_id, 'telegram edit', () =>
    tg.editStatus(env, updated, 'confirmed', 'Rescheduled by the guest.'),
  );
  await attempt(updated.public_id, 'telegram notice', () =>
    tg.sendText(env, replyLine, updated.tg_message_id ?? undefined, { honorQuietHours: true }),
  );
  await refreshPinnedStatusBar(env, tg, Date.now());
}

/** POST /api/reschedule { id, token, start, tz, note? }: moves a pending or confirmed booking to a new open slot. */
export async function handleReschedulePost(request: Request, env: Env): Promise<Response> {
  const dev = isDev(env, request);
  if (!sameOrigin(request, dev)) return json({ error: 'origin', message: 'Request blocked.' }, 403);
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

  const row = await authorised(env.DB, body.id, body.token);
  if (!row) return notFound();
  const token = body.token as string;

  const newStart = parseStartIso(body.start);
  if (newStart === null) return json({ error: 'field', field: 'start', message: 'Choose a time.' }, 400);
  const tz = typeof body.tz === 'string' ? clean(body.tz).trim() : '';
  if (!tz || tz.length > TZ_MAX || !TZ_RE.test(tz) || !isTimeZone(tz)) {
    return json({ error: 'field', field: 'tz', message: 'Choose a valid time zone.' }, 400);
  }
  const note = typeof body.note === 'string' ? clean(body.note).replace(/\n{3,}/g, '\n\n').trim() : '';
  if (note.length > RESCHEDULE_NOTE_MAX) {
    return json(
      { error: 'field', field: 'note', message: `Note must be at most ${RESCHEDULE_NOTE_MAX} characters.` },
      400,
    );
  }

  const now = Date.now();
  const settings = await getHostSettings(env.DB);
  const eligibility = checkRescheduleEligibility(row, now, settings.noticeHours);
  if (!eligibility.canReschedule) {
    if (eligibility.reason) return blockResponse(eligibility.reason, eligibility.effectiveStatus, settings.noticeHours);
    return json(
      { error: 'not_reschedulable', status: eligibility.effectiveStatus, message: terminalMessage(eligibility.effectiveStatus) },
      409,
    );
  }
  if (settings.paused) {
    const contact = env.MAIL_FROM || HOST.contactEmail;
    return json({ error: 'paused', message: `Bookings are currently paused. Please email ${contact}.` }, 409);
  }
  if (newStart === row.start_utc) {
    return json({ error: 'same_time', message: 'Choose a different time from your current booking.' }, 400);
  }
  if (row.status === 'pending' && row.decided_at != null && row.decided_at > now - CLAIM_MS) {
    return json({ error: 'busy', status: 'pending', message: 'Please try again in a moment.' }, 409);
  }

  const call = findCallType(row.type);
  if (!call) throw new Error(`reschedule: unknown call type ${row.type}`);
  const minutes: InviteCallMinutes = call.minutes;
  const targetDate = hostDate(newStart);

  let isFree = false;
  try {
    const offered = await openSlots(env, request, {
      type: minutes,
      from: targetDate,
      to: targetDate,
      nowMs: now,
      noticeHours: settings.noticeHours,
      dailyCap: settings.dailyCap,
      paused: settings.paused,
      excludeBookingId: row.id,
      excludeBusyBlock: row.status === 'confirmed' ? { start: row.start_utc, end: row.end_utc } : undefined,
    });
    isFree = offered.some((s) => s.start === newStart);
  } catch (error) {
    if (error instanceof SlotsInputError) isFree = false;
    else throw error;
  }
  if (!isFree) return json({ error: 'slot_taken', message: 'That time was just taken.' }, 409);

  const newEnd = newStart + minutes * MINUTE_MS;
  const day = hostDayBounds(targetDate);

  if (row.status === 'pending') {
    const newExpiresAt = Math.min(now + PENDING_TTL_MS, newStart - expireBeforeStartMs(settings.noticeHours));
    const updated = await reschedulePending(env.DB, {
      id: row.id,
      expectedStartUtc: row.start_utc,
      expectedRescheduleCount: row.reschedule_count,
      startUtc: newStart,
      endUtc: newEnd,
      guestTz: tz,
      expiresAt: newExpiresAt,
      nowMs: now,
      day,
      dailyCap: settings.dailyCap,
    });
    if (!updated) {
      const current = await bookingByPublicId(env.DB, row.public_id);
      if (!current) return notFound();
      if (current.status !== 'pending') {
        if (current.status === 'confirmed') {
          return json({ error: 'busy', status: 'confirmed', message: 'Please try again in a moment.' }, 409);
        }
        return json({ error: 'not_reschedulable', status: current.status, message: terminalMessage(current.status) }, 409);
      }
      if (current.expires_at <= now) {
        return json({ error: 'not_reschedulable', status: 'expired', message: terminalMessage('expired') }, 409);
      }
      if (current.reschedule_count >= MAX_RESCHEDULES) {
        return blockResponse('limit_reached', current.status, settings.noticeHours);
      }
      if (
        current.start_utc !== row.start_utc ||
        current.reschedule_count !== row.reschedule_count ||
        (current.decided_at != null && current.decided_at > now - CLAIM_MS)
      ) {
        return json({ error: 'busy', status: 'pending', message: 'Please try again in a moment.' }, 409);
      }
      return json({ error: 'slot_taken', message: 'That time was just taken.' }, 409);
    }

    await notifyPendingMoved(env, request, dev, row, updated, token, note, now);
    return json({
      status: updated.status,
      type: updated.type,
      start: isoSeconds(updated.start_utc),
      end: isoSeconds(updated.end_utc),
      guestTz: updated.guest_tz,
      rescheduleCount: updated.reschedule_count,
      maxReschedules: MAX_RESCHEDULES,
      replyMinutes: replyMinutes({ created_at: now, expires_at: updated.expires_at }),
    });
  }

  // Confirmed branch (DD-36 Option A, DD-37, DD-46): acquire shared booking-level lock BEFORE Google PATCH so
  // concurrent Telegram Host Cancel and confirmed reschedule serialize cleanly without ever cancelling a moved slot.
  if (!row.gcal_event_id) throw new Error('reschedule: confirmed booking missing gcal_event_id');
  const eventId = row.gcal_event_id;
  const google = googleFor(env, request);
  const lockClaimedAt = await claimConfirmedMutation(env.DB, row.id, row.reschedule_count, 'reschedule', now);
  if (lockClaimedAt === null) {
    const current = await bookingByPublicId(env.DB, row.public_id);
    if (!current) return notFound();
    if (current.status !== 'confirmed') {
      return json({ error: 'not_reschedulable', status: current.status, message: terminalMessage(current.status) }, 409);
    }
    if (current.reschedule_count >= MAX_RESCHEDULES) {
      return blockResponse('limit_reached', current.status, settings.noticeHours);
    }
    return json({ error: 'busy', status: 'confirmed', message: 'Please try again in a moment.' }, 409);
  }

  let updated: BookingRow | null;
  const revertTo = (startUtc: number, endUtc: number) =>
    google
      .updateEventTime(env, eventId, startUtc, endUtc)
      .catch((err) => console.error(`reschedule ${row.public_id}: google revert failed (${errorName(err)})`));

  try {
    await google.updateEventTime(env, eventId, newStart, newEnd);

    updated = await rescheduleConfirmed(env.DB, {
      id: row.id,
      expectedStartUtc: row.start_utc,
      expectedRescheduleCount: row.reschedule_count,
      startUtc: newStart,
      endUtc: newEnd,
      guestTz: tz,
      nowMs: now,
      day,
      dailyCap: settings.dailyCap,
      expectedLockClaimedAt: lockClaimedAt,
    }).catch(async (error: unknown) => {
      // Compensation cases (c)-(e): re-read row; revert Google only when D1 confirms the row is still confirmed at another time.
      const current = await bookingByPublicId(env.DB, row.public_id).catch(() => undefined);
      if (current && current.status === 'confirmed' && (current.start_utc !== newStart || current.end_utc !== newEnd)) {
        await revertTo(current.start_utc, current.end_utc);
      }
      throw error;
    });
  } finally {
    await releaseConfirmedMutation(env.DB, row.id, lockClaimedAt).catch(() => {});
  }

  if (!updated) {
    const current = await bookingByPublicId(env.DB, row.public_id);
    if (!current) {
      await revertTo(row.start_utc, row.end_utc);
      return notFound();
    }
    if (current.status === 'confirmed') {
      if (current.start_utc !== newStart || current.end_utc !== newEnd) {
        await revertTo(current.start_utc, current.end_utc);
      }
      if (current.start_utc !== row.start_utc || current.reschedule_count !== row.reschedule_count) {
        return json({ error: 'busy', status: 'confirmed', message: 'Please try again in a moment.' }, 409);
      }
      return json({ error: 'slot_taken', message: 'That time was just taken.' }, 409);
    }
    // Parallel cancel/state change: do not revert Google (cancel already deleted the event).
    return json({ error: 'busy', status: current.status, message: 'This booking was just updated. Please reload the page.' }, 409);
  }

  await notifyConfirmedMoved(env, request, row, updated, note);
  return json({
    status: updated.status,
    type: updated.type,
    start: isoSeconds(updated.start_utc),
    end: isoSeconds(updated.end_utc),
    guestTz: updated.guest_tz,
    rescheduleCount: updated.reschedule_count,
    maxReschedules: MAX_RESCHEDULES,
  });
}
