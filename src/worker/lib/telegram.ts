// The owner's Telegram bot (spec §2 items 5–7, §4, §5.1; DD-04, DD-11, DD-18, DD-31; C11; L6 READINESS P9–P12, Copy).
// Plain text only: no parse_mode and no entities, so guest text is never read as markup. Every call goes through one
// Bot API transport: the real one below, or telegram.fake.ts (dev_outbox) in DEV_MODE (C5).
import {
  CALL_LANGUAGES,
  CALL_TYPES,
  HOST_TIME_ZONE,
  HOST_TIME_ZONE_LABEL,
  languageName,
  NOTICE_HOURS_CHOICES,
  type NoticeHours,
} from '../../data/meet';
import { noticeText, replyWindowText } from '../../data/reply-window';
import { setTgMessageId, type BookingRow } from './db';
import { isDev, type Env } from './env';
import { devBotApi, recordOutbox } from './telegram.fake';
import { formatInZone, MINUTE_MS } from './time';

/** One Bot API call: its `result`, or null when it failed. Never throws. */
export type BotApi = (env: Env, method: string, payload: Record<string, unknown>) => Promise<unknown>;

/** The states editStatus shows (confirmed and declined from the webhook, expired and cancelled from L7). */
export type ShownStatus = 'confirmed' | 'declined' | 'expired' | 'cancelled';

export interface Telegram {
  /** Sends the request message with Approve / Decline and stores its id; rejects with a plain Error (no token in it)
   * when a configured send fails, leaving tg_message_id NULL for the cron's retry (P11). */
  notifyNew(env: Env, booking: BookingRow): Promise<void>;
  /** Rewrites the request message `booking.tg_message_id` with the status line (and `extra` as one more line) and
   * keeps only the Calendar button. Best effort. */
  editStatus(env: Env, booking: BookingRow, status: ShownStatus, extra?: string): Promise<void>;
  /** One plain message to the owner, optionally as a reply. Best effort. */
  sendText(env: Env, text: string, replyTo?: number): Promise<void>;
  /** Answers a button press, with a toast text or without. Best effort. */
  answerCallback(env: Env, callbackQueryId: string, text?: string): Promise<void>;
  /** Sends the /notice menu with the check mark on `current`, optionally as a reply (DD-31). Best effort. */
  sendNoticeMenu(env: Env, current: NoticeHours, replyTo?: number): Promise<void>;
  /** Rewrites the /notice menu `messageId` with the check mark on `current` (DD-31). Best effort. */
  editNoticeMenu(env: Env, messageId: number, current: NoticeHours): Promise<void>;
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

// Design 08 blocks above the last one: type, slot (host and guest time), guest, topic. Values verbatim (P10).
function requestBlocks(b: BookingRow): string[] {
  const call = CALL_TYPES.find((t) => t.minutes === b.type);
  if (!call) throw new Error(`unknown call type ${b.type}`);
  const slot = hostSlot(b);
  const g = partsIn(b.start_utc, b.guest_tz, { hour: 'numeric', minute: '2-digit', hour12: true });
  const city = b.guest_tz.slice(b.guest_tz.lastIndexOf('/') + 1).replace(/_/g, ' ');
  const guest = [
    `${b.guest_name} · ${b.guest_email}`,
    ...(b.link ? [b.link] : []),
    ...(CALL_LANGUAGES.length > 1 ? [`Language: ${languageName(b.language)}`] : []),
  ];
  return [
    `New call request · ${call.name}, ${call.minutes} min`,
    `${slot.day} · ${slot.times} ${HOST_TIME_ZONE_LABEL}\n${g.hour}:${g.minute} ${g.dayPeriod} in ${city} for the guest`,
    guest.join('\n'),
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

// Row 1 Approve / Decline while pending; row 2 the host day in Google Calendar (month and day unpadded), kept after.
function keyboard(b: BookingRow, pending: boolean) {
  const day = formatInZone(b.start_utc, HOST_TIME_ZONE).slice(0, 10).split('-').map(Number).join('/');
  const calendar = [{ text: 'Open that day in Google Calendar', url: `https://calendar.google.com/calendar/r/day/${day}` }];
  const decide = [
    { text: 'Approve', callback_data: `a:${b.public_id}` },
    { text: 'Decline', callback_data: `d:${b.public_id}` },
  ];
  return { inline_keyboard: pending ? [decide, calendar] : [calendar] };
}

// The /notice menu (DD-31): the current notice and one row of four buttons; the current one starts with a check mark.
function noticeMenu(current: NoticeHours) {
  const buttons = NOTICE_HOURS_CHOICES.map((h) => ({ text: `${h === current ? '✓ ' : ''}${h}h`, callback_data: `n:${h}` }));
  return {
    text: `Booking notice is now ${noticeText(current)}. Pick a new value:`,
    reply_markup: { inline_keyboard: [buttons] },
  };
}

const NO_PREVIEW = { link_preview_options: { is_disabled: true } };
const replyParams = (replyTo?: number) =>
  replyTo === undefined ? {} : { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } };

// The C11 functions over one transport; `ready` false → every call returns without a call, error or log (P11).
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
  };
}

const real = client(botApi, (env) => Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID));

/** The real client (C11): for paths without a request (the cron); request paths use telegramFor. */
export const { notifyNew, editStatus, sendText } = real;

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
