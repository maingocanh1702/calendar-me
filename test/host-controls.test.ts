// Phase 2 host controls: settings (bookings_paused, pause_message, daily_cap), date_overrides (fail-closed when
// migration 0003 is absent), slot engine (OPEN_WINDOWS, dailyCap, paused, dateOverrides), insertIfFree dynamic cap,
// API pause/cap/override contracts, frontend parsePauseState, and Telegram commands (/status, /pause, /resume, /cap,
// /off, /hours, /clear, /help) + reply-vs-command isolation.
import { applyD1Migrations, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parsePauseState } from '../src/client/book-time-step';
import { DAILY_CAP_CHOICES, DEFAULT_OPEN_WINDOWS, HOST_TIME_ZONE } from '../src/data/meet';
import { insertIfFree } from '../src/worker/lib/db';
import type { Env } from '../src/worker/lib/env';
import {
  clearDateOverride,
  DEFAULT_HOST_SETTINGS,
  getDateOverrides,
  getHostSettings,
  setBookingsPaused,
  setDailyCap,
  setDateHours,
  setDateOff,
} from '../src/worker/lib/settings';
import { computeSlots, SlotsInputError } from '../src/worker/lib/slots';
import { formatInZone, hostTimeToMs } from '../src/worker/lib/time';
import { parseHoursArg } from '../src/worker/routes/telegram';

type Worker = (typeof import('../src/worker/index'))['default'];
type Json = Record<string, unknown>;

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.parse('2027-01-04T12:00:00Z'); // Mon 4 Jan 2027, 12:00 host time (UTC)
const SITE = 'https://book.example.com';
const LOCAL = 'http://localhost';
const OWNER = 424242;
const SECRET = 'test-webhook-secret';
const BOT = 'test-bot-token';
const BOT_API = `https://api.telegram.org/bot${BOT}/`;
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FREEBUSY_URL = 'https://www.googleapis.com/calendar/v3/freeBusy';
const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const OWN_MSG = 88;
const MENU_MSG = 66;
const REQUEST_MSG = 77;

const PROD: Env = {
  ...env,
  DEV_MODE: undefined,
  SITE_URL: SITE,
  IP_SALT: 'test-salt',
  TURNSTILE_SECRET: 'test-turnstile',
  GOOGLE_CLIENT_ID: 'test-client',
  GOOGLE_CLIENT_SECRET: 'test-secret',
  GOOGLE_REFRESH_TOKEN: 'test-refresh',
  GOOGLE_CALENDAR_IDS: 'primary',
  RESEND_API_KEY: undefined,
  TELEGRAM_BOT_TOKEN: BOT,
  TELEGRAM_CHAT_ID: String(OWNER),
  TELEGRAM_WEBHOOK_SECRET: SECRET,
};
const DEV: Env = { ...PROD, DEV_MODE: '1', TELEGRAM_BOT_TOKEN: undefined };

const day = (n: number) => formatInZone(NOW + n * DAY, HOST_TIME_ZONE).slice(0, 10);
const at = (date: string, hhmm: string) => hostTimeToMs(date, Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3)));
const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');
const D = day(8); // 2027-01-12, clear of DEV fake-busy blocks

let worker: Worker;
let calls: Array<{ url: string; body: string }>;
let freeBusy: () => Response | Promise<Response>;

const busyAnswer = (blocks: Array<[number, number]>) =>
  Response.json({
    calendars: { primary: { busy: blocks.map(([s, e]) => ({ start: new Date(s).toISOString(), end: new Date(e).toISOString() })) } },
  });

function barrier(n: number) {
  let waiting = 0;
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  return async () => {
    if (++waiting >= n) open();
    await gate;
    return busyAnswer([]);
  };
}

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM settings'),
    env.DB.prepare('DELETE FROM date_overrides'),
    env.DB.prepare('DELETE FROM bookings'),
    env.DB.prepare('DELETE FROM dev_outbox'),
  ]);
  calls = [];
  freeBusy = () => busyAnswer([]);
  vi.stubGlobal('fetch', async (resource: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(resource, init);
    const body = request.url.startsWith(BOT_API) || request.url === FREEBUSY_URL ? await request.text() : '';
    const call = { url: request.url, body };
    calls.push(call);
    if (call.url === TOKEN_URL) return Response.json({ access_token: 'test-access', expires_in: 3600 });
    if (call.url === FREEBUSY_URL) return freeBusy();
    if (call.url === SITEVERIFY_URL) return Response.json({ success: true });
    if (call.url.startsWith(BOT_API)) {
      return Response.json({ ok: true, result: call.url.endsWith('/sendMessage') ? { message_id: 900 + calls.length } : true });
    }
    throw new Error(`unexpected fetch ${call.url}`);
  });
  vi.spyOn(console, 'log').mockImplementation(() => {});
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

