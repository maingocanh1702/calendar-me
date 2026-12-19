// Every `bookings` SQL of the booking API and the row type (spec §3, §5.2; L4 READINESS R4, R5, R8).
// Rule numbers come from meet.ts (C3); the per-IP rate limit is comments' (R12).
import {
  BUFFER_MS,
  DAILY_CAP_CALLS,
  EXPIRY_REMIND_MIN_AGE_MS,
  EXPIRY_REMIND_WINDOW_MS,
  MAX_RESCHEDULES,
  PER_EMAIL_ACTIVE_CAP,
  PRECALL_WINDOW_MS,
  type InviteCallMinutes,
} from '../../data/meet';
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
  reschedule_count: number;
  rescheduled_at: number | null;
  host_reminded_at: number | null;
  extra_guests_json: string | null;
  invite_link_id: number | null;
  expiry_reminded_at: number | null;
}

/** One `invite_links` row (migration 0006, DD-38, Phase 5). Times are unix ms UTC. */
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

/** The columns a new request sets; the others start NULL and the status is `pending` (R8). */
export type NewBooking = Pick<
  BookingRow,
  | 'public_id' | 'type' | 'start_utc' | 'end_utc' | 'guest_name' | 'guest_email' | 'guest_tz' | 'language' | 'topic'
  | 'link' | 'cancel_token_hash' | 'ip_hash' | 'created_at' | 'expires_at'
> & { extra_guests_json?: string | null; decided_at?: number | null; invite_link_id?: number | null };

/** `pending` and `confirmed` rows overlapping [fromMs, toMs): the slot blockers, per-day counts, and overlap warnings (R4, Phase 3, DD-45). */
export async function activeRowsBetween(
  db: D1Database,
  fromMs: number,
  toMs: number,
  excludeBookingId?: number,
) {
  const sql =
    excludeBookingId === undefined
      ? `SELECT public_id, status, type, start_utc, end_utc, guest_name FROM bookings
          WHERE status IN ('pending', 'confirmed') AND start_utc < ?1 AND end_utc > ?2
          ORDER BY start_utc ASC`
      : `SELECT public_id, status, type, start_utc, end_utc, guest_name FROM bookings
          WHERE status IN ('pending', 'confirmed') AND start_utc < ?1 AND end_utc > ?2 AND id <> ?3
          ORDER BY start_utc ASC`;
  const stmt = db.prepare(sql);
  const bound = excludeBookingId === undefined ? stmt.bind(toMs, fromMs) : stmt.bind(toMs, fromMs, excludeBookingId);
  const { results } = await bound.all<Pick<BookingRow, 'public_id' | 'status' | 'type' | 'start_utc' | 'end_utc' | 'guest_name'>>();
  return results;
}

/**
 * Full `BookingRow` rows overlapping `[fromMs, toMs)` that are confirmed or still-unexpired pending,
 * ordered chronologically (used by the owner-only Telegram Mini App day timeline).
 */
export async function activeBookingDetailsBetween(
  db: D1Database,
  fromMs: number,
  toMs: number,
  nowMs: number,
): Promise<BookingRow[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM bookings
        WHERE (status = 'confirmed' OR (status = 'pending' AND expires_at > ?3))
          AND start_utc < ?1
          AND end_utc > ?2
        ORDER BY start_utc ASC, id ASC`,
    )
    .bind(toMs, fromMs, nowMs)
    .all<BookingRow>();
  return results;
}

/**
 * Lightweight confirmed or unexpired-pending booking spans overlapping `[fromMs, toMs)` for the 7-day
 * Mini App week-strip density dots.
 */
export async function activeWeekBookingSummaries(
  db: D1Database,
  fromMs: number,
  toMs: number,
  nowMs: number,
): Promise<Array<Pick<BookingRow, 'public_id' | 'status' | 'start_utc' | 'end_utc'>>> {
  const { results } = await db
    .prepare(
      `SELECT public_id, status, start_utc, end_utc FROM bookings
        WHERE (status = 'confirmed' OR (status = 'pending' AND expires_at > ?3))
          AND start_utc < ?1
          AND end_utc > ?2
        ORDER BY start_utc ASC, id ASC`,
    )
    .bind(toMs, fromMs, nowMs)
    .all<Pick<BookingRow, 'public_id' | 'status' | 'start_utc' | 'end_utc'>>();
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
 * slot's host day [day.start, day.end) holds fewer than `dailyCap` pending/confirmed rows (Phase 2), (c) the email
 * has fewer than PER_EMAIL_ACTIVE_CAP active rows and (d) the IP hash is under both rate limits at created_at (DD-25),
 * so parallel requests cannot overrun any of them.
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

/** Pending requests + future confirmed bookings count for Telegram /status (Phase 2). */
export async function upcomingBookingCounts(db: D1Database, nowMs: number): Promise<{ pending: number; confirmed: number }> {
  const row = await db
    .prepare(
      `SELECT
         SUM(CASE WHEN status = 'pending' AND expires_at > ?1 THEN 1 ELSE 0 END) AS pending,
         SUM(CASE WHEN status = 'confirmed' AND start_utc > ?1 THEN 1 ELSE 0 END) AS confirmed
       FROM bookings
       WHERE status IN ('pending', 'confirmed')`,
    )
    .bind(nowMs)
    .first<{ pending: number | null; confirmed: number | null }>();
  return { pending: Number(row?.pending ?? 0), confirmed: Number(row?.confirmed ?? 0) };
}

/**
 * Upcoming pending (urgent-first by `expires_at ASC`, unexpired) and future confirmed (`start_utc > nowMs`,
 * earliest-first) bookings for Telegram `/upcoming` (DD-46, Phase 7), along with total counts for truncation notices.
 */
export async function listUpcomingBookings(
  db: D1Database,
  nowMs: number,
  limit: number = 15,
): Promise<{ pending: BookingRow[]; confirmed: BookingRow[]; pendingTotal: number; confirmedTotal: number }> {
  if (!Number.isInteger(limit) || limit <= 0) {
    return { pending: [], confirmed: [], pendingTotal: 0, confirmedTotal: 0 };
  }
  const [pendingRes, confirmedRes, counts] = await Promise.all([
    db
      .prepare(
        `SELECT * FROM bookings
          WHERE status = 'pending' AND expires_at > ?1
          ORDER BY expires_at ASC, id ASC
          LIMIT ?2`,
      )
      .bind(nowMs, limit)
      .all<BookingRow>(),
    db
      .prepare(
        `SELECT * FROM bookings
          WHERE status = 'confirmed' AND start_utc > ?1
          ORDER BY start_utc ASC, id ASC
          LIMIT ?2`,
      )
      .bind(nowMs, limit)
      .all<BookingRow>(),
    upcomingBookingCounts(db, nowMs),
  ]);
  return {
    pending: pendingRes.results,
    confirmed: confirmedRes.results,
    pendingTotal: counts.pending,
    confirmedTotal: counts.confirmed,
  };
}

/**
 * Paginated slice of upcoming pending (urgent-first by `expires_at ASC`) followed by future confirmed
 * (`start_utc > nowMs`, earliest-first) so every upcoming booking remains actionable within 10 button rows (DD-46).
 */
export async function listUpcomingBookingsPage(
  db: D1Database,
  nowMs: number,
  page: number = 0,
  pageSize: number = 10,
): Promise<{
  pending: BookingRow[];
  confirmed: BookingRow[];
  pendingTotal: number;
  confirmedTotal: number;
  page: number;
  totalPages: number;
  pendingStartIndex: number;
  confirmedStartIndex: number;
}> {
  if (!Number.isInteger(pageSize) || pageSize <= 0) {
    return {
      pending: [],
      confirmed: [],
      pendingTotal: 0,
      confirmedTotal: 0,
      page: 0,
      totalPages: 1,
      pendingStartIndex: 0,
      confirmedStartIndex: 0,
    };
  }
  const counts = await upcomingBookingCounts(db, nowMs);
  const total = counts.pending + counts.confirmed;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Number.isInteger(page) ? Math.max(0, Math.min(page, totalPages - 1)) : 0;
  const startIdx = safePage * pageSize;
  const endIdx = startIdx + pageSize;
  const pendingStartIndex = Math.min(startIdx, counts.pending);
  const pendingLimit = Math.max(0, Math.min(endIdx, counts.pending) - pendingStartIndex);
  const confirmedStartIndex = Math.max(0, startIdx - counts.pending);
  const confirmedLimit = Math.max(0, pageSize - pendingLimit);

  const [pendingRes, confirmedRes] = await Promise.all([
    pendingLimit > 0
      ? db
          .prepare(
            `SELECT * FROM bookings
              WHERE status = 'pending' AND expires_at > ?1
              ORDER BY expires_at ASC, id ASC
              LIMIT ?2 OFFSET ?3`,
          )
          .bind(nowMs, pendingLimit, pendingStartIndex)
          .all<BookingRow>()
      : Promise.resolve({ results: [] as BookingRow[] }),
    confirmedLimit > 0
      ? db
          .prepare(
            `SELECT * FROM bookings
              WHERE status = 'confirmed' AND start_utc > ?1
              ORDER BY start_utc ASC, id ASC
              LIMIT ?2 OFFSET ?3`,
          )
          .bind(nowMs, confirmedLimit, confirmedStartIndex)
          .all<BookingRow>()
      : Promise.resolve({ results: [] as BookingRow[] }),
  ]);

  return {
    pending: pendingRes.results,
    confirmed: confirmedRes.results,
    pendingTotal: counts.pending,
    confirmedTotal: counts.confirmed,
    page: safePage,
    totalPages,
    pendingStartIndex,
    confirmedStartIndex,
  };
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

/**
 * Shared booking-level lock serializing confirmed guest reschedules and Telegram Host Cancel BEFORE any external
 * Google Calendar PATCH/DELETE (DD-46). Atomic: succeeds only when the row is still `confirmed` at the exact
 * `expectedRescheduleCount` and no live (`claimed_at > nowMs - CLAIM_MS`) mutation lock exists.
 */
export async function claimConfirmedMutation(
  db: D1Database,
  bookingId: number,
  expectedRescheduleCount: number,
  owner: 'reschedule' | 'host_cancel',
  nowMs: number,
): Promise<number | null> {
  const row = await db
    .prepare(
      `INSERT INTO confirmed_booking_locks (booking_id, owner, claimed_at)
       SELECT ?1, ?2, ?3
        WHERE EXISTS (
          SELECT 1 FROM bookings
           WHERE id = ?1 AND status = 'confirmed' AND reschedule_count = ?4
        )
       ON CONFLICT(booking_id) DO UPDATE
          SET owner = excluded.owner, claimed_at = excluded.claimed_at
        WHERE confirmed_booking_locks.claimed_at <= ?3 - ?5
          AND EXISTS (
            SELECT 1 FROM bookings
             WHERE id = ?1 AND status = 'confirmed' AND reschedule_count = ?4
          )
       RETURNING claimed_at`,
    )
    .bind(bookingId, owner, nowMs, expectedRescheduleCount, CLAIM_MS)
    .first<{ claimed_at: number }>();
  return row?.claimed_at ?? null;
}

/** Releases a confirmed-booking mutation lock under its exact `claimedAt` token. */
export async function releaseConfirmedMutation(db: D1Database, bookingId: number, claimedAt: number): Promise<void> {
  await db
    .prepare('DELETE FROM confirmed_booking_locks WHERE booking_id = ?1 AND claimed_at = ?2')
    .bind(bookingId, claimedAt)
    .run();
}

/** Prunes stale confirmed-booking mutation locks older than `cutoffMs` (cron step d). */
export async function pruneStaleConfirmedBookingLocks(
  db: D1Database,
  cutoffMs: number,
  limit: number,
): Promise<number> {
  const res = await db
    .prepare(
      `DELETE FROM confirmed_booking_locks
        WHERE booking_id IN (
          SELECT booking_id FROM confirmed_booking_locks WHERE claimed_at <= ?1 ORDER BY claimed_at LIMIT ?2
        )`,
    )
    .bind(cutoffMs, limit)
    .run();
  return res.meta.changes ?? 0;
}

/**
 * Host Cancel of a confirmed booking under its shared `confirmed_booking_locks` lease and exact `reschedule_count`
 * so a concurrent guest reschedule can never be cancelled after moving to a newer revision (DD-46).
 */
export const cancelConfirmedForHost = (
  db: D1Database,
  id: number,
  expectedRescheduleCount: number,
  expectedLockClaimedAt: number,
  nowMs: number,
) =>
  db
    .prepare(
      `UPDATE bookings
          SET status = 'cancelled', decided_at = ?1
        WHERE id = ?2
          AND status = 'confirmed'
          AND reschedule_count = ?3
          AND EXISTS (
            SELECT 1 FROM confirmed_booking_locks
             WHERE booking_id = ?2 AND owner = 'host_cancel' AND claimed_at = ?4
          )
       RETURNING *`,
    )
    .bind(nowMs, id, expectedRescheduleCount, expectedLockClaimedAt)
    .first<BookingRow>();

/**
 * Lists upcoming/in-progress `confirmed` bookings that have a Google Calendar event id and no live mutation lock,
 * soonest first, for Google Calendar -> D1 external-deletion reconciliation (DD-48).
 */
export async function upcomingConfirmedForReconcile(
  db: D1Database,
  nowMs: number,
  limit: number,
): Promise<BookingRow[]> {
  if (!Number.isInteger(limit) || limit <= 0) return [];
  const { results } = await db
    .prepare(
      `SELECT * FROM bookings
        WHERE status = 'confirmed'
          AND gcal_event_id IS NOT NULL
          AND gcal_event_id <> ''
          AND end_utc > ?1
          AND NOT EXISTS (
            SELECT 1 FROM confirmed_booking_locks
             WHERE booking_id = bookings.id AND claimed_at > ?1 - ?2
          )
        ORDER BY start_utc ASC, id ASC
        LIMIT ?3`,
    )
    .bind(nowMs, CLAIM_MS, limit)
    .all<BookingRow>();
  return results;
}

/**
 * Atomically cancels a `confirmed` booking whose Google Calendar event was deleted externally (DD-48).
 * Requires exact `gcal_event_id`, exact `reschedule_count`, and no live `confirmed_booking_locks` lease so a
 * concurrent reschedule or host cancel is never clobbered. Returns null if already changed or locked.
 */
export const cancelConfirmedFromCalendar = (
  db: D1Database,
  id: number,
  expectedGcalEventId: string,
  expectedRescheduleCount: number,
  nowMs: number,
) =>
  db
    .prepare(
      `UPDATE bookings
          SET status = 'cancelled', decided_at = ?1
        WHERE id = ?2
          AND status = 'confirmed'
          AND gcal_event_id = ?3
          AND reschedule_count = ?4
          AND NOT EXISTS (
            SELECT 1 FROM confirmed_booking_locks
             WHERE booking_id = ?2 AND claimed_at > ?1 - ?5
          )
       RETURNING *`,
    )
    .bind(nowMs, id, expectedGcalEventId, expectedRescheduleCount, CLAIM_MS)
    .first<BookingRow>();

/**
 * Guest reschedule of a pending row (Phase 3, DD-36): atomically moves start/end/tz/expires_at and increments
 * reschedule_count while enforcing: (a) row is still pending & unclaimed (clears any stale decided_at lease),
 * (b) optimistic concurrency on start_utc and reschedule_count < maxReschedules, (c) no other pending row overlaps
 * the new slot widened by BUFFER_MS, and (d) target host day holds fewer than dailyCap other active rows.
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
              decided_at = NULL,
              expiry_reminded_at = NULL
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
 * Guest reschedule of a confirmed row after Google events.patch (Phase 3, DD-36 Option A): optimistic concurrency on
 * status='confirmed', start_utc and reschedule_count < maxReschedules, plus overlap (pending + confirmed, widened by
 * BUFFER_MS so two simultaneous confirmed moves can never double-book) and daily-cap guards excluding this row itself.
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
    expectedLockClaimedAt?: number;
  },
): Promise<BookingRow | null> {
  const maxReschedules = args.maxReschedules ?? MAX_RESCHEDULES;
  if (!Number.isInteger(args.dailyCap) || args.dailyCap < 0) {
    throw new RangeError('dailyCap must be a non-negative integer');
  }
  const lockClause =
    args.expectedLockClaimedAt !== undefined
      ? ` AND EXISTS (
            SELECT 1 FROM confirmed_booking_locks
             WHERE booking_id = ?5 AND owner = 'reschedule' AND claimed_at = ?13
          )`
      : '';
  const stmt = db.prepare(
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
        AND reschedule_count < ?8${lockClause}
        AND NOT EXISTS (
          SELECT 1 FROM bookings
           WHERE status IN ('pending', 'confirmed') AND id <> ?5 AND ?1 < end_utc + ?9 AND ?2 > start_utc - ?9
        )
        AND (
          SELECT COUNT(*) FROM bookings
           WHERE status IN ('pending', 'confirmed') AND id <> ?5 AND start_utc >= ?10 AND start_utc < ?11
        ) < ?12
     RETURNING *`,
  );
  const binds: unknown[] = [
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
  ];
  if (args.expectedLockClaimedAt !== undefined) binds.push(args.expectedLockClaimedAt);
  return stmt.bind(...binds).first<BookingRow>();
}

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

