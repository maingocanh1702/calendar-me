// The owner's settings and per-date overrides in D1 (`settings` from migration 0002, DD-31; `date_overrides` from
// migration 0003, Phase 2). Written only from the owner's Telegram chat (routes/telegram.ts); read by slots, bookings
// and Telegram commands. Every read fails closed to defaults if a table is missing or D1 errors, logging class only.
import {
  DAILY_CAP_CALLS,
  DAILY_CAP_CHOICES,
  DEFAULT_DIGEST_HOUR,
  DEFAULT_NOTICE_HOURS,
  DEFAULT_QUIET_END_MIN,
  DEFAULT_QUIET_START_MIN,
  HOST_TIME_ZONE,
  isDailyCap,
  isNoticeHours,
  normalizeWindows,
  NOTICE_HOURS_CHOICES,
  PAUSE_MESSAGE_MAX,
  type DailyCap,
  type DateOverride,
  type NoticeHours,
  type TimeWindow,
} from '../../data/meet';
import { clean, errorName } from './security';
import { formatInZone, isRealDate } from './time';

const NOTICE_KEY = 'notice_hours';
const PAUSED_KEY = 'bookings_paused';
const PAUSE_MESSAGE_KEY = 'pause_message';
const PAUSE_UNTIL_KEY = 'pause_until_utc';
const DAILY_CAP_KEY = 'daily_cap';
const DIGEST_ENABLED_KEY = 'digest_enabled';
const DIGEST_HOUR_KEY = 'digest_hour';
const DIGEST_LAST_SENT_KEY = 'digest_last_sent_date';
const QUIET_ENABLED_KEY = 'quiet_hours_enabled';
const QUIET_START_KEY = 'quiet_start_min';
const QUIET_END_KEY = 'quiet_end_min';
const PINNED_STATUS_MSG_KEY = 'pinned_status_msg_id';
const LAST_CRON_OK_KEY = 'last_cron_ok_at';
const GCAL_ALERT_LAST_SENT_KEY = 'gcal_alert_last_sent_at';
const GCAL_ALERT_ACTIVE_KEY = 'gcal_alert_active';
const GCAL_CONSEC_FAILS_KEY = 'gcal_consec_fails';

const STRICT_CAP_RE = /^[1-6]$/;
const STRICT_NOTICE_RE = /^\d+$/;
const STRICT_HOUR_RE = /^(?:[0-9]|1[0-9]|2[0-3])$/;
const STRICT_POS_INT_RE = /^[1-9]\d*$/;
const STRICT_MIN_OF_DAY_RE = /^\d{1,4}$/;

const UPSERT_SETTING_SQL = `INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3)
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`;

export interface HostSettings {
  noticeHours: NoticeHours;
  paused: boolean;
  pauseMessage: string;
  dailyCap: DailyCap;
}

export const DEFAULT_HOST_SETTINGS: Readonly<HostSettings> = {
  noticeHours: DEFAULT_NOTICE_HOURS,
  paused: false,
  pauseMessage: '',
  dailyCap: DAILY_CAP_CALLS,
};

const cleanPauseMessage = (raw: string) => clean(raw).replace(/\s+/g, ' ').trim();

/**
 * The stored notice when it parses to one of NOTICE_HOURS_CHOICES, else DEFAULT_NOTICE_HOURS: a missing row, a bad
 * value and a D1 error (including no table before migration 0002 is applied) all give 24. Never throws.
 */
export async function getNoticeHours(db: D1Database): Promise<NoticeHours> {
  try {
    const row = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(NOTICE_KEY).first<{ value: string }>();
    const hours = Number(row?.value);
    return isNoticeHours(hours) ? hours : DEFAULT_NOTICE_HOURS;
  } catch (error) {
    console.error(`settings: notice read failed (${errorName(error)})`); // the class only, as R6
    return DEFAULT_NOTICE_HOURS;
  }
}

/** Stores the notice as one row (insert, or update in place). Anything but one of the four values throws, unwritten. */
export async function setNoticeHours(db: D1Database, hours: number, nowMs: number): Promise<void> {
  if (!isNoticeHours(hours)) throw new RangeError(`notice must be one of ${NOTICE_HOURS_CHOICES.join(', ')} hours`);
  await db.prepare(UPSERT_SETTING_SQL).bind(NOTICE_KEY, String(hours), nowMs).run();
}

