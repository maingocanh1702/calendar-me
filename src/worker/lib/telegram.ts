// The owner's Telegram bot (spec §2 items 5–7, §4, §5.1; DD-04, DD-11, DD-18, DD-31; C11; L6 READINESS P9–P12, Copy).
// Plain text only: no parse_mode and no entities, so guest text is never read as markup. Every call goes through one
// Bot API transport: the real one below, or telegram.fake.ts (dev_outbox) in DEV_MODE (C5).
import {
  CALL_LANGUAGES,
  DAILY_CAP_CHOICES,
  findCallType,
  HOST_TIME_ZONE,
  HOST_TIME_ZONE_LABEL,
  languageName,
  NOTICE_HOURS_CHOICES,
  OPEN_END_MIN,
  OPEN_START_MIN,
  START_STEP_MIN,
  type DailyCap,
  type DateOverride,
  type NoticeHours,
} from '../../data/meet';
import { noticeText, replyWindowText } from '../../data/reply-window';
import {
  addCalendarDays,
  BUSY_WEEKDAY_LABELS,
  clipAndMergeDayBusy,
  computeBlockableFreeGaps,
  formatBusyDuration,
  formatBusyMinutes,
  formatBusySummaryLine,
  formatDayBusyRanges,
  formatDayTimeline,
  hasIntervalOverlap,
  isoWeekdayOf,
  isRangeFullyCovered,
  nextBusyStartMinAfter,
  type BusyInterval,
  type DayCalendarBusy,
} from './busy-rules';
import {
  guestPastBookingSummary,
  setTgMessageId,
  type BookingRow,
  type BookingStatsSummary,
  type BusyBlockRow,
  type BusyDraftRow,
  type GuestHistorySummary,
  type InviteLinkRow,
} from './db';
import { isDev, type Env } from './env';
import { parseExtraGuests } from './google-event';
import {
  getQuietHoursSettings,
  isInQuietHours,
  type HealthTelemetry,
  type QuietHoursSettings,
} from './settings';
import { devBotApi, recordOutbox } from './telegram.fake';
import { formatInZone, hostTimeToMs, MINUTE_MS } from './time';

/** One Bot API call: its `result`, or null when it failed. Never throws. */
export type BotApi = (env: Env, method: string, payload: Record<string, unknown>) => Promise<unknown>;

/** The states editStatus shows (confirmed and declined from the webhook, expired and cancelled from L7). */
export type ShownStatus = 'confirmed' | 'declined' | 'expired' | 'cancelled';

/** Summary of an active booking overlapping a host busy block (for owner warning only; DD-45). */
export type OverlapBooking = Pick<BookingRow, 'public_id' | 'status' | 'type' | 'start_utc' | 'end_utc' | 'guest_name'>;

/** Input payload for `/upcoming` formatting (DD-46). */
export interface UpcomingCallsData {
  pending: readonly BookingRow[];
  confirmed: readonly BookingRow[];
  pendingTotal?: number;
  confirmedTotal?: number;
  page?: number;
  totalPages?: number;
  pendingStartIndex?: number;
  confirmedStartIndex?: number;
}

/** Input payload for Morning Agenda Digest formatting (DD-47, Phase 8, DD-49). */
export interface MorningAgendaData {
  hostDate: string;
  confirmedToday: readonly BookingRow[];
  pendingAll: readonly BookingRow[];
  pendingTotal?: number;
  busyToday: ReadonlyArray<{ start: number; end: number; title: string; recurrenceLabel?: string | null }>;
  paused?: boolean;
  pauseUntilUtc?: number | null;
}

/** Input payload for the Pinned Live Status Bar (DD-49). */
export interface PinnedStatusData {
  paused: boolean;
  pauseUntilUtc: number | null;
  pendingCount: number;
  confirmedTodayCount: number;
  nextToday?: Pick<BookingRow, 'start_utc' | 'guest_name'> | null;
  noticeHours: NoticeHours;
  dailyCap: DailyCap;
  digestEnabled: boolean;
  digestHour: number;
  nowMs: number;
}

/** Input payload for the System Health & Diagnostics screen (DD-49). */
export interface HealthViewData {
  googleReady: boolean;
  googleOk: boolean | null;
  googleError?: string;
  calendarIds: readonly string[];
  resendReady: boolean;
  telegramReady: boolean;
  manageSecretReady: boolean;
  telemetry: HealthTelemetry;
  unresolvedBusyCount: number;
  upcomingCounts: { pending: number; confirmed: number };
  activeLinks: number;
  quiet: QuietHoursSettings;
  pinnedActive: boolean;
  nowMs: number;
}

/** Live counters & settings displayed directly on the Control Hub inline buttons (DD-50). */
export interface StatusHubBadges {
  noticeHours?: number;
  dailyCap?: number;
  pendingCount?: number;
  confirmedCount?: number;
}

export interface Telegram {
  /** Sends the request message with Approve / Decline and stores its id; rejects with a plain Error (no token in it)
   * when a configured send fails, leaving tg_message_id NULL for the cron's retry (P11). */
  notifyNew(env: Env, booking: BookingRow, opts?: { silent?: boolean }): Promise<void>;
  /** Rewrites the request message `booking.tg_message_id` with the status line (and `extra` as one more line); keeps
   * Join Google Meet + Calendar buttons when `status === 'confirmed'`, else Calendar only (DD-46, DD-48). Best effort. */
  editStatus(env: Env, booking: BookingRow, status: ShownStatus, extra?: string, byHost?: boolean | 'calendar'): Promise<void>;
  /** Rewrites a still-pending request message after the guest rescheduled it, keeping Approve / Decline buttons and
   * updating the slot, expiry hint and Calendar day link (Phase 3). Best effort. */
  editPending(env: Env, booking: BookingRow): Promise<void>;
  /** Rewrites a still-pending request card with the 2-step Decline confirmation keyboard (DD-46). Best effort. */
  editDeclineConfirm(env: Env, messageId: number, booking: BookingRow): Promise<void>;
  /** Rewrites `/upcoming` with a compact 2-step Decline confirmation prompt for `booking` (DD-46). Best effort. */
  editUpcomingDeclineConfirm(env: Env, messageId: number, booking: BookingRow): Promise<void>;
  /** Rewrites an expiry reminder with Confirm decline (`dcr:`) / Back (`dbr:`) buttons (DD-47). Best effort. */
  editReminderDeclineConfirm(env: Env, messageId: number, booking: BookingRow, nowMs?: number): Promise<void>;
  /** Restores an expiry reminder's Approve / Decline buttons after tapping Back (`dbr:`; DD-47). Best effort. */
  editReminderPending(env: Env, messageId: number, booking: BookingRow, nowMs?: number): Promise<void>;
  /** Sends `/status` (and `/start`) with the inline Control Hub keyboard (DD-46, DD-50). Best effort. */
  sendStatusHub(env: Env, text: string, paused: boolean, replyTo?: number, badges?: StatusHubBadges): Promise<void>;
  /** Redraws `/status` Control Hub in place (e.g. after Pause/Resume toggle; DD-46, DD-50). Best effort. */
  editStatusHub(env: Env, messageId: number, text: string, paused: boolean, badges?: StatusHubBadges): Promise<void>;
  /** Sends `/upcoming` with pending (urgent-first) + confirmed lists and per-item action buttons (DD-46). Best effort. */
  sendUpcomingCalls(env: Env, data: UpcomingCallsData, nowMs: number, replyTo?: number): Promise<void>;
  /** Redraws `/upcoming` in place (DD-46). Best effort. */
  editUpcomingCalls(env: Env, messageId: number, data: UpcomingCallsData, nowMs: number): Promise<void>;
  /** Edits a message in place to the Host Cancel confirmation prompt for a confirmed booking (DD-46). Returns true if Telegram confirmed the edit. */
  editHostCancelConfirm(env: Env, messageId: number, booking: BookingRow): Promise<boolean>;
  /** Sends the 1-tap `/link` type picker menu (DD-46). Best effort. */
  sendLinkMenu(env: Env, replyTo?: number): Promise<void>;
  /** Sends the 7-day `/off` inline date picker (DD-46). Best effort. */
  sendOffPicker(env: Env, today: string, replyTo?: number): Promise<void>;
  /** Sends the `/clear` upcoming date overrides list with inline Clear buttons (DD-46). Best effort. */
  sendClearMenu(env: Env, overrides: Record<string, DateOverride>, replyTo?: number): Promise<void>;
  /** Redraws the `/clear` message in place after clearing a date override (DD-46). Best effort. */
  editClearMenu(env: Env, messageId: number, overrides: Record<string, DateOverride>): Promise<void>;
  /** Replaces a message with plain text and clears its inline keyboard (DD-46). Best effort. */
  editPlainClosed(env: Env, messageId: number, text: string): Promise<void>;
  /** One plain message to the owner, optionally as a reply and/or honoring Quiet Hours (DD-49). Best effort. */
  sendText(env: Env, text: string, replyTo?: number, opts?: { honorQuietHours?: boolean }): Promise<void>;
  /** Sends a plain message with an arbitrary inline keyboard; returns Telegram `message_id` or null (DD-49). */
  sendMarkup(
    env: Env,
    text: string,
    replyMarkup: { inline_keyboard: unknown[][] },
    replyTo?: number,
    opts?: { honorQuietHours?: boolean; disableNotification?: boolean },
  ): Promise<number | null>;
  /** Edits a message in place with plain text and inline keyboard; returns true when Telegram confirms (DD-49). */
  editMarkup(
    env: Env,
    messageId: number,
    text: string,
    replyMarkup: { inline_keyboard: unknown[][] },
  ): Promise<boolean>;
  /** Pins a message silently in the owner's chat (`pinChatMessage`); returns true on success (DD-49). */
  pinMessage(env: Env, messageId: number): Promise<boolean>;
  /** Answers a button press, with a toast text or without. Best effort. */
  answerCallback(env: Env, callbackQueryId: string, text?: string): Promise<void>;
  /** Sends the /notice menu with the check mark on `current`, optionally as a reply (DD-31). Best effort. */
  sendNoticeMenu(env: Env, current: NoticeHours, replyTo?: number): Promise<void>;
  /** Rewrites the /notice menu `messageId` with the check mark on `current` (DD-31). Best effort. */
  editNoticeMenu(env: Env, messageId: number, current: NoticeHours): Promise<void>;
  /** Sends the /cap menu (1..6) with the check mark on `current`, optionally as a reply (Phase 2). Best effort. */
  sendCapMenu(env: Env, current: DailyCap, replyTo?: number): Promise<void>;
  /** Rewrites the /cap menu `messageId` with the check mark on `current` (Phase 2). Best effort. */
  editCapMenu(env: Env, messageId: number, current: DailyCap): Promise<void>;
  /** Sends the /pause confirmation with an inline `Resume bookings` button (Phase 2). Best effort. */
  sendPausedNotice(env: Env, reason: string, replyTo?: number): Promise<void>;
  /** Rewrites the /pause message once resumed via the inline button, removing the button (Phase 2). Best effort. */
  editPauseResumed(env: Env, messageId: number): Promise<void>;
  /** Sends the plain-text host pre-call brief (DD-37, Phase 4) with Meet + Calendar buttons; rejects on API failure so
   * the cron logs the error class without retrying. */
  sendPreCallBrief(env: Env, booking: BookingRow, nowMs?: number): Promise<void>;
  /** Sends an expiring-soon reminder reply to a pending booking's Telegram thread (DD-47, Phase 8); rejects on API failure. */
  sendExpiryReminder(env: Env, booking: BookingRow, nowMs?: number): Promise<void>;
  /** Sends the Morning Agenda Digest (DD-47, Phase 8) with Upcoming + Block busy buttons; rejects on API failure. */
  sendMorningAgenda(env: Env, data: MorningAgendaData, nowMs?: number, replyTo?: number): Promise<void>;
  /** Sends the `/digest` interactive configuration menu (DD-47, Phase 8). Best effort. */
  sendDigestMenu(env: Env, enabled: boolean, hour: number, replyTo?: number): Promise<void>;
  /** Redraws the `/digest` interactive configuration menu in place (DD-47, Phase 8). Best effort. */
  editDigestMenu(env: Env, messageId: number, enabled: boolean, hour: number): Promise<void>;
  /** Sends the immediate VIP auto-confirmed notice (DD-38, Phase 5) and stores its message_id for later replies/edits. */
  notifyVipConfirmed(env: Env, booking: BookingRow, label?: string, opts?: { silent?: boolean }): Promise<void>;
  /** Sends the active invite links list with per-link inline Revoke buttons (Phase 5). Best effort. */
  sendActiveLinks(env: Env, links: readonly InviteLinkRow[], siteUrl: string, replyTo?: number): Promise<void>;
  /** Redraws the `/links` message after a Revoke button press (Phase 5). Best effort. */
  editActiveLinks(env: Env, messageId: number, links: readonly InviteLinkRow[], siteUrl: string): Promise<void>;
  /** Sends the `/busy` date picker (page 0..4, 7 days/page; DD-45) bound to `opId`; returns sent message_id or null. */
  sendBusyDatePicker(
    env: Env,
    today: string,
    page: number,
    activeCount: number | null,
    opId: string,
    replyTo?: number,
  ): Promise<number | null>;
  /** Edits a message in place to the `/busy` date picker bound to `opId` (DD-45). Best effort. */
  editBusyDatePicker(
    env: Env,
    messageId: number,
    today: string,
    page: number,
    activeCount: number | null,
    opId: string,
  ): Promise<void>;
  /** Edits a message in place to the `/busy` start-time grid for `date` bound to `opId` (DD-45). Best effort. */
  editBusyStartPicker(
    env: Env,
    messageId: number,
    date: string,
    nowMs: number,
    opId: string,
    calendarBusy?: DayCalendarBusy,
    showAll?: boolean,
  ): Promise<void>;
  /** Edits a message in place to the `/busy` duration picker for `(date, startMin)` bound to `opId` (DD-45). Best effort. */
  editBusyDurationPicker(
    env: Env,
    messageId: number,
    date: string,
    startMin: number,
    nowMs: number,
    opId: string,
    calendarBusy?: DayCalendarBusy,
  ): Promise<void>;
  /** Edits a message in place to Step 4 Review of a `/busy` draft (DD-45). Best effort. */
  editBusyReview(
    env: Env,
    messageId: number,
    draft: BusyDraftRow,
    overlaps: readonly OverlapBooking[],
    adjustedNote?: string,
    overlapCheckFailed?: boolean,
    calendarOverlaps?: readonly BusyInterval[],
  ): Promise<void>;
  /** Edits a message in place to the `/busy` Repeat presets menu (DD-45). Best effort. */
  editBusyRepeatMenu(env: Env, messageId: number, draft: BusyDraftRow): Promise<void>;
  /** Edits a message in place to the `/busy` Custom weekdays toggle menu (DD-45). Best effort. */
  editBusyCustomDaysMenu(env: Env, messageId: number, draft: BusyDraftRow): Promise<void>;
  /** Sends the saved busy block confirmation card with Calendar + Remove buttons (DD-45). Best effort. */
  sendBusySaved(
    env: Env,
    block: BusyBlockRow,
    overlaps: readonly OverlapBooking[],
    autoAdvanced: boolean,
    replyTo?: number,
    overlapCheckFailed?: boolean,
  ): Promise<void>;
  /** Edits a picker card in place to the saved busy block confirmation card (DD-45). Best effort. */
  editBusySaved(
    env: Env,
    messageId: number,
    block: BusyBlockRow,
    overlaps: readonly OverlapBooking[],
    overlapCheckFailed?: boolean,
  ): Promise<void>;
  /** Edits a card or list message to confirm removing a recurring busy series (DD-45). Best effort. */
  editBusyRemoveConfirm(env: Env, messageId: number, block: BusyBlockRow, fromList: boolean): Promise<void>;
  /** Edits a `/busy` message to a closed/cancelled/removed state with empty keyboard (DD-45). Best effort. */
  editBusyClosed(env: Env, messageId: number, text: string): Promise<void>;
  /** Sends a retry/cancel prompt bound to a pending `/busy` reservation (DD-45). Best effort. */
  sendBusyRetryPrompt(env: Env, block: BusyBlockRow, replyTo?: number, heading?: string): Promise<void>;
  /** Edits a picker card in place to a reservation-level retry/cancel prompt (independent of draft expiry; DD-45). Best effort. */
  editBusyRetryPrompt(env: Env, messageId: number, block: BusyBlockRow, heading?: string): Promise<void>;
  /** Sends the `/busy list` active + pending-sync blocks list with per-item buttons & pagination (DD-45). Best effort. */
  sendBusyList(
    env: Env,
    blocks: readonly BusyBlockRow[],
    replyTo?: number,
    unresolved?: readonly BusyBlockRow[],
    activePage?: number,
    pendingPage?: number,
  ): Promise<void>;
  /** Edits a message in place to the `/busy list` active + pending-sync blocks list with pagination (DD-45). Best effort. */
  editBusyList(
    env: Env,
    messageId: number,
    blocks: readonly BusyBlockRow[],
    unresolved?: readonly BusyBlockRow[],
    activePage?: number,
    pendingPage?: number,
  ): Promise<void>;
}

