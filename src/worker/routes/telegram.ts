// POST /api/telegram: the owner's bot webhook (spec §2 items 5–7, §4, §5.1; DD-04, DD-10, DD-13, DD-22, DD-31, DD-35,
// Phase 2; L6 READINESS P1–P12 and its decision table). Patterns from the main site's functions/api/telegram.ts (read,
// never imported): the secret header compared in constant time, the owner's chat only, `a:`/`d:` callback data, replies
// to the bot's request messages. A decision runs under the row's claim (P4, db.ts): one request, one Google event or
// one email. DD-31 adds `/notice` and `n:<hours>`; Phase 2 adds `/status`, `/pause`, `/resume` (`p:0`), `/cap`
// (`c:<1..6>`), `/off`, `/hours`, `/clear`, `/troubleshoot`, `/slots`, `/help`. Plain text only (no parse_mode).
import {
  BUFFER_MS,
  CALL_TYPES,
  DAILY_CAP_CHOICES,
  DEFAULT_OPEN_WINDOWS,
  defaultInviteLabel,
  HORIZON_MS,
  HOST_TIME_ZONE,
  HOST_TIME_ZONE_LABEL,
  INVITE_DEFAULT_TTL_DAYS,
  INVITE_DEFAULT_TTL_MS,
  isInviteCallMinutes,
  isNoticeHours,
  NOTICE_HOURS_CHOICES,
  OPEN_END_MIN,
  OPEN_START_MIN,
  PAUSE_MESSAGE_MAX,
  START_STEP_MIN,
  type DailyCap,
  type DateOverride,
  type InviteCallMinutes,
  type NoticeHours,
  type TimeWindow,
} from '../../data/meet';
import { noticeText } from '../../data/reply-window';
import {
  addCalendarDays,
  buildBusyRecurrence,
  buildCustomWeeklyRecurrence,
  BUSY_DEFAULT_TITLE,
  BUSY_DRAFT_TTL_MS,
  cleanBusyTitle,
  clipAndMergeDayBusy,
  expandBusyOccurrences,
  formatBusyMinutes,
  formatBusySummaryLine,
  isoWeekdayOf,
  overlappingIntervals,
  parseBusyCommand,
  resolveDateToken,
  type BusyCustomWeeks,
  type BusyRecurrencePreset,
  type DayCalendarBusy,
  type ExpandableBusyBlock,
} from '../lib/busy-rules';
import {
  activateBusyBlock,
  activeInviteLinkCount,
  activeRowsBetween,
  advanceBusyPickerNav,
  bindBusyPickerOpMessage,
  bookingByPublicId,
  bookingByTgMessage,
  bookingStatsSince,
  busyBlockByDedupKey,
  busyBlockByPublicId,
  busyBlockByTgMessage,
  busyCommandDedupByKey,
  busyDraftByMessage,
  busyPickerOpById,
  cancelClaimedBusyDraft,
  cancelConfirmedForHost,
  CLAIM_MS,
  claimBusyBlockCancel,
  claimBusyBlockCompensation,
  claimBusyBlockRemove,
  claimBusyDraft,
  claimBusyDraftCancel,
  claimCommandBusyReservation,
  claimConfirmedMutation,
  claimDecision,
  claimHostCancelDraft,
  claimOrCreatePickerInviteLink,
  clearBusyBlockCancelLease,
  clearBusyBlockRemoveLease,
  closeBusyPickerOp,
  closeBusyPickerOpsByMessage,
  confirmedBookingsBetween,
  countActiveBusyBlocks,
  countUnresolvedBusyBlocks,
  createBusyPickerOp,
  createInviteLink,
  deleteBusyDraft,
  deleteCompensatedBusyBlockAndRotateDraft,
  deleteHostCancelDraft,
  finishBusyDraftCancel,
  finishDecision,
  finishHostCancelDraft,
  guestPastBookingSummary,
  HOST_CANCEL_DRAFT_TTL_MS,
  hostCancelDraftByMessage,
  inviteLinkByCode,
  listActiveBusyBlocks,
  listActiveInviteLinks,
  listAllActiveBusyBlocks,
  listUnresolvedBusyBlocks,
  listUpcomingBookings,
  listUpcomingBookingsPage,
  markBusyBlockCancelled,
  markBusyBlockRemoved,
  markBusyDraftCancelled,
  markBusyDraftCancelledByReservation,
  markBusyDraftSaved,
  markElapsedCreatingCancelled,
  moveBusyDraftToNavStep,
  reclaimCreatingBusyBlockByPublicId,
  releaseBusyBlockCreatingLease,
  releaseBusyBlockRemove,
  releaseBusyDraftCancel,
  releaseBusyDraftSaving,
  releaseConfirmedMutation,
  releaseDecision,
  releaseHostCancelDraftClaim,
  reopenBusyBlockForLateCleanup,
  reserveOrReclaimPickerBusyBlock,
  revokeInviteLinkByCode,
  setBusyDraftCustomWeeksAtomic,
  toggleBusyDraftWeekdayAtomic,
  upcomingBookingCounts,
  updateBusyDraftChecked,
  upsertBusyDraft,
  upsertHostCancelDraft,
  type BookingRow,
  type BusyBlockRow,
  type BusyDraftRow,
  type HostCancelDraftRow,
  type InviteLinkRow,
} from '../lib/db';
import { isDev, json, type Env } from '../lib/env';
import { busyEventIdFor, GoogleAuthError, GoogleError, googleFor, type ManageUrls } from '../lib/google';
import { declinedEmail, hostCancelledEmail, MailError, sendMail } from '../lib/mail';
import { sendMail as sendDevMail } from '../lib/mail.fake';
import { createOrRefreshPinnedStatusBar, refreshPinnedStatusBar } from '../lib/pinned-status';
import { reconcileGoogleCalendar } from '../lib/reconcile';
import { clean, errorName, manageToken, manageUrlsFor, randomId, resolveManageSecret, safeEqual, sha256Hex } from '../lib/security';
import {
  clearDateOverride,
  getDateOverrides,
  getHealthTelemetry,
  getHostSettings,
  getNoticeHours,
  getPauseUntilUtc,
  getPinnedStatusMessageId,
  getQuietHoursSettings,
  readDigestSettings,
  setBookingsPaused,
  setDailyCap,
  setDateHours,
  setDateOff,
  setDigestEnabled,
  setDigestHour,
  setNoticeHours,
  setQuietHoursEnabled,
  setQuietHoursWindow,
} from '../lib/settings';
import { explainDaySlots, type SlotExplanation } from '../lib/slots';
import {
  activeLinksMessage,
  busyListMessage,
  capMenuMessage,
  capText,
  clearOverridesMessage,
  digestMenuMessage,
  formatDigestHour,
  formatHostDayLabel,
  healthMessage,
  hostSlot,
  HOURS_PRESETS,
  hoursDatePickerMessage,
  hoursPresetPickerMessage,
  HUB_DIVIDER,
  hubMoreMenuMessage,
  noticeMenuMessage,
  offPickerMessage,
  quietHoursMenuMessage,
  slotsKeyboard,
  statsMessage,
  telegramFor,
  timedPauseMenuMessage,
  troubleshootDatePickerMessage,
  troubleshootResultKeyboard,
  upcomingDetailMessage,
  type MorningAgendaData,
  type OverlapBooking,
  type StatusHubBadges,
  type Telegram,
} from '../lib/telegram';
import { DAY_MS, formatInZone, hostTimeToMs, isRealDate, MINUTE_MS, zoneGmtLabel } from '../lib/time';
import { hostDate, hostDayBounds, openSlots, type CallMinutes } from './slots';

const NOTE_MAX = 1000; // spec §5.1 "reply ≤ 1000 chars", counted as JS length like L4's topic limit (P7)
const MAX_WINDOWS_PER_DAY = 12;
const MAX_TELEGRAM_TEXT = 4000; // Telegram Bot API limit is 4096 chars

// Owner copy (L6 READINESS Copy): design 08, the lane block, else the shortest neutral English (C10).
const GOOGLE_ERROR = 'Google error, try again';
const EMAIL_ERROR = 'Email error, try again';
const BUSY = 'Working on it, try again in a moment';
const TOO_LONG = `That note is over ${NOTE_MAX} characters. Shorten it and reply again.`;
const HINT = 'I can’t tell which request this answers. Reply directly to a request message.';
const already = (row: BookingRow) => `Already ${row.status}`;
const noteSent = (row: BookingRow) => `Declined and sent your note to ${row.guest_name}. The time is free again.`;
function conflict(row: BookingRow) {
  const slot = hostSlot(row);
  return `Couldn’t approve: you now have another event at ${slot.times} on ${slot.day}. Decline it, or let it expire.`;
}

// Slash commands (DD-31, Phase 2, DD-46): any `/token`, optional @bot suffix and optional argument text.
const CMD_RE = /^\/([^\s@]+)(?:@\w+)?(?:\s+([\s\S]+))?$/i;
const UNKNOWN_CMD_TEXT = 'Unknown command. Send /help to see commands.';
const NOTICE_ARG_RE = /^(\d+)\s*h?$/i;
const CAP_ARG_RE = /^([1-6])$/;
const WINDOW_RE = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/;
const DAYS_ARG_RE = /^(\d+)$/;

const NOTICE_HINT = 'Pick 1, 6, 12 or 24 hours, for example /notice 6.';
const CAP_HINT = 'Pick a daily cap from 1 to 6, for example /cap 3.';
const SLOTS_HINT = 'Use /slots [30|60] [1..30], for example /slots 60 5.';
const LINK_HINT = 'Use /link <15|30|45|60> [vip], for example /link 30 or /link 60 vip.';
const DIGEST_HINT = 'Use /digest [on|off|0..23|test], for example /digest 8 or /digest off.';
const DIGEST_EMPTY_TEXT = 'No confirmed calls today and no waiting requests.';
const DIGEST_READ_ERROR = 'Couldn’t read digest settings right now, try again.';
const DIGEST_HOUR_ARG_RE = /^(\d{1,2})(?::00)?$/;
const DIGEST_HOUR_CB_RE = /^dgh:(\d{1,2})$/;
const QUIET_HINT = 'Use /quiet [on|off|HH:MM-HH:MM], for example /quiet on or /quiet 23:00-07:30.';
const QUIET_WINDOW_ARG_RE = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/;
const STATS_HINT = 'Use /stats [7|30|90], for example /stats 30.';
const TIMED_PAUSE_TOKEN_RE = /^(?:(\d{1,2})(h|d)|tomorrow)$/i;
const HUB_STATS_CB_RE = /^stats:(7|30|90)$/;
const UPCOMING_VIEW_CB_RE = /^uv:([^:]+):(\d{1,3})$/;
const QUIET_TOGGLE_CB_RE = /^qh:([01])$/;
const QUIET_WIN_CB_RE = /^qhw:(\d{1,4}):(\d{1,4})$/;
const PAUSE_TIMED_CB_RE = /^pt:(1d|3d|7d|0)$/;
const HOURS_DATE_CB_RE = /^hr:d:(\d{4}-\d{2}-\d{2})$/;
const HOURS_PRESET_CB_RE = /^hr:p:(\d{4}-\d{2}-\d{2}):([a-z]+)$/;
const SLOTS_SWITCH_CB_RE = /^sl:(30|60):(3|7|14)$/;
const TS_PICK_CB_RE = /^ts:(\d{4}-\d{2}-\d{2}):(30|60)$/;
const PAUSE_TOO_LONG = `Pause message must be at most ${PAUSE_MESSAGE_MAX} characters.`;
const INVITE_CODE_BYTES = 16; // 16-byte base64url random token (22 chars; Phase 5)
const ACTIVE_LINKS_LIMIT = 20;
const ACTIVE_BUSY_LIMIT = 50;
const UPCOMING_PAGE_SIZE = 10;
const HUB_UP_CB_RE = /^up(?::(\d{1,3}))?$/;
const REVOKE_CB_RE = /^rev:([A-Za-z0-9_-]{1,60})$/;
const LINK_PICK_CB_RE = /^lk:(15|30|45|60):([01])$/;
const OFF_PICK_CB_RE = /^off:(\d{4}-\d{2}-\d{2})$/;
const CLR_PICK_CB_RE = /^clr:(\d{4}-\d{2}-\d{2})$/;
const BOOKING_ACTION_CB_RE = /^(a|d|dc|db|dcu|dbu|dcr|dbr|hc|hcc|hcb):([^:]+?)(?::r(\d+))?$/;
const HOST_CANCEL_CONFIRM_CB_RE = /^hcc:([^:]+?)(?::r(\d+))?$/;
const DECLINE_CONFIRM_TOAST = 'Confirm decline, or reply to this message with a note.';
const HOST_CANCEL_CONFIRM_TOAST = 'Confirm cancel, or reply with a personal note.';
const HOST_CANCEL_EXPIRED_TEXT = 'That cancel confirmation expired. Tap Cancel again.';
const HOST_CANCEL_MAIL_FAILED = 'Call cancelled on Google Calendar, but personal note email failed to send.';
const HOST_CANCEL_DB_RETRY = 'Database error after cancelling on Google Calendar — tap Confirm cancel (or reply again) to finish.';
const BUSY_OP_ENTRY_CB = 'b:d:0';
const BUSY_PAGE_CB_RE = /^b:d:([0-4]):([A-Za-z0-9_-]{6,16})$/;
const BUSY_DATE_CB_RE = /^b:dt:(\d{4}-\d{2}-\d{2}):([A-Za-z0-9_-]{6,16})$/;
const BUSY_DATE_ALL_CB_RE = /^b:dta:(\d{4}-\d{2}-\d{2}):([A-Za-z0-9_-]{6,16})$/;
const BUSY_ALL_CB_RE = /^b:all:(\d{4}-\d{2}-\d{2}):([A-Za-z0-9_-]{6,16})$/;
const BUSY_START_CB_RE = /^b:s:(\d{4}-\d{2}-\d{2}):(\d{1,4}):([A-Za-z0-9_-]{6,16})$/;
const BUSY_END_CB_RE = /^b:e:(\d{4}-\d{2}-\d{2}):(\d{1,4}):(\d{1,4}):([A-Za-z0-9_-]{6,16})$/;
const BUSY_OK_CB_RE = /^b:ok:([A-Za-z0-9_-]{6,16}):(\d+)$/;
const BUSY_REP_CB_RE = /^b:rep:([A-Za-z0-9_-]{6,16}):(\d+)$/;
const BUSY_BACK_CB_RE = /^b:back:([A-Za-z0-9_-]{6,16}):(\d+)$/;
const BUSY_PRESET_CB_RE = /^b:rs:(keep|once|d3|d5|d7|wd4|wd0|wk4|wk0):([A-Za-z0-9_-]{6,16}):(\d+)$/;
const BUSY_CUSTOM_MENU_CB_RE = /^b:rcm:([A-Za-z0-9_-]{6,16}):(\d+)$/;
const BUSY_CUSTOM_DAY_CB_RE = /^b:rc:([0-6]):([A-Za-z0-9_-]{6,16})$/;
const BUSY_CUSTOM_WEEKS_CB_RE = /^b:rw:(0|4|8):([A-Za-z0-9_-]{6,16})$/;
const BUSY_CUSTOM_DONE_CB_RE = /^b:rd:([A-Za-z0-9_-]{6,16}):(\d+)$/;
const BUSY_CANCEL_CB_RE = /^b:x:([A-Za-z0-9_-]{6,16})$/;
const BUSY_LIST_FROM_PICKER_CB_RE = /^b:ls:([A-Za-z0-9_-]{6,16})$/;
const BUSY_LIST_PAGE_CB_RE = /^b:lsp:(\d{1,3}):(\d{1,3})$/;
const BUSY_RETRY_CB_RE = /^b:(ret|retx|lret|lretx):([A-Za-z0-9_-]{1,50})$/;
const BUSY_RM_CB_RE = /^b:(rm|rmc|rmk|rls|rlsc):([A-Za-z0-9_-]{1,50})$/;
const BUSY_EXPIRED_TEXT = 'That busy-time picker expired. Send /busy to start again.';
const BUSY_PASSED_TEXT = 'That time has already passed. Send /busy to pick another time.';
const BUSY_LOAD_ERROR = 'Couldn’t load busy blocks right now, try again.';
const BUSY_FINISH_REPEAT_HINT = 'Finish choosing repeat options first (tap Done or ← Review), then reply with a task name.';
const BUSY_FINISH_TIME_HINT = 'Finish picking a date and time first, then reply with a task name on the Review step.';

const noticeSet = (hours: NoticeHours) =>
  `Booking notice is now ${noticeText(hours)}. It applies to new bookings; requests already waiting keep their time.`;

const HELP_TEXT = [
  'Available commands:',
  '/start — Open the Control Hub dashboard',
  '/status — Current settings, overrides, busy blocks, upcoming calls and quick buttons',
  '/upcoming — List waiting requests and confirmed upcoming calls with actions & Info',
  '/busy [date|repeat] [HH:MM-HH:MM|all] [task] — Block busy time (or open picker)',
  '/busy list — List and remove active busy blocks',
  '/sync — Reconcile Google Calendar deletions into D1 now',
  '/notice [1|6|12|24] — Set minimum booking notice (hours)',
  '/cap [1..6] — Set max calls per day',
  '/pause [24h|3d|7d|tomorrow] [reason] — Pause new bookings (optional auto-resume)',
  '/resume — Reopen bookings',
  '/off [today|tomorrow|YYYY-MM-DD] — Mark a date as off (or open 7-day picker)',
  '/hours [today|tomorrow|YYYY-MM-DD HH:MM-HH:MM[,...]] — Set custom hours (or open picker)',
  '/clear [today|tomorrow|YYYY-MM-DD] — Remove a date override (or list overrides)',
  '/troubleshoot [today|tomorrow|YYYY-MM-DD] [30|60] — Explain why slots are free or blocked',
  '/slots [30|60] [days] — List open times to copy and share',
  '/link [15|30|45|60] [vip] — Create a single-use invite link (or open picker)',
  '/links — List active invite links with Revoke buttons',
  '/digest [on|off|0..23|test] — Configure morning agenda digest (or preview)',
  '/quiet [on|off|HH:MM-HH:MM] — Configure silent quiet hours at night',
  '/stats [7|30|90] — Booking volume and approval stats',
  '/health — Live system health & Google Calendar check',
  '/pin — Pin or refresh live status bar at top of chat',
  '/help — Show this help',
  '',
  'Tip: Reply directly to any pending call request to decline it with a note.',
].join('\n');

// The parts of a Telegram Update read here; any of them may be missing or of another type.
type Ids = { id?: unknown };
type Update = {
  callback_query?: {
    id?: unknown;
    from?: Ids;
    data?: unknown;
    message?: { message_id?: unknown; chat?: Ids; text?: unknown; reply_markup?: { inline_keyboard?: unknown } };
  };
  message?: {
    message_id?: unknown;
    from?: Ids;
    chat?: Ids;
    text?: unknown;
    reply_to_message?: { message_id?: unknown; reply_markup?: { inline_keyboard?: unknown } };
  };
};

/** One owner action: `say` answers it (a toast on the pressed button, or a reply to the owner's message). */
type Turn = { env: Env; request: Request; tg: Telegram; say: (text?: string) => Promise<void> };

const ok = () => json({ ok: true });
const messageId = (value: unknown) => (typeof value === 'number' && Number.isSafeInteger(value) ? value : null);

// Logged: the public id and the error class only, never guest fields, tokens or GoogleError text (P12).
const report = (row: BookingRow, what: string) => (error: unknown) =>
  console.error(`telegram ${row.public_id}: ${what} failed (${errorName(error)})`);

/** Formats minutes after midnight (0..1440) as 'HH:MM' ('24:00' allowed for end of day). */
export function formatMinutes(totalMin: number): string {
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/** Formats validated TimeWindow[] as '10:00–12:00, 14:00–16:00'. */
export function formatWindowsList(windows: readonly TimeWindow[]): string {
  return windows.map((w) => `${formatMinutes(w.startMin)}–${formatMinutes(w.endMin)}`).join(', ');
}

/** Pure parser for `/hours <today|tomorrow|YYYY-MM-DD> HH:MM-HH:MM[,HH:MM-HH:MM]` (Phase 2, DD-46). */
export function parseHoursArg(
  arg: string | undefined,
  today: string,
  horizonEnd: string,
): { ok: true; date: string; windows: TimeWindow[] } | { ok: false; message: string } {
  const usage = `Use /hours YYYY-MM-DD HH:MM-HH:MM[,HH:MM-HH:MM], for example /hours ${today} 10:00-12:00,14:00-16:00.`;
  if (!arg) return { ok: false, message: usage };
  const split = /^(\S+)\s+([\s\S]+)$/.exec(arg.trim());
  if (!split) return { ok: false, message: usage };
  const [, rawDate, rawSpec] = split;
  const date = resolveDateToken(rawDate, today);
  if (!date) return { ok: false, message: usage };
  if (date < today || date > horizonEnd) {
    return { ok: false, message: `Date must be between ${today} and ${horizonEnd} (${HOST_TIME_ZONE_LABEL} time).` };
  }
  const parts = rawSpec.split(',').map((s) => s.trim());
  if (parts.length === 0 || parts.length > MAX_WINDOWS_PER_DAY || parts.some((p) => !p)) {
    return { ok: false, message: usage };
  }
  const windows: TimeWindow[] = [];
  for (const part of parts) {
    const m = WINDOW_RE.exec(part);
    if (!m) return { ok: false, message: usage };
    const startH = Number(m[1]);
    const startM = Number(m[2]);
    const endH = Number(m[3]);
    const endM = Number(m[4]);
    const validStart = startH >= 0 && startH <= 23 && startM >= 0 && startM <= 59;
    const validEnd = (endH >= 0 && endH <= 23 && endM >= 0 && endM <= 59) || (endH === 24 && endM === 0);
    if (!validStart || !validEnd) {
      return { ok: false, message: 'Times must be within 00:00..24:00.' };
    }
    if ((startM !== 0 && startM !== 30) || (endM !== 0 && endM !== 30)) {
      return { ok: false, message: 'Times must be on :00 or :30 (for example 10:00-12:00, not 10:15-12:00).' };
    }
    const startMin = startH * 60 + startM;
    const endMin = endH * 60 + endM;
    if (startMin >= endMin) {
      return { ok: false, message: 'Each window must end after it starts (for example 09:00-17:00).' };
    }
    windows.push({ startMin, endMin });
  }
  windows.sort((a, b) => a.startMin - b.startMin);
  for (let i = 1; i < windows.length; i++) {
    if (windows[i].startMin < windows[i - 1].endMin) {
      return { ok: false, message: 'Time windows must not overlap.' };
    }
  }
  return { ok: true, date, windows };
}

/** Pure formatter for `/troubleshoot` output: groups consecutive 30-min ticks with the same reason. */
export function formatTroubleshootReport(input: {
  date: string;
  type: CallMinutes;
  bookedCount: number;
  dailyCap: number;
  paused: boolean;
  pauseMessage: string;
  override?: DateOverride;
  explanations: readonly SlotExplanation[];
  busyBlocks?: ReadonlyArray<{ start: number; end: number; title: string; recurrenceLabel?: string | null }>;
  busyUnavailable?: boolean;
}): string {
  const { date, type, bookedCount, dailyCap, paused, pauseMessage, override, explanations, busyBlocks, busyUnavailable } = input;
  const lines: string[] = [`${formatHostDayLabel(date)} (${type} min) · Daily cap: ${bookedCount}/${dailyCap}`];
  if (paused && pauseMessage) lines.push(`Pause message: ${pauseMessage}`);
  if (override?.mode === 'custom') lines.push(`Hours: ${formatWindowsList(override.windows)}`);

  const refWindows = override?.mode === 'custom' ? override.windows : DEFAULT_OPEN_WINDOWS;
  const minStart = Math.min(...refWindows.map((w) => w.startMin));
  const maxEnd = Math.max(...refWindows.map((w) => w.endMin));
  const lastTick = Math.max(minStart, maxEnd - type);

  const visible = explanations.filter((e) => e.startMin >= minStart && e.startMin <= lastTick);
  if (visible.length > 0) {
    let groupStart = visible[0].startMin;
    let groupEnd = visible[0].startMin;
    let groupReason = visible[0].reason;
    const flush = () => {
      const range = groupStart === groupEnd ? formatMinutes(groupStart) : `${formatMinutes(groupStart)}–${formatMinutes(groupEnd)}`;
      lines.push(`${range} · ${groupReason}`);
    };
    for (let i = 1; i < visible.length; i++) {
      const cur = visible[i];
      if (cur.reason === groupReason && cur.startMin === groupEnd + START_STEP_MIN) {
        groupEnd = cur.startMin;
      } else {
        flush();
        groupStart = cur.startMin;
        groupEnd = cur.startMin;
        groupReason = cur.reason;
      }
    }
    flush();
  }
  if (busyUnavailable) {
    lines.push('Busy blocks: unavailable');
  } else if (busyBlocks && busyBlocks.length > 0) {
    const hhmm = (ms: number) => formatInZone(ms, HOST_TIME_ZONE).slice(11);
    const header = 'Busy blocks:';
    let len = lines.join('\n').length;
    if (len + header.length + 1 <= MAX_TELEGRAM_TEXT - 40) {
      lines.push(header);
      len += header.length + 1;
      let remaining = busyBlocks.length;
      for (const b of busyBlocks) {
        const rep = b.recurrenceLabel ? ` (${b.recurrenceLabel})` : '';
        const entry = `- ${hhmm(b.start)}–${hhmm(b.end)}${rep} — ${b.title}`;
        if (len + entry.length + 1 > MAX_TELEGRAM_TEXT - 32) {
          lines.push(`… (${remaining} more)`);
          break;
        }
        lines.push(entry);
        len += entry.length + 1;
        remaining -= 1;
      }
    }
  }
  return lines.join('\n');
}

/** Pure formatter for `/slots` output: merges contiguous starts into copy-pasteable day blocks with booking link. */
export function formatSlotsReport(
  slots: ReadonlyArray<{ start: number; end: number }>,
  type: CallMinutes,
  days: number,
  siteUrl: string,
): string {
  const link = `${siteUrl.replace(/\/$/, '')}/book/${type}`;
  if (slots.length === 0) {
    return `No open ${type}-min slots in the next ${days} ${days === 1 ? 'day' : 'days'}.\nBook here: ${link}`;
  }
  const byDay = new Map<string, Array<{ start: number; end: number }>>();
  for (const s of slots) {
    const d = hostDate(s.start);
    const list = byDay.get(d);
    if (list) list.push(s);
    else byDay.set(d, [s]);
  }
  const stepMs = START_STEP_MIN * MINUTE_MS;
  const hhmm = (ms: number) => formatInZone(ms, HOST_TIME_ZONE).slice(11);
  const gmt = zoneGmtLabel(HOST_TIME_ZONE, slots[0].start);
  const header = `Open ${type}-min slots (${HOST_TIME_ZONE_LABEL} time, ${gmt}):`;
  const footer = `Book here: ${link}`;
  const dayLines: string[] = [];
  for (const [date, list] of byDay) {
    const runs: string[] = [];
    let runStart = list[0].start;
    let runLastStart = list[0].start;
    let runEnd = list[0].end;
    for (let i = 1; i < list.length; i++) {
      if (list[i].start === runLastStart + stepMs) {
        runLastStart = list[i].start;
        runEnd = list[i].end;
      } else {
        runs.push(`${hhmm(runStart)}–${hhmm(runEnd)}`);
        runStart = list[i].start;
        runLastStart = list[i].start;
        runEnd = list[i].end;
      }
    }
    runs.push(`${hhmm(runStart)}–${hhmm(runEnd)}`);
    dayLines.push(`${formatHostDayLabel(date)}: ${runs.join(', ')}`);
  }

  // Keep cleanly under Telegram's 4096-char limit even on busy 30-day ranges.
  const kept: string[] = [];
  let len = header.length + footer.length + 6;
  let truncated = false;
  for (const line of dayLines) {
    if (len + line.length + 1 > MAX_TELEGRAM_TEXT - 16) {
      truncated = true;
      break;
    }
    kept.push(line);
    len += line.length + 1;
  }
  if (truncated) kept.push('…');
  return [header, '', ...kept, '', footer].join('\n');
}

// Why a decision cannot start or could not finish: nothing for an unknown row (S0), BUSY while another claim holds
// the pending row (S2), else its status (S3, S4).
async function refusal(db: D1Database, publicId: string): Promise<string | undefined> {
  const row = await bookingByPublicId(db, publicId);
  if (!row) return undefined;
  return row.status === 'pending' ? BUSY : already(row);
}

// Runs `decide` under the row's claim (P4). The claim is given back on every path, a throw included: release only
// matches a row still pending under this claim, so after a finish it changes nothing.
async function withClaim(t: Turn, publicId: string, decide: (row: BookingRow) => Promise<void>) {
  const claimed = await claimDecision(t.env.DB, publicId, Date.now());
  if (!claimed) return t.say(await refusal(t.env.DB, publicId));
  try {
    await decide(claimed);
  } finally {
    await releaseDecision(t.env.DB, claimed);
  }
}

const isUpcomingMessage = (text: string) =>
  text.startsWith('Upcoming calls') || text === 'No upcoming calls or waiting requests.';
const isUpcomingDetailMessage = (text: string) =>
  text.startsWith('Waiting request ·') || text.startsWith('Confirmed call ·') || text.startsWith('Call (');
const isRequestCardMessage = (text: string) =>
  text.startsWith('New call request') || text.startsWith('VIP call booked');
const isReminderMessage = (text: string) => text.startsWith('Reminder:');
const isStatusMessage = (text: string) =>
  text.startsWith('Booking status:') || text.startsWith('🟢 Booking status:') || text.startsWith('⏸ Booking status:');
const isHealthMessage = (text: string) =>
  text.startsWith('System health') || text.startsWith('🩺 System health');
const isMoreMessage = (text: string) =>
  text.startsWith('More controls') || text.startsWith('⚙️ More tools');
const isHubEditableMessage = (text: string) =>
  isStatusMessage(text) ||
  isMoreMessage(text) ||
  isUpcomingMessage(text) ||
  isUpcomingDetailMessage(text) ||
  text.startsWith('Booking stats') ||
  text.startsWith('📈 Booking stats') ||
  isHealthMessage(text) ||
  text.startsWith('Quiet hours:') ||
  text.startsWith('Timed pause') ||
  text.startsWith('Pick custom hours') ||
  text.startsWith('Troubleshoot') ||
  text.startsWith('Open ') ||
  text.startsWith('No open ') ||
  text.startsWith('Booking notice is now') ||
  text.startsWith('Daily cap is now') ||
  text.startsWith('Morning digest:') ||
  text.startsWith('Pick a day to mark off') ||
  text.startsWith('🏖 Pick a day to mark off') ||
  text.startsWith('Date overrides') ||
  text.startsWith('No date overrides') ||
  text.startsWith('Active invite links') ||
  text.startsWith('No active invite links') ||
  text.startsWith('Active busy blocks') ||
  text.startsWith('No active busy blocks') ||
  text.startsWith('Pending Google sync');

function hasHubBack(replyMarkup: unknown): boolean {
  if (!replyMarkup || typeof replyMarkup !== 'object') return false;
  const rows = (replyMarkup as { inline_keyboard?: unknown }).inline_keyboard;
  if (!Array.isArray(rows)) return false;
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    for (const btn of row) {
      if (btn && typeof btn === 'object' && (btn as { callback_data?: unknown }).callback_data === 'hub:home') {
        return true;
      }
    }
  }
  return false;
}

