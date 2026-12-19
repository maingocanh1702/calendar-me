// POST /api/telegram (spec §2 items 5–7, §4, §5.1; L6 READINESS P1–P12, decision table, W1–W4, A1–A9, D1–D2, R1–R6,
// C8). Production mode stubs fetch (Google token, freeBusy, events.insert, events.delete, the Bot API; any other URL
// throws) with synthetic values and leaves RESEND_API_KEY unset; DEV mode runs on the fakes into dev_outbox. Each test
// imports a fresh Worker: google.ts caches the access token at module level.
import { applyD1Migrations, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HOST_TIME_ZONE } from '../src/data/meet';
import { CLAIM_MS } from '../src/worker/lib/db';
import type { Env } from '../src/worker/lib/env';
import { formatInZone, hostTimeToMs } from '../src/worker/lib/time';

type Worker = (typeof import('../src/worker/index'))['default'];
type Json = Record<string, unknown>;
type Call = { url: string; method: string; body: string };
type Outbox = { id: number; kind: string; payload: string };

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.parse('2027-01-04T12:00:00Z'); // Mon 4 Jan, 12:00 host time (UTC)
const SITE = 'https://book.example.com';
const LOCAL = 'http://localhost';
const OWNER = 424242;
const SECRET = 'test-webhook-secret';
const BOT = 'test-bot-token';
const BOT_API = `https://api.telegram.org/bot${BOT}/`;
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FREEBUSY_URL = 'https://www.googleapis.com/calendar/v3/freeBusy';
const INSERT_URL = 'https://www.googleapis.com/calendar/v3/calendars/primary/events?conferenceDataVersion=1&sendUpdates=all';
const EVENT_URL = 'https://www.googleapis.com/calendar/v3/calendars/primary/events/';
const CALENDAR_ID = 'owner@example.com';
const START = Date.parse('2027-01-08T10:00:00Z'); // Fri 8 Jan 10:00–11:00 UTC, 11:00 AM in Paris (type 60)
const END = START + 60 * MIN;
const PRESSED = 77; // the request message: tg_message_id of the seeded row
const OWN_MSG = 88; // the owner's reply

const PROD: Env = {
  ...env,
  DEV_MODE: undefined,
  SITE_URL: SITE,
  GOOGLE_CLIENT_ID: 'test-client',
  GOOGLE_CLIENT_SECRET: 'test-secret',
  GOOGLE_REFRESH_TOKEN: 'test-refresh',
  GOOGLE_CALENDAR_IDS: CALENDAR_ID,
  RESEND_API_KEY: undefined,
  TELEGRAM_BOT_TOKEN: BOT,
  TELEGRAM_CHAT_ID: String(OWNER),
  TELEGRAM_WEBHOOK_SECRET: SECRET,
};
const DEV: Env = { ...PROD, DEV_MODE: '1', IP_SALT: 'test-salt', TELEGRAM_BOT_TOKEN: undefined };

const REQUEST = [
  'New call request · Deep dive, 60 min',
  '',
  'Fri 8 Jan · 10:00–11:00 UTC',
  '11:00 AM in Paris for the guest',
  '',
  'Ana Lee · ana@example.com',
  '',
  '“A seeded request about slow travel and books”',
].join('\n');
const CONFIRMED = `${REQUEST}\n\nApproved. Invite with Meet link sent to ana@example.com.`;
const DECLINED = `${REQUEST}\n\nDeclined. Ana Lee has been emailed and the time is free again.`;
const CONFLICT = 'Couldn’t approve: you now have another event at 10:00–11:00 on Fri 8 Jan. Decline it, or let it expire.';
const GOOGLE_ERROR = 'Google error, try again';
const EMAIL_ERROR = 'Email error, try again';
const BUSY = 'Working on it, try again in a moment';
const TOO_LONG = 'That note is over 1000 characters. Shorten it and reply again.';
const HINT = 'I can’t tell which request this answers. Reply directly to a request message.';
const NOTE_SENT = 'Declined and sent your note to Ana Lee. The time is free again.';
const CALENDAR_ONLY = {
  inline_keyboard: [[{ text: 'Open that day in Google Calendar', url: 'https://calendar.google.com/calendar/r/day/2027/1/8' }]],
};
const MEET_AND_CALENDAR = (meetUrl = 'https://meet.google.com/abc-defg-hij') => ({
  inline_keyboard: [
    [{ text: 'Join Google Meet', url: meetUrl }],
    [{ text: 'Open that day in Google Calendar', url: 'https://calendar.google.com/calendar/r/day/2027/1/8' }],
  ],
});
const DECLINE_CONFIRM_KB = (publicId = 'pub-1', rev = 0) => ({
  inline_keyboard: [
    [
      { text: 'Confirm decline', callback_data: `dc:${publicId}:r${rev}` },
      { text: 'Back', callback_data: `db:${publicId}:r${rev}` },
    ],
    [{ text: 'Open that day in Google Calendar', url: 'https://calendar.google.com/calendar/r/day/2027/1/8' }],
  ],
});
const PENDING_KB = (publicId = 'pub-1') => ({
  inline_keyboard: [
    [
      { text: 'Approve', callback_data: `a:${publicId}` },
      { text: 'Decline', callback_data: `d:${publicId}` },
    ],
    [{ text: 'Open that day in Google Calendar', url: 'https://calendar.google.com/calendar/r/day/2027/1/8' }],
  ],
});
const DECLINE_CONFIRM_TOAST = 'Confirm decline, or reply to this message with a note.';
const NO_PREVIEW = { link_preview_options: { is_disabled: true } };
const DECIDED = ['confirmed', 'declined', 'expired', 'cancelled'] as const;
const OK = { status: 200, body: { ok: true }, noStore: true };

const busyAnswer = (blocks: Array<[number, number]>) =>
  Response.json({
    calendars: { [CALENDAR_ID]: { busy: blocks.map(([s, e]) => ({ start: new Date(s).toISOString(), end: new Date(e).toISOString() })) } },
  });

