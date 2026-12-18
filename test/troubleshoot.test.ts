// Phase 2 diagnostics: explainDaySlots() covering all 11 reasons in exact priority order, equivalence with
// computeSlots(), plus Telegram /troubleshoot and /slots formatting and webhook E2E.
import { applyD1Migrations, createExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HOST_TIME_ZONE } from '../src/data/meet';
import type { Env } from '../src/worker/lib/env';
import { setBookingsPaused, setDailyCap, setDateHours, setDateOff, setNoticeHours } from '../src/worker/lib/settings';
import { computeSlots, explainDaySlots, SlotsInputError, type SlotReason } from '../src/worker/lib/slots';
import { formatInZone, hostTimeToMs } from '../src/worker/lib/time';
import { formatSlotsReport, formatTroubleshootReport } from '../src/worker/routes/telegram';

type Worker = (typeof import('../src/worker/index'))['default'];
type Json = Record<string, unknown>;

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.parse('2027-01-04T12:00:00Z'); // Mon 4 Jan 2027, 12:00 host time (UTC)
const SITE = 'https://book.example.com';
const OWNER = 424242;
const SECRET = 'test-webhook-secret';
const BOT = 'test-bot-token';
const BOT_API = `https://api.telegram.org/bot${BOT}/`;
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FREEBUSY_URL = 'https://www.googleapis.com/calendar/v3/freeBusy';
const OWN_MSG = 88;

const PROD: Env = {
  ...env,
  DEV_MODE: undefined,
  SITE_URL: SITE,
  GOOGLE_CLIENT_ID: 'test-client',
  GOOGLE_CLIENT_SECRET: 'test-secret',
  GOOGLE_REFRESH_TOKEN: 'test-refresh',
  GOOGLE_CALENDAR_IDS: 'primary',
  TELEGRAM_BOT_TOKEN: BOT,
  TELEGRAM_CHAT_ID: String(OWNER),
  TELEGRAM_WEBHOOK_SECRET: SECRET,
};

const day = (n: number) => formatInZone(NOW + n * DAY, HOST_TIME_ZONE).slice(0, 10);
const at = (date: string, hhmm: string) => hostTimeToMs(date, Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3)));
const on = (date: string, from: string, to: string) => ({ start: at(date, from), end: at(date, to) });
const reasonAt = (list: ReturnType<typeof explainDaySlots>, hhmm: string): SlotReason => {
  const min = Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));
  const found = list.find((e) => e.startMin === min);
  if (!found) throw new Error(`missing tick ${hhmm}`);
  return found.reason;
};