const isFromUpcoming = (pressedText: string, pressed: number, row: Pick<BookingRow, 'tg_message_id'>) =>
  isUpcomingMessage(pressedText) ||
  isUpcomingDetailMessage(pressedText) ||
  (!isRequestCardMessage(pressedText) && !isReminderMessage(pressedText) && row.tg_message_id !== null && pressed !== row.tg_message_id);
const HOST_CANCEL_ENDED_TEXT = 'That call has already ended.';

function staleSlotNotice(row: BookingRow): string {
  const slot = hostSlot(row);
  return `Updated to ${slot.day} ${slot.times} ${HOST_TIME_ZONE_LABEL} — review and tap again.`;
}

/** Extracts the visible `hcc:<pub>[:r<N>]` confirmation target from `reply_to_message.reply_markup`, or null. */
function extractHostCancelRef(replyMarkup: unknown): { publicId: string; rev?: number } | null {
  if (!replyMarkup || typeof replyMarkup !== 'object') return null;
  const rows = (replyMarkup as { inline_keyboard?: unknown }).inline_keyboard;
  if (!Array.isArray(rows)) return null;
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    for (const btn of row) {
      if (!btn || typeof btn !== 'object') continue;
      const cb = (btn as { callback_data?: unknown }).callback_data;
      if (typeof cb !== 'string') continue;
      const m = HOST_CANCEL_CONFIRM_CB_RE.exec(cb);
      if (m) return { publicId: m[1], rev: m[2] !== undefined ? Number(m[2]) : undefined };
    }
  }
  return null;
}

async function redrawUpcoming(t: Turn, messageId: number, nowMs: number, page = 0) {
  const upcoming = await listUpcomingBookingsPage(t.env.DB, nowMs, page, UPCOMING_PAGE_SIZE);
  await t.tg.editUpcomingCalls(t.env, messageId, upcoming, nowMs);
}

/** Approve (S1): a fresh busy check of the slot over every calendar, nothing excluded (P5), then the event. */
async function approve(t: Turn, row: BookingRow, pressed: number, pressedText = '', expectedRev?: number) {
  const fromUpcoming = isFromUpcoming(pressedText, pressed, row);
  if (expectedRev !== undefined && row.reschedule_count !== expectedRev) {
    if (fromUpcoming) await redrawUpcoming(t, pressed, Date.now());
    else if (isReminderMessage(pressedText)) await t.tg.editReminderPending(t.env, pressed, row, Date.now());
    else await t.tg.editPending(t.env, { ...row, tg_message_id: pressed });
    return t.say(staleSlotNotice(row));
  }
  const google = googleFor(t.env, t.request);
  let event: { eventId: string; meetUrl: string | null };
  try {
    const busy = await google.getBusy(t.env, row.start_utc, row.end_utc);
    if (busy.some((b) => b.start < row.end_utc && b.end > row.start_utc)) {
      await t.tg.sendText(t.env, conflict(row), pressed);
      return t.say();
    }
    let manageUrls: ManageUrls | undefined;
    const secret = resolveManageSecret(t.env, t.request);
    if (secret) {
      const token = await manageToken(secret, row.public_id);
      // Embed Reschedule/Cancel links only when this booking's stored hash matches the recomputed HMAC:
      // legacy pre-Phase-3 random-token bookings or rows created under another secret stay clean (implement-plan §5).
      if (safeEqual(await sha256Hex(token), row.cancel_token_hash)) {
        manageUrls = manageUrlsFor(t.env.SITE_URL, row.public_id, token);
      }
    }
    event = await google.createEvent(t.env, row, manageUrls);
  } catch (error) {
    if (!(error instanceof GoogleError)) throw error;
    report(row, 'approve')(error);
    return t.say(GOOGLE_ERROR);
  }
  // The compensation rule (READINESS S4, cases a–e): the new event is deleted only when D1 confirms that the row does
  // not hold it, best effort and before the answer. A finish that throws may still have applied (D1 can report an
  // error for a write it applied), so a re-read decides, and when that fails too the event is kept (state unknown);
  // the finish error then propagates and the claim is released.
  const takeBack = () => google.deleteEvent(t.env, event.eventId).catch(report(row, 'event delete'));
  const done = await finishDecision(
    t.env.DB,
    row,
    { status: 'confirmed', gcal_event_id: event.eventId, meet_url: event.meetUrl, decline_note: null },
    Date.now(),
  ).catch(async (error: unknown) => {
    const held = await bookingByPublicId(t.env.DB, row.public_id).then(
      (now) => now?.gcal_event_id === event.eventId, // true: (d) the write applied; false: (c) it did not
      () => true, // (e)
    );
    if (!held) await takeBack();
    throw error;
  });
  if (!done) {
    await takeBack(); // (b) lost claim; (a) keeps the event
    return t.say(await refusal(t.env.DB, row.public_id));
  }
  if (fromUpcoming) {
    if (done.tg_message_id != null) await t.tg.editStatus(t.env, done, 'confirmed');
    await redrawUpcoming(t, pressed, Date.now());
    await refreshPinnedStatusBar(t.env, t.tg, Date.now());
    return t.say('Approved');
  }
  if (isReminderMessage(pressedText) && done.tg_message_id != null && done.tg_message_id !== pressed) {
    await t.tg.editStatus(t.env, done, 'confirmed');
    await t.tg.editPlainClosed(t.env, pressed, `Approved. Invite with Meet link sent to ${done.guest_email}.`);
    await refreshPinnedStatusBar(t.env, t.tg, Date.now());
    return t.say('Approved');
  }
  await t.tg.editStatus(t.env, { ...done, tg_message_id: pressed }, 'confirmed');
  await refreshPinnedStatusBar(t.env, t.tg, Date.now());
  return t.say();
}

/** Decline (S1, P6): the email first, then the status, so a declined row always had its email accepted. */
async function decline(
  t: Turn,
  row: BookingRow,
  note: string | null,
  edited: number,
  doneText?: string,
  source: 'card' | 'upcoming' | 'reminder' = 'card',
  expectedRev?: number,
) {
  if (expectedRev !== undefined && row.reschedule_count !== expectedRev) {
    if (source === 'upcoming') await redrawUpcoming(t, edited, Date.now());
    else if (source === 'reminder') await t.tg.editReminderPending(t.env, edited, row, Date.now());
    else await t.tg.editPending(t.env, { ...row, tg_message_id: edited });
    return t.say(staleSlotNotice(row));
  }
  const send = isDev(t.env, t.request) ? sendDevMail : sendMail;
  try {
    await send(t.env, { to: row.guest_email, ...declinedEmail(row, note, `${t.env.SITE_URL}/`) });
  } catch (error) {
    if (!(error instanceof MailError)) throw error;
    report(row, 'decline email')(error);
    return t.say(EMAIL_ERROR);
  }
  const done = await finishDecision(
    t.env.DB,
    row,
    { status: 'declined', gcal_event_id: null, meet_url: null, decline_note: note },
    Date.now(),
  );
  if (!done) return t.say(await refusal(t.env.DB, row.public_id)); // S4: the email went out, the row moved on
  if (source === 'upcoming') {
    if (done.tg_message_id != null) await t.tg.editStatus(t.env, done, 'declined');
    await redrawUpcoming(t, edited, Date.now());
    await refreshPinnedStatusBar(t.env, t.tg, Date.now());
    return t.say(doneText ?? 'Declined');
  }
  if (source === 'reminder') {
    if (done.tg_message_id != null && done.tg_message_id !== edited) {
      await t.tg.editStatus(t.env, done, 'declined');
    }
    await t.tg.editPlainClosed(t.env, edited, `Declined. ${done.guest_name} has been emailed and the time is free again.`);
    await refreshPinnedStatusBar(t.env, t.tg, Date.now());
    return t.say(doneText ?? 'Declined');
  }
  await t.tg.editStatus(t.env, { ...done, tg_message_id: edited }, 'declined');
  await refreshPinnedStatusBar(t.env, t.tg, Date.now());
  return t.say(doneText);
}

/** Step 1 of 2-step Decline (`d:<pub>[:r<N>]`; DD-46, DD-47): swaps buttons to Confirm decline / Back without mutating D1. */
async function onDeclinePrompt(t: Turn, publicId: string, pressed: number, pressedText: string, expectedRev?: number) {
  const row = await bookingByPublicId(t.env.DB, publicId);
  if (!row) return t.say();
  const fromUpcoming = isFromUpcoming(pressedText, pressed, row);
  const fromReminder = !fromUpcoming && isReminderMessage(pressedText);
  const nowMs = Date.now();
  if (row.status !== 'pending') {
    if (fromUpcoming) await redrawUpcoming(t, pressed, nowMs);
    else if (fromReminder) await t.tg.editPlainClosed(t.env, pressed, `Already ${row.status}.`);
    return t.say(already(row));
  }
  if (row.decided_at != null && row.decided_at > nowMs - CLAIM_MS) return t.say(BUSY);
  if (expectedRev !== undefined && row.reschedule_count !== expectedRev) {
    if (fromUpcoming) await redrawUpcoming(t, pressed, nowMs);
    else if (fromReminder) await t.tg.editReminderPending(t.env, pressed, row, nowMs);
    else await t.tg.editPending(t.env, { ...row, tg_message_id: pressed });
    return t.say(staleSlotNotice(row));
  }
  if (fromUpcoming) {
    await t.tg.editUpcomingDeclineConfirm(t.env, pressed, row);
    return t.say('Confirm decline');
  }
  if (fromReminder) {
    await t.tg.editReminderDeclineConfirm(t.env, pressed, row, nowMs);
    return t.say('Confirm decline');
  }
  await t.tg.editDeclineConfirm(t.env, pressed, row);
  return t.say(DECLINE_CONFIRM_TOAST);
}

/** Back from 2-step Decline (`db:` / `dbu:` / `dbr:`; DD-46, DD-47): restores Approve/Decline or syncs real status. */
async function onDeclineBack(t: Turn, publicId: string, pressed: number, source: 'card' | 'upcoming' | 'reminder') {
  const row = await bookingByPublicId(t.env.DB, publicId);
  if (source === 'upcoming') {
    await redrawUpcoming(t, pressed, Date.now());
    return t.say(row && row.status !== 'pending' ? already(row) : undefined);
  }
  if (!row) return t.say();
  if (source === 'reminder') {
    if (row.status !== 'pending') {
      if (row.tg_message_id != null && row.tg_message_id !== pressed) await syncCardStatus(t, row, row.tg_message_id);
      await t.tg.editPlainClosed(t.env, pressed, `Already ${row.status}.`);
      return t.say(already(row));
    }
    await t.tg.editReminderPending(t.env, pressed, row, Date.now());
    return t.say();
  }
  if (row.status !== 'pending') {
    await t.tg.editStatus(t.env, { ...row, tg_message_id: pressed }, row.status);
    return t.say(already(row));
  }
  await t.tg.editPending(t.env, { ...row, tg_message_id: pressed });
  return t.say();
}

async function syncCardStatus(t: Turn, row: BookingRow, messageId: number) {
  const target = { ...row, tg_message_id: messageId };
  if (row.status === 'pending') await t.tg.editPending(t.env, target);
  else await t.tg.editStatus(t.env, target, row.status);
}

/** Step 1 of Host Cancel (`hc:<pub>[:r<N>]`; DD-46): edits Telegram first, then records a 15-min leased `host_cancel_drafts` row. */
async function onHostCancelPrompt(t: Turn, publicId: string, pressed: number, pressedText: string, expectedRev?: number) {
  const nowMs = Date.now();
  const row = await bookingByPublicId(t.env.DB, publicId);
  if (!row) return t.say();
  const fromUpcoming = isFromUpcoming(pressedText, pressed, row);
  if (row.status !== 'confirmed') {
    if (fromUpcoming) await redrawUpcoming(t, pressed, nowMs);
    else if (pressed === row.tg_message_id) await syncCardStatus(t, row, pressed);
    return t.say(already(row));
  }
  if (row.end_utc <= nowMs) {
    if (fromUpcoming) await redrawUpcoming(t, pressed, nowMs);
    return t.say(HOST_CANCEL_ENDED_TEXT);
  }
  if (expectedRev !== undefined && row.reschedule_count !== expectedRev) {
    if (fromUpcoming) await redrawUpcoming(t, pressed, nowMs);
    else await syncCardStatus(t, row, pressed);
    return t.say(staleSlotNotice(row));
  }
  const existing = await hostCancelDraftByMessage(t.env.DB, pressed);
  if (existing && existing.claimed_at != null && existing.claimed_at > nowMs - CLAIM_MS) {
    return t.say(BUSY);
  }
  // Edit Telegram BEFORE updating host_cancel_drafts so a failed Telegram edit can never leave a mismatched draft
  // behind a still-visible previous prompt (DD-46).
  const edited = await t.tg.editHostCancelConfirm(t.env, pressed, row);
  if (!edited) return t.say('Couldn’t update message, try again.');
  const stored = await upsertHostCancelDraft(
    t.env.DB,
    {
      tg_message_id: pressed,
      booking_public_id: row.public_id,
      expected_reschedule_count: row.reschedule_count,
      source_view: fromUpcoming ? 'upcoming' : 'card',
      created_at: nowMs,
      expires_at: nowMs + HOST_CANCEL_DRAFT_TTL_MS,
    },
    nowMs,
  );
  if (!stored) return t.say(BUSY);
  return t.say(HOST_CANCEL_CONFIRM_TOAST);
}

/** Back from Host Cancel confirmation (`hcb:<pub>[:r<N>]`; DD-46): deletes unleased draft and restores prior view. */
async function onHostCancelBack(t: Turn, publicId: string, pressed: number) {
  const nowMs = Date.now();
  const draft = await hostCancelDraftByMessage(t.env.DB, pressed);
  if (draft && draft.claimed_at != null && draft.claimed_at > nowMs - CLAIM_MS) {
    return t.say(BUSY);
  }
  const row = await bookingByPublicId(t.env.DB, publicId);
  const sourceView: 'card' | 'upcoming' =
    draft?.booking_public_id === publicId ? draft.source_view : row && row.tg_message_id === pressed ? 'card' : 'upcoming';
  await deleteHostCancelDraft(t.env.DB, pressed, publicId, nowMs);
  if (sourceView === 'upcoming') {
    await redrawUpcoming(t, pressed, nowMs);
    return t.say(row && row.status !== 'confirmed' ? already(row) : undefined);
  }
  if (!row) return t.say();
  await syncCardStatus(t, row, pressed);
  return t.say(row.status !== 'confirmed' ? already(row) : undefined);
}

/**
 * Executes a leased Host Cancel (DD-46 O3): validates status/revision → Google deleteEvent → atomic cancelConfirmed
 * (with ambiguous D1 re-read and recoverable lease release on D1 error) → optional personal note email → UI sync.
 */
async function executeHostCancel(
  t: Turn,
  draft: HostCancelDraftRow,
  note: string | null,
  promptMsgId: number,
  fromReply: boolean,
) {
  const nowMs = Date.now();
  const claimedAt = draft.claimed_at!;
  const row = await bookingByPublicId(t.env.DB, draft.booking_public_id);
  if (!row) {
    await finishHostCancelDraft(t.env.DB, promptMsgId, claimedAt).catch(() => {});
    return t.say(fromReply ? HINT : undefined);
  }
  if (row.status !== 'confirmed') {
    await finishHostCancelDraft(t.env.DB, promptMsgId, claimedAt).catch(() => {});
    if (draft.source_view === 'upcoming') await redrawUpcoming(t, promptMsgId, nowMs);
    else await syncCardStatus(t, row, promptMsgId);
    return t.say(already(row));
  }
  if (row.end_utc <= nowMs) {
    await finishHostCancelDraft(t.env.DB, promptMsgId, claimedAt).catch(() => {});
    if (draft.source_view === 'upcoming') await redrawUpcoming(t, promptMsgId, nowMs);
    else await syncCardStatus(t, row, promptMsgId);
    return t.say(HOST_CANCEL_ENDED_TEXT);
  }
  if (row.reschedule_count !== draft.expected_reschedule_count) {
    await finishHostCancelDraft(t.env.DB, promptMsgId, claimedAt).catch(() => {});
    if (draft.source_view === 'upcoming') await redrawUpcoming(t, promptMsgId, nowMs);
    else await syncCardStatus(t, row, promptMsgId);
    return t.say(staleSlotNotice(row));
  }
  // Serialize against concurrent confirmed guest reschedule BEFORE touching Google Calendar (DD-46).
  const lockClaimedAt = await claimConfirmedMutation(
    t.env.DB,
    row.id,
    draft.expected_reschedule_count,
    'host_cancel',
    nowMs,
  );
  if (lockClaimedAt === null) {
    const current = await bookingByPublicId(t.env.DB, row.public_id);
    if (!current) {
      await finishHostCancelDraft(t.env.DB, promptMsgId, claimedAt).catch(() => {});
      return t.say(fromReply ? HINT : undefined);
    }
    if (current.status !== 'confirmed') {
      await finishHostCancelDraft(t.env.DB, promptMsgId, claimedAt).catch(() => {});
      if (draft.source_view === 'upcoming') await redrawUpcoming(t, promptMsgId, Date.now());
      else await syncCardStatus(t, current, promptMsgId);
      return t.say(already(current));
    }
    if (current.reschedule_count !== draft.expected_reschedule_count) {
      await finishHostCancelDraft(t.env.DB, promptMsgId, claimedAt).catch(() => {});
      if (draft.source_view === 'upcoming') await redrawUpcoming(t, promptMsgId, Date.now());
      else await syncCardStatus(t, current, promptMsgId);
      return t.say(staleSlotNotice(current));
    }
    await releaseHostCancelDraftClaim(t.env.DB, promptMsgId, claimedAt, Date.now() + HOST_CANCEL_DRAFT_TTL_MS).catch(
      () => {},
    );
    return t.say(BUSY);
  }

  let done: BookingRow | null;
  try {
    // Fail closed on missing gcal_event_id just like guest /cancel (cancel.ts); 404/410 count as deleted.
    try {
      await googleFor(t.env, t.request).deleteEvent(t.env, row.gcal_event_id ?? '');
    } catch (error) {
      if (!(error instanceof GoogleError)) {
        await releaseHostCancelDraftClaim(t.env.DB, promptMsgId, claimedAt, Date.now() + HOST_CANCEL_DRAFT_TTL_MS).catch(
          () => {},
        );
        throw error;
      }
      report(row, 'host cancel delete')(error);
      await releaseHostCancelDraftClaim(t.env.DB, promptMsgId, claimedAt, Date.now() + HOST_CANCEL_DRAFT_TTL_MS).catch(
        () => {},
      );
      return t.say(GOOGLE_ERROR);
    }
    try {
      done = await cancelConfirmedForHost(
        t.env.DB,
        row.id,
        draft.expected_reschedule_count,
        lockClaimedAt,
        Date.now(),
      );
    } catch (error) {
      report(row, 'host cancel db')(error);
      // Re-read ambiguous D1 outcome: a write that applied before throwing must finalize cleanly instead of retrying.
      const reread = await bookingByPublicId(t.env.DB, row.public_id).catch(() => null);
      if (reread?.status === 'cancelled') {
        done = reread;
      } else {
        await releaseHostCancelDraftClaim(t.env.DB, promptMsgId, claimedAt, Date.now() + HOST_CANCEL_DRAFT_TTL_MS).catch(
          () => {},
        );
        return t.say(HOST_CANCEL_DB_RETRY);
      }
    }
  } finally {
    await releaseConfirmedMutation(t.env.DB, row.id, lockClaimedAt).catch(() => {});
  }

  if (!done) {
    // Concurrent guest /cancel, reschedule after stale lease, or parallel host cancel moved the row (DD-46 #1, #2).
    const current = await bookingByPublicId(t.env.DB, row.public_id);
    if (current && current.status === 'confirmed' && current.reschedule_count !== draft.expected_reschedule_count) {
      await finishHostCancelDraft(t.env.DB, promptMsgId, claimedAt).catch(() => {});
      if (draft.source_view === 'upcoming') await redrawUpcoming(t, promptMsgId, Date.now());
      else await syncCardStatus(t, current, promptMsgId);
      return t.say(staleSlotNotice(current));
    }
    if (current && current.status === 'confirmed') {
      await releaseHostCancelDraftClaim(t.env.DB, promptMsgId, claimedAt, Date.now() + HOST_CANCEL_DRAFT_TTL_MS).catch(
        () => {},
      );
      return t.say(BUSY);
    }
    await finishHostCancelDraft(t.env.DB, promptMsgId, claimedAt).catch(() => {});
    if (draft.source_view === 'upcoming') await redrawUpcoming(t, promptMsgId, Date.now());
    else if (current) await syncCardStatus(t, current, promptMsgId);
    return t.say(current ? already(current) : 'Already cancelled');
  }
  await finishHostCancelDraft(t.env.DB, promptMsgId, claimedAt).catch(() => {});
  let mailFailed = false;
  if (note) {
    const send = isDev(t.env, t.request) ? sendDevMail : sendMail;
    try {
      await send(t.env, { to: done.guest_email, ...hostCancelledEmail(done, note, `${t.env.SITE_URL}/`) });
    } catch (error) {
      if (!(error instanceof MailError)) throw error;
      report(done, 'host cancel email')(error);
      mailFailed = true;
    }
  }
  if (done.tg_message_id != null) {
    await t.tg.editStatus(t.env, done, 'cancelled', undefined, true);
  }
  if (draft.source_view === 'upcoming') {
    await redrawUpcoming(t, promptMsgId, Date.now());
  } else if (done.tg_message_id == null || done.tg_message_id !== promptMsgId) {
    await t.tg.editStatus(t.env, { ...done, tg_message_id: promptMsgId }, 'cancelled', undefined, true);
  }
  await refreshPinnedStatusBar(t.env, t.tg, Date.now());
  if (mailFailed) return t.say(HOST_CANCEL_MAIL_FAILED);
  if (note) return t.say(`Cancelled call with ${done.guest_name} and emailed your note. The time is free again.`);
  return t.say('Call cancelled');
}