/** Cron step (c) (DD-37, Phase 4): confirmed rows starting within `(nowMs, nowMs + windowMs]` whose host brief has not
 * yet been claimed, earliest first, at most `limit`. */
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

/**
 * Atomic claim before sending a host pre-call Telegram brief (DD-37, Phase 4): sets `host_reminded_at = nowMs`
 * only while the row is still confirmed, unreminded, and starting within `(nowMs, nowMs + windowMs]`. Returns the
 * claimed row, or null when another run already claimed it or the booking was cancelled/rescheduled out of the window.
 */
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

/**
 * Cron step (c2) (DD-47, Phase 8): pending unclaimed rows with a Telegram request message, at least `minAgeMs` old,
 * expiring within `(nowMs, nowMs + windowMs]` that have not yet had an expiry reminder claimed, earliest expiry first.
 */
export async function upcomingExpiringPending(
  db: D1Database,
  nowMs: number,
  windowMs: number = EXPIRY_REMIND_WINDOW_MS,
  minAgeMs: number = EXPIRY_REMIND_MIN_AGE_MS,
  limit: number = 50,
): Promise<BookingRow[]> {
  if (!Number.isInteger(limit) || limit <= 0) return [];
  const { results } = await db
    .prepare(
      `SELECT * FROM bookings
        WHERE ${pendingUnclaimed('?1')}
          AND expiry_reminded_at IS NULL
          AND tg_message_id IS NOT NULL
          AND expires_at > ?1
          AND expires_at <= ?2
          AND created_at <= ?3
        ORDER BY expires_at ASC, id ASC
        LIMIT ?4`,
    )
    .bind(nowMs, nowMs + windowMs, nowMs - minAgeMs, limit)
    .all<BookingRow>();
  return results;
}

/**
 * Atomic at-most-once claim before sending a pending expiring-soon Telegram nudge (DD-47, Phase 8).
 * Returns the claimed row, or null if another cron run already claimed it or the booking moved out of eligibility.
 */
export const claimExpiryReminder = (
  db: D1Database,
  id: number,
  nowMs: number,
  windowMs: number = EXPIRY_REMIND_WINDOW_MS,
  minAgeMs: number = EXPIRY_REMIND_MIN_AGE_MS,
) =>
  db
    .prepare(
      `UPDATE bookings
          SET expiry_reminded_at = ?1
        WHERE id = ?2
          AND ${pendingUnclaimed('?1')}
          AND expiry_reminded_at IS NULL
          AND tg_message_id IS NOT NULL
          AND expires_at > ?1
          AND expires_at <= ?3
          AND created_at <= ?4
       RETURNING *`,
    )
    .bind(nowMs, id, nowMs + windowMs, nowMs - minAgeMs)
    .first<BookingRow>();

/**
 * Confirmed bookings starting within `[fromMs, toMs)` that have not yet ended (`end_utc > nowMs`), earliest first.
 * Used by the Morning Agenda digest (DD-47, Phase 8).
 */
export async function confirmedBookingsBetween(
  db: D1Database,
  fromMs: number,
  toMs: number,
  nowMs: number,
  limit: number = 50,
): Promise<BookingRow[]> {
  if (!Number.isInteger(limit) || limit <= 0) return [];
  const { results } = await db
    .prepare(
      `SELECT * FROM bookings
        WHERE status = 'confirmed'
          AND start_utc >= ?1
          AND start_utc < ?2
          AND end_utc > ?3
        ORDER BY start_utc ASC, id ASC
        LIMIT ?4`,
    )
    .bind(fromMs, toMs, nowMs, limit)
    .all<BookingRow>();
  return results;
}

/**
 * Cron step (d) (DD-40, Phase 4): deletes at most `limit` booking rows older than the 90-day retention cutoff:
 * confirmed rows whose `end_utc < cutoffMs`, and declined/expired/cancelled rows whose `decided_at < cutoffMs`.
 * Pending rows are never pruned here (step (a) expires them first). Returns the number of deleted rows.
 */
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

/** Cron step (d) (DD-40, Phase 4): deletes at most `limit` `dev_outbox` rows older than `cutoffMs`. */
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

// ---- Single-use / VIP invite links (migration 0006, DD-38, Phase 5) ----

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
 * Atomic booking insert + single-use invite link consume in one D1 `db.batch` transaction (DD-38, Phase 5).
 * Statement 1 inserts into `bookings` (binding `invite_link_id` and optional `decided_at` decision claim for VIP
 * auto-approve) ONLY when all `insertIfFree` guards pass AND the invite link matches `type`, is unrevoked, unexpired,
 * and has `uses_count < max_uses`.
 * Statement 2 increments `uses_count` ONLY when Statement 1 actually inserted the booking referencing this link, so a
 * failed guard never burns an invite link and concurrent double-consume lets at most one request win.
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

/**
 * Cron step (d) (DD-40, Phase 5): deletes at most `limit` expired/revoked invite links older than `cutoffMs`
 * that are no longer referenced by any remaining booking row (preserving FK integrity).
 */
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

// ---- Host busy blocks & ephemeral picker drafts (migration 0007, DD-45, Phase 6) ----

