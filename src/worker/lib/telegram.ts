// Host Telegram bot client: plain text only (no parse_mode and no entities), so guest text is never
// interpreted as markup. Every call goes through one Bot API transport: real fetch, or telegram.fake.ts in DEV_MODE.
import {
  CALL_LANGUAGES,
  DAILY_CAP_CHOICES,
  findCallType,
  HOST_TIME_ZONE,
  HOST_TIME_ZONE_LABEL,
  languageName,
  NOTICE_HOURS_CHOICES,
  type DailyCap,
  type NoticeHours,
} from '../../data/meet';
import { noticeText, replyWindowText } from '../../data/reply-window';
import { setTgMessageId, type BookingRow, type InviteLinkRow } from './db';
import { isDev, type Env } from './env';
import { parseExtraGuests } from './google-event';
import { devBotApi, recordOutbox } from './telegram.fake';
import { formatInZone, hostTimeToMs, MINUTE_MS } from './time';

/** One Bot API call: its `result`, or null when it failed. Never throws. */
export type BotApi = (env: Env, method: string, payload: Record<string, unknown>) => Promise<unknown>;

/** The states editStatus shows. */
export type ShownStatus = 'confirmed' | 'declined' | 'expired' | 'cancelled';

export interface Telegram {
  /** Sends the request message with Approve / Decline and stores its id; rejects with a plain Error on failure. */
  notifyNew(env: Env, booking: BookingRow): Promise<void>;
  /** Rewrites the request message with the final status line and keeps only the Calendar button. Best effort. */
  editStatus(env: Env, booking: BookingRow, status: ShownStatus, extra?: string): Promise<void>;
  /** Rewrites a still-pending request message after the guest rescheduled it, keeping Approve / Decline buttons. */
  editPending(env: Env, booking: BookingRow): Promise<void>;
  /** One plain message to the owner, optionally as a reply. Best effort. */
  sendText(env: Env, text: string, replyTo?: number): Promise<void>;
  /** Answers a button press, with a toast text or without. Best effort. */
  answerCallback(env: Env, callbackQueryId: string, text?: string): Promise<void>;
  /** Sends the /notice menu with the check mark on `current`, optionally as a reply. Best effort. */
  sendNoticeMenu(env: Env, current: NoticeHours, replyTo?: number): Promise<void>;
  /** Rewrites the /notice menu `messageId` with the check mark on `current`. Best effort. */
  editNoticeMenu(env: Env, messageId: number, current: NoticeHours): Promise<void>;
  /** Sends the /cap menu with the check mark on `current`, optionally as a reply. Best effort. */
  sendCapMenu(env: Env, current: DailyCap, replyTo?: number): Promise<void>;
  /** Rewrites the /cap menu `messageId` with the check mark on `current`. Best effort. */
  editCapMenu(env: Env, messageId: number, current: DailyCap): Promise<void>;
  /** Sends the /pause confirmation with an inline `Resume bookings` button. Best effort. */
  sendPausedNotice(env: Env, reason: string, replyTo?: number): Promise<void>;
  /** Rewrites the /pause message once resumed via the inline button, removing the button. Best effort. */
  editPauseResumed(env: Env, messageId: number): Promise<void>;
  /** Sends the plain-text host pre-call brief with Meet + Calendar buttons; rejects on API failure. */
  sendPreCallBrief(env: Env, booking: BookingRow, nowMs?: number): Promise<void>;
  /** Sends the immediate VIP auto-confirmed notice and stores its message_id for later replies/edits. */
  notifyVipConfirmed(env: Env, booking: BookingRow, label?: string): Promise<void>;
  /** Sends the active invite links list with per-link inline Revoke buttons. Best effort. */
  sendActiveLinks(env: Env, links: readonly InviteLinkRow[], siteUrl: string, replyTo?: number): Promise<void>;
  /** Redraws the `/links` message after a Revoke button press. Best effort. */
  editActiveLinks(env: Env, messageId: number, links: readonly InviteLinkRow[], siteUrl: string): Promise<void>;
}

const HOUR_MS = 60 * MINUTE_MS;

// Real transport: any failure returns null without propagating errors that could carry the bot token URL.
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

