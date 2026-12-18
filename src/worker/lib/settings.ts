// Host settings and per-date overrides in D1 (`settings` from migration 0002; `date_overrides` from migration 0003).
// Written only from the owner's Telegram chat (`routes/telegram.ts`); read by slots, bookings and Telegram commands.
// Every read fails closed to defaults if a table is missing or D1 errors, logging error class only.
import {
  DAILY_CAP_CALLS,
  DAILY_CAP_CHOICES,
  DEFAULT_NOTICE_HOURS,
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
import { isRealDate } from './time';

const NOTICE_KEY = 'notice_hours';
const PAUSED_KEY = 'bookings_paused';
const PAUSE_MESSAGE_KEY = 'pause_message';
const DAILY_CAP_KEY = 'daily_cap';

const STRICT_INT_RE = /^\d+$/;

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
 * value and a D1 error (including no table before migration 0002 is applied) all fall back to default. Never throws.
 */
export async function getNoticeHours(db: D1Database): Promise<NoticeHours> {
  try {
    const row = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(NOTICE_KEY).first<{ value: string }>();
    const hours = Number(row?.value);
    return isNoticeHours(hours) ? hours : DEFAULT_NOTICE_HOURS;
  } catch (error) {
    console.error(`settings: notice read failed (${errorName(error)})`);
    return DEFAULT_NOTICE_HOURS;
  }
}

/** Stores the notice as one row (insert, or update in place). Anything outside NOTICE_HOURS_CHOICES throws, unwritten. */
export async function setNoticeHours(db: D1Database, hours: number, nowMs: number): Promise<void> {
  if (!isNoticeHours(hours)) throw new RangeError(`notice must be one of ${NOTICE_HOURS_CHOICES.join(', ')} hours`);
  await db.prepare(UPSERT_SETTING_SQL).bind(NOTICE_KEY, String(hours), nowMs).run();
}

/**
 * Reads all host settings in one SELECT (`notice_hours`, `bookings_paused`, `pause_message`, `daily_cap`).
 * Invalid or missing values and any D1 error fall back to DEFAULT_HOST_SETTINGS. Never throws.
 */
export async function getHostSettings(db: D1Database): Promise<HostSettings> {
  try {
    const { results } = await db
      .prepare('SELECT key, value FROM settings WHERE key IN (?1, ?2, ?3, ?4)')
      .bind(NOTICE_KEY, PAUSED_KEY, PAUSE_MESSAGE_KEY, DAILY_CAP_KEY)
      .all<{ key: string; value: string }>();
    const map = new Map(results.map((r) => [r.key, r.value]));

    const rawNotice = map.get(NOTICE_KEY) ?? '';
    const parsedNotice = STRICT_INT_RE.test(rawNotice) ? Number(rawNotice) : NaN;
    const noticeHours: NoticeHours = isNoticeHours(parsedNotice) ? parsedNotice : DEFAULT_NOTICE_HOURS;

    const paused = map.get(PAUSED_KEY) === '1';
    const rawMsg = map.get(PAUSE_MESSAGE_KEY) ?? '';
    const pauseMessage = paused ? cleanPauseMessage(rawMsg).slice(0, PAUSE_MESSAGE_MAX) : '';

    const rawCap = map.get(DAILY_CAP_KEY) ?? '';
    const parsedCap = STRICT_INT_RE.test(rawCap) ? Number(rawCap) : NaN;
    const dailyCap: DailyCap = isDailyCap(parsedCap) ? parsedCap : DAILY_CAP_CALLS;

    return { noticeHours, paused, pauseMessage, dailyCap };
  } catch (error) {
    console.error(`settings: read failed (${errorName(error)})`);
    return { ...DEFAULT_HOST_SETTINGS };
  }
}

/** Atomically updates `bookings_paused` and `pause_message`. Rejects pause messages over PAUSE_MESSAGE_MAX chars. */
export async function setBookingsPaused(db: D1Database, paused: boolean, message: string, nowMs: number): Promise<void> {
  const cleaned = paused ? cleanPauseMessage(message) : '';
  if (cleaned.length > PAUSE_MESSAGE_MAX) {
    throw new RangeError(`pause message must be at most ${PAUSE_MESSAGE_MAX} characters`);
  }
  await db.batch([
    db.prepare(UPSERT_SETTING_SQL).bind(PAUSED_KEY, paused ? '1' : '0', nowMs),
    db.prepare(UPSERT_SETTING_SQL).bind(PAUSE_MESSAGE_KEY, cleaned, nowMs),
  ]);
}

/** Stores `daily_cap`. Anything outside DAILY_CAP_CHOICES throws RangeError, unwritten. */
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