const HOUR_MS = 60 * MINUTE_MS;

// The real transport, as comments' tg(): any failure is null. The error is dropped on purpose: its message or cause
// can carry the URL, which holds the token, so nothing from it is logged, returned or rethrown (P11, P12).
const botApi: BotApi = async (env, method, payload) => {
  try {
    const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = (await res.json()) as { ok?: unknown; result?: unknown } | null;
    return res.ok && data?.ok === true ? (data.result ?? null) : null;
  } catch {
    return null;
  }
};

const partsIn = (ms: number, timeZone: string, options: Intl.DateTimeFormatOptions) =>
  Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone, ...options }).formatToParts(ms).map((p) => [p.type, p.value]),
  );

/** The slot in host time as design 08 shows it: day 'Tue 22 Dec', times '10:00–11:00'. */
export function hostSlot(b: Pick<BookingRow, 'start_utc' | 'end_utc'>) {
  const d = partsIn(b.start_utc, HOST_TIME_ZONE, { weekday: 'short', day: 'numeric', month: 'short' });
  const hhmm = (ms: number) => formatInZone(ms, HOST_TIME_ZONE).slice(11);
  return { day: `${d.weekday} ${d.day} ${d.month}`, times: `${hhmm(b.start_utc)}–${hhmm(b.end_utc)}` };
}

/** Host calendar date 'YYYY-MM-DD' formatted as 'Tue 22 Dec' (same style as hostSlot). */
export function formatHostDayLabel(date: string): string {
  const d = partsIn(hostTimeToMs(date, 12 * 60), HOST_TIME_ZONE, { weekday: 'short', day: 'numeric', month: 'short' });
  return `${d.weekday} ${d.day} ${d.month}`;
}

/** Daily cap in words: '1 call/day', '3 calls/day'. */
export const capText = (cap: number) => (cap === 1 ? '1 call/day' : `${cap} calls/day`);

/** Formats returning-guest context when the guest has prior confirmed calls in D1 (DD-49). */
export function formatGuestHistoryLine(history: GuestHistorySummary | null | undefined): string | null {
  if (!history || history.pastConfirmedCount <= 0) return null;
  const countTxt = history.pastConfirmedCount === 1 ? '1 past call' : `${history.pastConfirmedCount} past calls`;
  if (history.lastConfirmedStartUtc) {
    const lastDay = formatHostDayLabel(formatInZone(history.lastConfirmedStartUtc, HOST_TIME_ZONE).slice(0, 10));
    return `Returning guest · ${countTxt} (last: ${lastDay})`;
  }
  return `Returning guest · ${countTxt}`;
}

// Design 08 blocks above the last one: type, slot (host and guest time), guest, topic. Values verbatim (P10).
function requestBlocks(b: BookingRow, heading?: string, history?: GuestHistorySummary | null): string[] {
  const call = findCallType(b.type);
  if (!call) throw new Error(`unknown call type ${b.type}`);
  const slot = hostSlot(b);
  const g = partsIn(b.start_utc, b.guest_tz, { hour: 'numeric', minute: '2-digit', hour12: true });
  const city = b.guest_tz.slice(b.guest_tz.lastIndexOf('/') + 1).replace(/_/g, ' ');
  const extraGuests = parseExtraGuests(b.extra_guests_json, b.guest_email);
  const historyLine = formatGuestHistoryLine(history);
  const guest = [
    `${b.guest_name} · ${b.guest_email}`,
    ...(extraGuests.length ? [`Guests: ${extraGuests.join(', ')}`] : []),
    ...(b.link ? [b.link] : []),
    ...(historyLine ? [historyLine] : []),
  ];
  return [
    heading ?? `New call request · ${call.name}, ${call.minutes} min`,
    `${slot.day} · ${slot.times} ${HOST_TIME_ZONE_LABEL}\n${g.hour}:${g.minute} ${g.dayPeriod} in ${city} for the guest`,
    [...guest, ...(CALL_LANGUAGES.length > 1 ? [`Language: ${languageName(b.language)}`] : [])].join('\n'),
    `“${b.topic}”`,
  ];
}

// The time left (P10, DD-31): whole hours with a 1-minute allowance, which covers the time between the insert, which
// fixes expires_at, and this send, so a fresh request reads its full window (24 hours by default). Under an hour, whole
// minutes rounded up, the same allowance, so a fresh 30-minute window reads 30; never less than 1 minute.
function expiryHint(b: BookingRow, nowMs: number): string {
  const left = b.expires_at - nowMs;
  const hours = Math.floor((left + MINUTE_MS) / HOUR_MS);
  const minutes = hours >= 1 ? hours * 60 : Math.ceil(left / MINUTE_MS);
  return `Expires in ${replyWindowText(minutes)} if you don’t decide. Reply to this message to decline with a note.`;
}

const STATUS_LINE: Record<ShownStatus, (b: BookingRow) => string> = {
  confirmed: (b) => `Approved. Invite with Meet link sent to ${b.guest_email}.`,
  declined: (b) => `Declined. ${b.guest_name} has been emailed and the time is free again.`,
  expired: () => 'Expired. The time is free again.',
  cancelled: () => 'Cancelled by the guest. The time is free again.',
};

const HOST_CANCELLED_STATUS_LINE = 'Cancelled by host. The time is free again.';
const GCAL_CANCELLED_STATUS_LINE = 'Cancelled on Google Calendar. The time is free again.';

// Row 1 Approve / Decline while pending; row 2 the host day in Google Calendar (month and day unpadded), kept after.
function calendarButton(b: Pick<BookingRow, 'start_utc'>) {
  const day = formatInZone(b.start_utc, HOST_TIME_ZONE).slice(0, 10).split('-').map(Number).join('/');
  return [{ text: 'Open that day in Google Calendar', url: `https://calendar.google.com/calendar/r/day/${day}` }];
}

function keyboard(b: BookingRow, pending: boolean) {
  const calendar = calendarButton(b);
  const decide = [
    { text: 'Approve', callback_data: `a:${b.public_id}` },
    { text: 'Decline', callback_data: `d:${b.public_id}` },
  ];
  return { inline_keyboard: pending ? [decide, calendar] : [calendar] };
}

function declineConfirmKeyboard(b: BookingRow) {
  return {
    inline_keyboard: [
      [
        { text: 'Confirm decline', callback_data: `dc:${b.public_id}:r${b.reschedule_count}` },
        { text: 'Back', callback_data: `db:${b.public_id}:r${b.reschedule_count}` },
      ],
      calendarButton(b),
    ],
  };
}

export const HUB_DIVIDER = '━━━━━━━━━━━━━━━━━━━━━━';
const MORE_HUB_ROW = [
  { text: '← More', callback_data: 'hub:more' },
  { text: '← Hub', callback_data: 'hub:home' },
];
const BACK_TO_HUB_ROW = [{ text: '← Back to Hub', callback_data: 'hub:home' }];

const shortPickerDay = (date: string, offset: number): string => {
  const shortLabel = formatHostDayLabel(date); // e.g. 'Sat 19 Dec'
  const dayMonth = shortLabel.includes(' ') ? shortLabel.slice(shortLabel.indexOf(' ') + 1) : shortLabel;
  if (offset === 0) return `Today · ${dayMonth}`;
  if (offset === 1) return `Tmr · ${dayMonth}`;
  return shortLabel;
};

/**
 * Builds the HTTPS Telegram Mini App calendar URL for `web_app` inline buttons.
 * Telegram Bot API requires `web_app.url` to use `https://`; returns null for non-HTTPS local URLs.
 */
export function timelineWebAppUrl(siteUrl?: string): string | null {
  const raw = siteUrl?.trim();
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:') return null;
    return `${u.origin}/tg/calendar`;
  } catch {
    return null;
  }
}

/**
 * Resolves the Mini App `web_app` URL ONLY when `env.TELEGRAM_CHAT_ID` targets a private user chat
 * (positive integer ID). Telegram Bot API rejects `web_app` inline buttons in groups/supergroups
 * (negative chat IDs) with `400 BUTTON_TYPE_INVALID`.
 */
export function timelineWebAppUrlForChat(env: Pick<Env, 'SITE_URL' | 'TELEGRAM_CHAT_ID'>): string | null {
  const chatId = env.TELEGRAM_CHAT_ID?.trim() ?? '';
  if (!/^[1-9]\d*$/.test(chatId)) return null;
  return timelineWebAppUrl(env.SITE_URL);
}

/** Inline Control Hub 2-column mobile-first keyboard attached to `/status` and `/start`. */
export function statusHubKeyboard(paused: boolean, badges?: StatusHubBadges, webAppUrl?: string | null) {
  const pending = badges?.pendingCount ?? 0;
  const confirmed = badges?.confirmedCount ?? 0;
  const upcomingLabel =
    pending > 0 ? `📅 Upcoming · ${pending}⏳` : confirmed > 0 ? `📅 Upcoming (${confirmed})` : '📅 Upcoming';
  const noticeLabel = badges?.noticeHours ? `⏱ Notice · ${badges.noticeHours}h` : '⏱ Notice';
  const capLabel = badges?.dailyCap ? `📊 Cap · ${badges.dailyCap}/d` : '📊 Daily cap';
  const rows: InlineButton[][] = [];
  if (webAppUrl && webAppUrl.startsWith('https://')) {
    rows.push([{ text: '📅 Open visual timeline', web_app: { url: webAppUrl } }]);
  }
  rows.push(
    [
      { text: upcomingLabel, callback_data: 'hub:up' },
      { text: '⛔ Block busy', callback_data: 'b:d:0' },
    ],
    [
      { text: noticeLabel, callback_data: 'hub:notice' },
      { text: capLabel, callback_data: 'hub:cap' },
    ],
    [
      { text: '🔗 New link', callback_data: 'hub:link' },
      { text: '🗓 Open slots', callback_data: 'hub:slots' },
    ],
    [
      paused ? { text: '▶️ Resume', callback_data: 'p:0' } : { text: '⏸ Pause', callback_data: 'hub:pause' },
      { text: '🔄 Sync Cal', callback_data: 'hub:sync' },
    ],
    [{ text: '⚙️ More tools & settings ▾', callback_data: 'hub:more' }],
  );
  return { inline_keyboard: rows };
}

/** Secondary Ops & Settings Control Hub screen edited in place from `More` (2-column mobile grid; DD-49, DD-50). */
export function hubMoreMenuMessage(opts: {
  paused: boolean;
  pauseUntilUtc: number | null;
  digestEnabled: boolean;
  digestHour: number;
  quiet: QuietHoursSettings;
  pinnedActive: boolean;
}) {
  const quietWindow = `${formatBusyMinutes(opts.quiet.startMin)}–${formatBusyMinutes(opts.quiet.endMin)}`;
  const quietLabel = opts.quiet.enabled ? `On (${quietWindow})` : `Off (${quietWindow})`;
  const digestLabel = opts.digestEnabled ? `On (${formatDigestHour(opts.digestHour)})` : 'Off';
  const pauseLabel = opts.paused
    ? opts.pauseUntilUtc
      ? `⏸ Paused until ${formatHostDayLabel(formatInZone(opts.pauseUntilUtc, HOST_TIME_ZONE).slice(0, 10))} ${formatInZone(opts.pauseUntilUtc, HOST_TIME_ZONE).slice(11)} ${HOST_TIME_ZONE_LABEL}`
      : '⏸ Paused (manual)'
    : '🟢 Open';
  const text = [
    '⚙️ More tools & settings',
    HUB_DIVIDER,
    '',
    `Status: ${pauseLabel}`,
    `☀️ Morning digest: ${digestLabel}`,
    `🌙 Quiet hours: ${quietLabel}`,
    `📌 Pinned live bar: ${opts.pinnedActive ? 'Active' : 'Not pinned'}`,
  ].join('\n');
  return {
    text,
    reply_markup: {
      inline_keyboard: [
        [
          { text: '⛔ Busy blocks', callback_data: 'hub:busylist' },
          { text: '🔗 Active links', callback_data: 'hub:links' },
        ],
        [
          { text: '🏖 Day off', callback_data: 'hub:off' },
          { text: '🕒 Custom hours', callback_data: 'hub:hours' },
        ],
        [
          { text: '🧹 Clear dates', callback_data: 'hub:clear' },
          { text: '🔍 Troubleshoot', callback_data: 'hub:ts' },
        ],
        [
          {
            text: opts.digestEnabled ? `☀️ Digest · ${formatDigestHour(opts.digestHour)}` : '☀️ Digest · Off',
            callback_data: 'hub:digest',
          },
          { text: opts.quiet.enabled ? '🌙 Quiet · On' : '🌙 Quiet · Off', callback_data: 'hub:quiet' },
        ],
        [
          { text: '⏳ Timed pause', callback_data: 'hub:pausemenu' },
          { text: '📈 Stats (30d)', callback_data: 'hub:stats:30' },
        ],
        [
          { text: '🩺 Health', callback_data: 'hub:health' },
          { text: opts.pinnedActive ? '📌 Refresh pin' : '📌 Pin bar', callback_data: 'hub:pin' },
        ],
        [
          { text: '← Back to Hub', callback_data: 'hub:home' },
          { text: '🔄 Refresh', callback_data: 'hub:more' },
        ],
      ],
    },
  };
}

