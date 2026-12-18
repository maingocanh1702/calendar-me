// GET /api/slots (spec §5.1; L4 READINESS R4, T1–T6). Dev mode runs on the DEV_MODE fakes (the fake-busy.json
// blocks sit within 5 days of now, so test days are 8+ host days ahead); production mode stubs fetch for the
// Google token and freeBusy with synthetic values. Each test imports a fresh Worker: google.ts caches the
// access token at module level.
import { applyD1Migrations, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HOST_TIME_ZONE } from '../src/data/meet';
import type { Env } from '../src/worker/lib/env';
import { formatInZone, hostTimeToMs } from '../src/worker/lib/time';

type Worker = (typeof import('../src/worker/index'))['default'];
type Slot = { start: string; end: string };
type SlotsBody = { timezone: string; type: number; slots: Slot[]; generatedAt: string };

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const NOW = Date.parse('2027-01-04T12:00:00Z'); // 12:00 host time (UTC) on 2027-01-04
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FREEBUSY_URL = 'https://www.googleapis.com/calendar/v3/freeBusy';

const DEV: Env = { ...env, DEV_MODE: '1' };
const PROD: Env = {
  ...env,
  DEV_MODE: undefined,
  GOOGLE_CLIENT_ID: 'test-client',
  GOOGLE_CLIENT_SECRET: 'test-secret',
  GOOGLE_REFRESH_TOKEN: 'test-refresh',
  GOOGLE_CALENDAR_IDS: 'primary',
};

/** Host date 'YYYY-MM-DD' `n` days after NOW. */
const day = (n: number) => formatInZone(NOW + n * DAY, HOST_TIME_ZONE).slice(0, 10);
/** UTC ms of host wall time 'HH:mm' on host date `date`. */
const at = (date: string, hhmm: string) => hostTimeToMs(date, Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3)));
const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');

/** Host times 'HH:mm' from `first` to `last`, every 30 minutes. */
function every30(first: string, last: string): string[] {
  const out: string[] = [];
  for (let ms = at('2027-01-01', first); ms <= at('2027-01-01', last); ms += 30 * MIN) {
    out.push(formatInZone(ms, HOST_TIME_ZONE).slice(11));
  }
  return out;
}

const busyAnswer = (blocks: Array<[number, number]>) =>
  Response.json({
    calendars: { primary: { busy: blocks.map(([s, e]) => ({ start: new Date(s).toISOString(), end: new Date(e).toISOString() })) } },
  });

let worker: Worker;
let fetches: Request[];
let freeBusy: () => Response;

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.batch([env.DB.prepare('DELETE FROM bookings'), env.DB.prepare('DELETE FROM dev_outbox')]);
  fetches = [];
  freeBusy = () => busyAnswer([]);
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    fetches.push(request);
    if (request.url === TOKEN_URL) return Response.json({ access_token: 'test-access', expires_in: 3600 });
    if (request.url === FREEBUSY_URL) return freeBusy();
    throw new Error(`unexpected fetch ${request.url}`);
  });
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

async function getSlots(query: string, mode: Env = DEV): Promise<Response> {
  const origin = mode.DEV_MODE === '1' ? 'http://localhost' : 'https://book.example.com';
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`${origin}/api/slots?${query}`), mode, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function slotsOf(query: string, mode: Env = DEV): Promise<Slot[]> {
  const res = await getSlots(query, mode);
  expect(res.status).toBe(200);
  return ((await res.json()) as SlotsBody).slots;
}

/** Host 'HH:mm' of every slot start. */
const hostStarts = (slots: Slot[]) => slots.map((s) => formatInZone(Date.parse(s.start), HOST_TIME_ZONE).slice(11));

async function seed(status: string, date: string, hhmm: string) {
  const start = at(date, hhmm);
  await env.DB.prepare(
    `INSERT INTO bookings (public_id, type, start_utc, end_utc, guest_name, guest_email, guest_tz, language, topic,
                           status, cancel_token_hash, ip_hash, created_at, expires_at)
     VALUES (?, 30, ?, ?, 'Seed', 'seed@example.com', 'UTC', 'en', 'A seeded row for this test', ?, 'hash', 'ip', ?, ?)`,
  )
    .bind(crypto.randomUUID(), start, start + 30 * MIN, status, NOW - DAY, NOW + DAY)
    .run();
}