/** The slot in host time: day 'Tue 22 Dec', times '10:00–11:00'. */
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

function requestBlocks(b: BookingRow, heading?: string): string[] {
  const call = findCallType(b.type);
  if (!call) throw new Error(`unknown call type ${b.type}`);
  const slot = hostSlot(b);
  const g = partsIn(b.start_utc, b.guest_tz, { hour: 'numeric', minute: '2-digit', hour12: true });
  const city = b.guest_tz.slice(b.guest_tz.lastIndexOf('/') + 1).replace(/_/g, ' ');
  const extraGuests = parseExtraGuests(b.extra_guests_json, b.guest_email);
  const guest = [
    `${b.guest_name} · ${b.guest_email}`,
    ...(extraGuests.length ? [`Guests: ${extraGuests.join(', ')}`] : []),
    ...(b.link ? [b.link] : []),
    ...(CALL_LANGUAGES.length > 1 ? [`Language: ${languageName(b.language)}`] : []),
  ];
  return [
    heading ?? `New call request · ${call.name}, ${call.minutes} min`,
    `${slot.day} · ${slot.times} ${HOST_TIME_ZONE_LABEL}\n${g.hour}:${g.minute} ${g.dayPeriod} in ${city} for the guest`,
    guest.join('\n'),
    `“${b.topic}”`,
  ];
}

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

/** Plain-text pre-call brief sent shortly before a confirmed call. */
export function formatPreCallBrief(b: BookingRow, nowMs: number): string {
  const call = findCallType(b.type);
  if (!call) throw new Error(`unknown call type ${b.type}`);
  const slot = hostSlot(b);
  const mins = Math.max(1, Math.round((b.start_utc - nowMs) / MINUTE_MS));
  const langSuffix = CALL_LANGUAGES.length > 1 ? ` · Language: ${languageName(b.language)}` : '';
  const extraGuests = parseExtraGuests(b.extra_guests_json, b.guest_email);
  const header = [
    `Upcoming call in ~${mins} min · ${call.name} (${call.minutes} min)`,
    `${slot.times} ${HOST_TIME_ZONE_LABEL}${langSuffix}`,
    `${b.guest_name} · ${b.guest_email}`,
    ...(extraGuests.length ? [`Guests: ${extraGuests.join(', ')}`] : []),
    ...(b.link ? [b.link] : []),
  ].join('\n');
  return `${header}\n\n“${b.topic}”`;
}

function briefKeyboard(b: Pick<BookingRow, 'start_utc' | 'meet_url'>) {
  const calendar = calendarButton(b);
  const meetUrl = b.meet_url && /^https?:\/\//i.test(b.meet_url) ? b.meet_url : null;
  return {
    inline_keyboard: meetUrl ? [[{ text: 'Join Google Meet', url: meetUrl }], calendar] : [calendar],
  };
}

function noticeMenu(current: NoticeHours) {
  const buttons = NOTICE_HOURS_CHOICES.map((h) => ({ text: `${h === current ? '✓ ' : ''}${h}h`, callback_data: `n:${h}` }));
  return {
    text: `Booking notice is now ${noticeText(current)}. Pick a new value:`,
    reply_markup: { inline_keyboard: [buttons] },
  };
}

function capMenu(current: DailyCap) {
  const buttons = DAILY_CAP_CHOICES.map((c) => ({ text: `${c === current ? '✓ ' : ''}${c}`, callback_data: `c:${c}` }));
  return {
    text: `Daily cap is now ${capText(current)}. Pick a new value:`,
    reply_markup: { inline_keyboard: [buttons] },
  };
}

function pausedNotice(reason: string) {
  const text = reason ? `Bookings are now paused.\nMessage: ${reason}` : 'Bookings are now paused.';
  return {
    text,
    reply_markup: { inline_keyboard: [[{ text: 'Resume bookings', callback_data: 'p:0' }]] },
  };
}

const MAX_ACTIVE_LINKS_TEXT = 3900;
const MAX_CALLBACK_DATA = 64;