/** 1-tap `/link` type picker menu (DD-46). */
export function linkMenuMessage() {
  return {
    text: 'Pick an invite link type (single-use, expires in 14 days):',
    reply_markup: {
      inline_keyboard: [
        [
          { text: '15m', callback_data: 'lk:15:0' },
          { text: '30m', callback_data: 'lk:30:0' },
          { text: '45m', callback_data: 'lk:45:0' },
          { text: '60m', callback_data: 'lk:60:0' },
        ],
        [
          { text: '30m VIP', callback_data: 'lk:30:1' },
          { text: '60m VIP', callback_data: 'lk:60:1' },
        ],
      ],
    },
  };
}

/** 7-day 1-tap `/off` picker menu (`today..today+6`; DD-46 O5, DD-49, DD-50). */
export function offPickerMessage(today: string, withHubBack = false) {
  const buttons: Array<{ text: string; callback_data: string }> = [];
  for (let i = 0; i < 7; i++) {
    const date = addCalendarDays(today, i);
    buttons.push({ text: shortPickerDay(date, i), callback_data: `off:${date}` });
  }
  const rows: Array<Array<{ text: string; callback_data: string }>> = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
  if (withHubBack) rows.push(MORE_HUB_ROW);
  return {
    text: `🏖 Pick a day to mark off\n${HUB_DIVIDER}\nExisting bookings are unchanged.`,
    reply_markup: { inline_keyboard: rows },
  };
}

const MAX_CLEAR_TEXT = 3900;
const MAX_CLEAR_BUTTONS = 15;

/** Interactive `/clear` list of upcoming date overrides with 1-tap Clear buttons (DD-46 O5, DD-49, DD-50). */
export function clearOverridesMessage(overrides: Record<string, DateOverride>, withHubBack = false) {
  const entries = Object.entries(overrides).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) {
    return {
      text: 'No date overrides in the next 30 days.',
      reply_markup: {
        inline_keyboard: withHubBack
          ? [MORE_HUB_ROW]
          : ([] as Array<Array<{ text: string; callback_data: string }>>),
      },
    };
  }
  const lines: string[] = ['Date overrides (next 30 days):'];
  const buttons: Array<{ text: string; callback_data: string }> = [];
  let len = lines[0].length;
  let shown = 0;
  for (const [date, ov] of entries) {
    const desc =
      ov.mode === 'off'
        ? 'Off'
        : ov.windows.map((w) => `${formatBusyMinutes(w.startMin)}–${formatBusyMinutes(w.endMin)}`).join(', ');
    const line = `- ${formatHostDayLabel(date)} (${date}): ${desc}`;
    if (len + line.length + 1 > MAX_CLEAR_TEXT - 40) break;
    lines.push(line);
    len += line.length + 1;
    shown += 1;
    if (buttons.length < MAX_CLEAR_BUTTONS) {
      buttons.push({ text: `Clear ${formatHostDayLabel(date)}`, callback_data: `clr:${date}` });
    }
  }
  if (shown < entries.length) lines.push(`… (${entries.length - shown} more)`);
  const rows: Array<Array<{ text: string; callback_data: string }>> = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
  if (withHubBack) rows.push(MORE_HUB_ROW);
  return {
    text: lines.join('\n'),
    reply_markup: { inline_keyboard: rows },
  };
}

const MAX_UPCOMING_TEXT = 3900;
const MAX_UPCOMING_BUTTON_ROWS = 10;

function shortExpiryLeft(leftMs: number): string {
  const safeMs = Math.max(MINUTE_MS, leftMs);
  const hours = Math.floor((safeMs + MINUTE_MS) / HOUR_MS);
  if (hours >= 1) return `${hours}h`;
  return `${Math.max(1, Math.ceil(safeMs / MINUTE_MS))}m`;
}

function safeHttpUrl(raw: string | null | undefined): string | null {
  return raw && /^https?:\/\//i.test(raw) ? raw : null;
}

/** Formats `/upcoming` text + compact paginated inline buttons (max 10 booking rows/page + Prev/Refresh/Next; DD-46). */
export function upcomingCallsMessage(data: UpcomingCallsData, nowMs: number) {
  const pendingTotal = Math.max(data.pending.length, data.pendingTotal ?? data.pending.length);
  const confirmedTotal = Math.max(data.confirmed.length, data.confirmedTotal ?? data.confirmed.length);
  const page = Math.max(0, data.page ?? 0);
  const totalPages = Math.max(1, data.totalPages ?? Math.ceil((pendingTotal + confirmedTotal) / MAX_UPCOMING_BUTTON_ROWS));
  const pendingOffset = Math.max(0, data.pendingStartIndex ?? 0);
  const confirmedOffset = Math.max(0, data.confirmedStartIndex ?? 0);

  if (data.pending.length === 0 && data.confirmed.length === 0) {
    return {
      text: 'No upcoming calls or waiting requests.',
      reply_markup: {
        inline_keyboard: [
          [
            { text: '🔄 Refresh', callback_data: 'hub:up' },
            { text: '🔄 Sync Cal', callback_data: 'hub:sync' },
          ],
          BACK_TO_HUB_ROW,
        ],
      },
    };
  }

  type Btn = { text: string; callback_data?: string; url?: string };
  const title = totalPages > 1 ? `Upcoming calls (page ${page + 1}/${totalPages})` : 'Upcoming calls';
  const lines: string[] = [title];
  const keyboardRows: Btn[][] = [];
  let len = lines[0].length;
  let totalButtonsUsed = 0;
  const encoder = new TextEncoder();
  const fitsCb = (cb: string) => encoder.encode(cb).length <= MAX_CALLBACK_DATA;

  if (data.pending.length > 0) {
    const header = `⏳ Waiting for approval (${pendingTotal}):`;
    const legend = 'Tap ✅ approve · ❌ decline · ℹ️ details';
    lines.push('', header, legend);
    len += 3 + header.length + legend.length;
    let shown = 0;
    for (let i = 0; i < data.pending.length; i++) {
      const b = data.pending[i];
      const num = pendingOffset + i + 1;
      const slot = hostSlot(b);
      const callName = findCallType(b.type)?.name ?? `${b.type} min`;
      const line = `#${num} · ${slot.day} ${slot.times} ${HOST_TIME_ZONE_LABEL} · ${b.guest_name} (${callName}) · expires in ${shortExpiryLeft(b.expires_at - nowMs)}`;
      const reserve = data.confirmed.length > 0 ? 160 : 48;
      if (len + line.length + 1 > MAX_UPCOMING_TEXT - reserve) break;
      lines.push(line);
      len += line.length + 1;
      shown += 1;
      const aCb = `a:${b.public_id}:r${b.reschedule_count}`;
      const dCb = `d:${b.public_id}:r${b.reschedule_count}`;
      const vCb = `uv:${b.public_id}:${page}`;
      if (totalButtonsUsed < MAX_UPCOMING_BUTTON_ROWS && fitsCb(aCb) && fitsCb(dCb)) {
        const row: Btn[] = [
          { text: `✅ #${num}`, callback_data: aCb },
          { text: `❌ #${num}`, callback_data: dCb },
        ];
        if (fitsCb(vCb)) row.push({ text: `ℹ️ Info #${num}`, callback_data: vCb });
        keyboardRows.push(row);
        totalButtonsUsed += 1;
      }
    }
    const omitted = pendingTotal - (pendingOffset + shown);
    if (omitted > 0) {
      const more = `… (${omitted} more)`;
      lines.push(more);
      len += more.length + 1;
    }
  }

  if (data.confirmed.length > 0) {
    const header = `📅 Confirmed upcoming (${confirmedTotal}):`;
    if (len + header.length + 2 <= MAX_UPCOMING_TEXT - 40) {
      lines.push('', header);
      len += 2 + header.length;
      let shown = 0;
      for (let j = 0; j < data.confirmed.length; j++) {
        const b = data.confirmed[j];
        const num = confirmedOffset + j + 1;
        const slot = hostSlot(b);
        const callName = findCallType(b.type)?.name ?? `${b.type} min`;
        const line = `#${num} · ${slot.day} ${slot.times} ${HOST_TIME_ZONE_LABEL} · ${b.guest_name} (${callName})`;
        if (len + line.length + 1 > MAX_UPCOMING_TEXT - 48) break;
        lines.push(line);
        len += line.length + 1;
        shown += 1;
        const hcCb = `hc:${b.public_id}:r${b.reschedule_count}`;
        const vCb = `uv:${b.public_id}:${page}`;
        if (totalButtonsUsed < MAX_UPCOMING_BUTTON_ROWS && fitsCb(hcCb)) {
          const row: Btn[] = [];
          const meetUrl = safeHttpUrl(b.meet_url);
          if (meetUrl) row.push({ text: `🎥 Meet #${num}`, url: meetUrl });
          if (fitsCb(vCb)) row.push({ text: `ℹ️ Info #${num}`, callback_data: vCb });
          row.push({ text: meetUrl ? `🚫 #${num}` : `🚫 Cancel #${num}`, callback_data: hcCb });
          keyboardRows.push(row);
          totalButtonsUsed += 1;
        }
      }
      const omitted = confirmedTotal - (confirmedOffset + shown);
      if (omitted > 0) {
        lines.push(`… (${omitted} more)`);
      }
    } else {
      lines.push(`… (${confirmedTotal} more confirmed)`);
    }
  }

  if (totalPages > 1) {
    const navRow: Btn[] = [];
    if (page > 0) navRow.push({ text: '← Prev', callback_data: `hub:up:${page - 1}` });
    navRow.push({ text: '🔄 Refresh', callback_data: `hub:up:${page}` });
    if (page + 1 < totalPages) navRow.push({ text: 'Next →', callback_data: `hub:up:${page + 1}` });
    keyboardRows.push(navRow);
    keyboardRows.push([
      { text: '🔄 Sync Cal', callback_data: 'hub:sync' },
      { text: '← Back to Hub', callback_data: 'hub:home' },
    ]);
  } else {
    keyboardRows.push([
      { text: '🔄 Refresh', callback_data: 'hub:up' },
      { text: '🔄 Sync', callback_data: 'hub:sync' },
      { text: '← Hub', callback_data: 'hub:home' },
    ]);
  }
  return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboardRows } };
}

/** Full booking details screen opened in place from `/upcoming` `Info #N` (`uv:<pub>:<page>`; DD-49, DD-50). */
export function upcomingDetailMessage(
  b: BookingRow,
  page: number,
  nowMs: number,
  history?: GuestHistorySummary | null,
) {
  const call = findCallType(b.type);
  const callLabel = call ? `${call.name}, ${call.minutes} min` : `${b.type} min`;
  const heading =
    b.status === 'pending'
      ? `Waiting request · ${callLabel}`
      : b.status === 'confirmed'
        ? `Confirmed call · ${callLabel}`
        : `Call (${b.status}) · ${callLabel}`;
  const blocks = requestBlocks(b, heading, history);
  if (b.status === 'pending') {
    blocks.push(expiryHint(b, nowMs));
  } else if (b.status === 'confirmed') {
    blocks.push('Confirmed on Google Calendar.');
  }
  type Btn = { text: string; callback_data?: string; url?: string };
  const rows: Btn[][] = [];
  if (b.status === 'pending') {
    rows.push([
      { text: '✅ Approve', callback_data: `a:${b.public_id}:r${b.reschedule_count}` },
      { text: '❌ Decline', callback_data: `d:${b.public_id}:r${b.reschedule_count}` },
    ]);
  } else if (b.status === 'confirmed') {
    const meetUrl = safeHttpUrl(b.meet_url);
    const actionRow: Btn[] = [];
    if (meetUrl) actionRow.push({ text: '🎥 Join Meet', url: meetUrl });
    actionRow.push({ text: '🚫 Cancel call', callback_data: `hc:${b.public_id}:r${b.reschedule_count}` });
    rows.push(actionRow);
  }
  rows.push(calendarButton(b));
  rows.push([
    { text: '← Upcoming', callback_data: page > 0 ? `hub:up:${page}` : 'hub:up' },
    { text: '← Hub', callback_data: 'hub:home' },
  ]);
  return { text: blocks.join('\n\n'), reply_markup: { inline_keyboard: rows } };
}

/** Confirmation prompt shown after tapping Cancel (`hc:`) on a confirmed call (DD-46). */
export function hostCancelConfirmMessage(b: BookingRow) {
  const slot = hostSlot(b);
  const call = findCallType(b.type);
  const callLabel = call ? `${call.name}, ${call.minutes} min` : `${b.type} min`;
  const text = [
    'Cancel confirmed call?',
    '',
    `${slot.day} · ${slot.times} ${HOST_TIME_ZONE_LABEL} · ${b.guest_name} (${callLabel})`,
    '',
    'Tap Confirm cancel to remove it from Google Calendar, or reply to this message with a personal note to cancel and email the guest.',
  ].join('\n');
  return {
    text,
    reply_markup: {
      inline_keyboard: [
        [
          { text: 'Confirm cancel', callback_data: `hcc:${b.public_id}:r${b.reschedule_count}` },
          { text: 'Back', callback_data: `hcb:${b.public_id}:r${b.reschedule_count}` },
        ],
      ],
    },
  };
}

/** Compact 2-step Decline confirmation shown when tapping Decline from `/upcoming` (DD-46). */
export function upcomingDeclineConfirmMessage(b: BookingRow) {
  const slot = hostSlot(b);
  const call = findCallType(b.type);
  const callLabel = call ? `${call.name}, ${call.minutes} min` : `${b.type} min`;
  const text = [
    'Decline call request?',
    '',
    `${slot.day} · ${slot.times} ${HOST_TIME_ZONE_LABEL} · ${b.guest_name} (${callLabel})`,
    '',
    'Tap Confirm decline to email the guest and release the slot, or Back to return to Upcoming calls.',
  ].join('\n');
  return {
    text,
    reply_markup: {
      inline_keyboard: [
        [
          { text: 'Confirm decline', callback_data: `dcu:${b.public_id}:r${b.reschedule_count}` },
          { text: 'Back', callback_data: `dbu:${b.public_id}:r${b.reschedule_count}` },
        ],
      ],
    },
  };
}

/** Plain-text pre-call brief sent 15–35 min before a confirmed call (DD-37, Phase 4, DD-49). */
export function formatPreCallBrief(b: BookingRow, nowMs: number, history?: GuestHistorySummary | null): string {
  const call = findCallType(b.type);
  if (!call) throw new Error(`unknown call type ${b.type}`);
  const slot = hostSlot(b);
  const mins = Math.max(1, Math.round((b.start_utc - nowMs) / MINUTE_MS));
  const langSuffix = CALL_LANGUAGES.length > 1 ? ` · Language: ${languageName(b.language)}` : '';
  const extraGuests = parseExtraGuests(b.extra_guests_json, b.guest_email);
  const historyLine = formatGuestHistoryLine(history);
  const header = [
    `Upcoming call in ~${mins} min · ${call.name} (${call.minutes} min)`,
    `${slot.times} ${HOST_TIME_ZONE_LABEL}${langSuffix}`,
    `${b.guest_name} · ${b.guest_email}`,
    ...(extraGuests.length ? [`Guests: ${extraGuests.join(', ')}`] : []),
    ...(b.link ? [b.link] : []),
    ...(historyLine ? [historyLine] : []),
  ].join('\n');
  return `${header}\n\n“${b.topic}”`;
}