/**
 * Reads all host settings in one SELECT (`notice_hours`, `bookings_paused`, `pause_message`, `daily_cap`,
 * `pause_until_utc`). Expired timed pauses automatically resolve to `paused = false` even between cron ticks.
 * Invalid or missing values and any D1 error fall back to DEFAULT_HOST_SETTINGS. Never throws.
 */
export async function getHostSettings(db: D1Database, nowMs: number = Date.now()): Promise<HostSettings> {
  try {
    const { results } = await db
      .prepare('SELECT key, value FROM settings WHERE key IN (?1, ?2, ?3, ?4, ?5)')
      .bind(NOTICE_KEY, PAUSED_KEY, PAUSE_MESSAGE_KEY, DAILY_CAP_KEY, PAUSE_UNTIL_KEY)
      .all<{ key: string; value: string }>();
    const map = new Map(results.map((r) => [r.key, r.value]));

    const rawNotice = map.get(NOTICE_KEY) ?? '';
    const parsedNotice = STRICT_NOTICE_RE.test(rawNotice) ? Number(rawNotice) : NaN;
    const noticeHours: NoticeHours = isNoticeHours(parsedNotice) ? parsedNotice : DEFAULT_NOTICE_HOURS;

    const rawUntil = map.get(PAUSE_UNTIL_KEY) ?? '';
    const pauseUntil = STRICT_POS_INT_RE.test(rawUntil) ? Number(rawUntil) : null;
    const rawPaused = map.get(PAUSED_KEY) === '1';
    const paused = rawPaused && (pauseUntil === null || pauseUntil > nowMs);
    const rawMsg = map.get(PAUSE_MESSAGE_KEY) ?? '';
    const pauseMessage = paused ? cleanPauseMessage(rawMsg).slice(0, PAUSE_MESSAGE_MAX) : '';

    const rawCap = map.get(DAILY_CAP_KEY) ?? '';
    const parsedCap = STRICT_CAP_RE.test(rawCap) ? Number(rawCap) : NaN;
    const dailyCap: DailyCap = isDailyCap(parsedCap) ? parsedCap : DAILY_CAP_CALLS;

    return { noticeHours, paused, pauseMessage, dailyCap };
  } catch (error) {
    console.error(`settings: read failed (${errorName(error)})`);
    return { ...DEFAULT_HOST_SETTINGS };
  }
}

export interface BookingFlowSettings {
  host: HostSettings;
  quiet: QuietHoursSettings;
  pinnedMsgId: number | null;
}

/**
 * Single-SELECT snapshot of host settings, quiet hours, and pinned status bar ID for `POST /api/bookings` (DD-31 + DD-49),
 * preserving the invariant of one `settings` read per booking request while avoiding follow-up queries in `waitUntil`.
 */
