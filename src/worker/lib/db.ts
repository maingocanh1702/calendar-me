// Every `bookings` and `invite_links` SQL query and row type for the Worker.
import { BUFFER_MS, DAILY_CAP_CALLS, MAX_RESCHEDULES, PER_EMAIL_ACTIVE_CAP, PRECALL_WINDOW_MS, type InviteCallMinutes } from '../../data/meet';
import { MINUTE_MS } from './time';

const RATE_SHORT_MS = 10 * MINUTE_MS; // at most 3 rows per IP hash in 10 min…
const RATE_SHORT_MAX = 3;
const RATE_DAY_MS = 24 * 60 * MINUTE_MS; // …and 12 in 24 h
const RATE_DAY_MAX = 12;

export type BookingStatus = 'pending' | 'confirmed' | 'declined' | 'expired' | 'cancelled';

/** One `bookings` row. Times are unix ms UTC. */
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
  reschedule_count: number;
  rescheduled_at: number | null;
  host_reminded_at: number | null;
  extra_guests_json: string | null;
  invite_link_id: number | null;
}

/** One `invite_links` row (migration 0006). Times are unix ms UTC. */
export interface InviteLinkRow {
  id: number;
  code: string;
  type: InviteCallMinutes;
  label: string;
  auto_approve: 0 | 1;
  ignore_notice: 0 | 1;
  custom_windows_json: string | null;
  max_uses: number;
  uses_count: number;
  expires_at: number;
  created_at: number;
  revoked_at: number | null;
}

/** The columns a new request sets; the others start NULL and the status is `pending`. */
export type NewBooking = Pick<
  BookingRow,
  | 'public_id' | 'type' | 'start_utc' | 'end_utc' | 'guest_name' | 'guest_email' | 'guest_tz' | 'language' | 'topic'
  | 'link' | 'cancel_token_hash' | 'ip_hash' | 'created_at' | 'expires_at'
> & { extra_guests_json?: string | null; decided_at?: number | null; invite_link_id?: number | null };

/** `pending` and `confirmed` rows overlapping [fromMs, toMs): the slot blockers and the per-day counts. */
export async function activeRowsBetween(
  db: D1Database,
  fromMs: number,
  toMs: number,
  excludeBookingId?: number,
) {
  const sql =
    excludeBookingId === undefined
      ? `SELECT status, start_utc, end_utc FROM bookings
          WHERE status IN ('pending', 'confirmed') AND start_utc < ?1 AND end_utc > ?2`
      : `SELECT status, start_utc, end_utc FROM bookings
          WHERE status IN ('pending', 'confirmed') AND start_utc < ?1 AND end_utc > ?2 AND id <> ?3`;
  const stmt = db.prepare(sql);
  const bound = excludeBookingId === undefined ? stmt.bind(toMs, fromMs) : stmt.bind(toMs, fromMs, excludeBookingId);
  const { results } = await bound.all<Pick<BookingRow, 'status' | 'start_utc' | 'end_utc'>>();
  return results;
}

// One IP hash is under both rate limits at `now`: fewer rows of any status created after each window start than the limit.
const ipUnderLimits = (ipHash: string, now: string) =>
  `((SELECT COUNT(*) FROM bookings WHERE ip_hash = ${ipHash} AND created_at > ${now} - ${RATE_SHORT_MS}) < ${RATE_SHORT_MAX}
    AND (SELECT COUNT(*) FROM bookings WHERE ip_hash = ${ipHash} AND created_at > ${now} - ${RATE_DAY_MS}) < ${RATE_DAY_MAX})`;

/** True when the IP hash is at a rate limit at `nowMs`. */
export async function atRateLimit(db: D1Database, ipHash: string, nowMs: number): Promise<boolean> {
  const row = await db.prepare(`SELECT ${ipUnderLimits('?1', '?2')} AS under`).bind(ipHash, nowMs).first<{ under: number }>();
  return row?.under !== 1;
}