/** Formats an integer host hour (0..23) as 'HH:00' (DD-47). */
export const formatDigestHour = (hour: number) => `${String(hour).padStart(2, '0')}:00`;

/** Plain-text expiring-soon reminder for a pending request within 3h of expiry (DD-47, Phase 8). */
export function formatExpiryReminder(b: BookingRow, nowMs: number): string {
  const slot = hostSlot(b);
  const leftMs = Math.max(MINUTE_MS, b.expires_at - nowMs);
  const hours = Math.floor((leftMs + MINUTE_MS) / HOUR_MS);
  const minutes = hours >= 1 ? hours * 60 : Math.ceil(leftMs / MINUTE_MS);
  return `Reminder: ${b.guest_name}’s request (${slot.day} · ${slot.times} ${HOST_TIME_ZONE_LABEL}) expires in ~${replyWindowText(minutes)} if you don’t decide.`;
}

const MAX_DIGEST_TEXT = 3960; // MAX_TELEGRAM_TEXT (4000) - 40 margin (DD-47 #10)

/** Plain-text Morning Agenda Digest truncated safely <= 3960 chars (DD-47, Phase 8). */
export function formatMorningAgenda(data: MorningAgendaData, nowMs: number): string {
  const lines: string[] = [`Good morning! Agenda for ${formatHostDayLabel(data.hostDate)} (${data.hostDate}):`];
  let len = lines[0].length;
  const hhmm = (ms: number) => formatInZone(ms, HOST_TIME_ZONE).slice(11);

  const appendSection = (header: string, items: string[], reserve: number, totalCount = items.length) => {
    const total = Math.max(items.length, totalCount);
    if (total === 0) return;
    if (len + header.length + 2 > MAX_DIGEST_TEXT - reserve - 24) {
      const summary = `… (${total} more)`;
      if (len + summary.length + 1 <= MAX_DIGEST_TEXT) {
        lines.push(summary);
        len += summary.length + 1;
      }
      return;
    }
    lines.push('', header);
    len += 2 + header.length;
    let shown = 0;
    for (const item of items) {
      const remaining = total - shown;
      const moreLen = `… (${remaining} more)`.length + 1;
      if (len + item.length + 1 + moreLen > MAX_DIGEST_TEXT - reserve) break;
      lines.push(item);
      len += item.length + 1;
      shown += 1;
    }
    if (shown < total) {
      const more = `… (${total - shown} more)`;
      lines.push(more);
      len += more.length + 1;
    }
  };

  const confirmedLines = data.confirmedToday.map((b) => {
    const slot = hostSlot(b);
    const call = findCallType(b.type);
    const label = call ? `${call.name}, ${call.minutes}m` : `${b.type}m`;
    return `- ${slot.times} ${HOST_TIME_ZONE_LABEL} · ${b.guest_name} (${label})`;
  });
  const pendingLines = data.pendingAll.map((b) => {
    const slot = hostSlot(b);
    const callName = findCallType(b.type)?.name ?? `${b.type}m`;
    return `- ${slot.day} ${slot.times} ${HOST_TIME_ZONE_LABEL} · ${b.guest_name} (${callName}) · expires in ${shortExpiryLeft(b.expires_at - nowMs)}`;
  });
  const pendingTotal = Math.max(pendingLines.length, data.pendingTotal ?? pendingLines.length);
  const busyLines = data.busyToday.map((b) => {
    const rep = b.recurrenceLabel ? ` (${b.recurrenceLabel})` : '';
    return `- ${hhmm(b.start)}–${hhmm(b.end)}${rep} — ${b.title}`;
  });

  const reserveAfterConfirmed = (pendingTotal > 0 ? 120 : 0) + (busyLines.length > 0 ? 80 : 0);
  appendSection(`Confirmed calls today (${confirmedLines.length}):`, confirmedLines, reserveAfterConfirmed);
  const reserveAfterPending = busyLines.length > 0 ? 80 : 0;
  appendSection(`Waiting for approval (${pendingTotal}):`, pendingLines, reserveAfterPending, pendingTotal);
  appendSection(`Busy blocks today (${busyLines.length}):`, busyLines, 0);

  if (data.paused) {
    const untilPart = data.pauseUntilUtc
      ? ` until ${formatHostDayLabel(formatInZone(data.pauseUntilUtc, HOST_TIME_ZONE).slice(0, 10))} ${formatInZone(data.pauseUntilUtc, HOST_TIME_ZONE).slice(11)} ${HOST_TIME_ZONE_LABEL}`
      : '';
    const note = `⏸ Bookings are currently paused${untilPart}.`;
    if (len + note.length + 2 <= MAX_DIGEST_TEXT) {
      lines.push('', note);
    }
  }

  const out = lines.join('\n');
  return out.length <= MAX_DIGEST_TEXT ? out : `${out.slice(0, MAX_DIGEST_TEXT - 1)}…`;
}

/** Inline menu for `/digest` (DD-47, Phase 8, DD-49, DD-50). */
export function digestMenuMessage(enabled: boolean, hour: number, withHubBack = false) {
  const hourStr = formatDigestHour(hour);
  const text = enabled
    ? `Morning digest: On (${hourStr} ${HOST_TIME_ZONE_LABEL})`
    : `Morning digest: Off (${hourStr} ${HOST_TIME_ZONE_LABEL} when enabled)`;
  const rows: Array<Array<{ text: string; callback_data: string }>> = [
    [
      { text: `${enabled ? '✓ ' : ''}☀️ On`, callback_data: 'dg:1' },
      { text: `${!enabled ? '✓ ' : ''}🔕 Off`, callback_data: 'dg:0' },
    ],
    [
      { text: `${hour === 7 ? '✓ ' : ''}07:00`, callback_data: 'dgh:7' },
      { text: `${hour === 8 ? '✓ ' : ''}08:00`, callback_data: 'dgh:8' },
      { text: `${hour === 9 ? '✓ ' : ''}09:00`, callback_data: 'dgh:9' },
    ],
    [{ text: '👀 Send preview', callback_data: 'dg:test' }],
  ];
  if (withHubBack) rows.push(MORE_HUB_ROW);
  return {
    text,
    reply_markup: { inline_keyboard: rows },
  };
}

/** Compact 2-line Pinned Live Status Bar text & 2x2 mobile keyboard (DD-49, DD-50). */
export function formatPinnedStatusBar(data: PinnedStatusData): string {
  const badge = data.paused
    ? data.pauseUntilUtc
      ? `⏸ Paused (until ${formatHostDayLabel(formatInZone(data.pauseUntilUtc, HOST_TIME_ZONE).slice(0, 10))})`
      : '⏸ Paused'
    : '🟢 Open';
  const nextPart = data.nextToday
    ? ` (next ${formatInZone(data.nextToday.start_utc, HOST_TIME_ZONE).slice(11)} ${data.nextToday.guest_name})`
    : '';
  const todayPart =
    data.confirmedTodayCount === 1
      ? `Today: 1 call${nextPart}`
      : `Today: ${data.confirmedTodayCount} calls${nextPart}`;
  const updated = formatInZone(data.nowMs, HOST_TIME_ZONE).slice(11);
  const digestPart = data.digestEnabled ? `☀️ ${formatDigestHour(data.digestHour)}` : '🔕 Digest Off';
  return [
    `${badge} · ${data.pendingCount} pending · ${todayPart}`,
    `Notice ${data.noticeHours}h · Cap ${data.dailyCap}/d · ${digestPart} · ${updated} ${HOST_TIME_ZONE_LABEL}`,
  ].join('\n');
}

export function pinnedStatusKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: '🎛 Open Hub', callback_data: 'hub:open' },
        { text: '📅 Upcoming', callback_data: 'hub:up' },
      ],
      [
        { text: '⛔ Block busy', callback_data: 'b:d:0' },
        { text: '🔄 Refresh', callback_data: 'hub:pinref' },
      ],
    ],
  };
}

const QUIET_PRESETS: ReadonlyArray<{ label: string; startMin: number; endMin: number }> = [
  { label: '22:00–07:00', startMin: 22 * 60, endMin: 7 * 60 },
  { label: '23:00–07:30', startMin: 23 * 60, endMin: 7 * 60 + 30 },
  { label: '23:30–08:00', startMin: 23 * 60 + 30, endMin: 8 * 60 },
];

/** Quiet Hours configuration menu (2-column mobile grid; DD-49, DD-50). */
export function quietHoursMenuMessage(q: QuietHoursSettings, withHubBack = false) {
  const win = `${formatBusyMinutes(q.startMin)}–${formatBusyMinutes(q.endMin)}`;
  const text = [
    q.enabled ? `Quiet hours: On (${win} ${HOST_TIME_ZONE_LABEL})` : `Quiet hours: Off (${win} ${HOST_TIME_ZONE_LABEL} when enabled)`,
    HUB_DIVIDER,
    'Non-urgent alerts arrive silently during quiet hours. Urgent Pre-call Briefs always notify.',
    'Tip: /quiet 22:30-07:00 sets a custom window.',
  ].join('\n');
  const presetBtns = QUIET_PRESETS.map((p) => ({
    text: `${q.startMin === p.startMin && q.endMin === p.endMin ? '✓ ' : ''}${p.label}`,
    callback_data: `qhw:${p.startMin}:${p.endMin}`,
  }));
  const rows: Array<Array<{ text: string; callback_data: string }>> = [
    [
      { text: `${q.enabled ? '✓ ' : ''}🌙 On`, callback_data: 'qh:1' },
      { text: `${!q.enabled ? '✓ ' : ''}🔕 Off`, callback_data: 'qh:0' },
    ],
    presetBtns.slice(0, 2),
    presetBtns.slice(2),
  ];
  if (withHubBack) rows.push(MORE_HUB_ROW);
  return { text, reply_markup: { inline_keyboard: rows } };
}

/** Timed auto-resume Pause menu (2-column mobile grid; DD-49, DD-50). */
export function timedPauseMenuMessage(paused: boolean, pauseUntilUtc: number | null, pauseMessage: string, withHubBack = true) {
  const statusLine = paused
    ? pauseUntilUtc
      ? `⏸ Paused until ${formatHostDayLabel(formatInZone(pauseUntilUtc, HOST_TIME_ZONE).slice(0, 10))} ${formatInZone(pauseUntilUtc, HOST_TIME_ZONE).slice(11)} ${HOST_TIME_ZONE_LABEL}.`
      : '⏸ Paused (manual resume).'
    : '🟢 Bookings are currently open.';
  const lines = ['Timed pause', HUB_DIVIDER, '', statusLine];
  if (paused && pauseMessage) lines.push(`Message: ${pauseMessage}`);
  lines.push('', 'Pick how long to pause new bookings (auto-resumes automatically):');
  const rows: Array<Array<{ text: string; callback_data: string }>> = [
    [
      { text: '🌅 Until tmr 09:00', callback_data: 'pt:1d' },
      { text: '📅 3 days', callback_data: 'pt:3d' },
    ],
    [
      { text: '🗓 1 week', callback_data: 'pt:7d' },
      { text: '⏸ Manual resume', callback_data: 'pt:0' },
    ],
  ];
  if (paused) rows.push([{ text: '▶️ Resume now', callback_data: 'p:0' }]);
  if (withHubBack) rows.push(MORE_HUB_ROW);
  return { text: lines.join('\n'), reply_markup: { inline_keyboard: rows } };
}

export const HOURS_PRESETS: ReadonlyArray<{
  code: string;
  label: string;
  windows: ReadonlyArray<{ startMin: number; endMin: number }>;
}> = [
  { code: 'am', label: '🌅 Morning (09:00–12:00)', windows: [{ startMin: 9 * 60, endMin: 12 * 60 }] },
  { code: 'pm', label: '☀️ Afternoon (13:30–17:00)', windows: [{ startMin: 13 * 60 + 30, endMin: 17 * 60 }] },
  { code: 'half', label: '🌤 Half day (09:00–13:00)', windows: [{ startMin: 9 * 60, endMin: 13 * 60 }] },
  { code: 'late', label: '🌆 Late (14:00–19:00)', windows: [{ startMin: 14 * 60, endMin: 19 * 60 }] },
  {
    code: 'split',
    label: '✂️ Split (09–12, 14–17)',
    windows: [
      { startMin: 9 * 60, endMin: 12 * 60 },
      { startMin: 14 * 60, endMin: 17 * 60 },
    ],
  },
];

/** 7-day date picker for interactive `/hours` (DD-49, DD-50). */
export function hoursDatePickerMessage(today: string, withHubBack = false) {
  const buttons: Array<{ text: string; callback_data: string }> = [];
  for (let i = 0; i < 7; i++) {
    const date = addCalendarDays(today, i);
    buttons.push({ text: shortPickerDay(date, i), callback_data: `hr:d:${date}` });
  }
  const rows: Array<Array<{ text: string; callback_data: string }>> = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
  if (withHubBack) rows.push(MORE_HUB_ROW);
  return {
    text: `Pick custom hours · Step 1 of 2\n${HUB_DIVIDER}\nChoose a date (or type /hours YYYY-MM-DD 10:00-12:00,14:00-16:00):`,
    reply_markup: { inline_keyboard: rows },
  };
}

/** Preset windows picker for interactive `/hours` Step 2 (DD-49, DD-50). */
export function hoursPresetPickerMessage(date: string) {
  const rows: Array<Array<{ text: string; callback_data: string }>> = HOURS_PRESETS.map((p) => [
    { text: p.label, callback_data: `hr:p:${date}:${p.code}` },
  ]);
  rows.push([
    { text: '← Dates', callback_data: 'hub:hours' },
    { text: '← Hub', callback_data: 'hub:home' },
  ]);
  return {
    text: `Pick custom hours · Step 2 of 2\n${HUB_DIVIDER}\n${formatHostDayLabel(date)} (${date}) ${HOST_TIME_ZONE_LABEL}\nOr type /hours ${date} HH:MM-HH:MM[,HH:MM-HH:MM]`,
    reply_markup: { inline_keyboard: rows },
  };
}

/** Inline duration & horizon switcher keyboard for `/slots` (DD-49, DD-50). */
export function slotsKeyboard(type: 30 | 60, days: number, withHubBack = true) {
  const rows: Array<Array<{ text: string; callback_data: string }>> = [
    [
      { text: `${type === 30 ? '✓ ' : ''}30 min`, callback_data: `sl:30:${days}` },
      { text: `${type === 60 ? '✓ ' : ''}60 min`, callback_data: `sl:60:${days}` },
    ],
    [
      { text: `${days === 3 ? '✓ ' : ''}3d`, callback_data: `sl:${type}:3` },
      { text: `${days === 7 ? '✓ ' : ''}7d`, callback_data: `sl:${type}:7` },
      { text: `${days === 14 ? '✓ ' : ''}14d`, callback_data: `sl:${type}:14` },
    ],
  ];
  if (withHubBack) rows.push(BACK_TO_HUB_ROW);
  return { inline_keyboard: rows };
}