export async function getBookingFlowSettings(db: D1Database, nowMs: number = Date.now()): Promise<BookingFlowSettings> {
  try {
    const { results } = await db
      .prepare('SELECT key, value FROM settings WHERE key IN (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)')
      .bind(
        NOTICE_KEY,
        PAUSED_KEY,
        PAUSE_MESSAGE_KEY,
        DAILY_CAP_KEY,
        PAUSE_UNTIL_KEY,
        QUIET_ENABLED_KEY,
        QUIET_START_KEY,
        QUIET_END_KEY,
        PINNED_STATUS_MSG_KEY,
      )
      .all<{ key: string; value: string }>();
    const map = new Map(results.map((r) => [r.key, r.value]));

    const rawNotice = map.get(NOTICE_KEY) ?? '';
    const parsedNotice = STRICT_NOTICE_RE.test(rawNotice) ? Number(rawNotice) : NaN;
    const noticeHours: NoticeHours = isNoticeHours(parsedNotice) ? parsedNotice : DEFAULT_NOTICE_HOURS;

    const rawUntil = map.get(PAUSE_UNTIL_KEY) ?? '';
    const pauseUntil = STRICT_POS_INT_RE.test(rawUntil) ? Number(rawUntil) : null;
    const rawPaused = map.get(PAUSED_KEY) === '1';
    const paused = rawPaused && (pauseUntil === null || pauseUntil > nowMs);
    const rawMsg = map.get(PAUSE_MESSAGE_KEY) ?? '';
    const pauseMessage = paused ? cleanPauseMessage(rawMsg).slice(0, PAUSE_MESSAGE_MAX) : '';

    const rawCap = map.get(DAILY_CAP_KEY) ?? '';
    const parsedCap = STRICT_CAP_RE.test(rawCap) ? Number(rawCap) : NaN;
    const dailyCap: DailyCap = isDailyCap(parsedCap) ? parsedCap : DAILY_CAP_CALLS;

    const quietEnabled = map.get(QUIET_ENABLED_KEY) === '1';
    const startMin = parseMinOfDay(map.get(QUIET_START_KEY), DEFAULT_QUIET_START_MIN);
    const endMin = parseMinOfDay(map.get(QUIET_END_KEY), DEFAULT_QUIET_END_MIN);
    const quiet: QuietHoursSettings =
      startMin === endMin
        ? { enabled: quietEnabled, startMin: DEFAULT_QUIET_START_MIN, endMin: DEFAULT_QUIET_END_MIN }
        : { enabled: quietEnabled, startMin, endMin };

    const rawPinned = map.get(PINNED_STATUS_MSG_KEY) ?? '';
    const parsedPinned = STRICT_POS_INT_RE.test(rawPinned) ? Number(rawPinned) : null;
    const pinnedMsgId = parsedPinned !== null && Number.isSafeInteger(parsedPinned) && parsedPinned > 0 ? parsedPinned : null;

    return { host: { noticeHours, paused, pauseMessage, dailyCap }, quiet, pinnedMsgId };
  } catch (error) {
    console.error(`settings: read failed (${errorName(error)})`);
    return { host: { ...DEFAULT_HOST_SETTINGS }, quiet: { ...DEFAULT_QUIET_HOURS }, pinnedMsgId: null };
  }
}

/** Atomically updates `bookings_paused`, `pause_message`, and optional `pause_until_utc`. Rejects messages over PAUSE_MESSAGE_MAX chars. */
export async function setBookingsPaused(
  db: D1Database,
  paused: boolean,
  message: string,
  nowMs: number,
  pauseUntilUtc: number | null = null,
): Promise<void> {
  const cleaned = paused ? cleanPauseMessage(message) : '';
  if (cleaned.length > PAUSE_MESSAGE_MAX) {
    throw new RangeError(`pause message must be at most ${PAUSE_MESSAGE_MAX} characters`);
  }
  const untilStr =
    paused && pauseUntilUtc !== null && Number.isSafeInteger(pauseUntilUtc) && pauseUntilUtc > nowMs
      ? String(pauseUntilUtc)
      : '';
  await db.batch([
    db.prepare(UPSERT_SETTING_SQL).bind(PAUSED_KEY, paused ? '1' : '0', nowMs),
    db.prepare(UPSERT_SETTING_SQL).bind(PAUSE_MESSAGE_KEY, cleaned, nowMs),
    db.prepare(UPSERT_SETTING_SQL).bind(PAUSE_UNTIL_KEY, untilStr, nowMs),
  ]);
}

/** Returns the active timed-pause end timestamp (unix ms) if currently paused with a future deadline, else null. Never throws. */
export async function getPauseUntilUtc(db: D1Database, nowMs: number = Date.now()): Promise<number | null> {
  try {
    const { results } = await db
      .prepare('SELECT key, value FROM settings WHERE key IN (?1, ?2)')
      .bind(PAUSED_KEY, PAUSE_UNTIL_KEY)
      .all<{ key: string; value: string }>();
    const map = new Map(results.map((r) => [r.key, r.value]));
    if (map.get(PAUSED_KEY) !== '1') return null;
    const raw = map.get(PAUSE_UNTIL_KEY) ?? '';
    if (!STRICT_POS_INT_RE.test(raw)) return null;
    const until = Number(raw);
    return Number.isSafeInteger(until) && until > nowMs ? until : null;
  } catch (error) {
    console.error(`settings: pause_until read failed (${errorName(error)})`);
    return null;
  }
}

