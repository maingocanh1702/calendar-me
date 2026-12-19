// Google Calendar -> D1 external-deletion auto-reconciliation inside the 15-min cron (scheduled.ts step a2).
// Verifies confirmed bookings and active busy blocks deleted directly on Google Calendar (404/410/status='cancelled')
// transition cleanly in D1 BEFORE Pre-call Brief & Morning Agenda, free daily_cap, update Telegram cards, fail closed
// on Google errors/auth failures, respect live confirmed_booking_locks & unresolved busy reservations, stay within the
// RECONCILE_CAP subrequest budget with rotating busy-block coverage, and work offline in DEV_MODE.
import { applyD1Migrations, createScheduledController } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cancelConfirmedFromCalendar,
  claimConfirmedMutation,
  insertBusyBlock,
  markActiveBusyBlockRemovedFromCalendar,
  releaseConfirmedMutation,
  type BookingRow,
} from '../src/worker/lib/db';
import type { Env } from '../src/worker/lib/env';
import { hostTimeToMs } from '../src/worker/lib/time';
import { RECONCILE_CAP } from '../src/worker/scheduled';

type Worker = (typeof import('../src/worker/index'))['default'];
type Json = Record<string, unknown>;
type Call = { url: string; method: string; body: string };

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const MORNING_8AM = hostTimeToMs('2027-01-04', 8 * 60); // Mon 4 Jan 2027 08:00 host time
const SITE = 'https://book.example.com';
const OWNER = 424242;
const BOT = 'test-bot-token';
const BOT_API = `https://api.telegram.org/bot${BOT}/`;
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const EVENTS_PREFIX = 'https://www.googleapis.com/calendar/v3/calendars/primary/events/';
const CALENDAR_ID = 'primary';

const PROD: Env = {
  ...env,
  DEV_MODE: undefined,
  SITE_URL: SITE,
  TELEGRAM_BOT_TOKEN: BOT,
  TELEGRAM_CHAT_ID: String(OWNER),
  RESEND_API_KEY: 're_test_key',
  HOST_NAME: 'Alex Rivera',
  MAIL_FROM: 'hi@example.com',
  GOOGLE_CLIENT_ID: 'test-client',
  GOOGLE_CLIENT_SECRET: 'test-secret',
  GOOGLE_REFRESH_TOKEN: 'test-refresh',
  GOOGLE_CALENDAR_IDS: CALENDAR_ID,
};
const DEV: Env = { ...PROD, DEV_MODE: '1', TELEGRAM_BOT_TOKEN: undefined, RESEND_API_KEY: undefined };

let worker: Worker;
let calls: Call[];
let tokenResponder: () => Response;
let eventResponder: (eventId: string, url: string) => Response | Promise<Response>;

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM bookings'),
    env.DB.prepare('DELETE FROM confirmed_booking_locks'),
    env.DB.prepare('DELETE FROM busy_blocks'),
    env.DB.prepare('DELETE FROM busy_drafts'),
    env.DB.prepare('DELETE FROM host_cancel_drafts'),
    env.DB.prepare('DELETE FROM settings'),
    env.DB.prepare('DELETE FROM dev_outbox'),
  ]);
  calls = [];
  tokenResponder = () => Response.json({ access_token: 'test-access', expires_in: 3600 });
  eventResponder = (id) => Response.json({ id, status: 'confirmed' });
  vi.stubGlobal('fetch', async (resource: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(resource, init);
    const call = { url: req.url, method: req.method, body: await req.text() };
    calls.push(call);
    if (call.url === TOKEN_URL) return tokenResponder();
    if (call.method === 'GET' && call.url.startsWith(EVENTS_PREFIX)) {
      const id = decodeURIComponent(new URL(call.url).pathname.split('/').pop() ?? '');
      return eventResponder(id, call.url);
    }
    if (call.url.startsWith(BOT_API)) return Response.json({ ok: true, result: { message_id: 900 + calls.length } });
    throw new Error(`unexpected fetch ${call.method} ${call.url}`);
  });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(MORNING_8AM);
  vi.resetModules();
  worker = (await import('../src/worker/index')).default;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const runCron = (mode: Env = PROD) =>
  worker.scheduled(createScheduledController({ cron: '*/15 * * * *', scheduledTime: Date.now() }), mode);

