// /notice in the owner's Telegram chat (DD-31; L12 build task 6 and its invariants): the menu, a value given directly,
// the `n:<hours>` buttons, and what must change nothing (another chat or user, no secret header, a bad value, a reply).
// Production mode stubs fetch for the Bot API only (any other URL throws); DEV mode runs on the fakes into dev_outbox.
// Each test imports a fresh Worker.
import { applyD1Migrations, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/worker/lib/env';

type Worker = (typeof import('../src/worker/index'))['default'];
type Json = Record<string, unknown>;

const NOW = Date.parse('2027-01-04T12:00:00Z'); // Mon 4 Jan, 12:00 host time (UTC)
const SITE = 'https://book.example.com';
const LOCAL = 'http://localhost';
const OWNER = 424242;
const SECRET = 'test-webhook-secret';
const BOT = 'test-bot-token';
const BOT_API = `https://api.telegram.org/bot${BOT}/`;
const OWN_MSG = 88; // the owner's message
const MENU_MSG = 66; // a menu the bot sent earlier
const REQUEST_MSG = 77; // a request message: tg_message_id of the seeded row

const PROD: Env = {
  ...env,
  DEV_MODE: undefined,
  SITE_URL: SITE,
  RESEND_API_KEY: undefined,
  TELEGRAM_BOT_TOKEN: BOT,
  TELEGRAM_CHAT_ID: String(OWNER),
  TELEGRAM_WEBHOOK_SECRET: SECRET,
};
const DEV: Env = { ...PROD, DEV_MODE: '1', IP_SALT: 'test-salt', TELEGRAM_BOT_TOKEN: undefined };

const OK = { status: 200, body: { ok: true } };
const NO_PREVIEW = { link_preview_options: { is_disabled: true } };
const HINT = 'Pick 1, 6, 12 or 24 hours, for example /notice 6.';
const REPLY_HINT = 'I can’t tell which request this answers. Reply directly to a request message.';
const words = (hours: number) => (hours === 1 ? '1 hour' : `${hours} hours`);
const nowSet = (hours: number) =>
  `Booking notice is now ${words(hours)}. It applies to new bookings; requests already waiting keep their time.`;
/** The menu text and its one row of four buttons; the current value starts with a check mark. */
const menu = (current: number) => ({
  text: `Booking notice is now ${words(current)}. Pick a new value:`,
  reply_markup: {
    inline_keyboard: [[1, 6, 12, 24].map((h) => ({ text: `${h === current ? '✓ ' : ''}${h}h`, callback_data: `n:${h}` }))],
  },
});

let worker: Worker;
let calls: Array<{ url: string; body: string }>;

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM settings'),
    env.DB.prepare('DELETE FROM bookings'),
    env.DB.prepare('DELETE FROM dev_outbox'),
  ]);
  calls = [];
  vi.stubGlobal('fetch', async (resource: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(resource, init);
    const call = { url: request.url, body: await request.text() };
    calls.push(call);
    if (call.url.startsWith(BOT_API)) {
      return Response.json({ ok: true, result: call.url.endsWith('/sendMessage') ? { message_id: 900 + calls.length } : true });
    }
    throw new Error(`unexpected fetch ${call.url}`);
  });
  vi.spyOn(console, 'log').mockImplementation(() => {}); // the DEV fakes print every message
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.resetModules();
  worker = (await import('../src/worker/index')).default;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Bot API calls as { method, ...payload }, in call order. */
const bot = () => calls.filter((c) => c.url.startsWith(BOT_API)).map((c) => ({ method: c.url.slice(BOT_API.length), ...(JSON.parse(c.body) as Json) }));
const stored = async () => (await env.DB.prepare('SELECT key, value, updated_at FROM settings').all()).results;
const outbox = async () => (await env.DB.prepare('SELECT kind, payload FROM dev_outbox ORDER BY id').all<{ kind: string; payload: string }>()).results;
const setNotice = (hours: number) =>
  env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('notice_hours', ?, ?)").bind(String(hours), NOW - 60_000).run();

