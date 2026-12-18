// POST /api/telegram: the owner's Telegram bot webhook. Verifies the secret header in constant time,
// accepts updates from the owner's private chat only, handles booking decisions (`a:`/`d:` & reply-to-decline),
// and owner slash commands (`/status`, `/notice`, `/cap`, `/pause`, `/resume`, `/off`, `/hours`, `/clear`,
// `/troubleshoot`, `/slots`, `/link`, `/links`, `/help`). Plain text only (no parse_mode).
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
  isDailyCap,
  isInviteCallMinutes,
  isNoticeHours,
  NOTICE_HOURS_CHOICES,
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
  activeRowsBetween,
  bookingByPublicId,
  bookingByTgMessage,
  claimDecision,
  createInviteLink,
  finishDecision,
  inviteLinkByCode,
  listActiveInviteLinks,
  releaseDecision,
  revokeInviteLinkByCode,
  upcomingBookingCounts,
  type BookingRow,
} from '../lib/db';
import { isDev, json, type Env } from '../lib/env';
import { GoogleError, googleFor, type ManageUrls } from '../lib/google';
import { declinedEmail, MailError, sendMail } from '../lib/mail';
import { sendMail as sendDevMail } from '../lib/mail.fake';
import { clean, errorName, manageToken, manageUrlsFor, randomId, resolveManageSecret, safeEqual, sha256Hex } from '../lib/security';
import {
  clearDateOverride,
  getDateOverrides,
  getHostSettings,
  getNoticeHours,
  setBookingsPaused,
  setDailyCap,
  setDateHours,
  setDateOff,
  setNoticeHours,
} from '../lib/settings';
import { explainDaySlots, type SlotExplanation } from '../lib/slots';
import { capText, formatHostDayLabel, hostSlot, telegramFor, type Telegram } from '../lib/telegram';
import { DAY_MS, formatInZone, isRealDate, MINUTE_MS, zoneGmtLabel } from '../lib/time';
import { hostDate, hostDayBounds, openSlots, type CallMinutes } from './slots';

const NOTE_MAX = 1000;
const MAX_WINDOWS_PER_DAY = 12;
const MAX_TELEGRAM_TEXT = 4000;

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

const CMD_RE = /^\/([a-z]+)(?:@\w+)?(?:\s+([\s\S]+))?$/i;
const NOTICE_ARG_RE = /^(\d+)\s*h?$/i;
const INT_ARG_RE = /^([1-9]\d*)$/;
const WINDOW_RE = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/;

const NOTICE_HINT = 'Pick 1, 6, 12 or 24 hours, for example /notice 6.';
const CAP_HINT = `Pick a daily cap from ${DAILY_CAP_CHOICES[0]} to ${DAILY_CAP_CHOICES[DAILY_CAP_CHOICES.length - 1]}, for example /cap 3.`;
const CALL_TYPE_LIST = CALL_TYPES.map((c) => c.minutes).join('|');
const SLOTS_HINT = `Use /slots [${CALL_TYPE_LIST}] [1..30], for example /slots ${CALL_TYPES[CALL_TYPES.length - 1].minutes} 5.`;
const LINK_HINT = 'Use /link <15|30|45|60> [vip], for example /link 30 or /link 60 vip.';
const PAUSE_TOO_LONG = `Pause message must be at most ${PAUSE_MESSAGE_MAX} characters.`;
const INVITE_CODE_BYTES = 16;
const ACTIVE_LINKS_LIMIT = 20;
const REVOKE_CB_RE = /^rev:([A-Za-z0-9_-]{1,60})$/;

const noticeSet = (hours: NoticeHours) =>
  `Booking notice is now ${noticeText(hours)}. It applies to new bookings; requests already waiting keep their time.`;