let worker: Worker;
let calls: Call[];
let freeBusy: () => Response | Promise<Response>;
let insert: () => Response | Promise<Response>;
let remove: () => Response | Promise<Response>;

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.batch([env.DB.prepare('DELETE FROM bookings'), env.DB.prepare('DELETE FROM dev_outbox')]);
  calls = [];
  freeBusy = () => busyAnswer([]);
  insert = () => Response.json({ id: 'evt-1', hangoutLink: 'https://meet.google.com/abc-defg-hij' });
  remove = () => new Response(null, { status: 204 });
  vi.stubGlobal('fetch', async (resource: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(resource, init);
    const call = { url: request.url, method: request.method, body: await request.text() };
    calls.push(call);
    if (call.url === TOKEN_URL) return Response.json({ access_token: 'test-access', expires_in: 3600 });
    if (call.url === FREEBUSY_URL) return freeBusy();
    if (call.url === INSERT_URL) return insert();
    if (call.url.startsWith(EVENT_URL) && call.method === 'DELETE') return remove();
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

const rowOf = async (publicId = 'pub-1') =>
  env.DB.prepare('SELECT * FROM bookings WHERE public_id = ?').bind(publicId).first<Json>();
const outbox = async () => (await env.DB.prepare('SELECT id, kind, payload FROM dev_outbox ORDER BY id').all<Outbox>()).results;
/** Bot API calls as { method, ...payload }, in call order. */
const bot = () => calls.filter((c) => c.url.startsWith(BOT_API)).map((c) => ({ method: c.url.slice(BOT_API.length), ...(JSON.parse(c.body) as Json) }));
const google = () => calls.filter((c) => c.url.includes('googleapis.com'));
const inserts = () => calls.filter((c) => c.url === INSERT_URL);

/** Inserts one pending request (Ana Lee, Fri 8 Jan 10:00 host, message PRESSED), `overrides` applied; returns it. */
async function seed(overrides: Json = {}) {
  const row: Json = {
    public_id: 'pub-1',
    type: 60,
    start_utc: START,
    end_utc: END,
    guest_name: 'Ana Lee',
    guest_email: 'ana@example.com',
    guest_tz: 'Europe/Paris',
    language: 'en',
    topic: 'A seeded request about slow travel and books',
    status: 'pending',
    cancel_token_hash: 'seed-hash',
    ip_hash: 'seed-ip',
    created_at: NOW - HOUR,
    expires_at: NOW + 23 * HOUR,
    tg_message_id: PRESSED,
    ...overrides,
  };
  const keys = Object.keys(row);
  await env.DB.prepare(`INSERT INTO bookings (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
    .bind(...Object.values(row))
    .run();
  return (await rowOf(row.public_id as string))!;
}

type HookOptions = { env?: Env; secret?: string | null; raw?: string };
/** POSTs an update to the webhook (with the secret unless `secret` says otherwise); returns status, JSON and no-store. */
async function hook(update: unknown, o: HookOptions = {}) {
  const mode = o.env ?? PROD;
  const headers = new Headers({ 'content-type': 'application/json' });
  const secret = o.secret === undefined ? SECRET : o.secret;
  if (secret !== null) headers.set('x-telegram-bot-api-secret-token', secret);
  const base = mode.DEV_MODE === '1' ? LOCAL : SITE;
  const request = new Request(`${base}/api/telegram`, { method: 'POST', headers, body: o.raw ?? JSON.stringify(update) });
  const res = await worker.fetch(request, mode, createExecutionContext());
  return { status: res.status, body: (await res.json()) as Json, noStore: res.headers.get('cache-control') === 'no-store', request };
}
const reply200 = async (update: unknown, o?: HookOptions) => {
  const { status, body, noStore } = await hook(update, o);
  return { status, body, noStore };
};

/** A button press on the request message, as Telegram sends it. */
const press = (data?: string, o: { id?: string; from?: number; chat?: number; message?: boolean } = {}) => ({
  update_id: 1,
  callback_query: {
    id: o.id ?? 'cq-1',
    from: { id: o.from ?? OWNER, is_bot: false, first_name: 'Owner' },
    ...(o.message === false
      ? {}
      : { message: { message_id: PRESSED, chat: { id: o.chat ?? OWNER, type: 'private' }, date: 1, text: 'New call request' } }),
    chat_instance: '1',
    ...(data === undefined ? {} : { data }),
  },
});

/** A message from the owner replying to message `to` (none when null). */
const reply = (text?: string, o: { from?: number; chat?: number; to?: number | null } = {}) => ({
  update_id: 2,
  message: {
    message_id: OWN_MSG,
    from: { id: o.from ?? OWNER, is_bot: false, first_name: 'Owner' },
    chat: { id: o.chat ?? OWNER, type: 'private' },
    date: 1,
    ...(text === undefined ? {} : { text }),
    ...(o.to === null ? {} : { reply_to_message: { message_id: o.to ?? PRESSED, chat: { id: OWNER }, date: 1 } }),
  },
});

const answer = (text?: string, id = 'cq-1') => ({ method: 'answerCallbackQuery', callback_query_id: id, ...(text ? { text } : {}) });
const replyText = (text: string, to = OWN_MSG) => ({
  method: 'sendMessage',
  chat_id: String(OWNER),
  text,
  ...NO_PREVIEW,
  reply_parameters: { message_id: to, allow_sending_without_reply: true },
});
const edit = (text: string, messageId = PRESSED, replyMarkup: unknown = CALENDAR_ONLY) => ({
  method: 'editMessageText',
  chat_id: String(OWNER),
  message_id: messageId,
  text,
  reply_markup: replyMarkup,
  ...NO_PREVIEW,
});

/** Runs `run` while the temporary SQLite trigger `test_trigger` (made from `definition`) exists; always drops it. */
async function withTrigger<T>(definition: string, run: () => Promise<T>): Promise<T> {
  await env.DB.prepare(`CREATE TRIGGER test_trigger ${definition}`).run();
  try {
    return await run();
  } finally {
    await env.DB.prepare('DROP TRIGGER test_trigger').run();
  }
}
/** A trigger running `sql` in the middle of a DEV decision: when its Google or mail step writes its dev_outbox row. */
const midDecision = (sql: string) => `AFTER INSERT ON dev_outbox WHEN NEW.kind IN ('google.create', 'mail') BEGIN ${sql}; END`;

describe('secret, owner and garbage (W1–W4)', () => {
  const forbidden: Array<[string, Partial<Env>, string | null]> = [
    ['header missing', {}, null],
    ['wrong value of the same length', {}, 'test-webhook-secreX'],
    ['wrong value of the same length, first byte', {}, 'Xest-webhook-secret'],
    ['wrong value of another length', {}, `${SECRET}-2`],
    ['TELEGRAM_WEBHOOK_SECRET unset', { TELEGRAM_WEBHOOK_SECRET: undefined }, SECRET],
    ['TELEGRAM_WEBHOOK_SECRET unset, empty header', { TELEGRAM_WEBHOOK_SECRET: undefined }, ''],
    ['TELEGRAM_WEBHOOK_SECRET empty, empty header', { TELEGRAM_WEBHOOK_SECRET: '' }, ''],
    ['TELEGRAM_CHAT_ID unset', { TELEGRAM_CHAT_ID: undefined }, SECRET],
  ];
  for (const [modeName, mode] of [['production', PROD], ['DEV', DEV]] as const) {
    it.each(forbidden)(`W1 ${modeName}: %s → 403 forbidden before the body is read, nothing changes`, async (_name, vars, secret) => {
      const before = await seed();
      const r = await hook(press('a:pub-1'), { env: { ...mode, ...vars }, secret });
      expect({ status: r.status, body: r.body, noStore: r.noStore }).toEqual({ status: 403, body: { error: 'forbidden' }, noStore: true });
      expect(r.request.bodyUsed).toBe(false);
      expect(await rowOf()).toEqual(before);
      expect(calls).toEqual([]);
      expect(await outbox()).toEqual([]);
    });
  }

  const strangers: Array<[string, unknown]> = [
    ['callback from another user', press('a:pub-1', { from: 999 })],
    ['callback in another chat', press('a:pub-1', { chat: 999 })],
    ['callback without message', press('a:pub-1', { message: false })],
    ['reply from another user', reply('No thanks', { from: 999 })],
    ['reply in another chat', reply('No thanks', { chat: 999 })],
  ];
  it.each(strangers)('W2 %s → 200, nothing changes, nothing sent', async (_name, update) => {
    for (const mode of [PROD, DEV]) {
      const before = await seed();
      expect(await reply200(update, { env: mode })).toEqual(OK);
      expect(await rowOf()).toEqual(before);
      await env.DB.prepare('DELETE FROM bookings').run();
    }
    expect(calls).toEqual([]);
    expect(await outbox()).toEqual([]);
  });

  const garbage: Array<[string, HookOptions & { update?: unknown }]> = [
    ['a body that is not JSON', { raw: '{"callback_query": ' }],
    ['JSON null', { raw: 'null' }],
    ['a JSON string', { raw: '"a:pub-1"' }],
    ['{}', { update: {} }],
    ['an edited message', { update: { update_id: 3, edited_message: reply('No thanks').message } }],
    ['a message that is not a reply', { update: reply('No thanks', { to: null }) }],
    ['a reply without text', { update: reply(undefined) }],
  ];
  it.each(garbage)('W3 %s → 200 and nothing else', async (_name, o) => {
    const before = await seed();
    expect(await reply200(o.update, o)).toEqual(OK);
    expect(await rowOf()).toEqual(before);
    expect(calls).toEqual([]);
  });

  const data: Array<[string, string | undefined]> = [
    ['x:<id>', 'x:pub-1'],
    ['a: without an id', 'a:'],
    ['missing data', undefined],
    ['a:<unknown id>', 'a:pub-unknown'],
    ['d:<unknown id>', 'd:pub-unknown'],
  ];
  it.each(data)('W4 callback data %s → one answer without text, nothing else', async (_name, value) => {
    const before = await seed();
    expect(await reply200(press(value))).toEqual(OK);
    expect(bot()).toEqual([answer()]);
    expect(google()).toEqual([]);
    expect(await rowOf()).toEqual(before);
  });
});

describe('Approve (A1–A9)', () => {
  it('A1 happy path: one fresh freeBusy for the slot, one event, confirmed, the pressed message edited', async () => {
    await seed();
    expect(await reply200(press('a:pub-1'))).toEqual(OK);
    const checks = calls.filter((c) => c.url === FREEBUSY_URL).map((c) => JSON.parse(c.body) as Json);
    expect(checks).toEqual([{ timeMin: new Date(START).toISOString(), timeMax: new Date(END).toISOString(), items: [{ id: CALENDAR_ID }] }]);
    expect(inserts()).toHaveLength(1);
    expect(await rowOf()).toMatchObject({
      status: 'confirmed',
      gcal_event_id: 'evt-1',
      meet_url: 'https://meet.google.com/abc-defg-hij',
      decided_at: NOW,
      decline_note: null,
    });
    expect(bot()).toEqual([edit(CONFIRMED, PRESSED, MEET_AND_CALENDAR()), answer()]);
  });

  it('A2 an events.insert answer without hangoutLink → confirmed with meet_url NULL, Calendar-only keyboard', async () => {
    insert = () => Response.json({ id: 'evt-2' });
    await seed();
    expect(await reply200(press('a:pub-1'))).toEqual(OK);
    expect(await rowOf()).toMatchObject({ status: 'confirmed', gcal_event_id: 'evt-2', meet_url: null, decided_at: NOW });
    expect(bot()).toEqual([edit(CONFIRMED, PRESSED, CALENDAR_ONLY), answer()]);
  });

  const overlaps: Array<[string, [number, number]]> = [
    ['1 min over the start', [START - 30 * MIN, START + MIN]],
    ['1 min over the end', [END - MIN, END + 30 * MIN]],
  ];
  it.each(overlaps)('A3 conflict, a busy block %s → no event, pending, CONFLICT replying to the pressed message', async (_name, block) => {
    freeBusy = () => busyAnswer([block]);
    const before = await seed();
    expect(await reply200(press('a:pub-1'))).toEqual(OK);
    expect(inserts()).toEqual([]);
    expect(await rowOf()).toEqual(before);
    expect(bot()).toEqual([replyText(CONFLICT, PRESSED), answer()]);
  });

  it('A4 busy blocks that only touch the slot, or sit in its 15-min buffer, are no conflict → confirmed', async () => {
    freeBusy = () => busyAnswer([[START - HOUR, START], [END, END + HOUR], [END + 5 * MIN, END + 10 * MIN]]);
    await seed();
    expect(await reply200(press('a:pub-1'))).toEqual(OK);
    expect(inserts()).toHaveLength(1);
    expect(await rowOf()).toMatchObject({ status: 'confirmed', gcal_event_id: 'evt-1' });
  });

  const failures: Array<[string, () => void]> = [
    ['freeBusy HTTP 500', () => (freeBusy = () => new Response('backend error', { status: 500 }))],
    [
      'a freeBusy calendar error naming the calendar',
      () => (freeBusy = () => Response.json({ calendars: { [CALENDAR_ID]: { errors: [{ domain: 'global', reason: 'notFound' }] } } })),
    ],
    ['events.insert HTTP 500', () => (insert = () => new Response('backend error', { status: 500 }))],
  ];
  it.each(failures)('A5 %s → pending, claim released, GOOGLE_ERROR; no calendar id or error text anywhere', async (_name, arrange) => {
    arrange();
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const before = await seed();
    expect(await reply200(press('a:pub-1'))).toEqual(OK);
    expect(await rowOf()).toEqual(before);
    expect(bot()).toEqual([answer(GOOGLE_ERROR)]);
    const logged = logs.flatMap((s) => s.mock.calls.flat().map(String)).join('\n');
    expect(logged).toContain('pub-1');
    expect(logged).toContain('GoogleError');
    for (const secretish of [CALENDAR_ID, 'notFound', 'answered', 'Ana Lee', 'ana@example.com']) {
      expect(logged).not.toContain(secretish);
      expect(JSON.stringify(bot())).not.toContain(secretish);
    }
  });

  it('A6 double press: the second press while the first holds the claim is BUSY; one event; a third says Already confirmed', async () => {
    let entered!: () => void;
    let release!: () => void;
    const inFreeBusy = new Promise<void>((resolve) => (entered = resolve));
    const held = new Promise<void>((resolve) => (release = resolve));
    freeBusy = async () => {
      entered();
      await held;
      return busyAnswer([]);
    };
    await seed();
    const first = reply200(press('a:pub-1'));
    await inFreeBusy;
    expect(await reply200(press('a:pub-1', { id: 'cq-2' }))).toEqual(OK);
    expect(bot()).toEqual([answer(BUSY, 'cq-2')]);
    release();
    expect(await first).toEqual(OK);
    expect(await reply200(press('a:pub-1', { id: 'cq-3' }))).toEqual(OK);
    expect(inserts()).toHaveLength(1);
    expect(await rowOf()).toMatchObject({ status: 'confirmed', gcal_event_id: 'evt-1' });
    expect(bot()).toEqual([answer(BUSY, 'cq-2'), edit(CONFIRMED, PRESSED, MEET_AND_CALENDAR()), answer(), answer('Already confirmed', 'cq-3')]);
  });

  const decided = DECIDED.flatMap((status) => (['a', 'd'] as const).map((action) => [status, action] as const));
  it.each(decided)('A7 a %s row, button %s → Already <status>; no Google, mail or edit; the row unchanged', async (status, action) => {
    const before = await seed({ status, decided_at: NOW - DAY, ...(status === 'confirmed' ? { gcal_event_id: 'evt-0' } : {}) });
    expect(await reply200(press(`${action}:pub-1`))).toEqual(OK);
    expect(bot()).toEqual([answer(`Already ${status}`)]);
    expect(google()).toEqual([]);
    expect(await rowOf()).toEqual(before);
  });

  it('A8 a claim younger than CLAIM_MS → BUSY and no Google call; one exactly CLAIM_MS old is taken over', async () => {
    const before = await seed({ decided_at: NOW - CLAIM_MS + 1 });
    expect(await reply200(press('a:pub-1'))).toEqual(OK);
    expect(bot()).toEqual([answer(BUSY)]);
    expect(google()).toEqual([]);
    expect(await rowOf()).toEqual(before);

    await env.DB.prepare('UPDATE bookings SET decided_at = ?').bind(NOW - CLAIM_MS).run();
    expect(await reply200(press('a:pub-1', { id: 'cq-2' }))).toEqual(OK);
    expect(await rowOf()).toMatchObject({ status: 'confirmed', gcal_event_id: 'evt-1', decided_at: NOW });
  });

  it('A9 lost claim: the row is cancelled while the event is created → the event is deleted, Already cancelled, no edit', async () => {
    insert = async () => {
      await env.DB.prepare("UPDATE bookings SET status = 'cancelled' WHERE public_id = 'pub-1'").run();
      return Response.json({ id: 'evt-9', hangoutLink: 'https://meet.google.com/abc-defg-hij' });
    };
    await seed();
    expect(await reply200(press('a:pub-1'))).toEqual(OK);
    const deletes = calls.filter((c) => c.method === 'DELETE');
    expect(deletes.map((c) => c.url)).toEqual([`${EVENT_URL}evt-9?sendUpdates=all`]);
    expect(bot()).toEqual([answer('Already cancelled')]);
    expect(await rowOf()).toMatchObject({ status: 'cancelled', gcal_event_id: null, meet_url: null, decided_at: NOW });
  });
});

describe('Decline button 2-step confirmation (D1, D2)', () => {
  it('D1 DEV: d: asks confirmation (dc:/db:); db: restores Approve/Decline; dc: declines, emails guest and edits message', async () => {
    await seed();
    // Step 1: d: swaps keyboard to Confirm decline / Back without mutating D1 or sending email
    expect(await reply200(press('d:pub-1'), { env: DEV })).toEqual(OK);
    expect(await rowOf()).toMatchObject({ status: 'pending', decline_note: null });
    let out = await outbox();
    expect(out.map((o) => o.kind)).toEqual(['telegram.editMessageText', 'telegram.answerCallbackQuery']);
    expect(JSON.parse(out[0].payload)).toMatchObject({ message_id: PRESSED, reply_markup: DECLINE_CONFIRM_KB('pub-1') });
    expect(JSON.parse(out[1].payload)).toEqual({ callback_query_id: 'cq-1', text: DECLINE_CONFIRM_TOAST });

    // Back (db:) restores Approve / Decline
    expect(await reply200(press('db:pub-1', { id: 'cq-back' }), { env: DEV })).toEqual(OK);
    out = await outbox();
    expect(JSON.parse(out[2].payload)).toMatchObject({ message_id: PRESSED, reply_markup: PENDING_KB('pub-1') });
    expect(JSON.parse(out[3].payload)).toEqual({ callback_query_id: 'cq-back' });

    // Step 2: Confirm decline (dc:) declines, emails guest, edits message
    await env.DB.prepare('DELETE FROM dev_outbox').run();
    expect(await reply200(press('dc:pub-1'), { env: DEV })).toEqual(OK);
    expect(await rowOf()).toMatchObject({ status: 'declined', decline_note: null, decided_at: NOW, gcal_event_id: null });
    out = await outbox();
    expect(out.map((o) => o.kind)).toEqual(['mail', 'telegram.editMessageText', 'telegram.answerCallbackQuery']);
    const mail = JSON.parse(out[0].payload) as Json;
    expect(mail.to).toBe('ana@example.com');
    expect(mail.subject).toMatch(/^About your call on /);
    expect(mail.text).not.toContain('Here’s my note:');
    expect(mail.text).toContain('Pick another time: https://book.example.com/');
    const { method: _e, ...edited } = edit(DECLINED);
    expect(JSON.parse(out[1].payload)).toEqual(edited);
    expect(JSON.parse(out[2].payload)).toEqual({ callback_query_id: 'cq-1' });
    expect(calls).toEqual([]);
  });

  it('D2 production, the email fails on dc: (RESEND_API_KEY unset) → pending, claim released, EMAIL_ERROR, no edit', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const before = await seed();
    expect(await reply200(press('dc:pub-1'))).toEqual(OK);
    expect(await rowOf()).toEqual(before);
    expect(bot()).toEqual([answer(EMAIL_ERROR)]);
  });
});

describe('Reply with a note (R1–R6)', () => {
  it('R1 DEV: declined with the cleaned note, emailed, the replied message edited, NOTE_SENT to the owner', async () => {
    await seed();
    const text = '  Sorry, I’m travelling that week.\r\nCould you pick a time in January?  ';
    const note = 'Sorry, I’m travelling that week.\nCould you pick a time in January?';
    expect(await reply200(reply(text), { env: DEV })).toEqual(OK);
    expect(await rowOf()).toMatchObject({ status: 'declined', decline_note: note, decided_at: NOW });
    const out = await outbox();
    expect(out.map((o) => o.kind)).toEqual(['mail', 'telegram.editMessageText', 'telegram.sendMessage']);
    const mail = JSON.parse(out[0].payload) as Json;
    expect(mail.to).toBe('ana@example.com');
    expect(mail.text).toContain('Here’s my note:');
    expect(mail.text).toContain(note);
    const { method: _e, ...edited } = edit(DECLINED);
    expect(JSON.parse(out[1].payload)).toEqual(edited);
    const { method: _s, ...sent } = replyText(NOTE_SENT);
    expect(JSON.parse(out[2].payload)).toEqual(sent);
  });

  const lengths: Array<[string, string, string | null]> = [
    ['exactly 1000 chars', 'a'.repeat(1000), 'a'.repeat(1000)],
    ['1000 chars inside spaces', ` ${'b'.repeat(1000)} `, 'b'.repeat(1000)],
    ['control and zero-width characters', '​hello\u0007 there‍‮', 'hello there'],
    ['1001 chars', 'c'.repeat(1001), null],
  ];
  it.each(lengths)('R2 DEV, a note of %s', async (_name, text, stored) => {
    const before = await seed();
    expect(await reply200(reply(text), { env: DEV })).toEqual(OK);
    const out = await outbox();
    if (stored === null) {
      expect(await rowOf()).toEqual(before);
      expect(out.map((o) => o.kind)).toEqual(['telegram.sendMessage']);
      const { method: _s, ...tooLong } = replyText(TOO_LONG);
      expect(JSON.parse(out[0].payload)).toEqual(tooLong);
    } else {
      expect(await rowOf()).toMatchObject({ status: 'declined', decline_note: stored });
      expect(out.map((o) => o.kind)).toEqual(['mail', 'telegram.editMessageText', 'telegram.sendMessage']);
    }
  });

  it('R2 DEV, a note of only control and zero-width characters → no output, no change', async () => {
    const before = await seed();
    expect(await reply200(reply('​\u0007‍ ‮'), { env: DEV })).toEqual(OK);
    expect(await rowOf()).toEqual(before);
    expect(await outbox()).toEqual([]);
  });

  it('R3 a reply to a message that is no request → HINT to the owner, no change', async () => {
    const before = await seed();
    expect(await reply200(reply('No thanks', { to: 12345 }))).toEqual(OK);
    expect(bot()).toEqual([replyText(HINT)]);
    expect(await rowOf()).toEqual(before);
  });

  it.each(DECIDED)('R4 a reply on a %s row, short or over 1000 chars → Already <status> (status before length); no mail; the row unchanged', async (status) => {
    const before = await seed({ status, decided_at: NOW - DAY });
    for (const note of ['No thanks', 'c'.repeat(1001)]) expect(await reply200(reply(note))).toEqual(OK);
    expect(bot()).toEqual([replyText(`Already ${status}`), replyText(`Already ${status}`)]);
    expect(await rowOf()).toEqual(before);
  });

  it('R5 a reply while the claim is held → BUSY; no mail; the row unchanged', async () => {
    const before = await seed({ decided_at: NOW - MIN });
    expect(await reply200(reply('No thanks'))).toEqual(OK);
    expect(bot()).toEqual([replyText(BUSY)]);
    expect(await rowOf()).toEqual(before);
  });

  it('R6 a reply without text (a photo with a caption) → no output, no change', async () => {
    const before = await seed();
    const { text: _t, ...photo } = { ...reply('unused').message, photo: [{ file_id: 'p', width: 1, height: 1 }], caption: 'No thanks' };
    expect(await reply200({ update_id: 4, message: photo })).toEqual(OK);
    expect(calls).toEqual([]);
    expect(await rowOf()).toEqual(before);
  });
});

describe('the acted message, changes in the middle of a decision, unexpected errors (P9, S4, claim release)', () => {
  /** dev_outbox rows as [kind, payload], in order. */
  const payloads = async () => (await outbox()).map((o) => [o.kind, JSON.parse(o.payload) as Json]);
  /** A Bot API call as answer(), replyText() and edit() describe it, as the DEV fake's dev_outbox row. */
  const asOutbox = ({ method, ...payload }: Json) => [`telegram.${String(method)}`, payload];
  const mailed = ['mail', expect.objectContaining({ to: 'ana@example.com' })];

  it.each([['a', null], ['a', 66], ['dc', null], ['dc', 66]] as const)(
    'P9 button %s on message 77 while the row stores tg_message_id %s → the pressed message is edited',
    async (action, stored) => {
      await seed({ tg_message_id: stored });
      expect(await reply200(press(`${action}:pub-1`), { env: DEV })).toEqual(OK);
      const edits = (await payloads()).filter(([kind]) => kind === 'telegram.editMessageText');
      expect(edits).toEqual([
        asOutbox(
          action === 'a'
            ? edit(CONFIRMED, PRESSED, MEET_AND_CALENDAR('https://meet.google.com/dev-xxxx'))
            : edit(DECLINED),
        ),
      ]);
    },
  );

  it('P9 reply: the stored tg_message_id moves while the email is sent → the replied message is edited', async () => {
    await seed();
    expect(await withTrigger(midDecision('UPDATE bookings SET tg_message_id = 66'), () => reply200(reply('No thanks'), { env: DEV }))).toEqual(OK);
    expect(await payloads()).toEqual([mailed, asOutbox(edit(DECLINED)), asOutbox(replyText(NOTE_SENT))]);
  });

  const takeover = `UPDATE bookings SET decided_at = ${NOW + CLAIM_MS}`; // a newer run took the stale claim over (P4)
  const takeovers: Array<[string, unknown[]]> = [
    ['a', [['google.create', { eventId: 'dev-pub-1', publicId: 'pub-1' }], ['google.delete', { eventId: 'dev-pub-1' }]]],
    ['dc', [mailed]],
  ];
  it.each(takeovers)(
    'S4 button %s: another claim takes the pending row over mid-decision → BUSY, the newer claim survives the release, no edit (Approve deletes its event)',
    async (action, steps) => {
      await seed();
      expect(await withTrigger(midDecision(takeover), () => reply200(press(`${action}:pub-1`), { env: DEV }))).toEqual(OK);
      expect(await payloads()).toEqual([...steps, asOutbox(answer(BUSY))]);
      expect(await rowOf()).toMatchObject({ status: 'pending', decided_at: NOW + CLAIM_MS, gcal_event_id: null, decline_note: null });
    },
  );

  it('P4 the clock moves while the event is created: the finish matches the claim time → confirmed, decided_at = the finish time', async () => {
    insert = () => {
      vi.setSystemTime(NOW + MIN); // claim at NOW, finish at NOW + MIN
      return Response.json({ id: 'evt-1', hangoutLink: 'https://meet.google.com/abc-defg-hij' });
    };
    await seed();
    expect(await reply200(press('a:pub-1'))).toEqual(OK);
    expect(await rowOf()).toMatchObject({ status: 'confirmed', gcal_event_id: 'evt-1', decided_at: NOW + MIN });
    expect(bot()).toEqual([edit(CONFIRMED, PRESSED, MEET_AND_CALENDAR()), answer()]);
    expect(calls.filter((c) => c.method === 'DELETE')).toEqual([]);
  });

  const cancelled: Array<[string, unknown, Json]> = [
    ['Decline confirm button', press('dc:pub-1'), answer('Already cancelled')],
    ['reply', reply('No thanks'), replyText('Already cancelled')],
  ];
  it.each(cancelled)('S4 %s: the row is cancelled while the email is sent → Already cancelled, no edit', async (_name, update, said) => {
    await seed();
    expect(await withTrigger(midDecision("UPDATE bookings SET status = 'cancelled'"), () => reply200(update, { env: DEV }))).toEqual(OK);
    expect(await payloads()).toEqual([mailed, asOutbox(said)]);
    expect(await rowOf()).toMatchObject({ status: 'cancelled', decline_note: null });
  });

  const SERVER_ERROR = { status: 500, body: { error: 'server', message: 'Something went wrong. Please try again.' }, noStore: true };
  const spyLogs = () => (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
  const logLines = (spies: ReturnType<typeof spyLogs>) => spies.flatMap((s) => s.mock.calls.map((args) => args.join(' ')));

  it('Approve, createEvent throws a plain Error (a call type it does not know) → 500 JSON, the claim released, no delete, one log line with the class only', async () => {
    const logs = spyLogs();
    const before = await seed({ type: 20 });
    const r = await hook(press('a:pub-1'));
    expect({ status: r.status, body: r.body, noStore: r.noStore }).toEqual(SERVER_ERROR);
    expect(await rowOf()).toEqual(before);
    expect(calls.filter((c) => c.method === 'DELETE')).toEqual([]);
    expect(bot()).toEqual([]);
    expect(logLines(logs)).toEqual(['POST /api/telegram failed (Error)']);
  });

  // READINESS S4 "Compensation rule" for the event Approve just created, cases (a)–(e), plus a failing delete (HTTP 500)
  // in (b) and (c). faultyDb wraps env.DB so that the finish step (finishDecision) or the re-read after it
  // (bookingByPublicId) throws from first(): before the statement runs, after its write applied (D1 can report an
  // error for a write it applied), or after another run's Approve put its own event (evt-2) on the row. Every DELETE
  // answer is held 50 ms and counted when it completes, so the count taken as the webhook answers shows the delete had
  // finished, not just started.
  class FinishFailed extends Error {}
  class ReadFailed extends Error {}
  type Fault = 'fails' | 'applies, then fails' | 'another run confirms, then fails';
  const faultyDb = (finish?: Fault, reread?: Fault): D1Database =>
    new Proxy(env.DB, {
      get: (db, key) =>
        key !== 'prepare'
          ? Reflect.get(db, key)
          : (sql: string) => {
              const statement = db.prepare(sql);
              const finishing = sql.startsWith('UPDATE bookings SET status');
              const fault = finishing ? finish : sql.startsWith('SELECT * FROM bookings WHERE public_id') ? reread : undefined;
              if (!fault) return statement;
              const bind = statement.bind.bind(statement);
              return Object.assign(statement, {
                bind: (...values: unknown[]) =>
                  Object.assign(bind(...values), {
                    first: async () => {
                      if (fault === 'applies, then fails') await bind(...values).first();
                      if (fault === 'another run confirms, then fails')
                        await db.prepare("UPDATE bookings SET status = 'confirmed', gcal_event_id = 'evt-2' WHERE public_id = 'pub-1'").run();
                      throw finishing ? new FinishFailed() : new ReadFailed();
                    },
                  }),
              });
            },
    });
  const DELETED = [`${EVENT_URL}evt-1?sendUpdates=all`];
  const FAILED = 'POST /api/telegram failed (FinishFailed)'; // the finish error, not the re-read's or the delete's
  const DELETE_FAILED = 'telegram pub-1: event delete failed (GoogleError)';
  const rowConfirmed = { status: 'confirmed', gcal_event_id: 'evt-1', decided_at: NOW };
  const rowReleased = { status: 'pending', gcal_event_id: null, decided_at: null };
  const rowCancelled = { status: 'cancelled', gcal_event_id: null, decided_at: NOW };
  type Case = {
    name: string;
    finish?: Fault;
    reread?: Fault;
    lost?: boolean;
    deleteFails?: boolean;
    answer: Json;
    said: Json[];
    deleted: string[];
    row: Json;
    logs: string[];
  };
  const compensation: Case[] = [
    { name: '(a) finish returns the row → event kept, confirmed', answer: OK, said: [edit(CONFIRMED, PRESSED, MEET_AND_CALENDAR()), answer()], deleted: [], row: rowConfirmed, logs: [] },
    { name: '(b) lost claim → event deleted, Already cancelled', lost: true, answer: OK, said: [answer('Already cancelled')], deleted: DELETED, row: rowCancelled, logs: [] },
    {
      name: '(b) lost claim, the delete fails → logged, Already cancelled all the same',
      lost: true,
      deleteFails: true,
      answer: OK,
      said: [answer('Already cancelled')],
      deleted: DELETED,
      row: rowCancelled,
      logs: [DELETE_FAILED],
    },
    { name: '(c) finish throws, write not applied → event deleted, 500', finish: 'fails', answer: SERVER_ERROR, said: [], deleted: DELETED, row: rowReleased, logs: [FAILED] },
    {
      name: '(c) finish throws, write not applied, the delete fails → logged, the finish error still propagates',
      finish: 'fails',
      deleteFails: true,
      answer: SERVER_ERROR,
      said: [],
      deleted: DELETED,
      row: rowReleased,
      logs: [DELETE_FAILED, FAILED],
    },
    {
      name: '(c) finish throws, the row holds another run’s event (evt-2) → evt-1 deleted, evt-2 kept, 500',
      finish: 'another run confirms, then fails',
      answer: SERVER_ERROR,
      said: [],
      deleted: DELETED,
      row: { status: 'confirmed', gcal_event_id: 'evt-2' },
      logs: [FAILED],
    },
    { name: '(d) finish throws, write applied → event kept, 500', finish: 'applies, then fails', answer: SERVER_ERROR, said: [], deleted: [], row: rowConfirmed, logs: [FAILED] },
    { name: '(e) finish throws and the re-read throws → event kept (state unknown), 500', finish: 'fails', reread: 'fails', answer: SERVER_ERROR, said: [], deleted: [], row: rowReleased, logs: [FAILED] },
  ];
  it.each(compensation.map((c): [string, Case] => [c.name, c]))('Approve, compensation rule %s', async (_name, c) => {
    const logs = spyLogs();
    let completed = 0;
    remove = async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      completed += 1;
      return new Response(null, { status: c.deleteFails ? 500 : 204 });
    };
    if (c.lost) {
      insert = async () => {
        await env.DB.prepare("UPDATE bookings SET status = 'cancelled' WHERE public_id = 'pub-1'").run();
        return Response.json({ id: 'evt-1', hangoutLink: 'https://meet.google.com/abc-defg-hij' });
      };
    }
    await seed();
    const r = await hook(press('a:pub-1'), { env: { ...PROD, DB: faultyDb(c.finish, c.reread) } });
    const completedAtAnswer = completed;
    expect({ status: r.status, body: r.body, noStore: r.noStore }).toEqual(c.answer);
    expect(calls.filter((x) => x.method === 'DELETE').map((x) => x.url)).toEqual(c.deleted);
    expect(completedAtAnswer).toBe(c.deleted.length);
    expect(bot()).toEqual(c.said);
    expect(await rowOf()).toMatchObject(c.row);
    expect(logLines(logs)).toEqual(c.logs);
  });
});

// The DEV walkthrough record (docs/autopilot/notes/L6/walkthrough.md): every dev_outbox row of C8 in order, ids
// normalised, mail rows shown as to + subject + whether a note is included.
const WALKTHROUGH = [
  "#1 telegram.new {\"publicId\":\"<id-A>\"}",
  "#2 mail {\"to\":\"ana@example.com\",\"subject\":\"I got your request for Tue, Jan 12\",\"note\":false}",
  "#3 telegram.sendMessage {\"chat_id\":\"424242\",\"text\":\"New call request · Quick chat, 30 min\\n\\nTue 12 Jan · 10:00–10:30 UTC\\n11:00 AM in Paris for the guest\\n\\nAna Lee · ana@example.com\\n\\n“Slow travel and the books that changed my mind”\\n\\nExpires in 24 hours if you don’t decide. Reply to this message to decline with a note.\",\"reply_markup\":{\"inline_keyboard\":[[{\"text\":\"Approve\",\"callback_data\":\"a:<id-A>\"},{\"text\":\"Decline\",\"callback_data\":\"d:<id-A>\"}],[{\"text\":\"Open that day in Google Calendar\",\"url\":\"https://calendar.google.com/calendar/r/day/2027/1/12\"}]]},\"link_preview_options\":{\"is_disabled\":true}}",
  "#4 google.create {\"eventId\":\"dev-<id-A>\",\"publicId\":\"<id-A>\",\"description\":\"Topic: Slow travel and the books that changed my mind\\n\\nNeed to make changes?\\nReschedule: https://book.example.com/reschedule?id=<id-A>&amp;token=<token>\\nCancel: https://book.example.com/cancel?id=<id-A>&amp;token=<token>\"}",
  "#5 telegram.editMessageText {\"chat_id\":\"424242\",\"message_id\":<msg-A>,\"text\":\"New call request · Quick chat, 30 min\\n\\nTue 12 Jan · 10:00–10:30 UTC\\n11:00 AM in Paris for the guest\\n\\nAna Lee · ana@example.com\\n\\n“Slow travel and the books that changed my mind”\\n\\nApproved. Invite with Meet link sent to ana@example.com.\",\"reply_markup\":{\"inline_keyboard\":[[{\"text\":\"Join Google Meet\",\"url\":\"https://meet.google.com/dev-xxxx\"}],[{\"text\":\"Open that day in Google Calendar\",\"url\":\"https://calendar.google.com/calendar/r/day/2027/1/12\"}]]},\"link_preview_options\":{\"is_disabled\":true}}",
  "#6 telegram.answerCallbackQuery {\"callback_query_id\":\"cq-1\"}",
  "#7 telegram.new {\"publicId\":\"<id-B>\"}",
  "#8 mail {\"to\":\"bao@example.com\",\"subject\":\"I got your request for Wed, Jan 13\",\"note\":false}",
  "#9 telegram.sendMessage {\"chat_id\":\"424242\",\"text\":\"New call request · Quick chat, 30 min\\n\\nWed 13 Jan · 10:00–10:30 UTC\\n11:00 AM in Paris for the guest\\n\\nBao Tran · bao@example.com\\n\\n“Slow travel and the books that changed my mind”\\n\\nExpires in 24 hours if you don’t decide. Reply to this message to decline with a note.\",\"reply_markup\":{\"inline_keyboard\":[[{\"text\":\"Approve\",\"callback_data\":\"a:<id-B>\"},{\"text\":\"Decline\",\"callback_data\":\"d:<id-B>\"}],[{\"text\":\"Open that day in Google Calendar\",\"url\":\"https://calendar.google.com/calendar/r/day/2027/1/13\"}]]},\"link_preview_options\":{\"is_disabled\":true}}",
  "#10 telegram.editMessageText {\"chat_id\":\"424242\",\"message_id\":<msg-B>,\"text\":\"New call request · Quick chat, 30 min\\n\\nWed 13 Jan · 10:00–10:30 UTC\\n11:00 AM in Paris for the guest\\n\\nBao Tran · bao@example.com\\n\\n“Slow travel and the books that changed my mind”\\n\\nExpires in 24 hours if you don’t decide. Reply to this message to decline with a note.\",\"reply_markup\":{\"inline_keyboard\":[[{\"text\":\"Confirm decline\",\"callback_data\":\"dc:<id-B>:r0\"},{\"text\":\"Back\",\"callback_data\":\"db:<id-B>:r0\"}],[{\"text\":\"Open that day in Google Calendar\",\"url\":\"https://calendar.google.com/calendar/r/day/2027/1/13\"}]]},\"link_preview_options\":{\"is_disabled\":true}}",
  "#11 telegram.answerCallbackQuery {\"callback_query_id\":\"cq-1\",\"text\":\"Confirm decline, or reply to this message with a note.\"}",
  "#12 mail {\"to\":\"bao@example.com\",\"subject\":\"About your call on Wed, Jan 13\",\"note\":false}",
  "#13 telegram.editMessageText {\"chat_id\":\"424242\",\"message_id\":<msg-B>,\"text\":\"New call request · Quick chat, 30 min\\n\\nWed 13 Jan · 10:00–10:30 UTC\\n11:00 AM in Paris for the guest\\n\\nBao Tran · bao@example.com\\n\\n“Slow travel and the books that changed my mind”\\n\\nDeclined. Bao Tran has been emailed and the time is free again.\",\"reply_markup\":{\"inline_keyboard\":[[{\"text\":\"Open that day in Google Calendar\",\"url\":\"https://calendar.google.com/calendar/r/day/2027/1/13\"}]]},\"link_preview_options\":{\"is_disabled\":true}}",
  "#14 telegram.answerCallbackQuery {\"callback_query_id\":\"cq-1\"}",
  "#15 telegram.new {\"publicId\":\"<id-C>\"}",
  "#16 mail {\"to\":\"chi@example.com\",\"subject\":\"I got your request for Thu, Jan 14\",\"note\":false}",
  "#17 telegram.sendMessage {\"chat_id\":\"424242\",\"text\":\"New call request · Quick chat, 30 min\\n\\nThu 14 Jan · 10:00–10:30 UTC\\n11:00 AM in Paris for the guest\\n\\nChi Nguyen · chi@example.com\\n\\n“Slow travel and the books that changed my mind”\\n\\nExpires in 24 hours if you don’t decide. Reply to this message to decline with a note.\",\"reply_markup\":{\"inline_keyboard\":[[{\"text\":\"Approve\",\"callback_data\":\"a:<id-C>\"},{\"text\":\"Decline\",\"callback_data\":\"d:<id-C>\"}],[{\"text\":\"Open that day in Google Calendar\",\"url\":\"https://calendar.google.com/calendar/r/day/2027/1/14\"}]]},\"link_preview_options\":{\"is_disabled\":true}}",
  "#18 mail {\"to\":\"chi@example.com\",\"subject\":\"About your call on Thu, Jan 14\",\"note\":true}",
  "#19 telegram.editMessageText {\"chat_id\":\"424242\",\"message_id\":<msg-C>,\"text\":\"New call request · Quick chat, 30 min\\n\\nThu 14 Jan · 10:00–10:30 UTC\\n11:00 AM in Paris for the guest\\n\\nChi Nguyen · chi@example.com\\n\\n“Slow travel and the books that changed my mind”\\n\\nDeclined. Chi Nguyen has been emailed and the time is free again.\",\"reply_markup\":{\"inline_keyboard\":[[{\"text\":\"Open that day in Google Calendar\",\"url\":\"https://calendar.google.com/calendar/r/day/2027/1/14\"}]]},\"link_preview_options\":{\"is_disabled\":true}}",
  "#20 telegram.sendMessage {\"chat_id\":\"424242\",\"text\":\"Declined and sent your note to Chi Nguyen. The time is free again.\",\"link_preview_options\":{\"is_disabled\":true},\"reply_parameters\":{\"message_id\":88,\"allow_sending_without_reply\":true}}",
  "#21 telegram.answerCallbackQuery {\"callback_query_id\":\"cq-2\",\"text\":\"Already confirmed\"}",
];

describe('DEV walkthrough (C8)', () => {
  const day = (n: number) => formatInZone(NOW + n * DAY, HOST_TIME_ZONE).slice(0, 10);
  const startOf = (n: number) => new Date(hostTimeToMs(day(n), 10 * 60)).toISOString().replace('.000Z', 'Z');

  /** POST /api/bookings in DEV: Quick chat at 10:00 host `n` days ahead; returns the stored row. */
  async function book(n: number, name: string, email: string) {
    const ctx = createExecutionContext();
    const body = { type: 30, start: startOf(n), name, email, language: 'en', topic: 'Slow travel and the books that changed my mind', tz: 'Europe/Paris', website: '', elapsed: 5000 };
    const headers = { 'content-type': 'application/json', origin: LOCAL, 'cf-connecting-ip': `198.51.100.${n}` };
    const res = await worker.fetch(new Request(`${LOCAL}/api/bookings`, { method: 'POST', headers, body: JSON.stringify(body) }), DEV, ctx);
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(201);
    const { publicId } = (await res.json()) as { publicId: string };
    return (await rowOf(publicId))!;
  }

  it('C8 book → Approve; book → Decline; book → reply with a note; a double press', async () => {
    const steps: string[][] = [];
    let seen = 0;
    const step = async () => {
      const out = await outbox();
      steps.push(out.slice(seen).map((o) => o.kind).sort());
      seen = out.length;
    };

    const a = await book(8, 'Ana Lee', 'ana@example.com');
    await step();
    const callbackOn = (row: Json) => ({ ...press(), callback_query: { ...press().callback_query, message: { message_id: row.tg_message_id, chat: { id: OWNER } } } });
    expect(await reply200({ ...callbackOn(a), callback_query: { ...callbackOn(a).callback_query, data: `a:${a.public_id}` } }, { env: DEV })).toEqual(OK);
    await step();

    const b = await book(9, 'Bao Tran', 'bao@example.com');
    await step();
    expect(await reply200({ ...callbackOn(b), callback_query: { ...callbackOn(b).callback_query, data: `d:${b.public_id}` } }, { env: DEV })).toEqual(OK);
    await step();
    expect(await reply200({ ...callbackOn(b), callback_query: { ...callbackOn(b).callback_query, data: `dc:${b.public_id}` } }, { env: DEV })).toEqual(OK);
    await step();

    const c = await book(10, 'Chi Nguyen', 'chi@example.com');
    await step();
    expect(await reply200(reply('Sorry, I’m away that week. Could you pick a time in February?', { to: c.tg_message_id as number }), { env: DEV })).toEqual(OK);
    await step();

    expect(await reply200({ ...callbackOn(a), callback_query: { ...callbackOn(a).callback_query, id: 'cq-2', data: `a:${a.public_id}` } }, { env: DEV })).toEqual(OK);
    await step();

    const booked = ['mail', 'telegram.new', 'telegram.sendMessage'];
    expect(steps).toEqual([
      booked,
      ['google.create', 'telegram.answerCallbackQuery', 'telegram.editMessageText'],
      booked,
      ['telegram.answerCallbackQuery', 'telegram.editMessageText'],
      ['mail', 'telegram.answerCallbackQuery', 'telegram.editMessageText'],
      booked,
      ['mail', 'telegram.editMessageText', 'telegram.sendMessage'],
      ['telegram.answerCallbackQuery'],
    ]);
    expect(await rowOf(a.public_id as string)).toMatchObject({ status: 'confirmed', gcal_event_id: `dev-${a.public_id}` });
    expect(await rowOf(b.public_id as string)).toMatchObject({ status: 'declined', decline_note: null });
    expect(await rowOf(c.public_id as string)).toMatchObject({ status: 'declined', decline_note: 'Sorry, I’m away that week. Could you pick a time in February?' });
    const out = await outbox();
    expect(JSON.parse(out[out.length - 1].payload)).toEqual({ callback_query_id: 'cq-2', text: 'Already confirmed' });
    expect(calls).toEqual([]);

    // The whole outbox as recorded in docs/autopilot/notes/L6/walkthrough.md.
    const names: Array<[string, string]> = [];
    for (const [row, label] of [[a, 'A'], [b, 'B'], [c, 'C']] as const) {
      names.push([String(row.public_id), `<id-${label}>`], [`"message_id":${row.tg_message_id}`, `"message_id":<msg-${label}>`]);
    }
    const normalise = (text: string) => names.reduce((t, [from, to]) => t.split(from).join(to), text).replace(/token=[A-Za-z0-9_-]{43}/g, 'token=<token>');
    const lines = out.map((o, i) => {
      const payload = JSON.parse(o.payload) as Json;
      const shown = o.kind === 'mail' ? { to: payload.to, subject: payload.subject, note: String(payload.text).includes('Here’s my note:') } : payload;
      return normalise(`#${i + 1} ${o.kind} ${JSON.stringify(shown)}`);
    });
    expect(lines).toEqual(WALKTHROUGH);
  });
});