/** 7-day date picker for interactive `/troubleshoot` (DD-49, DD-50). */
export function troubleshootDatePickerMessage(today: string) {
  const buttons: Array<{ text: string; callback_data: string }> = [];
  for (let i = 0; i < 7; i++) {
    const date = addCalendarDays(today, i);
    buttons.push({ text: shortPickerDay(date, i), callback_data: `ts:${date}:30` });
  }
  const rows: Array<Array<{ text: string; callback_data: string }>> = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
  rows.push(MORE_HUB_ROW);
  return {
    text: `Troubleshoot slots\n${HUB_DIVIDER}\nPick a date to inspect why each slot is free or blocked:`,
    reply_markup: { inline_keyboard: rows },
  };
}

export function troubleshootResultKeyboard(date: string, type: 30 | 60) {
  return {
    inline_keyboard: [
      [
        { text: `${type === 30 ? '✓ ' : ''}30 min`, callback_data: `ts:${date}:30` },
        { text: `${type === 60 ? '✓ ' : ''}60 min`, callback_data: `ts:${date}:60` },
      ],
      [
        { text: '← Dates', callback_data: 'hub:ts' },
        { text: '← Hub', callback_data: 'hub:home' },
      ],
    ],
  };
}

/** Booking volume & outcome stats message for `/stats` (DD-49, DD-50). */
export function statsMessage(stats: BookingStatsSummary) {
  const decided = stats.confirmed + stats.declined + stats.expired;
  const approvalPct = decided > 0 ? Math.round((stats.confirmed / decided) * 100) : null;
  const typeSummary = Object.entries(stats.byType)
    .map(([mins, count]) => `${mins}m: ${count}`)
    .join(' · ');
  const lines = [
    `📈 Booking stats (last ${stats.days} days)`,
    HUB_DIVIDER,
    '',
    `Total requests: ${stats.total}`,
    `✅ Confirmed: ${stats.confirmed}${approvalPct !== null ? ` (${approvalPct}% of decided)` : ''}`,
    `⏳ Pending: ${stats.pending}`,
    `✖ Declined: ${stats.declined} · Expired: ${stats.expired} · Cancelled: ${stats.cancelled}`,
    `Rescheduled: ${stats.rescheduled} · Via invite link: ${stats.viaInvite}`,
    ...(typeSummary ? [`Confirmed by duration: ${typeSummary}`] : []),
  ];
  return {
    text: lines.join('\n'),
    reply_markup: {
      inline_keyboard: [
        [
          { text: `${stats.days === 7 ? '✓ ' : ''}7d`, callback_data: 'hub:stats:7' },
          { text: `${stats.days === 30 ? '✓ ' : ''}30d`, callback_data: 'hub:stats:30' },
          { text: `${stats.days === 90 ? '✓ ' : ''}90d`, callback_data: 'hub:stats:90' },
        ],
        MORE_HUB_ROW,
      ],
    },
  };
}

/** Live System Health & Diagnostics screen (DD-49, DD-50). */
export function healthMessage(data: HealthViewData) {
  const gcalLine = !data.googleReady
    ? '⚪ Google Calendar: not configured'
    : data.googleOk === true
      ? `🟢 Google Calendar: OK (${data.calendarIds.length} calendar${data.calendarIds.length === 1 ? '' : 's'})`
      : data.googleOk === false
        ? `🔴 Google Calendar: ERROR (${data.googleError ?? 'unavailable'})`
        : `🟢 Google Calendar: configured (${data.calendarIds.length} calendar${data.calendarIds.length === 1 ? '' : 's'})`;
  const cronLine = data.telemetry.lastCronOkAt
    ? (() => {
        const minsAgo = Math.max(0, Math.round((data.nowMs - data.telemetry.lastCronOkAt) / MINUTE_MS));
        const at = formatInZone(data.telemetry.lastCronOkAt, HOST_TIME_ZONE).slice(11);
        return `Last cron heartbeat: ${at} ${HOST_TIME_ZONE_LABEL} (${minsAgo}m ago)`;
      })()
    : 'Last cron heartbeat: not recorded yet';
  const lines = [
    '🩺 System health & sync',
    HUB_DIVIDER,
    '',
    gcalLine,
    `${data.resendReady ? '🟢' : '🔴'} Resend email: ${data.resendReady ? 'configured' : 'missing key'}`,
    `${data.telegramReady ? '🟢' : '🔴'} Telegram bot: ${data.telegramReady ? 'configured' : 'missing config'}`,
    `${data.manageSecretReady ? '🟢' : '🟡'} Manage links secret: ${data.manageSecretReady ? 'configured' : 'legacy random tokens'}`,
    cronLine,
    `Alert state: ${data.telemetry.gcalAlertActive ? '🔴 Google outage active' : '🟢 Normal'}`,
    '',
    `Upcoming: ${data.upcomingCounts.pending} pending · ${data.upcomingCounts.confirmed} confirmed`,
    `Active invite links: ${data.activeLinks} · Pending busy sync: ${data.unresolvedBusyCount}`,
    `Quiet hours: ${data.quiet.enabled ? `On (${formatBusyMinutes(data.quiet.startMin)}–${formatBusyMinutes(data.quiet.endMin)})` : 'Off'} · Pin bar: ${data.pinnedActive ? 'On' : 'Off'}`,
  ];
  return {
    text: lines.join('\n'),
    reply_markup: {
      inline_keyboard: [
        [
          { text: '🔄 Sync now', callback_data: 'hub:sync' },
          { text: '🔄 Refresh', callback_data: 'hub:health' },
        ],
        MORE_HUB_ROW,
      ],
    },
  };
}

function briefKeyboard(b: Pick<BookingRow, 'start_utc' | 'meet_url'>) {
  const calendar = calendarButton(b);
  const meetUrl = b.meet_url && /^https?:\/\//i.test(b.meet_url) ? b.meet_url : null;
  return {
    inline_keyboard: meetUrl ? [[{ text: 'Join Google Meet', url: meetUrl }], calendar] : [calendar],
  };
}

// The /notice menu (DD-31, DD-49): the current notice and one row of four buttons; the current one starts with a check mark.
export function noticeMenuMessage(current: NoticeHours, withHubBack = false) {
  const buttons = NOTICE_HOURS_CHOICES.map((h) => ({ text: `${h === current ? '✓ ' : ''}${h}h`, callback_data: `n:${h}` }));
  const rows: Array<Array<{ text: string; callback_data: string }>> = [buttons];
  if (withHubBack) rows.push(BACK_TO_HUB_ROW);
  return {
    text: `Booking notice is now ${noticeText(current)}. Pick a new value:`,
    reply_markup: { inline_keyboard: rows },
  };
}
const noticeMenu = (current: NoticeHours) => noticeMenuMessage(current, false);

// The /cap menu (Phase 2, DD-49): the current daily cap and one row of six buttons; the current one starts with a check mark.
export function capMenuMessage(current: DailyCap, withHubBack = false) {
  const buttons = DAILY_CAP_CHOICES.map((c) => ({ text: `${c === current ? '✓ ' : ''}${c}`, callback_data: `c:${c}` }));
  const rows: Array<Array<{ text: string; callback_data: string }>> = [buttons];
  if (withHubBack) rows.push(BACK_TO_HUB_ROW);
  return {
    text: `Daily cap is now ${capText(current)}. Pick a new value:`,
    reply_markup: { inline_keyboard: rows },
  };
}
const capMenu = (current: DailyCap) => capMenuMessage(current, false);

function pausedNotice(reason: string) {
  const text = reason ? `Bookings are now paused.\nMessage: ${reason}` : 'Bookings are now paused.';
  return {
    text,
    reply_markup: { inline_keyboard: [[{ text: 'Resume bookings', callback_data: 'p:0' }]] },
  };
}

const MAX_ACTIVE_LINKS_TEXT = 3900;
const MAX_CALLBACK_DATA = 64;

/** Formats active invite links and per-link inline Revoke buttons for `/links` (Phase 5, DD-49). */
export function activeLinksMessage(links: readonly InviteLinkRow[], siteUrl: string, withHubBack = false) {
  if (links.length === 0) {
    return {
      text: 'No active invite links. Create one with /link <15|30|45|60> [vip].',
      reply_markup: {
        inline_keyboard: withHubBack
          ? [[{ text: '🔗 New link', callback_data: 'hub:link' }], MORE_HUB_ROW]
          : ([] as Array<Array<{ text: string; callback_data: string }>>),
      },
    };
  }
  const base = siteUrl.replace(/\/$/, '');
  const header = `Active invite links (${links.length}):`;
  const lines: string[] = [header, ''];
  const keyboard: Array<Array<{ text: string; callback_data: string }>> = [];
  let length = header.length + 2;
  let omitted = 0;

  for (let i = 0; i < links.length; i++) {
    const link = links[i];
    const flags: string[] = [`${link.type} min`];
    if (link.auto_approve === 1) flags.push('VIP');
    else if (link.ignore_notice === 1) flags.push('no notice');
    const expDay = formatHostDayLabel(formatInZone(link.expires_at, HOST_TIME_ZONE).slice(0, 10));
    const entry = `${i + 1}. ${link.label} (${flags.join(', ')}) · ${link.uses_count}/${link.max_uses} used · expires ${expDay}\n   ${base}/invite?code=${link.code}`;
    if (length + entry.length + 1 > MAX_ACTIVE_LINKS_TEXT) {
      omitted = links.length - i;
      break;
    }
    lines.push(entry);
    length += entry.length + 1;
    const cbData = `rev:${link.code}`;
    if (cbData.length <= MAX_CALLBACK_DATA) {
      keyboard.push([
        {
          text: `Revoke #${i + 1} (${link.auto_approve === 1 ? 'VIP ' : ''}${link.type}m)`,
          callback_data: cbData,
        },
      ]);
    }
  }
  if (omitted > 0) lines.push(`… (${omitted} more)`);
  if (withHubBack) {
    keyboard.push([{ text: '🔗 New link', callback_data: 'hub:link' }]);
    keyboard.push(MORE_HUB_ROW);
  }
  return {
    text: lines.join('\n'),
    reply_markup: { inline_keyboard: keyboard },
  };
}

// ---- /busy interactive picker & list builders (DD-45, Phase 6; plain text only, every callback_data <= 64 bytes) ----

export type InlineButton =
  | { text: string; callback_data: string }
  | { text: string; url: string }
  | { text: string; web_app: { url: string } };

const BUSY_DURATION_OPTIONS: ReadonlyArray<{ mins: number; label: string }> = [
  { mins: 30, label: '30m' },
  { mins: 60, label: '1h' },
  { mins: 90, label: '1.5h' },
  { mins: 120, label: '2h' },
  { mins: 150, label: '2.5h' },
  { mins: 180, label: '3h' },
  { mins: 210, label: '3.5h' },
  { mins: 240, label: '4h' },
  { mins: 270, label: '4.5h' },
  { mins: 300, label: '5h' },
];
const BUSY_DAYS_PER_PAGE = 7;
const BUSY_MAX_DAY_OFFSET = 30;
const BUSY_MAX_PAGE = Math.floor(BUSY_MAX_DAY_OFFSET / BUSY_DAYS_PER_PAGE); // 4

function formatOverlapWarning(overlaps: readonly OverlapBooking[]): string {
  if (overlaps.length === 0) return '';
  const lines = ['Warning: overlaps existing booking(s) (not cancelled):'];
  const shown = overlaps.slice(0, 5);
  for (const o of shown) {
    const slot = hostSlot(o);
    lines.push(`- ${slot.day} · ${slot.times} — ${o.guest_name} (${o.status})`);
  }
  if (overlaps.length > shown.length) lines.push(`… (${overlaps.length - shown.length} more)`);
  return lines.join('\n');
}

export function busyDatePickerMessage(
  today: string,
  page: number,
  activeCount: number | null,
  opId: string,
  webAppUrl?: string | null,
) {
  const p = Math.max(0, Math.min(BUSY_MAX_PAGE, page));
  const startOffset = p * BUSY_DAYS_PER_PAGE;
  const endOffset = Math.min(BUSY_MAX_DAY_OFFSET, startOffset + BUSY_DAYS_PER_PAGE - 1);
  const dayButtons: InlineButton[] = [];
  for (let offset = startOffset; offset <= endOffset; offset++) {
    const date = addCalendarDays(today, offset);
    const label = formatHostDayLabel(date);
    const text = offset === 0 ? `Today · ${label}` : offset === 1 ? `Tomorrow · ${label}` : label;
    dayButtons.push({ text, callback_data: `b:dt:${date}:${opId}` });
  }
  const rows: InlineButton[][] = [];
  if (webAppUrl && webAppUrl.startsWith('https://')) {
    rows.push([{ text: '📅 Open visual timeline', web_app: { url: webAppUrl } }]);
  }
  for (let i = 0; i < dayButtons.length; i += 2) rows.push(dayButtons.slice(i, i + 2));
  const nav: InlineButton[] = [];
  if (p > 0) nav.push({ text: '← Prev', callback_data: `b:d:${p - 1}:${opId}` });
  if (p < BUSY_MAX_PAGE) nav.push({ text: 'Next →', callback_data: `b:d:${p + 1}:${opId}` });
  if (nav.length) rows.push(nav);
  rows.push([
    { text: activeCount !== null && activeCount > 0 ? `Active blocks (${activeCount})` : 'Active blocks', callback_data: `b:ls:${opId}` },
    { text: 'Cancel', callback_data: `b:x:${opId}` },
  ]);
  const text = [
    `Block busy time · Step 1 of 4: Pick a date (${HOST_TIME_ZONE_LABEL} time)`,
    'Tip: You can also type e.g. /busy 14:00-16:00 Team sync',
  ].join('\n');
  return { text, reply_markup: { inline_keyboard: rows } };
}

