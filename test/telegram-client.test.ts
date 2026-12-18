// The Telegram client (spec §2 item 5, §4; C11; L6 READINESS P9–P12, Copy, C1–C7). Production calls go to a fetch
// stub for the Bot API host only (any other URL throws) with synthetic values; DEV calls go to dev_outbox.
import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BookingRow } from '../src/worker/lib/db';
import type { Env } from '../src/worker/lib/env';
import { editStatus, notifyNew, sendText, telegramFor, type ShownStatus } from '../src/worker/lib/telegram';

type Json = Record<string, unknown>;

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.parse('2026-12-20T03:00:00Z');
const SAMPLE_START = Date.parse('2026-12-22T03:00:00Z'); // Tue 22 Dec 10:00 host, 2:00 PM in Sydney
const BOT = 'test-bot-token';
const CHAT = '424242';
const BOT_API = `https://api.telegram.org/bot${BOT}/`;
const PROD: Env = { ...env, DEV_MODE: undefined, TELEGRAM_BOT_TOKEN: BOT, TELEGRAM_CHAT_ID: CHAT };
const LOCAL_REQUEST = new Request('http://localhost/api/bookings', { method: 'POST' });

const SAMPLE_TOPIC =
  'I’ve been reading your blog and we seem to share a lot: running, startups, and indie products. Would love to say hi and swap stories.';
const SAMPLE_BLOCKS = [
  'New call request · Deep dive, 60 min',
  '',
  'Tue 22 Dec · 03:00–04:00 UTC',
  '2:00 PM in Sydney for the guest',
  '',
  'Minh Tran · minh@example.com',
  'https://linkedin.com/in/minh-tran',
  '',
  `“${SAMPLE_TOPIC}”`,
].join('\n');
const SAMPLE_TEXT = `${SAMPLE_BLOCKS}\n\nExpires in 24 hours if you don’t decide. Reply to this message to decline with a note.`;
const CALENDAR_ROW = [{ text: 'Open that day in Google Calendar', url: 'https://calendar.google.com/calendar/r/day/2026/12/22' }];
const NO_PREVIEW = { link_preview_options: { is_disabled: true } };

let fetched: string[];
let sent: Array<{ method: string; body: Json }>;
let answer: (method: string) => Response | Promise<Response>;

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.batch([env.DB.prepare('DELETE FROM bookings'), env.DB.prepare('DELETE FROM dev_outbox')]);
  fetched = [];
  sent = [];
  answer = (method) => Response.json({ ok: true, result: method === 'sendMessage' ? { message_id: 555 } : true });
  vi.stubGlobal('fetch', async (resource: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(resource, init);
    fetched.push(request.url);
    if (!request.url.startsWith(BOT_API)) throw new Error(`unexpected fetch ${request.url}`);
    const method = request.url.slice(BOT_API.length);
    sent.push({ method, body: (await request.json()) as Json });
    return answer(method);
  });
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const rowOf = async (publicId: string) =>
  (await env.DB.prepare('SELECT * FROM bookings WHERE public_id = ?').bind(publicId).first<BookingRow>())!;