/** Step 2a of Host Cancel (`hcc:<pub>[:r<N>]`, no personal note; DD-46). */
async function onHostCancelConfirmButton(t: Turn, publicId: string, pressed: number, expectedRev?: number) {
  const nowMs = Date.now();
  const claimed = await claimHostCancelDraft(t.env.DB, pressed, nowMs, publicId, expectedRev);
  if (!claimed) {
    const existing = await hostCancelDraftByMessage(t.env.DB, pressed);
    if (
      existing &&
      existing.booking_public_id === publicId &&
      existing.claimed_at != null &&
      existing.claimed_at > nowMs - CLAIM_MS
    ) {
      return t.say(BUSY);
    }
    const row = await bookingByPublicId(t.env.DB, publicId);
    if (!row) return t.say();
    if (row.status !== 'confirmed') {
      if (existing && existing.booking_public_id === publicId) {
        await deleteHostCancelDraft(t.env.DB, pressed, publicId, nowMs).catch(() => {});
      }
      if (pressed === row.tg_message_id) await syncCardStatus(t, row, pressed);
      else await redrawUpcoming(t, pressed, nowMs);
      return t.say(already(row));
    }
    if (
      existing &&
      (existing.booking_public_id !== publicId ||
        (expectedRev !== undefined && existing.expected_reschedule_count !== expectedRev))
    ) {
      return t.say('Cancel prompt changed — tap Cancel again.');
    }
    if (existing && existing.expires_at <= nowMs) {
      await deleteHostCancelDraft(t.env.DB, pressed, publicId, nowMs).catch(() => {});
      if (existing.source_view === 'upcoming') await redrawUpcoming(t, pressed, nowMs);
      else await t.tg.editStatus(t.env, { ...row, tg_message_id: pressed }, 'confirmed');
    }
    return t.say(HOST_CANCEL_EXPIRED_TEXT);
  }
  return executeHostCancel(t, claimed, null, pressed, false);
}

/** Formats a compact human summary for an on-demand Google Calendar reconciliation run (DD-49). */
function formatSyncSummary(rec: Awaited<ReturnType<typeof reconcileGoogleCalendar>>, verbose = false): string {
  if (!rec.googleReady) return 'Google Calendar is not configured.';
  if (rec.authError) return 'Google Calendar auth failed — refresh GOOGLE_REFRESH_TOKEN.';
  if (rec.aborted) return 'Google Calendar sync hit repeated errors, try again.';
  if (rec.reconciledBookings === 0 && rec.reconciledBusy === 0) {
    return verbose
      ? `Calendar synced (checked ${rec.checkedBookings} calls, ${rec.checkedBusy} busy blocks) — everything up to date.`
      : 'Calendar synced · up to date';
  }
  const parts: string[] = [];
  if (rec.reconciledBookings > 0) {
    parts.push(`${rec.reconciledBookings} cancelled ${rec.reconciledBookings === 1 ? 'call' : 'calls'}`);
  }
  if (rec.reconciledBusy > 0) {
    parts.push(`${rec.reconciledBusy} removed busy ${rec.reconciledBusy === 1 ? 'block' : 'blocks'}`);
  }
  return `Calendar synced · ${parts.join(', ')}`;
}

async function runManualSync(t: Turn, nowMs: number) {
  const dev = isDev(t.env, t.request);
  const tgReady = Boolean(t.env.TELEGRAM_CHAT_ID && (dev || t.env.TELEGRAM_BOT_TOKEN));
  const rec = await reconcileGoogleCalendar(t.env, {
    dev,
    nowMs,
    tgReady,
    tg: t.tg,
    logPrefix: 'telegram sync',
  });
  if (rec.reconciledBookings > 0 || rec.reconciledBusy > 0) {
    await refreshPinnedStatusBar(t.env, t.tg, Date.now());
  }
  return rec;
}

async function buildMoreScreen(t: Turn, nowMs: number) {
  const [settings, pauseUntilUtc, digestRes, quiet, pinnedId] = await Promise.all([
    getHostSettings(t.env.DB, nowMs),
    getPauseUntilUtc(t.env.DB, nowMs),
    readDigestSettings(t.env.DB),
    getQuietHoursSettings(t.env.DB),
    getPinnedStatusMessageId(t.env.DB),
  ]);
  return hubMoreMenuMessage({
    paused: settings.paused,
    pauseUntilUtc,
    digestEnabled: digestRes.settings.digestEnabled,
    digestHour: digestRes.settings.digestHour,
    quiet,
    pinnedActive: pinnedId !== null,
  });
}

async function buildHealthScreen(t: Turn, nowMs: number) {
  const dev = isDev(t.env, t.request);
  const googleReady = dev || Boolean(t.env.GOOGLE_CLIENT_ID && t.env.GOOGLE_CLIENT_SECRET && t.env.GOOGLE_REFRESH_TOKEN);
  const calendarIds = (t.env.GOOGLE_CALENDAR_IDS ?? 'primary')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  let googleOk: boolean | null = null;
  let googleError: string | undefined;
  if (googleReady) {
    try {
      await googleFor(t.env, t.request).getBusy(t.env, nowMs, nowMs + MINUTE_MS);
      googleOk = true;
    } catch (error) {
      googleOk = false;
      googleError = error instanceof GoogleAuthError ? 'auth error' : errorName(error);
    }
  }
  const [telemetry, unresolvedBusyCount, upcomingCounts, activeLinks, quiet, pinnedId] = await Promise.all([
    getHealthTelemetry(t.env.DB),
    tryCountUnresolvedBusyBlocks(t.env.DB),
    upcomingBookingCounts(t.env.DB, nowMs),
    activeInviteLinkCount(t.env.DB, nowMs),
    getQuietHoursSettings(t.env.DB),
    getPinnedStatusMessageId(t.env.DB),
  ]);
  return healthMessage({
    googleReady,
    googleOk,
    googleError,
    calendarIds: calendarIds.length > 0 ? calendarIds : ['primary'],
    resendReady: dev || Boolean(t.env.RESEND_API_KEY),
    telegramReady: Boolean(t.env.TELEGRAM_CHAT_ID && (dev || t.env.TELEGRAM_BOT_TOKEN)),
    manageSecretReady: Boolean(t.env.MANAGE_TOKEN_SECRET?.trim()),
    telemetry,
    unresolvedBusyCount,
    upcomingCounts,
    activeLinks,
    quiet,
    pinnedActive: pinnedId !== null,
    nowMs,
  });
}

async function renderHubScreen(
  t: Turn,
  pressed: number,
  editInPlace: boolean,
  msg: { text: string; reply_markup: { inline_keyboard: unknown[][] } },
) {
  if (editInPlace) {
    await t.tg.editMarkup(t.env, pressed, msg.text, msg.reply_markup);
  } else {
    await t.tg.sendMarkup(t.env, msg.text, msg.reply_markup, pressed);
  }
}

/** Control Hub buttons (`hub:*`; DD-46 O1, DD-49 tabbed edit-in-place navigation). */
async function onHubButton(t: Turn, action: string, pressed: number, pressedText: string, withHub = false) {
  const nowMs = Date.now();
  const inPlace = withHub || isHubEditableMessage(pressedText);

  const upMatch = HUB_UP_CB_RE.exec(action);
  if (upMatch) {
    const page = upMatch[1] !== undefined ? Number(upMatch[1]) : 0;
    const upcoming = await listUpcomingBookingsPage(t.env.DB, nowMs, page, UPCOMING_PAGE_SIZE);
    if (upMatch[1] !== undefined || inPlace) {
      await t.tg.editUpcomingCalls(t.env, pressed, upcoming, nowMs);
    } else {
      await t.tg.sendUpcomingCalls(t.env, upcoming, nowMs, pressed);
    }
    return t.say();
  }

  const statsMatch = HUB_STATS_CB_RE.exec(action);
  if (statsMatch) {
    const days = Number(statsMatch[1]);
    const stats = await bookingStatsSince(t.env.DB, nowMs - days * DAY_MS, days);
    await renderHubScreen(t, pressed, inPlace, statsMessage(stats));
    return t.say();
  }

  switch (action) {
    case 'home': {
      const status = await buildStatusPayload(t);
      await t.tg.editStatusHub(t.env, pressed, status.text, status.paused, status.badges);
      return t.say();
    }
    case 'open': {
      const status = await buildStatusPayload(t);
      await t.tg.sendStatusHub(t.env, status.text, status.paused, undefined, status.badges);
      return t.say();
    }
    case 'more': {
      const msg = await buildMoreScreen(t, nowMs);
      await renderHubScreen(t, pressed, inPlace, msg);
      return t.say();
    }
    case 'sync': {
      const rec = await runManualSync(t, nowMs);
      if (isUpcomingMessage(pressedText)) {
        await redrawUpcoming(t, pressed, Date.now());
      } else if (isHealthMessage(pressedText)) {
        const health = await buildHealthScreen(t, Date.now());
        await t.tg.editMarkup(t.env, pressed, health.text, health.reply_markup);
      } else if (isStatusMessage(pressedText)) {
        const status = await buildStatusPayload(t);
        await t.tg.editStatusHub(t.env, pressed, status.text, status.paused, status.badges);
      }
      return t.say(formatSyncSummary(rec, false));
    }
    case 'notice': {
      const current = await getNoticeHours(t.env.DB);
      if (inPlace) {
        const msg = noticeMenuMessage(current, true);
        await t.tg.editMarkup(t.env, pressed, msg.text, msg.reply_markup);
      } else {
        await t.tg.sendNoticeMenu(t.env, current, pressed);
      }
      return t.say();
    }
    case 'cap': {
      const settings = await getHostSettings(t.env.DB, nowMs);
      if (inPlace) {
        const msg = capMenuMessage(settings.dailyCap, true);
        await t.tg.editMarkup(t.env, pressed, msg.text, msg.reply_markup);
      } else {
        await t.tg.sendCapMenu(t.env, settings.dailyCap, pressed);
      }
      return t.say();
    }
    case 'pause': {
      const settings = await getHostSettings(t.env.DB, nowMs);
      const alreadyPaused = settings.paused;
      if (!alreadyPaused) await setBookingsPaused(t.env.DB, true, '', nowMs, null);
      if (isStatusMessage(pressedText)) {
        const status = await buildStatusPayload(t);
        await t.tg.editStatusHub(t.env, pressed, status.text, status.paused, status.badges);
      } else if (!alreadyPaused) {
        await t.tg.sendPausedNotice(t.env, '', pressed);
      }
      if (!alreadyPaused) await refreshPinnedStatusBar(t.env, t.tg, Date.now());
      return t.say(alreadyPaused ? 'Already paused' : 'Bookings paused');
    }
    case 'pausemenu': {
      const [settings, pauseUntilUtc] = await Promise.all([
        getHostSettings(t.env.DB, nowMs),
        getPauseUntilUtc(t.env.DB, nowMs),
      ]);
      const msg = timedPauseMenuMessage(settings.paused, pauseUntilUtc, settings.pauseMessage, true);
      await renderHubScreen(t, pressed, inPlace, msg);
      return t.say();
    }
    case 'digest': {
      const read = await readDigestSettings(t.env.DB);
      if (!read.ok) return t.say(DIGEST_READ_ERROR);
      const msg = digestMenuMessage(read.settings.digestEnabled, read.settings.digestHour, inPlace);
      await renderHubScreen(t, pressed, inPlace, msg);
      return t.say();
    }
    case 'quiet': {
      const quiet = await getQuietHoursSettings(t.env.DB);
      const msg = quietHoursMenuMessage(quiet, inPlace);
      await renderHubScreen(t, pressed, inPlace, msg);
      return t.say();
    }
    case 'off': {
      const msg = offPickerMessage(hostDate(nowMs), inPlace);
      await renderHubScreen(t, pressed, inPlace, msg);
      return t.say();
    }
    case 'hours': {
      const msg = hoursDatePickerMessage(hostDate(nowMs), inPlace);
      await renderHubScreen(t, pressed, inPlace, msg);
      return t.say();
    }
    case 'clear': {
      const today = hostDate(nowMs);
      const overrides = await getDateOverrides(t.env.DB, today, hostDate(nowMs + HORIZON_MS));
      const msg = clearOverridesMessage(overrides, inPlace);
      await renderHubScreen(t, pressed, inPlace, msg);
      return t.say();
    }
    case 'links': {
      const links = await listActiveInviteLinks(t.env.DB, nowMs, ACTIVE_LINKS_LIMIT);
      const msg = activeLinksMessage(links, t.env.SITE_URL, inPlace);
      await renderHubScreen(t, pressed, inPlace, msg);
      return t.say();
    }
    case 'busylist': {
      const listRes = await tryListManageableBusyBlocks(t.env.DB, nowMs, ACTIVE_BUSY_LIMIT);
      if (!listRes.ok) return t.say(BUSY_LOAD_ERROR);
      const msg = busyListMessage(listRes.blocks, listRes.unresolved, 0, 0);
      const kb = inPlace
        ? {
            inline_keyboard: [
              ...msg.reply_markup.inline_keyboard,
              [
                { text: '← More', callback_data: 'hub:more' },
                { text: '← Hub', callback_data: 'hub:home' },
              ],
            ],
          }
        : msg.reply_markup;
      await renderHubScreen(t, pressed, inPlace, { text: msg.text, reply_markup: kb });
      return t.say();
    }
    case 'health': {
      const msg = await buildHealthScreen(t, nowMs);
      await renderHubScreen(t, pressed, inPlace, msg);
      return t.say();
    }
    case 'ts': {
      const msg = troubleshootDatePickerMessage(hostDate(nowMs));
      await renderHubScreen(t, pressed, inPlace, msg);
      return t.say();
    }
    case 'pin': {
      const outcome = await createOrRefreshPinnedStatusBar(t.env, t.tg, nowMs, { forceCreate: true });
      if (outcome === 'failed') return t.say('Couldn’t pin status bar, try again.');
      if (isMoreMessage(pressedText)) {
        const more = await buildMoreScreen(t, Date.now());
        await t.tg.editMarkup(t.env, pressed, more.text, more.reply_markup);
      }
      return t.say(outcome === 'created' ? 'Pinned live status bar' : 'Pinned status bar refreshed');
    }
    case 'pinref': {
      const outcome = await createOrRefreshPinnedStatusBar(t.env, t.tg, nowMs, { forceCreate: false });
      return t.say(outcome === 'failed' ? 'Couldn’t refresh status bar' : 'Status bar refreshed');
    }
    case 'link': {
      // Always send a fresh clean picker message (no Hub quote) so each link creation has its own link_picker_uses key.
      await t.tg.sendLinkMenu(t.env);
      return t.say();
    }
    case 'slots': {
      const res = await buildSlotsReport(t, undefined);
      if (!res.ok) return t.say(res.text);
      if (inPlace) {
        const kb = slotsKeyboard(30, 7, true);
        await t.tg.editMarkup(t.env, pressed, res.text, kb);
      } else {
        await t.tg.sendText(t.env, res.text, pressed);
      }
      return t.say();
    }
    default:
      return t.say();
  }
}

/** Shows full booking details in place when tapping `Info #N` (`uv:<pub>:<page>`) in `/upcoming` (DD-49). */
async function onUpcomingViewButton(t: Turn, publicId: string, page: number, pressed: number) {
  const row = await bookingByPublicId(t.env.DB, publicId);
  if (!row) return t.say('Booking not found');
  const nowMs = Date.now();
  const history = await guestPastBookingSummary(t.env.DB, row.guest_email, row.public_id, nowMs);
  const msg = upcomingDetailMessage(row, page, nowMs, history);
  await t.tg.editMarkup(t.env, pressed, msg.text, msg.reply_markup);
  return t.say();
}

/** Quiet Hours toggle & window preset callbacks (`qh:<0|1>`, `qhw:<start>:<end>`; DD-49). */
async function onQuietButton(t: Turn, data: string, pressed: number, withHubBack: boolean) {
  const nowMs = Date.now();
  const current = await getQuietHoursSettings(t.env.DB);
  const toggleMatch = QUIET_TOGGLE_CB_RE.exec(data);
  if (toggleMatch) {
    const target = toggleMatch[1] === '1';
    const already = current.enabled === target;
    if (!already) await setQuietHoursEnabled(t.env.DB, target, nowMs);
    const next = { ...current, enabled: target };
    const msg = quietHoursMenuMessage(next, withHubBack);
    await t.tg.editMarkup(t.env, pressed, msg.text, msg.reply_markup);
    return t.say(already ? (target ? 'Already On' : 'Already Off') : target ? 'Quiet hours: On' : 'Quiet hours: Off');
  }
  const winMatch = QUIET_WIN_CB_RE.exec(data);
  if (winMatch) {
    const startMin = Number(winMatch[1]);
    const endMin = Number(winMatch[2]);
    if (startMin < 0 || startMin >= 24 * 60 || endMin < 0 || endMin >= 24 * 60 || startMin === endMin) {
      return t.say();
    }
    await setQuietHoursWindow(t.env.DB, startMin, endMin, nowMs);
    const next = { enabled: true, startMin, endMin };
    const msg = quietHoursMenuMessage(next, withHubBack);
    await t.tg.editMarkup(t.env, pressed, msg.text, msg.reply_markup);
    return t.say(`Quiet: ${formatBusyMinutes(startMin)}–${formatBusyMinutes(endMin)}`);
  }
  return t.say();
}

/** Timed Pause presets (`pt:<1d|3d|7d|0>`; DD-49). */
async function onTimedPauseButton(t: Turn, code: '1d' | '3d' | '7d' | '0', pressed: number) {
  const nowMs = Date.now();
  const today = hostDate(nowMs);
  let untilUtc: number | null = null;
  let toast = 'Paused until resumed';
  if (code === '1d') {
    untilUtc = hostTimeToMs(addCalendarDays(today, 1), OPEN_START_MIN);
    toast = 'Paused until tomorrow 09:00';
  } else if (code === '3d') {
    untilUtc = nowMs + 3 * DAY_MS;
    toast = 'Paused for 3 days';
  } else if (code === '7d') {
    untilUtc = nowMs + 7 * DAY_MS;
    toast = 'Paused for 1 week';
  }
  const existing = await getHostSettings(t.env.DB, nowMs);
  await setBookingsPaused(t.env.DB, true, existing.pauseMessage, nowMs, untilUtc);
  const status = await buildStatusPayload(t);
  await t.tg.editStatusHub(t.env, pressed, status.text, status.paused, status.badges);
  await refreshPinnedStatusBar(t.env, t.tg, Date.now());
  return t.say(toast);
}

/** Interactive `/hours` date & preset picker callbacks (`hr:d:<date>`, `hr:p:<date>:<code>`; DD-49). */
async function onHoursPickButton(t: Turn, data: string, pressed: number) {
  const nowMs = Date.now();
  const today = hostDate(nowMs);
  const horizonEnd = hostDate(nowMs + HORIZON_MS);
  const dateMatch = HOURS_DATE_CB_RE.exec(data);
  if (dateMatch) {
    const date = dateMatch[1];
    if (!isRealDate(date) || date < today || date > horizonEnd) {
      return t.say(`Date must be between ${today} and ${horizonEnd}.`);
    }
    const msg = hoursPresetPickerMessage(date);
    await t.tg.editMarkup(t.env, pressed, msg.text, msg.reply_markup);
    return t.say();
  }
  const presetMatch = HOURS_PRESET_CB_RE.exec(data);
  if (presetMatch) {
    const [, date, code] = presetMatch;
    const preset = HOURS_PRESETS.find((p) => p.code === code);
    if (!preset || !isRealDate(date)) return t.say();
    if (date < today || date > horizonEnd) {
      return t.say(`Date must be between ${today} and ${horizonEnd}.`);
    }
    await setDateHours(t.env.DB, date, preset.windows, nowMs);
    await t.tg.editMarkup(
      t.env,
      pressed,
      `Set custom hours for ${formatHostDayLabel(date)} (${date}): ${formatWindowsList(preset.windows)} ${HOST_TIME_ZONE_LABEL}.`,
      {
        inline_keyboard: [
          [
            { text: '← More', callback_data: 'hub:more' },
            { text: '← Hub', callback_data: 'hub:home' },
          ],
        ],
      },
    );
    return t.say('Custom hours saved');
  }
  return t.say();
}

/** Interactive `/slots` duration & horizon switcher (`sl:<30|60>:<3|7|14>`; DD-49). */
async function onSlotsSwitchButton(t: Turn, type: 30 | 60, days: number, pressed: number, withHubBack: boolean) {
  const res = await buildSlotsReport(t, `${type} ${days}`);
  if (!res.ok) return t.say(res.text);
  await t.tg.editMarkup(t.env, pressed, res.text, slotsKeyboard(type, days, withHubBack));
  return t.say(`${type}m · ${days}d`);
}

/** Interactive `/troubleshoot` date & duration callback (`ts:<date>:<30|60>`; DD-49). */
async function onTroubleshootPickButton(t: Turn, date: string, type: 30 | 60, pressed: number) {
  if (!isRealDate(date)) return t.say();
  const report = await buildTroubleshootReport(t, date, type);
  if (!report.ok) return t.say(report.text);
  await t.tg.editMarkup(t.env, pressed, report.text, troubleshootResultKeyboard(date, type));
  return t.say();
}

/** 1-tap `/link` type picker button (`lk:<15|30|45|60>:<0|1>`; DD-46 O5), strictly idempotent per picker message. */
async function onLinkPickButton(t: Turn, type: InviteCallMinutes, vip: boolean, pressed: number) {
  const nowMs = Date.now();
  const { link, created } = await claimOrCreatePickerInviteLink(t.env.DB, pressed, {
    code: randomId(INVITE_CODE_BYTES),
    type,
    label: defaultInviteLabel(type, vip),
    autoApprove: vip,
    ignoreNotice: vip,
    createdAt: nowMs,
    expiresAt: nowMs + INVITE_DEFAULT_TTL_MS,
  });
  await t.tg.editPlainClosed(t.env, pressed, formatCreatedInviteLink(link, t.env.SITE_URL));
  return t.say(created ? 'Link created' : 'Already created');
}

/** 1-tap `/off` 7-day picker button (`off:<YYYY-MM-DD>`; DD-46 O5, DD-49). */
async function onOffPickButton(t: Turn, date: string, pressed: number, withHubBack = false) {
  const nowMs = Date.now();
  const today = hostDate(nowMs);
  const horizonEnd = hostDate(nowMs + HORIZON_MS);
  if (!isRealDate(date)) return t.say();
  if (date < today || date > horizonEnd) {
    return t.say(`Date must be between ${today} and ${horizonEnd}.`);
  }
  await setDateOff(t.env.DB, date, nowMs);
  const text = `Marked ${formatHostDayLabel(date)} (${date}) as off. Existing bookings are unchanged.`;
  if (withHubBack) {
    await t.tg.editMarkup(t.env, pressed, text, {
      inline_keyboard: [
        [
          { text: '← More', callback_data: 'hub:more' },
          { text: '← Hub', callback_data: 'hub:home' },
        ],
      ],
    });
  } else {
    await t.tg.editPlainClosed(t.env, pressed, text);
  }
  return t.say('Day marked off');
}