export type BusyBlockStatus = 'creating' | 'cancelling' | 'cancelled' | 'active' | 'removing' | 'removed';
export type BusyDraftStep =
  | 'date'
  | 'start'
  | 'duration'
  | 'review'
  | 'repeat'
  | 'custom'
  | 'saving'
  | 'cancelling'
  | 'saved'
  | 'cancelled';

/** One `busy_blocks` row (migration 0007, DD-45). Times are unix ms UTC. `title` is 100% host-private. */
export interface BusyBlockRow {
  id: number;
  public_id: string;
  status: BusyBlockStatus;
  start_utc: number;
  end_utc: number;
  title: string;
  recurrence_rule: string | null;
  recurrence_label: string | null;
  recurrence_end_utc: number | null;
  gcal_event_id: string;
  tg_message_id: number | null;
  dedup_key: string | null;
  created_at: number;
  claimed_at: number | null;
  removed_at: number | null;
}

export type BusyPickerOpStatus = 'open' | 'saved' | 'cancelled' | 'expired';

/** One non-reusable `/busy` picker operation record preventing pruned/stale callback resurrection (DD-45). */
export interface BusyPickerOpRow {
  op_id: string;
  tg_message_id: number | null;
  status: BusyPickerOpStatus;
  next_revision: number;
  created_at: number;
  expires_at: number;
  closed_at: number | null;
}

/** One ephemeral `busy_drafts` row backing Telegram `/busy` lifecycle & concurrency guards (TTL 30 min, DD-45). */
export interface BusyDraftRow {
  tg_message_id: number;
  op_id: string;
  step: BusyDraftStep;
  revision: number;
  claimed_at: number | null;
  last_callback_id: string | null;
  op_public_id: string;
  host_date: string;
  start_min: number;
  end_min: number;
  start_utc: number;
  end_utc: number;
  recurrence_rule: string | null;
  recurrence_end_utc: number | null;
  recurrence_label: string | null;
  custom_days_mask: number;
  custom_weeks: number;
  created_at: number;
  expires_at: number;
}

export type NewBusyBlock = Omit<BusyBlockRow, 'id' | 'status' | 'claimed_at' | 'removed_at'> & {
  status?: BusyBlockStatus;
  claimed_at?: number | null;
};

/** Stores one host busy block index row (defaults to `active`) and returns it. */
export async function insertBusyBlock(db: D1Database, b: NewBusyBlock): Promise<BusyBlockRow> {
  const row = await db
    .prepare(
      `INSERT INTO busy_blocks
         (public_id, status, start_utc, end_utc, title, recurrence_rule, recurrence_label, recurrence_end_utc,
          gcal_event_id, tg_message_id, dedup_key, created_at, claimed_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
       RETURNING *`,
    )
    .bind(
      b.public_id,
      b.status ?? 'active',
      b.start_utc,
      b.end_utc,
      b.title,
      b.recurrence_rule,
      b.recurrence_label,
      b.recurrence_end_utc,
      b.gcal_event_id,
      b.tg_message_id,
      b.dedup_key,
      b.created_at,
      b.claimed_at ?? null,
    )
    .first<BusyBlockRow>();
  if (!row) throw new Error('busy_blocks insert returned no row');
  return row;
}

/**
 * Atomically reserves a `creating` busy block row keyed by `dedup_key` BEFORE calling Google Calendar (T4).
 * Only the single concurrent winner receives the reserved row; duplicates get `null` and never call Google.
 */
export function reserveBusyBlock(
  db: D1Database,
  b: Omit<NewBusyBlock, 'status' | 'claimed_at'>,
  nowMs: number,
): Promise<BusyBlockRow | null> {
  return db
    .prepare(
      `INSERT OR IGNORE INTO busy_blocks
         (public_id, status, start_utc, end_utc, title, recurrence_rule, recurrence_label, recurrence_end_utc,
          gcal_event_id, tg_message_id, dedup_key, created_at, claimed_at)
       VALUES (?1, 'creating', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
       RETURNING *`,
    )
    .bind(
      b.public_id,
      b.start_utc,
      b.end_utc,
      b.title,
      b.recurrence_rule,
      b.recurrence_label,
      b.recurrence_end_utc,
      b.gcal_event_id,
      b.tg_message_id,
      b.dedup_key,
      b.created_at,
      nowMs,
    )
    .first<BusyBlockRow>();
}

/**
 * Reclaims an unlocked or stale `creating` reservation by `dedup_key` WITHOUT mutating its immutable
 * schedule or title, so retries after ambiguous Google failures reconcile cleanly against Google Calendar.
 */
export function reclaimCreatingBusyBlock(
  db: D1Database,
  dedupKey: string,
  nowMs: number,
): Promise<BusyBlockRow | null> {
  return db
    .prepare(
      `UPDATE busy_blocks
          SET claimed_at = ?1
        WHERE dedup_key = ?2
          AND status = 'creating'
          AND (claimed_at IS NULL OR claimed_at <= ?1 - ?3)
       RETURNING *`,
    )
    .bind(nowMs, dedupKey, CLAIM_MS)
    .first<BusyBlockRow>();
}

/** Atomically claims an unlocked or stale `creating` reservation by `public_id` (for Retry / Cancel buttons). */
export function reclaimCreatingBusyBlockByPublicId(
  db: D1Database,
  publicId: string,
  nowMs: number,
): Promise<BusyBlockRow | null> {
  return db
    .prepare(
      `UPDATE busy_blocks
          SET claimed_at = ?1
        WHERE public_id = ?2
          AND status = 'creating'
          AND (claimed_at IS NULL OR claimed_at <= ?1 - ?3)
       RETURNING *`,
    )
    .bind(nowMs, publicId, CLAIM_MS)
    .first<BusyBlockRow>();
}

/** Looks up the authoritative `busy_blocks.public_id` bound to a 1-line command dedup key (`cmd:<msgId>`). */
export async function busyCommandDedupByKey(db: D1Database, dedupKey: string): Promise<string | null> {
  const row = await db
    .prepare('SELECT public_id FROM busy_command_dedup WHERE dedup_key = ?1')
    .bind(dedupKey)
    .first<{ public_id: string }>();
  return row?.public_id ?? null;
}

/**
 * Atomically reserves OR reclaims a picker `creating` busy block ONLY while the exact draft ownership
 * `(tg_message_id, op_id, revision, step='saving', claimed_at)` and open `busy_picker_ops` session still hold
 * in the same SQLite transaction. A stale Save whose 5-minute draft lease was already taken over by Cancel
 * can NEVER insert or reclaim a reservation or call Google Calendar (DD-45).
 */
export async function reserveOrReclaimPickerBusyBlock(
  db: D1Database,
  b: Omit<NewBusyBlock, 'status' | 'claimed_at'> & { tg_message_id: number; dedup_key: string },
  draftLock: { tgMessageId: number; opId: string; revision: number; claimedAt: number },
  nowMs: number,
): Promise<BusyBlockRow | null> {
  const results = await db.batch([
    db
      .prepare(
        `INSERT OR IGNORE INTO busy_blocks
           (public_id, status, start_utc, end_utc, title, recurrence_rule, recurrence_label, recurrence_end_utc,
            gcal_event_id, tg_message_id, dedup_key, created_at, claimed_at)
         SELECT ?1, 'creating', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12
          WHERE EXISTS (
            SELECT 1 FROM busy_drafts d
            JOIN busy_picker_ops o ON o.op_id = d.op_id
           WHERE d.tg_message_id = ?13
             AND d.op_id = ?14
             AND d.revision = ?15
             AND d.step = 'saving'
             AND d.claimed_at = ?16
             AND o.status = 'open'
          )
         RETURNING *`,
      )
      .bind(
        b.public_id,
        b.start_utc,
        b.end_utc,
        b.title,
        b.recurrence_rule,
        b.recurrence_label,
        b.recurrence_end_utc,
        b.gcal_event_id,
        b.tg_message_id,
        b.dedup_key,
        b.created_at,
        nowMs,
        draftLock.tgMessageId,
        draftLock.opId,
        draftLock.revision,
        draftLock.claimedAt,
      ),
    db
      .prepare(
        `UPDATE busy_blocks
            SET claimed_at = ?1
          WHERE dedup_key = ?2
            AND status = 'creating'
            AND (claimed_at IS NULL OR claimed_at <= ?1 - ?3)
            AND EXISTS (
              SELECT 1 FROM busy_drafts d
              JOIN busy_picker_ops o ON o.op_id = d.op_id
             WHERE d.tg_message_id = ?4
               AND d.op_id = ?5
               AND d.revision = ?6
               AND d.step = 'saving'
               AND d.claimed_at = ?7
               AND o.status = 'open'
            )
         RETURNING *`,
      )
      .bind(
        nowMs,
        b.dedup_key,
        CLAIM_MS,
        draftLock.tgMessageId,
        draftLock.opId,
        draftLock.revision,
        draftLock.claimedAt,
      ),
  ]);
  const inserted = (results[0]?.results as BusyBlockRow[] | undefined)?.[0] ?? null;
  if (inserted) return inserted;
  return (results[1]?.results as BusyBlockRow[] | undefined)?.[0] ?? null;
}

/**
 * Atomically binds a 1-line command `dedupKey` (`cmd:<msgId>`) to either a matching unresolved `creating`/`cancelling`
 * command reservation (blocking duplicates while prior cleanup is pending) or a brand new `creating` reservation
 * inside one D1 batch transaction.
 */
export async function claimCommandBusyReservation(
  db: D1Database,
  b: Omit<NewBusyBlock, 'status' | 'claimed_at' | 'tg_message_id'> & { dedup_key: string },
  nowMs: number,
): Promise<{ kind: 'reserved'; row: BusyBlockRow } | { kind: 'in_flight' } | { kind: 'deduped' }> {
  const results = await db.batch([
    db
      .prepare(
        `INSERT OR IGNORE INTO busy_command_dedup (dedup_key, public_id, created_at)
         VALUES (
           ?1,
           COALESCE(
             (SELECT public_id FROM busy_blocks
               WHERE status IN ('creating', 'cancelling')
                 AND dedup_key LIKE 'cmd:%'
                 AND start_utc = ?2
                 AND end_utc = ?3
                 AND title = ?4
                 AND ((recurrence_rule IS NULL AND ?5 IS NULL) OR recurrence_rule = ?5)
               ORDER BY id DESC
               LIMIT 1),
             ?6
           ),
           ?7
         )`,
      )
      .bind(b.dedup_key, b.start_utc, b.end_utc, b.title, b.recurrence_rule, b.public_id, nowMs),
    db
      .prepare(
        `INSERT OR IGNORE INTO busy_blocks
           (public_id, status, start_utc, end_utc, title, recurrence_rule, recurrence_label, recurrence_end_utc,
            gcal_event_id, tg_message_id, dedup_key, created_at, claimed_at)
         SELECT ?1, 'creating', ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, ?9, ?10, ?10
          WHERE EXISTS (SELECT 1 FROM busy_command_dedup WHERE dedup_key = ?9 AND public_id = ?1)
         RETURNING *`,
      )
      .bind(
        b.public_id,
        b.start_utc,
        b.end_utc,
        b.title,
        b.recurrence_rule,
        b.recurrence_label,
        b.recurrence_end_utc,
        b.gcal_event_id,
        b.dedup_key,
        nowMs,
      ),
    db.prepare('SELECT public_id FROM busy_command_dedup WHERE dedup_key = ?1').bind(b.dedup_key),
  ]);

  const inserted = (results[1]?.results as BusyBlockRow[] | undefined)?.[0] ?? null;
  if (inserted) return { kind: 'reserved', row: inserted };

  const mappedPublicId = (results[2]?.results as Array<{ public_id: string }> | undefined)?.[0]?.public_id;
  if (!mappedPublicId) return { kind: 'deduped' };

  const reclaimed = await reclaimCreatingBusyBlockByPublicId(db, mappedPublicId, nowMs);
  if (reclaimed) return { kind: 'reserved', row: reclaimed };

  const existing = await busyBlockByPublicId(db, mappedPublicId);
  if (existing?.status === 'creating' || existing?.status === 'cancelling') return { kind: 'in_flight' };
  return { kind: 'deduped' };
}