const HELP_TEXT = [
  'Available commands:',
  '/status — Current settings, overrides and upcoming calls',
  '/notice [1|6|12|24] — Set minimum booking notice (hours)',
  '/cap [1..6] — Set max calls per day',
  '/pause [reason] — Pause new bookings',
  '/resume — Reopen bookings',
  '/off YYYY-MM-DD — Mark a date as off',
  '/hours YYYY-MM-DD HH:MM-HH:MM[,...] — Set custom hours for a date',
  '/clear YYYY-MM-DD — Remove a date override',
  `/troubleshoot [YYYY-MM-DD] [${CALL_TYPE_LIST}] — Explain why slots are free or blocked`,
  `/slots [${CALL_TYPE_LIST}] [days] — List open times to copy and share`,
  '/link <15|30|45|60> [vip] — Create a single-use invite link (14 days)',
  '/links — List active invite links with Revoke buttons',
  '/help — Show this help',
  '',
  'Tip: Reply directly to any call request message to decline it with a note.',
].join('\n');

type Ids = { id?: unknown };
type Update = {
  callback_query?: { id?: unknown; from?: Ids; data?: unknown; message?: { message_id?: unknown; chat?: Ids } };
  message?: { message_id?: unknown; from?: Ids; chat?: Ids; text?: unknown; reply_to_message?: { message_id?: unknown } };
};

type Turn = { env: Env; request: Request; tg: Telegram; say: (text?: string) => Promise<void> };

const ok = () => json({ ok: true });
const messageId = (value: unknown) => (typeof value === 'number' && Number.isSafeInteger(value) ? value : null);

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