/** POSTs an update to the webhook, with the secret unless `secret` is null. */
async function hook(update: unknown, o: { env?: Env; secret?: string | null } = {}) {
  const mode = o.env ?? PROD;
  const headers = new Headers({ 'content-type': 'application/json' });
  if (o.secret !== null) headers.set('x-telegram-bot-api-secret-token', o.secret ?? SECRET);
  const base = mode.DEV_MODE === '1' ? LOCAL : SITE;
  const request = new Request(`${base}/api/telegram`, { method: 'POST', headers, body: JSON.stringify(update) });
  const res = await worker.fetch(request, mode, createExecutionContext());
  return { status: res.status, body: (await res.json()) as Json };
}

/** A text message, from the owner in the owner's chat unless `from` / `chat` say otherwise; `to` makes it a reply. */
const message = (text: string, o: { from?: number; chat?: number; to?: number } = {}) => ({
  update_id: 5,
  message: {
    message_id: OWN_MSG,
    from: { id: o.from ?? OWNER, is_bot: false, first_name: 'Owner' },
    chat: { id: o.chat ?? OWNER, type: 'private' },
    date: 1,
    text,
    ...(o.to === undefined ? {} : { reply_to_message: { message_id: o.to, chat: { id: OWNER }, date: 1 } }),
  },
});

/** A press on a button of the menu message MENU_MSG. */
const press = (data: string, o: { from?: number; chat?: number } = {}) => ({
  update_id: 6,
  callback_query: {
    id: 'cq-9',
    from: { id: o.from ?? OWNER, is_bot: false, first_name: 'Owner' },
    message: { message_id: MENU_MSG, chat: { id: o.chat ?? OWNER, type: 'private' }, date: 1, text: 'Booking notice' },
    chat_instance: '1',
    data,
  },
});

/** The bot's plain answer to the owner's message. */
const answer = (text: string) => ({
  method: 'sendMessage',
  chat_id: String(OWNER),
  text,
  ...NO_PREVIEW,
  reply_parameters: { message_id: OWN_MSG, allow_sending_without_reply: true },
});
const toast = (text?: string) => ({ method: 'answerCallbackQuery', callback_query_id: 'cq-9', ...(text ? { text } : {}) });

describe('/notice (N1–N4)', () => {
  it('N1 /notice shows the menu as a reply, plain text, the check mark on 24 (nothing stored)', async () => {
    expect(await hook(message('/notice'))).toEqual(OK);
    expect(bot()).toEqual([
      {
        method: 'sendMessage',
        chat_id: String(OWNER),
        ...menu(24),
        ...NO_PREVIEW,
        reply_parameters: { message_id: OWN_MSG, allow_sending_without_reply: true },
      },
    ]);
    expect(calls[0].body).not.toContain('parse_mode');
    expect(calls[0].body).not.toContain('entities');
    expect(await stored()).toEqual([]);
  });

  it.each(['/notice', '/notice@mybookingbot', '  /NOTICE  ', '/Notice@MyBookingBot'])('N1 %j with 6 stored marks 6h; nothing is written', async (text) => {
    await setNotice(6);
    const before = await stored();
    expect(await hook(message(text))).toEqual(OK);
    expect(bot()).toEqual([expect.objectContaining({ method: 'sendMessage', ...menu(6) })]);
    expect(await stored()).toEqual(before);
  });

  it.each([
    ['/notice 6', 6],
    ['/notice 6h', 6],
    ['/notice@mybookingbot 6', 6],
    ['/notice 6 h', 6],
    ['/NOTICE 12H', 12],
    ['  /notice   1  ', 1],
    ['/notice 24', 24],
  ])('N2 %j sets %i and says so', async (text, hours) => {
    expect(await hook(message(text))).toEqual(OK);
    expect(await stored()).toEqual([{ key: 'notice_hours', value: String(hours), updated_at: NOW }]);
    expect(bot()).toEqual([answer(nowSet(hours))]);
  });

  it.each(['/notice 7', '/notice 0', '/notice -1', '/notice abc', '/notice 6 12', '/notice 1.5', '/notice 6hh', '/notice h', '/notice 48'])(
    'N3 %j → the hint, nothing changes',
    async (text) => {
      await setNotice(12);
      const before = await stored();
      expect(await hook(message(text))).toEqual(OK);
      expect(await stored()).toEqual(before);
      expect(bot()).toEqual([answer(HINT)]);
    },
  );

  it.each(['hello', 'notice 6', '6'])('N4 non-slash text %j is ignored', async (text) => {
    expect(await hook(message(text))).toEqual(OK);
    expect(calls).toEqual([]);
    expect(await stored()).toEqual([]);
  });

  it.each(['/notices', '/noticeboard 6'])('N4 unknown slash command %j → fixed hint; nothing changes', async (text) => {
    expect(await hook(message(text))).toEqual(OK);
    expect(bot()).toEqual([answer('Unknown command. Send /help to see commands.')]);
    expect(await stored()).toEqual([]);
  });

  it('N4 /start opens the Control Hub /status without mutating notice', async () => {
    expect(await hook(message('/start'))).toEqual(OK);
    expect(bot()).toHaveLength(1);
    expect(String((bot()[0] as Record<string, unknown>).text)).toContain('Booking status: Open');
    expect(await stored()).toEqual([]);
  });
});