export function busyStartPickerMessage(
  date: string,
  nowMs: number,
  opId: string,
  calendarBusy?: DayCalendarBusy,
  showAll = false,
) {
  const calendarLoaded = calendarBusy !== undefined && !calendarBusy.unavailable;
  const mergedBusy = calendarLoaded ? clipAndMergeDayBusy(date, calendarBusy.intervals) : [];
  const timeButtons: InlineButton[] = [];
  let hiddenBusyCount = 0;
  for (let m = OPEN_START_MIN; m <= OPEN_END_MIN - START_STEP_MIN; m += START_STEP_MIN) {
    const slotStart = hostTimeToMs(date, m);
    if (slotStart <= nowMs) continue;
    const slotEnd = hostTimeToMs(date, m + START_STEP_MIN);
    const alreadyBusy = mergedBusy.length > 0 && isRangeFullyCovered(slotStart, slotEnd, mergedBusy);
    if (alreadyBusy) {
      hiddenBusyCount += 1;
      if (!showAll) continue;
      timeButtons.push({ text: `⛔ ${formatBusyMinutes(m)}`, callback_data: `b:s:${date}:${m}:${opId}` });
      continue;
    }
    const label = calendarLoaded ? `🟢 ${formatBusyMinutes(m)}` : formatBusyMinutes(m);
    timeButtons.push({ text: label, callback_data: `b:s:${date}:${m}:${opId}` });
  }
  const cols = calendarLoaded ? 3 : 4;
  const rows: InlineButton[][] = [];
  for (let i = 0; i < timeButtons.length; i += cols) rows.push(timeButtons.slice(i, i + cols));
  if (calendarLoaded && !showAll && mergedBusy.length > 0) {
    for (const gap of computeBlockableFreeGaps(date, mergedBusy, nowMs)) {
      const range = `${formatBusyMinutes(gap.startMin)}–${formatBusyMinutes(gap.endMin)}`;
      const dur = formatBusyDuration(gap.start, gap.end);
      rows.push([
        {
          text: `⛔ Block ${range} (${dur})`,
          callback_data: `b:e:${date}:${gap.startMin}:${gap.endMin}:${opId}`,
        },
      ]);
    }
  }
  const canFullDay = hostTimeToMs(date, OPEN_END_MIN) > nowMs;
  const remainingOpenStart = Math.max(hostTimeToMs(date, OPEN_START_MIN), nowMs);
  const fullDayAlreadyBusy =
    hiddenBusyCount > 0 &&
    (timeButtons.length === 0 ||
      (mergedBusy.length > 0 && isRangeFullyCovered(remainingOpenStart, hostTimeToMs(date, OPEN_END_MIN), mergedBusy)));
  if (canFullDay && (showAll || !fullDayAlreadyBusy)) {
    rows.push([
      {
        text: `Full day (${formatBusyMinutes(OPEN_START_MIN)}–${formatBusyMinutes(OPEN_END_MIN)})`,
        callback_data: `b:all:${date}:${opId}`,
      },
    ]);
  }
  if (hiddenBusyCount > 0) {
    rows.push([
      showAll
        ? { text: 'Free times only', callback_data: `b:dt:${date}:${opId}` }
        : { text: 'Show all times (incl. busy)', callback_data: `b:dta:${date}:${opId}` },
    ]);
  }
  rows.push([
    { text: '← Dates', callback_data: `b:d:0:${opId}` },
    { text: 'Cancel', callback_data: `b:x:${opId}` },
  ]);
  const lines: string[] = [
    `⛔ Block busy · ${formatHostDayLabel(date)} (${HOST_TIME_ZONE_LABEL})`,
    'Step 2 of 4 · Pick start time',
  ];
  if (calendarBusy?.unavailable) {
    lines.push(HUB_DIVIDER, '⚠️ Couldn’t load Google Calendar busy times — showing all open times.');
  } else if (calendarLoaded) {
    lines.push(HUB_DIVIDER, formatDayTimeline(date, mergedBusy, calendarBusy.events));
    if (hiddenBusyCount > 0) {
      if (showAll) {
        lines.push('', 'Showing all times (⛔ busy · 🟢 free).');
      } else if (timeButtons.length === 0) {
        lines.push(
          '',
          'All remaining open hours are already busy on Google Calendar. Tap "Show all times" if you still want to add a recurring or overlapping block.',
        );
      }
    }
  }
  if (timeButtons.length === 0 && hiddenBusyCount === 0) {
    lines.push('', 'No open-hour start times left on this date. Pick another date or type /busy HH:MM-HH:MM.');
  }
  return { text: lines.join('\n'), reply_markup: { inline_keyboard: rows } };
}

export function busyDurationPickerMessage(
  date: string,
  startMin: number,
  nowMs: number,
  opId: string,
  calendarBusy?: DayCalendarBusy,
) {
  const calendarLoaded = calendarBusy !== undefined && !calendarBusy.unavailable;
  const mergedBusy = calendarLoaded ? clipAndMergeDayBusy(date, calendarBusy.intervals) : [];
  const startMs = hostTimeToMs(date, startMin);
  const buttons: InlineButton[] = [];
  const usedEnds = new Set<number>();
  let anyOverlap = false;
  for (const opt of BUSY_DURATION_OPTIONS) {
    const endMin = startMin + opt.mins;
    if (endMin > 24 * 60) continue;
    const endMs = hostTimeToMs(date, endMin);
    if (endMs <= nowMs) continue;
    usedEnds.add(endMin);
    const overlaps = mergedBusy.length > 0 && hasIntervalOverlap(startMs, endMs, mergedBusy);
    if (overlaps) anyOverlap = true;
    buttons.push({
      text: overlaps ? `${opt.label} (→ ${formatBusyMinutes(endMin)}) ⚠️` : `${opt.label} (→ ${formatBusyMinutes(endMin)})`,
      callback_data: `b:e:${date}:${startMin}:${endMin}:${opId}`,
    });
  }
  const rows: InlineButton[][] = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
  const nextBusyMin = mergedBusy.length > 0 ? nextBusyStartMinAfter(date, startMin, mergedBusy) : null;
  if (
    nextBusyMin !== null &&
    nextBusyMin < OPEN_END_MIN &&
    !usedEnds.has(nextBusyMin) &&
    hostTimeToMs(date, nextBusyMin) > nowMs
  ) {
    usedEnds.add(nextBusyMin);
    rows.push([
      {
        text: `Until ${formatBusyMinutes(nextBusyMin)} (next busy)`,
        callback_data: `b:e:${date}:${startMin}:${nextBusyMin}:${opId}`,
      },
    ]);
  }
  if (startMin < OPEN_END_MIN && !usedEnds.has(OPEN_END_MIN) && hostTimeToMs(date, OPEN_END_MIN) > nowMs) {
    const untilOverlaps = mergedBusy.length > 0 && hasIntervalOverlap(startMs, hostTimeToMs(date, OPEN_END_MIN), mergedBusy);
    if (untilOverlaps) anyOverlap = true;
    rows.push([
      {
        text: untilOverlaps ? `Until ${formatBusyMinutes(OPEN_END_MIN)} ⚠️` : `Until ${formatBusyMinutes(OPEN_END_MIN)}`,
        callback_data: `b:e:${date}:${startMin}:${OPEN_END_MIN}:${opId}`,
      },
    ]);
  }
  rows.push([
    { text: '← Start time', callback_data: `b:dt:${date}:${opId}` },
    { text: 'Cancel', callback_data: `b:x:${opId}` },
  ]);
  const lines: string[] = [
    `⛔ Block busy · ${formatHostDayLabel(date)} (${HOST_TIME_ZONE_LABEL})`,
    `Step 3 of 4 · Duration from ${formatBusyMinutes(startMin)}`,
  ];
  if (calendarBusy?.unavailable) {
    lines.push(HUB_DIVIDER, '⚠️ Couldn’t load Google Calendar busy times.');
  } else if (calendarLoaded) {
    lines.push(HUB_DIVIDER, formatDayTimeline(date, mergedBusy, calendarBusy.events));
    if (anyOverlap) lines.push('', '(⚠️ = overlaps existing Calendar busy time)');
  }
  return { text: lines.join('\n'), reply_markup: { inline_keyboard: rows } };
}

export function busyReviewMessage(
  draft: BusyDraftRow,
  overlaps: readonly OverlapBooking[],
  adjustedNote?: string,
  overlapCheckFailed = false,
  calendarOverlaps: readonly BusyInterval[] = [],
) {
  const day = hostSlot(draft).day;
  const occDate = formatInZone(draft.start_utc, HOST_TIME_ZONE).slice(0, 10);
  const mergedCalOverlaps = calendarOverlaps.length > 0 ? clipAndMergeDayBusy(occDate, calendarOverlaps) : [];
  const times = `${formatBusyMinutes(draft.start_min)}–${formatBusyMinutes(draft.end_min)}`;
  const dur = formatBusyDuration(draft.start_utc, draft.end_utc);
  const repeatText = draft.recurrence_label ?? 'Once (no repeat)';
  const blocks = [
    'Block busy time · Step 4 of 4: Review',
    [
      `${day} · ${times} ${HOST_TIME_ZONE_LABEL} (${dur})`,
      `Repeat: ${repeatText}`,
      ...(adjustedNote ? [`Note: ${adjustedNote}`] : []),
    ].join('\n'),
  ];
  if (mergedCalOverlaps.length > 0) {
    blocks.push(`📅 Calendar already busy on ${day}: ${formatDayBusyRanges(occDate, mergedCalOverlaps)}`);
  }
  if (overlapCheckFailed) {
    blocks.push('Warning: could not verify overlapping bookings right now.');
  } else {
    const warning = formatOverlapWarning(overlaps);
    if (warning) blocks.push(warning);
  }
  blocks.push('Tap Save, or reply to this message with a task name (optional, max 120 chars).');
  const repeatBtn = draft.recurrence_label ? '↻ Repeat: Set' : '↻ Repeat: Once';
  const op = draft.op_id;
  const rev = draft.revision;
  return {
    text: blocks.join('\n\n'),
    reply_markup: {
      inline_keyboard: [
        [
          { text: '✓ Save', callback_data: `b:ok:${op}:${rev}` },
          { text: repeatBtn, callback_data: `b:rep:${op}:${rev}` },
        ],
        [
          { text: '← Back', callback_data: `b:back:${op}:${rev}` },
          { text: 'Cancel', callback_data: `b:x:${op}` },
        ],
      ],
    },
  };
}

export function busyRepeatMenuMessage(draft: BusyDraftRow) {
  const dayLabel = BUSY_WEEKDAY_LABELS[isoWeekdayOf(draft.host_date) - 1];
  const day = formatHostDayLabel(draft.host_date);
  const times = `${formatBusyMinutes(draft.start_min)}–${formatBusyMinutes(draft.end_min)}`;
  const op = draft.op_id;
  const rev = draft.revision;
  const text = [
    `Repeat schedule for ${day} · ${times} ${HOST_TIME_ZONE_LABEL}`,
    `Current: ${draft.recurrence_label ?? 'Once (no repeat)'}`,
  ].join('\n');
  return {
    text,
    reply_markup: {
      inline_keyboard: [
        [{ text: 'Once (no repeat)', callback_data: `b:rs:once:${op}:${rev}` }],
        [
          { text: '3 days', callback_data: `b:rs:d3:${op}:${rev}` },
          { text: '5 days', callback_data: `b:rs:d5:${op}:${rev}` },
          { text: '7 days', callback_data: `b:rs:d7:${op}:${rev}` },
        ],
        [
          { text: 'Weekdays · 4w', callback_data: `b:rs:wd4:${op}:${rev}` },
          { text: 'Weekdays · ongoing', callback_data: `b:rs:wd0:${op}:${rev}` },
        ],
        [
          { text: `Weekly (${dayLabel}) · 4w`, callback_data: `b:rs:wk4:${op}:${rev}` },
          { text: `Weekly (${dayLabel}) · ongoing`, callback_data: `b:rs:wk0:${op}:${rev}` },
        ],
        [
          { text: 'Custom days…', callback_data: `b:rcm:${op}:${rev}` },
          { text: '← Review', callback_data: `b:rs:keep:${op}:${rev}` },
        ],
      ],
    },
  };
}

export function busyCustomDaysMessage(draft: BusyDraftRow) {
  const mask = draft.custom_days_mask;
  const weeks = draft.custom_weeks;
  const op = draft.op_id;
  const rev = draft.revision;
  const dayBtn = (idx: number): InlineButton => ({
    text: `${(mask & (1 << idx)) !== 0 ? '✓ ' : ''}${BUSY_WEEKDAY_LABELS[idx]}`,
    callback_data: `b:rc:${idx}:${op}`,
  });
  const weekBtn = (w: 0 | 4 | 8, label: string): InlineButton => ({
    text: `${weeks === w ? '✓ ' : ''}${label}`,
    callback_data: `b:rw:${w}:${op}`,
  });
  const chosen = BUSY_WEEKDAY_LABELS.filter((_, i) => (mask & (1 << i)) !== 0);
  const text = [
    'Custom weekly repeat · Toggle weekdays and duration:',
    `Days: ${chosen.length ? chosen.join(', ') : 'none selected'}`,
    `Duration: ${weeks === 0 ? 'Ongoing' : `${weeks} weeks`}`,
  ].join('\n');
  return {
    text,
    reply_markup: {
      inline_keyboard: [
        [dayBtn(0), dayBtn(1), dayBtn(2), dayBtn(3)],
        [dayBtn(4), dayBtn(5), dayBtn(6)],
        [weekBtn(4, '4 wks'), weekBtn(8, '8 wks'), weekBtn(0, 'Ongoing')],
        [
          { text: 'Done', callback_data: `b:rd:${op}:${rev}` },
          { text: '← Repeat', callback_data: `b:rep:${op}:${rev}` },
        ],
      ],
    },
  };
}

export function busyRetryPromptMessage(block: BusyBlockRow, heading = 'Google error, try again.') {
  const text = [
    heading,
    '',
    formatBusySummaryLine(block),
    '',
    'Tap Retry save to resume without creating duplicates, or Cancel to clean up.',
  ].join('\n');
  return {
    text,
    reply_markup: {
      inline_keyboard: [
        [
          { text: 'Retry save', callback_data: `b:ret:${block.public_id}` },
          { text: 'Cancel', callback_data: `b:retx:${block.public_id}` },
        ],
      ],
    },
  };
}

export function busySavedMessage(
  block: BusyBlockRow,
  overlaps: readonly OverlapBooking[],
  autoAdvanced = false,
  overlapCheckFailed = false,
) {
  const slot = hostSlot(block);
  const startClock = formatInZone(block.start_utc, HOST_TIME_ZONE).slice(11);
  const endParts = formatInZone(block.end_utc, HOST_TIME_ZONE);
  const endClock =
    endParts.slice(11) === '00:00' && endParts.slice(0, 10) !== formatInZone(block.start_utc, HOST_TIME_ZONE).slice(0, 10)
      ? '24:00'
      : endParts.slice(11);
  const dur = formatBusyDuration(block.start_utc, block.end_utc);
  const detailLines = [
    `${slot.day} · ${startClock}–${endClock} ${HOST_TIME_ZONE_LABEL} (${dur})`,
    ...(block.recurrence_label ? [`Repeat: ${block.recurrence_label}`] : []),
    ...(autoAdvanced ? [`First occurrence: ${slot.day} (adjusted to the next matching future slot).`] : []),
    'Synced to Google Calendar (opaque, private).',
  ];
  const sections = [`Busy block saved · ${block.title}`, detailLines.join('\n')];
  if (overlapCheckFailed) {
    sections.push('Warning: could not verify overlapping bookings right now. Check /status to confirm.');
  } else {
    const warning = formatOverlapWarning(overlaps);
    if (warning) sections.push(warning);
  }
  return {
    text: sections.join('\n\n'),
    reply_markup: {
      inline_keyboard: [
        calendarButton(block),
        [{ text: 'Remove block', callback_data: `b:rm:${block.public_id}` }],
      ],
    },
  };
}

export function busyRemoveConfirmMessage(block: BusyBlockRow, fromList: boolean) {
  const text = [
    'Remove this recurring busy series?',
    '',
    formatBusySummaryLine(block),
    '',
    'This deletes the entire recurring event from Google Calendar.',
  ].join('\n');
  const confirmData = fromList ? `b:rlsc:${block.public_id}` : `b:rmc:${block.public_id}`;
  const backData = fromList ? 'b:rlsb' : `b:rmk:${block.public_id}`;
  return {
    text,
    reply_markup: {
      inline_keyboard: [
        [
          { text: 'Confirm remove series', callback_data: confirmData },
          { text: 'Back', callback_data: backData },
        ],
      ],
    },
  };
}

const BUSY_LIST_PENDING_PAGE = 5;
const BUSY_LIST_ACTIVE_PAGE = 10;