/** Pure parser for `/hours YYYY-MM-DD HH:MM-HH:MM[,HH:MM-HH:MM]`. */
export function parseHoursArg(
  arg: string | undefined,
  today: string,
  horizonEnd: string,
): { ok: true; date: string; windows: TimeWindow[] } | { ok: false; message: string } {
  const usage = `Use /hours YYYY-MM-DD HH:MM-HH:MM[,HH:MM-HH:MM], for example /hours ${today} 10:00-12:00,14:00-16:00.`;
  if (!arg) return { ok: false, message: usage };
  const split = /^(\S+)\s+([\s\S]+)$/.exec(arg.trim());
  if (!split) return { ok: false, message: usage };
  const [, date, rawSpec] = split;
  if (!isRealDate(date)) return { ok: false, message: usage };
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
}): string {
  const { date, type, bookedCount, dailyCap, paused, pauseMessage, override, explanations } = input;
  const lines: string[] = [`${formatHostDayLabel(date)} (${type} min) · Daily cap: ${bookedCount}/${dailyCap}`];
  if (paused && pauseMessage) lines.push(`Pause message: ${pauseMessage}`);
  if (override?.mode === 'custom') lines.push(`Hours: ${formatWindowsList(override.windows)}`);

  const refWindows = override?.mode === 'custom' ? override.windows : DEFAULT_OPEN_WINDOWS;
  const minStart = Math.min(...refWindows.map((w) => w.startMin));
  const maxEnd = Math.max(...refWindows.map((w) => w.endMin));
  const lastTick = Math.max(minStart, maxEnd - type);

  const visible = explanations.filter((e) => e.startMin >= minStart && e.startMin <= lastTick);
  if (visible.length === 0) return lines.join('\n');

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

async function refusal(db: D1Database, publicId: string): Promise<string | undefined> {
  const row = await bookingByPublicId(db, publicId);
  if (!row) return undefined;
  return row.status === 'pending' ? BUSY : already(row);
}

async function withClaim(t: Turn, publicId: string, decide: (row: BookingRow) => Promise<void>) {
  const claimed = await claimDecision(t.env.DB, publicId, Date.now());
  if (!claimed) return t.say(await refusal(t.env.DB, publicId));
  try {
    await decide(claimed);
  } finally {
    await releaseDecision(t.env.DB, claimed);
  }
}

async function approve(t: Turn, row: BookingRow, pressed: number) {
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
  const takeBack = () => google.deleteEvent(t.env, event.eventId).catch(report(row, 'event delete'));
  const done = await finishDecision(
    t.env.DB,
    row,
    { status: 'confirmed', gcal_event_id: event.eventId, meet_url: event.meetUrl, decline_note: null },
    Date.now(),
  ).catch(async (error: unknown) => {
    const held = await bookingByPublicId(t.env.DB, row.public_id).then(
      (now) => now?.gcal_event_id === event.eventId,
      () => true,
    );
    if (!held) await takeBack();
    throw error;
  });
  if (!done) {
    await takeBack();
    return t.say(await refusal(t.env.DB, row.public_id));
  }
  await t.tg.editStatus(t.env, { ...done, tg_message_id: pressed }, 'confirmed');
  return t.say();
}

async function decline(t: Turn, row: BookingRow, note: string | null, edited: number, doneText?: string) {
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
  if (!done) return t.say(await refusal(t.env.DB, row.public_id));
  await t.tg.editStatus(t.env, { ...done, tg_message_id: edited }, 'declined');
  return t.say(doneText);
}

async function onButton(t: Turn, data: unknown, pressed: number) {
  const notice = NOTICE_HOURS_CHOICES.find((h) => data === `n:${h}`);
  if (notice !== undefined) return onNoticeButton(t, notice, pressed);
  const cap = DAILY_CAP_CHOICES.find((c) => data === `c:${c}`);
  if (cap !== undefined) return onCapButton(t, cap, pressed);
  if (data === 'p:0') return onResumeButton(t, pressed);
  const revokeMatch = typeof data === 'string' ? REVOKE_CB_RE.exec(data) : null;
  if (revokeMatch) return onRevokeLinkButton(t, revokeMatch[1], pressed);
  const match = typeof data === 'string' ? /^([ad]):(.+)$/.exec(data) : null;
  if (!match) return t.say();
  const [, action, publicId] = match;
  await withClaim(t, publicId, (row) => (action === 'a' ? approve(t, row, pressed) : decline(t, row, null, pressed)));
}

async function onNoticeButton(t: Turn, hours: NoticeHours, pressed: number) {
  const already = hours === (await getNoticeHours(t.env.DB));
  if (!already) await setNoticeHours(t.env.DB, hours, Date.now());
  await t.tg.editNoticeMenu(t.env, pressed, hours);
  return t.say(already ? `Already ${noticeText(hours)}` : `Notice: ${noticeText(hours)}`);
}

async function onCapButton(t: Turn, cap: DailyCap, pressed: number) {
  const current = (await getHostSettings(t.env.DB)).dailyCap;
  const already = cap === current;
  if (!already) await setDailyCap(t.env.DB, cap, Date.now());
  await t.tg.editCapMenu(t.env, pressed, cap);
  return t.say(already ? `Already ${capText(cap)}` : `Daily cap: ${capText(cap)}`);
}

async function onResumeButton(t: Turn, pressed: number) {
  const settings = await getHostSettings(t.env.DB);
  const alreadyOpen = !settings.paused;
  if (!alreadyOpen) await setBookingsPaused(t.env.DB, false, '', Date.now());
  await t.tg.editPauseResumed(t.env, pressed);
  return t.say(alreadyOpen ? 'Already open' : 'Bookings resumed');
}

async function onRevokeLinkButton(t: Turn, code: string, pressed: number) {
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
  await t.tg.editActiveLinks(t.env, pressed, remaining, t.env.SITE_URL);
  return t.say(toast);
}

/** Pure parser for `/link <15|30|45|60> [vip]`. */
export function parseLinkArg(
  arg: string | undefined,
): { ok: true; type: InviteCallMinutes; vip: boolean } | { ok: false; message: string } {
  if (!arg) return { ok: false, message: LINK_HINT };
  const tokens = arg.trim().split(/\s+/);
  if (tokens.length < 1 || tokens.length > 2) return { ok: false, message: LINK_HINT };
  if (!/^[1-9]\d*$/.test(tokens[0])) return { ok: false, message: LINK_HINT };
  const parsedType = Number(tokens[0]);
  if (!isInviteCallMinutes(parsedType)) return { ok: false, message: LINK_HINT };
  let vip = false;
  if (tokens.length === 2) {
    if (tokens[1].toLowerCase() !== 'vip') return { ok: false, message: LINK_HINT };
    vip = true;
  }
  return { ok: true, type: parsedType, vip };
}

async function handleLinkCommand(t: Turn, arg: string | undefined) {
  const parsed = parseLinkArg(arg);
  if (!parsed.ok) return t.say(parsed.message);
  const nowMs = Date.now();
  const expiresAt = nowMs + INVITE_DEFAULT_TTL_MS;
  const code = randomId(INVITE_CODE_BYTES);
  const label = defaultInviteLabel(parsed.type, parsed.vip);
  const created = await createInviteLink(t.env.DB, {
    code,
    type: parsed.type,
    label,
    autoApprove: parsed.vip,
    ignoreNotice: parsed.vip,
    createdAt: nowMs,
    expiresAt,
  });
  const url = `${t.env.SITE_URL.replace(/\/$/, '')}/invite?code=${created.code}`;
  const expDay = formatHostDayLabel(hostDate(created.expires_at));
  const heading = parsed.vip
    ? `Created single-use VIP link · ${created.label} (${created.type} min)`
    : `Created single-use link · ${created.label} (${created.type} min)`;
  const meta = parsed.vip
    ? `Auto-approve: Yes · Ignores booking notice · Expires: ${expDay} (${INVITE_DEFAULT_TTL_DAYS} days)`
    : `Approval: Manual · Expires: ${expDay} (${INVITE_DEFAULT_TTL_DAYS} days)`;
  return t.say([heading, meta, '', url].join('\n'));
}

async function handleLinksCommand(t: Turn, own: number) {
  const links = await listActiveInviteLinks(t.env.DB, Date.now(), ACTIVE_LINKS_LIMIT);
  if (links.length === 0) {
    return t.say('No active invite links. Create one with /link <15|30|45|60> [vip].');
  }
  return t.tg.sendActiveLinks(t.env, links, t.env.SITE_URL, own);
}

async function handleStatusCommand(t: Turn) {
  const nowMs = Date.now();
  const today = hostDate(nowMs);
  const horizonEnd = hostDate(nowMs + HORIZON_MS);
  const [settings, overrides, counts] = await Promise.all([
    getHostSettings(t.env.DB),
    getDateOverrides(t.env.DB, today, horizonEnd),
    upcomingBookingCounts(t.env.DB, nowMs),
  ]);
  const statusLine = settings.paused
    ? settings.pauseMessage
      ? `Booking status: Paused — ${settings.pauseMessage}`
      : 'Booking status: Paused'
    : 'Booking status: Open';
  const lines = [
    statusLine,
    `Notice: ${noticeText(settings.noticeHours)}`,
    `Daily cap: ${capText(settings.dailyCap)}`,
    `Upcoming: ${counts.pending} pending · ${counts.confirmed} confirmed`,
  ];
  const entries = Object.entries(overrides).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) {
    lines.push('Date overrides (next 30 days): none');
  } else {
    lines.push('Date overrides (next 30 days):');
    let len = lines.join('\n').length;
    let remaining = entries.length;
    for (const [date, ov] of entries) {
      const entryLine = `- ${date}: ${ov.mode === 'off' ? 'Off' : formatWindowsList(ov.windows)}`;
      if (len + entryLine.length + 1 > MAX_TELEGRAM_TEXT - 32) {
        lines.push(`… (${remaining} more)`);
        break;
      }
      lines.push(entryLine);
      len += entryLine.length + 1;
      remaining -= 1;
    }
  }
  return t.say(lines.join('\n'));
}