const freeBusyBody = async () => (await fetches.find((r) => r.url === FREEBUSY_URL)!.json()) as Record<string, unknown>;

describe('GET /api/slots (R4)', () => {
  it.each([
    [30, '16:30', 16],
    [60, '16:00', 15],
  ] as const)('T1 dev: a free day 8+ days ahead lists every type-%i start from 09:00 to %s host', async (type, last, count) => {
    const D = day(8);
    const res = await getSlots(`type=${type}&from=${D}&to=${D}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as SlotsBody;
    expect(body).toMatchObject({ timezone: HOST_TIME_ZONE, type, noticeHours: 24, generatedAt: new Date(NOW).toISOString() });
    expect(body.slots).toHaveLength(count);
    expect(body.slots).toEqual(every30('09:00', last).map((t) => ({ start: iso(at(D, t)), end: iso(at(D, t) + type * MIN) })));
    for (const s of body.slots) expect(s.start).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00Z$/);
  });

  it.each([
    ['type missing', `from=${day(8)}&to=${day(8)}`],
    ['type 45', `type=45&from=${day(8)}&to=${day(8)}`],
    ['type 30.0', `type=30.0&from=${day(8)}&to=${day(8)}`],
    ['from 2027-02-30', 'type=30&from=2027-02-30&to=2027-03-01'],
    ['to before from', `type=30&from=${day(9)}&to=${day(8)}`],
    ['to - from = 32 days', `type=30&from=${day(1)}&to=${day(33)}`],
    ['from missing', `type=30&to=${day(8)}`],
  ])('T2 %s -> 400 bad_request', async (_case, query) => {
    const res = await getSlots(query);
    expect(res.status).toBe(400);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as { error: string; message: string };
    expect(body).toEqual({ error: 'bad_request', message: expect.any(String) });
    expect(body.message).not.toBe('');
  });

  it('T3 production: a Google busy block 10:00–11:00 removes 09:30, 10:00, 10:30 and 11:00 (buffer, edge free)', async () => {
    const D = day(8);
    freeBusy = () => busyAnswer([[at(D, '10:00'), at(D, '11:00')]]);
    const starts = hostStarts(await slotsOf(`type=30&from=${D}&to=${D}`, PROD));
    expect(starts).toEqual(every30('09:00', '16:30').filter((t) => !['09:30', '10:00', '10:30', '11:00'].includes(t)));
    expect(starts).toContain('09:00');
    expect(starts).toContain('11:30');
    expect(await freeBusyBody()).toMatchObject({
      timeMin: new Date(at(D, '00:00')).toISOString(),
      timeMax: new Date(hostTimeToMs(D, 24 * 60)).toISOString(),
      items: [{ id: 'primary' }],
    });
  });

  it('T3 freeBusy covers host midnight of the first candidate to host midnight after the last one', async () => {
    // From today: the candidates start tomorrow (24 h notice), so the window starts at tomorrow's host midnight.
    await slotsOf(`type=30&from=${day(0)}&to=${day(1)}`, PROD);
    expect(await freeBusyBody()).toMatchObject({
      timeMin: new Date(at(day(1), '00:00')).toISOString(),
      timeMax: new Date(at(day(2), '00:00')).toISOString(),
    });
  });

  describe('T4 D1 rows on day D (dev)', () => {
    const D = day(9);
    const query = `type=30&from=${D}&to=${D}`;

    it('T4 a pending row 14:00–14:30 removes 13:30, 14:00 and 14:30 and keeps 13:00 and 15:00', async () => {
      await seed('pending', D, '14:00');
      const starts = hostStarts(await slotsOf(query));
      expect(starts).toEqual(every30('09:00', '16:30').filter((t) => !['13:30', '14:00', '14:30'].includes(t)));
      expect(starts).toEqual(expect.arrayContaining(['13:00', '15:00']));
    });

    it('T4 a confirmed row at 14:00 removes nothing by itself', async () => {
      await seed('confirmed', D, '14:00');
      expect(hostStarts(await slotsOf(query))).toEqual(every30('09:00', '16:30'));
    });

    it('T4 three pending/confirmed rows close the day; two do not', async () => {
      await seed('confirmed', D, '11:00');
      await seed('confirmed', D, '12:00');
      expect(hostStarts(await slotsOf(query))).toEqual(every30('09:00', '16:30'));
      await seed('pending', D, '16:30');
      expect(await slotsOf(query)).toEqual([]);
    });

    it.each(['declined', 'expired', 'cancelled'])('T4 %s rows neither block nor count', async (status) => {
      for (const t of ['10:00', '14:00', '16:00']) await seed(status, D, t);
      expect(hostStarts(await slotsOf(query))).toEqual(every30('09:00', '16:30'));
    });
  });

  it('T5 a range reaching past now + 30 days is clamped to the horizon', async () => {
    const slots = await slotsOf(`type=60&from=${day(20)}&to=${day(40)}`);
    expect(slots.length).toBeGreaterThan(0);
    for (const s of slots) expect(Date.parse(s.start)).toBeLessThanOrEqual(NOW + 30 * DAY);
  });

  it.each([
    ['wholly in the past', day(-10), day(-1)],
    ['wholly past the horizon', day(31), day(40)],
  ])('T5 a range %s -> 200 slots [] with no Google call and no bookings read', async (_case, from, to) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const touched: PropertyKey[] = [];
    const DB = new Proxy({}, {
      get(_target, key) {
        touched.push(key);
        throw new Error('D1 touched');
      },
    });
    const res = await getSlots(`type=30&from=${from}&to=${to}`, { ...PROD, DB } as unknown as Env);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ slots: [], noticeHours: 24 });
    expect(fetches).toEqual([]);
    // The one D1 call is the notice read (DD-31); here it fails, so the notice is the default 24 h.
    expect(touched).toEqual(['prepare']);
    expect(error.mock.calls).toEqual([['settings: notice read failed (Error)']]);
  });

  describe("T7 the owner's notice (DD-31)", () => {
    afterEach(() => env.DB.prepare('DELETE FROM settings').run());
    const setNotice = (value: string) =>
      env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('notice_hours', ?, ?)").bind(value, NOW).run();
    // Every host start of today (12:00 now) and tomorrow: the oracle the notice filters.
    const twoDays = () => [day(0), day(1)].flatMap((d) => every30('09:00', '16:30').map((t) => at(d, t)));

    it.each([1, 6, 12, 24])('T7 notice %i h: noticeHours in the answer; every start at least N h ahead is offered, none earlier', async (hours) => {
      await setNotice(String(hours));
      const res = await getSlots(`type=30&from=${day(0)}&to=${day(1)}`, PROD);
      const body = (await res.json()) as SlotsBody & { noticeHours: number };
      expect(body.noticeHours).toBe(hours);
      expect(body.slots.map((s) => Date.parse(s.start))).toEqual(twoDays().filter((ms) => ms >= NOW + hours * 60 * MIN));
    });

    it.each(['7', 'abc'])('T7 a stored %j counts as the default 24 h', async (value) => {
      await setNotice(value);
      const body = (await (await getSlots(`type=30&from=${day(0)}&to=${day(1)}`, PROD)).json()) as SlotsBody & { noticeHours: number };
      expect(body.noticeHours).toBe(24);
      expect(body.slots.map((s) => Date.parse(s.start))).toEqual(twoDays().filter((ms) => ms >= NOW + DAY));
    });
  });

  it.each([
    ['freeBusy answers 500', {}, () => Response.json({ error: { code: 500, message: 'backend' } }, { status: 500 })],
    ['the Google secrets are missing', { GOOGLE_REFRESH_TOKEN: undefined }, () => busyAnswer([])],
    [
      'a calendar answers with an error',
      {},
      () => Response.json({ calendars: { primary: { busy: [] }, 'test-cal@example.com': { errors: [{ reason: 'notFound' }] } } }),
    ],
  ])('T6 production, %s -> 500 server; no Google text in the body or the log', async (_case, overrides, answer) => {
    freeBusy = answer;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const mode: Env = { ...PROD, GOOGLE_CALENDAR_IDS: 'primary,test-cal@example.com', ...overrides };
    const res = await getSlots(`type=30&from=${day(8)}&to=${day(8)}`, mode);
    expect(res.status).toBe(500);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: 'server', message: expect.any(String) });
    expect(error).toHaveBeenCalled();
    const logged = error.mock.calls.flat().map(String).join('\n');
    for (const leak of ['freeBusy', 'google:auth', 'test-cal@example.com', 'notFound', 'authorization']) {
      expect(text).not.toContain(leak);
      expect(logged).not.toContain(leak);
    }
  });
});