/**
 * Releases the in-flight `claimed_at` lease on a `creating` reservation so the owner can retry immediately.
 * Returns `true` ONLY when our exact `creating` lease was still held and released; `false` means another operation
 * (e.g. Cancel or a newer retry) already took over the reservation.
 */
export async function releaseBusyBlockCreatingLease(db: D1Database, publicId: string, claimedAt: number): Promise<boolean> {
  const row = await db
    .prepare(
      `UPDATE busy_blocks
          SET claimed_at = NULL
        WHERE public_id = ?1 AND status = 'creating' AND claimed_at = ?2
       RETURNING public_id`,
    )
    .bind(publicId, claimedAt)
    .first<{ public_id: string }>();
  return row !== null;
}

/**
 * Atomically transitions an unleased/stale `creating` or `cancelling` reservation into an exclusive `cancelling`
 * lease before external Google cleanup so stale retry executors can never finalize it.
 */
export function claimBusyBlockCancel(db: D1Database, publicId: string, nowMs: number): Promise<BusyBlockRow | null> {
  return db
    .prepare(
      `UPDATE busy_blocks
          SET status = 'cancelling', claimed_at = ?1
        WHERE public_id = ?2
          AND status IN ('creating', 'cancelling')
          AND (claimed_at IS NULL OR claimed_at <= ?1 - ?3)
       RETURNING *`,
    )
    .bind(nowMs, publicId, CLAIM_MS)
    .first<BusyBlockRow>();
}

/** Clears only `claimed_at` on a `cancelling` row when cleanup fails or D1 finalization throws (keeps `cancelling` monotonic). */
export async function clearBusyBlockCancelLease(db: D1Database, publicId: string, claimedAt: number): Promise<void> {
  await db
    .prepare(
      `UPDATE busy_blocks
          SET claimed_at = NULL
        WHERE public_id = ?1 AND status = 'cancelling' AND claimed_at = ?2`,
    )
    .bind(publicId, claimedAt)
    .run();
}

/** Finalizes a `cancelling` reservation as `cancelled` under its exact `claimedAt` token (tombstone blocks replay). */
export const markBusyBlockCancelled = (
  db: D1Database,
  publicId: string,
  claimedAt: number,
  nowMs: number,
) =>
  db
    .prepare(
      `UPDATE busy_blocks
          SET status = 'cancelled', removed_at = ?1, claimed_at = NULL
        WHERE public_id = ?2 AND status = 'cancelling' AND claimed_at = ?3
       RETURNING *`,
    )
    .bind(nowMs, publicId, claimedAt)
    .first<BusyBlockRow>();

/** Marks an elapsed `creating` reservation `cancelled` under its exact `claimedAt` token after GET confirmed no Google event. */
export const markElapsedCreatingCancelled = (
  db: D1Database,
  publicId: string,
  claimedAt: number,
  nowMs: number,
) =>
  db
    .prepare(
      `UPDATE busy_blocks
          SET status = 'cancelled', removed_at = ?1, claimed_at = NULL
        WHERE public_id = ?2 AND status = 'creating' AND claimed_at = ?3
       RETURNING *`,
    )
    .bind(nowMs, publicId, claimedAt)
    .first<BusyBlockRow>();

/**
 * Atomically transitions our exact `creating` lease into an exclusive `cancelling` compensation state BEFORE
 * issuing a compensation DELETE on Google Calendar so no creation retry can ever reclaim or activate the row
 * while DELETE is in flight (even if DELETE stalls past `CLAIM_MS`).
 */
export function claimBusyBlockCompensation(
  db: D1Database,
  publicId: string,
  expectedClaimedAt: number,
  compClaimedAt: number,
): Promise<BusyBlockRow | null> {
  return db
    .prepare(
      `UPDATE busy_blocks
          SET status = 'cancelling', claimed_at = ?1
        WHERE public_id = ?2 AND status = 'creating' AND claimed_at = ?3
       RETURNING *`,
    )
    .bind(compClaimedAt, publicId, expectedClaimedAt)
    .first<BusyBlockRow>();
}

/**
 * Atomically deletes a picker reservation under our exact `cancelling` compensation lease AND rotates the original
 * picker draft's `op_public_id` (whether still in `saving` or already restored to `review`, e.g. list-based retry)
 * so retrying never reuses a Google Calendar tombstone event ID (DD-45).
 */
export async function deleteCompensatedBusyBlockAndRotateDraft(
  db: D1Database,
  publicId: string,
  expectedClaimedAt: number,
  tgMessageId: number | null,
  newOpPublicId: string,
): Promise<void> {
  const deleteStmt = db
    .prepare(`DELETE FROM busy_blocks WHERE public_id = ?1 AND status = 'cancelling' AND claimed_at = ?2`)
    .bind(publicId, expectedClaimedAt);
  if (tgMessageId === null) {
    await deleteStmt.run();
    return;
  }
  await db.batch([
    deleteStmt,
    db
      .prepare(
        `UPDATE busy_drafts
            SET op_public_id = ?1
          WHERE tg_message_id = ?2
            AND op_public_id = ?3
            AND step IN ('saving', 'review')
            AND NOT EXISTS (SELECT 1 FROM busy_blocks WHERE public_id = ?3)`,
      )
      .bind(newOpPublicId, tgMessageId, publicId),
  ]);
}

/**
 * Ensures a reservation whose late-arriving Google insert failed ownership-verified cleanup remains in an unleased
 * retryable cleanup state (`cancelling` or `removing`) AND invalidates any concurrent `cancelling`/`removing`
 * finalizer lease that observed a stale 404 before the late insert landed.
 */
export async function reopenBusyBlockForLateCleanup(db: D1Database, publicId: string): Promise<void> {
  await db
    .prepare(
      `UPDATE busy_blocks
          SET status = CASE WHEN status IN ('cancelled', 'cancelling') THEN 'cancelling' ELSE 'removing' END,
              claimed_at = NULL,
              removed_at = NULL
        WHERE public_id = ?1 AND status IN ('cancelled', 'cancelling', 'removed', 'removing')`,
    )
    .bind(publicId)
    .run();
}

/** Deletes an uncommitted `creating` reservation ONLY if our exact `claimedAt` lease still owns it (picker compensation). */
export async function deleteCreatingBusyBlock(db: D1Database, publicId: string, claimedAt: number): Promise<void> {
  await db
    .prepare(`DELETE FROM busy_blocks WHERE public_id = ?1 AND status = 'creating' AND claimed_at = ?2`)
    .bind(publicId, claimedAt)
    .run();
}

/**
 * Transitions a reserved `creating` busy block to `active` ONLY if our exact `claimedAt` lease still owns it.
 * A stale executor whose lease expired and was reclaimed by another retry or Cancel gets `null` and relinquishes control.
 */
export const activateBusyBlock = (
  db: D1Database,
  publicId: string,
  gcalEventId: string,
  expectedClaimedAt: number,
) =>
  db
    .prepare(
      `UPDATE busy_blocks
          SET status = 'active', gcal_event_id = ?1, claimed_at = NULL
        WHERE public_id = ?2 AND status = 'creating' AND claimed_at = ?3
       RETURNING *`,
    )
    .bind(gcalEventId, publicId, expectedClaimedAt)
    .first<BusyBlockRow>();

/** Fetches a busy block by its public id, or null. */
export const busyBlockByPublicId = (db: D1Database, publicId: string) =>
  db.prepare('SELECT * FROM busy_blocks WHERE public_id = ?').bind(publicId).first<BusyBlockRow>();

/** Fetches a busy block by its Google Calendar event id, or null. */
export const busyBlockByGcalEventId = (db: D1Database, gcalEventId: string) =>
  db.prepare('SELECT * FROM busy_blocks WHERE gcal_event_id = ?').bind(gcalEventId).first<BusyBlockRow>();

/** Fetches a busy block by its dedup key (e.g. `cmd:<own>` or `picker:<msgId>`), or null. */
export const busyBlockByDedupKey = (db: D1Database, dedupKey: string) =>
  db.prepare('SELECT * FROM busy_blocks WHERE dedup_key = ?').bind(dedupKey).first<BusyBlockRow>();

/** Fetches the latest busy block created from a Telegram picker message id, or null. */
export const busyBlockByTgMessage = (db: D1Database, tgMessageId: number) =>
  db.prepare('SELECT * FROM busy_blocks WHERE tg_message_id = ? ORDER BY id DESC LIMIT 1').bind(tgMessageId).first<BusyBlockRow>();

/** Lists active (and retryable `removing`) upcoming/ongoing busy blocks, earliest first, up to `limit`. */
export async function listActiveBusyBlocks(db: D1Database, nowMs: number, limit = 50): Promise<BusyBlockRow[]> {
  if (!Number.isInteger(limit) || limit <= 0) return [];
  const { results } = await db
    .prepare(
      `SELECT * FROM busy_blocks
        WHERE status IN ('active', 'removing')
          AND removed_at IS NULL
          AND (recurrence_end_utc IS NULL OR recurrence_end_utc > ?1)
        ORDER BY start_utc ASC, id ASC
        LIMIT ?2`,
    )
    .bind(nowMs, limit)
    .all<BusyBlockRow>();
  return results;
}

/** Counts all active (and retryable `removing`) upcoming/ongoing busy blocks without display truncation. */
export async function countActiveBusyBlocks(db: D1Database, nowMs: number): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM busy_blocks
        WHERE status IN ('active', 'removing')
          AND removed_at IS NULL
          AND (recurrence_end_utc IS NULL OR recurrence_end_utc > ?1)`,
    )
    .bind(nowMs)
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

/** Lists unresolved `creating`/`cancelling` reservations (for recovery in `/busy list`, independent of draft expiry). */
export async function listUnresolvedBusyBlocks(db: D1Database, limit = 50): Promise<BusyBlockRow[]> {
  if (!Number.isInteger(limit) || limit <= 0) return [];
  const { results } = await db
    .prepare(
      `SELECT * FROM busy_blocks
        WHERE status IN ('creating', 'cancelling')
        ORDER BY created_at ASC, id ASC
        LIMIT ?1`,
    )
    .bind(limit)
    .all<BusyBlockRow>();
  return results;
}

/** Counts all unresolved `creating`/`cancelling` reservations needing Retry or Cancel. */
export async function countUnresolvedBusyBlocks(db: D1Database): Promise<number> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM busy_blocks WHERE status IN ('creating', 'cancelling')`)
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