async function handlePauseCommand(t: Turn, arg: string | undefined, own: number) {
  const reason = arg ? clean(arg).replace(/\s+/g, ' ').trim() : '';
  if (reason.length > PAUSE_MESSAGE_MAX) return t.say(PAUSE_TOO_LONG);
  await setBookingsPaused(t.env.DB, true, reason, Date.now());
  return t.tg.sendPausedNotice(t.env, reason, own);
}

async function handleResumeCommand(t: Turn) {
  const settings = await getHostSettings(t.env.DB);
  if (!settings.paused) return t.say('Bookings are already open.');
  await setBookingsPaused(t.env.DB, false, '', Date.now());
  return t.say('Bookings are open again.');
}

async function handleCapCommand(t: Turn, arg: string | undefined, own: number) {
  if (arg === undefined) {
    const settings = await getHostSettings(t.env.DB);
    return t.tg.sendCapMenu(t.env, settings.dailyCap, own);
  }
  const m = INT_ARG_RE.exec(arg);
  const cap = m ? Number(m[1]) : NaN;
  if (!isDailyCap(cap)) return t.say(CAP_HINT);
  await setDailyCap(t.env.DB, cap, Date.now());
  return t.say(`Daily cap is now ${capText(cap)}. It applies to new bookings.`);
}