const bot = (): Array<Json & { method: string }> =>
  calls.filter((c) => c.url.startsWith(BOT_API)).map((c) => ({ method: c.url.slice(BOT_API.length), ...(JSON.parse(c.body) as Json) }));
const outbox = async () =>
  (await env.DB.prepare('SELECT kind, payload FROM dev_outbox ORDER BY id').all<{ kind: string; payload: string }>()).results;

async function hook(update: unknown, o: { env?: Env; secret?: string | null } = {}) {
  const mode = o.env ?? PROD;
  const headers = new Headers({ 'content-type': 'application/json' });
  if (o.secret !== null) headers.set('x-telegram-bot-api-secret-token', o.secret ?? SECRET);
  const base = mode.DEV_MODE === '1' ? LOCAL : SITE;
  const request = new Request(`${base}/api/telegram`, { method: 'POST', headers, body: JSON.stringify(update) });
  const res = await worker.fetch(request, mode, createExecutionContext());
  return { status: res.status, body: (await res.json()) as Json };
}

const message = (text: string, o: { from?: number; chat?: number; to?: number } = {}) => ({
  update_id: 10,
  message: {
    message_id: OWN_MSG,
    from: { id: o.from ?? OWNER, is_bot: false, first_name: 'Owner' },
    chat: { id: o.chat ?? OWNER, type: 'private' },
    date: 1,
    text,
    ...(o.to === undefined ? {} : { reply_to_message: { message_id: o.to, chat: { id: OWNER }, date: 1 } }),
  },
});

const press = (data: string, o: { from?: number; chat?: number } = {}) => ({
  update_id: 11,
  callback_query: {
    id: 'cq-10',
    from: { id: o.from ?? OWNER, is_bot: false, first_name: 'Owner' },
    message: { message_id: MENU_MSG, chat: { id: o.chat ?? OWNER, type: 'private' }, date: 1, text: 'Control menu' },
    chat_instance: '1',
    data,
  },
});