describe('who may change it (N5, N6)', () => {
  const strangers: Array<[string, unknown]> = [
    ['/notice 6 from another user', message('/notice 6', { from: 999 })],
    ['/notice 6 in another chat', message('/notice 6', { chat: 999 })],
    ['/notice in another chat', message('/notice', { chat: 999 })],
    ['button n:6 from another user', press('n:6', { from: 999 })],
    ['button n:6 in another chat', press('n:6', { chat: 999 })],
    ['button n:99 in another chat', press('n:99', { chat: 999 })],
    ['button n: in another chat', press('n:', { chat: 999 })],
  ];
  it.each(strangers)('N5 %s → 200, nothing changes, nothing sent', async (_name, update) => {
    for (const mode of [PROD, DEV]) expect(await hook(update, { env: mode })).toEqual(OK);
    expect(calls).toEqual([]);
    expect(await outbox()).toEqual([]);
    expect(await stored()).toEqual([]);
  });

  it.each([
    ['/notice 6', message('/notice 6')],
    ['button n:6', press('n:6')],
  ])('N5 %s without the secret header → 403, nothing changes', async (_name, update) => {
    expect(await hook(update, { secret: null })).toEqual({ status: 403, body: { error: 'forbidden' } });
    expect(await hook(update, { secret: 'wrong-secret' })).toEqual({ status: 403, body: { error: 'forbidden' } });
    expect(calls).toEqual([]);
    expect(await stored()).toEqual([]);
  });

  it('N6 DEV: /notice 6 as a reply to a request message declines that request with the text as its note; the notice stays', async () => {
    const start = Date.parse('2027-01-08T03:00:00Z');
    await env.DB.prepare(
      `INSERT INTO bookings (public_id, type, start_utc, end_utc, guest_name, guest_email, guest_tz, language, topic, status,
                             cancel_token_hash, ip_hash, created_at, expires_at, tg_message_id)
       VALUES ('pub-1', 60, ?, ?, 'Ana Lee', 'ana@example.com', 'Europe/Paris', 'en', 'A seeded request about slow travel',
               'pending', 'seed-hash', 'seed-ip', ?, ?, ?)`,
    )
      .bind(start, start + 3_600_000, NOW - 3_600_000, NOW + 23 * 3_600_000, REQUEST_MSG)
      .run();
    expect(await hook(message('/notice 6', { to: REQUEST_MSG }), { env: DEV })).toEqual(OK);
    expect(await env.DB.prepare("SELECT status, decline_note FROM bookings WHERE public_id = 'pub-1'").first()).toEqual({
      status: 'declined',
      decline_note: '/notice 6',
    });
    expect((await outbox()).map((o) => o.kind)).toEqual(['mail', 'telegram.editMessageText', 'telegram.sendMessage']);
    expect(await stored()).toEqual([]);
  });

  it('N6 /notice 6 as a reply to a message that is no request → the reply hint; the notice stays', async () => {
    expect(await hook(message('/notice 6', { to: 12345 }))).toEqual(OK);
    expect(bot()).toEqual([answer(REPLY_HINT)]);
    expect(await stored()).toEqual([]);
  });
});

