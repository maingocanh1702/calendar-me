// Every `bookings` SQL of the booking API and the row type (spec §3, §5.2; L4 READINESS R4, R5, R8).
// Rule numbers come from meet.ts (C3); the per-IP rate limit is comments' (R12).
import { BUFFER_MS, DAILY_CAP_CALLS, PER_EMAIL_ACTIVE_CAP } from '../../data/meet';
import { MINUTE_MS } from './time';

const RATE_SHORT_MS = 10 * MINUTE_MS; // comments (R12): at most 3 rows per IP hash in 10 min…
const RATE_SHORT_MAX = 3;
const RATE_DAY_MS = 24 * 60 * MINUTE_MS; // …and 12 in 24 h
const RATE_DAY_MAX = 12;

export type BookingStatus = 'pending' | 'confirmed' | 'declined' | 'expired' | 'cancelled';

/** One `bookings` row (spec §5.2, migration 0001). Times are unix ms UTC. */
export interface BookingRow {
  id: number;
  public_id: string;
  type: number;
  start_utc: number;
  end_utc: number;
  guest_name: string;
  guest_email: string;
  guest_tz: string;
  language: string;
  topic: string;
  link: string | null;
  status: BookingStatus;
  cancel_token_hash: string;
  decline_note: string | null;
  gcal_event_id: string | null;
  meet_url: string | null;
  tg_message_id: number | null;
  ip_hash: string;
  created_at: number;
  expires_at: number;
  decided_at: number | null;
}

/** The columns a new request sets; the others start NULL and the status is `pending` (R8). */
export type NewBooking = Pick<
  BookingRow,
  | 'public_id' | 'type' | 'start_utc' | 'end_utc' | 'guest_name' | 'guest_email' | 'guest_tz' | 'language' | 'topic'
  | 'link' | 'cancel_token_hash' | 'ip_hash' | 'created_at' | 'expires_at'
>;

/** `pending` and `confirmed` rows overlapping [fromMs, toMs): the slot blockers and the per-day counts (R4). */
export async function activeRowsBetween(db: D1Database, fromMs: number, toMs: number) {
  const { results } = await db
    .prepare(
      `SELECT status, start_utc, end_utc FROM bookings
        WHERE status IN ('pending', 'confirmed') AND start_utc < ?1 AND end_utc > ?2`,
    )
    .bind(toMs, fromMs)
    .all<Pick<BookingRow, 'status' | 'start_utc' | 'end_utc'>>();
  return results;
}

// One IP hash is under both rate limits at `now`: fewer rows of any status created after each window start (the start
// itself excluded, as comments) than the window's limit. One fragment for the pre-check and recheck (R5 steps 9 and 12)
// and insert guard d (R8); the arguments are the SQL placeholders.
const ipUnderLimits = (ipHash: string, now: string) =>
  `((SELECT COUNT(*) FROM bookings WHERE ip_hash = ${ipHash} AND created_at > ${now} - ${RATE_SHORT_MS}) < ${RATE_SHORT_MAX}
    AND (SELECT COUNT(*) FROM bookings WHERE ip_hash = ${ipHash} AND created_at > ${now} - ${RATE_DAY_MS}) < ${RATE_DAY_MAX})`;

/** True when the IP hash is at a rate limit at `nowMs` (R5 steps 9 and 12). */
export async function atRateLimit(db: D1Database, ipHash: string, nowMs: number): Promise<boolean> {
  const row = await db.prepare(`SELECT ${ipUnderLimits('?1', '?2')} AS under`).bind(ipHash, nowMs).first<{ under: number }>();
  return row?.under !== 1;
}

// Active rows of one email, compared case-insensitively: pending, or confirmed and still ahead (spec §3). One
// fragment for the pre-check (R5 step 10) and insert guard c (R8); the arguments are the SQL placeholders.
const emailActive = (email: string, now: string) =>
  `guest_email = ${email} COLLATE NOCASE AND (status = 'pending' OR (status = 'confirmed' AND start_utc > ${now}))`;