/**
 * Atomically auto-resumes an expired timed pause (cron step a0, DD-49). Returns true only on the single run that
 * transitions `bookings_paused` from `'1'` to `'0'` when `pause_until_utc <= nowMs`.
 */
export async function autoResumeExpiredPause(db: D1Database, nowMs: number): Promise<boolean> {
  const resumed = await db
    .prepare(
      `UPDATE settings
          SET value = '0', updated_at = ?1
        WHERE key = ?2
          AND value = '1'
          AND EXISTS (
            SELECT 1 FROM settings
             WHERE key = ?3
               AND value GLOB '[0-9]*'
               AND CAST(value AS INTEGER) > 0
               AND CAST(value AS INTEGER) <= ?1
          )
       RETURNING value`,
    )
    .bind(nowMs, PAUSED_KEY, PAUSE_UNTIL_KEY)
    .first<{ value: string }>();
  if (!resumed) return false;
  await db.batch([
    db.prepare(UPSERT_SETTING_SQL).bind(PAUSE_MESSAGE_KEY, '', nowMs),
    db.prepare(UPSERT_SETTING_SQL).bind(PAUSE_UNTIL_KEY, '', nowMs),
  ]);
  return true;
}

/** Stores `daily_cap` (1..6). Anything outside DAILY_CAP_CHOICES throws RangeError, unwritten. */
export async function setDailyCap(db: D1Database, cap: number, nowMs: number): Promise<void> {
  if (!isDailyCap(cap)) throw new RangeError(`daily cap must be one of ${DAILY_CAP_CHOICES.join(', ')}`);
  await db.prepare(UPSERT_SETTING_SQL).bind(DAILY_CAP_KEY, String(cap), nowMs).run();
}