// Active rows of one email, compared case-insensitively: pending, or confirmed and still ahead.
const emailActive = (email: string, now: string) =>
  `guest_email = ${email} COLLATE NOCASE AND (status = 'pending' OR (status = 'confirmed' AND start_utc > ${now}))`;

/** Count of the email's active rows at `nowMs`. */
export async function countActiveForEmail(db: D1Database, email: string, nowMs: number): Promise<number> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM bookings WHERE ${emailActive('?1', '?2')}`)
    .bind(email, nowMs)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/**
 * Atomic no-double-booking insert: one conditional INSERT … SELECT … RETURNING. The pending row is written only
 * while (a) no pending row overlaps the slot widened by BUFFER_MS, (b) the slot's host day [day.start, day.end)
 * holds fewer than `dailyCap` pending/confirmed rows, (c) the email has fewer than PER_EMAIL_ACTIVE_CAP active rows
 * and (d) the IP hash is under both rate limits at created_at, so parallel requests cannot overrun any guard.
 * Returns the stored row, or null when a guard stopped it.
 */
export function insertIfFree(
  db: D1Database,
  b: NewBooking,
  day: { start: number; end: number },
  dailyCap: number = DAILY_CAP_CALLS,
): Promise<BookingRow | null> {
  if (!Number.isInteger(dailyCap) || dailyCap < 0) {
    throw new RangeError('dailyCap must be a non-negative integer');
  }
  return db
    .prepare(
      `INSERT INTO bookings (public_id, type, start_utc, end_utc, guest_name, guest_email, guest_tz, language, topic, link,
                             extra_guests_json, status, cancel_token_hash, ip_hash, created_at, expires_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'pending', ?12, ?13, ?14, ?15
        WHERE NOT EXISTS (SELECT 1 FROM bookings
                           WHERE status = 'pending' AND ?3 < end_utc + ?16 AND ?4 > start_utc - ?16)
          AND (SELECT COUNT(*) FROM bookings
                WHERE status IN ('pending', 'confirmed') AND start_utc >= ?17 AND start_utc < ?18) < ?19
          AND (SELECT COUNT(*) FROM bookings WHERE ${emailActive('?6', '?14')}) < ?20
          AND ${ipUnderLimits('?13', '?14')}
       RETURNING *`,
    )
    .bind(
      b.public_id, b.type, b.start_utc, b.end_utc, b.guest_name, b.guest_email, b.guest_tz, b.language, b.topic, b.link,
      b.extra_guests_json ?? null, b.cancel_token_hash, b.ip_hash, b.created_at, b.expires_at,
      BUFFER_MS, day.start, day.end, dailyCap, PER_EMAIL_ACTIVE_CAP,
    )
    .first<BookingRow>();
}

/** Pending requests + future confirmed bookings count for Telegram /status. */
export async function upcomingBookingCounts(db: D1Database, nowMs: number): Promise<{ pending: number; confirmed: number }> {
  const row = await db
    .prepare(
      `SELECT
         SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
         SUM(CASE WHEN status = 'confirmed' AND start_utc > ?1 THEN 1 ELSE 0 END) AS confirmed
       FROM bookings
       WHERE status IN ('pending', 'confirmed')`,
    )
    .bind(nowMs)
    .first<{ pending: number | null; confirmed: number | null }>();
  return { pending: Number(row?.pending ?? 0), confirmed: Number(row?.confirmed ?? 0) };
}

// ---- Owner decisions from Telegram ----
// The status CHECK has no "approving" state, and an approved row stays `pending` until its Google event exists. So
// `decided_at` on a `pending` row is a decision lock: "a decision is in flight since decided_at".

/** How long a claim holds. Longer than any webhook run, so only a killed run leaves a stale claim, which frees itself. */
export const CLAIM_MS = 5 * MINUTE_MS;

/** The row named by Telegram callback data, or null. */
export const bookingByPublicId = (db: D1Database, publicId: string) =>
  db.prepare('SELECT * FROM bookings WHERE public_id = ?').bind(publicId).first<BookingRow>();

/** The row whose request message has this Telegram message id (the target of a reply), or null. */
export const bookingByTgMessage = (db: D1Database, messageId: number) =>
  db.prepare('SELECT * FROM bookings WHERE tg_message_id = ?').bind(messageId).first<BookingRow>();

/** Stores the request message id once notifyNew has sent it (rows left NULL are retried by the cron). */
export async function setTgMessageId(db: D1Database, id: number, messageId: number): Promise<void> {
  await db.prepare('UPDATE bookings SET tg_message_id = ? WHERE id = ?').bind(messageId, id).run();
}

/** Takes the decision lock: the pending row with `decided_at` = nowMs, or null when missing, already decided, or claimed. */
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

/** Writes the decision while the claim still holds; null when it was lost. `decided_at` becomes nowMs. */
export const finishDecision = (db: D1Database, claimed: BookingRow, d: Decision, nowMs: number) =>
  db
    .prepare(
      `UPDATE bookings SET status = ?1, gcal_event_id = ?2, meet_url = ?3, decline_note = ?4, decided_at = ?5
        WHERE id = ?6 AND status = 'pending' AND decided_at = ?7
       RETURNING *`,
    )
    .bind(d.status, d.gcal_event_id, d.meet_url, d.decline_note, nowMs, claimed.id, claimed.decided_at)
    .first<BookingRow>();

// ---- Guest cancel, reschedule, and the cron ----

// A pending row free of the decision lock at `now`: no claim, or one at least CLAIM_MS old.
const pendingUnclaimed = (now: string) => `status = 'pending' AND (decided_at IS NULL OR decided_at <= ${now} - ${CLAIM_MS})`;

/** Guest cancel of a pending row: the row, now `cancelled` with decided_at = nowMs, or null when not pending or claimed. */
export const cancelPending = (db: D1Database, id: number, nowMs: number) =>
  db
    .prepare(`UPDATE bookings SET status = 'cancelled', decided_at = ?1 WHERE id = ?2 AND ${pendingUnclaimed('?1')} RETURNING *`)
    .bind(nowMs, id)
    .first<BookingRow>();

/** Guest cancel of a confirmed row once its event is deleted: the row, now `cancelled` with decided_at = nowMs, or null. */
export const cancelConfirmed = (db: D1Database, id: number, nowMs: number) =>
  db
    .prepare(`UPDATE bookings SET status = 'cancelled', decided_at = ?1 WHERE id = ?2 AND status = 'confirmed' RETURNING *`)
    .bind(nowMs, id)
    .first<BookingRow>();

/**
 * Guest reschedule of a pending row: atomically moves start/end/tz/expires_at and increments reschedule_count
 * while enforcing unclaimed pending status, optimistic concurrency, buffer overlap, and daily cap.
 */
export function reschedulePending(
  db: D1Database,
  args: {
    id: number;
    expectedStartUtc: number;
    expectedRescheduleCount: number;
    startUtc: number;
    endUtc: number;
    guestTz: string;
    expiresAt: number;
    nowMs: number;
    day: { start: number; end: number };
    dailyCap: number;
    maxReschedules?: number;
  },
): Promise<BookingRow | null> {
  const maxReschedules = args.maxReschedules ?? MAX_RESCHEDULES;
  if (!Number.isInteger(args.dailyCap) || args.dailyCap < 0) {
    throw new RangeError('dailyCap must be a non-negative integer');
  }
  return db
    .prepare(
      `UPDATE bookings
          SET start_utc = ?1,
              end_utc = ?2,
              guest_tz = ?3,
              expires_at = ?4,
              reschedule_count = reschedule_count + 1,
              rescheduled_at = ?5,
              decided_at = NULL
        WHERE id = ?6
          AND ${pendingUnclaimed('?5')}
          AND expires_at > ?5
          AND start_utc = ?7
          AND reschedule_count = ?8
          AND reschedule_count < ?9
          AND NOT EXISTS (
            SELECT 1 FROM bookings
             WHERE status = 'pending' AND id <> ?6 AND ?1 < end_utc + ?10 AND ?2 > start_utc - ?10
          )
          AND (
            SELECT COUNT(*) FROM bookings
             WHERE status IN ('pending', 'confirmed') AND id <> ?6 AND start_utc >= ?11 AND start_utc < ?12
          ) < ?13
       RETURNING *`,
    )
    .bind(
      args.startUtc,
      args.endUtc,
      args.guestTz,
      args.expiresAt,
      args.nowMs,
      args.id,
      args.expectedStartUtc,
      args.expectedRescheduleCount,
      maxReschedules,
      BUFFER_MS,
      args.day.start,
      args.day.end,
      args.dailyCap,
    )
    .first<BookingRow>();
}

/**
 * Guest reschedule of a confirmed row after Google events.patch: optimistic concurrency on status='confirmed',
 * start_utc and reschedule_count < maxReschedules, plus overlap (pending + confirmed, widened by BUFFER_MS)
 * and daily-cap guards excluding this row itself. Resets `host_reminded_at = NULL`.
 */
export function rescheduleConfirmed(
  db: D1Database,
  args: {
    id: number;
    expectedStartUtc: number;
    expectedRescheduleCount: number;
    startUtc: number;
    endUtc: number;
    guestTz: string;
    nowMs: number;
    day: { start: number; end: number };
    dailyCap: number;
    maxReschedules?: number;
  },
): Promise<BookingRow | null> {
  const maxReschedules = args.maxReschedules ?? MAX_RESCHEDULES;
  if (!Number.isInteger(args.dailyCap) || args.dailyCap < 0) {
    throw new RangeError('dailyCap must be a non-negative integer');
  }
  return db
    .prepare(
      `UPDATE bookings
          SET start_utc = ?1,
              end_utc = ?2,
              guest_tz = ?3,
              reschedule_count = reschedule_count + 1,
              rescheduled_at = ?4,
              host_reminded_at = NULL
        WHERE id = ?5
          AND status = 'confirmed'
          AND start_utc = ?6
          AND reschedule_count = ?7
          AND reschedule_count < ?8
          AND NOT EXISTS (
            SELECT 1 FROM bookings
             WHERE status IN ('pending', 'confirmed') AND id <> ?5 AND ?1 < end_utc + ?9 AND ?2 > start_utc - ?9
          )
          AND (
            SELECT COUNT(*) FROM bookings
             WHERE status IN ('pending', 'confirmed') AND id <> ?5 AND start_utc >= ?10 AND start_utc < ?11
          ) < ?12
       RETURNING *`,
    )
    .bind(
      args.startUtc,
      args.endUtc,
      args.guestTz,
      args.nowMs,
      args.id,
      args.expectedStartUtc,
      args.expectedRescheduleCount,
      maxReschedules,
      BUFFER_MS,
      args.day.start,
      args.day.end,
      args.dailyCap,
    )
    .first<BookingRow>();
}

/** Cron step (a): in one statement, at most `limit` due pending rows become `expired` with decided_at = nowMs. */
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

/** Cron step (b): pending rows whose Telegram request message was never stored, older than `ageMs` and not yet due. */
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

/** Cron step (c): confirmed rows starting within `(nowMs, nowMs + windowMs]` whose host brief has not been claimed. */
export async function upcomingForBrief(
  db: D1Database,
  nowMs: number,
  windowMs: number,
  limit: number,
): Promise<BookingRow[]> {
  if (!Number.isInteger(limit) || limit <= 0) return [];
  const { results } = await db
    .prepare(
      `SELECT * FROM bookings
        WHERE status = 'confirmed'
          AND host_reminded_at IS NULL
          AND start_utc > ?1
          AND start_utc <= ?2
        ORDER BY start_utc
        LIMIT ?3`,
    )
    .bind(nowMs, nowMs + windowMs, limit)
    .all<BookingRow>();
  return results;
}

/** Atomic claim before sending a host pre-call Telegram brief. Returns the claimed row, or null. */
export const claimHostBrief = (
  db: D1Database,
  id: number,
  nowMs: number,
  windowMs: number = PRECALL_WINDOW_MS,
) =>
  db
    .prepare(
      `UPDATE bookings
          SET host_reminded_at = ?1
        WHERE id = ?2
          AND status = 'confirmed'
          AND host_reminded_at IS NULL
          AND start_utc > ?1
          AND start_utc <= ?3
       RETURNING *`,
    )
    .bind(nowMs, id, nowMs + windowMs)
    .first<BookingRow>();

/** Cron step (d): deletes at most `limit` booking rows older than the retention cutoff. */
export async function pruneOldBookings(db: D1Database, cutoffMs: number, limit: number): Promise<number> {
  if (!Number.isInteger(limit) || limit <= 0) return 0;
  const { results } = await db
    .prepare(
      `DELETE FROM bookings
        WHERE id IN (
          SELECT id FROM bookings
           WHERE (status = 'confirmed' AND end_utc < ?1)
              OR (status IN ('declined', 'expired', 'cancelled') AND decided_at IS NOT NULL AND decided_at < ?1)
           ORDER BY id
           LIMIT ?2
        )
       RETURNING id`,
    )
    .bind(cutoffMs, limit)
    .all<{ id: number }>();
  return results.length;
}

/** Cron step (d): deletes at most `limit` `dev_outbox` rows older than `cutoffMs`. */
export async function pruneOldDevOutbox(db: D1Database, cutoffMs: number, limit: number): Promise<number> {
  if (!Number.isInteger(limit) || limit <= 0) return 0;
  const { results } = await db
    .prepare(
      `DELETE FROM dev_outbox
        WHERE id IN (SELECT id FROM dev_outbox WHERE created_at < ?1 ORDER BY id LIMIT ?2)
       RETURNING id`,
    )
    .bind(cutoffMs, limit)
    .all<{ id: number }>();
  return results.length;
}

// ---- Single-use / VIP invite links (migration 0006) ----

/** Creates one invite link row and returns it. */
export async function createInviteLink(
  db: D1Database,
  args: {
    code: string;
    type: InviteCallMinutes;
    label: string;
    autoApprove: boolean;
    ignoreNotice: boolean;
    customWindowsJson?: string | null;
    maxUses?: number;
    createdAt: number;
    expiresAt: number;
  },
): Promise<InviteLinkRow> {
  const maxUses = args.maxUses ?? 1;
  if (!Number.isInteger(maxUses) || maxUses < 1) throw new RangeError('maxUses must be an integer >= 1');
  const row = await db
    .prepare(
      `INSERT INTO invite_links
         (code, type, label, auto_approve, ignore_notice, custom_windows_json, max_uses, uses_count, expires_at, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8, ?9)
       RETURNING *`,
    )
    .bind(
      args.code,
      args.type,
      args.label,
      args.autoApprove ? 1 : 0,
      args.ignoreNotice ? 1 : 0,
      args.customWindowsJson ?? null,
      maxUses,
      args.expiresAt,
      args.createdAt,
    )
    .first<InviteLinkRow>();
  if (!row) throw new Error('invite_links insert returned no row');
  return row;
}

/** Fetches an invite link by its exact secret code, or null. */
export const inviteLinkByCode = (db: D1Database, code: string) =>
  db.prepare('SELECT * FROM invite_links WHERE code = ?').bind(code).first<InviteLinkRow>();

/** Lists currently active (not revoked, not expired, remaining uses) invite links, newest first. */
export async function listActiveInviteLinks(db: D1Database, nowMs: number, limit = 20): Promise<InviteLinkRow[]> {
  if (!Number.isInteger(limit) || limit <= 0) return [];
  const { results } = await db
    .prepare(
      `SELECT * FROM invite_links
        WHERE revoked_at IS NULL
          AND expires_at > ?1
          AND uses_count < max_uses
        ORDER BY created_at DESC, id DESC
        LIMIT ?2`,
    )
    .bind(nowMs, limit)
    .all<InviteLinkRow>();
  return results;
}

/** Atomically revokes an unrevoked invite link by code; returns the updated row, or null if missing or already revoked. */
export const revokeInviteLinkByCode = (db: D1Database, code: string, nowMs: number) =>
  db
    .prepare(
      `UPDATE invite_links
          SET revoked_at = ?1
        WHERE code = ?2 AND revoked_at IS NULL
       RETURNING *`,
    )
    .bind(nowMs, code)
    .first<InviteLinkRow>();

/**
 * Atomic booking insert + single-use invite link consume in one D1 `db.batch` transaction.
 * A failed guard never burns an invite link, and concurrent double-consume lets at most one request win.
 */
export async function insertIfFreeWithInvite(
  db: D1Database,
  b: NewBooking,
  day: { start: number; end: number },
  dailyCap: number,
  inviteCode: string,
  nowMs: number,
): Promise<BookingRow | null> {
  if (!Number.isInteger(dailyCap) || dailyCap < 0) {
    throw new RangeError('dailyCap must be a non-negative integer');
  }
  const insertStmt = db
    .prepare(
      `INSERT INTO bookings (public_id, type, start_utc, end_utc, guest_name, guest_email, guest_tz, language, topic, link,
                             extra_guests_json, status, cancel_token_hash, ip_hash, created_at, expires_at, decided_at, invite_link_id)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'pending', ?12, ?13, ?14, ?15, ?16,
              (SELECT id FROM invite_links
                WHERE code = ?22 AND type = ?2 AND revoked_at IS NULL AND expires_at > ?23 AND uses_count < max_uses)
        WHERE NOT EXISTS (SELECT 1 FROM bookings
                           WHERE status = 'pending' AND ?3 < end_utc + ?17 AND ?4 > start_utc - ?17)
          AND (SELECT COUNT(*) FROM bookings
                WHERE status IN ('pending', 'confirmed') AND start_utc >= ?18 AND start_utc < ?19) < ?20
          AND (SELECT COUNT(*) FROM bookings WHERE ${emailActive('?6', '?14')}) < ?21
          AND ${ipUnderLimits('?13', '?14')}
          AND EXISTS (SELECT 1 FROM invite_links
                       WHERE code = ?22 AND type = ?2 AND revoked_at IS NULL AND expires_at > ?23 AND uses_count < max_uses)
       RETURNING *`,
    )
    .bind(
      b.public_id, b.type, b.start_utc, b.end_utc, b.guest_name, b.guest_email, b.guest_tz, b.language, b.topic, b.link,
      b.extra_guests_json ?? null, b.cancel_token_hash, b.ip_hash, b.created_at, b.expires_at, b.decided_at ?? null,
      BUFFER_MS, day.start, day.end, dailyCap, PER_EMAIL_ACTIVE_CAP, inviteCode, nowMs,
    );

  const consumeStmt = db
    .prepare(
      `UPDATE invite_links
          SET uses_count = uses_count + 1
        WHERE code = ?1
          AND EXISTS (SELECT 1 FROM bookings WHERE public_id = ?2 AND invite_link_id = invite_links.id)`,
    )
    .bind(inviteCode, b.public_id);

  const [insertRes] = await db.batch<BookingRow>([insertStmt, consumeStmt]);
  return insertRes?.results?.[0] ?? null;
}

/** Cron step (d): deletes at most `limit` unreferenced expired/revoked invite links older than `cutoffMs`. */
export async function pruneOldInviteLinks(db: D1Database, cutoffMs: number, limit: number): Promise<number> {
  if (!Number.isInteger(limit) || limit <= 0) return 0;
  const { results } = await db
    .prepare(
      `DELETE FROM invite_links
        WHERE id IN (
          SELECT id FROM invite_links
           WHERE (expires_at < ?1 OR (revoked_at IS NOT NULL AND revoked_at < ?1))
             AND NOT EXISTS (SELECT 1 FROM bookings WHERE bookings.invite_link_id = invite_links.id)
           ORDER BY id
           LIMIT ?2
        )
       RETURNING id`,
    )
    .bind(cutoffMs, limit)
    .all<{ id: number }>();
  return results.length;
}