const bot = (): Array<{ method: string } & Json> =>
  calls
    .filter((c) => c.url.startsWith(BOT_API))
    .map((c) => ({ method: c.url.slice(BOT_API.length), ...(JSON.parse(c.body) as Json) }));

const eventGets = () =>
  calls
    .filter((c) => c.method === 'GET' && c.url.startsWith(EVENTS_PREFIX))
    .map((c) => decodeURIComponent(new URL(c.url).pathname.split('/').pop() ?? ''));

async function seedBooking(overrides: Partial<BookingRow> = {}): Promise<BookingRow> {
  const now = Date.now();
  const row = {
    public_id: overrides.public_id ?? `pub-${crypto.randomUUID().slice(0, 8)}`,
    type: overrides.type ?? 30,
    start_utc: overrides.start_utc ?? hostTimeToMs('2027-01-04', 10 * 60),
    end_utc: overrides.end_utc ?? hostTimeToMs('2027-01-04', 10 * 60 + 30),
    guest_name: overrides.guest_name ?? 'Ana Lee',
    guest_email: overrides.guest_email ?? 'ana@example.com',
    guest_tz: overrides.guest_tz ?? 'UTC',
    language: overrides.language ?? 'en',
    topic: overrides.topic ?? 'Swapping startup stories',
    link: overrides.link ?? null,
    status: overrides.status ?? 'confirmed',
    cancel_token_hash: overrides.cancel_token_hash ?? 'tok-hash',
    decline_note: overrides.decline_note ?? null,
    gcal_event_id: overrides.gcal_event_id === undefined ? 'evt-1' : overrides.gcal_event_id,
    meet_url: overrides.meet_url === undefined ? 'https://meet.google.com/aaa-bbbb-ccc' : overrides.meet_url,
    tg_message_id: overrides.tg_message_id === undefined ? 301 : overrides.tg_message_id,
    ip_hash: overrides.ip_hash ?? 'ip-hash',
    created_at: overrides.created_at ?? now - 2 * DAY,
    expires_at: overrides.expires_at ?? now - DAY,
    decided_at: overrides.decided_at === undefined ? now - DAY : overrides.decided_at,
    reschedule_count: overrides.reschedule_count ?? 0,
  };
  const keys = Object.keys(row);
  const inserted = await env.DB.prepare(
    `INSERT INTO bookings (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')}) RETURNING *`,
  )
    .bind(...Object.values(row))
    .first<BookingRow>();
  return inserted!;
}

async function seedBusy(overrides: Partial<Parameters<typeof insertBusyBlock>[1]> = {}) {
  const startUtc = overrides.start_utc ?? hostTimeToMs('2027-01-04', 14 * 60);
  const endUtc = overrides.end_utc ?? hostTimeToMs('2027-01-04', 16 * 60);
  return insertBusyBlock(env.DB, {
    public_id: overrides.public_id ?? `b-${crypto.randomUUID().slice(0, 8)}`,
    start_utc: startUtc,
    end_utc: endUtc,
    title: overrides.title ?? 'Deep work',
    recurrence_rule: overrides.recurrence_rule ?? null,
    recurrence_label: overrides.recurrence_label ?? null,
    recurrence_end_utc: overrides.recurrence_end_utc === undefined ? endUtc : overrides.recurrence_end_utc,
    gcal_event_id: overrides.gcal_event_id ?? 'mb-evt-1',
    tg_message_id: overrides.tg_message_id === undefined ? 501 : overrides.tg_message_id,
    dedup_key: overrides.dedup_key ?? null,
    created_at: overrides.created_at ?? MORNING_8AM - HOUR,
  });
}