/** Parses `windows_json` (`[[startMin, endMin], ...]`) into validated, sorted TimeWindow[]; returns null if corrupt. */
export function parseWindowsJson(raw: string | null): TimeWindow[] | null {
  if (typeof raw !== 'string' || !raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  const windows: TimeWindow[] = [];
  for (const item of parsed) {
    if (!Array.isArray(item) || item.length !== 2) return null;
    const [startMin, endMin] = item as [unknown, unknown];
    if (typeof startMin !== 'number' || typeof endMin !== 'number') return null;
    windows.push({ startMin, endMin });
  }
  return normalizeWindows(windows);
}

/**
 * Reads `date_overrides` for host dates in [fromDate, toDate] inclusive.
 * Missing table (before migration 0003) or any D1 error returns `{}` and logs error class only. Never throws.
 */
export async function getDateOverrides(
  db: D1Database,
  fromDate: string,
  toDate: string,
): Promise<Record<string, DateOverride>> {
  if (!isRealDate(fromDate) || !isRealDate(toDate) || toDate < fromDate) return {};
  try {
    const { results } = await db
      .prepare('SELECT host_date, mode, windows_json FROM date_overrides WHERE host_date >= ?1 AND host_date <= ?2 ORDER BY host_date')
      .bind(fromDate, toDate)
      .all<{ host_date: string; mode: string; windows_json: string | null }>();
    const overrides: Record<string, DateOverride> = {};
    for (const row of results) {
      if (!isRealDate(row.host_date)) continue;
      if (row.mode === 'off') {
        overrides[row.host_date] = { mode: 'off' };
      } else if (row.mode === 'custom') {
        const windows = parseWindowsJson(row.windows_json);
        if (windows) overrides[row.host_date] = { mode: 'custom', windows };
      }
    }
    return overrides;
  } catch (error) {
    console.error(`settings: date_overrides read failed (${errorName(error)})`);
    return {};
  }
}

/** Marks a host date as off in `date_overrides`. Throws RangeError for invalid date strings. */
export async function setDateOff(db: D1Database, hostDate: string, nowMs: number): Promise<void> {
  if (!isRealDate(hostDate)) throw new RangeError('hostDate must be a real YYYY-MM-DD date');
  await db
    .prepare(
      `INSERT INTO date_overrides (host_date, mode, windows_json, updated_at) VALUES (?1, 'off', NULL, ?2)
       ON CONFLICT(host_date) DO UPDATE SET mode = 'off', windows_json = NULL, updated_at = excluded.updated_at`,
    )
    .bind(hostDate, nowMs)
    .run();
}

/** Sets custom host-time windows for a host date in `date_overrides`. Throws RangeError on invalid date or windows. */
export async function setDateHours(
  db: D1Database,
  hostDate: string,
  windows: readonly TimeWindow[],
  nowMs: number,
): Promise<void> {
  if (!isRealDate(hostDate)) throw new RangeError('hostDate must be a real YYYY-MM-DD date');
  const normalized = normalizeWindows(windows);
  if (!normalized) throw new RangeError('windows must be non-empty, non-overlapping :00/:30 intervals within 00:00..24:00');
  const windowsJson = JSON.stringify(normalized.map((w) => [w.startMin, w.endMin]));
  await db
    .prepare(
      `INSERT INTO date_overrides (host_date, mode, windows_json, updated_at) VALUES (?1, 'custom', ?2, ?3)
       ON CONFLICT(host_date) DO UPDATE SET mode = 'custom', windows_json = excluded.windows_json, updated_at = excluded.updated_at`,
    )
    .bind(hostDate, windowsJson, nowMs)
    .run();
}

/** Removes a date override, returning true when a row was deleted. Throws RangeError for invalid date strings. */
export async function clearDateOverride(db: D1Database, hostDate: string): Promise<boolean> {
  if (!isRealDate(hostDate)) throw new RangeError('hostDate must be a real YYYY-MM-DD date');
  const row = await db
    .prepare('DELETE FROM date_overrides WHERE host_date = ? RETURNING host_date')
    .bind(hostDate)
    .first<{ host_date: string }>();
  return row !== null;
}

// ---- Morning Agenda Digest settings (DD-47, Phase 8) ----

export interface DigestSettings {
  digestEnabled: boolean;
  digestHour: number;
  digestLastSentDate: string;
}

export const DEFAULT_DIGEST_SETTINGS: Readonly<DigestSettings> = {
  digestEnabled: true,
  digestHour: DEFAULT_DIGEST_HOUR,
  digestLastSentDate: '',
};

/**
 * Reads Morning Agenda digest preferences from `settings`, distinguishing a clean read (`ok: true`) from a D1 failure
 * (`ok: false`) so the cron can fail silent instead of sending a digest the owner disabled. Never throws.
 */
export async function readDigestSettings(db: D1Database): Promise<{ ok: boolean; settings: DigestSettings }> {
  try {
    const { results } = await db
      .prepare('SELECT key, value FROM settings WHERE key IN (?1, ?2, ?3)')
      .bind(DIGEST_ENABLED_KEY, DIGEST_HOUR_KEY, DIGEST_LAST_SENT_KEY)
      .all<{ key: string; value: string }>();
    const map = new Map(results.map((r) => [r.key, r.value]));

    const digestEnabled = map.get(DIGEST_ENABLED_KEY) !== '0';
    const rawHour = map.get(DIGEST_HOUR_KEY) ?? '';
    const digestHour = STRICT_HOUR_RE.test(rawHour) ? Number(rawHour) : DEFAULT_DIGEST_HOUR;
    const rawDate = map.get(DIGEST_LAST_SENT_KEY) ?? '';
    const digestLastSentDate = isRealDate(rawDate) ? rawDate : '';

    return { ok: true, settings: { digestEnabled, digestHour, digestLastSentDate } };
  } catch (error) {
    console.error(`settings: digest read failed (${errorName(error)})`);
    return { ok: false, settings: { ...DEFAULT_DIGEST_SETTINGS } };
  }
}

/**
 * Reads Morning Agenda digest preferences from `settings` (`digest_enabled`, `digest_hour`, `digest_last_sent_date`).
 * Fails closed to DEFAULT_DIGEST_SETTINGS (enabled = true, hour = 8, lastSentDate = '') on missing/invalid rows or D1 errors.
 */
export async function getDigestSettings(db: D1Database): Promise<DigestSettings> {
  return (await readDigestSettings(db)).settings;
}

/** Enables or disables the daily Morning Agenda digest in `settings`. */
export async function setDigestEnabled(db: D1Database, enabled: boolean, nowMs: number): Promise<void> {
  await db.prepare(UPSERT_SETTING_SQL).bind(DIGEST_ENABLED_KEY, enabled ? '1' : '0', nowMs).run();
}

/** Stores the host-local hour (integer 0..23) for the Morning Agenda digest. Throws RangeError otherwise. */
export async function setDigestHour(db: D1Database, hour: number, nowMs: number): Promise<void> {
  if (typeof hour !== 'number' || !Number.isInteger(hour) || hour < 0 || hour > 23) {
    throw new RangeError('digest hour must be an integer between 0 and 23');
  }
  await db.prepare(UPSERT_SETTING_SQL).bind(DIGEST_HOUR_KEY, String(hour), nowMs).run();
}

/**
 * Atomically claims today's Morning Agenda digest send (`digest_last_sent_date = hostToday`), simultaneously verifying
 * inside the same SQL statement that `digest_enabled` is not `'0'` and (when supplied) `digest_hour` still matches
 * `expectedHour` so a concurrent `/digest off` or `/digest <hour>` can never be overridden by an in-flight cron run.
 */
export async function claimMorningDigest(
  db: D1Database,
  hostToday: string,
  nowMs: number,
  expectedHour?: number,
): Promise<boolean> {
  if (!isRealDate(hostToday)) throw new RangeError('hostToday must be a real YYYY-MM-DD date');
  if (
    expectedHour !== undefined &&
    (typeof expectedHour !== 'number' || !Number.isInteger(expectedHour) || expectedHour < 0 || expectedHour > 23)
  ) {
    throw new RangeError('expectedHour must be an integer between 0 and 23');
  }
  const hourStr = expectedHour !== undefined ? String(expectedHour) : null;
  const row = await db
    .prepare(
      `INSERT INTO settings (key, value, updated_at)
       SELECT ?1, ?2, ?3
        WHERE NOT EXISTS (SELECT 1 FROM settings WHERE key = ?4 AND value = '0')
          AND (?5 IS NULL OR COALESCE((SELECT value FROM settings WHERE key = ?6), ?7) = ?5)
       ON CONFLICT(key) DO UPDATE
          SET value = excluded.value, updated_at = excluded.updated_at
        WHERE settings.value <> ?2
          AND NOT EXISTS (SELECT 1 FROM settings WHERE key = ?4 AND value = '0')
          AND (?5 IS NULL OR COALESCE((SELECT value FROM settings WHERE key = ?6), ?7) = ?5)
       RETURNING value`,
    )
    .bind(
      DIGEST_LAST_SENT_KEY,
      hostToday,
      nowMs,
      DIGEST_ENABLED_KEY,
      hourStr,
      DIGEST_HOUR_KEY,
      String(DEFAULT_DIGEST_HOUR),
    )
    .first<{ value: string }>();
  return row !== null;
}

// ---- Quiet Hours, Pinned Live Status Bar & Proactive Health Telemetry (DD-49) ----

export interface QuietHoursSettings {
  enabled: boolean;
  startMin: number;
  endMin: number;
}

export const DEFAULT_QUIET_HOURS: Readonly<QuietHoursSettings> = {
  enabled: false,
  startMin: DEFAULT_QUIET_START_MIN,
  endMin: DEFAULT_QUIET_END_MIN,
};

const parseMinOfDay = (raw: string | undefined, fallback: number): number => {
  if (!raw || !STRICT_MIN_OF_DAY_RE.test(raw)) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && n < 24 * 60 ? n : fallback;
};

/** Reads Quiet Hours preferences from `settings`. Fails closed to DEFAULT_QUIET_HOURS (disabled, 23:00–07:30). Never throws. */
export async function getQuietHoursSettings(db: D1Database): Promise<QuietHoursSettings> {
  try {
    const { results } = await db
      .prepare('SELECT key, value FROM settings WHERE key IN (?1, ?2, ?3)')
      .bind(QUIET_ENABLED_KEY, QUIET_START_KEY, QUIET_END_KEY)
      .all<{ key: string; value: string }>();
    const map = new Map(results.map((r) => [r.key, r.value]));
    const enabled = map.get(QUIET_ENABLED_KEY) === '1';
    const startMin = parseMinOfDay(map.get(QUIET_START_KEY), DEFAULT_QUIET_START_MIN);
    const endMin = parseMinOfDay(map.get(QUIET_END_KEY), DEFAULT_QUIET_END_MIN);
    if (startMin === endMin) return { enabled, startMin: DEFAULT_QUIET_START_MIN, endMin: DEFAULT_QUIET_END_MIN };
    return { enabled, startMin, endMin };
  } catch (error) {
    console.error(`settings: quiet hours read failed (${errorName(error)})`);
    return { ...DEFAULT_QUIET_HOURS };
  }
}

/** Enables or disables Quiet Hours in `settings`. */
export async function setQuietHoursEnabled(db: D1Database, enabled: boolean, nowMs: number): Promise<void> {
  await db.prepare(UPSERT_SETTING_SQL).bind(QUIET_ENABLED_KEY, enabled ? '1' : '0', nowMs).run();
}

/** Stores custom Quiet Hours start/end minutes (0..1439, startMin !== endMin) and enables Quiet Hours. */
export async function setQuietHoursWindow(db: D1Database, startMin: number, endMin: number, nowMs: number): Promise<void> {
  if (
    !Number.isInteger(startMin) ||
    !Number.isInteger(endMin) ||
    startMin < 0 ||
    startMin >= 24 * 60 ||
    endMin < 0 ||
    endMin >= 24 * 60 ||
    startMin === endMin
  ) {
    throw new RangeError('quiet hours startMin and endMin must be distinct integers in 0..1439');
  }
  await db.batch([
    db.prepare(UPSERT_SETTING_SQL).bind(QUIET_START_KEY, String(startMin), nowMs),
    db.prepare(UPSERT_SETTING_SQL).bind(QUIET_END_KEY, String(endMin), nowMs),
    db.prepare(UPSERT_SETTING_SQL).bind(QUIET_ENABLED_KEY, '1', nowMs),
  ]);
}

/** True when Quiet Hours is enabled and `nowMs` (in `HOST_TIME_ZONE`) falls inside `[startMin, endMin)` (handles overnight wrap). */
export function isInQuietHours(settings: QuietHoursSettings, nowMs: number): boolean {
  if (!settings.enabled || settings.startMin === settings.endMin) return false;
  const local = formatInZone(nowMs, HOST_TIME_ZONE);
  const mins = Number(local.slice(11, 13)) * 60 + Number(local.slice(14, 16));
  if (settings.startMin > settings.endMin) {
    return mins >= settings.startMin || mins < settings.endMin;
  }
  return mins >= settings.startMin && mins < settings.endMin;
}

/** Reads the pinned live status message ID stored in `settings`, or null if none. Never throws. */
export async function getPinnedStatusMessageId(db: D1Database): Promise<number | null> {
  try {
    const row = await db
      .prepare('SELECT value FROM settings WHERE key = ?')
      .bind(PINNED_STATUS_MSG_KEY)
      .first<{ value: string }>();
    if (!row?.value || !STRICT_POS_INT_RE.test(row.value)) return null;
    const id = Number(row.value);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  } catch (error) {
    console.error(`settings: pinned status read failed (${errorName(error)})`);
    return null;
  }
}

/** Stores or clears the pinned live status message ID in `settings`. */
export async function setPinnedStatusMessageId(db: D1Database, messageId: number | null, nowMs: number): Promise<void> {
  const val = messageId !== null && Number.isSafeInteger(messageId) && messageId > 0 ? String(messageId) : '';
  await db.prepare(UPSERT_SETTING_SQL).bind(PINNED_STATUS_MSG_KEY, val, nowMs).run();
}

export interface HealthTelemetry {
  lastCronOkAt: number | null;
  gcalAlertActive: boolean;
  gcalAlertLastSentAt: number | null;
}

/** Records the latest successful cron heartbeat timestamp in `settings`. Best effort. */
export async function recordCronSuccess(db: D1Database, nowMs: number): Promise<void> {
  await db.prepare(UPSERT_SETTING_SQL).bind(LAST_CRON_OK_KEY, String(nowMs), nowMs).run();
}

/** Reads cron & Google Calendar alert telemetry from `settings`. Never throws. */
export async function getHealthTelemetry(db: D1Database): Promise<HealthTelemetry> {
  try {
    const { results } = await db
      .prepare('SELECT key, value FROM settings WHERE key IN (?1, ?2, ?3)')
      .bind(LAST_CRON_OK_KEY, GCAL_ALERT_ACTIVE_KEY, GCAL_ALERT_LAST_SENT_KEY)
      .all<{ key: string; value: string }>();
    const map = new Map(results.map((r) => [r.key, r.value]));
    const parseTs = (k: string) => {
      const raw = map.get(k) ?? '';
      if (!STRICT_POS_INT_RE.test(raw)) return null;
      const n = Number(raw);
      return Number.isSafeInteger(n) ? n : null;
    };
    return {
      lastCronOkAt: parseTs(LAST_CRON_OK_KEY),
      gcalAlertActive: map.get(GCAL_ALERT_ACTIVE_KEY) === '1',
      gcalAlertLastSentAt: parseTs(GCAL_ALERT_LAST_SENT_KEY),
    };
  } catch (error) {
    console.error(`settings: health telemetry read failed (${errorName(error)})`);
    return { lastCronOkAt: null, gcalAlertActive: false, gcalAlertLastSentAt: null };
  }
}

/** Atomically claims a rate-limited Google Calendar outage alert send (cooldown deduplication, DD-49). */
export async function claimGcalAlertSend(db: D1Database, nowMs: number, cooldownMs: number): Promise<boolean> {
  const cutoff = Math.max(0, nowMs - cooldownMs);
  const row = await db
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3)
       ON CONFLICT(key) DO UPDATE
          SET value = excluded.value, updated_at = excluded.updated_at
        WHERE NOT (settings.value GLOB '[0-9]*' AND CAST(settings.value AS INTEGER) > ?4)
       RETURNING value`,
    )
    .bind(GCAL_ALERT_LAST_SENT_KEY, String(nowMs), nowMs, cutoff)
    .first<{ value: string }>();
  if (!row) return false;
  await db.prepare(UPSERT_SETTING_SQL).bind(GCAL_ALERT_ACTIVE_KEY, '1', nowMs).run();
  return true;
}

/** Increments the consecutive Google Calendar cron failure counter and returns the new streak count. */
export async function bumpGcalConsecFails(db: D1Database, nowMs: number): Promise<number> {
  const row = await db
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?1, '1', ?2)
       ON CONFLICT(key) DO UPDATE
          SET value = CAST(
                CASE WHEN settings.value GLOB '[0-9]*' THEN CAST(settings.value AS INTEGER) + 1 ELSE 1 END
                AS TEXT
              ),
              updated_at = excluded.updated_at
       RETURNING value`,
    )
    .bind(GCAL_CONSEC_FAILS_KEY, nowMs)
    .first<{ value: string }>();
  const n = Number(row?.value ?? '1');
  return Number.isInteger(n) && n > 0 ? n : 1;
}

/** Atomically clears any non-zero failure streak and an active Google Calendar alert flag on recovery; returns true only once when recovering from an alerted outage. */
export async function clearGcalAlertIfActive(db: D1Database, nowMs: number): Promise<boolean> {
  const [, alertRes] = await db.batch([
    db
      .prepare(`UPDATE settings SET value = '0', updated_at = ?1 WHERE key = ?2 AND value <> '0'`)
      .bind(nowMs, GCAL_CONSEC_FAILS_KEY),
    db
      .prepare(
        `UPDATE settings
            SET value = '0', updated_at = ?1
          WHERE key = ?2 AND value = '1'
         RETURNING value`,
      )
      .bind(nowMs, GCAL_ALERT_ACTIVE_KEY),
  ]);
  return (alertRes?.results?.length ?? 0) > 0;
}
