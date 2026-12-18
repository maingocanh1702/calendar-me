// POST /api/telegram: the owner's Telegram bot webhook. Verifies the secret header in constant time,
// accepts updates from the owner's private chat only, handles `a:`/`d:`/`n:` callbacks, reply-to-decline notes,
// and the `/notice` command. Decisions run under a D1 claim lease so each request creates at most one event or email.
import { isNoticeHours, NOTICE_HOURS_CHOICES, type NoticeHours } from '../../data/meet';
import { noticeText } from '../../data/reply-window';
import { bookingByPublicId, bookingByTgMessage, claimDecision, finishDecision, releaseDecision, type BookingRow } from '../lib/db';
import { isDev, json, type Env } from '../lib/env';
import { GoogleError, googleFor } from '../lib/google';
import { declinedEmail, MailError, sendMail } from '../lib/mail';
import { sendMail as sendDevMail } from '../lib/mail.fake';
import { clean, errorName } from '../lib/security';
import { getNoticeHours, setNoticeHours } from '../lib/settings';
import { hostSlot, telegramFor, type Telegram } from '../lib/telegram';

const NOTE_MAX = 1000; // spec §5.1 "reply ≤ 1000 chars", counted as JS length like L4's topic limit (P7)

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

// /notice (DD-31; lane L12 copy): the command, maybe addressed to the bot, with an optional argument like `6` or `6h`.
const NOTICE_RE = /^\/notice(@\w+)?(\s+(.+))?$/i;
const NOTICE_ARG_RE = /^(\d+)\s*h?$/i;
const NOTICE_HINT = 'Pick 1, 6, 12 or 24 hours, for example /notice 6.';
const noticeSet = (hours: NoticeHours) =>
  `Booking notice is now ${noticeText(hours)}. It applies to new bookings; requests already waiting keep their time.`;

// The parts of a Telegram Update read here; any of them may be missing or of another type.
type Ids = { id?: unknown };
type Update = {
  callback_query?: { id?: unknown; from?: Ids; data?: unknown; message?: { message_id?: unknown; chat?: Ids } };
  message?: { message_id?: unknown; from?: Ids; chat?: Ids; text?: unknown; reply_to_message?: { message_id?: unknown } };
};

/** One owner action: `say` answers it (a toast on the pressed button, or a reply to the owner's message). */
type Turn = { env: Env; request: Request; tg: Telegram; say: (text?: string) => Promise<void> };

// Constant-time string comparison.
function safeEqual(a: string, b: string) {
  const enc = new TextEncoder();
  const x = enc.encode(a), y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

const ok = () => json({ ok: true });
const messageId = (value: unknown) => (typeof value === 'number' && Number.isSafeInteger(value) ? value : null);

// Logged: the public id and the error class only, never guest fields, tokens or GoogleError text (P12).
const report = (row: BookingRow, what: string) => (error: unknown) =>
  console.error(`telegram ${row.public_id}: ${what} failed (${errorName(error)})`);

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

/** Approve (S1): a fresh busy check of the slot over every calendar, nothing excluded (P5), then the event. */
async function approve(t: Turn, row: BookingRow, pressed: number) {
  const google = googleFor(t.env, t.request);
  let event: { eventId: string; meetUrl: string | null };
  try {
    const busy = await google.getBusy(t.env, row.start_utc, row.end_utc);
    if (busy.some((b) => b.start < row.end_utc && b.end > row.start_utc)) {
      await t.tg.sendText(t.env, conflict(row), pressed);
      return t.say();
    }
    event = await google.createEvent(t.env, row);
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
  await t.tg.editStatus(t.env, { ...done, tg_message_id: pressed }, 'confirmed');
  return t.say();
}

/** Decline (S1, P6): the email first, then the status, so a declined row always had its email accepted. */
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
  if (!done) return t.say(await refusal(t.env.DB, row.public_id)); // S4: the email went out, the row moved on
  await t.tg.editStatus(t.env, { ...done, tg_message_id: edited }, 'declined');
  return t.say(doneText);
}

/** A button press (columns A and D; DD-31 `n:<hours>`). Data other than `a:<id>`, `d:<id>` or `n:` plus one of the four
 * notice values is answered without text. */
async function onButton(t: Turn, data: unknown, pressed: number) {
  const notice = NOTICE_HOURS_CHOICES.find((h) => data === `n:${h}`);
  if (notice !== undefined) return onNoticeButton(t, notice, pressed);
  const match = typeof data === 'string' ? /^([ad]):(.+)$/.exec(data) : null;
  if (!match) return t.say();
  const [, action, publicId] = match;
  await withClaim(t, publicId, (row) => (action === 'a' ? approve(t, row, pressed) : decline(t, row, null, pressed)));
}

/** A press on the /notice menu `pressed`: a new value is stored; the current one writes nothing. Either way the menu is
 * redrawn with the check mark on `hours`, which also corrects an old menu that still marks another value. */
async function onNoticeButton(t: Turn, hours: NoticeHours, pressed: number) {
  const already = hours === (await getNoticeHours(t.env.DB));
  if (!already) await setNoticeHours(t.env.DB, hours, Date.now());
  await t.tg.editNoticeMenu(t.env, pressed, hours);
  return t.say(already ? `Already ${noticeText(hours)}` : `Notice: ${noticeText(hours)}`);
}

/** An owner message that is not a reply: `/notice` shows the menu, `/notice 6` or `/notice 6h` sets it (DD-31). Any
 * other text is ignored, as before. */
async function onCommand(t: Turn, text: string, own: number) {
  const command = NOTICE_RE.exec(text.trim());
  if (!command) return;
  const arg = command[3];
  if (arg === undefined) return t.tg.sendNoticeMenu(t.env, await getNoticeHours(t.env.DB), own);
  const hours = Number(NOTICE_ARG_RE.exec(arg)?.[1]);
  if (!isNoticeHours(hours)) return t.say(NOTICE_HINT);
  await setNoticeHours(t.env.DB, hours, Date.now());
  return t.say(noticeSet(hours));
}

/** A text reply to a request message (column R): declines it with the cleaned text as the note (P7). */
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
  // P2: before the body is read; DEV_MODE does not relax it.
  const owner = env.TELEGRAM_CHAT_ID;
  const given = request.headers.get('x-telegram-bot-api-secret-token') ?? '';
  if (!env.TELEGRAM_WEBHOOK_SECRET || !owner || !safeEqual(given, env.TELEGRAM_WEBHOOK_SECRET)) {
    return json({ error: 'forbidden' }, 403);
  }
  // P1, P3: anything that is not the owner's button press, text reply or /notice is answered 200 and otherwise ignored.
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
    // A reply always takes the decline path, /notice included (DD-31); only a message that is no reply can be a command.
    if (msg.reply_to_message == null) await onCommand(turn, msg.text, own);
    else {
      const repliedTo = messageId(msg.reply_to_message.message_id);
      if (repliedTo !== null) await onReply(turn, msg.text, repliedTo);
    }
  }
  return ok();
}