/** 1-tap `/clear` override removal button (`clr:<YYYY-MM-DD>`; DD-46 O5, DD-49). */
async function onClearPickButton(t: Turn, date: string, pressed: number, withHubBack = false) {
  if (!isRealDate(date)) return t.say();
  const nowMs = Date.now();
  const today = hostDate(nowMs);
  const horizonEnd = hostDate(nowMs + HORIZON_MS);
  const deleted = await clearDateOverride(t.env.DB, date);
  const remaining = await getDateOverrides(t.env.DB, today, horizonEnd);
  if (withHubBack) {
    const msg = clearOverridesMessage(remaining, true);
    await t.tg.editMarkup(t.env, pressed, msg.text, msg.reply_markup);
  } else {
    await t.tg.editClearMenu(t.env, pressed, remaining);
  }
  return t.say(deleted ? 'Override cleared' : 'Already cleared');
}

/** Builds today's Morning Agenda payload without touching `digest_last_sent_date` (used by `/digest test` & `dg:test`). */
async function buildMorningAgendaData(db: D1Database, nowMs: number): Promise<MorningAgendaData> {
  const today = hostDate(nowMs);
  const bounds = hostDayBounds(today);
  const [confirmedToday, upcomingPending, activeBusyRes, hostSettings, pauseUntilUtc] = await Promise.all([
    confirmedBookingsBetween(db, bounds.start, bounds.end, nowMs, 50),
    listUpcomingBookings(db, nowMs, 50),
    tryListAllActiveBusyBlocks(db, bounds.start),
    getHostSettings(db, nowMs),
    getPauseUntilUtc(db, nowMs),
  ]);
  const busyToday = activeBusyRes.ok
    ? activeBusyRes.blocks
        .flatMap((b) =>
          expandBusyOccurrences(b, bounds.start, bounds.end).map((o) => ({
            start: o.start,
            end: o.end,
            title: b.title,
            recurrenceLabel: b.recurrence_label,
          })),
        )
        .sort((a, b) => a.start - b.start || a.end - b.end)
    : [];
  return {
    hostDate: today,
    confirmedToday,
    pendingAll: upcomingPending.pending,
    pendingTotal: upcomingPending.pendingTotal,
    busyToday,
    paused: hostSettings.paused,
    pauseUntilUtc,
  };
}

/** `/digest` inline buttons (`dg:1`, `dg:0`, `dgh:<h>`, `dg:test`; DD-47, DD-49). Rejects on settings read error instead of faking "Already ...". */
async function onDigestButton(t: Turn, data: string, pressed: number, withHubBack = false) {
  const nowMs = Date.now();
  if (data === 'dg:test') {
    const agenda = await buildMorningAgendaData(t.env.DB, nowMs);
    if (agenda.confirmedToday.length === 0 && agenda.pendingAll.length === 0) {
      await t.tg.sendText(t.env, DIGEST_EMPTY_TEXT, pressed);
      return t.say('Preview sent');
    }
    try {
      await t.tg.sendMorningAgenda(t.env, agenda, nowMs, pressed);
      return t.say('Preview sent');
    } catch (error) {
      console.error(`telegram digest preview failed (${errorName(error)})`);
      return t.say('Couldn’t send preview, try again.');
    }
  }
  const read = await readDigestSettings(t.env.DB);
  if (!read.ok) return t.say(DIGEST_READ_ERROR);
  const current = read.settings;
  if (data === 'dg:1' || data === 'dg:0') {
    const target = data === 'dg:1';
    const alreadySame = current.digestEnabled === target;
    if (!alreadySame) await setDigestEnabled(t.env.DB, target, nowMs);
    if (withHubBack) {
      const msg = digestMenuMessage(target, current.digestHour, true);
      await t.tg.editMarkup(t.env, pressed, msg.text, msg.reply_markup);
    } else {
      await t.tg.editDigestMenu(t.env, pressed, target, current.digestHour);
    }
    if (!alreadySame) await refreshPinnedStatusBar(t.env, t.tg, Date.now());
    return t.say(alreadySame ? (target ? 'Already On' : 'Already Off') : target ? 'Digest: On' : 'Digest: Off');
  }
  const hourMatch = DIGEST_HOUR_CB_RE.exec(data);
  if (hourMatch) {
    const hour = Number(hourMatch[1]);
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) return t.say();
    const alreadySame = current.digestHour === hour;
    if (!alreadySame) await setDigestHour(t.env.DB, hour, nowMs);
    if (withHubBack) {
      const msg = digestMenuMessage(current.digestEnabled, hour, true);
      await t.tg.editMarkup(t.env, pressed, msg.text, msg.reply_markup);
    } else {
      await t.tg.editDigestMenu(t.env, pressed, current.digestEnabled, hour);
    }
    if (!alreadySame) await refreshPinnedStatusBar(t.env, t.tg, Date.now());
    const hh = formatDigestHour(hour);
    return t.say(alreadySame ? `Already ${hh}` : `Digest: ${hh}`);
  }
  return t.say();
}

/** A button press (columns A and D; DD-31 `n:<hours>`; Phase 2 `c:<1..6>`, `p:0`; Phase 5 `rev:<code>`; DD-45 `b:*`; DD-46 `hub:*`, `lk:*`, `off:*`, `clr:*`, `dc:`, `db:`, `dcu:`, `dbu:`, `hc:`, `hcc:`, `hcb:`; DD-47 `dg:*`, `dgh:*`, `dcr:`, `dbr:`; DD-49 `uv:`, `qh:`, `qhw:`, `pt:`, `hr:`, `sl:`, `ts:`). Unknown data answers without text. */
async function onButton(
  t: Turn,
  data: unknown,
  pressed: number,
  callbackId: string,
  pressedText = '',
  pressedMarkup?: unknown,
) {
  const withHub = hasHubBack(pressedMarkup);
  if (typeof data === 'string' && data.startsWith('b:')) return onBusyButton(t, data, pressed, callbackId);
  if (typeof data === 'string' && data.startsWith('hub:')) {
    return onHubButton(t, data.slice(4), pressed, pressedText, withHub);
  }
  if (typeof data === 'string' && (data.startsWith('dg:') || data.startsWith('dgh:'))) {
    return onDigestButton(t, data, pressed, withHub);
  }
  if (typeof data === 'string' && (data.startsWith('qh:') || data.startsWith('qhw:'))) {
    return onQuietButton(t, data, pressed, withHub);
  }
  const uvMatch = typeof data === 'string' ? UPCOMING_VIEW_CB_RE.exec(data) : null;
  if (uvMatch) return onUpcomingViewButton(t, uvMatch[1], Number(uvMatch[2]), pressed);
  const ptMatch = typeof data === 'string' ? PAUSE_TIMED_CB_RE.exec(data) : null;
  if (ptMatch) return onTimedPauseButton(t, ptMatch[1] as '1d' | '3d' | '7d' | '0', pressed);
  if (typeof data === 'string' && data.startsWith('hr:')) return onHoursPickButton(t, data, pressed);
  const slMatch = typeof data === 'string' ? SLOTS_SWITCH_CB_RE.exec(data) : null;
  if (slMatch) return onSlotsSwitchButton(t, Number(slMatch[1]) as 30 | 60, Number(slMatch[2]), pressed, withHub);
  const tsMatch = typeof data === 'string' ? TS_PICK_CB_RE.exec(data) : null;
  if (tsMatch) return onTroubleshootPickButton(t, tsMatch[1], Number(tsMatch[2]) as 30 | 60, pressed);
  const linkPick = typeof data === 'string' ? LINK_PICK_CB_RE.exec(data) : null;
  if (linkPick) return onLinkPickButton(t, Number(linkPick[1]) as InviteCallMinutes, linkPick[2] === '1', pressed);
  const offPick = typeof data === 'string' ? OFF_PICK_CB_RE.exec(data) : null;
  if (offPick) return onOffPickButton(t, offPick[1], pressed, withHub);
  const clrPick = typeof data === 'string' ? CLR_PICK_CB_RE.exec(data) : null;
  if (clrPick) return onClearPickButton(t, clrPick[1], pressed, withHub);
  const notice = NOTICE_HOURS_CHOICES.find((h) => data === `n:${h}`);
  if (notice !== undefined) return onNoticeButton(t, notice, pressed, withHub);
  const cap = DAILY_CAP_CHOICES.find((c) => data === `c:${c}`);
  if (cap !== undefined) return onCapButton(t, cap, pressed, withHub);
  if (data === 'p:0') return onResumeButton(t, pressed, pressedText);
  const revokeMatch = typeof data === 'string' ? REVOKE_CB_RE.exec(data) : null;
  if (revokeMatch) return onRevokeLinkButton(t, revokeMatch[1], pressed, withHub);
  const match = typeof data === 'string' ? BOOKING_ACTION_CB_RE.exec(data) : null;
  if (!match) return t.say();
  const [, action, publicId, revRaw] = match;
  const expectedRev = revRaw !== undefined ? Number(revRaw) : undefined;
  switch (action) {
    case 'a':
      return withClaim(t, publicId, (row) => approve(t, row, pressed, pressedText, expectedRev));
    case 'd':
      return onDeclinePrompt(t, publicId, pressed, pressedText, expectedRev);
    case 'dc':
      return withClaim(t, publicId, (row) => decline(t, row, null, pressed, undefined, 'card', expectedRev));
    case 'db':
      return onDeclineBack(t, publicId, pressed, 'card');
    case 'dcu':
      return withClaim(t, publicId, (row) => decline(t, row, null, pressed, 'Declined', 'upcoming', expectedRev));
    case 'dbu':
      return onDeclineBack(t, publicId, pressed, 'upcoming');
    case 'dcr':
      return withClaim(t, publicId, (row) => decline(t, row, null, pressed, 'Declined', 'reminder', expectedRev));
    case 'dbr':
      return onDeclineBack(t, publicId, pressed, 'reminder');
    case 'hc':
      return onHostCancelPrompt(t, publicId, pressed, pressedText, expectedRev);
    case 'hcc':
      return onHostCancelConfirmButton(t, publicId, pressed, expectedRev);
    case 'hcb':
      return onHostCancelBack(t, publicId, pressed);
    default:
      return t.say();
  }
}

// ---- /busy interactive picker, 1-line command & remove handlers (DD-45, Phase 6) ----

async function tryListActiveBusyBlocks(
  db: D1Database,
  nowMs: number,
  limit = ACTIVE_BUSY_LIMIT,
): Promise<{ ok: true; blocks: BusyBlockRow[] } | { ok: false }> {
  try {
    return { ok: true, blocks: await listActiveBusyBlocks(db, nowMs, limit) };
  } catch (error) {
    console.error(`telegram busy: list failed (${errorName(error)})`);
    return { ok: false };
  }
}

async function tryCountActiveBusyBlocks(db: D1Database, nowMs: number): Promise<number | null> {
  try {
    return await countActiveBusyBlocks(db, nowMs);
  } catch (error) {
    console.error(`telegram busy: count failed (${errorName(error)})`);
    return null;
  }
}

async function tryListAllActiveBusyBlocks(
  db: D1Database,
  fromMs: number,
): Promise<{ ok: true; blocks: BusyBlockRow[] } | { ok: false }> {
  try {
    return { ok: true, blocks: await listAllActiveBusyBlocks(db, fromMs) };
  } catch (error) {
    console.error(`telegram busy: listAll failed (${errorName(error)})`);
    return { ok: false };
  }
}

async function checkOverlappingBookings(
  db: D1Database,
  block: ExpandableBusyBlock,
  nowMs: number,
): Promise<{ overlaps: OverlapBooking[]; failed: boolean }> {
  // Expand through the end of the final bookable host date so calls that start inside the horizon and end past
  // `nowMs + HORIZON_MS` (permitted by `slots.ts`) still trigger DD-45 overlap warnings on preview and save.
  const horizonEndMs = hostDayBounds(hostDate(nowMs + HORIZON_MS)).end;
  const occs = expandBusyOccurrences(block, nowMs, horizonEndMs);
  if (occs.length === 0) return { overlaps: [], failed: false };
  try {
    const rows = await activeRowsBetween(db, nowMs, horizonEndMs);
    const overlaps = rows.filter((row) => occs.some((o) => o.start < row.end_utc && o.end > row.start_utc));
    return { overlaps, failed: false };
  } catch (error) {
    console.error(`telegram busy: overlap check failed (${errorName(error)})`);
    return { overlaps: [], failed: true };
  }
}

async function tryListManageableBusyBlocks(
  db: D1Database,
  nowMs: number,
  limit = ACTIVE_BUSY_LIMIT,
): Promise<{ ok: true; blocks: BusyBlockRow[]; unresolved: BusyBlockRow[] } | { ok: false }> {
  try {
    const [blocks, unresolved] = await Promise.all([
      listActiveBusyBlocks(db, nowMs, limit),
      listUnresolvedBusyBlocks(db, limit),
    ]);
    return { ok: true, blocks, unresolved };
  } catch (error) {
    console.error(`telegram busy: list failed (${errorName(error)})`);
    return { ok: false };
  }
}

async function tryCountUnresolvedBusyBlocks(db: D1Database): Promise<number> {
  try {
    return await countUnresolvedBusyBlocks(db);
  } catch (error) {
    console.error(`telegram busy: unresolved count failed (${errorName(error)})`);
    return 0;
  }
}

/** Extracts the rendered review `{ opId, rev }` from `reply_to_message.reply_markup` (`b:ok:<opId>:<rev>`), or null. */
function extractBusyReviewRef(replyMarkup: unknown): { opId: string; rev: number } | null {
  if (!replyMarkup || typeof replyMarkup !== 'object') return null;
  const rows = (replyMarkup as { inline_keyboard?: unknown }).inline_keyboard;
  if (!Array.isArray(rows)) return null;
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    for (const btn of row) {
      if (!btn || typeof btn !== 'object') continue;
      const cb = (btn as { callback_data?: unknown }).callback_data;
      if (typeof cb !== 'string') continue;
      const m = BUSY_OK_CB_RE.exec(cb);
      if (m) return { opId: m[1], rev: Number(m[2]) };
    }
  }
  return null;
}

/** Spawns a fresh `/busy` picker message backed by a non-reusable `busy_picker_ops` record. */
async function launchNewBusyPicker(t: Turn, today: string, nowMs: number, replyTo?: number) {
  const opId = randomId(6);
  const expiresAt = nowMs + BUSY_DRAFT_TTL_MS;
  await createBusyPickerOp(t.env.DB, opId, null, nowMs, expiresAt);
  const activeCount = await tryCountActiveBusyBlocks(t.env.DB, nowMs);
  const sentId = await t.tg.sendBusyDatePicker(t.env, today, 0, activeCount, opId, replyTo);
  if (sentId !== null) {
    await bindBusyPickerOpMessage(t.env.DB, opId, sentId, nowMs, expiresAt).catch(() => {});
  }
}

/**
 * Verifies a picker callback's non-reusable `opId` is open, unexpired, and bound to `pressed`.
 * Rejects stale/cancelled/pruned picker callbacks without ever reopening a closed session, while still preserving
 * reservation-level recovery when an unresolved `creating`/`cancelling` Google event exists on `pressed`.
 */
async function verifyOpenPickerOp(
  t: Turn,
  opId: string,
  pressed: number,
  nowMs: number,
  opts: { allowExpiredCancel?: boolean } = {},
): Promise<{ ok: true } | { ok: false }> {
  const op = await busyPickerOpById(t.env.DB, opId);
  if (!op) {
    const pending = await busyBlockByDedupKey(t.env.DB, `picker:${pressed}`).catch(() => null);
    if (pending && (pending.status === 'creating' || pending.status === 'cancelling')) {
      if (opts.allowExpiredCancel) return { ok: true };
      await handleExpiredOrMissingPicker(t, pressed, nowMs, 'button');
      return { ok: false };
    }
    await t.say('Picker closed');
    return { ok: false };
  }
  if (op.tg_message_id !== null && op.tg_message_id !== pressed) {
    await t.say('Picker closed');
    return { ok: false };
  }
  if (op.status === 'saved') {
    await t.say('Already saved');
    return { ok: false };
  }
  if (op.status === 'cancelled') {
    await t.say('Picker closed');
    return { ok: false };
  }
  if (op.status === 'expired' || op.expires_at <= nowMs) {
    if (opts.allowExpiredCancel) {
      const pending = await busyBlockByDedupKey(t.env.DB, `picker:${pressed}`).catch(() => null);
      if (pending && (pending.status === 'creating' || pending.status === 'cancelling')) return { ok: true };
    }
    if (op.status === 'open') await closeBusyPickerOp(t.env.DB, opId, 'expired', nowMs).catch(() => {});
    await handleExpiredOrMissingPicker(t, pressed, nowMs, 'button');
    return { ok: false };
  }
  const bound = await bindBusyPickerOpMessage(t.env.DB, opId, pressed, nowMs, nowMs + BUSY_DRAFT_TTL_MS);
  if (!bound) {
    await t.say('Picker closed');
    return { ok: false };
  }
  return { ok: true };
}

const isReservationElapsed = (row: Pick<BusyBlockRow, 'recurrence_end_utc'>, nowMs: number): boolean =>
  row.recurrence_end_utc !== null && row.recurrence_end_utc <= nowMs;

const BUSY_ELAPSED_SYNCED_TEXT = 'That busy time already passed (existing Google Calendar event was already synced).';

/** Checks if a picker message has already reached a terminal or in-flight/pending-retry save state. */
async function terminalPickerToast(db: D1Database, msgId: number, nowMs: number = Date.now()): Promise<string | null> {
  const [existingBlock, draft] = await Promise.all([
    busyBlockByDedupKey(db, `picker:${msgId}`),
    busyDraftByMessage(db, msgId),
  ]);
  if (existingBlock) {
    if (existingBlock.status === 'creating' || existingBlock.status === 'cancelling') {
      const liveLease = existingBlock.claimed_at !== null && existingBlock.claimed_at > nowMs - CLAIM_MS;
      return liveLease ? BUSY : 'Tap Save to retry or Cancel.';
    }
    if (existingBlock.status === 'cancelled') return 'Picker closed';
    if (existingBlock.status === 'removed' || existingBlock.status === 'removing') return 'Already removed';
    return 'Already saved';
  }
  if (draft) {
    if (draft.step === 'saving' || draft.step === 'cancelling') {
      const liveLease = draft.claimed_at === null || draft.claimed_at > nowMs - CLAIM_MS;
      return liveLease ? BUSY : 'Tap Save to retry or Cancel.';
    }
    if (draft.step === 'saved') return 'Already saved';
    if (draft.step === 'cancelled') return 'Picker closed';
  }
  return null;
}

/**
 * Handles an expired or already-pruned picker draft WITHOUT losing recovery for an unresolved `creating`/`cancelling`
 * Google Calendar reservation: upgrades the message to permanent reservation-level Retry/Cancel buttons (`b:ret:`/`b:retx:`).
 */
async function handleExpiredOrMissingPicker(
  t: Turn,
  msgId: number,
  nowMs: number,
  via: 'button' | 'reply',
): Promise<void> {
  const pending = await busyBlockByDedupKey(t.env.DB, `picker:${msgId}`).catch(() => null);
  if (pending) {
    if (pending.status === 'creating' || pending.status === 'cancelling') {
      await deleteBusyDraft(t.env.DB, msgId).catch(() => {});
      await t.tg.editBusyRetryPrompt(
        t.env,
        msgId,
        pending,
        'Picker expired, but a save attempt is still pending Google Calendar sync.',
      );
      return t.say('Picker expired — tap Retry save or Cancel below.');
    }
    if (pending.status === 'active') return t.say(via === 'button' ? 'Already saved' : 'Already saved.');
    if (pending.status === 'removed' || pending.status === 'removing') {
      return t.say(via === 'button' ? 'Already removed' : 'Already removed.');
    }
    return t.say(via === 'button' ? 'Picker closed' : HINT);
  }
  const draft = await busyDraftByMessage(t.env.DB, msgId).catch(() => null);
  if (draft && draft.expires_at <= nowMs) {
    await deleteBusyDraft(t.env.DB, msgId).catch(() => {});
    await t.tg.editBusyClosed(t.env, msgId, BUSY_EXPIRED_TEXT);
    return t.say(via === 'button' ? 'Picker expired' : BUSY_EXPIRED_TEXT);
  }
  const savedFallback = await busyBlockByTgMessage(t.env.DB, msgId).catch(() => null);
  if (savedFallback) {
    if (savedFallback.status === 'creating' || savedFallback.status === 'cancelling') {
      await t.tg.editBusyRetryPrompt(
        t.env,
        msgId,
        savedFallback,
        'Picker expired, but a save attempt is still pending Google Calendar sync.',
      );
      return t.say('Picker expired — tap Retry save or Cancel below.');
    }
    if (savedFallback.status === 'active') return t.say(via === 'button' ? 'Already saved' : 'Already saved.');
    if (savedFallback.status === 'removed' || savedFallback.status === 'removing') {
      return t.say(via === 'button' ? 'Already removed' : 'Already removed.');
    }
  }
  return t.say(via === 'button' ? 'Picker closed' : HINT);
}

type ExecuteBusyResult =
  | { status: 'saved'; block: BusyBlockRow; overlaps: OverlapBooking[]; overlapCheckFailed: boolean }
  | { status: 'deduped' }
  | { status: 'lost_lease' }
  | { status: 'elapsed_gone' }
  | { status: 'elapsed_synced'; block: BusyBlockRow }
  | { status: 'google_error'; reserved: BusyBlockRow };

/**
 * Reconciles an elapsed `creating` reservation via read-only Google GET (NEVER inserts a historical event):
 * marks cancelled when absent on Google, or activates in D1 if the prior attempt actually created it.
 */
async function reconcileElapsedReservation(
  t: Turn,
  reserved: BusyBlockRow,
  nowMs: number,
): Promise<ExecuteBusyResult> {
  const claimedAt = reserved.claimed_at;
  if (claimedAt === null) return { status: 'lost_lease' };
  const google = googleFor(t.env, t.request);
  let state: 'found' | 'gone';
  try {
    state = await google.reconcileExistingBusyEvent(t.env, {
      publicId: reserved.public_id,
      eventId: reserved.gcal_event_id,
      title: reserved.title,
      startUtc: reserved.start_utc,
      endUtc: reserved.end_utc,
      recurrenceRule: reserved.recurrence_rule,
    });
  } catch (error) {
    await releaseBusyBlockCreatingLease(t.env.DB, reserved.public_id, claimedAt).catch(() => {});
    if (!(error instanceof GoogleError)) throw error;
    console.error(`telegram busy ${reserved.public_id}: elapsed reconcile failed (${errorName(error)})`);
    return { status: 'google_error', reserved };
  }
  if (state === 'gone') {
    const cancelled = await markElapsedCreatingCancelled(t.env.DB, reserved.public_id, claimedAt, nowMs);
    if (!cancelled) return { status: 'lost_lease' };
    if (reserved.tg_message_id !== null) {
      await markBusyDraftCancelledByReservation(t.env.DB, reserved.tg_message_id).catch(() => {});
    }
    return { status: 'elapsed_gone' };
  }
  const activated = await activateBusyBlock(t.env.DB, reserved.public_id, reserved.gcal_event_id, claimedAt);
  if (!activated) {
    const current = await busyBlockByPublicId(t.env.DB, reserved.public_id).catch(() => null);
    return current?.status === 'active' ? { status: 'deduped' } : { status: 'lost_lease' };
  }
  if (reserved.tg_message_id !== null) {
    await markBusyDraftSaved(t.env.DB, reserved.tg_message_id).catch(() => {});
  }
  return { status: 'elapsed_synced', block: activated };
}

