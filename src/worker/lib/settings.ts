// The owner's settings, D1 table `settings` (migration 0002, DD-31). One key so far: `notice_hours`, the minimum
// booking notice. Written only from the owner's Telegram chat (routes/telegram.ts); read by the slots and booking routes.
import { DEFAULT_NOTICE_HOURS, isNoticeHours, NOTICE_HOURS_CHOICES, type NoticeHours } from '../../data/meet';
import { errorName } from './security';

const NOTICE_KEY = 'notice_hours';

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
  await db
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .bind(NOTICE_KEY, String(hours), nowMs)
    .run();
}