export function busyListMessage(
  blocks: readonly BusyBlockRow[],
  unresolved: readonly BusyBlockRow[] = [],
  activePage = 0,
  pendingPage = 0,
) {
  if (blocks.length === 0 && unresolved.length === 0) {
    return {
      text: 'No active busy blocks. Send /busy to block time.',
      reply_markup: {
        inline_keyboard: [[{ text: '+ Block busy', callback_data: 'b:d:0' }]],
      },
    };
  }
  const lines: string[] = [];
  const removeButtons: InlineButton[] = [];
  const unresolvedRows: InlineButton[][] = [];
  const navRows: InlineButton[][] = [];

  // Always reserve dedicated budget & render Pending Google sync FIRST so active blocks can never starve recovery.
  const totalPendingPages = Math.max(1, Math.ceil(unresolved.length / BUSY_LIST_PENDING_PAGE));
  const pPage = Math.max(0, Math.min(totalPendingPages - 1, Math.trunc(pendingPage)));
  const pendingBudget = blocks.length > 0 ? 1850 : MAX_ACTIVE_LINKS_TEXT;
  let length = 0;

  if (unresolved.length > 0) {
    const startIdx = pPage * BUSY_LIST_PENDING_PAGE;
    const endIdx = Math.min(unresolved.length, startIdx + BUSY_LIST_PENDING_PAGE);
    const pageSuffix = totalPendingPages > 1 ? ` · page ${pPage + 1}/${totalPendingPages}` : '';
    const uHeader = `Pending Google sync (${unresolved.length}${pageSuffix}) — tap Retry or Cancel:`;
    lines.push(uHeader, '');
    length += uHeader.length + 2;
    let shown = 0;
    for (let i = startIdx; i < endIdx; i++) {
      const b = unresolved[i];
      const suffix = b.status === 'cancelling' ? ' [cleaning up]' : '';
      const entry = `P${i + 1}. ${formatBusySummaryLine(b)}${suffix}`;
      if (shown > 0 && length + entry.length + 1 > pendingBudget) break;
      lines.push(entry);
      length += entry.length + 1;
      shown += 1;
      const retCb = `b:lret:${b.public_id}`;
      const cancelCb = `b:lretx:${b.public_id}`;
      if (b.status === 'cancelling') {
        if (cancelCb.length <= MAX_CALLBACK_DATA) {
          unresolvedRows.push([{ text: `Clean up P${i + 1}`, callback_data: cancelCb }]);
        }
      } else if (retCb.length <= MAX_CALLBACK_DATA && cancelCb.length <= MAX_CALLBACK_DATA) {
        unresolvedRows.push([
          { text: `Retry P${i + 1}`, callback_data: retCb },
          { text: `Cancel P${i + 1}`, callback_data: cancelCb },
        ]);
      }
    }
    const remainingPending = unresolved.length - (startIdx + shown);
    if (remainingPending > 0) {
      const more = `… (${remainingPending} more pending)`;
      lines.push(more);
      length += more.length + 1;
    }
  }

  const totalActivePages = Math.max(1, Math.ceil(blocks.length / BUSY_LIST_ACTIVE_PAGE));
  const aPage = Math.max(0, Math.min(totalActivePages - 1, Math.trunc(activePage)));
  let activeHasMoreOnBudget = false;
  if (blocks.length > 0) {
    if (lines.length > 0) {
      lines.push('');
      length += 1;
    }
    const startIdx = aPage * BUSY_LIST_ACTIVE_PAGE;
    const endIdx = Math.min(blocks.length, startIdx + BUSY_LIST_ACTIVE_PAGE);
    const pageSuffix = totalActivePages > 1 ? ` · page ${aPage + 1}/${totalActivePages}` : '';
    const header = `Active busy blocks (${blocks.length}${pageSuffix}):`;
    lines.push(header, '');
    length += header.length + 2;
    let shown = 0;
    for (let i = startIdx; i < endIdx; i++) {
      const b = blocks[i];
      const entry = `${i + 1}. ${formatBusySummaryLine(b)}`;
      if (length + entry.length + 1 > MAX_ACTIVE_LINKS_TEXT - 40) {
        activeHasMoreOnBudget = true;
        break;
      }
      lines.push(entry);
      length += entry.length + 1;
      shown += 1;
      const cbData = `b:rls:${b.public_id}`;
      if (cbData.length <= MAX_CALLBACK_DATA) {
        removeButtons.push({ text: `Remove #${i + 1}`, callback_data: cbData });
      }
    }
    const omitted = blocks.length - (startIdx + shown);
    if (omitted > 0) {
      const more = `… (${omitted} more)`;
      lines.push(more);
      length += more.length + 1;
    }
  }

  if (totalPendingPages > 1) {
    const pNav: InlineButton[] = [];
    if (pPage > 0) pNav.push({ text: '← Pending', callback_data: `b:lsp:${aPage}:${pPage - 1}` });
    if (pPage < totalPendingPages - 1) pNav.push({ text: 'Pending →', callback_data: `b:lsp:${aPage}:${pPage + 1}` });
    if (pNav.length) navRows.push(pNav);
  }
  if (totalActivePages > 1 || (activeHasMoreOnBudget && aPage === 0 && blocks.length > BUSY_LIST_ACTIVE_PAGE)) {
    const aNav: InlineButton[] = [];
    if (aPage > 0) aNav.push({ text: '← Prev blocks', callback_data: `b:lsp:${aPage - 1}:${pPage}` });
    if (aPage < totalActivePages - 1) aNav.push({ text: 'Next blocks →', callback_data: `b:lsp:${aPage + 1}:${pPage}` });
    if (aNav.length) navRows.push(aNav);
  }

  const keyboard: InlineButton[][] = [];
  for (const row of unresolvedRows) keyboard.push(row);
  for (let i = 0; i < removeButtons.length; i += 2) {
    keyboard.push(removeButtons.slice(i, i + 2));
  }
  for (const row of navRows) keyboard.push(row);
  keyboard.push([{ text: '+ Block busy', callback_data: 'b:d:0' }]);
  return {
    text: lines.join('\n'),
    reply_markup: { inline_keyboard: keyboard },
  };
}

const NO_PREVIEW = { link_preview_options: { is_disabled: true } };
const replyParams = (replyTo?: number) =>
  replyTo === undefined ? {} : { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } };

async function quietParams(env: Env, nowMs: number = Date.now()): Promise<Record<string, unknown>> {
  const q = await getQuietHoursSettings(env.DB);
  return isInQuietHours(q, nowMs) ? { disable_notification: true } : {};
}

