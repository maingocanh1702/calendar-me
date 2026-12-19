// Shared atomic booking decision executors (Approve & Decline) used by both the Telegram webhook
// (`routes/telegram.ts`) and the Telegram Mini App (`routes/tg-webapp.ts`, DD-54).
// Preserves 100% of S1/S4 invariants: fresh Google Calendar freeBusy conflict check across all calendars,
// HMAC manage-link verification, S4 compensation DELETE only when D1 confirms the event wasn't stored,
// and email-before-DB-commit on Decline.
import { bookingByPublicId, finishDecision, type BookingRow } from './db';
import { isDev, type Env } from './env';
import { GoogleError, googleFor, type ManageUrls } from './google';
import { declinedEmail, MailError, sendMail } from './mail';
import { sendMail as sendDevMail } from './mail.fake';
import { clean, errorName, manageToken, manageUrlsFor, resolveManageSecret, safeEqual, sha256Hex } from './security';

/** Maximum decline note length (spec §5.1 "reply ≤ 1000 chars"). */
export const DECLINE_NOTE_MAX = 1000;

export type ApproveClaimedResult =
  | { kind: 'confirmed'; booking: BookingRow }
  | { kind: 'stale'; row: BookingRow }
  | { kind: 'conflict'; row: BookingRow }
  | { kind: 'google_error' }
  | { kind: 'lost_claim' };

export type DeclineClaimedResult =
  | { kind: 'declined'; booking: BookingRow }
  | { kind: 'stale'; row: BookingRow }
  | { kind: 'mail_error' }
  | { kind: 'lost_claim' };

/** Validates & cleans an optional host decline note (<= DECLINE_NOTE_MAX chars; empty -> null). */
export function cleanDeclineNote(
  raw: unknown,
): { ok: true; note: string | null } | { ok: false; message: string } {
  if (raw === undefined || raw === null) return { ok: true, note: null };
  if (typeof raw !== 'string') {
    return { ok: false, message: 'Decline note must be text.' };
  }
  const cleaned = clean(raw).trim();
  if (!cleaned) return { ok: true, note: null };
  if (cleaned.length > DECLINE_NOTE_MAX) {
    return { ok: false, message: `Decline note must be at most ${DECLINE_NOTE_MAX} characters.` };
  }
  return { ok: true, note: cleaned };
}

/**
 * Executes Approve on an already-claimed pending `BookingRow` (caller holds `claimDecision` and releases in `finally`):
 * 1. Verifies optional `expectedRev === claimed.reschedule_count` (stale guest-reschedule guard).
 * 2. Runs a live `google.getBusy` check across `GOOGLE_CALENDAR_IDS`.
 * 3. Computes deterministic manage links when `cancel_token_hash` matches the active HMAC secret.
 * 4. Creates the Google Calendar + Meet event (`google.createEvent`).
 * 5. Commits `status = 'confirmed'` under the exact claim (`finishDecision`) with S4 compensation DELETE.
 */
export async function executeApproveClaimed(
  env: Env,
  request: Request,
  claimed: BookingRow,
  expectedRev?: number,
  logPrefix = 'telegram',
): Promise<ApproveClaimedResult> {
  if (expectedRev !== undefined && claimed.reschedule_count !== expectedRev) {
    return { kind: 'stale', row: claimed };
  }

  const report = (step: string) => (error: unknown) =>
    console.error(`${logPrefix} ${claimed.public_id}: ${step} failed (${errorName(error)})`);

  const google = googleFor(env, request);
  let event: { eventId: string; meetUrl: string | null };
  try {
    const busy = await google.getBusy(env, claimed.start_utc, claimed.end_utc);
    if (busy.some((b) => b.start < claimed.end_utc && b.end > claimed.start_utc)) {
      return { kind: 'conflict', row: claimed };
    }
    let manageUrls: ManageUrls | undefined;
    const secret = resolveManageSecret(env, request);
    if (secret) {
      const token = await manageToken(secret, claimed.public_id);
      // Embed Reschedule/Cancel links only when this booking's stored hash matches the recomputed HMAC:
      // legacy pre-Phase-3 random-token bookings or rows created under another secret stay clean.
      if (safeEqual(await sha256Hex(token), claimed.cancel_token_hash)) {
        manageUrls = manageUrlsFor(env.SITE_URL, claimed.public_id, token);
      }
    }
    event = await google.createEvent(env, claimed, manageUrls);
  } catch (error) {
    if (!(error instanceof GoogleError)) throw error;
    report('approve')(error);
    return { kind: 'google_error' };
  }

  // S4 compensation rule: delete the newly created Google event ONLY when D1 confirms the row does not hold it.
  const takeBack = () => google.deleteEvent(env, event.eventId).catch(report('event delete'));
  const done = await finishDecision(
    env.DB,
    claimed,
    { status: 'confirmed', gcal_event_id: event.eventId, meet_url: event.meetUrl, decline_note: null },
    Date.now(),
  ).catch(async (error: unknown) => {
    const held = await bookingByPublicId(env.DB, claimed.public_id).then(
      (now) => now?.gcal_event_id === event.eventId,
      () => true,
    );
    if (!held) await takeBack();
    throw error;
  });

  if (!done) {
    await takeBack();
    return { kind: 'lost_claim' };
  }
  return { kind: 'confirmed', booking: done };
}

/**
 * Executes Decline on an already-claimed pending `BookingRow` (caller holds `claimDecision` and releases in `finally`):
 * 1. Verifies optional `expectedRev === claimed.reschedule_count`.
 * 2. Sends the guest decline email first (`sendMail` / `sendDevMail`) so a declined row always had its email accepted.
 * 3. Commits `status = 'declined'` under the exact claim (`finishDecision`).
 */
export async function executeDeclineClaimed(
  env: Env,
  request: Request,
  claimed: BookingRow,
  note: string | null,
  expectedRev?: number,
  logPrefix = 'telegram',
): Promise<DeclineClaimedResult> {
  if (expectedRev !== undefined && claimed.reschedule_count !== expectedRev) {
    return { kind: 'stale', row: claimed };
  }

  const send = isDev(env, request) ? sendDevMail : sendMail;
  try {
    await send(env, { to: claimed.guest_email, ...declinedEmail(claimed, note, `${env.SITE_URL}/`) });
  } catch (error) {
    if (!(error instanceof MailError)) throw error;
    console.error(`${logPrefix} ${claimed.public_id}: decline email failed (${errorName(error)})`);
    return { kind: 'mail_error' };
  }

  const done = await finishDecision(
    env.DB,
    claimed,
    { status: 'declined', gcal_event_id: null, meet_url: null, decline_note: note },
    Date.now(),
  );
  if (!done) return { kind: 'lost_claim' };
  return { kind: 'declined', booking: done };
}
