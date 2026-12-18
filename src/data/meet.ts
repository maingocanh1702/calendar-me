// Derived booking rules, host identity, call types, and languages from `src/config.ts`.
// Units are in the names: _MIN = minutes, _MS = milliseconds.
import { SITE_CONFIG, type LanguageOption } from '../config';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export const HOST = SITE_CONFIG.host;
export const PAGE_COPY = SITE_CONFIG.copy;

/** Host IANA time zone (e.g. 'UTC', 'America/New_York', 'Asia/Ho_Chi_Minh'). */
export const HOST_TIME_ZONE: string = SITE_CONFIG.host.timeZone;

/** Human-friendly host place or zone label shown next to host times. */
export const HOST_TIME_ZONE_LABEL: string = SITE_CONFIG.host.timeZoneLabel;

/** Open days as ISO weekdays, 1 = Monday … 7 = Sunday. */
export const OPEN_ISO_WEEKDAYS = SITE_CONFIG.schedule.openIsoWeekdays;

/** Open hours in host time, as minutes after midnight. A slot must end by OPEN_END_MIN. */
export const OPEN_START_MIN = SITE_CONFIG.schedule.openStartMin;
export const OPEN_END_MIN = SITE_CONFIG.schedule.openEndMin;

/** Call types. `minutes` is also the value stored in bookings.type. */
export const CALL_TYPES = SITE_CONFIG.callTypes;

/** Configured call languages. */
export const CALL_LANGUAGES: readonly LanguageOption[] = SITE_CONFIG.languages;
export const DEFAULT_LANGUAGE: string = SITE_CONFIG.languages[0].code;

/** True when `value` matches one of the configured call language codes. */
export const isCallLanguage = (value: unknown, languages: readonly LanguageOption[] = CALL_LANGUAGES): value is string =>
  typeof value === 'string' && languages.some((lang) => lang.code === value);

/** Display name for a language code, falling back to the raw code if removed from config later. */
export const languageName = (code: string, languages: readonly LanguageOption[] = CALL_LANGUAGES): string =>
  languages.find((lang) => lang.code === code)?.name ?? code;

/** Human-readable validation prompt for configured call languages. */
export function languageChoiceMessage(languages: readonly LanguageOption[] = CALL_LANGUAGES): string {
  const names = languages.map((l) => l.name);
  if (names.length === 0) return 'Choose a valid language.';
  if (names.length === 1) return `Language must be ${names[0]}.`;
  if (names.length === 2) return `Choose ${names[0]} or ${names[1]}.`;
  return `Choose ${names.slice(0, -1).join(', ')} or ${names.at(-1)}.`;
}

/** Slots start every N min on the host grid. */
export const START_STEP_MIN = SITE_CONFIG.schedule.startStepMin;

/** Minimum notice values the owner can pick in Telegram, in hours. */
export const NOTICE_HOURS_CHOICES = SITE_CONFIG.schedule.noticeHoursChoices;
export type NoticeHours = (typeof NOTICE_HOURS_CHOICES)[number];

/** The notice when none is stored, the stored value is not a choice, or D1 cannot be read. */
export const DEFAULT_NOTICE_HOURS: NoticeHours = SITE_CONFIG.schedule.defaultNoticeHours;

/** True only for one of NOTICE_HOURS_CHOICES (a number, not a string). */
export const isNoticeHours = (value: unknown): value is NoticeHours => NOTICE_HOURS_CHOICES.some((h) => h === value);

/** Slot start must be at least this far after now, at the default notice. */
export const MIN_NOTICE_MS = DEFAULT_NOTICE_HOURS * HOUR_MS;

/** Slot start must be at most this far after now. */
export const HORIZON_MS = SITE_CONFIG.schedule.horizonDays * DAY_MS;

/** Kept free before and after every busy block and every pending/confirmed booking. */
export const BUFFER_MS = SITE_CONFIG.schedule.bufferMin * MINUTE_MS;

/** Max calls per host day (confirmed + pending). */
export const DAILY_CAP_CALLS = SITE_CONFIG.schedule.dailyCapCalls;

/** A pending request expires at min(created + PENDING_TTL_MS, start − expireBeforeStartMs(notice)). */
export const PENDING_TTL_MS = SITE_CONFIG.schedule.pendingTtlHours * HOUR_MS;
/** The most time before the start at which a pending request expires (the value at the default notice). */
export const PENDING_EXPIRE_BEFORE_START_MS = SITE_CONFIG.schedule.pendingExpireBeforeStartHours * HOUR_MS;

/** How long before the start a pending request expires: half the notice, at most PENDING_EXPIRE_BEFORE_START_MS. */
export const expireBeforeStartMs = (noticeHours: number) => Math.min(PENDING_EXPIRE_BEFORE_START_MS, (noticeHours * HOUR_MS) / 2);

/** Max rows per email that are pending, or confirmed with a start in the future. */
export const PER_EMAIL_ACTIVE_CAP = SITE_CONFIG.schedule.perEmailActiveCap;