// The C11 functions over one transport; `ready` false → every call returns without a call, error or log (P11).
function client(api: BotApi, ready: (env: Env) => boolean): Telegram {
  return {
    async notifyNew(env, b, opts) {
      if (!ready(env)) return;
      const nowMs = Date.now();
      const [history, quiet] = await Promise.all([
        guestPastBookingSummary(env.DB, b.guest_email, b.public_id, nowMs),
        opts?.silent !== undefined ? Promise.resolve(opts.silent ? { disable_notification: true } : {}) : quietParams(env, nowMs),
      ]);
      const text = [...requestBlocks(b, undefined, history), expiryHint(b, nowMs)].join('\n\n');
      const sent = (await api(env, 'sendMessage', {
        chat_id: env.TELEGRAM_CHAT_ID,
        text,
        reply_markup: keyboard(b, true),
        ...NO_PREVIEW,
        ...quiet,
      })) as { message_id?: unknown } | null;
      const id = sent?.message_id;
      if (typeof id !== 'number' || !Number.isSafeInteger(id)) throw new Error('Telegram sendMessage failed');
      await setTgMessageId(env.DB, b.id, id);
    },
    async editStatus(env, b, status, extra, byHost) {
      if (!ready(env) || b.tg_message_id == null) return;
      const statusLine =
        status === 'cancelled' && byHost === 'calendar'
          ? GCAL_CANCELLED_STATUS_LINE
          : status === 'cancelled' && byHost
            ? HOST_CANCELLED_STATUS_LINE
            : STATUS_LINE[status](b);
      const last = [statusLine, ...(extra ? [extra] : [])].join('\n');
      const replyMarkup = status === 'confirmed' ? briefKeyboard(b) : keyboard(b, false);
      await api(env, 'editMessageText', {
        chat_id: env.TELEGRAM_CHAT_ID,
        message_id: b.tg_message_id,
        text: [...requestBlocks(b), last].join('\n\n'),
        reply_markup: replyMarkup,
        ...NO_PREVIEW,
      });
    },
    async editPending(env, b) {
      if (!ready(env) || b.tg_message_id == null) return;
      const text = [...requestBlocks(b), expiryHint(b, Date.now())].join('\n\n');
      await api(env, 'editMessageText', {
        chat_id: env.TELEGRAM_CHAT_ID,
        message_id: b.tg_message_id,
        text,
        reply_markup: keyboard(b, true),
        ...NO_PREVIEW,
      });
    },
    async editDeclineConfirm(env, messageId, b) {
      if (!ready(env)) return;
      const text = [...requestBlocks(b), expiryHint(b, Date.now())].join('\n\n');
      await api(env, 'editMessageText', {
        chat_id: env.TELEGRAM_CHAT_ID,
        message_id: messageId,
        text,
        reply_markup: declineConfirmKeyboard(b),
        ...NO_PREVIEW,
      });
    },
    async editUpcomingDeclineConfirm(env, messageId, b) {
      if (!ready(env)) return;
      const msg = upcomingDeclineConfirmMessage(b);
      await api(env, 'editMessageText', { chat_id: env.TELEGRAM_CHAT_ID, message_id: messageId, ...msg, ...NO_PREVIEW });
    },
    async editReminderDeclineConfirm(env, messageId, b, nowMs = Date.now()) {
      if (!ready(env)) return;
      await api(env, 'editMessageText', {
        chat_id: env.TELEGRAM_CHAT_ID,
        message_id: messageId,
        text: formatExpiryReminder(b, nowMs),
        reply_markup: {
          inline_keyboard: [
            [
              { text: 'Confirm decline', callback_data: `dcr:${b.public_id}:r${b.reschedule_count}` },
              { text: 'Back', callback_data: `dbr:${b.public_id}:r${b.reschedule_count}` },
            ],
          ],
        },
        ...NO_PREVIEW,
      });
    },
    async editReminderPending(env, messageId, b, nowMs = Date.now()) {
      if (!ready(env)) return;
      await api(env, 'editMessageText', {
        chat_id: env.TELEGRAM_CHAT_ID,
        message_id: messageId,
        text: formatExpiryReminder(b, nowMs),
        reply_markup: {
          inline_keyboard: [
            [
              { text: 'Approve', callback_data: `a:${b.public_id}:r${b.reschedule_count}` },
              { text: 'Decline', callback_data: `d:${b.public_id}:r${b.reschedule_count}` },
            ],
          ],
        },
        ...NO_PREVIEW,
      });
    },
    async sendStatusHub(env, text, paused, replyTo, badges) {
      if (!ready(env)) return;
      await api(env, 'sendMessage', {
        chat_id: env.TELEGRAM_CHAT_ID,
        text,
        reply_markup: statusHubKeyboard(paused, badges, timelineWebAppUrlForChat(env)),
        ...NO_PREVIEW,
        ...replyParams(replyTo),
      });
    },
    async editStatusHub(env, messageId, text, paused, badges) {
      if (!ready(env)) return;
      await api(env, 'editMessageText', {
        chat_id: env.TELEGRAM_CHAT_ID,
        message_id: messageId,
        text,
        reply_markup: statusHubKeyboard(paused, badges, timelineWebAppUrlForChat(env)),
        ...NO_PREVIEW,
      });
    },
    async sendUpcomingCalls(env, data, nowMs, replyTo) {
      if (!ready(env)) return;
      const msg = upcomingCallsMessage(data, nowMs);
      await api(env, 'sendMessage', { chat_id: env.TELEGRAM_CHAT_ID, ...msg, ...NO_PREVIEW, ...replyParams(replyTo) });
    },
    async editUpcomingCalls(env, messageId, data, nowMs) {
      if (!ready(env)) return;
      const msg = upcomingCallsMessage(data, nowMs);
      await api(env, 'editMessageText', { chat_id: env.TELEGRAM_CHAT_ID, message_id: messageId, ...msg, ...NO_PREVIEW });
    },
    async editHostCancelConfirm(env, messageId, b) {
      if (!ready(env)) return false;
      const msg = hostCancelConfirmMessage(b);
      const res = await api(env, 'editMessageText', { chat_id: env.TELEGRAM_CHAT_ID, message_id: messageId, ...msg, ...NO_PREVIEW });
      return res !== null;
    },
    async sendLinkMenu(env, replyTo) {
      if (!ready(env)) return;
      const msg = linkMenuMessage();
      await api(env, 'sendMessage', { chat_id: env.TELEGRAM_CHAT_ID, ...msg, ...NO_PREVIEW, ...replyParams(replyTo) });
    },
    async sendOffPicker(env, today, replyTo) {
      if (!ready(env)) return;
      const msg = offPickerMessage(today);
      await api(env, 'sendMessage', { chat_id: env.TELEGRAM_CHAT_ID, ...msg, ...NO_PREVIEW, ...replyParams(replyTo) });
    },
    async sendClearMenu(env, overrides, replyTo) {
      if (!ready(env)) return;
      const msg = clearOverridesMessage(overrides);
      await api(env, 'sendMessage', { chat_id: env.TELEGRAM_CHAT_ID, ...msg, ...NO_PREVIEW, ...replyParams(replyTo) });
    },
    async editClearMenu(env, messageId, overrides) {
      if (!ready(env)) return;
      const msg = clearOverridesMessage(overrides);
      await api(env, 'editMessageText', { chat_id: env.TELEGRAM_CHAT_ID, message_id: messageId, ...msg, ...NO_PREVIEW });
    },
    async editPlainClosed(env, messageId, text) {
      if (!ready(env)) return;
      await api(env, 'editMessageText', {
        chat_id: env.TELEGRAM_CHAT_ID,
        message_id: messageId,
        text,
        reply_markup: { inline_keyboard: [] },
        ...NO_PREVIEW,
      });
    },
    async sendText(env, text, replyTo, opts) {
      if (!ready(env)) return;
      const quiet = opts?.honorQuietHours ? await quietParams(env) : {};
      await api(env, 'sendMessage', { chat_id: env.TELEGRAM_CHAT_ID, text, ...NO_PREVIEW, ...replyParams(replyTo), ...quiet });
    },
    async sendMarkup(env, text, replyMarkup, replyTo, opts) {
      if (!ready(env)) return null;
      const quiet = opts?.disableNotification
        ? { disable_notification: true }
        : opts?.honorQuietHours
          ? await quietParams(env)
          : {};
      const sent = (await api(env, 'sendMessage', {
        chat_id: env.TELEGRAM_CHAT_ID,
        text,
        reply_markup: replyMarkup,
        ...NO_PREVIEW,
        ...replyParams(replyTo),
        ...quiet,
      })) as { message_id?: unknown } | null;
      return typeof sent?.message_id === 'number' && Number.isSafeInteger(sent.message_id) ? sent.message_id : null;
    },
    async editMarkup(env, messageId, text, replyMarkup) {
      if (!ready(env)) return false;
      const res = await api(env, 'editMessageText', {
        chat_id: env.TELEGRAM_CHAT_ID,
        message_id: messageId,
        text,
        reply_markup: replyMarkup,
        ...NO_PREVIEW,
      });
      return res !== null;
    },
    async pinMessage(env, messageId) {
      if (!ready(env)) return false;
      const res = await api(env, 'pinChatMessage', {
        chat_id: env.TELEGRAM_CHAT_ID,
        message_id: messageId,
        disable_notification: true,
      });
      return res !== null;
    },
    async answerCallback(env, callbackQueryId, text) {
      if (!ready(env)) return;
      await api(env, 'answerCallbackQuery', { callback_query_id: callbackQueryId, ...(text ? { text } : {}) });
    },
    async sendNoticeMenu(env, current, replyTo) {
      if (!ready(env)) return;
      const menu = noticeMenu(current);
      await api(env, 'sendMessage', { chat_id: env.TELEGRAM_CHAT_ID, ...menu, ...NO_PREVIEW, ...replyParams(replyTo) });
    },
    async editNoticeMenu(env, messageId, current) {
      if (!ready(env)) return;
      const menu = noticeMenu(current);
      await api(env, 'editMessageText', { chat_id: env.TELEGRAM_CHAT_ID, message_id: messageId, ...menu, ...NO_PREVIEW });
    },
    async sendCapMenu(env, current, replyTo) {
      if (!ready(env)) return;
      const menu = capMenu(current);
      await api(env, 'sendMessage', { chat_id: env.TELEGRAM_CHAT_ID, ...menu, ...NO_PREVIEW, ...replyParams(replyTo) });
    },
    async editCapMenu(env, messageId, current) {
      if (!ready(env)) return;
      const menu = capMenu(current);
      await api(env, 'editMessageText', { chat_id: env.TELEGRAM_CHAT_ID, message_id: messageId, ...menu, ...NO_PREVIEW });
    },
    async sendPausedNotice(env, reason, replyTo) {
      if (!ready(env)) return;
      const notice = pausedNotice(reason);
      await api(env, 'sendMessage', { chat_id: env.TELEGRAM_CHAT_ID, ...notice, ...NO_PREVIEW, ...replyParams(replyTo) });
    },
    async editPauseResumed(env, messageId) {
      if (!ready(env)) return;
      await api(env, 'editMessageText', {
        chat_id: env.TELEGRAM_CHAT_ID,
        message_id: messageId,
        text: 'Bookings are open again.',
        reply_markup: { inline_keyboard: [] },
        ...NO_PREVIEW,
      });
    },
    async sendPreCallBrief(env, b, nowMs = Date.now()) {
      if (!ready(env)) return;
      const history = await guestPastBookingSummary(env.DB, b.guest_email, b.public_id, nowMs);
      const sent = (await api(env, 'sendMessage', {
        chat_id: env.TELEGRAM_CHAT_ID,
        text: formatPreCallBrief(b, nowMs, history),
        reply_markup: briefKeyboard(b),
        ...NO_PREVIEW,
        ...replyParams(b.tg_message_id ?? undefined),
      })) as { message_id?: unknown } | null;
      const id = sent?.message_id;
      if (typeof id !== 'number' || !Number.isSafeInteger(id)) throw new Error('Telegram sendMessage failed');
    },
    async sendExpiryReminder(env, b, nowMs = Date.now()) {
      if (!ready(env)) return;
      const quiet = await quietParams(env, nowMs);
      const sent = (await api(env, 'sendMessage', {
        chat_id: env.TELEGRAM_CHAT_ID,
        text: formatExpiryReminder(b, nowMs),
        reply_markup: {
          inline_keyboard: [
            [
              { text: 'Approve', callback_data: `a:${b.public_id}:r${b.reschedule_count}` },
              { text: 'Decline', callback_data: `d:${b.public_id}:r${b.reschedule_count}` },
            ],
          ],
        },
        ...NO_PREVIEW,
        ...replyParams(b.tg_message_id ?? undefined),
        ...quiet,
      })) as { message_id?: unknown } | null;
      const id = sent?.message_id;
      if (typeof id !== 'number' || !Number.isSafeInteger(id)) throw new Error('Telegram sendMessage failed');
    },
    async sendMorningAgenda(env, data, nowMs = Date.now(), replyTo) {
      if (!ready(env)) return;
      const quiet = replyTo === undefined ? await quietParams(env, nowMs) : {};
      type AgendaBtn = { text: string; callback_data?: string; url?: string };
      const rows: AgendaBtn[][] = [];
      const nextMeet = data.confirmedToday.find((b) => safeHttpUrl(b.meet_url));
      if (nextMeet) {
        const meetUrl = safeHttpUrl(nextMeet.meet_url)!;
        const hhmm = formatInZone(nextMeet.start_utc, HOST_TIME_ZONE).slice(11);
        rows.push([{ text: `Join next Meet (${hhmm})`, url: meetUrl }]);
      }
      rows.push([
        { text: 'Upcoming calls', callback_data: 'hub:up' },
        { text: '+ Block busy', callback_data: 'b:d:0' },
      ]);
      if (data.paused) {
        rows.push([{ text: 'Resume bookings', callback_data: 'p:0' }]);
      }
      const sent = (await api(env, 'sendMessage', {
        chat_id: env.TELEGRAM_CHAT_ID,
        text: formatMorningAgenda(data, nowMs),
        reply_markup: { inline_keyboard: rows },
        ...NO_PREVIEW,
        ...replyParams(replyTo),
        ...quiet,
      })) as { message_id?: unknown } | null;
      const id = sent?.message_id;
      if (typeof id !== 'number' || !Number.isSafeInteger(id)) throw new Error('Telegram sendMessage failed');
    },
    async sendDigestMenu(env, enabled, hour, replyTo) {
      if (!ready(env)) return;
      const msg = digestMenuMessage(enabled, hour);
      await api(env, 'sendMessage', { chat_id: env.TELEGRAM_CHAT_ID, ...msg, ...NO_PREVIEW, ...replyParams(replyTo) });
    },
    async editDigestMenu(env, messageId, enabled, hour) {
      if (!ready(env)) return;
      const msg = digestMenuMessage(enabled, hour);
      await api(env, 'editMessageText', { chat_id: env.TELEGRAM_CHAT_ID, message_id: messageId, ...msg, ...NO_PREVIEW });
    },
    async notifyVipConfirmed(env, b, label, opts) {
      if (!ready(env)) return;
      const call = findCallType(b.type);
      if (!call) throw new Error(`unknown call type ${b.type}`);
      const nowMs = Date.now();
      const [history, quiet] = await Promise.all([
        guestPastBookingSummary(env.DB, b.guest_email, b.public_id, nowMs),
        opts?.silent !== undefined ? Promise.resolve(opts.silent ? { disable_notification: true } : {}) : quietParams(env, nowMs),
      ]);
      const shownLabel = label?.trim() || call.name;
      const heading = `VIP call booked & confirmed · ${shownLabel}, ${call.minutes} min`;
      const footer = `Confirmed automatically via VIP link. Invite with Meet link sent to ${b.guest_email}.`;
      const text = [...requestBlocks(b, heading, history), footer].join('\n\n');
      const sent = (await api(env, 'sendMessage', {
        chat_id: env.TELEGRAM_CHAT_ID,
        text,
        reply_markup: briefKeyboard(b),
        ...NO_PREVIEW,
        ...quiet,
      })) as { message_id?: unknown } | null;
      const id = sent?.message_id;
      if (typeof id !== 'number' || !Number.isSafeInteger(id)) throw new Error('Telegram sendMessage failed');
      await setTgMessageId(env.DB, b.id, id);
    },
    async sendActiveLinks(env, links, siteUrl, replyTo) {
      if (!ready(env)) return;
      const msg = activeLinksMessage(links, siteUrl);
      await api(env, 'sendMessage', { chat_id: env.TELEGRAM_CHAT_ID, ...msg, ...NO_PREVIEW, ...replyParams(replyTo) });
    },
    async editActiveLinks(env, messageId, links, siteUrl) {
      if (!ready(env)) return;
      const msg = activeLinksMessage(links, siteUrl);
      await api(env, 'editMessageText', { chat_id: env.TELEGRAM_CHAT_ID, message_id: messageId, ...msg, ...NO_PREVIEW });
    },
    async sendBusyDatePicker(env, today, page, activeCount, opId, replyTo) {
      if (!ready(env)) return null;
      const msg = busyDatePickerMessage(today, page, activeCount, opId, timelineWebAppUrlForChat(env));
      const sent = (await api(env, 'sendMessage', {
        chat_id: env.TELEGRAM_CHAT_ID,
        ...msg,
        ...NO_PREVIEW,
        ...replyParams(replyTo),
      })) as { message_id?: unknown } | null;
      return typeof sent?.message_id === 'number' && Number.isSafeInteger(sent.message_id) ? sent.message_id : null;
    },
    async editBusyDatePicker(env, messageId, today, page, activeCount, opId) {
      if (!ready(env)) return;
      const msg = busyDatePickerMessage(today, page, activeCount, opId, timelineWebAppUrlForChat(env));
      await api(env, 'editMessageText', { chat_id: env.TELEGRAM_CHAT_ID, message_id: messageId, ...msg, ...NO_PREVIEW });
    },
    async editBusyStartPicker(env, messageId, date, nowMs, opId, calendarBusy, showAll) {
      if (!ready(env)) return;
      const msg = busyStartPickerMessage(date, nowMs, opId, calendarBusy, showAll);
      await api(env, 'editMessageText', { chat_id: env.TELEGRAM_CHAT_ID, message_id: messageId, ...msg, ...NO_PREVIEW });
    },
    async editBusyDurationPicker(env, messageId, date, startMin, nowMs, opId, calendarBusy) {
      if (!ready(env)) return;
      const msg = busyDurationPickerMessage(date, startMin, nowMs, opId, calendarBusy);
      await api(env, 'editMessageText', { chat_id: env.TELEGRAM_CHAT_ID, message_id: messageId, ...msg, ...NO_PREVIEW });
    },
    async editBusyReview(env, messageId, draft, overlaps, adjustedNote, overlapCheckFailed, calendarOverlaps) {
      if (!ready(env)) return;
      const msg = busyReviewMessage(draft, overlaps, adjustedNote, overlapCheckFailed, calendarOverlaps);
      await api(env, 'editMessageText', { chat_id: env.TELEGRAM_CHAT_ID, message_id: messageId, ...msg, ...NO_PREVIEW });
    },
    async editBusyRepeatMenu(env, messageId, draft) {
      if (!ready(env)) return;
      const msg = busyRepeatMenuMessage(draft);
      await api(env, 'editMessageText', { chat_id: env.TELEGRAM_CHAT_ID, message_id: messageId, ...msg, ...NO_PREVIEW });
    },
    async editBusyCustomDaysMenu(env, messageId, draft) {
      if (!ready(env)) return;
      const msg = busyCustomDaysMessage(draft);
      await api(env, 'editMessageText', { chat_id: env.TELEGRAM_CHAT_ID, message_id: messageId, ...msg, ...NO_PREVIEW });
    },
    async sendBusySaved(env, block, overlaps, autoAdvanced, replyTo, overlapCheckFailed) {
      if (!ready(env)) return;
      const msg = busySavedMessage(block, overlaps, autoAdvanced, overlapCheckFailed);
      await api(env, 'sendMessage', { chat_id: env.TELEGRAM_CHAT_ID, ...msg, ...NO_PREVIEW, ...replyParams(replyTo) });
    },
    async editBusySaved(env, messageId, block, overlaps, overlapCheckFailed) {
      if (!ready(env)) return;
      const msg = busySavedMessage(block, overlaps, false, overlapCheckFailed);
      await api(env, 'editMessageText', { chat_id: env.TELEGRAM_CHAT_ID, message_id: messageId, ...msg, ...NO_PREVIEW });
    },
    async editBusyRemoveConfirm(env, messageId, block, fromList) {
      if (!ready(env)) return;
      const msg = busyRemoveConfirmMessage(block, fromList);
      await api(env, 'editMessageText', { chat_id: env.TELEGRAM_CHAT_ID, message_id: messageId, ...msg, ...NO_PREVIEW });
    },
    async editBusyClosed(env, messageId, text) {
      if (!ready(env)) return;
      await api(env, 'editMessageText', {
        chat_id: env.TELEGRAM_CHAT_ID,
        message_id: messageId,
        text,
        reply_markup: { inline_keyboard: [] },
        ...NO_PREVIEW,
      });
    },
    async sendBusyRetryPrompt(env, block, replyTo, heading) {
      if (!ready(env)) return;
      const msg = busyRetryPromptMessage(block, heading);
      await api(env, 'sendMessage', { chat_id: env.TELEGRAM_CHAT_ID, ...msg, ...NO_PREVIEW, ...replyParams(replyTo) });
    },
    async editBusyRetryPrompt(env, messageId, block, heading) {
      if (!ready(env)) return;
      const msg = busyRetryPromptMessage(block, heading);
      await api(env, 'editMessageText', { chat_id: env.TELEGRAM_CHAT_ID, message_id: messageId, ...msg, ...NO_PREVIEW });
    },
    async sendBusyList(env, blocks, replyTo, unresolved = [], activePage = 0, pendingPage = 0) {
      if (!ready(env)) return;
      const msg = busyListMessage(blocks, unresolved, activePage, pendingPage);
      await api(env, 'sendMessage', { chat_id: env.TELEGRAM_CHAT_ID, ...msg, ...NO_PREVIEW, ...replyParams(replyTo) });
    },
    async editBusyList(env, messageId, blocks, unresolved = [], activePage = 0, pendingPage = 0) {
      if (!ready(env)) return;
      const msg = busyListMessage(blocks, unresolved, activePage, pendingPage);
      await api(env, 'editMessageText', { chat_id: env.TELEGRAM_CHAT_ID, message_id: messageId, ...msg, ...NO_PREVIEW });
    },
  };
}

const real = client(botApi, (env) => Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID));

/** The real client (C11): for paths without a request (the cron); request paths use telegramFor. */
export const {
  notifyNew,
  editStatus,
  editPending,
  editBusyClosed,
  sendText,
  sendMarkup,
  editMarkup,
  pinMessage,
  sendPreCallBrief,
  sendExpiryReminder,
  sendMorningAgenda,
} = real;

// DEV fake bot: on once TELEGRAM_CHAT_ID is set (the webhook needs it anyway, P2), so a booking made without it keeps
// tg_message_id NULL as L4's tests expect. notifyNew always writes L4's `telegram.new` marker row (L4 T8).
const devClient = client(devBotApi, (env) => Boolean(env.TELEGRAM_CHAT_ID));

/** The DEV_MODE client (C5), same signatures as the real one. */
export const devTelegram: Telegram = {
  ...devClient,
  async notifyNew(env, booking) {
    console.log(`[dev telegram] new request ${booking.public_id}`);
    await recordOutbox(env, 'telegram.new', { publicId: booking.public_id });
    await devClient.notifyNew(env, booking);
  },
};

/** The DEV_MODE fake on localhost (C5), else the real client; same shape as googleFor. */
export function telegramFor(env: Env, request: Request): Telegram {
  return isDev(env, request) ? devTelegram : real;
}