describe('Google Calendar -> D1 auto-reconcile in cron', () => {
  it('R1 externally deleted confirmed booking (404, 410, status=cancelled) cancels D1, edits Telegram card, suppresses Morning Agenda & Pre-call Brief, sends 0 emails', async () => {
    const startSoon = MORNING_8AM + 25 * MIN; // 08:25 host: inside BOTH Morning Agenda AND 35-min Pre-call Brief!
    const b404 = await seedBooking({ public_id: 'b-404', gcal_event_id: 'evt-404', start_utc: startSoon, end_utc: startSoon + 30 * MIN, tg_message_id: 301 });
    const b410 = await seedBooking({ public_id: 'b-410', gcal_event_id: 'evt-410', start_utc: startSoon + HOUR, end_utc: startSoon + 90 * MIN, tg_message_id: 302 });
    const bCan = await seedBooking({ public_id: 'b-can', gcal_event_id: 'evt-can', start_utc: startSoon + 2 * HOUR, end_utc: startSoon + 150 * MIN, tg_message_id: 303 });

    eventResponder = (id) => {
      if (id === 'evt-404') return new Response(null, { status: 404 });
      if (id === 'evt-410') return new Response(null, { status: 410 });
      if (id === 'evt-can') return Response.json({ id, status: 'cancelled' });
      return Response.json({ id, status: 'confirmed' });
    };

    await runCron();

    // All three transitioned to cancelled in D1 (freeing daily_cap!)
    for (const id of [b404.public_id, b410.public_id, bCan.public_id]) {
      const row = await env.DB.prepare('SELECT status, decided_at, host_reminded_at FROM bookings WHERE public_id = ?').bind(id).first<Json>();
      expect(row).toMatchObject({ status: 'cancelled', decided_at: MORNING_8AM, host_reminded_at: null });
    }

    // Telegram cards edited with calendar-specific copy & no Meet button; ZERO Pre-call Brief & ZERO Morning Agenda!
    const tgCalls = bot();
    expect(tgCalls.filter((c) => c.method === 'sendMessage')).toEqual([]);
    const edits = tgCalls.filter((c) => c.method === 'editMessageText');
    expect(edits).toHaveLength(3);
    for (const edit of edits) {
      expect(String(edit.text)).toContain('Cancelled on Google Calendar. The time is free again.');
      expect(JSON.stringify(edit.reply_markup)).not.toContain('Join Google Meet');
      expect(JSON.stringify(edit.reply_markup)).toContain('Open that day in Google Calendar');
    }

    // Running cron again is a no-op (no further GETs, no duplicate Telegram edits)
    calls = [];
    await runCron();
    expect(eventGets()).toEqual([]);
    expect(bot()).toEqual([]);
  });

  it('R2 live confirmed and tentative events stay confirmed and receive Pre-call Brief and Morning Agenda normally', async () => {
    const startSoon = MORNING_8AM + 20 * MIN;
    await seedBooking({ public_id: 'b-live', gcal_event_id: 'evt-live', start_utc: startSoon, end_utc: startSoon + 30 * MIN, tg_message_id: 310 });
    await seedBooking({ public_id: 'b-tent', gcal_event_id: 'evt-tent', start_utc: startSoon + 2 * HOUR, end_utc: startSoon + 150 * MIN, tg_message_id: 311 });

    eventResponder = (id) => Response.json({ id, status: id === 'evt-tent' ? 'tentative' : 'confirmed' });

    await runCron();

    const rows = (await env.DB.prepare("SELECT public_id, status FROM bookings ORDER BY public_id").all<Json>()).results;
    expect(rows).toEqual([
      { public_id: 'b-live', status: 'confirmed' },
      { public_id: 'b-tent', status: 'confirmed' },
    ]);
    const sends = bot().filter((c) => c.method === 'sendMessage');
    expect(sends).toHaveLength(2); // 1 Pre-call Brief + 1 Morning Agenda
    expect(sends.some((s) => String(s.text).includes('Upcoming call in'))).toBe(true);
    expect(sends.some((s) => String(s.text).includes('Confirmed calls today (2):'))).toBe(true);
  });

  it('R3 fails closed on Google 500/429/malformed/auth errors and trips circuit breaker without blocking other cron steps', async () => {
    const startSoon = MORNING_8AM + 25 * MIN;
    await seedBooking({ public_id: 'b-1', gcal_event_id: 'evt-1', start_utc: startSoon, end_utc: startSoon + 30 * MIN, tg_message_id: 320 });
    await seedBooking({ public_id: 'b-2', gcal_event_id: 'evt-2', start_utc: startSoon + HOUR, end_utc: startSoon + 90 * MIN, tg_message_id: 321 });
    await seedBooking({ public_id: 'b-3', gcal_event_id: 'evt-3', start_utc: startSoon + 2 * HOUR, end_utc: startSoon + 150 * MIN, tg_message_id: 322 });

    // Consecutive 500s -> circuit breaker aborts after 2 Google GETs (b-3 is not fetched), all 3 stay confirmed
    eventResponder = () => new Response(null, { status: 500 });
    await runCron();

    expect(eventGets()).toEqual(['evt-1', 'evt-2']);
    for (const id of ['b-1', 'b-2', 'b-3']) {
      const row = await env.DB.prepare('SELECT status FROM bookings WHERE public_id = ?').bind(id).first<{ status: string }>();
      expect(row?.status).toBe('confirmed');
    }
    // Pre-call brief & Morning Agenda still ran normally despite Google reconcile outage
    expect(bot().filter((c) => c.method === 'sendMessage')).toHaveLength(2);

    // GoogleAuthError (token endpoint 400) -> aborts immediately on first attempt, zero events cancelled
    calls = [];
    vi.resetModules();
    worker = (await import('../src/worker/index')).default;
    tokenResponder = () => new Response(null, { status: 400 });
    await runCron();
    expect(eventGets()).toEqual([]);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM bookings WHERE status = 'confirmed'").first<{ n: number }>())?.n).toBe(3);
  });

  it('R4 skips bookings holding a live confirmed_booking_locks lease and blocks mid-flight lock or reschedule races', async () => {
    const locked = await seedBooking({ public_id: 'b-locked', gcal_event_id: 'evt-locked', tg_message_id: 330 });
    const racing = await seedBooking({ public_id: 'b-racing', gcal_event_id: 'evt-racing', tg_message_id: 331 });
    const rescheduled = await seedBooking({ public_id: 'b-resched', gcal_event_id: 'evt-resched', tg_message_id: 332 });

    const claimedAt = await claimConfirmedMutation(env.DB, locked.id, 0, 'reschedule', MORNING_8AM);
    expect(claimedAt).not.toBeNull();

    eventResponder = async (id) => {
      if (id === 'evt-racing') {
        // Simulate a concurrent host_cancel / reschedule lock taken while GET was in flight
        await claimConfirmedMutation(env.DB, racing.id, 0, 'host_cancel', MORNING_8AM);
        return new Response(null, { status: 404 });
      }
      if (id === 'evt-resched') {
        // Simulate reschedule_count advancing while GET was in flight
        await env.DB.prepare('UPDATE bookings SET reschedule_count = 1 WHERE id = ?').bind(rescheduled.id).run();
        return new Response(null, { status: 404 });
      }
      return new Response(null, { status: 404 });
    };

    await runCron();

    // Locked booking was never even queried; racing & rescheduled bookings were blocked atomically by D1
    expect(eventGets()).toEqual(['evt-racing', 'evt-resched']);
    for (const id of ['b-locked', 'b-racing', 'b-resched']) {
      const row = await env.DB.prepare('SELECT status FROM bookings WHERE public_id = ?').bind(id).first<{ status: string }>();
      expect(row?.status).toBe('confirmed');
    }
    expect(bot().filter((c) => c.method === 'editMessageText')).toEqual([]);

    // Once lock is released, direct helper cancels cleanly and is idempotent
    await releaseConfirmedMutation(env.DB, locked.id, claimedAt!);
    const first = await cancelConfirmedFromCalendar(env.DB, locked.id, 'evt-locked', 0, MORNING_8AM + 1000);
    const second = await cancelConfirmedFromCalendar(env.DB, locked.id, 'evt-locked', 0, MORNING_8AM + 2000);
    expect(first?.status).toBe('cancelled');
    expect(second).toBeNull();
  });

  it('R5 externally deleted active busy blocks (one-off & ongoing recurring) mark removed & edit Telegram card; unresolved reservations stay untouched', async () => {
    const oneOff = await seedBusy({ public_id: 'busy-one', gcal_event_id: 'mb-one', title: 'Dentist', tg_message_id: 510 });
    const ongoing = await seedBusy({
      public_id: 'busy-rec',
      gcal_event_id: 'mb-rec',
      title: 'Standup',
      recurrence_rule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR',
      recurrence_label: 'Every Mon–Fri',
      recurrence_end_utc: null,
      tg_message_id: 511,
    });
    // Seed an unresolved 'creating' reservation — must NEVER be touched by external reconciliation!
    await env.DB.prepare(
      `INSERT INTO busy_blocks (public_id, start_utc, end_utc, title, recurrence_end_utc, gcal_event_id, status, created_at)
       VALUES ('busy-creating', ?1, ?2, 'In flight', ?2, 'mb-creating', 'creating', ?3)`,
    )
      .bind(hostTimeToMs('2027-01-04', 11 * 60), hostTimeToMs('2027-01-04', 12 * 60), MORNING_8AM)
      .run();

    eventResponder = (id) => {
      if (id === 'mb-one') return new Response(null, { status: 404 });
      if (id === 'mb-rec') return Response.json({ id, status: 'cancelled' });
      return Response.json({ id, status: 'confirmed' });
    };

    await runCron();

    expect(eventGets()).toEqual(['mb-one', 'mb-rec']); // 'mb-creating' never checked
    const oneRow = await env.DB.prepare('SELECT status, removed_at FROM busy_blocks WHERE public_id = ?').bind(oneOff.public_id).first<Json>();
    const recRow = await env.DB.prepare('SELECT status, removed_at FROM busy_blocks WHERE public_id = ?').bind(ongoing.public_id).first<Json>();
    const creatingRow = await env.DB.prepare("SELECT status, removed_at FROM busy_blocks WHERE public_id = 'busy-creating'").first<Json>();
    expect(oneRow).toEqual({ status: 'removed', removed_at: MORNING_8AM });
    expect(recRow).toEqual({ status: 'removed', removed_at: MORNING_8AM });
    expect(creatingRow).toEqual({ status: 'creating', removed_at: null });

    const edits = bot().filter((c) => c.method === 'editMessageText');
    expect(edits).toHaveLength(2);
    expect(String(edits[0].text)).toContain('Removed on Google Calendar');
    expect(String(edits[0].text)).toContain('Dentist');
    expect(String(edits[1].text)).toContain('Removed on Google Calendar');
    expect(String(edits[1].text)).toContain('Standup');

    // Direct helper refuses mismatched event id or already-removed row
    expect(await markActiveBusyBlockRemovedFromCalendar(env.DB, oneOff.public_id, 'mb-one', MORNING_8AM)).toBeNull();
  });

  it('R6 caps total Google presence GETs per run at RECONCILE_CAP, prioritizes soonest bookings, and rotates busy blocks across ticks', async () => {
    // Seed 12 confirmed bookings + 8 active busy blocks (20 total > RECONCILE_CAP = 15)
    for (let i = 0; i < 12; i++) {
      const start = MORNING_8AM + (i + 3) * HOUR;
      await seedBooking({
        public_id: `cap-b-${String(i).padStart(2, '0')}`,
        gcal_event_id: `evt-b-${String(i).padStart(2, '0')}`,
        start_utc: start,
        end_utc: start + 30 * MIN,
        tg_message_id: null,
      });
    }
    for (let i = 0; i < 8; i++) {
      const start = hostTimeToMs('2027-01-05', (9 + i) * 60);
      await seedBusy({
        public_id: `cap-busy-${i}`,
        gcal_event_id: `mb-rot-${i}`,
        start_utc: start,
        end_utc: start + 30 * MIN,
        tg_message_id: null,
      });
    }

    await runCron();
    const tick1 = eventGets();
    expect(tick1).toHaveLength(RECONCILE_CAP);
    // First 10 are the soonest confirmed bookings (00..09)
    expect(tick1.slice(0, 10)).toEqual(Array.from({ length: 10 }, (_, i) => `evt-b-${String(i).padStart(2, '0')}`));
    const busyTick1 = tick1.slice(10);
    expect(busyTick1).toHaveLength(5);

    // Advance 15 minutes and run again -> busy-block slice rotates so all 8 busy blocks get covered across 2 ticks!
    calls = [];
    vi.setSystemTime(MORNING_8AM + 15 * MIN);
    await runCron();
    const tick2 = eventGets();
    expect(tick2).toHaveLength(RECONCILE_CAP);
    const busyTick2 = tick2.slice(10);
    expect(busyTick2).toHaveLength(5);
    const coveredBusy = new Set([...busyTick1, ...busyTick2]);
    expect(coveredBusy.size).toBeGreaterThan(5);
  });

  it('R7 DEV_MODE reconciles via dev_outbox with zero outbound network fetch', async () => {
    const start = MORNING_8AM + 20 * MIN;
    await seedBooking({ public_id: 'dev-gone', gcal_event_id: 'dev-dev-gone', start_utc: start, end_utc: start + 30 * MIN, tg_message_id: 401 });
    await seedBooking({ public_id: 'dev-keep', gcal_event_id: 'dev-dev-keep', start_utc: start + HOUR, end_utc: start + 90 * MIN, tg_message_id: 402 });
    await seedBusy({ public_id: 'dev-busy-gone', gcal_event_id: 'dev-busy-1', tg_message_id: 520 });

    // Record external deletions in dev_outbox
    await env.DB.batch([
      env.DB.prepare('INSERT INTO dev_outbox (kind, payload, created_at) VALUES (?, ?, ?)').bind(
        'google.delete',
        JSON.stringify({ eventId: 'dev-dev-gone' }),
        MORNING_8AM - 5 * MIN,
      ),
      env.DB.prepare('INSERT INTO dev_outbox (kind, payload, created_at) VALUES (?, ?, ?)').bind(
        'google.busy.delete',
        JSON.stringify({ eventId: 'dev-busy-1' }),
        MORNING_8AM - 5 * MIN,
      ),
    ]);

    await runCron(DEV);

    expect(calls).toEqual([]); // zero outbound HTTP calls in DEV_MODE
    expect((await env.DB.prepare("SELECT status FROM bookings WHERE public_id = 'dev-gone'").first<{ status: string }>())?.status).toBe('cancelled');
    expect((await env.DB.prepare("SELECT status FROM bookings WHERE public_id = 'dev-keep'").first<{ status: string }>())?.status).toBe('confirmed');
    expect((await env.DB.prepare("SELECT status FROM busy_blocks WHERE public_id = 'dev-busy-gone'").first<{ status: string }>())?.status).toBe('removed');
  });

  it('R8 skips reconciliation cleanly when Google credentials are unconfigured in PROD', async () => {
    await seedBooking({ public_id: 'no-gcal', gcal_event_id: 'evt-no-gcal', start_utc: MORNING_8AM + 3 * HOUR, end_utc: MORNING_8AM + 4 * HOUR });
    await runCron({ ...PROD, GOOGLE_REFRESH_TOKEN: undefined });
    expect(eventGets()).toEqual([]);
    expect((await env.DB.prepare("SELECT status FROM bookings WHERE public_id = 'no-gcal'").first<{ status: string }>())?.status).toBe('confirmed');
  });
});