/** Executes Google creation + claim-checked D1 activation for a leased `creating` reservation with safe compensation. */
async function executeBusyReservation(t: Turn, reserved: BusyBlockRow, nowMs: number): Promise<ExecuteBusyResult> {
  const claimedAt = reserved.claimed_at;
  if (claimedAt === null) return { status: 'lost_lease' };
  if (isReservationElapsed(reserved, nowMs)) {
    return reconcileElapsedReservation(t, reserved, nowMs);
  }
  const google = googleFor(t.env, t.request);
  let event: { eventId: string };
  try {
    event = await google.createBusyEvent(t.env, {
      publicId: reserved.public_id,
      eventId: reserved.gcal_event_id,
      title: reserved.title,
      startUtc: reserved.start_utc,
      endUtc: reserved.end_utc,
      recurrenceRule: reserved.recurrence_rule,
    });
  } catch (error) {
    const released = await releaseBusyBlockCreatingLease(t.env.DB, reserved.public_id, claimedAt).catch(() => null);
    if (released !== true) {
      // We lost our creation lease (or could not verify release) while an ambiguous Google POST was in flight:
      // reconcile against authoritative D1 state and clean up if cancelled/removed, never leaving an invisible live event.
      const verified = await busyBlockByPublicId(t.env.DB, reserved.public_id).then(
        (row) => ({ ok: true as const, row }),
        () => ({ ok: false as const, row: null }),
      );
      if (
        verified.ok &&
        verified.row &&
        (verified.row.status === 'cancelled' ||
          verified.row.status === 'cancelling' ||
          verified.row.status === 'removed' ||
          verified.row.status === 'removing')
      ) {
        try {
          await google.deleteOwnedBusyEvent(t.env, reserved.gcal_event_id, reserved.public_id);
        } catch (cleanupErr) {
          console.error(`telegram busy ${reserved.public_id}: ambiguous-post cleanup failed (${errorName(cleanupErr)})`);
          await reopenBusyBlockForLateCleanup(t.env.DB, reserved.public_id).catch(() => {});
        }
      } else if (!verified.ok) {
        await reopenBusyBlockForLateCleanup(t.env.DB, reserved.public_id).catch(() => {});
      }
      if (!(error instanceof GoogleError)) throw error;
      console.error(`telegram busy ${reserved.public_id}: createBusyEvent failed after lease loss (${errorName(error)})`);
      return { status: 'lost_lease' };
    }
    if (!(error instanceof GoogleError)) throw error;
    console.error(`telegram busy ${reserved.public_id}: createBusyEvent failed (${errorName(error)})`);
    return { status: 'google_error', reserved };
  }

  const cleanupRemovedOrCancelled = async (eventId: string, label: string) => {
    try {
      await google.deleteOwnedBusyEvent(t.env, eventId, reserved.public_id);
    } catch (cleanupErr) {
      console.error(`telegram busy ${reserved.public_id}: ${label} failed (${errorName(cleanupErr)})`);
      await reopenBusyBlockForLateCleanup(t.env.DB, reserved.public_id).catch(() => {});
    }
  };

  let saved: BusyBlockRow | null;
  try {
    saved = await activateBusyBlock(t.env.DB, reserved.public_id, event.eventId, claimedAt);
  } catch (error) {
    // State-aware reconciliation after an activation exception (mirrors lost-lease cleanup + approve() rule):
    // preserve the Google event whenever state is active or unknown, run ownership-verified cleanup for already
    // cancelled/removed rows, and atomically move still-creating rows into exclusive `cancelling` before DELETE.
    const verified = await busyBlockByPublicId(t.env.DB, reserved.public_id).then(
      (row) => ({ ok: true as const, row }),
      () => ({ ok: false as const, row: null }),
    );
    if (verified.ok && verified.row?.status === 'active') {
      saved = verified.row;
    } else if (!verified.ok) {
      await reopenBusyBlockForLateCleanup(t.env.DB, reserved.public_id).catch(() => {});
      throw error;
    } else if (
      verified.row &&
      (verified.row.status === 'cancelled' ||
        verified.row.status === 'cancelling' ||
        verified.row.status === 'removed' ||
        verified.row.status === 'removing')
    ) {
      await cleanupRemovedOrCancelled(event.eventId, 'activation-exception cleanup');
      throw error;
    } else {
      const compClaimedAt = Math.max(Date.now(), claimedAt + 1);
      const comp = await claimBusyBlockCompensation(t.env.DB, reserved.public_id, claimedAt, compClaimedAt).catch(() => null);
      if (comp) {
        const deletedOnGoogle = await google.deleteBusyEvent(t.env, event.eventId).then(
          () => true,
          (delErr) => {
            console.error(`telegram busy ${reserved.public_id}: compensation delete failed (${errorName(delErr)})`);
            return false;
          },
        );
        if (deletedOnGoogle) {
          // Google Calendar retains deleted client-supplied event IDs as `cancelled` tombstones (re-inserting returns 409).
          // Never reuse a compensated event ID: pickers atomically delete + rotate `op_public_id` (both `saving` and
          // `review` states); commands finalize as `cancelled` so a fresh command gets a new ID.
          if (!reserved.dedup_key?.startsWith('cmd:')) {
            await deleteCompensatedBusyBlockAndRotateDraft(
              t.env.DB,
              reserved.public_id,
              compClaimedAt,
              reserved.tg_message_id,
              randomId(16),
            ).catch(() => {});
          } else {
            await markBusyBlockCancelled(t.env.DB, reserved.public_id, compClaimedAt, Date.now()).catch(() => {});
          }
        } else {
          // Keep `status = 'cancelling'` (unleased) so it stays visible in `/busy list` Pending sync and locked from creation retries.
          await clearBusyBlockCancelLease(t.env.DB, reserved.public_id, compClaimedAt).catch(() => {});
        }
      } else {
        await releaseBusyBlockCreatingLease(t.env.DB, reserved.public_id, claimedAt).catch(() => {});
      }
      throw error;
    }
  }
  if (!saved) {
    // Our lease expired while Google POST was in flight. Require affirmative D1 evidence before issuing DELETE:
    // a failed read NEVER deletes an event that may have already been activated by another retry.
    const verified = await busyBlockByPublicId(t.env.DB, reserved.public_id).then(
      (row) => ({ ok: true as const, row }),
      () => ({ ok: false as const, row: null }),
    );
    if (!verified.ok || !verified.row) {
      if (!verified.ok) {
        await reopenBusyBlockForLateCleanup(t.env.DB, reserved.public_id).catch(() => {});
      }
      return { status: 'lost_lease' };
    }
    const current = verified.row;
    if (current.status === 'active') return { status: 'deduped' };
    if (current.status === 'creating') return { status: 'lost_lease' };
    // Authoritative D1 row confirms cancelling/cancelled/removing/removed: perform ownership-verified cleanup
    // and reopen retryable cleanup state in D1 if Google cleanup fails.
    await cleanupRemovedOrCancelled(event.eventId, 'late-insert cleanup');
    return { status: 'lost_lease' };
  }

  const { overlaps, failed: overlapCheckFailed } = await checkOverlappingBookings(t.env.DB, saved, nowMs);
  return { status: 'saved', block: saved, overlaps, overlapCheckFailed };
}

type CancelPendingResult =
  | { kind: 'cancelled'; block: BusyBlockRow }
  | { kind: 'already_cancelled' }
  | { kind: 'already_saved'; block: BusyBlockRow }
  | { kind: 'already_removed' }
  | { kind: 'in_flight' }
  | { kind: 'lost_lease' }
  | { kind: 'google_error' };

/**
 * Exclusively transitions a `creating`/`cancelling` reservation into `cancelling`, verifies Google ownership before
 * deleting, and records a permanent `cancelled` tombstone (blocking webhook replay) under our exact claim token.
 */
async function cancelPendingReservation(t: Turn, publicId: string, nowMs: number): Promise<CancelPendingResult> {
  const claimed = await claimBusyBlockCancel(t.env.DB, publicId, nowMs);
  if (!claimed || claimed.claimed_at === null) {
    const existing = await busyBlockByPublicId(t.env.DB, publicId);
    if (!existing || existing.status === 'cancelled') return { kind: 'already_cancelled' };
    if (existing.status === 'creating' || existing.status === 'cancelling') return { kind: 'in_flight' };
    if (existing.status === 'active' || existing.status === 'removing') return { kind: 'already_saved', block: existing };
    return { kind: 'already_removed' };
  }
  const claimedAt = claimed.claimed_at;
  try {
    await googleFor(t.env, t.request).deleteOwnedBusyEvent(t.env, claimed.gcal_event_id, claimed.public_id);
  } catch (error) {
    // Preserve cancellation intent monotonically: clear only the in-flight lease while keeping `status = 'cancelling'`
    // so an intervening failed Cancel can never reopen a compensation or cancellation reservation for creation retries.
    await clearBusyBlockCancelLease(t.env.DB, claimed.public_id, claimedAt).catch(() => {});
    if (!(error instanceof GoogleError)) throw error;
    console.error(`telegram busy ${claimed.public_id}: cancel cleanup failed (${errorName(error)})`);
    return { kind: 'google_error' };
  }
  let done: BusyBlockRow | null;
  try {
    done = await markBusyBlockCancelled(t.env.DB, claimed.public_id, claimedAt, nowMs);
  } catch (error) {
    await clearBusyBlockCancelLease(t.env.DB, claimed.public_id, claimedAt).catch(() => {});
    throw error;
  }
  if (!done) return { kind: 'lost_lease' };
  return { kind: 'cancelled', block: done };
}

/**
 * Atomically reserves or reclaims a picker `creating` row conditioned on exact draft ownership
 * `(tg_message_id, op_id, revision, step='saving', claimed_at)` and an open `busy_picker_ops` session BEFORE
 * calling Google Calendar (T4), so a stale Save whose draft was already cancelled can never touch Google.
 */
async function persistPickerBusyBlock(
  t: Turn,
  input: {
    publicId: string;
    startUtc: number;
    endUtc: number;
    title: string;
    recurrenceRule: string | null;
    recurrenceLabel: string | null;
    recurrenceEndUtc: number | null;
    tgMessageId: number;
    dedupKey: string;
    opId: string;
    revision: number;
    draftClaimedAt: number;
    nowMs: number;
  },
): Promise<ExecuteBusyResult | { status: 'in_flight' }> {
  const plannedEventId = await busyEventIdFor(input.publicId);
  const reserved = await reserveOrReclaimPickerBusyBlock(
    t.env.DB,
    {
      public_id: input.publicId,
      start_utc: input.startUtc,
      end_utc: input.endUtc,
      title: input.title,
      recurrence_rule: input.recurrenceRule,
      recurrence_label: input.recurrenceLabel,
      recurrence_end_utc: input.recurrenceEndUtc,
      gcal_event_id: plannedEventId,
      tg_message_id: input.tgMessageId,
      dedup_key: input.dedupKey,
      created_at: input.nowMs,
    },
    {
      tgMessageId: input.tgMessageId,
      opId: input.opId,
      revision: input.revision,
      claimedAt: input.draftClaimedAt,
    },
    input.nowMs,
  );
  if (!reserved) {
    const draft = await busyDraftByMessage(t.env.DB, input.tgMessageId);
    if (
      !draft ||
      draft.op_id !== input.opId ||
      draft.revision !== input.revision ||
      draft.step !== 'saving' ||
      draft.claimed_at !== input.draftClaimedAt
    ) {
      return { status: 'lost_lease' };
    }
    const existing = await busyBlockByDedupKey(t.env.DB, input.dedupKey);
    if (existing?.status === 'creating' || existing?.status === 'cancelling') return { status: 'in_flight' };
    if (existing?.status === 'cancelled') return { status: 'lost_lease' };
    return { status: 'deduped' };
  }
  return executeBusyReservation(t, reserved, input.nowMs);
}

async function saveBusyFromDraft(
  t: Turn,
  draft: BusyDraftRow,
  title: string,
  pickerMessageId: number,
  via: 'button' | 'reply',
) {
  const nowMs = Date.now();
  const draftClaimedAt = draft.claimed_at;
  if (draftClaimedAt === null) return t.say(BUSY);
  let res: ExecuteBusyResult | { status: 'in_flight' };
  try {
    res = await persistPickerBusyBlock(t, {
      publicId: draft.op_public_id,
      startUtc: draft.start_utc,
      endUtc: draft.end_utc,
      title,
      recurrenceRule: draft.recurrence_rule,
      recurrenceLabel: draft.recurrence_label,
      recurrenceEndUtc: draft.recurrence_end_utc,
      tgMessageId: pickerMessageId,
      dedupKey: `picker:${pickerMessageId}`,
      opId: draft.op_id,
      revision: draft.revision,
      draftClaimedAt,
      nowMs,
    });
  } catch (error) {
    await releaseBusyDraftSaving(t.env.DB, pickerMessageId, draftClaimedAt).catch(() => {});
    throw error;
  }
  if (res.status === 'google_error') {
    await releaseBusyDraftSaving(t.env.DB, pickerMessageId, draftClaimedAt).catch(() => {});
    return t.say(GOOGLE_ERROR);
  }
  if (res.status === 'in_flight') {
    await releaseBusyDraftSaving(t.env.DB, pickerMessageId, draftClaimedAt).catch(() => {});
    return t.say(BUSY);
  }
  if (res.status === 'lost_lease') {
    const current = await busyBlockByDedupKey(t.env.DB, `picker:${pickerMessageId}`).catch(() => null);
    if (current?.status === 'cancelled') {
      await cancelClaimedBusyDraft(t.env.DB, pickerMessageId, draftClaimedAt).catch(() => {});
      await closeBusyPickerOp(t.env.DB, draft.op_id, 'cancelled', nowMs).catch(() => {});
      return t.say(via === 'button' ? 'Cancelled' : 'Picker closed.');
    }
    if (current?.status === 'active') {
      await markBusyDraftSaved(t.env.DB, pickerMessageId).catch(() => {});
      await closeBusyPickerOp(t.env.DB, draft.op_id, 'saved', nowMs).catch(() => {});
      return t.say(via === 'button' ? 'Already saved' : 'Already saved.');
    }
    const currentDraft = await busyDraftByMessage(t.env.DB, pickerMessageId).catch(() => null);
    if (currentDraft?.step === 'cancelled') return t.say(via === 'button' ? 'Picker closed' : 'Picker closed.');
    if (currentDraft?.step === 'saved') return t.say(via === 'button' ? 'Already saved' : 'Already saved.');
    await releaseBusyDraftSaving(t.env.DB, pickerMessageId, draftClaimedAt).catch(() => {});
    return t.say(BUSY);
  }
  if (res.status === 'elapsed_gone') {
    await cancelClaimedBusyDraft(t.env.DB, pickerMessageId, draftClaimedAt).catch(() => {});
    await closeBusyPickerOp(t.env.DB, draft.op_id, 'cancelled', nowMs).catch(() => {});
    await t.tg.editBusyClosed(t.env, pickerMessageId, BUSY_PASSED_TEXT);
    return t.say(via === 'button' ? 'Time already passed' : BUSY_PASSED_TEXT);
  }
  if (res.status === 'elapsed_synced') {
    await markBusyDraftSaved(t.env.DB, pickerMessageId).catch(() => {});
    await closeBusyPickerOp(t.env.DB, draft.op_id, 'saved', nowMs).catch(() => {});
    await t.tg.editBusyClosed(t.env, pickerMessageId, BUSY_ELAPSED_SYNCED_TEXT);
    return t.say(via === 'button' ? 'Time already passed' : BUSY_ELAPSED_SYNCED_TEXT);
  }
  if (res.status === 'deduped') {
    await markBusyDraftSaved(t.env.DB, pickerMessageId).catch(() => {});
    await closeBusyPickerOp(t.env.DB, draft.op_id, 'saved', nowMs).catch(() => {});
    return t.say(via === 'button' ? 'Already saved' : 'Already saved.');
  }
  await markBusyDraftSaved(t.env.DB, pickerMessageId).catch(() => {});
  await closeBusyPickerOp(t.env.DB, draft.op_id, 'saved', nowMs).catch(() => {});
  await t.tg.editBusySaved(t.env, pickerMessageId, res.block, res.overlaps, res.overlapCheckFailed);
  if (via === 'button') return t.say('Busy block saved');
  return t.say(`Saved busy block: ${formatBusySummaryLine(res.block)}`);
}

async function reportExistingCommandDedupState(t: Turn, publicId: string) {
  const current = await busyBlockByPublicId(t.env.DB, publicId).catch(() => null);
  // Completed/removed commands stay silent on duplicate Telegram webhook redeliveries (strict idempotency, DD-45 #2).
  if (current?.status === 'active' || current?.status === 'removed') return;
  if (current?.status === 'cancelling') {
    await t.say('A previous save for this busy block still needs cleanup — open /busy list and tap Clean up before trying again.');
    return;
  }
  if (current?.status === 'creating') {
    await t.say('That busy block is still syncing — check /busy list to Retry or Cancel.');
    return;
  }
  await t.say('That busy block could not be saved and was reverted. Please send the command again.');
}

async function runCommandBusyReservation(
  t: Turn,
  reserved: BusyBlockRow,
  autoAdvanced: boolean,
  own: number,
): Promise<void> {
  let res: Awaited<ReturnType<typeof executeBusyReservation>>;
  try {
    res = await executeBusyReservation(t, reserved, Date.now());
  } catch (error) {
    console.error(`telegram busy ${reserved.public_id}: command save failed (${errorName(error)})`);
    const current = await busyBlockByPublicId(t.env.DB, reserved.public_id).catch(() => null);
    if (current?.status === 'active') {
      const { overlaps, failed } = await checkOverlappingBookings(t.env.DB, current, Date.now());
      await t.tg.sendBusySaved(t.env, current, overlaps, autoAdvanced, own, failed);
      return;
    }
    if (current?.status === 'cancelled') {
      await t.say(
        'Couldn’t save that busy block due to a database error (reverted on Google Calendar). Please send the command again.',
      );
      return;
    }
    if (current?.status === 'cancelling') {
      await t.say(
        'Couldn’t confirm or revert that busy block on Google Calendar — open /busy list and tap Clean up before trying again.',
      );
      return;
    }
    await t.say('Couldn’t confirm that busy block — check /busy list to Retry or Cancel.');
    return;
  }
  if (res.status === 'google_error') return t.tg.sendBusyRetryPrompt(t.env, res.reserved, own);
  if (res.status === 'elapsed_gone') return t.say(BUSY_PASSED_TEXT);
  if (res.status === 'elapsed_synced') return t.say(BUSY_ELAPSED_SYNCED_TEXT);
  if (res.status !== 'saved') {
    await t.say('Couldn’t confirm that busy block — check /busy list to Retry or Cancel.');
    return;
  }
  return t.tg.sendBusySaved(t.env, res.block, res.overlaps, autoAdvanced, own, res.overlapCheckFailed);
}

async function handleBusyCommand(t: Turn, arg: string | undefined, own: number) {
  const nowMs = Date.now();
  const today = hostDate(nowMs);
  if (arg === undefined) {
    return launchNewBusyPicker(t, today, nowMs, own);
  }
  const dedupKey = `cmd:${own}`;
  // Check exact command-message dedup BEFORE parsing so delayed redeliveries never re-parse relative dates
  // and cancelled/completed commands are always strictly idempotent.
  if (arg.trim().toLowerCase() !== 'list') {
    const existingPublicId = await busyCommandDedupByKey(t.env.DB, dedupKey);
    if (existingPublicId) {
      const reclaimed = await reclaimCreatingBusyBlockByPublicId(t.env.DB, existingPublicId, nowMs);
      if (!reclaimed) return reportExistingCommandDedupState(t, existingPublicId);
      return runCommandBusyReservation(t, reclaimed, false, own);
    }
  }

  const horizonEnd = hostDate(nowMs + HORIZON_MS);
  const parsed = parseBusyCommand(arg, nowMs, horizonEnd);
  if (!parsed.ok) return t.say(parsed.message);
  if (parsed.kind === 'list') {
    const listRes = await tryListManageableBusyBlocks(t.env.DB, nowMs, ACTIVE_BUSY_LIMIT);
    if (!listRes.ok) return t.say(BUSY_LOAD_ERROR);
    return t.tg.sendBusyList(t.env, listRes.blocks, own, listRes.unresolved);
  }
  const { block } = parsed;
  const candidatePublicId = randomId(16);
  const plannedEventId = await busyEventIdFor(candidatePublicId);
  const claimed = await claimCommandBusyReservation(
    t.env.DB,
    {
      public_id: candidatePublicId,
      start_utc: block.startUtc,
      end_utc: block.endUtc,
      title: block.title,
      recurrence_rule: block.recurrenceRule,
      recurrence_label: block.recurrenceLabel,
      recurrence_end_utc: block.recurrenceEndUtc,
      gcal_event_id: plannedEventId,
      dedup_key: dedupKey,
      created_at: nowMs,
    },
    nowMs,
  );
  if (claimed.kind !== 'reserved') {
    const existingPublicId = await busyCommandDedupByKey(t.env.DB, dedupKey).catch(() => null);
    if (existingPublicId) return reportExistingCommandDedupState(t, existingPublicId);
    return;
  }
  return runCommandBusyReservation(t, claimed.row, block.autoAdvanced, own);
}

async function removeBusyBlock(t: Turn, publicId: string, pressed: number, fromList: boolean) {
  const nowMs = Date.now();
  const claimed = await claimBusyBlockRemove(t.env.DB, publicId, nowMs);
  if (!claimed || claimed.claimed_at === null) {
    const current = await busyBlockByPublicId(t.env.DB, publicId);
    if (!current) return t.say();
    if (current.status === 'removing') return t.say(BUSY);
    if (fromList) {
      const listRes = await tryListManageableBusyBlocks(t.env.DB, nowMs, ACTIVE_BUSY_LIMIT);
      if (listRes.ok) await t.tg.editBusyList(t.env, pressed, listRes.blocks, listRes.unresolved);
    } else {
      await t.tg.editBusyClosed(t.env, pressed, `Removed busy block: ${formatBusySummaryLine(current)}`);
    }
    return t.say('Already removed');
  }

  const claimedAt = claimed.claimed_at;
  const google = googleFor(t.env, t.request);
  try {
    await google.deleteBusyEvent(t.env, claimed.gcal_event_id);
  } catch (error) {
    await releaseBusyBlockRemove(t.env.DB, claimed.public_id, claimedAt).catch(() => {});
    if (!(error instanceof GoogleError)) throw error;
    console.error(`telegram busy ${claimed.public_id}: deleteBusyEvent failed (${errorName(error)})`);
    return t.say(GOOGLE_ERROR);
  }

  let removed: BusyBlockRow | null;
  try {
    removed = await markBusyBlockRemoved(t.env.DB, claimed.public_id, nowMs, claimedAt);
  } catch (error) {
    await clearBusyBlockRemoveLease(t.env.DB, claimed.public_id, claimedAt).catch(() => {});
    throw error;
  }

  if (!removed) {
    const current = await busyBlockByPublicId(t.env.DB, claimed.public_id).catch(() => null);
    if (current?.status === 'removed') {
      if (fromList) {
        const listRes = await tryListManageableBusyBlocks(t.env.DB, nowMs, ACTIVE_BUSY_LIMIT);
        if (listRes.ok) await t.tg.editBusyList(t.env, pressed, listRes.blocks, listRes.unresolved);
      } else {
        await t.tg.editBusyClosed(t.env, pressed, `Removed busy block: ${formatBusySummaryLine(current)}`);
      }
      return t.say('Already removed');
    }
    return t.say(BUSY);
  }

  if (fromList) {
    const listRes = await tryListManageableBusyBlocks(t.env.DB, nowMs, ACTIVE_BUSY_LIMIT);
    if (listRes.ok) await t.tg.editBusyList(t.env, pressed, listRes.blocks, listRes.unresolved);
  } else {
    const label = claimed.recurrence_rule ? 'Removed busy series' : 'Removed busy block';
    await t.tg.editBusyClosed(t.env, pressed, `${label}: ${formatBusySummaryLine(claimed)}`);
  }
  return t.say(claimed.recurrence_rule ? 'Series removed' : 'Block removed');
}

const BUSY_PICKER_FREEBUSY_TIMEOUT_MS = 4_000;
const BUSY_PICKER_EVENTS_TIMEOUT_MS = 3_000;

async function loadDayCalendarBusy(t: Turn, date: string, includeTitles = true): Promise<DayCalendarBusy> {
  const bounds = hostDayBounds(date);
  const google = googleFor(t.env, t.request);
  let fbTimer: ReturnType<typeof setTimeout> | undefined;
  let evTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const fbP = google.getBusy(t.env, bounds.start, bounds.end);
    fbP.catch(() => {});
    const fbTimeoutP = new Promise<never>((_, reject) => {
      fbTimer = setTimeout(() => reject(new GoogleError('freeBusy timed out')), BUSY_PICKER_FREEBUSY_TIMEOUT_MS);
    });
    const fbRaceP = Promise.race([fbP, fbTimeoutP]);

    if (!includeTitles) {
      const raw = await fbRaceP;
      return { intervals: clipAndMergeDayBusy(date, raw) };
    }

    const evP = google.listDayBusyEvents(t.env, bounds.start, bounds.end).catch(() => []);
    const evTimeoutP = new Promise<Array<{ start: number; end: number; summary: string }>>((resolve) => {
      evTimer = setTimeout(() => resolve([]), BUSY_PICKER_EVENTS_TIMEOUT_MS);
    });
    const [raw, events] = await Promise.all([fbRaceP, Promise.race([evP, evTimeoutP])]);
    return { intervals: clipAndMergeDayBusy(date, raw), events };
  } catch (error) {
    console.error(`telegram busy: freeBusy failed (${errorName(error)})`);
    return { intervals: [], unavailable: true };
  } finally {
    if (fbTimer !== undefined) clearTimeout(fbTimer);
    if (evTimer !== undefined) clearTimeout(evTimer);
  }
}

async function verifyBusyPickerNavCurrent(
  t: Turn,
  opId: string,
  pressed: number,
  navRev: number,
  expectedStep: 'start' | 'duration',
): Promise<boolean> {
  const opAfter = await busyPickerOpById(t.env.DB, opId);
  if (!opAfter || opAfter.status !== 'open') {
    await t.say(opAfter?.status === 'saved' ? 'Already saved' : 'Picker closed');
    return false;
  }
  if (opAfter.next_revision !== navRev) {
    await t.say();
    return false;
  }
  const terminalAfter = await terminalPickerToast(t.env.DB, pressed, Date.now());
  if (terminalAfter) {
    await t.say(terminalAfter);
    return false;
  }
  const latestDraft = await busyDraftByMessage(t.env.DB, pressed);
  if (latestDraft && latestDraft.step !== expectedStep) {
    await t.say();
    return false;
  }
  return true;
}

async function renderBusyReview(
  t: Turn,
  messageId: number,
  draft: BusyDraftRow,
  nowMs: number,
  adjustedNote?: string,
): Promise<void> {
  const occDate = hostDate(draft.start_utc);
  const [{ overlaps, failed }, calBusy] = await Promise.all([
    checkOverlappingBookings(t.env.DB, draft, nowMs),
    loadDayCalendarBusy(t, occDate, false),
  ]);
  const latest = await busyDraftByMessage(t.env.DB, messageId);
  if (!latest || latest.op_id !== draft.op_id || latest.step !== 'review' || latest.revision !== draft.revision) {
    return;
  }
  const calOverlaps = calBusy.unavailable ? [] : overlappingIntervals(draft.start_utc, draft.end_utc, calBusy.intervals);
  await t.tg.editBusyReview(t.env, messageId, draft, overlaps, adjustedNote, failed, calOverlaps);
}