/** Lists ALL active busy blocks whose end is NULL or after `fromMs` (no arbitrary truncation before expansion). */
export async function listAllActiveBusyBlocks(db: D1Database, fromMs: number): Promise<BusyBlockRow[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM busy_blocks
        WHERE status = 'active'
          AND removed_at IS NULL
          AND (recurrence_end_utc IS NULL OR recurrence_end_utc > ?1)
        ORDER BY start_utc ASC, id ASC`,
    )
    .bind(fromMs)
    .all<BusyBlockRow>();
  return results;
}

/**
 * Lists all busy blocks whose event may currently exist on Google Calendar (`active` plus unresolved
 * `creating`/`cancelling`/`removing` states) and whose end is NULL or after `fromMs`.
 * Used exclusively to protect against Google `freeBusy` exact-interval merging during confirmed rescheduling.
 */
export async function listPotentiallyLiveBusyBlocks(db: D1Database, fromMs: number): Promise<BusyBlockRow[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM busy_blocks
        WHERE status IN ('creating', 'cancelling', 'active', 'removing')
          AND removed_at IS NULL
          AND (recurrence_end_utc IS NULL OR recurrence_end_utc > ?1)
        ORDER BY start_utc ASC, id ASC`,
    )
    .bind(fromMs)
    .all<BusyBlockRow>();
  return results;
}

/**
 * Atomically claims a busy block for removal BEFORE calling Google DELETE (T4): transitions `active` -> `removing`
 * (or reclaims an unleased/stale `removing` row whose earlier D1 finalization failed). Concurrent presses get null.
 */
export const claimBusyBlockRemove = (db: D1Database, publicId: string, nowMs: number) =>
  db
    .prepare(
      `UPDATE busy_blocks
          SET status = 'removing', claimed_at = ?1
        WHERE public_id = ?2
          AND removed_at IS NULL
          AND (
            status = 'active'
            OR (status = 'removing' AND (claimed_at IS NULL OR claimed_at <= ?1 - ?3))
          )
       RETURNING *`,
    )
    .bind(nowMs, publicId, CLAIM_MS)
    .first<BusyBlockRow>();

/** Releases a removal claim back to `active` when Google DELETE fails before deletion is confirmed. */
export async function releaseBusyBlockRemove(db: D1Database, publicId: string, claimedAt: number): Promise<void> {
  await db
    .prepare(
      `UPDATE busy_blocks
          SET status = 'active', claimed_at = NULL
        WHERE public_id = ?1 AND status = 'removing' AND claimed_at = ?2`,
    )
    .bind(publicId, claimedAt)
    .run();
}

/** Clears only the in-flight lease on a `removing` row when D1 finalization fails after Google DELETE succeeded. */
export async function clearBusyBlockRemoveLease(db: D1Database, publicId: string, claimedAt: number): Promise<void> {
  await db
    .prepare(
      `UPDATE busy_blocks
          SET claimed_at = NULL
        WHERE public_id = ?1 AND status = 'removing' AND claimed_at = ?2`,
    )
    .bind(publicId, claimedAt)
    .run();
}

/**
 * Idempotently finalizes a busy block as `removed`; when `expectedClaimedAt` is supplied (standard removal path),
 * requires our exact `removing` lease so a stale remover cannot finalize another claim.
 */
export function markBusyBlockRemoved(
  db: D1Database,
  publicId: string,
  nowMs: number,
  expectedClaimedAt?: number,
): Promise<BusyBlockRow | null> {
  if (expectedClaimedAt !== undefined) {
    return db
      .prepare(
        `UPDATE busy_blocks
            SET status = 'removed', removed_at = ?1, claimed_at = NULL
          WHERE public_id = ?2 AND status = 'removing' AND claimed_at = ?3 AND removed_at IS NULL
         RETURNING *`,
      )
      .bind(nowMs, publicId, expectedClaimedAt)
      .first<BusyBlockRow>();
  }
  return db
    .prepare(
      `UPDATE busy_blocks
          SET status = 'removed', removed_at = ?1, claimed_at = NULL
        WHERE public_id = ?2 AND status IN ('active', 'removing') AND removed_at IS NULL
       RETURNING *`,
    )
    .bind(nowMs, publicId)
    .first<BusyBlockRow>();
}

/**
 * Idempotently marks an `active` busy block as `removed` when its Google Calendar event was deleted externally (DD-48).
 * Strictly requires `status = 'active'`, `removed_at IS NULL`, and exact `gcal_event_id`, never touching `creating`,
 * `cancelling`, or `removing` reservations.
 */
export const markActiveBusyBlockRemovedFromCalendar = (
  db: D1Database,
  publicId: string,
  expectedGcalEventId: string,
  nowMs: number,
) =>
  db
    .prepare(
      `UPDATE busy_blocks
          SET status = 'removed', removed_at = ?1, claimed_at = NULL
        WHERE public_id = ?2
          AND status = 'active'
          AND removed_at IS NULL
          AND gcal_event_id = ?3
       RETURNING *`,
    )
    .bind(nowMs, publicId, expectedGcalEventId)
    .first<BusyBlockRow>();