/** Inserts design 08's sample request (pending, expires 24 h after NOW), `overrides` applied; returns the stored row. */
async function seed(overrides: Partial<BookingRow> = {}): Promise<BookingRow> {
  const type = overrides.type ?? 60;
  const start = overrides.start_utc ?? SAMPLE_START;
  const row: Json = {
    public_id: 'pub-sample',
    type,
    start_utc: start,
    end_utc: start + type * MIN,
    guest_name: 'Minh Tran',
    guest_email: 'minh@example.com',
    guest_tz: 'Australia/Sydney',
    language: 'en',
    topic: SAMPLE_TOPIC,
    link: 'https://linkedin.com/in/minh-tran',
    status: 'pending',
    cancel_token_hash: 'seed-hash',
    ip_hash: 'seed-ip',
    created_at: NOW,
    expires_at: NOW + 24 * HOUR,
    ...overrides,
  };
  const keys = Object.keys(row);
  await env.DB.prepare(`INSERT INTO bookings (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
    .bind(...Object.values(row))
    .run();
  return rowOf(row.public_id as string);
}

/** Every console method, silenced and recorded. */
const consoleSpies = () =>
  (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));

describe('notifyNew: the request message (C1–C3)', () => {
  it('C1 sends design 08 verbatim as plain text with the two keyboard rows and stores the message id', async () => {
    const row = await seed();
    await notifyNew(PROD, row);
    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('sendMessage');
    expect(sent[0].body).toStrictEqual({
      chat_id: CHAT,
      text: SAMPLE_TEXT,
      reply_markup: {
        inline_keyboard: [
          [
            { text: 'Approve', callback_data: 'a:pub-sample' },
            { text: 'Decline', callback_data: 'd:pub-sample' },
          ],
          CALENDAR_ROW,
        ],
      },
      ...NO_PREVIEW,
    });
    expect(sent[0].body).not.toHaveProperty('parse_mode');
    expect(sent[0].body).not.toHaveProperty('entities');
    expect((await rowOf('pub-sample')).tg_message_id).toBe(555);
  });

  it('C2 guest markup stays text: HTML and Markdown in the name and topic appear verbatim', async () => {
    const topic = 'Let us talk about *bold*, _x_, [a](https://evil.example) and <a href="x">here</a>';
    await notifyNew(PROD, await seed({ guest_name: '<b>Ana</b>', topic }));
    const text = sent[0].body.text as string;
    expect(text).toContain('<b>Ana</b> · minh@example.com');
    expect(text).toContain(`“${topic}”`);
    expect(sent[0].body).not.toHaveProperty('parse_mode');
    expect(sent[0].body).not.toHaveProperty('entities');
  });

  const variants: Array<[string, Partial<BookingRow>, string[]]> = [
    ['18 h 30 min left', { expires_at: NOW + 18 * HOUR + 30 * MIN }, ['\n\nExpires in 18 hours if you don’t decide.']],
    // The clock has moved on since the insert fixed expires_at (created + 24 h, or start - 12 h): still the whole hours.
    ['500 ms short of 24 h', { expires_at: NOW + 24 * HOUR - 500 }, ['\n\nExpires in 24 hours if you don’t decide.']],
    ['500 ms short of 18 h', { expires_at: NOW + 18 * HOUR - 500 }, ['\n\nExpires in 18 hours if you don’t decide.']],
    // P10 allows exactly 1 min: 1 min short of 24 h still reads 24 hours, 1 ms more reads 23.
    ['1 min short of 24 h', { expires_at: NOW + 24 * HOUR - MIN }, ['\n\nExpires in 24 hours if you don’t decide.']],
    ['1 min + 1 ms short of 24 h', { expires_at: NOW + 24 * HOUR - MIN - 1 }, ['\n\nExpires in 23 hours if you don’t decide.']],
    ['1 h 58 min left', { expires_at: NOW + HOUR + 58 * MIN }, ['\n\nExpires in 1 hour if you don’t decide.']],
    // Under an hour (DD-31): whole minutes, rounded up so a fresh 30-minute window reads 30, the same allowance as above.
    ['59 min left: the allowance still reads 1 hour', { expires_at: NOW + 59 * MIN }, ['\n\nExpires in 1 hour if you don’t decide.']],
    ['59 min − 1 ms left', { expires_at: NOW + 59 * MIN - 1 }, ['\n\nExpires in 59 minutes if you don’t decide.']],
    ['20 min left', { expires_at: NOW + 20 * MIN }, ['\n\nExpires in 20 minutes if you don’t decide.']],
    ['500 ms short of 30 min', { expires_at: NOW + 30 * MIN - 500 }, ['\n\nExpires in 30 minutes if you don’t decide.']],
    ['1 min left', { expires_at: NOW + MIN }, ['\n\nExpires in 1 minute if you don’t decide.']],
    // A fresh request for each notice value (created now): the window the guest is told (DD-31).
    ['fresh, notice 12 h', { expires_at: NOW + 6 * HOUR }, ['\n\nExpires in 6 hours if you don’t decide.']],
    ['fresh, notice 6 h', { expires_at: NOW + 3 * HOUR }, ['\n\nExpires in 3 hours if you don’t decide.']],
    ['fresh, notice 1 h', { expires_at: NOW + 30 * MIN }, ['\n\nExpires in 30 minutes if you don’t decide.']],
    ['no link', { link: null }, ['\n\nMinh Tran · minh@example.com\n\n']],
    ['New York', { guest_tz: 'America/New_York' }, ['\n10:00 PM in New York for the guest\n']],
    ['Buenos Aires', { guest_tz: 'America/Argentina/Buenos_Aires' }, ['\n12:00 AM in Buenos Aires for the guest\n']],
    ['Ho Chi Minh, every underscore', { guest_tz: 'Asia/Ho_Chi_Minh' }, ['\n10:00 AM in Ho Chi Minh for the guest\n']],
    ['30-min call', { type: 30 }, ['New call request · Quick chat, 30 min\n', '\nTue 22 Dec · 03:00–03:30 UTC\n']],
    ['a January 5 slot', { start_utc: Date.parse('2027-01-05T00:30:00Z'), expires_at: NOW + 24 * HOUR }, ['\nTue 5 Jan · 00:30–01:30 UTC\n']],
  ];
  it.each(variants)('C3 %s', async (_name, overrides, expected) => {
    await notifyNew(PROD, await seed(overrides));
    const text = sent[0].body.text as string;
    for (const part of expected) expect(text).toContain(part);
  });

  it('C3 the Calendar button opens the host day, month and day unpadded', async () => {
    await notifyNew(PROD, await seed({ start_utc: Date.parse('2027-01-05T00:30:00Z') }));
    const keyboard = (sent[0].body.reply_markup as { inline_keyboard: Json[][] }).inline_keyboard;
    expect(keyboard[1]).toEqual([{ text: 'Open that day in Google Calendar', url: 'https://calendar.google.com/calendar/r/day/2027/1/5' }]);
  });

  it('C3 a link line appears only with a link, and the count never shows 0 or less', async () => {
    await notifyNew(PROD, await seed({ link: null, expires_at: NOW + 1 }));
    const text = sent[0].body.text as string;
    expect(text).not.toContain('https://');
    expect(text).toContain('Expires in 1 minute if');
    // Past expires_at, before the cron ran: still 1 minute.
    await env.DB.prepare('DELETE FROM bookings').run();
    await notifyNew(PROD, await seed({ expires_at: NOW - 5 * MIN }));
    expect(sent[1].body.text as string).toContain('Expires in 1 minute if');
  });
});

describe('editStatus and sendText (C5, C6)', () => {
  const lines: Array<[ShownStatus, string]> = [
    ['confirmed', 'Approved. Invite with Meet link sent to minh@example.com.'],
    ['declined', 'Declined. Minh Tran has been emailed and the time is free again.'],
    ['expired', 'Expired. The time is free again.'],
    ['cancelled', 'Cancelled by the guest. The time is free again.'],
  ];
  it.each(lines)('C5 %s: the request text with the status line, only the Calendar button', async (status, line) => {
    const row = await seed({ tg_message_id: 77 });
    await editStatus(PROD, row, status);
    await editStatus(PROD, row, status, 'One more line');
    expect(sent).toStrictEqual([
      {
        method: 'editMessageText',
        body: { chat_id: CHAT, message_id: 77, text: `${SAMPLE_BLOCKS}\n\n${line}`, reply_markup: { inline_keyboard: [CALENDAR_ROW] }, ...NO_PREVIEW },
      },
      {
        method: 'editMessageText',
        body: {
          chat_id: CHAT,
          message_id: 77,
          text: `${SAMPLE_BLOCKS}\n\n${line}\nOne more line`,
          reply_markup: { inline_keyboard: [CALENDAR_ROW] },
          ...NO_PREVIEW,
        },
      },
    ]);
  });

  it('C5 no request message (tg_message_id NULL) → no call', async () => {
    await editStatus(PROD, await seed(), 'expired');
    expect(fetched).toEqual([]);
  });

  it('C6 sendText replies when given a message id, else sends a plain message', async () => {
    await sendText(PROD, 'Hello <b>owner</b>', 88);
    await sendText(PROD, 'Hello again');
    expect(sent).toStrictEqual([
      {
        method: 'sendMessage',
        body: {
          chat_id: CHAT,
          text: 'Hello <b>owner</b>',
          ...NO_PREVIEW,
          reply_parameters: { message_id: 88, allow_sending_without_reply: true },
        },
      },
      { method: 'sendMessage', body: { chat_id: CHAT, text: 'Hello again', ...NO_PREVIEW } },
    ]);
  });
});

describe('not configured and failures (C4)', () => {
  const unconfigured: Array<[string, Env]> = [
    ['no token', { ...PROD, TELEGRAM_BOT_TOKEN: undefined }],
    ['no chat id', { ...PROD, TELEGRAM_CHAT_ID: undefined }],
  ];
  it.each(unconfigured)('C4 %s: every call resolves with no fetch and no console output', async (_name, mode) => {
    const spies = consoleSpies();
    const row = await seed();
    await notifyNew(mode, row);
    await editStatus(mode, { ...row, tg_message_id: 77 }, 'confirmed');
    await sendText(mode, 'Hello', 88);
    expect(fetched).toEqual([]);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect((await rowOf('pub-sample')).tg_message_id).toBeNull();
  });

  const failures: Array<[string, () => Response]> = [
    ['HTTP 500', () => new Response('Internal Server Error', { status: 500 })],
    ['HTTP 500 whose body claims ok', () => Response.json({ ok: true, result: { message_id: 9 } }, { status: 500 })],
    ['{"ok":false}', () => Response.json({ ok: false, error_code: 400, description: 'Bad Request: chat not found' })],
    ['a throwing fetch whose error names the URL', () => {
      throw new TypeError(`fetch failed: ${BOT_API}sendMessage`);
    }],
  ];
  it.each(failures)('C4 %s: notifyNew rejects without the token, tg_message_id stays NULL; the others resolve', async (_name, fail) => {
    const spies = consoleSpies();
    answer = fail;
    const row = await seed();
    const error = await notifyNew(PROD, row).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    const { name, message, cause } = error as Error;
    expect(`${name} ${message} ${String(cause)}`).not.toContain(BOT);
    expect((await rowOf('pub-sample')).tg_message_id).toBeNull();
    await expect(editStatus(PROD, { ...row, tg_message_id: 77 }, 'confirmed')).resolves.toBeUndefined();
    await expect(sendText(PROD, 'Hello', 88)).resolves.toBeUndefined();
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});

describe('DEV fake (C7)', () => {
  it('C7 with TELEGRAM_CHAT_ID: the L4 marker row, the rendered message row, tg_message_id = its fake id, no fetch', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const dev: Env = { ...env, DEV_MODE: '1', TELEGRAM_BOT_TOKEN: undefined, TELEGRAM_CHAT_ID: CHAT, TELEGRAM_WEBHOOK_SECRET: undefined };
    const row = await seed();
    await telegramFor(dev, LOCAL_REQUEST).notifyNew(dev, row);
    const out = (await env.DB.prepare('SELECT id, kind, payload FROM dev_outbox ORDER BY id').all<{ id: number; kind: string; payload: string }>())
      .results;
    expect(out.map((o) => o.kind)).toEqual(['telegram.new', 'telegram.sendMessage']);
    expect(out[0].payload).toBe(JSON.stringify({ publicId: 'pub-sample' }));
    expect(JSON.parse(out[1].payload)).toMatchObject({ chat_id: CHAT, text: SAMPLE_TEXT, ...NO_PREVIEW });
    expect((await rowOf('pub-sample')).tg_message_id).toBe(out[1].id);
    expect(fetched).toEqual([]);
  });

  it('C7 without any TELEGRAM_* var (L4 T7, T8): only the marker row, tg_message_id stays NULL, no fetch', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const dev: Env = { ...env, DEV_MODE: '1', TELEGRAM_BOT_TOKEN: undefined, TELEGRAM_CHAT_ID: undefined, TELEGRAM_WEBHOOK_SECRET: undefined };
    const row = await seed();
    await telegramFor(dev, LOCAL_REQUEST).notifyNew(dev, row);
    const out = (await env.DB.prepare('SELECT kind, payload FROM dev_outbox').all<{ kind: string; payload: string }>()).results;
    expect(out).toEqual([{ kind: 'telegram.new', payload: JSON.stringify({ publicId: 'pub-sample' }) }]);
    expect((await rowOf('pub-sample')).tg_message_id).toBeNull();
    expect(fetched).toEqual([]);
  });

  it('C7 DEV_MODE on a public host is the real client', async () => {
    const mode: Env = { ...PROD, DEV_MODE: '1' };
    await telegramFor(mode, new Request('https://book.example.com/api/bookings')).notifyNew(mode, await seed());
    expect(sent.map((s) => s.method)).toEqual(['sendMessage']);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM dev_outbox').first<{ n: number }>())?.n).toBe(0);
  });
});

describe('the /notice menu (C8, DD-31)', () => {
  const PUBLIC_REQUEST = new Request('https://book.example.com/api/telegram', { method: 'POST' });
  /** The one row of buttons with the check mark on `current`. */
  const row = (current: number) =>
    [1, 6, 12, 24].map((h) => ({ text: `${h === current ? '✓ ' : ''}${h}h`, callback_data: `n:${h}` }));

  it('C8 sendNoticeMenu: the text and one row of four buttons, the current one checked; a reply when given an id; plain text', async () => {
    const tg = telegramFor(PROD, PUBLIC_REQUEST);
    await tg.sendNoticeMenu(PROD, 6, 88);
    await tg.sendNoticeMenu(PROD, 1);
    expect(sent).toStrictEqual([
      {
        method: 'sendMessage',
        body: {
          chat_id: CHAT,
          text: 'Booking notice is now 6 hours. Pick a new value:',
          reply_markup: { inline_keyboard: [row(6)] },
          ...NO_PREVIEW,
          reply_parameters: { message_id: 88, allow_sending_without_reply: true },
        },
      },
      {
        method: 'sendMessage',
        body: { chat_id: CHAT, text: 'Booking notice is now 1 hour. Pick a new value:', reply_markup: { inline_keyboard: [row(1)] }, ...NO_PREVIEW },
      },
    ]);
    for (const s of sent) expect(s.body).not.toHaveProperty('parse_mode');
  });

  it('C8 editNoticeMenu rewrites the given menu message with the check on the new value', async () => {
    await telegramFor(PROD, PUBLIC_REQUEST).editNoticeMenu(PROD, 66, 24);
    expect(sent).toStrictEqual([
      {
        method: 'editMessageText',
        body: {
          chat_id: CHAT,
          message_id: 66,
          text: 'Booking notice is now 24 hours. Pick a new value:',
          reply_markup: { inline_keyboard: [row(24)] },
          ...NO_PREVIEW,
        },
      },
    ]);
  });

  it.each([
    ['no token', { ...PROD, TELEGRAM_BOT_TOKEN: undefined }],
    ['no chat id', { ...PROD, TELEGRAM_CHAT_ID: undefined }],
  ])('C8 %s: both calls resolve with no fetch and no console output', async (_name, mode: Env) => {
    const spies = consoleSpies();
    const tg = telegramFor(mode, PUBLIC_REQUEST);
    await tg.sendNoticeMenu(mode, 24, 88);
    await tg.editNoticeMenu(mode, 66, 6);
    expect(fetched).toEqual([]);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it('C8 a failing Bot API: both calls resolve, nothing logged (best effort)', async () => {
    const spies = consoleSpies();
    answer = () => new Response('Internal Server Error', { status: 500 });
    const tg = telegramFor(PROD, PUBLIC_REQUEST);
    await expect(tg.sendNoticeMenu(PROD, 24, 88)).resolves.toBeUndefined();
    await expect(tg.editNoticeMenu(PROD, 66, 6)).resolves.toBeUndefined();
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it('C8 DEV: both calls become dev_outbox rows, no fetch', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const dev: Env = { ...env, DEV_MODE: '1', TELEGRAM_BOT_TOKEN: undefined, TELEGRAM_CHAT_ID: CHAT, TELEGRAM_WEBHOOK_SECRET: undefined };
    const tg = telegramFor(dev, LOCAL_REQUEST);
    await tg.sendNoticeMenu(dev, 12, 88);
    await tg.editNoticeMenu(dev, 66, 1);
    const out = (await env.DB.prepare('SELECT kind, payload FROM dev_outbox ORDER BY id').all<{ kind: string; payload: string }>()).results;
    expect(out.map((o) => o.kind)).toEqual(['telegram.sendMessage', 'telegram.editMessageText']);
    expect(JSON.parse(out[0].payload)).toMatchObject({ chat_id: CHAT, text: 'Booking notice is now 12 hours. Pick a new value:', reply_markup: { inline_keyboard: [row(12)] } });
    expect(JSON.parse(out[1].payload)).toMatchObject({ chat_id: CHAT, message_id: 66, reply_markup: { inline_keyboard: [row(1)] } });
    expect(fetched).toEqual([]);
  });
});