async function handleOffCommand(t: Turn, arg: string | undefined) {
  const nowMs = Date.now();
  const today = hostDate(nowMs);
  const horizonEnd = hostDate(nowMs + HORIZON_MS);
  if (!arg || !isRealDate(arg)) return t.say(`Use /off YYYY-MM-DD, for example /off ${today}.`);
  if (arg < today || arg > horizonEnd) {
    return t.say(`Date must be between ${today} and ${horizonEnd} (${HOST_TIME_ZONE_LABEL} time).`);
  }
  await setDateOff(t.env.DB, arg, nowMs);
  return t.say(`Marked ${formatHostDayLabel(arg)} (${arg}) as off. Existing bookings are unchanged.`);
}

async function handleHoursCommand(t: Turn, arg: string | undefined) {
  const nowMs = Date.now();
  const today = hostDate(nowMs);
  const horizonEnd = hostDate(nowMs + HORIZON_MS);
  const parsed = parseHoursArg(arg, today, horizonEnd);
  if (!parsed.ok) return t.say(parsed.message);
  await setDateHours(t.env.DB, parsed.date, parsed.windows, nowMs);
  return t.say(
    `Set custom hours for ${formatHostDayLabel(parsed.date)} (${parsed.date}): ${formatWindowsList(parsed.windows)} ${HOST_TIME_ZONE_LABEL}.`,
  );
}

async function handleClearCommand(t: Turn, arg: string | undefined) {
  const today = hostDate(Date.now());
  if (!arg || !isRealDate(arg)) return t.say(`Use /clear YYYY-MM-DD, for example /clear ${today}.`);
  const deleted = await clearDateOverride(t.env.DB, arg);
  if (!deleted) return t.say(`No override was set for ${formatHostDayLabel(arg)} (${arg}).`);
  return t.say(`Cleared override for ${formatHostDayLabel(arg)} (${arg}). Default hours apply again.`);
}

async function handleTroubleshootCommand(t: Turn, arg: string | undefined) {
  const nowMs = Date.now();
  const settings = await getHostSettings(t.env.DB);
  const defaultDate = hostDate(nowMs + settings.noticeHours * 60 * MINUTE_MS);
  const usage = `Use /troubleshoot [YYYY-MM-DD] [${CALL_TYPE_LIST}], for example /troubleshoot ${defaultDate} ${CALL_TYPES[CALL_TYPES.length - 1].minutes}.`;

  let date = defaultDate;
  let type: CallMinutes = CALL_TYPES[0].minutes;
  if (arg) {
    const tokens = arg.split(/\s+/);
    if (tokens.length === 1) {
      const asType = CALL_TYPES.find((c) => String(c.minutes) === tokens[0])?.minutes;
      if (asType) type = asType;
      else if (isRealDate(tokens[0])) date = tokens[0];
      else return t.say(usage);
    } else if (tokens.length === 2) {
      const asType = CALL_TYPES.find((c) => String(c.minutes) === tokens[1])?.minutes;
      if (!isRealDate(tokens[0]) || !asType) return t.say(usage);
      date = tokens[0];
      type = asType;
    } else {
      return t.say(usage);
    }
  }

  const bounds = hostDayBounds(date);
  const fetchStart = bounds.start - BUFFER_MS;
  const fetchEnd = bounds.end + BUFFER_MS;
  let busy: Array<{ start: number; end: number }>;
  try {
    busy = await googleFor(t.env, t.request).getBusy(t.env, fetchStart, fetchEnd);
  } catch (error) {
    if (!(error instanceof GoogleError)) throw error;
    console.error(`telegram troubleshoot: freeBusy failed (${errorName(error)})`);
    return t.say(GOOGLE_ERROR);
  }
  const [dateOverrides, rows] = await Promise.all([
    getDateOverrides(t.env.DB, date, date),
    activeRowsBetween(t.env.DB, fetchStart, fetchEnd),
  ]);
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
  return t.say(
    formatTroubleshootReport({
      date,
      type,
      bookedCount,
      dailyCap: settings.dailyCap,
      paused: settings.paused,
      pauseMessage: settings.pauseMessage,
      override: dateOverrides[date],
      explanations,
    }),
  );
}