async function renderBusyStartStep(
  t: Turn,
  pressed: number,
  date: string,
  opId: string,
  nowMs: number,
  today: string,
  horizonEnd: string,
  showAll: boolean,
) {
  const opCheck = await verifyOpenPickerOp(t, opId, pressed, nowMs);
  if (!opCheck.ok) return;
  const terminal = await terminalPickerToast(t.env.DB, pressed, nowMs);
  if (terminal) return t.say(terminal);
  const navRev = await advanceBusyPickerNav(t.env.DB, opId, pressed, 'start', nowMs, nowMs + BUSY_DRAFT_TTL_MS);
  if (navRev === null) {
    return t.say((await terminalPickerToast(t.env.DB, pressed, Date.now())) ?? 'Picker closed');
  }
  if (!isRealDate(date) || date < today || date > horizonEnd) {
    return t.say('That date is no longer valid.');
  }
  const calendarBusy = await loadDayCalendarBusy(t, date);
  if (!(await verifyBusyPickerNavCurrent(t, opId, pressed, navRev, 'start'))) return;
  await t.tg.editBusyStartPicker(t.env, pressed, date, nowMs, opId, calendarBusy, showAll);
  return t.say();
}

async function openBusyReview(
  t: Turn,
  pressed: number,
  opId: string,
  date: string,
  startMin: number,
  endMin: number,
  nowMs: number,
) {
  const opCheck = await verifyOpenPickerOp(t, opId, pressed, nowMs);
  if (!opCheck.ok) return;
  const terminal = await terminalPickerToast(t.env.DB, pressed, nowMs);
  if (terminal) return t.say(terminal);

  const today = hostDate(nowMs);
  const horizonEnd = hostDate(nowMs + HORIZON_MS);
  // Validate date/range BEFORE hostTimeToMs so malformed callbacks like `2027-99-99` return a clean toast instead of 500.
  if (
    !isRealDate(date) ||
    date < today ||
    date > horizonEnd ||
    !Number.isInteger(startMin) ||
    !Number.isInteger(endMin) ||
    startMin < 0 ||
    startMin >= 24 * 60 ||
    endMin <= startMin ||
    endMin > 24 * 60
  ) {
    await moveBusyDraftToNavStep(t.env.DB, pressed, 'date');
    return t.say('That time is no longer valid.');
  }
  const startUtc = hostTimeToMs(date, startMin);
  const endUtc = hostTimeToMs(date, endMin);
  if (endUtc <= nowMs) {
    await moveBusyDraftToNavStep(t.env.DB, pressed, 'date');
    return t.say('That time is no longer valid.');
  }
  const draft = await upsertBusyDraft(t.env.DB, {
    tg_message_id: pressed,
    op_id: opId,
    step: 'review',
    op_public_id: randomId(16),
    host_date: date,
    start_min: startMin,
    end_min: endMin,
    start_utc: startUtc,
    end_utc: endUtc,
    recurrence_rule: null,
    recurrence_end_utc: endUtc,
    recurrence_label: null,
    custom_days_mask: 1 << (isoWeekdayOf(date) - 1),
    custom_weeks: 4,
    created_at: nowMs,
    expires_at: nowMs + BUSY_DRAFT_TTL_MS,
  });
  if (!draft) {
    const again = await terminalPickerToast(t.env.DB, pressed, nowMs);
    return t.say(again ?? 'Picker closed');
  }
  await renderBusyReview(t, pressed, draft, nowMs);
  return t.say();
}

async function onBusyButton(t: Turn, data: string, pressed: number, callbackId: string) {
  const nowMs = Date.now();
  const today = hostDate(nowMs);
  const horizonEnd = hostDate(nowMs + HORIZON_MS);

  // Entry button `+ Block busy` from `/busy list` or `/status` Control Hub -> spawns a fresh picker message & opId
  if (data === BUSY_OP_ENTRY_CB) {
    await launchNewBusyPicker(t, today, nowMs);
    return t.say();
  }

  // Step 1: Date picker pagination (bound to non-reusable opId)
  const pageMatch = BUSY_PAGE_CB_RE.exec(data);
  if (pageMatch) {
    const page = Number(pageMatch[1]);
    const opId = pageMatch[2];
    const opCheck = await verifyOpenPickerOp(t, opId, pressed, nowMs);
    if (!opCheck.ok) return;
    const terminal = await terminalPickerToast(t.env.DB, pressed, nowMs);
    if (terminal) return t.say(terminal);
    const navRev = await advanceBusyPickerNav(t.env.DB, opId, pressed, 'date', nowMs, nowMs + BUSY_DRAFT_TTL_MS);
    if (navRev === null) return t.say((await terminalPickerToast(t.env.DB, pressed, Date.now())) ?? 'Picker closed');
    const activeCount = await tryCountActiveBusyBlocks(t.env.DB, nowMs);
    await t.tg.editBusyDatePicker(t.env, pressed, today, page, activeCount, opId);
    return t.say();
  }

  // Step 2: Pick date -> Start time grid (free times by default, synced with Google Calendar freeBusy)
  const dateMatch = BUSY_DATE_CB_RE.exec(data);
  if (dateMatch) {
    return renderBusyStartStep(t, pressed, dateMatch[1], dateMatch[2], nowMs, today, horizonEnd, false);
  }

  // Step 2 (expanded): Show all open-hour start times including already-busy Calendar slots
  const dateAllMatch = BUSY_DATE_ALL_CB_RE.exec(data);
  if (dateAllMatch) {
    return renderBusyStartStep(t, pressed, dateAllMatch[1], dateAllMatch[2], nowMs, today, horizonEnd, true);
  }

  // Shortcut: Full open hours -> Step 4 Review
  const allMatch = BUSY_ALL_CB_RE.exec(data);
  if (allMatch) {
    return openBusyReview(t, pressed, allMatch[2], allMatch[1], OPEN_START_MIN, OPEN_END_MIN, nowMs);
  }

  // Step 3: Pick start time -> Duration options (synced with Google Calendar freeBusy)
  const startMatch = BUSY_START_CB_RE.exec(data);
  if (startMatch) {
    const [, date, startMinRaw, opId] = startMatch;
    const opCheck = await verifyOpenPickerOp(t, opId, pressed, nowMs);
    if (!opCheck.ok) return;
    const terminal = await terminalPickerToast(t.env.DB, pressed, nowMs);
    if (terminal) return t.say(terminal);
    const startMin = Number(startMinRaw);
    const navRev = await advanceBusyPickerNav(t.env.DB, opId, pressed, 'duration', nowMs, nowMs + BUSY_DRAFT_TTL_MS);
    if (navRev === null) {
      return t.say((await terminalPickerToast(t.env.DB, pressed, Date.now())) ?? 'Picker closed');
    }
    if (
      !isRealDate(date) ||
      date < today ||
      date > horizonEnd ||
      !Number.isInteger(startMin) ||
      startMin < 0 ||
      startMin >= 24 * 60 ||
      hostTimeToMs(date, Math.min(24 * 60, startMin + START_STEP_MIN)) <= nowMs
    ) {
      return t.say('That start time is no longer valid.');
    }
    const calendarBusy = await loadDayCalendarBusy(t, date);
    if (!(await verifyBusyPickerNavCurrent(t, opId, pressed, navRev, 'duration'))) return;
    await t.tg.editBusyDurationPicker(t.env, pressed, date, startMin, nowMs, opId, calendarBusy);
    return t.say();
  }

  // Step 4: Pick end time -> Review
  const endMatch = BUSY_END_CB_RE.exec(data);
  if (endMatch) {
    const [, date, startMinRaw, endMinRaw, opId] = endMatch;
    return openBusyReview(t, pressed, opId, date, Number(startMinRaw), Number(endMinRaw), nowMs);
  }

  // Step 4 or Custom -> Repeat presets menu (opId + revision checked; immutable once a reservation exists)
  const repMatch = BUSY_REP_CB_RE.exec(data);
  if (repMatch) {
    const opId = repMatch[1];
    const expectedRev = Number(repMatch[2]);
    const opCheck = await verifyOpenPickerOp(t, opId, pressed, nowMs);
    if (!opCheck.ok) return;
    const terminal = await terminalPickerToast(t.env.DB, pressed, nowMs);
    if (terminal) return t.say(terminal);
    const draft = await busyDraftByMessage(t.env.DB, pressed);
    if (!draft || draft.op_id !== opId || draft.expires_at <= nowMs) {
      return handleExpiredOrMissingPicker(t, pressed, nowMs, 'button');
    }
    if (draft.step === 'cancelled') return t.say('Picker closed');
    if (draft.step === 'saved') return t.say('Already saved');
    if (draft.step === 'saving' || draft.step === 'cancelling') return t.say(BUSY);
    const updated = await updateBusyDraftChecked(t.env.DB, {
      tgMessageId: pressed,
      expectedRevision: expectedRev,
      allowedSteps: ['review', 'custom'],
      nextStep: 'repeat',
      nowMs,
      expiresAt: nowMs + BUSY_DRAFT_TTL_MS,
    });
    if (!updated) {
      const latest = await busyDraftByMessage(t.env.DB, pressed);
      if (latest?.op_id === opId && latest.step === 'review' && latest.expires_at > nowMs) {
        await renderBusyReview(t, pressed, latest, nowMs);
        return t.say('View updated — try again.');
      }
      if (latest?.op_id === opId && latest.step === 'custom' && latest.expires_at > nowMs) {
        await t.tg.editBusyCustomDaysMenu(t.env, pressed, latest);
        return t.say('View updated — try again.');
      }
      return t.say((await terminalPickerToast(t.env.DB, pressed, nowMs)) ?? 'Picker closed');
    }
    await t.tg.editBusyRepeatMenu(t.env, pressed, updated);
    return t.say();
  }

  // Repeat preset selected (strictly originating from `repeat` step and matching opId + revision)
  const presetMatch = BUSY_PRESET_CB_RE.exec(data);
  if (presetMatch) {
    const preset = presetMatch[1];
    const opId = presetMatch[2];
    const expectedRev = Number(presetMatch[3]);
    const opCheck = await verifyOpenPickerOp(t, opId, pressed, nowMs);
    if (!opCheck.ok) return;
    const terminal = await terminalPickerToast(t.env.DB, pressed, nowMs);
    if (terminal) return t.say(terminal);
    const draft = await busyDraftByMessage(t.env.DB, pressed);
    if (!draft || draft.op_id !== opId || draft.expires_at <= nowMs) {
      return handleExpiredOrMissingPicker(t, pressed, nowMs, 'button');
    }
    if (draft.step === 'cancelled') return t.say('Picker closed');
    if (draft.step === 'saved') return t.say('Already saved');
    if (draft.step === 'saving' || draft.step === 'cancelling') return t.say(BUSY);
    if (draft.step !== 'repeat' || draft.revision !== expectedRev) {
      if (draft.step === 'review') {
        await renderBusyReview(t, pressed, draft, nowMs);
      } else if (draft.step === 'repeat') {
        await t.tg.editBusyRepeatMenu(t.env, pressed, draft);
      }
      return t.say('View updated — try again.');
    }
    if (preset === 'keep') {
      const updated = await updateBusyDraftChecked(t.env.DB, {
        tgMessageId: pressed,
        expectedRevision: expectedRev,
        allowedSteps: ['repeat'],
        nextStep: 'review',
        nowMs,
        expiresAt: nowMs + BUSY_DRAFT_TTL_MS,
      });
      if (!updated) return t.say((await terminalPickerToast(t.env.DB, pressed, nowMs)) ?? 'View updated — try again.');
      await renderBusyReview(t, pressed, updated, nowMs);
      return t.say();
    }
    const built = buildBusyRecurrence(preset as BusyRecurrencePreset, draft.host_date, draft.start_min, draft.end_min);
    if (built.endUtcSeries !== null && built.endUtcSeries <= nowMs) {
      await markBusyDraftCancelled(t.env.DB, pressed, nowMs, BUSY_DRAFT_TTL_MS);
      await closeBusyPickerOp(t.env.DB, opId, 'cancelled', nowMs).catch(() => {});
      await t.tg.editBusyClosed(t.env, pressed, BUSY_PASSED_TEXT);
      return t.say('Time already passed');
    }
    const updated = await updateBusyDraftChecked(t.env.DB, {
      tgMessageId: pressed,
      expectedRevision: expectedRev,
      allowedSteps: ['repeat'],
      nextStep: 'review',
      startUtc: built.startUtc,
      endUtc: built.endUtc,
      recurrenceRule: built.rule,
      recurrenceEndUtc: built.endUtcSeries,
      recurrenceLabel: built.label,
      nowMs,
      expiresAt: nowMs + BUSY_DRAFT_TTL_MS,
    });
    if (!updated) return t.say((await terminalPickerToast(t.env.DB, pressed, nowMs)) ?? 'View updated — try again.');
    const note = built.adjustedDate ? `Starts on ${formatHostDayLabel(built.hostDate)} (next matching weekday).` : undefined;
    await renderBusyReview(t, pressed, updated, nowMs, note);
    return t.say();
  }

  // Custom weekdays menu (strictly originating from `repeat` step and matching opId + revision)
  const customMenuMatch = BUSY_CUSTOM_MENU_CB_RE.exec(data);
  if (customMenuMatch) {
    const opId = customMenuMatch[1];
    const expectedRev = Number(customMenuMatch[2]);
    const opCheck = await verifyOpenPickerOp(t, opId, pressed, nowMs);
    if (!opCheck.ok) return;
    const terminal = await terminalPickerToast(t.env.DB, pressed, nowMs);
    if (terminal) return t.say(terminal);
    const draft = await busyDraftByMessage(t.env.DB, pressed);
    if (!draft || draft.op_id !== opId || draft.expires_at <= nowMs) {
      return handleExpiredOrMissingPicker(t, pressed, nowMs, 'button');
    }
    if (draft.step === 'cancelled') return t.say('Picker closed');
    if (draft.step === 'saved') return t.say('Already saved');
    if (draft.step === 'saving' || draft.step === 'cancelling') return t.say(BUSY);
    const mask = draft.custom_days_mask || (1 << (isoWeekdayOf(draft.host_date) - 1));
    const updated = await updateBusyDraftChecked(t.env.DB, {
      tgMessageId: pressed,
      expectedRevision: expectedRev,
      allowedSteps: ['repeat'],
      nextStep: 'custom',
      customDaysMask: mask,
      nowMs,
      expiresAt: nowMs + BUSY_DRAFT_TTL_MS,
    });
    if (!updated) return t.say((await terminalPickerToast(t.env.DB, pressed, nowMs)) ?? 'View updated — try again.');
    await t.tg.editBusyCustomDaysMenu(t.env, pressed, updated);
    return t.say();
  }

  // Toggle weekday bit (atomic SQLite XOR + callback_id dedup, strictly on `custom` step & matching opId)
  const customDayMatch = BUSY_CUSTOM_DAY_CB_RE.exec(data);
  if (customDayMatch) {
    const opId = customDayMatch[2];
    const opCheck = await verifyOpenPickerOp(t, opId, pressed, nowMs);
    if (!opCheck.ok) return;
    const terminal = await terminalPickerToast(t.env.DB, pressed, nowMs);
    if (terminal) return t.say(terminal);
    const bit = 1 << Number(customDayMatch[1]);
    const updated = await toggleBusyDraftWeekdayAtomic(
      t.env.DB,
      pressed,
      bit,
      callbackId,
      nowMs,
      nowMs + BUSY_DRAFT_TTL_MS,
    );
    if (updated && updated.op_id === opId) {
      await t.tg.editBusyCustomDaysMenu(t.env, pressed, updated);
      return t.say();
    }
    const current = await busyDraftByMessage(t.env.DB, pressed);
    if (!current || current.op_id !== opId || current.expires_at <= nowMs) {
      return handleExpiredOrMissingPicker(t, pressed, nowMs, 'button');
    }
    if (current.step === 'cancelled') return t.say('Picker closed');
    if (current.step === 'saved') return t.say('Already saved');
    if (current.step === 'saving' || current.step === 'cancelling') return t.say(BUSY);
    if (current.step === 'custom') {
      await t.tg.editBusyCustomDaysMenu(t.env, pressed, current);
      return t.say();
    }
    return t.say();
  }

  // Choose custom weeks (0 | 4 | 8; atomic + callback_id dedup, strictly on `custom` step & matching opId)
  const customWeeksMatch = BUSY_CUSTOM_WEEKS_CB_RE.exec(data);
  if (customWeeksMatch) {
    const opId = customWeeksMatch[2];
    const opCheck = await verifyOpenPickerOp(t, opId, pressed, nowMs);
    if (!opCheck.ok) return;
    const terminal = await terminalPickerToast(t.env.DB, pressed, nowMs);
    if (terminal) return t.say(terminal);
    const weeks = Number(customWeeksMatch[1]) as BusyCustomWeeks;
    const updated = await setBusyDraftCustomWeeksAtomic(
      t.env.DB,
      pressed,
      weeks,
      callbackId,
      nowMs,
      nowMs + BUSY_DRAFT_TTL_MS,
    );
    if (updated && updated.op_id === opId) {
      await t.tg.editBusyCustomDaysMenu(t.env, pressed, updated);
      return t.say();
    }
    const current = await busyDraftByMessage(t.env.DB, pressed);
    if (!current || current.op_id !== opId || current.expires_at <= nowMs) {
      return handleExpiredOrMissingPicker(t, pressed, nowMs, 'button');
    }
    if (current.step === 'cancelled') return t.say('Picker closed');
    if (current.step === 'saved') return t.say('Already saved');
    if (current.step === 'saving' || current.step === 'cancelling') return t.say(BUSY);
    if (current.step === 'custom') {
      await t.tg.editBusyCustomDaysMenu(t.env, pressed, current);
    }
    return t.say();
  }

  // Apply custom weekdays -> Step 4 Review (strictly on `custom` step and matching opId + revision)
  const customDoneMatch = BUSY_CUSTOM_DONE_CB_RE.exec(data);
  if (customDoneMatch) {
    const opId = customDoneMatch[1];
    const expectedRev = Number(customDoneMatch[2]);
    const opCheck = await verifyOpenPickerOp(t, opId, pressed, nowMs);
    if (!opCheck.ok) return;
    const terminal = await terminalPickerToast(t.env.DB, pressed, nowMs);
    if (terminal) return t.say(terminal);
    const draft = await busyDraftByMessage(t.env.DB, pressed);
    if (!draft || draft.op_id !== opId || draft.expires_at <= nowMs) {
      return handleExpiredOrMissingPicker(t, pressed, nowMs, 'button');
    }
    if (draft.step === 'cancelled') return t.say('Picker closed');
    if (draft.step === 'saved') return t.say('Already saved');
    if (draft.step === 'saving' || draft.step === 'cancelling') return t.say(BUSY);
    if (draft.step !== 'custom' || draft.revision !== expectedRev) {
      if (draft.step === 'custom') await t.tg.editBusyCustomDaysMenu(t.env, pressed, draft);
      return t.say('View updated — try again.');
    }
    if (draft.custom_days_mask === 0) return t.say('Pick at least one weekday.');
    const weeks = (draft.custom_weeks === 0 || draft.custom_weeks === 4 || draft.custom_weeks === 8
      ? draft.custom_weeks
      : 4) as BusyCustomWeeks;
    const built = buildCustomWeeklyRecurrence(draft.custom_days_mask, weeks, draft.host_date, draft.start_min, draft.end_min);
    if (built.endUtcSeries !== null && built.endUtcSeries <= nowMs) {
      await markBusyDraftCancelled(t.env.DB, pressed, nowMs, BUSY_DRAFT_TTL_MS);
      await closeBusyPickerOp(t.env.DB, opId, 'cancelled', nowMs).catch(() => {});
      await t.tg.editBusyClosed(t.env, pressed, BUSY_PASSED_TEXT);
      return t.say('Time already passed');
    }
    const updated = await updateBusyDraftChecked(t.env.DB, {
      tgMessageId: pressed,
      expectedRevision: expectedRev,
      allowedSteps: ['custom'],
      nextStep: 'review',
      startUtc: built.startUtc,
      endUtc: built.endUtc,
      recurrenceRule: built.rule,
      recurrenceEndUtc: built.endUtcSeries,
      recurrenceLabel: built.label,
      nowMs,
      expiresAt: nowMs + BUSY_DRAFT_TTL_MS,
    });
    if (!updated) return t.say((await terminalPickerToast(t.env.DB, pressed, nowMs)) ?? 'View updated — try again.');
    const note = built.adjustedDate ? `Starts on ${formatHostDayLabel(built.hostDate)} (next matching weekday).` : undefined;
    await renderBusyReview(t, pressed, updated, nowMs, note);
    return t.say();
  }

  // Save from Step 4 Review (atomic review + exact opId + exact revision -> saving claim)
  const okMatch = BUSY_OK_CB_RE.exec(data);
  if (okMatch) {
    const opId = okMatch[1];
    const expectedRev = Number(okMatch[2]);
    const opCheck = await verifyOpenPickerOp(t, opId, pressed, nowMs);
    if (!opCheck.ok) return;
    const preCheck = await busyDraftByMessage(t.env.DB, pressed);
    if (!preCheck || preCheck.op_id !== opId) return handleExpiredOrMissingPicker(t, pressed, nowMs, 'button');
    const claimed = await claimBusyDraft(t.env.DB, pressed, nowMs, expectedRev);
    if (!claimed) {
      const current = await busyDraftByMessage(t.env.DB, pressed);
      if (current && current.op_id === opId) {
        if (current.step === 'saving' || current.step === 'cancelling') return t.say(BUSY);
        if (current.step === 'saved') return t.say('Already saved');
        if (current.step === 'cancelled') return t.say('Picker closed');
        if (current.expires_at <= nowMs) return handleExpiredOrMissingPicker(t, pressed, nowMs, 'button');
        if (current.step === 'review' && current.revision !== expectedRev) {
          await renderBusyReview(t, pressed, current, nowMs);
          return t.say('Updated — review the current time and tap Save again.');
        }
        return t.say('Finish choosing options first.');
      }
      return handleExpiredOrMissingPicker(t, pressed, nowMs, 'button');
    }
    if (claimed.end_utc <= nowMs || isReservationElapsed(claimed, nowMs)) {
      const existingPending = await busyBlockByDedupKey(t.env.DB, `picker:${pressed}`).catch(() => null);
      if (existingPending && existingPending.status === 'creating') {
        return saveBusyFromDraft(t, claimed, existingPending.title, pressed, 'button');
      }
      await cancelClaimedBusyDraft(t.env.DB, pressed, claimed.claimed_at!);
      await closeBusyPickerOp(t.env.DB, opId, 'cancelled', nowMs).catch(() => {});
      await t.tg.editBusyClosed(t.env, pressed, BUSY_PASSED_TEXT);
      return t.say('Time already passed');
    }
    return saveBusyFromDraft(t, claimed, BUSY_DEFAULT_TITLE, pressed, 'button');
  }

  // Back from Step 4 Review -> Step 3 Duration (opId + revision checked; moves step off 'review' so replies cannot save)
  const backMatch = BUSY_BACK_CB_RE.exec(data);
  if (backMatch) {
    const opId = backMatch[1];
    const expectedRev = Number(backMatch[2]);
    const opCheck = await verifyOpenPickerOp(t, opId, pressed, nowMs);
    if (!opCheck.ok) return;
    const terminal = await terminalPickerToast(t.env.DB, pressed, nowMs);
    if (terminal) return t.say(terminal);
    const draft = await busyDraftByMessage(t.env.DB, pressed);
    if (!draft || draft.op_id !== opId || draft.expires_at <= nowMs) {
      return handleExpiredOrMissingPicker(t, pressed, nowMs, 'button');
    }
    if (draft.step === 'review' && draft.revision !== expectedRev) {
      await renderBusyReview(t, pressed, draft, nowMs);
      return t.say('View updated — try again.');
    }
    const navRev = await advanceBusyPickerNav(t.env.DB, opId, pressed, 'duration', nowMs, nowMs + BUSY_DRAFT_TTL_MS);
    if (navRev === null) {
      return t.say((await terminalPickerToast(t.env.DB, pressed, Date.now())) ?? 'Picker closed');
    }
    if (
      draft.host_date >= today &&
      draft.host_date <= horizonEnd &&
      hostTimeToMs(draft.host_date, Math.min(24 * 60, draft.start_min + START_STEP_MIN)) > nowMs
    ) {
      const calendarBusy = await loadDayCalendarBusy(t, draft.host_date);
      if (!(await verifyBusyPickerNavCurrent(t, opId, pressed, navRev, 'duration'))) return;
      await t.tg.editBusyDurationPicker(t.env, pressed, draft.host_date, draft.start_min, nowMs, opId, calendarBusy);
    } else {
      const activeCount = await tryCountActiveBusyBlocks(t.env.DB, nowMs);
      await t.tg.editBusyDatePicker(t.env, pressed, today, 0, activeCount, opId);
    }
    return t.say();
  }

  // Cancel picker: coordinated atomically with Save via `busy_drafts.step = 'cancelling'` and permanent `busy_picker_ops` close
  const cancelMatch = BUSY_CANCEL_CB_RE.exec(data);
  if (cancelMatch) {
    const opId = cancelMatch[1];
    const opCheck = await verifyOpenPickerOp(t, opId, pressed, nowMs, { allowExpiredCancel: true });
    if (!opCheck.ok) return;
    const claimedDraft = await claimBusyDraftCancel(t.env.DB, pressed, nowMs, BUSY_DRAFT_TTL_MS);
    if (!claimedDraft || claimedDraft.claimed_at === null) {
      const current = await busyDraftByMessage(t.env.DB, pressed);
      if (current?.step === 'saving' || current?.step === 'cancelling') return t.say(BUSY);
      if (current?.step === 'saved') return t.say('Already saved');
      if (current?.step === 'cancelled') return t.say('Picker closed');
      return t.say((await terminalPickerToast(t.env.DB, pressed, nowMs)) ?? 'Picker closed');
    }
    const draftClaimedAt = claimedDraft.claimed_at;
    const pending = await busyBlockByDedupKey(t.env.DB, `picker:${pressed}`);
    if (pending) {
      if (pending.status === 'active' || pending.status === 'removing') {
        await markBusyDraftSaved(t.env.DB, pressed).catch(() => {});
        await closeBusyPickerOp(t.env.DB, opId, 'saved', nowMs).catch(() => {});
        return t.say('Already saved');
      }
      if (pending.status === 'creating' || pending.status === 'cancelling') {
        let cancelRes: CancelPendingResult;
        try {
          cancelRes = await cancelPendingReservation(t, pending.public_id, nowMs);
        } catch (error) {
          await releaseBusyDraftCancel(t.env.DB, pressed, draftClaimedAt).catch(() => {});
          throw error;
        }
        if (cancelRes.kind === 'google_error') {
          await releaseBusyDraftCancel(t.env.DB, pressed, draftClaimedAt).catch(() => {});
          return t.say(GOOGLE_ERROR);
        }
        if (cancelRes.kind === 'in_flight' || cancelRes.kind === 'lost_lease') {
          await releaseBusyDraftCancel(t.env.DB, pressed, draftClaimedAt).catch(() => {});
          return t.say(BUSY);
        }
        if (cancelRes.kind === 'already_saved') {
          await markBusyDraftSaved(t.env.DB, pressed).catch(() => {});
          await closeBusyPickerOp(t.env.DB, opId, 'saved', nowMs).catch(() => {});
          return t.say('Already saved');
        }
      }
    }
    const finished = await finishBusyDraftCancel(t.env.DB, pressed, draftClaimedAt, nowMs, BUSY_DRAFT_TTL_MS);
    await closeBusyPickerOp(t.env.DB, opId, 'cancelled', nowMs).catch(() => {});
    if (!finished) return t.say((await terminalPickerToast(t.env.DB, pressed, nowMs)) ?? 'Picker closed');
    await t.tg.editBusyClosed(t.env, pressed, 'Busy-time picker cancelled.');
    return t.say('Cancelled');
  }

  // Reservation-level Retry or Cancel (from failed 1-line command, expired picker recovery, or `/busy list`)
  const retryMatch = BUSY_RETRY_CB_RE.exec(data);
  if (retryMatch) {
    const [, action, publicId] = retryMatch;
    const fromList = action === 'lret' || action === 'lretx';
    const isCancel = action === 'retx' || action === 'lretx';
    const redrawList = async () => {
      const listRes = await tryListManageableBusyBlocks(t.env.DB, nowMs, ACTIVE_BUSY_LIMIT);
      if (listRes.ok) await t.tg.editBusyList(t.env, pressed, listRes.blocks, listRes.unresolved);
    };

    if (isCancel) {
      const res = await cancelPendingReservation(t, publicId, nowMs);
      if (res.kind === 'google_error') return t.say(GOOGLE_ERROR);
      if (res.kind === 'in_flight' || res.kind === 'lost_lease') return t.say(BUSY);
      if (res.kind === 'already_saved') {
        if (res.block.tg_message_id !== null) {
          await markBusyDraftSaved(t.env.DB, res.block.tg_message_id).catch(() => {});
          await closeBusyPickerOpsByMessage(t.env.DB, res.block.tg_message_id, 'saved', nowMs).catch(() => {});
        }
        if (fromList) {
          await redrawList();
        } else {
          const { overlaps, failed } = await checkOverlappingBookings(t.env.DB, res.block, nowMs);
          await t.tg.editBusySaved(t.env, pressed, res.block, overlaps, failed);
        }
        return t.say('Already saved');
      }
      if (res.kind === 'already_removed') {
        if (fromList) await redrawList();
        return t.say('Already removed');
      }
      if (res.kind === 'already_cancelled') {
        if (fromList) await redrawList();
        else await t.tg.editBusyClosed(t.env, pressed, 'Busy block save cancelled.');
        return t.say('Already cancelled');
      }
      if (res.block.tg_message_id !== null) {
        await markBusyDraftCancelledByReservation(t.env.DB, res.block.tg_message_id).catch(() => {});
        await closeBusyPickerOpsByMessage(t.env.DB, res.block.tg_message_id, 'cancelled', nowMs).catch(() => {});
      }
      if (fromList) await redrawList();
      else await t.tg.editBusyClosed(t.env, pressed, 'Busy block save cancelled.');
      return t.say('Cancelled');
    }

    const claimed = await reclaimCreatingBusyBlockByPublicId(t.env.DB, publicId, nowMs);
    if (!claimed) {
      const existing = await busyBlockByPublicId(t.env.DB, publicId);
      if (!existing || existing.status === 'cancelled') {
        if (fromList) await redrawList();
        else await t.tg.editBusyClosed(t.env, pressed, 'Busy block save cancelled.');
        return t.say('Already cancelled');
      }
      if (existing.status === 'creating' || existing.status === 'cancelling') return t.say(BUSY);
      if (existing.status === 'active') {
        if (fromList) {
          await redrawList();
        } else {
          const { overlaps, failed } = await checkOverlappingBookings(t.env.DB, existing, nowMs);
          await t.tg.editBusySaved(t.env, pressed, existing, overlaps, failed);
        }
        return t.say('Already saved');
      }
      if (fromList) await redrawList();
      return t.say('Already removed');
    }
    const res = await executeBusyReservation(t, claimed, nowMs);
    if (res.status === 'google_error') return t.say(GOOGLE_ERROR);
    if (res.status === 'lost_lease') return t.say(BUSY);
    if (res.status === 'deduped') {
      if (fromList) await redrawList();
      return t.say('Already saved');
    }
    if (res.status === 'elapsed_gone') {
      if (claimed.tg_message_id !== null) {
        await closeBusyPickerOpsByMessage(t.env.DB, claimed.tg_message_id, 'cancelled', nowMs).catch(() => {});
      }
      if (fromList) await redrawList();
      else await t.tg.editBusyClosed(t.env, pressed, BUSY_PASSED_TEXT);
      return t.say('Time already passed');
    }
    if (res.status === 'elapsed_synced') {
      if (res.block.tg_message_id !== null) {
        await closeBusyPickerOpsByMessage(t.env.DB, res.block.tg_message_id, 'saved', nowMs).catch(() => {});
      }
      if (fromList) await redrawList();
      else await t.tg.editBusyClosed(t.env, pressed, BUSY_ELAPSED_SYNCED_TEXT);
      return t.say('Time already passed');
    }
    if (res.block.tg_message_id !== null) {
      await markBusyDraftSaved(t.env.DB, res.block.tg_message_id).catch(() => {});
      await closeBusyPickerOpsByMessage(t.env.DB, res.block.tg_message_id, 'saved', nowMs).catch(() => {});
    }
    if (fromList) {
      await redrawList();
      // Never drop booking overlap warnings (or overlap verification failure notices) on list-based recovery (DD-45).
      if (res.overlaps.length > 0 || res.overlapCheckFailed) {
        await t.tg.sendBusySaved(t.env, res.block, res.overlaps, false, pressed, res.overlapCheckFailed);
      }
    } else {
      await t.tg.editBusySaved(t.env, pressed, res.block, res.overlaps, res.overlapCheckFailed);
    }
    return t.say('Busy block saved');
  }

  // Active & pending-sync blocks list (from picker Step 1, Remove-confirm Back, or list pagination)
  const listFromPicker = BUSY_LIST_FROM_PICKER_CB_RE.exec(data);
  if (listFromPicker) {
    const opId = listFromPicker[1];
    const opCheck = await verifyOpenPickerOp(t, opId, pressed, nowMs);
    if (!opCheck.ok) return;
    const terminal = await terminalPickerToast(t.env.DB, pressed, nowMs);
    if (terminal) return t.say(terminal);
    await moveBusyDraftToNavStep(t.env.DB, pressed, 'date');
    await closeBusyPickerOp(t.env.DB, opId, 'cancelled', nowMs).catch(() => {});
    const listRes = await tryListManageableBusyBlocks(t.env.DB, nowMs, ACTIVE_BUSY_LIMIT);
    if (!listRes.ok) return t.say(BUSY_LOAD_ERROR);
    await t.tg.editBusyList(t.env, pressed, listRes.blocks, listRes.unresolved);
    return t.say();
  }
  const listPageMatch = BUSY_LIST_PAGE_CB_RE.exec(data);
  if (listPageMatch || data === 'b:rlsb') {
    const activePage = listPageMatch ? Number(listPageMatch[1]) : 0;
    const pendingPage = listPageMatch ? Number(listPageMatch[2]) : 0;
    const listRes = await tryListManageableBusyBlocks(t.env.DB, nowMs, ACTIVE_BUSY_LIMIT);
    if (!listRes.ok) return t.say(BUSY_LOAD_ERROR);
    await t.tg.editBusyList(t.env, pressed, listRes.blocks, listRes.unresolved, activePage, pendingPage);
    return t.say();
  }

  // Remove / Confirm remove series / Keep card
  const rmMatch = BUSY_RM_CB_RE.exec(data);
  if (rmMatch) {
    const [, action, publicId] = rmMatch;
    const block = await busyBlockByPublicId(t.env.DB, publicId);
    if (!block) return t.say();
    const fromList = action === 'rls' || action === 'rlsc';
    if (action === 'rmk') {
      if (block.removed_at !== null || block.status === 'removed') {
        await t.tg.editBusyClosed(t.env, pressed, `Removed busy block: ${formatBusySummaryLine(block)}`);
        return t.say('Already removed');
      }
      const { overlaps, failed } = await checkOverlappingBookings(t.env.DB, block, nowMs);
      await t.tg.editBusySaved(t.env, pressed, block, overlaps, failed);
      return t.say();
    }
    if (block.removed_at !== null || block.status === 'removed') {
      if (fromList) {
        const listRes = await tryListManageableBusyBlocks(t.env.DB, nowMs, ACTIVE_BUSY_LIMIT);
        if (listRes.ok) await t.tg.editBusyList(t.env, pressed, listRes.blocks, listRes.unresolved);
      } else {
        await t.tg.editBusyClosed(t.env, pressed, `Removed busy block: ${formatBusySummaryLine(block)}`);
      }
      return t.say('Already removed');
    }
    if ((action === 'rm' || action === 'rls') && block.recurrence_rule) {
      await t.tg.editBusyRemoveConfirm(t.env, pressed, block, fromList);
      return t.say('Confirm removing the entire series');
    }
    return removeBusyBlock(t, block.public_id, pressed, fromList);
  }

  return t.say();
}