let ipSeq = 0;
async function submitBooking(overrides: Record<string, unknown> = {}, mode: Env = DEV) {
  const base = mode.DEV_MODE === '1' ? LOCAL : SITE;
  const body = {
    type: 30,
    start: iso(at(D, '10:00')),
    name: 'Ana Lee',
    email: `ana${++ipSeq}@example.com`,
    language: 'en',
    topic: 'Slow travel and the books that changed my mind',
    tz: 'Europe/Paris',
    token: 'test-token',
    website: '',
    elapsed: 5000,
    ...overrides,
  };
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`${base}/api/bookings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, 'cf-connecting-ip': `198.51.100.${ipSeq}` },
      body: JSON.stringify(body),
    }),
    mode,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return { status: res.status, body: (await res.json()) as Json };
}

async function getSlots(from: string, to: string, type = 30, mode: Env = DEV) {
  const base = mode.DEV_MODE === '1' ? LOCAL : SITE;
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`${base}/api/slots?type=${type}&from=${from}&to=${to}`), mode, ctx);
  await waitOnExecutionContext(ctx);
  return { status: res.status, body: (await res.json()) as Json };
}

describe('settings.ts & date_overrides (fail-closed + validation)', () => {
  it('HC1 getHostSettings returns defaults on empty table and ignores corrupt values', async () => {
    expect(await getHostSettings(env.DB)).toEqual(DEFAULT_HOST_SETTINGS);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('notice_hours', '99', ?)").bind(NOW),
      env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('bookings_paused', 'yes', ?)").bind(NOW),
      env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('pause_message', 'Stale note', ?)").bind(NOW),
      env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('daily_cap', '7', ?)").bind(NOW),
    ]);
    expect(await getHostSettings(env.DB)).toEqual(DEFAULT_HOST_SETTINGS);
  });

  it('HC2 setBookingsPaused & setDailyCap round-trip and enforce bounds', async () => {
    await setBookingsPaused(env.DB, true, '  Travelling \u0007 until Dec 28  ', NOW);
    await setDailyCap(env.DB, 5, NOW);
    expect(await getHostSettings(env.DB)).toEqual({
      noticeHours: 24,
      paused: true,
      pauseMessage: 'Travelling until Dec 28',
      dailyCap: 5,
    });
    await expect(setBookingsPaused(env.DB, true, 'a'.repeat(201), NOW)).rejects.toThrow(RangeError);
    await setBookingsPaused(env.DB, false, 'ignored on resume', NOW + 1000);
    expect(await getHostSettings(env.DB)).toMatchObject({ paused: false, pauseMessage: '' });
    for (const bad of [0, 7, -1, 2.5, NaN, Infinity, '3' as unknown as number]) {
      await expect(setDailyCap(env.DB, bad, NOW)).rejects.toThrow(RangeError);
    }
    expect((await getHostSettings(env.DB)).dailyCap).toBe(5);
  });

  it('HC3 date_overrides round-trip (off, custom split, clear) and ignore corrupt windows_json', async () => {
    await setDateOff(env.DB, '2027-01-10', NOW);
    await setDateHours(
      env.DB,
      '2027-01-11',
      [
        { startMin: 14 * 60, endMin: 16 * 60 },
        { startMin: 10 * 60, endMin: 12 * 60 },
      ],
      NOW,
    );
    await env.DB.prepare("INSERT INTO date_overrides (host_date, mode, windows_json, updated_at) VALUES ('2027-01-12', 'custom', 'not-json', ?)")
      .bind(NOW)
      .run();

    const map = await getDateOverrides(env.DB, '2027-01-10', '2027-01-12');
    expect(map).toEqual({
      '2027-01-10': { mode: 'off' },
      '2027-01-11': {
        mode: 'custom',
        windows: [
          { startMin: 600, endMin: 720 },
          { startMin: 840, endMin: 960 },
        ],
      },
    });
    expect(await clearDateOverride(env.DB, '2027-01-10')).toBe(true);
    expect(await clearDateOverride(env.DB, '2027-01-10')).toBe(false);
    await expect(setDateOff(env.DB, '2027-02-30', NOW)).rejects.toThrow(RangeError);
    await expect(setDateHours(env.DB, '2027-01-15', [{ startMin: 615, endMin: 720 }], NOW)).rejects.toThrow(RangeError);
  });

  it('HC4 fail-closed when migration 0003 (date_overrides) is NOT applied: reads default {} and /api/slots still works', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await env.DB.prepare('ALTER TABLE date_overrides RENAME TO date_overrides_away').run();
    try {
      expect(await getDateOverrides(env.DB, D, D)).toEqual({});
      const res = await getSlots(D, D, 30, DEV);
      expect(res.status).toBe(200);
      expect((res.body.slots as unknown[]).length).toBe(16);
      expect(res.body.paused).toBe(false);
    } finally {
      await env.DB.prepare('ALTER TABLE date_overrides_away RENAME TO date_overrides').run();
    }
    const logged = error.mock.calls.flat().map(String).join('\n');
    expect(logged).toMatch(/settings: date_overrides read failed \(\w+\)/);
    expect(logged).not.toContain('no such table');
  });
});

describe('computeSlots & insertIfFree (OPEN_WINDOWS, dailyCap, paused, dateOverrides)', () => {
  it('HC5 DEFAULT_OPEN_WINDOWS keeps 09:00–17:00 and openWindows supports split lunch breaks', () => {
    expect(DEFAULT_OPEN_WINDOWS).toEqual([{ startMin: 9 * 60, endMin: 17 * 60 }]);
    expect(DAILY_CAP_CHOICES).toEqual([1, 2, 3, 4, 5, 6]);
    const split = computeSlots({
      type: 60,
      nowMs: NOW,
      rangeStartDate: D,
      rangeEndDate: D,
      busy: [],
      pending: [],
      bookedPerHostDay: {},
      openWindows: [
        { startMin: 9 * 60, endMin: 12 * 60 },
        { startMin: 13 * 60 + 30, endMin: 17 * 60 },
      ],
    });
    const starts = split.map((s) => formatInZone(s.start, HOST_TIME_ZONE).slice(11));
    // 11:30 excluded (ends 12:30 > 12:00); afternoon resumes at 13:30..16:00.
    expect(starts).toEqual(['09:00', '09:30', '10:00', '10:30', '11:00', '13:30', '14:00', '14:30', '15:00', '15:30', '16:00']);
  });

  it('HC6 computeSlots handles paused, dailyCap, dateOverrides off/custom, and rejects invalid inputs', () => {
    expect(
      computeSlots({
        type: 30,
        nowMs: NOW,
        rangeStartDate: D,
        rangeEndDate: D,
        busy: [],
        pending: [],
        bookedPerHostDay: {},
        paused: true,
      }),
    ).toEqual([]);
    expect(
      computeSlots({
        type: 30,
        nowMs: NOW,
        rangeStartDate: D,
        rangeEndDate: D,
        busy: [],
        pending: [],
        bookedPerHostDay: { [D]: 1 },
        dailyCap: 1,
      }),
    ).toEqual([]);
    const custom = computeSlots({
      type: 30,
      nowMs: NOW,
      rangeStartDate: D,
      rangeEndDate: day(9),
      busy: [],
      pending: [],
      bookedPerHostDay: {},
      dateOverrides: {
        [D]: { mode: 'off' },
        [day(9)]: {
          mode: 'custom',
          windows: [
            { startMin: 10 * 60, endMin: 11 * 60 },
            { startMin: 18 * 60, endMin: 19 * 60 },
          ],
        },
      },
    });
    expect(custom.map((s) => formatInZone(s.start, HOST_TIME_ZONE))).toEqual([
      `${day(9)} 10:00`,
      `${day(9)} 10:30`,
      `${day(9)} 18:00`,
      `${day(9)} 18:30`,
    ]);
    expect(() =>
      computeSlots({
        type: 30,
        nowMs: NOW,
        rangeStartDate: D,
        rangeEndDate: D,
        busy: [],
        pending: [],
        bookedPerHostDay: {},
        dailyCap: -1,
      }),
    ).toThrow(SlotsInputError);
  });

  it('HC7 insertIfFree enforces dynamic dailyCap (1 and 5) and rejects invalid caps', async () => {
    const dayBounds = { start: at(D, '00:00'), end: at(day(9), '00:00') };
    const mk = (idx: number, hhmm: string) => ({
      public_id: `dyn-${idx}`,
      type: 30,
      start_utc: at(D, hhmm),
      end_utc: at(D, hhmm) + 30 * MIN,
      guest_name: 'Guest',
      guest_email: `g${idx}@example.com`,
      guest_tz: 'UTC',
      language: 'en' as const,
      topic: 'Dynamic cap verification booking',
      link: null,
      cancel_token_hash: `hash-${idx}`,
      ip_hash: `ip-${idx}`,
      created_at: NOW,
      expires_at: NOW + DAY,
    });
    expect((await insertIfFree(env.DB, mk(1, '09:00'), dayBounds, 1))?.public_id).toBe('dyn-1');
    expect(await insertIfFree(env.DB, mk(2, '10:00'), dayBounds, 1)).toBeNull();
    // Raising cap to 5 allows slots 2..5 and blocks slot 6.
    expect((await insertIfFree(env.DB, mk(2, '10:00'), dayBounds, 5))?.public_id).toBe('dyn-2');
    expect((await insertIfFree(env.DB, mk(3, '11:00'), dayBounds, 5))?.public_id).toBe('dyn-3');
    expect((await insertIfFree(env.DB, mk(4, '12:00'), dayBounds, 5))?.public_id).toBe('dyn-4');
    expect((await insertIfFree(env.DB, mk(5, '13:00'), dayBounds, 5))?.public_id).toBe('dyn-5');
    expect(await insertIfFree(env.DB, mk(6, '14:00'), dayBounds, 5)).toBeNull();
    expect(() => insertIfFree(env.DB, mk(7, '15:00'), dayBounds, -1)).toThrow(RangeError);
  });
});

describe('Telegram host controls & API integration (/status, /pause, /resume, /cap, /off, /hours, /clear, /help)', () => {
  it('HC8 /pause [reason] blocks /api/slots (without Google call) and /api/bookings (409 paused); p:0 & /resume reopen', async () => {
    expect(await hook(message('/pause Travelling until Dec 28'))).toEqual({ status: 200, body: { ok: true } });
    expect(bot()).toEqual([
      expect.objectContaining({
        method: 'sendMessage',
        text: 'Bookings are now paused.\nMessage: Travelling until Dec 28',
        reply_markup: { inline_keyboard: [[{ text: 'Resume bookings', callback_data: 'p:0' }]] },
      }),
    ]);
    expect(calls[0].body).not.toContain('parse_mode');

    const slotsRes = await getSlots(D, D, 30, PROD);
    expect(slotsRes.status).toBe(200);
    expect(slotsRes.body).toMatchObject({ paused: true, pauseMessage: 'Travelling until Dec 28', slots: [] });
    expect(calls.some((c) => c.url === FREEBUSY_URL)).toBe(false);

    const bookRes = await submitBooking({}, PROD);
    expect(bookRes).toEqual({
      status: 409,
      body: { error: 'paused', message: 'Bookings are currently paused. Please email hi@example.com.' },
    });

    // Resume via inline button p:0
    calls = [];
    expect(await hook(press('p:0'))).toEqual({ status: 200, body: { ok: true } });
    expect(bot()).toEqual([
      expect.objectContaining({
        method: 'editMessageText',
        message_id: MENU_MSG,
        text: 'Bookings are open again.',
        reply_markup: { inline_keyboard: [] },
      }),
      { method: 'answerCallbackQuery', callback_query_id: 'cq-10', text: 'Bookings resumed' },
    ]);
    // Second press when already open: toast "Already open"
    calls = [];
    expect(await hook(press('p:0'))).toEqual({ status: 200, body: { ok: true } });
    expect(bot()[1]).toEqual({ method: 'answerCallbackQuery', callback_query_id: 'cq-10', text: 'Already open' });

    const openRes = await getSlots(D, D, 30, PROD);
    expect(openRes.body).toMatchObject({ paused: false, pauseMessage: '' });
    expect((openRes.body.slots as unknown[]).length).toBe(16);

    // /pause without reason, then /resume via command
    calls = [];
    await hook(message('/pause'));
    expect((await getSlots(D, D, 30, DEV)).body).toMatchObject({ paused: true, pauseMessage: '', slots: [] });
    calls = [];
    await hook(message('/resume'));
    expect(bot()).toEqual([expect.objectContaining({ method: 'sendMessage', text: 'Bookings are open again.' })]);
    calls = [];
    await hook(message('/resume'));
    expect(bot()).toEqual([expect.objectContaining({ method: 'sendMessage', text: 'Bookings are already open.' })]);
  });

  it('HC9 /pause rejects messages over 200 chars without changing state', async () => {
    await hook(message(`/pause ${'x'.repeat(201)}`));
    expect((await getHostSettings(env.DB)).paused).toBe(false);
    expect(bot()[0].text).toContain('200 characters');
  });

  it('HC10 /cap menu, inline buttons c:1..6, direct /cap, invalid args, and concurrent booking cap race', async () => {
    await hook(message('/cap'));
    expect(bot()).toEqual([
      expect.objectContaining({
        method: 'sendMessage',
        text: 'Daily cap is now 3 calls/day. Pick a new value:',
        reply_markup: {
          inline_keyboard: [[1, 2, 3, 4, 5, 6].map((c) => ({ text: `${c === 3 ? '✓ ' : ''}${c}`, callback_data: `c:${c}` }))],
        },
      }),
    ]);

    // Click c:1
    calls = [];
    await hook(press('c:1'));
    expect((await getHostSettings(env.DB)).dailyCap).toBe(1);
    expect(bot()).toEqual([
      expect.objectContaining({ method: 'editMessageText', message_id: MENU_MSG, text: 'Daily cap is now 1 call/day. Pick a new value:' }),
      { method: 'answerCallbackQuery', callback_query_id: 'cq-10', text: 'Daily cap: 1 call/day' },
    ]);

    // Two parallel bookings on D with cap=1 -> exactly one 201, one 409 slot_taken
    freeBusy = barrier(2);
    const race = await Promise.all([
      submitBooking({ start: iso(at(D, '09:00')) }, PROD),
      submitBooking({ start: iso(at(D, '15:00')) }, PROD),
    ]);
    expect(race.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(race.find((r) => r.status === 409)?.body).toMatchObject({ error: 'slot_taken' });

    // Direct /cap 4 + invalid values
    calls = [];
    await hook(message('/cap 4'));
    expect((await getHostSettings(env.DB)).dailyCap).toBe(4);
    expect(bot()[0].text).toContain('4 calls/day');

    for (const bad of ['/cap 0', '/cap 7', '/cap -1', '/cap abc', '/cap 2.5', '/cap 02', '/cap 2 3']) {
      calls = [];
      await hook(message(bad));
      expect(bot()[0].text).toContain('1 to 6');
    }
    expect((await getHostSettings(env.DB)).dailyCap).toBe(4);

    // Invalid c: callbacks answer without text
    for (const bad of ['c:0', 'c:7', 'c:03', 'c:', 'p:1', 'p:']) {
      calls = [];
      await hook(press(bad));
      expect(bot()).toEqual([{ method: 'answerCallbackQuery', callback_query_id: 'cq-10' }]);
    }
  });

  it('HC11 /off, /hours (split), /clear validate strictly and govern /api/slots and /api/bookings', async () => {
    const D2 = day(9);
    // /off closes day D
    await hook(message(`/off ${D}`));
    expect((await getSlots(D, D, 30, DEV)).body.slots).toEqual([]);
    expect((await submitBooking({ start: iso(at(D, '10:00')) }, DEV)).status).toBe(409);

    // /hours with split windows on D2
    calls = [];
    await hook(message(`/hours ${D2} 10:00-12:00,14:00-16:00`));
    expect(bot()[0].text).toContain('10:00–12:00, 14:00–16:00');
    const slotsD2 = ((await getSlots(D2, D2, 30, DEV)).body.slots as Array<{ start: string }>).map((s) =>
      formatInZone(Date.parse(s.start), HOST_TIME_ZONE).slice(11),
    );
    expect(slotsD2).toEqual(['10:00', '10:30', '11:00', '11:30', '14:00', '14:30', '15:00', '15:30']);
    expect((await submitBooking({ start: iso(at(D2, '12:30')) }, DEV)).status).toBe(409);
    expect((await submitBooking({ start: iso(at(D2, '14:00')) }, DEV)).status).toBe(201);

    // /clear restores default hours on D
    calls = [];
    await hook(message(`/clear ${D}`));
    expect(bot()[0].text).toContain('Cleared override');
    expect(((await getSlots(D, D, 30, DEV)).body.slots as unknown[]).length).toBe(16);

    // /clear when no override exists
    calls = [];
    await hook(message(`/clear ${D}`));
    expect(bot()[0].text).toContain('No override was set');
  });

  it('HC12 /off, /hours and /clear reject invalid dates, out-of-horizon dates, off-grid times, reversed & overlapping windows', async () => {
    const today = day(0);
    const horizon = day(30);
    // Pure parser edge cases
    expect(parseHoursArg('2027-02-30 10:00-12:00', today, horizon)).toMatchObject({ ok: false });
    expect(parseHoursArg(`${day(-1)} 10:00-12:00`, today, horizon)).toMatchObject({ ok: false });
    expect(parseHoursArg(`${day(31)} 10:00-12:00`, today, horizon)).toMatchObject({ ok: false });
    expect(parseHoursArg(`${D} 17:00-09:00`, today, horizon)).toMatchObject({ ok: false });
    expect(parseHoursArg(`${D} 10:00-10:00`, today, horizon)).toMatchObject({ ok: false });
    expect(parseHoursArg(`${D} 10:15-12:00`, today, horizon)).toEqual({
      ok: false,
      message: expect.stringContaining(':00 or :30'),
    });
    expect(parseHoursArg(`${D} 10:00-12:00,11:30-14:00`, today, horizon)).toEqual({
      ok: false,
      message: expect.stringContaining('overlap'),
    });
    expect(parseHoursArg(`${D} 23:00-25:00`, today, horizon)).toMatchObject({ ok: false });
    expect(parseHoursArg(`${D} 20:00-24:00`, today, horizon)).toEqual({
      ok: true,
      date: D,
      windows: [{ startMin: 20 * 60, endMin: 24 * 60 }],
    });

    for (const bad of [
      '/off',
      '/off 2027-02-30',
      `/off ${day(-1)}`,
      `/off ${day(31)}`,
      `/hours ${D} 10:15-12:00`,
      `/hours ${D} 17:00-09:00`,
      `/hours ${D} 10:00-12:00,11:00-13:00`,
      '/clear 2027-02-30',
    ]) {
      calls = [];
      await hook(message(bad));
      expect(bot()).toHaveLength(1);
    }
    expect(await getDateOverrides(env.DB, day(-5), day(35))).toEqual({});
  });

  it('HC13 /status and /help return plain text with live settings, overrides and upcoming booking counts', async () => {
    await setBookingsPaused(env.DB, true, 'Out of office', NOW);
    await setDailyCap(env.DB, 2, NOW);
    await setDateOff(env.DB, D, NOW);
    await setDateHours(env.DB, day(9), [{ startMin: 600, endMin: 720 }], NOW);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO bookings (public_id, type, start_utc, end_utc, guest_name, guest_email, guest_tz, language, topic, status,
                               cancel_token_hash, ip_hash, created_at, expires_at)
         VALUES ('p1', 30, ?, ?, 'A', 'a@e.com', 'UTC', 'en', 'Pending booking for status count', 'pending', 'h1', 'ip', ?, ?)`,
      ).bind(at(D, '10:00'), at(D, '10:30'), NOW, NOW + DAY),
      env.DB.prepare(
        `INSERT INTO bookings (public_id, type, start_utc, end_utc, guest_name, guest_email, guest_tz, language, topic, status,
                               cancel_token_hash, ip_hash, created_at, expires_at)
         VALUES ('c1', 60, ?, ?, 'B', 'b@e.com', 'UTC', 'en', 'Confirmed future booking for status count', 'confirmed', 'h2', 'ip', ?, ?)`,
      ).bind(at(day(10), '10:00'), at(day(10), '11:00'), NOW, NOW + DAY),
      env.DB.prepare(
        `INSERT INTO bookings (public_id, type, start_utc, end_utc, guest_name, guest_email, guest_tz, language, topic, status,
                               cancel_token_hash, ip_hash, created_at, expires_at)
         VALUES ('c-past', 60, ?, ?, 'C', 'c@e.com', 'UTC', 'en', 'Past confirmed booking not upcoming', 'confirmed', 'h3', 'ip', ?, ?)`,
      ).bind(NOW - 2 * DAY, NOW - 2 * DAY + HOUR, NOW - 3 * DAY, NOW - 2 * DAY),
    ]);

    await hook(message('/status'));
    const statusText = String(bot()[0].text);
    expect(statusText).toContain('Booking status: Paused — Out of office');
    expect(statusText).toContain('Notice: 24 hours');
    expect(statusText).toContain('Daily cap: 2 calls/day');
    expect(statusText).toContain('Upcoming: 1 pending · 1 confirmed');
    expect(statusText).toContain(`- ${D}: Off`);
    expect(statusText).toContain(`- ${day(9)}: 10:00–12:00`);
    expect(calls[0].body).not.toContain('parse_mode');

    calls = [];
    await hook(message('/help'));
    const helpText = String(bot()[0].text);
    for (const cmd of ['/status', '/notice', '/cap', '/pause', '/resume', '/off', '/hours', '/clear', '/troubleshoot', '/slots', '/help']) {
      expect(helpText).toContain(cmd);
    }
    expect(calls[0].body).not.toContain('parse_mode');
  });

  it('HC14 security: reply containing /pause declines the request instead of pausing; strangers and bad secret are blocked', async () => {
    await env.DB.prepare(
      `INSERT INTO bookings (public_id, type, start_utc, end_utc, guest_name, guest_email, guest_tz, language, topic, status,
                             cancel_token_hash, ip_hash, created_at, expires_at, tg_message_id)
       VALUES ('pub-reply', 30, ?, ?, 'Ana Lee', 'ana@example.com', 'Europe/Paris', 'en', 'A request to test reply vs /pause',
               'pending', 'seed-hash', 'seed-ip', ?, ?, ?)`,
    )
      .bind(at(D, '10:00'), at(D, '10:30'), NOW - HOUR, NOW + 23 * HOUR, REQUEST_MSG)
      .run();

    // Replying `/pause` to a request message declines it with note `/pause` and leaves bookings open.
    expect(await hook(message('/pause', { to: REQUEST_MSG }), { env: DEV })).toEqual({ status: 200, body: { ok: true } });
    expect(await env.DB.prepare("SELECT status, decline_note FROM bookings WHERE public_id = 'pub-reply'").first()).toEqual({
      status: 'declined',
      decline_note: '/pause',
    });
    expect((await getHostSettings(env.DB)).paused).toBe(false);
    expect((await outbox()).map((o) => o.kind)).toEqual(['mail', 'telegram.editMessageText', 'telegram.sendMessage']);

    // Stranger messages and callbacks are ignored
    calls = [];
    for (const update of [
      message('/pause', { from: 999 }),
      message('/cap 1', { chat: 999 }),
      press('p:0', { from: 999 }),
      press('c:1', { chat: 999 }),
    ]) {
      expect(await hook(update)).toEqual({ status: 200, body: { ok: true } });
    }
    expect(calls).toEqual([]);
    expect((await getHostSettings(env.DB)).paused).toBe(false);

    // Bad webhook secret -> 403
    expect(await hook(message('/pause'), { secret: 'wrong' })).toEqual({ status: 403, body: { error: 'forbidden' } });
    expect((await getHostSettings(env.DB)).paused).toBe(false);
  });

  it('HC15 frontend parsePauseState safely extracts paused & pauseMessage', () => {
    expect(parsePauseState({ paused: true, pauseMessage: '  Back Monday  ', slots: [] })).toEqual({
      paused: true,
      pauseMessage: 'Back Monday',
    });
    expect(parsePauseState({ paused: true, pauseMessage: '', slots: [] })).toEqual({ paused: true, pauseMessage: '' });
    expect(parsePauseState({ paused: false, pauseMessage: 'Should not show', slots: [] })).toEqual({
      paused: false,
      pauseMessage: '',
    });
    expect(parsePauseState(null)).toEqual({ paused: false, pauseMessage: '' });
  });

  it('HC16 midnight buffer: custom 00:00–02:00 and 22:00–24:00 windows widen freeBusy by BUFFER_MS across midnight', async () => {
    const prevDay = day(7);
    const nextDay = day(9);
    const prevEvent: [number, number] = [at(prevDay, '23:30'), at(prevDay, '23:50')];
    const nextEvent: [number, number] = [at(nextDay, '00:05'), at(nextDay, '00:30')];
    // Filter busy events by the requested [timeMin, timeMax] window, matching real Google freeBusy semantics.
    const filterByLastFreeBusy = (events: Array<[number, number]>) => () => {
      const req = JSON.parse(calls[calls.length - 1].body) as { timeMin: string; timeMax: string };
      const min = Date.parse(req.timeMin);
      const max = Date.parse(req.timeMax);
      return busyAnswer(events.filter(([s, e]) => s < max && e > min));
    };

    // Custom 00:00–02:00 on D with a Google event 23:30–23:50 on prevDay (10 min before midnight -> blocks 00:00)
    await setDateHours(env.DB, D, [{ startMin: 0, endMin: 2 * 60 }], NOW);
    freeBusy = filterByLastFreeBusy([prevEvent]);

    const res = await getSlots(D, D, 30, PROD);
    expect(res.status).toBe(200);
    const fbReq1 = JSON.parse(calls.find((c) => c.url === FREEBUSY_URL)!.body) as { timeMin: string; timeMax: string };
    expect(fbReq1.timeMin).toBe(new Date(at(D, '00:00') - 15 * MIN).toISOString());
    const starts = (res.body.slots as Array<{ start: string }>).map((s) => formatInZone(Date.parse(s.start), HOST_TIME_ZONE).slice(11));
    expect(starts).toEqual(['00:30', '01:00', '01:30']); // 00:00 blocked by buffer; 00:30 free

    // POST /api/bookings must also refuse 00:00 on D
    const refused = await submitBooking({ start: iso(at(D, '00:00')) }, PROD);
    expect(refused).toEqual({ status: 409, body: { error: 'slot_taken', message: 'That time was just taken.' } });

    // Custom 22:00–24:00 on D with a Google event 00:05–00:30 on nextDay (5 min after midnight -> blocks 23:30)
    calls = [];
    await setDateHours(env.DB, D, [{ startMin: 22 * 60, endMin: 24 * 60 }], NOW);
    freeBusy = filterByLastFreeBusy([nextEvent]);
    const lateRes = await getSlots(D, D, 30, PROD);
    const fbReq2 = JSON.parse(calls.find((c) => c.url === FREEBUSY_URL)!.body) as { timeMin: string; timeMax: string };
    expect(fbReq2.timeMax).toBe(new Date(at(nextDay, '00:00') + 15 * MIN).toISOString());
    const lateStarts = (lateRes.body.slots as Array<{ start: string }>).map((s) => formatInZone(Date.parse(s.start), HOST_TIME_ZONE).slice(11));
    expect(lateStarts).toEqual(['22:00', '22:30', '23:00']); // 23:30 blocked by next-day 00:05 buffer
  });

  it('HC17 /status truncates cleanly under 4096 chars even when 30 days have multi-window overrides', async () => {
    const manyWindows = Array.from({ length: 12 }, (_, i) => ({ startMin: i * 120, endMin: i * 120 + 60 }));
    for (let i = 0; i <= 30; i++) {
      await setDateHours(env.DB, day(i), manyWindows, NOW);
    }
    await hook(message('/status'));
    const text = String(bot()[0].text);
    expect(text.length).toBeLessThan(4096);
    expect(text).toContain('more)');
  });
});