describe('explainDaySlots() — all 11 reasons & fixed priority order', () => {
  const D = '2027-01-12'; // 8 days after NOW

  it('TR1 covers all 11 reasons cleanly across normal, busy, pending, cap, notice, horizon, off, paused', () => {
    const seen = new Set<SlotReason>();

    // Normal day with Google busy 11:00–12:00 and pending hold 14:00–14:30 (type 30)
    const mixed = explainDaySlots({
      type: 30,
      nowMs: NOW,
      hostDate: D,
      busy: [on(D, '11:00', '12:00')],
      pending: [on(D, '14:00', '14:30')],
      bookedPerHostDay: { [D]: 1 },
    });
    expect(mixed).toHaveLength(48);
    expect(reasonAt(mixed, '08:30')).toBe('OUTSIDE_HOURS');
    expect(reasonAt(mixed, '09:00')).toBe('FREE');
    expect(reasonAt(mixed, '10:00')).toBe('FREE');
    expect(reasonAt(mixed, '10:30')).toBe('CALENDAR_BUFFER'); // ends 11:00, inside 15m pre-buffer of 11:00
    expect(reasonAt(mixed, '11:00')).toBe('CALENDAR_BUSY');
    expect(reasonAt(mixed, '11:30')).toBe('CALENDAR_BUSY');
    expect(reasonAt(mixed, '12:00')).toBe('CALENDAR_BUFFER'); // inside 15m post-buffer of 12:00
    expect(reasonAt(mixed, '12:30')).toBe('FREE');
    expect(reasonAt(mixed, '13:30')).toBe('PENDING_BUFFER');
    expect(reasonAt(mixed, '14:00')).toBe('PENDING_HOLD');
    expect(reasonAt(mixed, '14:30')).toBe('PENDING_BUFFER');
    expect(reasonAt(mixed, '15:00')).toBe('FREE');
    expect(reasonAt(mixed, '17:00')).toBe('OUTSIDE_HOURS');
    for (const e of mixed) seen.add(e.reason);

    // PAUSED
    const paused = explainDaySlots({ type: 30, nowMs: NOW, hostDate: D, busy: [], pending: [], bookedPerHostDay: {}, paused: true });
    expect(paused.every((e) => e.reason === 'PAUSED')).toBe(true);
    seen.add('PAUSED');

    // DAY_OFF
    const off = explainDaySlots({
      type: 30,
      nowMs: NOW,
      hostDate: D,
      busy: [],
      pending: [],
      bookedPerHostDay: {},
      dateOverrides: { [D]: { mode: 'off' } },
    });
    expect(off.every((e) => e.reason === 'DAY_OFF')).toBe(true);
    seen.add('DAY_OFF');

    // MIN_NOTICE (tomorrow 09:00 is < NOW + 24h = tomorrow 12:00)
    const tomorrow = day(1);
    const notice = explainDaySlots({ type: 30, nowMs: NOW, hostDate: tomorrow, busy: [], pending: [], bookedPerHostDay: {} });
    expect(reasonAt(notice, '11:30')).toBe('MIN_NOTICE');
    expect(reasonAt(notice, '12:00')).toBe('FREE');
    seen.add('MIN_NOTICE');

    // HORIZON (day+30 at 12:30 > NOW + 30d = day+30 12:00)
    const edge = day(30);
    const horizon = explainDaySlots({ type: 30, nowMs: NOW, hostDate: edge, busy: [], pending: [], bookedPerHostDay: {} });
    expect(reasonAt(horizon, '12:00')).toBe('FREE');
    expect(reasonAt(horizon, '12:30')).toBe('HORIZON');
    seen.add('HORIZON');

    // DAILY_CAP
    const capped = explainDaySlots({
      type: 30,
      nowMs: NOW,
      hostDate: D,
      busy: [],
      pending: [],
      bookedPerHostDay: { [D]: 2 },
      dailyCap: 2,
    });
    expect(reasonAt(capped, '09:00')).toBe('DAILY_CAP');
    expect(reasonAt(capped, '08:30')).toBe('OUTSIDE_HOURS');
    seen.add('DAILY_CAP');

    expect([...seen].sort()).toEqual([
      'CALENDAR_BUFFER',
      'CALENDAR_BUSY',
      'DAILY_CAP',
      'DAY_OFF',
      'FREE',
      'HORIZON',
      'MIN_NOTICE',
      'OUTSIDE_HOURS',
      'PAUSED',
      'PENDING_BUFFER',
      'PENDING_HOLD',
    ]);
  });

  it('TR2 locks exact priority order: PAUSED > DAY_OFF > OUTSIDE_HOURS > HORIZON > MIN_NOTICE > DAILY_CAP > CALENDAR_BUSY > PENDING_HOLD > CALENDAR_BUFFER > PENDING_BUFFER > FREE', () => {
    const base = {
      type: 30 as const,
      nowMs: NOW,
      hostDate: D,
      busy: [on(D, '10:00', '10:30')],
      pending: [on(D, '10:00', '10:30')],
      bookedPerHostDay: { [D]: 5 },
      dailyCap: 3,
      minNoticeMs: 40 * DAY, // > horizon so both HORIZON and MIN_NOTICE would fire on day(35)
    };
    // 1. PAUSED beats DAY_OFF, OUTSIDE_HOURS, DAILY_CAP, CALENDAR_BUSY
    expect(
      reasonAt(explainDaySlots({ ...base, paused: true, dateOverrides: { [D]: { mode: 'off' } } }), '08:00'),
    ).toBe('PAUSED');
    // 2. DAY_OFF beats OUTSIDE_HOURS, DAILY_CAP, CALENDAR_BUSY
    expect(
      reasonAt(explainDaySlots({ ...base, paused: false, dateOverrides: { [D]: { mode: 'off' } } }), '08:00'),
    ).toBe('DAY_OFF');
    // 3. OUTSIDE_HOURS beats HORIZON, MIN_NOTICE, DAILY_CAP
    expect(reasonAt(explainDaySlots({ ...base, hostDate: day(35) }), '08:00')).toBe('OUTSIDE_HOURS');
    // 4. HORIZON beats MIN_NOTICE and DAILY_CAP
    expect(reasonAt(explainDaySlots({ ...base, hostDate: day(35) }), '10:00')).toBe('HORIZON');
    // 5. MIN_NOTICE beats DAILY_CAP and CALENDAR_BUSY
    expect(reasonAt(explainDaySlots({ ...base, hostDate: day(0), minNoticeMs: 24 * HOUR }), '10:00')).toBe('MIN_NOTICE');
    // 6. DAILY_CAP beats CALENDAR_BUSY and PENDING_HOLD
    expect(reasonAt(explainDaySlots({ ...base, minNoticeMs: 24 * HOUR }), '10:00')).toBe('DAILY_CAP');
    // 7. CALENDAR_BUSY beats PENDING_HOLD, CALENDAR_BUFFER, PENDING_BUFFER
    expect(reasonAt(explainDaySlots({ ...base, minNoticeMs: 24 * HOUR, bookedPerHostDay: {} }), '10:00')).toBe('CALENDAR_BUSY');
    // 8. PENDING_HOLD beats CALENDAR_BUFFER (Google busy at 10:30 buffers 10:00, while pending holds 10:00 directly)
    expect(
      reasonAt(
        explainDaySlots({
          ...base,
          minNoticeMs: 24 * HOUR,
          bookedPerHostDay: {},
          busy: [on(D, '10:30', '11:00')],
          pending: [on(D, '10:00', '10:30')],
        }),
        '10:00',
      ),
    ).toBe('PENDING_HOLD');
    // 9. CALENDAR_BUFFER beats PENDING_BUFFER (both busy and pending at 10:30 buffer 10:00)
    expect(
      reasonAt(
        explainDaySlots({
          ...base,
          minNoticeMs: 24 * HOUR,
          bookedPerHostDay: {},
          busy: [on(D, '10:30', '11:00')],
          pending: [on(D, '10:30', '11:00')],
        }),
        '10:00',
      ),
    ).toBe('CALENDAR_BUFFER');
    // 10. PENDING_BUFFER beats FREE
    expect(
      reasonAt(
        explainDaySlots({
          ...base,
          minNoticeMs: 24 * HOUR,
          bookedPerHostDay: {},
          busy: [],
          pending: [on(D, '10:30', '11:00')],
        }),
        '10:00',
      ),
    ).toBe('PENDING_BUFFER');
  });

  it('TR3 FREE entries of explainDaySlots() match computeSlots() identically across split custom windows, buffers and 60-min calls', () => {
    const overrides = {
      [D]: {
        mode: 'custom' as const,
        windows: [
          { startMin: 9 * 60, endMin: 12 * 60 },
          { startMin: 14 * 60, endMin: 18 * 60 },
        ],
      },
    };
    for (const type of [30, 60] as const) {
      const opts = {
        type,
        nowMs: NOW,
        busy: [on(D, '10:15', '11:00'), on(D, '15:00', '15:30')],
        pending: [on(D, '16:30', '17:00')],
        bookedPerHostDay: { [D]: 1 },
        dailyCap: 3,
        dateOverrides: overrides,
      };
      const expected = computeSlots({ ...opts, rangeStartDate: D, rangeEndDate: D });
      const actual = explainDaySlots({ ...opts, hostDate: D })
        .filter((e) => e.reason === 'FREE')
        .map((e) => ({ start: e.start, end: e.end }));
      expect(actual, `type ${type}`).toEqual(expected);
    }
  });

  it('TR4 explainDaySlots rejects invalid inputs with SlotsInputError', () => {
    expect(() =>
      explainDaySlots({ type: 30, nowMs: NOW, hostDate: '2027-02-30', busy: [], pending: [], bookedPerHostDay: {} }),
    ).toThrow(SlotsInputError);
    expect(() =>
      // @ts-expect-error invalid call type
      explainDaySlots({ type: 20, nowMs: NOW, hostDate: D, busy: [], pending: [], bookedPerHostDay: {} }),
    ).toThrow(SlotsInputError);
  });

  it('TR5 formatTroubleshootReport matches the grouped plan example and formatSlotsReport merges contiguous runs', () => {
    // 60-min call on D, busy 11:45–13:00 -> 09:00..10:30 FREE (10:30 ends 11:30 touching 11:30 buffer edge),
    // 11:00..12:30 CALENDAR_BUSY, 13:00 CALENDAR_BUFFER (inside 13:00..13:15 post-buffer), 13:30..16:00 FREE.
    const explanations = explainDaySlots({
      type: 60,
      nowMs: NOW,
      hostDate: D,
      busy: [on(D, '11:45', '13:00')],
      pending: [],
      bookedPerHostDay: { [D]: 1 },
    });
    const report = formatTroubleshootReport({
      date: D,
      type: 60,
      bookedCount: 1,
      dailyCap: 3,
      paused: false,
      pauseMessage: '',
      explanations,
    });
    expect(report).toBe(
      [
        'Tue 12 Jan (60 min) · Daily cap: 1/3',
        '09:00–10:30 · FREE',
        '11:00–12:30 · CALENDAR_BUSY',
        '13:00 · CALENDAR_BUFFER',
        '13:30–16:00 · FREE',
      ].join('\n'),
    );

    const slots = computeSlots({
      type: 30,
      nowMs: NOW,
      rangeStartDate: D,
      rangeEndDate: D,
      busy: [on(D, '11:00', '12:00')],
      pending: [],
      bookedPerHostDay: {},
    });
    const block = formatSlotsReport(slots, 30, 5, SITE);
    expect(block).toContain('Tue 12 Jan: 09:00–10:30, 12:30–17:00');
    expect(block).toContain(`Book here: ${SITE}/book/30`);
  });
});

