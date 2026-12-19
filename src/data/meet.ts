// Derived booking rules, host identity, call types, and languages from `src/config.ts`.
// Units are in the names: _MIN = minutes, _MS = milliseconds.
import { SITE_CONFIG, type LanguageOption } from '../config';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export const HOST = SITE_CONFIG.host;
export const PAGE_COPY = SITE_CONFIG.copy;

/** External origins allowed to embed `/` and `/book/*` via CSP `frame-ancestors`. */
export const EMBED_ALLOWED_ORIGINS: readonly string[] = SITE_CONFIG.embedAllowedOrigins;

/** Host IANA time zone (e.g. 'UTC', 'America/New_York', 'Asia/Ho_Chi_Minh'). */
export const HOST_TIME_ZONE: string = SITE_CONFIG.host.timeZone;

/** Human-friendly host place or zone label shown next to host times. */
export const HOST_TIME_ZONE_LABEL: string = SITE_CONFIG.host.timeZoneLabel;

/** Open days as ISO weekdays, 1 = Monday … 7 = Sunday. */
export const OPEN_ISO_WEEKDAYS = SITE_CONFIG.schedule.openIsoWeekdays;

/** Open hours in host time, as minutes after midnight. A slot must end by OPEN_END_MIN. */
export const OPEN_START_MIN = SITE_CONFIG.schedule.openStartMin;
export const OPEN_END_MIN = SITE_CONFIG.schedule.openEndMin;

/** One open time window in host time, as minutes after midnight [startMin, endMin). */
export type TimeWindow = { startMin: number; endMin: number };

/** Default open hours as a list of windows (ready for split daily intervals via `/hours`). */
export const DEFAULT_OPEN_WINDOWS: readonly TimeWindow[] = [
  { startMin: OPEN_START_MIN, endMin: OPEN_END_MIN },
];

/** Per-host-date override stored in `date_overrides`. */
export type DateOverride =
  | { mode: 'off' }
  | { mode: 'custom'; windows: TimeWindow[] };

/** Public call types. `minutes` is also the value stored in bookings.type. */
export const CALL_TYPES = SITE_CONFIG.callTypes;

/** Call types available via private invite links (15, 30, 45, 60 min). */
export const INVITE_CALL_TYPES = SITE_CONFIG.inviteCallTypes;
export type InviteCallMinutes = (typeof INVITE_CALL_TYPES)[number]['minutes'];

/** True only for one of INVITE_CALL_TYPES' minute lengths (15, 30, 45, 60). */
export const isInviteCallMinutes = (value: unknown): value is InviteCallMinutes =>
  INVITE_CALL_TYPES.some((t) => t.minutes === value);

/** Looks up any supported call type (preferring configured public `CALL_TYPES`, then `INVITE_CALL_TYPES`). */
export const findCallType = (minutes: number): { readonly minutes: InviteCallMinutes; readonly name: string } | undefined =>
  CALL_TYPES.find((t) => t.minutes === minutes) ?? INVITE_CALL_TYPES.find((t) => t.minutes === minutes);

/** Default lifetime of a newly created single-use invite link. */
export const INVITE_DEFAULT_TTL_DAYS = SITE_CONFIG.schedule.inviteDefaultTtlDays;
export const INVITE_DEFAULT_TTL_MS = INVITE_DEFAULT_TTL_DAYS * DAY_MS;

/** Default display label for an invite link created via `/link <15|30|45|60> [vip]`. */
export function defaultInviteLabel(minutes: InviteCallMinutes, vip: boolean): string {
  if (vip) return SITE_CONFIG.vipInviteLabel;
  return findCallType(minutes)!.name;
}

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

/** Max calls per host day (confirmed + pending) when no daily_cap setting is stored. */
export const DAILY_CAP_CALLS = SITE_CONFIG.schedule.dailyCapCalls;

/** Daily cap values the owner can pick in Telegram (`/cap`). */
export const DAILY_CAP_CHOICES = SITE_CONFIG.schedule.dailyCapChoices;
export type DailyCap = (typeof DAILY_CAP_CHOICES)[number];

/** True only for one of DAILY_CAP_CHOICES (a number, not a string). */
export const isDailyCap = (value: unknown): value is DailyCap => DAILY_CAP_CHOICES.some((c) => c === value);