describe('the menu buttons (B1–B3)', () => {
  it.each([
    [6, 24, 'Notice: 6 hours'],
    [1, 24, 'Notice: 1 hour'],
    [12, 6, 'Notice: 12 hours'],
    [24, 1, 'Notice: 24 hours'],
  ])('B1 n:%i (was %i) sets it, moves the check mark on the pressed menu, answers "%s"', async (hours, was, said) => {
    if (was !== 24) await setNotice(was);
    expect(await hook(press(`n:${hours}`))).toEqual(OK);
    expect(await stored()).toEqual([{ key: 'notice_hours', value: String(hours), updated_at: NOW }]);
    expect(bot()).toEqual([
      { method: 'editMessageText', chat_id: String(OWNER), message_id: MENU_MSG, ...menu(hours), ...NO_PREVIEW },
      toast(said),
    ]);
  });

  it('B2 pressing the current value writes nothing, still redraws the pressed menu (an old one gets its check mark back), "Already 6 hours"', async () => {
    await setNotice(6);
    const before = await stored();
    expect(await hook(press('n:6'))).toEqual(OK);
    expect(await stored()).toEqual(before);
    expect(bot()).toEqual([
      { method: 'editMessageText', chat_id: String(OWNER), message_id: MENU_MSG, ...menu(6), ...NO_PREVIEW },
      toast('Already 6 hours'),
    ]);
  });

  it('B2 n:24 with nothing stored (the default) → nothing written, the menu redrawn, "Already 24 hours"', async () => {
    expect(await hook(press('n:24'))).toEqual(OK);
    expect(await stored()).toEqual([]);
    expect(bot()).toEqual([
      { method: 'editMessageText', chat_id: String(OWNER), message_id: MENU_MSG, ...menu(24), ...NO_PREVIEW },
      toast('Already 24 hours'),
    ]);
  });

  it.each(['n:99', 'n:', 'n:7', 'n:0', 'n:06', 'n:6h', 'n: 6', 'n:6 ', 'N:6', 'n:-1'])('B3 %j → one answer without text, nothing written', async (data) => {
    expect(await hook(press(data))).toEqual(OK);
    expect(bot()).toEqual([toast()]);
    expect(await stored()).toEqual([]);
  });
});

describe('DEV and the slots answer (N7, N8)', () => {
  it('N7 DEV: the menu, the edit and the answers go to dev_outbox; nothing leaves the machine', async () => {
    expect(await hook(message('/notice'), { env: DEV })).toEqual(OK);
    expect(await hook(press('n:12'), { env: DEV })).toEqual(OK);
    const out = await outbox();
    expect(out.map((o) => o.kind)).toEqual(['telegram.sendMessage', 'telegram.editMessageText', 'telegram.answerCallbackQuery']);
    expect(JSON.parse(out[0].payload)).toMatchObject(menu(24));
    expect(JSON.parse(out[1].payload)).toMatchObject({ message_id: MENU_MSG, ...menu(12) });
    expect(JSON.parse(out[2].payload)).toEqual({ callback_query_id: 'cq-9', text: 'Notice: 12 hours' });
    expect(calls).toEqual([]);
    expect(await stored()).toEqual([{ key: 'notice_hours', value: '12', updated_at: NOW }]);
  });

  it('N8 after /notice 6, GET /api/slots answers noticeHours 6 and offers tomorrow from 09:00 (24 h would start at 12:00)', async () => {
    expect(await hook(message('/notice 6'))).toEqual(OK);
    const ctx = createExecutionContext();
    const res = await worker.fetch(new Request(`${LOCAL}/api/slots?type=30&from=2027-01-05&to=2027-01-05`), DEV, ctx);
    await waitOnExecutionContext(ctx);
    const body = (await res.json()) as { noticeHours: number; slots: Array<{ start: string }> };
    expect(body.noticeHours).toBe(6);
    expect(body.slots[0]?.start).toBe('2027-01-05T09:00:00Z'); // 09:00 host (UTC), the first start of the day
  });
});