/** Count of the email's active rows at `nowMs` (R5 steps 10 and 12). */
export async function countActiveForEmail(db: D1Database, email: string, nowMs: number): Promise<number> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM bookings WHERE ${emailActive('?1', '?2')}`)
    .bind(email, nowMs)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/**
 * R8, spec §5.2 "No-double-booking": one conditional INSERT … SELECT … RETURNING. The pending row is written only
 * while (a) no pending row overlaps the slot widened by BUFFER_MS (computeSlots' rule, touching is free), (b) the
 * slot's host day [day.start, day.end) holds fewer than DAILY_CAP_CALLS pending/confirmed rows, (c) the email
 * has fewer than PER_EMAIL_ACTIVE_CAP active rows and (d) the IP hash is under both rate limits at created_at (DD-25),
 * so parallel requests cannot overrun any of them.
 * Returns the stored row, or null when a guard stopped it.
 */
export function insertIfFree(db: D1Database, b: NewBooking, day: { start: number; end: number }): Promise<BookingRow | null> {
  return db
    .prepare(
      `INSERT INTO bookings (public_id, type, start_utc, end_utc, guest_name, guest_email, guest_tz, language, topic, link,
                             status, cancel_token_hash, ip_hash, created_at, expires_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'pending', ?11, ?12, ?13, ?14
        WHERE NOT EXISTS (SELECT 1 FROM bookings
                           WHERE status = 'pending' AND ?3 < end_utc + ?15 AND ?4 > start_utc - ?15)
          AND (SELECT COUNT(*) FROM bookings
                WHERE status IN ('pending', 'confirmed') AND start_utc >= ?16 AND start_utc < ?17) < ?18
          AND (SELECT COUNT(*) FROM bookings WHERE ${emailActive('?6', '?13')}) < ?19
          AND ${ipUnderLimits('?12', '?13')}
       RETURNING *`,
    )
    .bind(
      b.public_id, b.type, b.start_utc, b.end_utc, b.guest_name, b.guest_email, b.guest_tz, b.language, b.topic, b.link,
      b.cancel_token_hash, b.ip_hash, b.created_at, b.expires_at,
      BUFFER_MS, day.start, day.end, DAILY_CAP_CALLS, PER_EMAIL_ACTIVE_CAP,
    )
    .first<BookingRow>();
}

// ---- Owner decisions from Telegram (L6 READINESS P4) ----
// The status CHECK has no "approving" state, and an approved row stays `pending` until its Google event exists. So
// `decided_at` on a `pending` row is a decision lock: "a decision is in flight since decided_at".

/** How long a claim holds. A technical lease, not a booking rule: longer than any webhook run, so only a killed run
 * leaves a stale claim, which then frees itself (P4). */
export const CLAIM_MS = 5 * MINUTE_MS;

/** The row named by Telegram callback data, or null. */
export const bookingByPublicId = (db: D1Database, publicId: string) =>
  db.prepare('SELECT * FROM bookings WHERE public_id = ?').bind(publicId).first<BookingRow>();

/** The row whose request message has this Telegram message id (the target of a reply), or null. */
export const bookingByTgMessage = (db: D1Database, messageId: number) =>
  db.prepare('SELECT * FROM bookings WHERE tg_message_id = ?').bind(messageId).first<BookingRow>();

/** Stores the request message id once notifyNew has sent it (rows left NULL are retried by the cron, spec §4). */
export async function setTgMessageId(db: D1Database, id: number, messageId: number): Promise<void> {
  await db.prepare('UPDATE bookings SET tg_message_id = ? WHERE id = ?').bind(messageId, id).run();
}

/** Takes the decision lock: the pending row with `decided_at` = nowMs, or null when the row is missing, already
 * decided or claimed less than CLAIM_MS ago. One conditional UPDATE, so two parallel claims cannot both win. */
export const claimDecision = (db: D1Database, publicId: string, nowMs: number) =>
  db
    .prepare(
      `UPDATE bookings SET decided_at = ?1
        WHERE public_id = ?2 AND status = 'pending' AND (decided_at IS NULL OR decided_at <= ?1 - ?3)
       RETURNING *`,
    )
    .bind(nowMs, publicId, CLAIM_MS)
    .first<BookingRow>();

/** Gives a claim back. A no-op unless the row is still pending under this very claim, so it is safe after a finish. */
export async function releaseDecision(db: D1Database, claimed: BookingRow): Promise<void> {
  await db
    .prepare(`UPDATE bookings SET decided_at = NULL WHERE id = ? AND status = 'pending' AND decided_at = ?`)
    .bind(claimed.id, claimed.decided_at)
    .run();
}

/** The outcome an owner decision writes. */
export type Decision = Pick<BookingRow, 'gcal_event_id' | 'meet_url' | 'decline_note'> & { status: 'confirmed' | 'declined' };

/** Writes the decision while the claim still holds; null when it was lost (the row changed after a stale claim was
 * taken over, L6 READINESS S4). `decided_at` becomes nowMs. */
export const finishDecision = (db: D1Database, claimed: BookingRow, d: Decision, nowMs: number) =>
  db
    .prepare(
      `UPDATE bookings SET status = ?1, gcal_event_id = ?2, meet_url = ?3, decline_note = ?4, decided_at = ?5
        WHERE id = ?6 AND status = 'pending' AND decided_at = ?7
       RETURNING *`,
    )
    .bind(d.status, d.gcal_event_id, d.meet_url, d.decline_note, nowMs, claimed.id, claimed.decided_at)
    .first<BookingRow>();

// ---- Guest cancel and the cron (L7 READINESS P5–P8, P12, P13) ----

// A pending row free of the decision lock at `now` (P5): no claim, or one at least CLAIM_MS old (a claim exactly CLAIM_MS
// old is stale, as claimDecision). One fragment for the guest cancel, the expiry and the retry; `now` is a placeholder.
const pendingUnclaimed = (now: string) => `status = 'pending' AND (decided_at IS NULL OR decided_at <= ${now} - ${CLAIM_MS})`;

/** Guest cancel of a pending row (P6): the row, now `cancelled` with decided_at = nowMs, or null when it is no longer
 * pending or a decision holds it (P8). */
export const cancelPending = (db: D1Database, id: number, nowMs: number) =>
  db
    .prepare(`UPDATE bookings SET status = 'cancelled', decided_at = ?1 WHERE id = ?2 AND ${pendingUnclaimed('?1')} RETURNING *`)
    .bind(nowMs, id)
    .first<BookingRow>();

/** Guest cancel of a confirmed row once its event is deleted (P7): the row, now `cancelled` with decided_at = nowMs, or
 * null when it is no longer confirmed (P8). Decided rows carry no claim. */
export const cancelConfirmed = (db: D1Database, id: number, nowMs: number) =>
  db
    .prepare(`UPDATE bookings SET status = 'cancelled', decided_at = ?1 WHERE id = ?2 AND status = 'confirmed' RETURNING *`)
    .bind(nowMs, id)
    .first<BookingRow>();

/** Cron step (a) (P12): in one statement, at most `limit` due pending rows, earliest expires_at first, become `expired`
 * with decided_at = nowMs. Returns them (in no set order). */
export async function expireDue(db: D1Database, nowMs: number, limit: number): Promise<BookingRow[]> {
  const { results } = await db
    .prepare(
      `UPDATE bookings SET status = 'expired', decided_at = ?1
        WHERE id IN (SELECT id FROM bookings WHERE ${pendingUnclaimed('?1')} AND expires_at <= ?1 ORDER BY expires_at LIMIT ?2)
       RETURNING *`,
    )
    .bind(nowMs, limit)
    .all<BookingRow>();
  return results;
}

/** Cron step (b) (P13): pending rows whose request message was never stored, created more than `ageMs` before nowMs and
 * not yet due, oldest first, at most `limit`. */
export async function unsentPending(db: D1Database, nowMs: number, ageMs: number, limit: number): Promise<BookingRow[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM bookings
        WHERE ${pendingUnclaimed('?1')} AND tg_message_id IS NULL AND created_at < ?1 - ?2 AND expires_at > ?1
        ORDER BY created_at LIMIT ?3`,
    )
    .bind(nowMs, ageMs, limit)
    .all<BookingRow>();
  return results;
}