/** Maximum length of the optional pause message shown to guests (`/pause`). */
export const PAUSE_MESSAGE_MAX = SITE_CONFIG.schedule.pauseMessageMax;

/**
 * Validates and sorts a non-empty list of host-time windows: each bound must be an integer minute in 0..1440 on the
 * START_STEP_MIN grid with startMin < endMin, and windows must not overlap. Returns a new sorted array, or null.
 */
export function normalizeWindows(windows: readonly TimeWindow[]): TimeWindow[] | null {
  if (!Array.isArray(windows) || windows.length === 0) return null;
  const copy: TimeWindow[] = [];
  for (const w of windows) {
    if (
      !w ||
      typeof w !== 'object' ||
      !Number.isInteger(w.startMin) ||
      !Number.isInteger(w.endMin) ||
      w.startMin < 0 ||
      w.endMin > 24 * 60 ||
      w.startMin >= w.endMin ||
      w.startMin % START_STEP_MIN !== 0 ||
      w.endMin % START_STEP_MIN !== 0
    ) {
      return null;
    }
    copy.push({ startMin: w.startMin, endMin: w.endMin });
  }
  copy.sort((a, b) => a.startMin - b.startMin);
  for (let i = 1; i < copy.length; i++) {
    if (copy[i].startMin < copy[i - 1].endMin) return null;
  }
  return copy;
}

/** A pending request expires at min(created + PENDING_TTL_MS, start − expireBeforeStartMs(notice)). */
export const PENDING_TTL_MS = SITE_CONFIG.schedule.pendingTtlHours * HOUR_MS;
/** The most time before the start at which a pending request expires (the value at the default notice). */
export const PENDING_EXPIRE_BEFORE_START_MS = SITE_CONFIG.schedule.pendingExpireBeforeStartHours * HOUR_MS;

/** How long before the start a pending request expires: half the notice, at most PENDING_EXPIRE_BEFORE_START_MS. */
export const expireBeforeStartMs = (noticeHours: number) => Math.min(PENDING_EXPIRE_BEFORE_START_MS, (noticeHours * HOUR_MS) / 2);

/** Max rows per email that are pending, or confirmed with a start in the future. */
export const PER_EMAIL_ACTIVE_CAP = SITE_CONFIG.schedule.perEmailActiveCap;

/** Maximum number of times a guest may reschedule one booking. */
export const MAX_RESCHEDULES = SITE_CONFIG.schedule.maxReschedules;

/** Maximum length of the optional guest note sent with a reschedule request. */
export const RESCHEDULE_NOTE_MAX = SITE_CONFIG.schedule.rescheduleNoteMax;

/** Maximum number of optional extra guest emails per booking. */
export const MAX_EXTRA_GUESTS = SITE_CONFIG.schedule.maxExtraGuests;

/** Pre-call Telegram brief lookahead window for the 15-min cron. */
export const PRECALL_WINDOW_MS = SITE_CONFIG.schedule.preCallBriefWindowMin * MINUTE_MS;

/** Window before pending expiry to send one expiring-soon Telegram nudge. */
export const EXPIRY_REMIND_WINDOW_MS = SITE_CONFIG.schedule.expiryRemindWindowHours * HOUR_MS;

/** Minimum age of a pending request before it qualifies for an expiring-soon nudge. */
export const EXPIRY_REMIND_MIN_AGE_MS = SITE_CONFIG.schedule.expiryRemindMinAgeHours * HOUR_MS;

/** Default local host hour (0..23 in HOST_TIME_ZONE) for the Morning Agenda Telegram digest. */
export const DEFAULT_DIGEST_HOUR = SITE_CONFIG.schedule.defaultDigestHour;

/** Default Telegram Quiet Hours window in HOST_TIME_ZONE (opt-in via `/quiet`). */
export const DEFAULT_QUIET_START_MIN = SITE_CONFIG.schedule.defaultQuietStartMin;
export const DEFAULT_QUIET_END_MIN = SITE_CONFIG.schedule.defaultQuietEndMin;

/** Minimum interval between proactive Google Calendar outage alerts in cron (6 hours). */
export const GCAL_ALERT_COOLDOWN_MS = 6 * HOUR_MS;

/** Booking and dev_outbox retention period before cron cleanup. */
export const RETENTION_DAYS = SITE_CONFIG.schedule.retentionDays;
export const RETENTION_MS = RETENTION_DAYS * DAY_MS;