describe('Telegram /troubleshoot and /slots webhook E2E', () => {
  let worker: Worker;
  let calls: Array<{ url: string; body: string }>;
  let freeBusy: () => Response;

  beforeEach(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    await env.DB.batch([
      env.DB.prepare('DELETE FROM settings'),
      env.DB.prepare('DELETE FROM date_overrides'),
      env.DB.prepare('DELETE FROM bookings'),
      env.DB.prepare('DELETE FROM dev_outbox'),
    ]);
    calls = [];
    freeBusy = () => Response.json({ calendars: { primary: { busy: [] } } });
    vi.stubGlobal('fetch', async (resource: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(resource, init);
      const body = request.url.startsWith(BOT_API) || request.url === FREEBUSY_URL ? await request.text() : '';
      const call = { url: request.url, body };
      calls.push(call);
      if (call.url === TOKEN_URL) return Response.json({ access_token: 'test-access', expires_in: 3600 });
      if (call.url === FREEBUSY_URL) return freeBusy();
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

  async function sendCmd(text: string) {
    const res = await worker.fetch(
      new Request(`${SITE}/api/telegram`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': SECRET },
        body: JSON.stringify({
          update_id: 20,
          message: {
            message_id: OWN_MSG,
            from: { id: OWNER, is_bot: false, first_name: 'Owner' },
            chat: { id: OWNER, type: 'private' },
            date: 1,
            text,
          },
        }),
      }),
      PROD,
      createExecutionContext(),
    );
    expect(res.status).toBe(200);
    return String(bot()[0]?.text ?? '');
  }

  it('TR6 /troubleshoot defaults to tomorrow at 24h notice and today at 1h notice; reflects custom hours & busy blocks', async () => {
    const tomorrowText = await sendCmd('/troubleshoot');
    expect(tomorrowText).toContain('Tue 5 Jan (30 min) · Daily cap: 0/3');
    expect(tomorrowText).toContain('09:00–11:30 · MIN_NOTICE');
    expect(tomorrowText).toContain('12:00–16:30 · FREE');
    expect(calls.every((c) => !c.body.includes('parse_mode'))).toBe(true);

    calls = [];
    await setNoticeHours(env.DB, 1, NOW);
    const todayText = await sendCmd('/troubleshoot 60');
    expect(todayText).toContain('Mon 4 Jan (60 min) · Daily cap: 0/3');
    expect(todayText).toContain('09:00–12:30 · MIN_NOTICE');
    expect(todayText).toContain('13:00–16:00 · FREE');

    calls = [];
    const target = day(8);
    await setDateHours(
      env.DB,
      target,
      [
        { startMin: 10 * 60, endMin: 12 * 60 },
        { startMin: 14 * 60, endMin: 16 * 60 },
      ],
      NOW,
    );
    freeBusy = () =>
      Response.json({
        calendars: { primary: { busy: [{ start: new Date(at(target, '10:30')).toISOString(), end: new Date(at(target, '11:00')).toISOString() }] } },
      });
    const customText = await sendCmd(`/troubleshoot ${target} 30`);
    expect(customText).toContain('Hours: 10:00–12:00, 14:00–16:00');
    expect(customText).toContain('10:00 · CALENDAR_BUFFER');
    expect(customText).toContain('10:30 · CALENDAR_BUSY');
    expect(customText).toContain('11:00 · CALENDAR_BUFFER');
    expect(customText).toContain('11:30 · FREE');
    expect(customText).toContain('12:00–13:30 · OUTSIDE_HOURS');
    expect(customText).toContain('14:00–15:30 · FREE');
  });

  it('TR7 /troubleshoot handles invalid args and Google errors safely', async () => {
    const badDate = await sendCmd('/troubleshoot 2027-02-30 30');
    expect(badDate).toContain('Use /troubleshoot');
    expect(calls.some((c) => c.url === FREEBUSY_URL)).toBe(false);

    calls = [];
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    freeBusy = () => new Response('backend fail', { status: 500 });
    const gErr = await sendCmd(`/troubleshoot ${day(8)} 30`);
    expect(gErr).toBe('Google error, try again');
    expect(errSpy.mock.calls.flat().join(' ')).toContain('GoogleError');
  });

  it('TR8 /slots returns copy-pasteable day blocks with booking link, respects /off and /pause, validates args, and stays < 4096 chars', async () => {
    await setDateOff(env.DB, day(2), NOW);
    const out = await sendCmd('/slots 60 3');
    expect(out).toContain('Open 60-min slots (UTC time, GMT+0):');
    expect(out).toContain('Tue 5 Jan: 12:00–17:00');
    expect(out).not.toContain('Wed 6 Jan'); // day(2) marked off
    expect(out).toContain('Thu 7 Jan: 09:00–17:00');
    expect(out).toContain(`Book here: ${SITE}/book/60`);

    // 30-day range stays well within Telegram's 4096-char limit
    calls = [];
    const full = await sendCmd('/slots 30 30');
    expect(full.length).toBeLessThan(4096);
    expect(full).toContain(`Book here: ${SITE}/book/30`);

    // Paused skips Google call
    calls = [];
    await setBookingsPaused(env.DB, true, 'Away this week', NOW);
    const pausedOut = await sendCmd('/slots');
    expect(pausedOut).toContain('paused');
    expect(pausedOut).toContain('Away this week');
    expect(calls.some((c) => c.url === FREEBUSY_URL)).toBe(false);

    // Invalid args
    calls = [];
    expect(await sendCmd('/slots 45 5')).toContain('Use /slots');
    calls = [];
    expect(await sendCmd('/slots 30 31')).toContain('Use /slots');
    calls = [];
    expect(await sendCmd('/slots 30 0')).toContain('Use /slots');

    // Daily cap reflected in /troubleshoot header
    await setBookingsPaused(env.DB, false, '', NOW);
    await setDailyCap(env.DB, 1, NOW);
    calls = [];
    const capped = await sendCmd(`/troubleshoot ${day(8)} 30`);
    expect(capped).toContain('Daily cap: 0/1');
  });

  it('TR9 /troubleshoot widens freeBusy & pending fetch by BUFFER_MS across midnight without skewing daily cap count', async () => {
    const prevDay = day(7);
    const target = day(8);
    const nextDay = day(9);
    await setDateHours(env.DB, target, [{ startMin: 0, endMin: 2 * 60 }], NOW);
    const prevBusyStart = at(prevDay, '23:30');
    const prevBusyEnd = at(prevDay, '23:50');
    // Filter by requested [timeMin, timeMax] matching real Google freeBusy API.
    freeBusy = () => {
      const req = JSON.parse(calls[calls.length - 1].body) as { timeMin: string; timeMax: string };
      const min = Date.parse(req.timeMin);
      const max = Date.parse(req.timeMax);
      const busy = prevBusyStart < max && prevBusyEnd > min
        ? [{ start: new Date(prevBusyStart).toISOString(), end: new Date(prevBusyEnd).toISOString() }]
        : [];
      return Response.json({ calendars: { primary: { busy } } });
    };
    // Also insert a pending booking 23:20–23:50 on prevDay (must not inflate target's daily cap count)
    await env.DB.prepare(
      `INSERT INTO bookings (public_id, type, start_utc, end_utc, guest_name, guest_email, guest_tz, language, topic, status,
                             cancel_token_hash, ip_hash, created_at, expires_at)
       VALUES ('prev-pend', 30, ?, ?, 'Prev', 'prev@example.com', 'UTC', 'en', 'Late night pending booking on previous day',
               'pending', 'h-prev', 'ip-prev', ?, ?)`,
    )
      .bind(at(prevDay, '23:20'), at(prevDay, '23:50'), NOW, NOW + DAY)
      .run();

    const text = await sendCmd(`/troubleshoot ${target} 30`);
    const fbReq = JSON.parse(calls.find((c) => c.url === FREEBUSY_URL)!.body) as { timeMin: string; timeMax: string };
    expect(fbReq.timeMin).toBe(new Date(at(target, '00:00') - 15 * MIN).toISOString());
    expect(fbReq.timeMax).toBe(new Date(at(nextDay, '00:00') + 15 * MIN).toISOString());
    expect(text).toContain('Daily cap: 0/3'); // prevDay's pending row does not count toward target's cap
    expect(text).toContain('00:00 · CALENDAR_BUFFER');
    expect(text).toContain('00:30–01:30 · FREE');
  });
});