/** Creates a non-reusable `/busy` picker operation id bound to one interactive session (DD-45). */
export async function createBusyPickerOp(
  db: D1Database,
  opId: string,
  tgMessageId: number | null,
  nowMs: number,
  expiresAt: number,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO busy_picker_ops (op_id, tg_message_id, status, created_at, expires_at, closed_at)
       VALUES (?1, ?2, 'open', ?3, ?4, NULL)`,
    )
    .bind(opId, tgMessageId, nowMs, expiresAt)
    .run();
}

/** Fetches a `/busy` picker operation record by `op_id`, or null. */
export const busyPickerOpById = (db: D1Database, opId: string) =>
  db.prepare('SELECT * FROM busy_picker_ops WHERE op_id = ?1').bind(opId).first<BusyPickerOpRow>();

/** Binds an open picker operation to `tgMessageId` (if not yet bound) and slides its `expires_at` forward. */
export function bindBusyPickerOpMessage(
  db: D1Database,
  opId: string,
  tgMessageId: number,
  nowMs: number,
  expiresAt: number,
): Promise<BusyPickerOpRow | null> {
  return db
    .prepare(
      `UPDATE busy_picker_ops
          SET tg_message_id = COALESCE(tg_message_id, ?1),
              expires_at = CASE WHEN ?2 > expires_at THEN ?2 ELSE expires_at END
        WHERE op_id = ?3
          AND status = 'open'
          AND expires_at > ?4
          AND (tg_message_id IS NULL OR tg_message_id = ?1)
       RETURNING *`,
    )
    .bind(tgMessageId, expiresAt, opId, nowMs)
    .first<BusyPickerOpRow>();
}

/** Closes a `/busy` picker operation (never downgrades `saved` back to `cancelled`/`expired`). */
export async function closeBusyPickerOp(
  db: D1Database,
  opId: string,
  status: 'saved' | 'cancelled' | 'expired',
  nowMs: number,
): Promise<void> {
  await db
    .prepare(
      `UPDATE busy_picker_ops
          SET status = ?1, closed_at = COALESCE(closed_at, ?2)
        WHERE op_id = ?3
          AND (status = 'open' OR (?1 = 'saved' AND status != 'saved'))`,
    )
    .bind(status, nowMs, opId)
    .run();
}

/** Closes any open picker operations associated with `tgMessageId` when resolved via reservation-level recovery. */
export async function closeBusyPickerOpsByMessage(
  db: D1Database,
  tgMessageId: number,
  status: 'saved' | 'cancelled',
  nowMs: number,
): Promise<void> {
  await db
    .prepare(
      `UPDATE busy_picker_ops
          SET status = ?1, closed_at = COALESCE(closed_at, ?2)
        WHERE tg_message_id = ?3 AND status = 'open'`,
    )
    .bind(status, nowMs, tgMessageId)
    .run();
}

/**
 * Creates or updates a live `/busy` review draft anchored to `tg_message_id` and its non-reusable `op_id`.
 * Allocates revisions monotonically from `busy_picker_ops.next_revision` inside one transaction so a pruned draft
 * can never reset `revision` to 1 and authorize a stale callback.
 */
export async function upsertBusyDraft(
  db: D1Database,
  d: Omit<BusyDraftRow, 'revision' | 'claimed_at' | 'last_callback_id'>,
): Promise<BusyDraftRow | null> {
  const pickerDedupKey = `picker:${d.tg_message_id}`;
  const results = await db.batch([
    db
      .prepare(
        `UPDATE busy_picker_ops
            SET next_revision = next_revision + 1
          WHERE op_id = ?1
            AND status = 'open'
            AND expires_at > ?2
            AND (tg_message_id IS NULL OR tg_message_id = ?3)
            AND NOT EXISTS (SELECT 1 FROM busy_blocks WHERE dedup_key = ?4)
            AND NOT EXISTS (
              SELECT 1 FROM busy_drafts
               WHERE tg_message_id = ?3
                 AND (op_id != ?1 OR step IN ('saving', 'cancelling', 'saved', 'cancelled'))
            )`,
      )
      .bind(d.op_id, d.created_at, d.tg_message_id, pickerDedupKey),
    db
      .prepare(
        `INSERT INTO busy_drafts
           (tg_message_id, op_id, step, revision, claimed_at, last_callback_id, op_public_id, host_date, start_min, end_min, start_utc, end_utc,
            recurrence_rule, recurrence_end_utc, recurrence_label, custom_days_mask, custom_weeks,
            created_at, expires_at)
         SELECT ?1, ?17, ?2,
                MAX((SELECT next_revision - 1 FROM busy_picker_ops WHERE op_id = ?17), 1),
                NULL, NULL, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15
          WHERE NOT EXISTS (SELECT 1 FROM busy_blocks WHERE dedup_key = ?16)
            AND EXISTS (
              SELECT 1 FROM busy_picker_ops
               WHERE op_id = ?17 AND status = 'open' AND expires_at > ?14
                 AND (tg_message_id IS NULL OR tg_message_id = ?1)
            )
         ON CONFLICT(tg_message_id) DO UPDATE SET
           step = excluded.step,
           revision = MAX(busy_drafts.revision + 1, excluded.revision),
           claimed_at = NULL,
           op_public_id = excluded.op_public_id,
           host_date = excluded.host_date,
           start_min = excluded.start_min,
           end_min = excluded.end_min,
           start_utc = excluded.start_utc,
           end_utc = excluded.end_utc,
           recurrence_rule = excluded.recurrence_rule,
           recurrence_end_utc = excluded.recurrence_end_utc,
           recurrence_label = excluded.recurrence_label,
           custom_days_mask = excluded.custom_days_mask,
           custom_weeks = excluded.custom_weeks,
           created_at = excluded.created_at,
           expires_at = excluded.expires_at
         WHERE busy_drafts.op_id = excluded.op_id
           AND busy_drafts.step NOT IN ('saving', 'cancelling', 'saved', 'cancelled')
         RETURNING *`,
      )
      .bind(
        d.tg_message_id,
        d.step,
        d.op_public_id,
        d.host_date,
        d.start_min,
        d.end_min,
        d.start_utc,
        d.end_utc,
        d.recurrence_rule,
        d.recurrence_end_utc,
        d.recurrence_label,
        d.custom_days_mask,
        d.custom_weeks,
        d.created_at,
        d.expires_at,
        pickerDedupKey,
        d.op_id,
      ),
  ]);
  return (results[1]?.results as BusyDraftRow[] | undefined)?.[0] ?? null;
}

/** Conditionally transitions an unexpired draft on an expected `revision` (guards against concurrent Save/Cancel). */
export function updateBusyDraftChecked(
  db: D1Database,
  args: {
    tgMessageId: number;
    expectedRevision: number;
    allowedSteps: readonly BusyDraftStep[];
    nextStep: BusyDraftStep;
    startUtc?: number;
    endUtc?: number;
    recurrenceRule?: string | null;
    recurrenceEndUtc?: number | null;
    recurrenceLabel?: string | null;
    customDaysMask?: number;
    customWeeks?: number;
    nowMs: number;
    expiresAt: number;
  },
): Promise<BusyDraftRow | null> {
  const placeholders = args.allowedSteps.map((_, i) => `?${12 + i}`).join(', ');
  return db
    .prepare(
      `UPDATE busy_drafts
          SET step = ?1,
              revision = revision + 1,
              start_utc = COALESCE(?2, start_utc),
              end_utc = COALESCE(?3, end_utc),
              recurrence_rule = CASE WHEN ?4 = 1 THEN ?5 ELSE recurrence_rule END,
              recurrence_end_utc = CASE WHEN ?4 = 1 THEN ?6 ELSE recurrence_end_utc END,
              recurrence_label = CASE WHEN ?4 = 1 THEN ?7 ELSE recurrence_label END,
              custom_days_mask = COALESCE(?8, custom_days_mask),
              custom_weeks = COALESCE(?9, custom_weeks),
              expires_at = ?10
        WHERE tg_message_id = ?11
          AND revision = ?${12 + args.allowedSteps.length}
          AND expires_at > ?${13 + args.allowedSteps.length}
          AND step IN (${placeholders})
       RETURNING *`,
    )
    .bind(
      args.nextStep,
      args.startUtc ?? null,
      args.endUtc ?? null,
      args.recurrenceRule !== undefined ? 1 : 0,
      args.recurrenceRule ?? null,
      args.recurrenceEndUtc ?? null,
      args.recurrenceLabel ?? null,
      args.customDaysMask ?? null,
      args.customWeeks ?? null,
      args.expiresAt,
      args.tgMessageId,
      ...args.allowedSteps,
      args.expectedRevision,
      args.nowMs,
    )
    .first<BusyDraftRow>();
}

/**
 * Atomically toggles one weekday bit (`1 << dayIdx`) in SQLite (`(m | b) - (m & b)`) and deduplicates Telegram
 * callback deliveries via `last_callback_id` so rapid simultaneous taps never lose selections or double-flip.
 */
export function toggleBusyDraftWeekdayAtomic(
  db: D1Database,
  tgMessageId: number,
  dayBit: number,
  callbackId: string,
  nowMs: number,
  expiresAt: number,
): Promise<BusyDraftRow | null> {
  return db
    .prepare(
      `UPDATE busy_drafts
          SET custom_days_mask = (custom_days_mask | ?1) - (custom_days_mask & ?1),
              revision = revision + 1,
              last_callback_id = CASE
                WHEN ?2 = '' THEN last_callback_id
                WHEN last_callback_id IS NULL OR last_callback_id = '' THEN ?2
                WHEN length(last_callback_id) > 400 THEN substr(last_callback_id, instr(last_callback_id, ',') + 1) || ',' || ?2
                ELSE last_callback_id || ',' || ?2
              END,
              expires_at = ?3
        WHERE tg_message_id = ?4
          AND step = 'custom'
          AND expires_at > ?5
          AND (?2 = '' OR instr(',' || COALESCE(last_callback_id, '') || ',', ',' || ?2 || ',') = 0)
       RETURNING *`,
    )
    .bind(dayBit, callbackId, expiresAt, tgMessageId, nowMs)
    .first<BusyDraftRow>();
}

/** Atomically sets `custom_weeks` on a live `custom` draft while deduplicating `callbackId`. */
export function setBusyDraftCustomWeeksAtomic(
  db: D1Database,
  tgMessageId: number,
  weeks: number,
  callbackId: string,
  nowMs: number,
  expiresAt: number,
): Promise<BusyDraftRow | null> {
  return db
    .prepare(
      `UPDATE busy_drafts
          SET custom_weeks = ?1,
              revision = revision + 1,
              last_callback_id = CASE
                WHEN ?2 = '' THEN last_callback_id
                WHEN last_callback_id IS NULL OR last_callback_id = '' THEN ?2
                WHEN length(last_callback_id) > 400 THEN substr(last_callback_id, instr(last_callback_id, ',') + 1) || ',' || ?2
                ELSE last_callback_id || ',' || ?2
              END,
              expires_at = ?3
        WHERE tg_message_id = ?4
          AND step = 'custom'
          AND expires_at > ?5
          AND (?2 = '' OR instr(',' || COALESCE(last_callback_id, '') || ',', ',' || ?2 || ',') = 0)
       RETURNING *`,
    )
    .bind(weeks, callbackId, expiresAt, tgMessageId, nowMs)
    .first<BusyDraftRow>();
}

/** Moves a live picker draft back to a navigation step (`date`, `start`, `duration`), keeping `expires_at` in sync. */
export async function moveBusyDraftToNavStep(
  db: D1Database,
  tgMessageId: number,
  step: 'date' | 'start' | 'duration',
  expiresAt?: number,
): Promise<boolean> {
  const row = await db
    .prepare(
      `UPDATE busy_drafts
          SET step = ?1,
              revision = revision + 1,
              claimed_at = NULL,
              expires_at = CASE WHEN ?3 IS NOT NULL AND ?3 > expires_at THEN ?3 ELSE expires_at END
        WHERE tg_message_id = ?2 AND step NOT IN ('saving', 'cancelling', 'saved', 'cancelled')
       RETURNING tg_message_id, op_id, revision`,
    )
    .bind(step, tgMessageId, expiresAt ?? null)
    .first<{ tg_message_id: number; op_id: string; revision: number }>();
  if (row && row.op_id) {
    await db
      .prepare(
        `UPDATE busy_picker_ops
            SET next_revision = MAX(next_revision, ?1)
          WHERE op_id = ?2`,
      )
      .bind(row.revision + 1, row.op_id)
      .run();
  }
  return row !== null;
}

/**
 * Moves any live picker draft to a navigation step (`date`, `start`, `duration`) AND atomically advances
 * `busy_picker_ops.next_revision` in one batch, returning the allocated revision token (or `null` if the op
 * is no longer open). Enables exact revision fencing across Steps 1–3 even before the first `busy_drafts`
 * row is created.
 */
export async function advanceBusyPickerNav(
  db: D1Database,
  opId: string,
  tgMessageId: number,
  step: 'date' | 'start' | 'duration',
  nowMs: number,
  expiresAt?: number,
): Promise<number | null> {
  const results = await db.batch([
    db
      .prepare(
        `UPDATE busy_drafts
            SET step = ?1,
                revision = revision + 1,
                claimed_at = NULL,
                expires_at = CASE WHEN ?3 IS NOT NULL AND ?3 > expires_at THEN ?3 ELSE expires_at END
          WHERE tg_message_id = ?2 AND step NOT IN ('saving', 'cancelling', 'saved', 'cancelled')`,
      )
      .bind(step, tgMessageId, expiresAt ?? null),
    db
      .prepare(
        `UPDATE busy_picker_ops
            SET next_revision = MAX(
                  next_revision + 1,
                  COALESCE((SELECT revision + 1 FROM busy_drafts WHERE tg_message_id = ?2 AND op_id = ?1), next_revision + 1)
                )
          WHERE op_id = ?1
            AND status = 'open'
            AND expires_at > ?3
            AND (tg_message_id IS NULL OR tg_message_id = ?2)
         RETURNING next_revision`,
      )
      .bind(opId, tgMessageId, nowMs),
  ]);
  const rows = (results[1]?.results ?? []) as Array<{ next_revision?: unknown }>;
  const rev = rows[0]?.next_revision;
  return typeof rev === 'number' && Number.isSafeInteger(rev) ? rev : null;
}

/** Reads an ephemeral `/busy` draft by its Telegram message id, or null. */
export const busyDraftByMessage = (db: D1Database, tgMessageId: number) =>
  db.prepare('SELECT * FROM busy_drafts WHERE tg_message_id = ?').bind(tgMessageId).first<BusyDraftRow>();

/**
 * Atomically claims an unexpired `/busy` draft ONLY while `step = 'review'` (or reclaiming a stale `saving`
 * lease) and matching `expectedRevision`, storing the exact `claimed_at` lease WITHOUT mutating content `revision`
 * so retryable failures keep rendered buttons and replies valid.
 */
export function claimBusyDraft(
  db: D1Database,
  tgMessageId: number,
  nowMs: number,
  expectedRevision?: number,
): Promise<BusyDraftRow | null> {
  if (expectedRevision !== undefined) {
    return db
      .prepare(
        `UPDATE busy_drafts
            SET step = 'saving', claimed_at = ?1
          WHERE tg_message_id = ?2
            AND revision = ?3
            AND expires_at > ?1
            AND (step = 'review' OR (step = 'saving' AND (claimed_at IS NULL OR claimed_at <= ?1 - ?4)))
         RETURNING *`,
      )
      .bind(nowMs, tgMessageId, expectedRevision, CLAIM_MS)
      .first<BusyDraftRow>();
  }
  return db
    .prepare(
      `UPDATE busy_drafts
          SET step = 'saving', claimed_at = ?1
        WHERE tg_message_id = ?2
          AND expires_at > ?1
          AND (step = 'review' OR (step = 'saving' AND (claimed_at IS NULL OR claimed_at <= ?1 - ?3)))
       RETURNING *`,
    )
    .bind(nowMs, tgMessageId, CLAIM_MS)
    .first<BusyDraftRow>();
}

/** Transitions a claimed `saving` draft directly to `cancelled` under its exact `claimed_at` token. */
export async function cancelClaimedBusyDraft(db: D1Database, tgMessageId: number, expectedClaimedAt: number): Promise<void> {
  await db
    .prepare(
      `UPDATE busy_drafts
          SET step = 'cancelled', claimed_at = NULL
        WHERE tg_message_id = ?1 AND step = 'saving' AND claimed_at = ?2`,
    )
    .bind(tgMessageId, expectedClaimedAt)
    .run();
}

/** Rotates `op_public_id` on a `saving` draft after confirmed compensation DELETE so retrying never reuses a deleted Google event ID. */
export async function rotateBusyDraftOpPublicId(
  db: D1Database,
  tgMessageId: number,
  newOpPublicId: string,
): Promise<void> {
  await db
    .prepare(`UPDATE busy_drafts SET op_public_id = ?1 WHERE tg_message_id = ?2 AND step = 'saving'`)
    .bind(newOpPublicId, tgMessageId)
    .run();
}

/** Releases a `saving` draft back to `review` under its exact `claimed_at` token, preserving content `revision` & `op_public_id`. */
export async function releaseBusyDraftSaving(db: D1Database, tgMessageId: number, expectedClaimedAt: number): Promise<void> {
  await db
    .prepare(
      `UPDATE busy_drafts
          SET step = 'review', claimed_at = NULL
        WHERE tg_message_id = ?1 AND step = 'saving' AND claimed_at = ?2`,
    )
    .bind(tgMessageId, expectedClaimedAt)
    .run();
}

/** Marks a picker draft permanently `saved` (prevents stale callback resurrection). */
export async function markBusyDraftSaved(db: D1Database, tgMessageId: number): Promise<void> {
  await db
    .prepare(`UPDATE busy_drafts SET step = 'saved', claimed_at = NULL WHERE tg_message_id = ?1`)
    .bind(tgMessageId)
    .run();
}

/**
 * Atomically claims a picker message into the exclusive `cancelling` step before external Google cleanup so
 * concurrent Save / Reply cannot enter `saving` while cancellation is in progress. Inserts a `cancelling` row if
 * no draft existed yet (e.g. Cancel pressed on Step 1–3). Returns null if already `saving`, live `cancelling`, `saved`, or `cancelled`.
 */
export function claimBusyDraftCancel(
  db: D1Database,
  tgMessageId: number,
  nowMs: number,
  ttlMs: number,
): Promise<BusyDraftRow | null> {
  return db
    .prepare(
      `INSERT INTO busy_drafts
         (tg_message_id, step, revision, claimed_at, last_callback_id, op_public_id, host_date, start_min, end_min, start_utc, end_utc,
          created_at, expires_at)
       VALUES (?1, 'cancelling', 1, ?2, NULL, 'cancelled', '1970-01-01', 0, 60, ?2, ?3, ?2, ?4)
       ON CONFLICT(tg_message_id) DO UPDATE SET
         step = 'cancelling',
         claimed_at = ?2,
         expires_at = CASE WHEN excluded.expires_at > busy_drafts.expires_at THEN excluded.expires_at ELSE busy_drafts.expires_at END
       WHERE busy_drafts.step NOT IN ('saving', 'cancelling', 'saved', 'cancelled')
          OR (busy_drafts.step IN ('saving', 'cancelling') AND (busy_drafts.claimed_at IS NULL OR busy_drafts.claimed_at <= ?2 - ?5))
       RETURNING *`,
    )
    .bind(tgMessageId, nowMs, nowMs + 60 * MINUTE_MS, nowMs + ttlMs, CLAIM_MS)
    .first<BusyDraftRow>();
}

/** Releases a `cancelling` draft back to `review` when Google ownership verification/deletion fails before confirmation. */
export async function releaseBusyDraftCancel(db: D1Database, tgMessageId: number, expectedClaimedAt: number): Promise<void> {
  await db
    .prepare(
      `UPDATE busy_drafts
          SET step = 'review', claimed_at = NULL
        WHERE tg_message_id = ?1 AND step = 'cancelling' AND claimed_at = ?2`,
    )
    .bind(tgMessageId, expectedClaimedAt)
    .run();
}

/** Finalizes a `cancelling` draft as permanently `cancelled` under its exact `claimed_at` token. */
export async function finishBusyDraftCancel(
  db: D1Database,
  tgMessageId: number,
  expectedClaimedAt: number,
  nowMs: number,
  ttlMs: number,
): Promise<boolean> {
  const row = await db
    .prepare(
      `UPDATE busy_drafts
          SET step = 'cancelled',
              claimed_at = NULL,
              expires_at = CASE WHEN ?3 > expires_at THEN ?3 ELSE expires_at END
        WHERE tg_message_id = ?1 AND step = 'cancelling' AND claimed_at = ?2
       RETURNING tg_message_id`,
    )
    .bind(tgMessageId, expectedClaimedAt, nowMs + ttlMs)
    .first<{ tg_message_id: number }>();
  return row !== null;
}

/**
 * Marks a picker message `cancelled` (inserting a tombstone row if no draft existed yet) so stale callbacks
 * can never reopen a cancelled picker. Returns false if the picker is already `saving`, `cancelling`, or `saved`.
 */
export async function markBusyDraftCancelled(db: D1Database, tgMessageId: number, nowMs: number, ttlMs: number): Promise<boolean> {
  const row = await db
    .prepare(
      `INSERT INTO busy_drafts
         (tg_message_id, step, revision, claimed_at, last_callback_id, op_public_id, host_date, start_min, end_min, start_utc, end_utc,
          created_at, expires_at)
       VALUES (?1, 'cancelled', 1, NULL, NULL, 'cancelled', '1970-01-01', 0, 60, ?2, ?3, ?2, ?4)
       ON CONFLICT(tg_message_id) DO UPDATE SET
         step = 'cancelled',
         claimed_at = NULL,
         revision = busy_drafts.revision + 1,
         expires_at = CASE WHEN excluded.expires_at > busy_drafts.expires_at THEN excluded.expires_at ELSE busy_drafts.expires_at END
       WHERE busy_drafts.step NOT IN ('saving', 'cancelling', 'saved')
       RETURNING tg_message_id`,
    )
    .bind(tgMessageId, nowMs, nowMs + 60 * MINUTE_MS, nowMs + ttlMs)
    .first<{ tg_message_id: number }>();
  return row !== null;
}

/** Marks an existing picker draft `cancelled` when its reservation was cancelled via reservation-level `b:retx:`. */
export async function markBusyDraftCancelledByReservation(db: D1Database, tgMessageId: number): Promise<void> {
  await db
    .prepare(`UPDATE busy_drafts SET step = 'cancelled', claimed_at = NULL WHERE tg_message_id = ?1 AND step != 'saved'`)
    .bind(tgMessageId)
    .run();
}

/** Deletes a `/busy` draft row directly (used for expired draft cleanup). */
export async function deleteBusyDraft(db: D1Database, tgMessageId: number): Promise<void> {
  await db.prepare('DELETE FROM busy_drafts WHERE tg_message_id = ?').bind(tgMessageId).run();
}

/** Cron step (d) (DD-45): deletes at most `limit` expired `/busy` picker drafts and closes their picker ops. */
export async function pruneExpiredBusyDrafts(db: D1Database, nowMs: number, limit: number): Promise<number> {
  if (!Number.isInteger(limit) || limit <= 0) return 0;
  const { results } = await db
    .prepare(
      `DELETE FROM busy_drafts
        WHERE tg_message_id IN (
          SELECT tg_message_id FROM busy_drafts WHERE expires_at <= ?1 ORDER BY expires_at LIMIT ?2
        )
       RETURNING tg_message_id, op_id`,
    )
    .bind(nowMs, limit)
    .all<{ tg_message_id: number; op_id: string }>();
  const opIds = [...new Set(results.map((r) => r.op_id).filter(Boolean))];
  if (opIds.length > 0) {
    await db.batch(
      opIds.map((opId) =>
        db
          .prepare(
            `UPDATE busy_picker_ops
                SET status = 'expired', closed_at = COALESCE(closed_at, ?1)
              WHERE op_id = ?2 AND status = 'open'`,
          )
          .bind(nowMs, opId),
      ),
    );
  }
  await db
    .prepare(
      `UPDATE busy_picker_ops
          SET status = 'expired', closed_at = COALESCE(closed_at, ?1)
        WHERE op_id IN (
          SELECT op_id FROM busy_picker_ops WHERE status = 'open' AND expires_at <= ?1 ORDER BY expires_at LIMIT ?2
        )`,
    )
    .bind(nowMs, limit)
    .run();
  return results.length;
}

/**
 * Cron step (d) (DD-40, DD-45): deletes at most `limit` old `busy_blocks` rows (plus stale `busy_command_dedup`
 * and closed `busy_picker_ops` entries) past `cutoffMs`. Includes finished unleased `creating`/`cancelling`/`removing`
 * and `cancelled` rows past 90 days so private titles are not retained indefinitely, while NEVER deleting ongoing
 * rules (`recurrence_end_utc IS NULL` unless already `removed`/`cancelled`) or live-leased rows.
 */
export async function pruneOldBusyBlocks(
  db: D1Database,
  cutoffMs: number,
  limit: number,
  nowMs: number = cutoffMs + 90 * 24 * 60 * MINUTE_MS,
): Promise<number> {
  if (!Number.isInteger(limit) || limit <= 0) return 0;
  const staleLeaseCutoff = nowMs - CLAIM_MS;
  const { results } = await db
    .prepare(
      `DELETE FROM busy_blocks
        WHERE id IN (
          SELECT id FROM busy_blocks
           WHERE (status IN ('removed', 'cancelled') AND removed_at IS NOT NULL AND removed_at < ?1)
              OR (status = 'active' AND removed_at IS NULL AND recurrence_end_utc IS NOT NULL AND recurrence_end_utc < ?1)
              OR (status IN ('creating', 'cancelling', 'removing') AND (claimed_at IS NULL OR claimed_at <= ?2) AND recurrence_end_utc IS NOT NULL AND recurrence_end_utc < ?1)
           ORDER BY id
           LIMIT ?3
        )
       RETURNING id`,
    )
    .bind(cutoffMs, staleLeaseCutoff, limit)
    .all<{ id: number }>();
  await db
    .prepare(
      `DELETE FROM busy_command_dedup
        WHERE dedup_key IN (
          SELECT d.dedup_key FROM busy_command_dedup d
           WHERE d.created_at < ?1
             AND NOT EXISTS (
               SELECT 1 FROM busy_blocks b
                WHERE b.public_id = d.public_id AND b.status IN ('creating', 'cancelling')
             )
           ORDER BY d.created_at
           LIMIT ?2
        )`,
    )
    .bind(cutoffMs, limit)
    .run();
  await db
    .prepare(
      `DELETE FROM busy_picker_ops
        WHERE op_id IN (
          SELECT op_id FROM busy_picker_ops
           WHERE status != 'open' AND COALESCE(closed_at, expires_at) < ?1
           ORDER BY expires_at
           LIMIT ?2
        )`,
    )
    .bind(cutoffMs, limit)
    .run();
  return results.length;
}

// ---- Host Cancel ephemeral drafts & link picker idempotency (migration 0008, DD-46, Phase 7) ----

export const HOST_CANCEL_DRAFT_TTL_MS = 15 * MINUTE_MS;

export interface HostCancelDraftRow {
  tg_message_id: number;
  booking_public_id: string;
  expected_reschedule_count: number;
  source_view: 'card' | 'upcoming';
  claimed_at: number | null;
  created_at: number;
  expires_at: number;
}

/**
 * Inserts or replaces the active Host Cancel confirmation prompt bound to `tg_message_id`, refusing to overwrite
 * a draft that is currently under a live cancellation lease (`claimed_at > nowMs - CLAIM_MS`).
 * Returns true if written, false if another cancellation on that message is actively in flight.
 */
export async function upsertHostCancelDraft(
  db: D1Database,
  draft: Omit<HostCancelDraftRow, 'claimed_at'> & { claimed_at?: number | null },
  nowMs: number = draft.created_at,
): Promise<boolean> {
  const row = await db
    .prepare(
      `INSERT INTO host_cancel_drafts
         (tg_message_id, booking_public_id, expected_reschedule_count, source_view, claimed_at, created_at, expires_at)
       VALUES (?1, ?2, ?3, ?4, NULL, ?5, ?6)
       ON CONFLICT(tg_message_id) DO UPDATE SET
         booking_public_id = excluded.booking_public_id,
         expected_reschedule_count = excluded.expected_reschedule_count,
         source_view = excluded.source_view,
         claimed_at = NULL,
         created_at = excluded.created_at,
         expires_at = excluded.expires_at
       WHERE host_cancel_drafts.claimed_at IS NULL OR host_cancel_drafts.claimed_at <= ?7
       RETURNING tg_message_id`,
    )
    .bind(
      draft.tg_message_id,
      draft.booking_public_id,
      draft.expected_reschedule_count,
      draft.source_view,
      draft.created_at,
      draft.expires_at,
      nowMs - CLAIM_MS,
    )
    .first<{ tg_message_id: number }>();
  return row !== null;
}

/** Reads the Host Cancel confirmation draft attached to a Telegram message, or null. */
export const hostCancelDraftByMessage = (db: D1Database, messageId: number) =>
  db.prepare('SELECT * FROM host_cancel_drafts WHERE tg_message_id = ?1').bind(messageId).first<HostCancelDraftRow>();

/**
 * Atomically leases an unexpired Host Cancel confirmation draft without deleting it so transient Google or D1
 * failures after Google deletion remain recoverable until D1 finalization succeeds (DD-46).
 */
export const claimHostCancelDraft = (
  db: D1Database,
  messageId: number,
  nowMs: number,
  expectedPublicId: string,
  expectedRescheduleCount?: number,
) =>
  db
    .prepare(
      `UPDATE host_cancel_drafts
          SET claimed_at = ?1
        WHERE tg_message_id = ?2
          AND booking_public_id = ?3
          AND (?4 IS NULL OR expected_reschedule_count = ?4)
          AND expires_at > ?1
          AND (claimed_at IS NULL OR claimed_at <= ?1 - ?5)
       RETURNING *`,
    )
    .bind(nowMs, messageId, expectedPublicId, expectedRescheduleCount ?? null, CLAIM_MS)
    .first<HostCancelDraftRow>();

/** Releases a Host Cancel lease after a transient Google or D1 failure and refreshes TTL so immediate retries succeed. */
export async function releaseHostCancelDraftClaim(
  db: D1Database,
  messageId: number,
  claimedAt: number,
  minExpiresAt: number,
): Promise<void> {
  await db
    .prepare(
      `UPDATE host_cancel_drafts
          SET claimed_at = NULL,
              expires_at = MAX(expires_at, ?3)
        WHERE tg_message_id = ?1 AND claimed_at = ?2`,
    )
    .bind(messageId, claimedAt, minExpiresAt)
    .run();
}

/** Deletes a leased Host Cancel confirmation draft once the cancellation reached a terminal DB state. */
export async function finishHostCancelDraft(
  db: D1Database,
  messageId: number,
  claimedAt: number,
): Promise<void> {
  await db
    .prepare('DELETE FROM host_cancel_drafts WHERE tg_message_id = ?1 AND claimed_at = ?2')
    .bind(messageId, claimedAt)
    .run();
}

/** Deletes an unleased Host Cancel confirmation draft when leaving the prompt (e.g. Back or expired cleanup). */
export async function deleteHostCancelDraft(
  db: D1Database,
  messageId: number,
  expectedPublicId?: string,
  nowMs: number = Date.now(),
): Promise<boolean> {
  const row = await db
    .prepare(
      `DELETE FROM host_cancel_drafts
        WHERE tg_message_id = ?1
          AND (?2 IS NULL OR booking_public_id = ?2)
          AND (claimed_at IS NULL OR claimed_at <= ?3)
       RETURNING tg_message_id`,
    )
    .bind(messageId, expectedPublicId ?? null, nowMs - CLAIM_MS)
    .first<{ tg_message_id: number }>();
  return row !== null;
}

/** Cron step (d) (DD-46): deletes at most `limit` expired, unleased `host_cancel_drafts` rows. */
export async function pruneExpiredHostCancelDrafts(db: D1Database, nowMs: number, limit: number): Promise<number> {
  if (!Number.isInteger(limit) || limit <= 0) return 0;
  const { results } = await db
    .prepare(
      `DELETE FROM host_cancel_drafts
        WHERE tg_message_id IN (
          SELECT tg_message_id FROM host_cancel_drafts
           WHERE expires_at <= ?1
             AND (claimed_at IS NULL OR claimed_at <= ?2)
           ORDER BY expires_at
           LIMIT ?3
        )
       RETURNING tg_message_id`,
    )
    .bind(nowMs, nowMs - CLAIM_MS, limit)
    .all<{ tg_message_id: number }>();
  return results.length;
}

/**
 * Atomically creates at most one invite link per `/link` picker message (`tg_message_id`).
 * Duplicate or parallel callback deliveries return the existing `InviteLinkRow` with `created: false`.
 */
export async function claimOrCreatePickerInviteLink(
  db: D1Database,
  messageId: number,
  input: {
    code: string;
    type: InviteCallMinutes;
    label: string;
    autoApprove: boolean;
    ignoreNotice: boolean;
    createdAt: number;
    expiresAt: number;
  },
): Promise<{ link: InviteLinkRow; created: boolean }> {
  const [, , selectRes] = await db.batch([
    db
      .prepare('INSERT OR IGNORE INTO link_picker_uses (tg_message_id, invite_code, created_at) VALUES (?1, ?2, ?3)')
      .bind(messageId, input.code, input.createdAt),
    db
      .prepare(
        `INSERT INTO invite_links
           (code, type, label, auto_approve, ignore_notice, custom_windows_json, max_uses, uses_count, expires_at, created_at, revoked_at)
         SELECT ?2, ?4, ?5, ?6, ?7, NULL, 1, 0, ?8, ?3, NULL
          WHERE EXISTS (SELECT 1 FROM link_picker_uses WHERE tg_message_id = ?1 AND invite_code = ?2)`,
      )
      .bind(
        messageId,
        input.code,
        input.createdAt,
        input.type,
        input.label,
        input.autoApprove ? 1 : 0,
        input.ignoreNotice ? 1 : 0,
        input.expiresAt,
      ),
    db
      .prepare(
        `SELECT il.*
           FROM link_picker_uses lp
           JOIN invite_links il ON il.code = lp.invite_code
          WHERE lp.tg_message_id = ?1`,
      )
      .bind(messageId),
  ]);
  const link = (selectRes.results as InviteLinkRow[] | undefined)?.[0];
  if (!link) throw new Error('Failed to create or load picker invite link');
  return { link, created: link.code === input.code };
}

/** Cron step (d) (DD-40, DD-46): prunes old `link_picker_uses` rows past the retention cutoff. */
export async function pruneOldLinkPickerUses(db: D1Database, cutoffMs: number, limit: number): Promise<number> {
  if (!Number.isInteger(limit) || limit <= 0) return 0;
  const { results } = await db
    .prepare(
      `DELETE FROM link_picker_uses
        WHERE tg_message_id IN (
          SELECT tg_message_id FROM link_picker_uses WHERE created_at < ?1 ORDER BY created_at LIMIT ?2
        )
       RETURNING tg_message_id`,
    )
    .bind(cutoffMs, limit)
    .all<{ tg_message_id: number }>();
  return results.length;
}

// ---- Repeat-guest context, booking stats & Hub counters (v2.3.0) ----

export interface GuestHistorySummary {
  pastConfirmedCount: number;
  lastConfirmedStartUtc: number | null;
}

/**
 * Counts completed past confirmed bookings (`end_utc <= nowMs`) for `guestEmail` (excluding `excludePublicId` when
 * given) using `idx_bookings_email_status`. Never throws — returns zero counts on error so request cards never fail.
 */
export async function guestPastBookingSummary(
  db: D1Database,
  guestEmail: string,
  excludePublicId?: string,
  nowMs: number = Date.now(),
): Promise<GuestHistorySummary> {
  try {
    const row = await db
      .prepare(
        `SELECT COUNT(*) AS cnt, MAX(start_utc) AS last_start
           FROM bookings
          WHERE guest_email = ?1
            AND status = 'confirmed'
            AND end_utc <= ?2
            AND (?3 IS NULL OR public_id <> ?3)`,
      )
      .bind(guestEmail, nowMs, excludePublicId ?? null)
      .first<{ cnt: number | null; last_start: number | null }>();
    const pastConfirmedCount = Number(row?.cnt ?? 0);
    const lastConfirmedStartUtc =
      pastConfirmedCount > 0 && typeof row?.last_start === 'number' ? row.last_start : null;
    return { pastConfirmedCount, lastConfirmedStartUtc };
  } catch {
    return { pastConfirmedCount: 0, lastConfirmedStartUtc: null };
  }
}

export interface BookingStatsSummary {
  days: number;
  total: number;
  pending: number;
  confirmed: number;
  declined: number;
  expired: number;
  cancelled: number;
  rescheduled: number;
  viaInvite: number;
  byType: Record<number, number>;
}

/** Aggregates booking volume and outcome ratios created since `sinceMs` from D1 (`bookings`). */
export async function bookingStatsSince(db: D1Database, sinceMs: number, days: number): Promise<BookingStatsSummary> {
  const [agg, types] = await Promise.all([
    db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
           SUM(CASE WHEN status = 'confirmed' THEN 1 ELSE 0 END) AS confirmed,
           SUM(CASE WHEN status = 'declined' THEN 1 ELSE 0 END) AS declined,
           SUM(CASE WHEN status = 'expired' THEN 1 ELSE 0 END) AS expired,
           SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled,
           SUM(CASE WHEN reschedule_count > 0 THEN 1 ELSE 0 END) AS rescheduled,
           SUM(CASE WHEN invite_link_id IS NOT NULL THEN 1 ELSE 0 END) AS via_invite
         FROM bookings
        WHERE created_at >= ?1`,
      )
      .bind(sinceMs)
      .first<{
        total: number | null;
        pending: number | null;
        confirmed: number | null;
        declined: number | null;
        expired: number | null;
        cancelled: number | null;
        rescheduled: number | null;
        via_invite: number | null;
      }>(),
    db
      .prepare(
        `SELECT type, COUNT(*) AS cnt
           FROM bookings
          WHERE created_at >= ?1 AND status = 'confirmed'
          GROUP BY type
          ORDER BY type ASC`,
      )
      .bind(sinceMs)
      .all<{ type: number; cnt: number }>(),
  ]);
  const byType: Record<number, number> = {};
  for (const r of types.results) byType[r.type] = Number(r.cnt ?? 0);
  return {
    days,
    total: Number(agg?.total ?? 0),
    pending: Number(agg?.pending ?? 0),
    confirmed: Number(agg?.confirmed ?? 0),
    declined: Number(agg?.declined ?? 0),
    expired: Number(agg?.expired ?? 0),
    cancelled: Number(agg?.cancelled ?? 0),
    rescheduled: Number(agg?.rescheduled ?? 0),
    viaInvite: Number(agg?.via_invite ?? 0),
    byType,
  };
}

/** Counts active (unrevoked, unexpired, unused) invite links for the Hub overview. Never throws. */
export async function activeInviteLinkCount(db: D1Database, nowMs: number): Promise<number> {
  try {
    const row = await db
      .prepare(
        `SELECT COUNT(*) AS cnt
           FROM invite_links
          WHERE revoked_at IS NULL AND expires_at > ?1 AND uses_count < max_uses`,
      )
      .bind(nowMs)
      .first<{ cnt: number | null }>();
    return Number(row?.cnt ?? 0);
  } catch {
    return 0;
  }
}