/** A press on the /notice menu `pressed`: a new value is stored; the current one writes nothing. Either way the menu is
 * redrawn with the check mark on `hours`, which also corrects an old menu that still marks another value. */
async function onNoticeButton(t: Turn, hours: NoticeHours, pressed: number, withHubBack = false) {
  const already = hours === (await getNoticeHours(t.env.DB));
  if (!already) await setNoticeHours(t.env.DB, hours, Date.now());
  if (withHubBack) {
    const msg = noticeMenuMessage(hours, true);
    await t.tg.editMarkup(t.env, pressed, msg.text, msg.reply_markup);
  } else {
    await t.tg.editNoticeMenu(t.env, pressed, hours);
  }
  if (!already) await refreshPinnedStatusBar(t.env, t.tg, Date.now());
  return t.say(already ? `Already ${noticeText(hours)}` : `Notice: ${noticeText(hours)}`);
}

/** A press on the /cap menu `pressed`: same redraw-and-idempotency semantics as /notice. */
async function onCapButton(t: Turn, cap: DailyCap, pressed: number, withHubBack = false) {
  const current = (await getHostSettings(t.env.DB)).dailyCap;
  const already = cap === current;
  if (!already) await setDailyCap(t.env.DB, cap, Date.now());
  if (withHubBack) {
    const msg = capMenuMessage(cap, true);
    await t.tg.editMarkup(t.env, pressed, msg.text, msg.reply_markup);
  } else {
    await t.tg.editCapMenu(t.env, pressed, cap);
  }
  if (!already) await refreshPinnedStatusBar(t.env, t.tg, Date.now());
  return t.say(already ? `Already ${capText(cap)}` : `Daily cap: ${capText(cap)}`);
}

/** A press on the inline `Resume bookings` / `Resume` button (`p:0`). */
async function onResumeButton(t: Turn, pressed: number, pressedText = '') {
  const settings = await getHostSettings(t.env.DB);
  const alreadyOpen = !settings.paused;
  if (!alreadyOpen) await setBookingsPaused(t.env.DB, false, '', Date.now(), null);
  if (isStatusMessage(pressedText) || pressedText.startsWith('Timed pause')) {
    const status = await buildStatusPayload(t);
    await t.tg.editStatusHub(t.env, pressed, status.text, status.paused, status.badges);
  } else {
    await t.tg.editPauseResumed(t.env, pressed);
  }
  if (!alreadyOpen) await refreshPinnedStatusBar(t.env, t.tg, Date.now());
  return t.say(alreadyOpen ? 'Already open' : 'Bookings resumed');
}

/** A press on an inline `Revoke` button (`rev:<code>`) from `/links` (Phase 5, DD-49). */
async function onRevokeLinkButton(t: Turn, code: string, pressed: number, withHubBack = false) {
  const nowMs = Date.now();
  const revoked = await revokeInviteLinkByCode(t.env.DB, code, nowMs);
  let toast: string | undefined;
  if (revoked) {
    toast = 'Link revoked';
  } else {
    const existing = await inviteLinkByCode(t.env.DB, code);
    if (!existing) return t.say();
    toast = 'Already revoked';
  }
  const remaining = await listActiveInviteLinks(t.env.DB, nowMs, ACTIVE_LINKS_LIMIT);
  if (withHubBack) {
    const msg = activeLinksMessage(remaining, t.env.SITE_URL, true);
    await t.tg.editMarkup(t.env, pressed, msg.text, msg.reply_markup);
  } else {
    await t.tg.editActiveLinks(t.env, pressed, remaining, t.env.SITE_URL);
  }
  return t.say(toast);
}

/** Pure parser for `/link <15|30|45|60> [vip]` (DD-38, Phase 5). */
export function parseLinkArg(
  arg: string | undefined,
): { ok: true; type: InviteCallMinutes; vip: boolean } | { ok: false; message: string } {
  if (!arg) return { ok: false, message: LINK_HINT };
  const tokens = arg.trim().split(/\s+/);
  if (tokens.length < 1 || tokens.length > 2) return { ok: false, message: LINK_HINT };
  if (!/^\d+$/.test(tokens[0])) return { ok: false, message: LINK_HINT };
  const parsedType = Number(tokens[0]);
  if (!isInviteCallMinutes(parsedType)) return { ok: false, message: LINK_HINT };
  let vip = false;
  if (tokens.length === 2) {
    if (tokens[1].toLowerCase() !== 'vip') return { ok: false, message: LINK_HINT };
    vip = true;
  }
  return { ok: true, type: parsedType, vip };
}

function formatCreatedInviteLink(created: InviteLinkRow, siteUrl: string): string {
  const vip = created.auto_approve === 1;
  const url = `${siteUrl.replace(/\/$/, '')}/invite?code=${created.code}`;
  const expDay = formatHostDayLabel(hostDate(created.expires_at));
  const heading = vip
    ? `Created single-use VIP link · ${created.label} (${created.type} min)`
    : `Created single-use link · ${created.label} (${created.type} min)`;
  const meta = vip
    ? `Auto-approve: Yes · Ignores booking notice · Expires: ${expDay} (${INVITE_DEFAULT_TTL_DAYS} days)`
    : `Approval: Manual · Expires: ${expDay} (${INVITE_DEFAULT_TTL_DAYS} days)`;
  return [heading, meta, '', url].join('\n');
}

async function createInviteLinkText(t: Turn, type: InviteCallMinutes, vip: boolean): Promise<string> {
  const nowMs = Date.now();
  const expiresAt = nowMs + INVITE_DEFAULT_TTL_MS;
  const code = randomId(INVITE_CODE_BYTES);
  const label = defaultInviteLabel(type, vip);
  const created = await createInviteLink(t.env.DB, {
    code,
    type,
    label,
    autoApprove: vip,
    ignoreNotice: vip,
    createdAt: nowMs,
    expiresAt,
  });
  return formatCreatedInviteLink(created, t.env.SITE_URL);
}

async function handleLinkCommand(t: Turn, arg: string | undefined) {
  if (arg === undefined) return t.tg.sendLinkMenu(t.env);
  const parsed = parseLinkArg(arg);
  if (!parsed.ok) return t.say(parsed.message);
  return t.say(await createInviteLinkText(t, parsed.type, parsed.vip));
}

async function handleLinksCommand(t: Turn) {
  const links = await listActiveInviteLinks(t.env.DB, Date.now(), ACTIVE_LINKS_LIMIT);
  if (links.length === 0) {
    return t.say('No active invite links. Create one with /link <15|30|45|60> [vip].');
  }
  return t.tg.sendActiveLinks(t.env, links, t.env.SITE_URL);
}

async function buildStatusPayload(t: Turn): Promise<{ text: string; paused: boolean; badges: StatusHubBadges }> {
  const nowMs = Date.now();
  const today = hostDate(nowMs);
  const horizonEnd = hostDate(nowMs + HORIZON_MS);
  const [settings, pauseUntilUtc, digestRes, quiet, overrides, counts, nextPage, busyRes, busyTotal] = await Promise.all([
    getHostSettings(t.env.DB, nowMs),
    getPauseUntilUtc(t.env.DB, nowMs),
    readDigestSettings(t.env.DB),
    getQuietHoursSettings(t.env.DB),
    getDateOverrides(t.env.DB, today, horizonEnd),
    upcomingBookingCounts(t.env.DB, nowMs),
    listUpcomingBookings(t.env.DB, nowMs, 1),
    tryListActiveBusyBlocks(t.env.DB, nowMs, 10),
    tryCountActiveBusyBlocks(t.env.DB, nowMs),
  ]);
  const untilSuffix = pauseUntilUtc
    ? ` (until ${formatHostDayLabel(formatInZone(pauseUntilUtc, HOST_TIME_ZONE).slice(0, 10))} ${formatInZone(pauseUntilUtc, HOST_TIME_ZONE).slice(11)} ${HOST_TIME_ZONE_LABEL})`
    : '';
  const statusLine = settings.paused
    ? settings.pauseMessage
      ? `⏸ Booking status: Paused${untilSuffix} — ${settings.pauseMessage}`
      : `⏸ Booking status: Paused${untilSuffix}`
    : '🟢 Booking status: Open';
  const digestPart = !digestRes.ok
    ? 'Digest: unavailable'
    : digestRes.settings.digestEnabled
      ? `Digest: On (${formatDigestHour(digestRes.settings.digestHour)})`
      : 'Digest: Off';
  const quietPart = quiet.enabled
    ? `Quiet: ${formatBusyMinutes(quiet.startMin)}–${formatBusyMinutes(quiet.endMin)}`
    : 'Quiet: Off';
  const nextCall = nextPage.confirmed[0];
  const nextCallLine = nextCall
    ? `• Next call: ${hostSlot(nextCall).day} · ${formatInZone(nextCall.start_utc, HOST_TIME_ZONE).slice(11)} ${HOST_TIME_ZONE_LABEL} — ${nextCall.guest_name}`
    : null;
  const lines = [
    statusLine,
    HUB_DIVIDER,
    '',
    '📅 Schedule',
    `• Upcoming: ${counts.pending} pending · ${counts.confirmed} confirmed`,
    ...(nextCallLine ? [nextCallLine] : []),
  ];
  const entries = Object.entries(overrides).sort(([a], [b]) => a.localeCompare(b));
  let truncated = false;
  if (entries.length === 0) {
    lines.push('• Date overrides (next 30 days): none');
  } else {
    lines.push('• Date overrides (next 30 days):');
    let len = lines.join('\n').length;
    let remaining = entries.length;
    for (const [date, ov] of entries) {
      const entryLine = `  - ${date}: ${ov.mode === 'off' ? 'Off' : formatWindowsList(ov.windows)}`;
      if (len + entryLine.length + 1 > MAX_TELEGRAM_TEXT - 160) {
        lines.push(`  … (${remaining} more)`);
        truncated = true;
        break;
      }
      lines.push(entryLine);
      len += entryLine.length + 1;
      remaining -= 1;
    }
  }
  if (!truncated) {
    if (!busyRes.ok) {
      const line = '• Busy blocks: unavailable';
      if (lines.join('\n').length + line.length + 1 <= MAX_TELEGRAM_TEXT - 128) lines.push(line);
    } else {
      const pendingSync = await tryCountUnresolvedBusyBlocks(t.env.DB);
      if (busyRes.blocks.length > 0) {
        const busyBlocks = busyRes.blocks;
        const total = busyTotal ?? busyBlocks.length;
        const header = '• Busy blocks (upcoming):';
        let len = lines.join('\n').length;
        if (len + header.length + 1 <= MAX_TELEGRAM_TEXT - 160) {
          lines.push(header);
          len += header.length + 1;
          let remaining = total;
          for (const b of busyBlocks) {
            const entryLine = `  - ${formatBusySummaryLine(b)}`;
            if (len + entryLine.length + 1 > MAX_TELEGRAM_TEXT - 128) {
              lines.push(`  … (${remaining} more)`);
              break;
            }
            lines.push(entryLine);
            len += entryLine.length + 1;
            remaining -= 1;
          }
          if (remaining > 0 && !lines[lines.length - 1].trimStart().startsWith('…')) {
            lines.push(`  … (${remaining} more)`);
          }
        }
      }
      if (pendingSync > 0) {
        const syncLine = `• Pending Google sync: ${pendingSync} (send /busy list to Retry or Cancel)`;
        if (lines.join('\n').length + syncLine.length + 1 <= MAX_TELEGRAM_TEXT - 112) lines.push(syncLine);
      }
    }
  }
  lines.push(
    '',
    '⚙️ Settings',
    `• Notice: ${noticeText(settings.noticeHours)} · Daily cap: ${capText(settings.dailyCap)}`,
    `• ${digestPart} · ${quietPart}`,
  );
  return {
    text: lines.join('\n'),
    paused: settings.paused,
    badges: {
      noticeHours: settings.noticeHours,
      dailyCap: settings.dailyCap,
      pendingCount: counts.pending,
      confirmedCount: counts.confirmed,
    },
  };
}

async function handleStatusCommand(t: Turn) {
  const { text, paused, badges } = await buildStatusPayload(t);
  return t.tg.sendStatusHub(t.env, text, paused, undefined, badges);
}

async function handleUpcomingCommand(t: Turn) {
  const nowMs = Date.now();
  const upcoming = await listUpcomingBookingsPage(t.env.DB, nowMs, 0, UPCOMING_PAGE_SIZE);
  return t.tg.sendUpcomingCalls(t.env, upcoming, nowMs);
}

async function handleDigestCommand(t: Turn, arg: string | undefined, own: number) {
  const nowMs = Date.now();
  if (arg !== undefined && arg.toLowerCase() === 'test') {
    const agenda = await buildMorningAgendaData(t.env.DB, nowMs);
    if (agenda.confirmedToday.length === 0 && agenda.pendingAll.length === 0) {
      return t.say(DIGEST_EMPTY_TEXT);
    }
    try {
      await t.tg.sendMorningAgenda(t.env, agenda, nowMs, own);
    } catch (error) {
      console.error(`telegram digest preview failed (${errorName(error)})`);
      return t.say('Couldn’t send preview, try again.');
    }
    return;
  }
  const read = await readDigestSettings(t.env.DB);
  if (!read.ok) return t.say(DIGEST_READ_ERROR);
  const current = read.settings;
  if (arg === undefined) {
    return t.tg.sendDigestMenu(t.env, current.digestEnabled, current.digestHour);
  }
  const lower = arg.toLowerCase();
  if (lower === 'on') {
    await setDigestEnabled(t.env.DB, true, nowMs);
    return t.say(`Morning digest is now On (${formatDigestHour(current.digestHour)} ${HOST_TIME_ZONE_LABEL}).`);
  }
  if (lower === 'off') {
    await setDigestEnabled(t.env.DB, false, nowMs);
    return t.say('Morning digest is now Off.');
  }
  const m = DIGEST_HOUR_ARG_RE.exec(lower);
  if (!m) return t.say(DIGEST_HINT);
  const hour = Number(m[1]);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return t.say(DIGEST_HINT);
  await setDigestHour(t.env.DB, hour, nowMs);
  return t.say(
    `Morning digest hour set to ${formatDigestHour(hour)} ${HOST_TIME_ZONE_LABEL} (${current.digestEnabled ? 'On' : 'Off'}).`,
  );
}