/** Formats active invite links and per-link inline Revoke buttons for `/links`. */
export function activeLinksMessage(links: readonly InviteLinkRow[], siteUrl: string) {
  if (links.length === 0) {
    return {
      text: 'No active invite links. Create one with /link <15|30|45|60> [vip].',
      reply_markup: { inline_keyboard: [] as Array<Array<{ text: string; callback_data: string }>> },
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
  return {
    text: lines.join('\n'),
    reply_markup: { inline_keyboard: keyboard },
  };
}

const NO_PREVIEW = { link_preview_options: { is_disabled: true } };
const replyParams = (replyTo?: number) =>
  replyTo === undefined ? {} : { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } };

function client(api: BotApi, ready: (env: Env) => boolean): Telegram {
  return {
    async notifyNew(env, b) {
      if (!ready(env)) return;
      const text = [...requestBlocks(b), expiryHint(b, Date.now())].join('\n\n');
      const sent = (await api(env, 'sendMessage', {
        chat_id: env.TELEGRAM_CHAT_ID,
        text,
        reply_markup: keyboard(b, true),
        ...NO_PREVIEW,
      })) as { message_id?: unknown } | null;
      const id = sent?.message_id;
      if (typeof id !== 'number' || !Number.isSafeInteger(id)) throw new Error('Telegram sendMessage failed');
      await setTgMessageId(env.DB, b.id, id);
    },
    async editStatus(env, b, status, extra) {
      if (!ready(env) || b.tg_message_id == null) return;
      const last = [STATUS_LINE[status](b), ...(extra ? [extra] : [])].join('\n');
      await api(env, 'editMessageText', {
        chat_id: env.TELEGRAM_CHAT_ID,
        message_id: b.tg_message_id,
        text: [...requestBlocks(b), last].join('\n\n'),
        reply_markup: keyboard(b, false),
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
    async sendText(env, text, replyTo) {
      if (!ready(env)) return;
      await api(env, 'sendMessage', { chat_id: env.TELEGRAM_CHAT_ID, text, ...NO_PREVIEW, ...replyParams(replyTo) });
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
      const sent = (await api(env, 'sendMessage', {
        chat_id: env.TELEGRAM_CHAT_ID,
        text: formatPreCallBrief(b, nowMs),
        reply_markup: briefKeyboard(b),
        ...NO_PREVIEW,
        ...replyParams(b.tg_message_id ?? undefined),
      })) as { message_id?: unknown } | null;
      const id = sent?.message_id;
      if (typeof id !== 'number' || !Number.isSafeInteger(id)) throw new Error('Telegram sendMessage failed');
    },
    async notifyVipConfirmed(env, b, label) {
      if (!ready(env)) return;
      const call = findCallType(b.type);
      if (!call) throw new Error(`unknown call type ${b.type}`);
      const shownLabel = label?.trim() || call.name;
      const heading = `VIP call booked & confirmed · ${shownLabel}, ${call.minutes} min`;
      const footer = `Confirmed automatically via VIP link. Invite with Meet link sent to ${b.guest_email}.`;
      const text = [...requestBlocks(b, heading), footer].join('\n\n');
      const sent = (await api(env, 'sendMessage', {
        chat_id: env.TELEGRAM_CHAT_ID,
        text,
        reply_markup: briefKeyboard(b),
        ...NO_PREVIEW,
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
  };
}

const real = client(botApi, (env) => Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID));

/** The real client: for paths without a request (the cron); request paths use telegramFor. */
export const { notifyNew, editStatus, editPending, sendText, sendPreCallBrief } = real;

const devClient = client(devBotApi, (env) => Boolean(env.TELEGRAM_CHAT_ID));

/** The DEV_MODE client, same signatures as the real one. */
export const devTelegram: Telegram = {
  ...devClient,
  async notifyNew(env, booking) {
    console.log(`[dev telegram] new request ${booking.public_id}`);
    await recordOutbox(env, 'telegram.new', { publicId: booking.public_id });
    await devClient.notifyNew(env, booking);
  },
};

/** The DEV_MODE fake on localhost, else the real client; same shape as googleFor. */
export function telegramFor(env: Env, request: Request): Telegram {
  return isDev(env, request) ? devTelegram : real;
}