async function handleSlotsCommand(t: Turn, arg: string | undefined) {
  let type: CallMinutes = CALL_TYPES[0].minutes;
  let days = 7;
  if (arg) {
    const tokens = arg.split(/\s+/);
    if (tokens.length > 2) return t.say(SLOTS_HINT);
    const asType = CALL_TYPES.find((c) => String(c.minutes) === tokens[0])?.minutes;
    if (!asType) return t.say(SLOTS_HINT);
    type = asType;
    if (tokens.length === 2) {
      if (!INT_ARG_RE.test(tokens[1])) return t.say(SLOTS_HINT);
      const parsedDays = Number(tokens[1]);
      if (parsedDays < 1 || parsedDays > 30) return t.say(SLOTS_HINT);
      days = parsedDays;
    }
  }

  const settings = await getHostSettings(t.env.DB);
  if (settings.paused) {
    const msg = settings.pauseMessage
      ? `Bookings are currently paused (${settings.pauseMessage}). Use /resume to reopen.`
      : 'Bookings are currently paused. Use /resume to reopen.';
    return t.say(msg);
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
    return t.say(GOOGLE_ERROR);
  }
  return t.say(formatSlotsReport(slots, type, days, t.env.SITE_URL));
}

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
      return t.say(noticeSet(hours));
    }
    case 'status':
      return handleStatusCommand(t);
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
      return handleLinksCommand(t, own);
    case 'help':
      return t.say(HELP_TEXT);
    default:
      return;
  }
}

async function onReply(t: Turn, text: string, repliedTo: number) {
  const note = clean(text).trim();
  if (!note) return;
  const row = await bookingByTgMessage(t.env.DB, repliedTo);
  if (!row) return t.say(HINT);
  if (row.status !== 'pending') return t.say(already(row));
  if (note.length > NOTE_MAX) return t.say(TOO_LONG);
  await withClaim(t, row.public_id, (claimed) => decline(t, claimed, note, repliedTo, noteSent(claimed)));
}

export async function handleTelegram(request: Request, env: Env): Promise<Response> {
  const owner = env.TELEGRAM_CHAT_ID;
  const given = request.headers.get('x-telegram-bot-api-secret-token') ?? '';
  if (!env.TELEGRAM_WEBHOOK_SECRET || !owner || !safeEqual(given, env.TELEGRAM_WEBHOOK_SECRET)) {
    return json({ error: 'forbidden' }, 403);
  }
  const update = (await request.json().catch(() => null)) as Update | null;
  const isOwner = (from?: Ids, chat?: Ids) => String(from?.id) === owner && String(chat?.id) === owner;
  const tg = telegramFor(env, request);

  const cq = update?.callback_query;
  if (cq) {
    const pressed = messageId(cq.message?.message_id);
    if (pressed !== null && isOwner(cq.from, cq.message?.chat)) {
      const id = typeof cq.id === 'string' ? cq.id : '';
      await onButton({ env, request, tg, say: (text) => tg.answerCallback(env, id, text) }, cq.data, pressed);
    }
    return ok();
  }
  const msg = update?.message;
  const own = messageId(msg?.message_id);
  if (msg && own !== null && typeof msg.text === 'string' && isOwner(msg.from, msg.chat)) {
    const turn: Turn = { env, request, tg, say: async (text) => (text ? tg.sendText(env, text, own) : undefined) };
    // A reply always takes the decline path, slash commands included; only non-replies run commands.
    if (msg.reply_to_message == null) await onCommand(turn, msg.text, own);
    else {
      const repliedTo = messageId(msg.reply_to_message.message_id);
      if (repliedTo !== null) await onReply(turn, msg.text, repliedTo);
    }
  }
  return ok();
}