/** Parses an optional leading timed-pause token (`24h`, `3d`, `7d`, `tomorrow`) from `/pause` args (DD-49). */
function parsePauseArgs(
  arg: string | undefined,
  nowMs: number,
): { reason: string; pauseUntilUtc: number | null } {
  const cleaned = arg ? clean(arg).replace(/\s+/g, ' ').trim() : '';
  if (!cleaned) return { reason: '', pauseUntilUtc: null };
  const spaceIdx = cleaned.indexOf(' ');
  const first = spaceIdx === -1 ? cleaned : cleaned.slice(0, spaceIdx);
  const rest = spaceIdx === -1 ? '' : cleaned.slice(spaceIdx + 1).trim();
  const m = TIMED_PAUSE_TOKEN_RE.exec(first);
  if (!m) return { reason: cleaned, pauseUntilUtc: null };
  if (first.toLowerCase() === 'tomorrow') {
    return {
      reason: rest,
      pauseUntilUtc: hostTimeToMs(addCalendarDays(hostDate(nowMs), 1), OPEN_START_MIN),
    };
  }
  const n = Number(m[1]);
  const unit = m[2].toLowerCase();
  if (unit === 'h' && n >= 1 && n <= 72) {
    return { reason: rest, pauseUntilUtc: nowMs + n * 60 * MINUTE_MS };
  }
  if (unit === 'd' && n >= 1 && n <= 30) {
    return { reason: rest, pauseUntilUtc: nowMs + n * DAY_MS };
  }
  return { reason: cleaned, pauseUntilUtc: null };
}

async function handlePauseCommand(t: Turn, arg: string | undefined, own: number) {
  const nowMs = Date.now();
  const { reason, pauseUntilUtc } = parsePauseArgs(arg, nowMs);
  if (reason.length > PAUSE_MESSAGE_MAX) return t.say(PAUSE_TOO_LONG);
  await setBookingsPaused(t.env.DB, true, reason, nowMs, pauseUntilUtc);
  await refreshPinnedStatusBar(t.env, t.tg, Date.now());
  if (pauseUntilUtc) {
    const untilLabel = `${formatHostDayLabel(hostDate(pauseUntilUtc))} ${formatInZone(pauseUntilUtc, HOST_TIME_ZONE).slice(11)} ${HOST_TIME_ZONE_LABEL}`;
    const text = [
      `Bookings are now paused until ${untilLabel} (auto-resumes).`,
      ...(reason ? [`Message: ${reason}`] : []),
    ].join('\n');
    await t.tg.sendMarkup(t.env, text, { inline_keyboard: [[{ text: 'Resume bookings', callback_data: 'p:0' }]] }, own);
    return;
  }
  return t.tg.sendPausedNotice(t.env, reason, own);
}

async function handleResumeCommand(t: Turn) {
  const settings = await getHostSettings(t.env.DB);
  if (!settings.paused) return t.say('Bookings are already open.');
  await setBookingsPaused(t.env.DB, false, '', Date.now(), null);
  await refreshPinnedStatusBar(t.env, t.tg, Date.now());
  return t.say('Bookings are open again.');
}

async function handleCapCommand(t: Turn, arg: string | undefined, own: number) {
  if (arg === undefined) {
    const settings = await getHostSettings(t.env.DB);
    return t.tg.sendCapMenu(t.env, settings.dailyCap, own);
  }
  const m = CAP_ARG_RE.exec(arg);
  if (!m) return t.say(CAP_HINT);
  const cap = Number(m[1]) as DailyCap;
  await setDailyCap(t.env.DB, cap, Date.now());
  await refreshPinnedStatusBar(t.env, t.tg, Date.now());
  return t.say(`Daily cap is now ${capText(cap)}. It applies to new bookings.`);
}

async function handleOffCommand(t: Turn, arg: string | undefined) {
  const nowMs = Date.now();
  const today = hostDate(nowMs);
  const horizonEnd = hostDate(nowMs + HORIZON_MS);
  if (arg === undefined) return t.tg.sendOffPicker(t.env, today);
  const date = resolveDateToken(arg, today);
  if (!date) return t.say(`Use /off YYYY-MM-DD (or today/tomorrow), for example /off ${today}.`);
  if (date < today || date > horizonEnd) {
    return t.say(`Date must be between ${today} and ${horizonEnd} (${HOST_TIME_ZONE_LABEL} time).`);
  }
  await setDateOff(t.env.DB, date, nowMs);
  return t.say(`Marked ${formatHostDayLabel(date)} (${date}) as off. Existing bookings are unchanged.`);
}

async function handleHoursCommand(t: Turn, arg: string | undefined) {
  const nowMs = Date.now();
  const today = hostDate(nowMs);
  if (arg === undefined) {
    const msg = hoursDatePickerMessage(today, false);
    await t.tg.sendMarkup(t.env, msg.text, msg.reply_markup);
    return;
  }
  const horizonEnd = hostDate(nowMs + HORIZON_MS);
  const parsed = parseHoursArg(arg, today, horizonEnd);
  if (!parsed.ok) return t.say(parsed.message);
  await setDateHours(t.env.DB, parsed.date, parsed.windows, nowMs);
  return t.say(
    `Set custom hours for ${formatHostDayLabel(parsed.date)} (${parsed.date}): ${formatWindowsList(parsed.windows)} ${HOST_TIME_ZONE_LABEL}.`,
  );
}

async function handleClearCommand(t: Turn, arg: string | undefined) {
  const nowMs = Date.now();
  const today = hostDate(nowMs);
  const horizonEnd = hostDate(nowMs + HORIZON_MS);
  if (arg === undefined) {
    const overrides = await getDateOverrides(t.env.DB, today, horizonEnd);
    return t.tg.sendClearMenu(t.env, overrides);
  }
  const date = resolveDateToken(arg, today);
  if (!date) return t.say(`Use /clear YYYY-MM-DD (or today/tomorrow), for example /clear ${today}.`);
  const deleted = await clearDateOverride(t.env.DB, date);
  if (!deleted) return t.say(`No override was set for ${formatHostDayLabel(date)} (${date}).`);
  return t.say(`Cleared override for ${formatHostDayLabel(date)} (${date}). Default hours apply again.`);
}

async function buildTroubleshootReport(
  t: Turn,
  date: string,
  type: CallMinutes,
): Promise<{ ok: true; text: string } | { ok: false; text: string }> {
  const nowMs = Date.now();
  const settings = await getHostSettings(t.env.DB, nowMs);
  const bounds = hostDayBounds(date);
  const fetchStart = bounds.start - BUFFER_MS;
  const fetchEnd = bounds.end + BUFFER_MS;
  let busy: Array<{ start: number; end: number }>;
  try {
    busy = await googleFor(t.env, t.request).getBusy(t.env, fetchStart, fetchEnd);
  } catch (error) {
    if (!(error instanceof GoogleError)) throw error;
    console.error(`telegram troubleshoot: freeBusy failed (${errorName(error)})`);
    return { ok: false, text: GOOGLE_ERROR };
  }
  const [dateOverrides, rows, activeBusyRes] = await Promise.all([
    getDateOverrides(t.env.DB, date, date),
    activeRowsBetween(t.env.DB, fetchStart, fetchEnd),
    tryListAllActiveBusyBlocks(t.env.DB, bounds.start),
  ]);
  const dayBusyBlocks = activeBusyRes.ok
    ? activeBusyRes.blocks
        .flatMap((b) =>
          expandBusyOccurrences(b, bounds.start, bounds.end).map((o) => ({
            start: o.start,
            end: o.end,
            title: b.title,
            recurrenceLabel: b.recurrence_label,
          })),
        )
        .sort((a, b) => a.start - b.start || a.end - b.end)
    : [];
  const pending = rows.filter((r) => r.status === 'pending').map((r) => ({ start: r.start_utc, end: r.end_utc }));
  const bookedCount = rows.filter((r) => hostDate(r.start_utc) === date).length;
  const explanations = explainDaySlots({
    type,
    nowMs,
    hostDate: date,
    busy,
    pending,
    bookedPerHostDay: { [date]: bookedCount },
    minNoticeMs: settings.noticeHours * 60 * MINUTE_MS,
    dailyCap: settings.dailyCap,
    paused: settings.paused,
    dateOverrides,
  });
  return {
    ok: true,
    text: formatTroubleshootReport({
      date,
      type,
      bookedCount,
      dailyCap: settings.dailyCap,
      paused: settings.paused,
      pauseMessage: settings.pauseMessage,
      override: dateOverrides[date],
      explanations,
      busyBlocks: dayBusyBlocks,
      busyUnavailable: !activeBusyRes.ok,
    }),
  };
}

async function handleTroubleshootCommand(t: Turn, arg: string | undefined) {
  const nowMs = Date.now();
  const today = hostDate(nowMs);
  const settings = await getHostSettings(t.env.DB, nowMs);
  const defaultDate = hostDate(nowMs + settings.noticeHours * 60 * MINUTE_MS);
  const usage = `Use /troubleshoot [today|tomorrow|YYYY-MM-DD] [30|60], for example /troubleshoot ${defaultDate} 60.`;

  let date = defaultDate;
  let type: CallMinutes = CALL_TYPES[0].minutes;
  if (arg) {
    const tokens = arg.split(/\s+/);
    if (tokens.length === 1) {
      const asType = CALL_TYPES.find((c) => String(c.minutes) === tokens[0])?.minutes;
      const resolved = resolveDateToken(tokens[0], today);
      if (asType) type = asType;
      else if (resolved) date = resolved;
      else return t.say(usage);
    } else if (tokens.length === 2) {
      const asType = CALL_TYPES.find((c) => String(c.minutes) === tokens[1])?.minutes;
      const resolved = resolveDateToken(tokens[0], today);
      if (!resolved || !asType) return t.say(usage);
      date = resolved;
      type = asType;
    } else {
      return t.say(usage);
    }
  }
  const report = await buildTroubleshootReport(t, date, type);
  return t.say(report.text);
}

async function buildSlotsReport(
  t: Turn,
  arg: string | undefined,
): Promise<{ ok: true; text: string; type: 30 | 60; days: number; paused?: boolean } | { ok: false; text: string }> {
  let type: CallMinutes = CALL_TYPES[0].minutes;
  let days = 7;
  if (arg) {
    const tokens = arg.split(/\s+/);
    if (tokens.length > 2) return { ok: false, text: SLOTS_HINT };
    const asType = CALL_TYPES.find((c) => String(c.minutes) === tokens[0])?.minutes;
    if (!asType) return { ok: false, text: SLOTS_HINT };
    type = asType;
    if (tokens.length === 2) {
      if (!DAYS_ARG_RE.test(tokens[1])) return { ok: false, text: SLOTS_HINT };
      const parsedDays = Number(tokens[1]);
      if (parsedDays < 1 || parsedDays > 30) return { ok: false, text: SLOTS_HINT };
      days = parsedDays;
    }
  }

  const settings = await getHostSettings(t.env.DB);
  if (settings.paused) {
    const msg = settings.pauseMessage
      ? `Bookings are currently paused (${settings.pauseMessage}). Use /resume to reopen.`
      : 'Bookings are currently paused. Use /resume to reopen.';
    return { ok: true, text: msg, type, days, paused: true };
  }
  const nowMs = Date.now();
  const from = hostDate(nowMs);
  const to = hostDate(nowMs + days * DAY_MS);
  let slots: Array<{ start: number; end: number }>;
  try {
    slots = await openSlots(t.env, t.request, {
      type,
      from,
      to,
      nowMs,
      noticeHours: settings.noticeHours,
      dailyCap: settings.dailyCap,
      paused: false,
    });
  } catch (error) {
    if (!(error instanceof GoogleError)) throw error;
    console.error(`telegram slots: freeBusy failed (${errorName(error)})`);
    return { ok: false, text: GOOGLE_ERROR };
  }
  return { ok: true, text: formatSlotsReport(slots, type, days, t.env.SITE_URL), type, days };
}

async function handleSlotsCommand(t: Turn, arg: string | undefined) {
  const res = await buildSlotsReport(t, arg);
  if (!res.ok || res.paused) return t.say(res.text);
  await t.tg.sendMarkup(t.env, res.text, slotsKeyboard(res.type, res.days, false));
}

async function handleSyncCommand(t: Turn) {
  const rec = await runManualSync(t, Date.now());
  return t.say(formatSyncSummary(rec, true));
}

async function handleQuietCommand(t: Turn, arg: string | undefined) {
  const nowMs = Date.now();
  const current = await getQuietHoursSettings(t.env.DB);
  if (arg === undefined) {
    const msg = quietHoursMenuMessage(current, false);
    await t.tg.sendMarkup(t.env, msg.text, msg.reply_markup);
    return;
  }
  const lower = arg.toLowerCase();
  if (lower === 'on') {
    await setQuietHoursEnabled(t.env.DB, true, nowMs);
    return t.say(
      `Quiet hours are now On (${formatBusyMinutes(current.startMin)}–${formatBusyMinutes(current.endMin)} ${HOST_TIME_ZONE_LABEL}).`,
    );
  }
  if (lower === 'off') {
    await setQuietHoursEnabled(t.env.DB, false, nowMs);
    return t.say('Quiet hours are now Off.');
  }
  const m = QUIET_WINDOW_ARG_RE.exec(lower);
  if (!m) return t.say(QUIET_HINT);
  const sh = Number(m[1]);
  const sm = Number(m[2]);
  const eh = Number(m[3]);
  const em = Number(m[4]);
  if (sh > 23 || sm > 59 || eh > 23 || em > 59) return t.say(QUIET_HINT);
  const startMin = sh * 60 + sm;
  const endMin = eh * 60 + em;
  if (startMin === endMin) return t.say(QUIET_HINT);
  await setQuietHoursWindow(t.env.DB, startMin, endMin, nowMs);
  return t.say(`Quiet hours set to ${formatBusyMinutes(startMin)}–${formatBusyMinutes(endMin)} ${HOST_TIME_ZONE_LABEL} (On).`);
}

async function handleStatsCommand(t: Turn, arg: string | undefined) {
  let days = 30;
  if (arg !== undefined) {
    const cleaned = arg.replace(/d$/i, '').trim();
    if (cleaned === '7' || cleaned === '30' || cleaned === '90') days = Number(cleaned);
    else return t.say(STATS_HINT);
  }
  const nowMs = Date.now();
  const stats = await bookingStatsSince(t.env.DB, nowMs - days * DAY_MS, days);
  const msg = statsMessage(stats);
  await t.tg.sendMarkup(t.env, msg.text, msg.reply_markup);
}

async function handleHealthCommand(t: Turn) {
  const msg = await buildHealthScreen(t, Date.now());
  await t.tg.sendMarkup(t.env, msg.text, msg.reply_markup);
}

async function handlePinCommand(t: Turn) {
  const outcome = await createOrRefreshPinnedStatusBar(t.env, t.tg, Date.now(), { forceCreate: true });
  if (outcome === 'failed') return t.say('Couldn’t pin live status bar, try again.');
  return t.say(outcome === 'created' ? 'Pinned live status bar at top of chat.' : 'Refreshed pinned live status bar.');
}

/** An owner message that is not a reply: dispatches known slash commands (DD-31, Phase 2, DD-46, DD-49). Unknown slash commands get a fixed hint; non-slash text is ignored. */
async function onCommand(t: Turn, text: string, own: number) {
  const match = CMD_RE.exec(text.trim());
  if (!match) return;
  const cmd = match[1].toLowerCase();
  const arg = match[2]?.trim();
  switch (cmd) {
    case 'notice': {
      if (arg === undefined) return t.tg.sendNoticeMenu(t.env, await getNoticeHours(t.env.DB), own);
      const hours = Number(NOTICE_ARG_RE.exec(arg)?.[1]);
      if (!isNoticeHours(hours)) return t.say(NOTICE_HINT);
      await setNoticeHours(t.env.DB, hours, Date.now());
      await refreshPinnedStatusBar(t.env, t.tg, Date.now());
      return t.say(noticeSet(hours));
    }
    case 'start':
    case 'status':
      return handleStatusCommand(t);
    case 'upcoming':
      return handleUpcomingCommand(t);
    case 'busy':
      return handleBusyCommand(t, arg, own);
    case 'sync':
      return handleSyncCommand(t);
    case 'pause':
      return handlePauseCommand(t, arg, own);
    case 'resume':
      return handleResumeCommand(t);
    case 'cap':
      return handleCapCommand(t, arg, own);
    case 'off':
      return handleOffCommand(t, arg);
    case 'hours':
      return handleHoursCommand(t, arg);
    case 'clear':
      return handleClearCommand(t, arg);
    case 'troubleshoot':
      return handleTroubleshootCommand(t, arg);
    case 'slots':
      return handleSlotsCommand(t, arg);
    case 'link':
      return handleLinkCommand(t, arg);
    case 'links':
      return handleLinksCommand(t);
    case 'digest':
      return handleDigestCommand(t, arg, own);
    case 'quiet':
      return handleQuietCommand(t, arg);
    case 'stats':
      return handleStatsCommand(t, arg);
    case 'health':
      return handleHealthCommand(t);
    case 'pin':
      return handlePinCommand(t);
    case 'help':
      return t.say(HELP_TEXT);
    default:
      return t.say(UNKNOWN_CMD_TEXT);
  }
}

/** A text reply (column R): checks pending booking (decline with note), then active Host Cancel draft (cancel with note), then non-pending booking ("Already <status>"), then `/busy` review draft (task title). */
async function onReply(t: Turn, text: string, repliedTo: number, repliedToMarkup?: unknown) {
  const note = clean(text).trim();
  if (!note) return;
  const nowMs = Date.now();
  const row = await bookingByTgMessage(t.env.DB, repliedTo);
  if (row && row.status === 'pending') {
    if (note.length > NOTE_MAX) return t.say(TOO_LONG);
    return withClaim(t, row.public_id, (claimed) => decline(t, claimed, note, repliedTo, noteSent(claimed)));
  }

  let hcDraft: HostCancelDraftRow | null = null;
  try {
    hcDraft = await hostCancelDraftByMessage(t.env.DB, repliedTo);
  } catch (error) {
    console.error(`telegram host-cancel: draft read failed (${errorName(error)})`);
  }
  if (hcDraft) {
    if (hcDraft.claimed_at != null && hcDraft.claimed_at > nowMs - CLAIM_MS) {
      return t.say(BUSY);
    }
    if (hcDraft.expires_at <= nowMs) {
      await deleteHostCancelDraft(t.env.DB, repliedTo, hcDraft.booking_public_id, nowMs).catch(() => {});
      return t.say(HOST_CANCEL_EXPIRED_TEXT);
    }
    // Bind reply-to-cancel strictly to the visible `hcc:<pub>[:r<N>]` confirmation markup so failed/reordered edits
    // on a shared `/upcoming` message can NEVER cancel the wrong booking or email the wrong guest (DD-46).
    const ref = extractHostCancelRef(repliedToMarkup);
    if (
      !ref ||
      ref.publicId !== hcDraft.booking_public_id ||
      (ref.rev !== undefined && ref.rev !== hcDraft.expected_reschedule_count)
    ) {
      const target = await bookingByPublicId(t.env.DB, hcDraft.booking_public_id).catch(() => null);
      if (
        target &&
        target.status === 'confirmed' &&
        target.end_utc > nowMs &&
        target.reschedule_count === hcDraft.expected_reschedule_count
      ) {
        await t.tg.editHostCancelConfirm(t.env, repliedTo, target);
      } else {
        await deleteHostCancelDraft(t.env.DB, repliedTo, hcDraft.booking_public_id, nowMs).catch(() => {});
        if (hcDraft.source_view === 'upcoming') await redrawUpcoming(t, repliedTo, nowMs);
        else if (target) await syncCardStatus(t, target, repliedTo);
      }
      return t.say('Cancel prompt changed — check the booking shown above and reply again (or tap Confirm cancel).');
    }
    if (note.length > NOTE_MAX) return t.say(TOO_LONG);
    const claimed = await claimHostCancelDraft(
      t.env.DB,
      repliedTo,
      nowMs,
      ref.publicId,
      ref.rev ?? hcDraft.expected_reschedule_count,
    );
    if (!claimed) {
      const current = await bookingByPublicId(t.env.DB, ref.publicId);
      if (current && current.status !== 'confirmed') return t.say(already(current));
      return t.say(BUSY);
    }
    return executeHostCancel(t, claimed, note, repliedTo, true);
  }

  if (row) {
    return t.say(already(row));
  }

  let draft: BusyDraftRow | null = null;
  try {
    draft = await busyDraftByMessage(t.env.DB, repliedTo);
  } catch (error) {
    console.error(`telegram busy: draft read failed (${errorName(error)})`);
  }
  if (draft) {
    if (draft.step === 'saving' || draft.step === 'cancelling') return t.say(BUSY);
    if (draft.step === 'saved') return t.say('Already saved.');
    if (draft.step === 'cancelled') return t.say(HINT);
    if (draft.expires_at <= nowMs) return handleExpiredOrMissingPicker(t, repliedTo, nowMs, 'reply');
    if (draft.step === 'repeat' || draft.step === 'custom') {
      return t.say(BUSY_FINISH_REPEAT_HINT);
    }
    if (draft.step !== 'review') {
      return t.say(BUSY_FINISH_TIME_HINT);
    }
    // Bind reply-to-save to the exact rendered review {opId, rev} in reply_to_message.reply_markup so a delayed edit
    // or closed operation can never silently save a different time or recurrence than what the owner saw.
    const ref = extractBusyReviewRef(repliedToMarkup);
    if (!ref || ref.opId !== draft.op_id || ref.rev !== draft.revision) {
      await renderBusyReview(t, repliedTo, draft, nowMs);
      return t.say('Review card updated — check the current time above and reply again (or tap Save).');
    }
    const op = await busyPickerOpById(t.env.DB, draft.op_id);
    if (!op || op.status !== 'open' || op.expires_at <= nowMs) {
      return handleExpiredOrMissingPicker(t, repliedTo, nowMs, 'reply');
    }
    const titleRes = cleanBusyTitle(text);
    if (!titleRes.ok) return t.say(titleRes.message);
    const pendingRes = await busyBlockByDedupKey(t.env.DB, `picker:${repliedTo}`).catch(() => null);
    if (pendingRes?.status === 'cancelling') return t.say(BUSY);
    if (pendingRes?.status === 'creating' && pendingRes.title !== titleRes.title) {
      return t.say(`A save attempt for “${pendingRes.title}” is already pending. Tap Save to retry it, or Cancel.`);
    }
    const claimed = await claimBusyDraft(t.env.DB, repliedTo, nowMs, ref.rev);
    if (!claimed) {
      const current = await busyDraftByMessage(t.env.DB, repliedTo).catch(() => null);
      if (current?.step === 'saving' || current?.step === 'cancelling') return t.say(BUSY);
      if (current?.step === 'saved') return t.say('Already saved.');
      if (current?.step === 'repeat' || current?.step === 'custom') return t.say(BUSY_FINISH_REPEAT_HINT);
      if (current?.step === 'review' && current.op_id === draft.op_id && current.expires_at > nowMs && current.revision !== ref.rev) {
        await renderBusyReview(t, repliedTo, current, nowMs);
        return t.say('Review card updated — check the current time above and reply again (or tap Save).');
      }
      return handleExpiredOrMissingPicker(t, repliedTo, nowMs, 'reply');
    }
    if (claimed.end_utc <= nowMs || isReservationElapsed(claimed, nowMs)) {
      const existingPending = await busyBlockByDedupKey(t.env.DB, `picker:${repliedTo}`).catch(() => null);
      if (existingPending && existingPending.status === 'creating') {
        return saveBusyFromDraft(t, claimed, existingPending.title, repliedTo, 'reply');
      }
      await cancelClaimedBusyDraft(t.env.DB, repliedTo, claimed.claimed_at!);
      await closeBusyPickerOp(t.env.DB, draft.op_id, 'cancelled', nowMs).catch(() => {});
      await t.tg.editBusyClosed(t.env, repliedTo, BUSY_PASSED_TEXT);
      return t.say(BUSY_PASSED_TEXT);
    }
    return saveBusyFromDraft(t, claimed, titleRes.title, repliedTo, 'reply');
  }

  return handleExpiredOrMissingPicker(t, repliedTo, nowMs, 'reply');
}

export async function handleTelegram(request: Request, env: Env): Promise<Response> {
  // P2: before the body is read; DEV_MODE does not relax it.
  const owner = env.TELEGRAM_CHAT_ID;
  const given = request.headers.get('x-telegram-bot-api-secret-token') ?? '';
  if (!env.TELEGRAM_WEBHOOK_SECRET || !owner || !safeEqual(given, env.TELEGRAM_WEBHOOK_SECRET)) {
    return json({ error: 'forbidden' }, 403);
  }
  // P1, P3: anything that is not the owner's button press, text reply or slash command is answered 200 and ignored.
  const update = (await request.json().catch(() => null)) as Update | null;
  const isOwner = (from?: Ids, chat?: Ids) => String(from?.id) === owner && String(chat?.id) === owner;
  const tg = telegramFor(env, request);

  const cq = update?.callback_query;
  if (cq) {
    const pressed = messageId(cq.message?.message_id);
    if (pressed !== null && isOwner(cq.from, cq.message?.chat)) {
      const id = typeof cq.id === 'string' ? cq.id : '';
      const pressedText = typeof cq.message?.text === 'string' ? cq.message.text : '';
      await onButton(
        { env, request, tg, say: (text) => tg.answerCallback(env, id, text) },
        cq.data,
        pressed,
        id,
        pressedText,
        cq.message?.reply_markup,
      );
    }
    return ok();
  }
  const msg = update?.message;
  const own = messageId(msg?.message_id);
  if (msg && own !== null && typeof msg.text === 'string' && isOwner(msg.from, msg.chat)) {
    const turn: Turn = { env, request, tg, say: async (text) => (text ? tg.sendText(env, text, own) : undefined) };
    // A reply always takes the decline path, slash commands included (DD-31, Phase 2); only non-replies run commands.
    if (msg.reply_to_message == null) await onCommand(turn, msg.text, own);
    else {
      const repliedTo = messageId(msg.reply_to_message.message_id);
      if (repliedTo !== null) await onReply(turn, msg.text, repliedTo, msg.reply_to_message.reply_markup);
    }
  }
  return ok();
}
