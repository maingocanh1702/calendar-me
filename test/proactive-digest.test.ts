// Proactive Cron Digests — Pending Expiring-Soon Nudge (step c2),
// Morning Agenda Digest (step c3), `/digest` command & inline controls, `/status` & `/help`,
// truncation safety, DEV_MODE outbox, rolling-deploy resilience, and all 12 edge cases (§4.3).
import { applyD1Migrations, createExecutionContext, createScheduledController } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EXPIRY_REMIND_MIN_AGE_MS, EXPIRY_REMIND_WINDOW_MS } from '../src/data/meet';
import {
  bookingByPublicId,
  CLAIM_MS,
  claimExpiryReminder,
  insertBusyBlock,
  upcomingExpiringPending,
  type BookingRow,
} from '../src/worker/lib/db';
import type { Env } from '../src/worker/lib/env';
import { manageToken, sha256Hex } from '../src/worker/lib/security';
import { getDigestSettings, setDigestEnabled, setDigestHour } from '../src/worker/lib/settings';
import { digestMenuMessage, formatExpiryReminder, formatMorningAgenda } from '../src/worker/lib/telegram';
import { hostTimeToMs } from '../src/worker/lib/time';

type Worker = (typeof import('../src/worker/index'))['default'];
type Json = Record<string, unknown>;
type Call = { url: string; method: string; body: string };
type Outbox = { id: number; kind: string; payload: string };
type InlineBtn = { text: string; callback_data?: string; url?: string; web_app?: { url: string } };

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
// Mon 4 Jan 2027 08:00 host time
const MORNING_8AM = hostTimeToMs('2027-01-04', 8 * 60);
const NOON = hostTimeToMs('2027-01-04', 12 * 60);
const SITE = 'https://book.example.com';
const LOCAL = 'http://localhost';
const OWNER = 424242;
const SECRET = 'test-webhook-secret';
const MANAGE_SECRET = 'test-manage-secret-32-bytes-long!';
const BOT = 'test-bot-token';
const BOT_API = `https://api.telegram.org/bot${BOT}/`;
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FREEBUSY_URL = 'https://www.googleapis.com/calendar/v3/freeBusy';
const INSERT_URL = 'https://www.googleapis.com/calendar/v3/calendars/primary/events?conferenceDataVersion=1&sendUpdates=all';
const RESEND_URL = 'https://api.resend.com/emails';
const CALENDAR_ID = 'owner@example.com';

const PROD: Env = {
  ...env,
  DEV_MODE: undefined,
  SITE_URL: SITE,
  GOOGLE_CLIENT_ID: 'test-client',
  GOOGLE_CLIENT_SECRET: 'test-secret',
  GOOGLE_REFRESH_TOKEN: 'test-refresh',
  GOOGLE_CALENDAR_IDS: CALENDAR_ID,
  RESEND_API_KEY: 're_test_key',
  MANAGE_TOKEN_SECRET: MANAGE_SECRET,
  TELEGRAM_BOT_TOKEN: BOT,
  TELEGRAM_CHAT_ID: String(OWNER),
  TELEGRAM_WEBHOOK_SECRET: SECRET,
};
const DEV: Env = { ...PROD, DEV_MODE: '1', IP_SALT: 'test-salt', TELEGRAM_BOT_TOKEN: undefined, RESEND_API_KEY: undefined };

let worker: Worker;
let calls: Call[];
let botAnswer: () => Response | Promise<Response>;

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM bookings'),
    env.DB.prepare('DELETE FROM busy_blocks'),
    env.DB.prepare('DELETE FROM host_cancel_drafts'),
    env.DB.prepare('DELETE FROM settings'),
    env.DB.prepare('DELETE FROM dev_outbox'),
  ]);
  calls = [];
  botAnswer = () => Response.json({ ok: true, result: { message_id: 900 + calls.length } });
  vi.stubGlobal('fetch', async (resource: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(resource, init);
    const call = { url: req.url, method: req.method, body: await req.text() };
    calls.push(call);
    if (call.url === TOKEN_URL) return Response.json({ access_token: 'test-access', expires_in: 3600 });
    if (call.url === FREEBUSY_URL) return Response.json({ calendars: { [CALENDAR_ID]: { busy: [] } } });
    if (call.url === INSERT_URL) return Response.json({ id: 'evt-1', hangoutLink: 'https://meet.google.com/aaa-bbbb-ccc' });
    if (call.method === 'GET' && call.url.startsWith('https://www.googleapis.com/calendar/v3/calendars/primary/events/')) {
      const id = decodeURIComponent(new URL(call.url).pathname.split('/').pop() ?? '');
      return Response.json({ id, status: 'confirmed' });
    }
    if (call.url === RESEND_URL) return Response.json({ id: 'mail-1' });
    if (call.url.startsWith(BOT_API)) return botAnswer();
    throw new Error(`unexpected fetch ${call.url}`);
  });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOON);
  vi.resetModules();
  worker = (await import('../src/worker/index')).default;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const bot = (): Array<{ method: string } & Json> =>
  calls
    .filter((c) => c.url.startsWith(BOT_API))
    .map((c) => ({ method: c.url.slice(BOT_API.length), ...(JSON.parse(c.body) as Json) }));
const outbox = async () => (await env.DB.prepare('SELECT id, kind, payload FROM dev_outbox ORDER BY id').all<Outbox>()).results;
const kbOf = (call: Record<string, unknown> | undefined): InlineBtn[][] =>
  ((call?.reply_markup as { inline_keyboard?: InlineBtn[][] } | undefined)?.inline_keyboard ?? []);
const allCallbacks = (rows: InlineBtn[][]): string[] =>
  rows.flat().flatMap((b) => (b.callback_data ? [b.callback_data] : []));

async function runCronNow(mode: Env = PROD) {
  await worker.scheduled(createScheduledController({ cron: '*/15 * * * *', scheduledTime: Date.now() }), mode);
}

async function hook(update: unknown, mode: Env = PROD) {
  const base = mode.DEV_MODE === '1' ? LOCAL : SITE;
  const res = await worker.fetch(
    new Request(`${base}/api/telegram`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': SECRET },
      body: JSON.stringify(update),
    }),
    mode,
    createExecutionContext(),
  );
  return { status: res.status, body: (await res.json()) as Json };
}

const msg = (text: string, id = 50) => ({
  update_id: 1,
  message: {
    message_id: id,
    from: { id: OWNER, is_bot: false, first_name: 'Owner' },
    chat: { id: OWNER, type: 'private' },
    date: 1,
    text,
  },
});

const press = (data: string, o: { id?: string; msgId?: number; text?: string } = {}) => ({
  update_id: 2,
  callback_query: {
    id: o.id ?? 'cq-1',
    from: { id: OWNER, is_bot: false, first_name: 'Owner' },
    message: {
      message_id: o.msgId ?? 500,
      chat: { id: OWNER, type: 'private' },
      date: 1,
      ...(o.text !== undefined ? { text: o.text } : {}),
    },
    chat_instance: '1',
    data,
  },
});

async function seedBooking(overrides: Json = {}) {
  const now = Date.now();
  const start = hostTimeToMs('2027-01-06', 14 * 60);
  const row: Json = {
    public_id: `pub-${crypto.randomUUID().slice(0, 8)}`,
    type: 30,
    start_utc: start,
    end_utc: start + 30 * MIN,
    guest_name: 'Minh Tran',
    guest_email: 'minh@example.com',
    guest_tz: 'UTC',
    language: 'en',
    topic: 'A thoughtful conversation about engineering and writing',
    status: 'pending',
    cancel_token_hash: 'hash-1',
    ip_hash: 'ip-1',
    gcal_event_id: null,
    meet_url: null,
    tg_message_id: 77,
    created_at: now - 3 * HOUR,
    expires_at: now + 2 * HOUR,
    decided_at: null,
    expiry_reminded_at: null,
    ...overrides,
  };
  const keys = Object.keys(row);
  await env.DB.prepare(`INSERT INTO bookings (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
    .bind(...Object.values(row))
    .run();
  return (await bookingByPublicId(env.DB, String(row.public_id)))!;
}

describe('Step (c2) Pending Expiring-Soon Nudge', () => {
  it('PD1 enforces exact 3h expiry window and 1h minimum age boundaries', async () => {
    await seedBooking({ public_id: 'at-now', expires_at: NOON, created_at: NOON - 2 * HOUR }); // expired in step (a)
    await seedBooking({ public_id: 'inside-1ms', expires_at: NOON + 1, created_at: NOON - EXPIRY_REMIND_MIN_AGE_MS });
    await seedBooking({ public_id: 'inside-3h', expires_at: NOON + EXPIRY_REMIND_WINDOW_MS, created_at: NOON - 2 * HOUR });
    await seedBooking({ public_id: 'outside-3h', expires_at: NOON + EXPIRY_REMIND_WINDOW_MS + 1, created_at: NOON - 2 * HOUR });
    await seedBooking({ public_id: 'too-young', expires_at: NOON + 30 * MIN, created_at: NOON - EXPIRY_REMIND_MIN_AGE_MS + 1 });

    const candidates = await upcomingExpiringPending(env.DB, NOON, EXPIRY_REMIND_WINDOW_MS, EXPIRY_REMIND_MIN_AGE_MS, 50);
    expect(candidates.map((r) => r.public_id)).toEqual(['inside-1ms', 'inside-3h']);
  });

  it('PD2 skips bookings younger than 1h (notice=1h), live claims, and rows just delivered by step (b) retry (Edge Cases #3, #4)', async () => {
    await seedBooking({ public_id: 'young-10m', created_at: NOON - 10 * MIN, expires_at: NOON + 30 * MIN, tg_message_id: 77 });
    await seedBooking({ public_id: 'no-tg-msg', created_at: NOON - 3 * HOUR, expires_at: NOON + 2 * HOUR, tg_message_id: null });
    await seedBooking({ public_id: 'live-claim', created_at: NOON - 3 * HOUR, expires_at: NOON + 2 * HOUR, decided_at: NOON - CLAIM_MS + 1 });

    // Before step (b) runs, upcomingExpiringPending excludes all three
    const beforeCandidates = await upcomingExpiringPending(env.DB, NOON, EXPIRY_REMIND_WINDOW_MS, EXPIRY_REMIND_MIN_AGE_MS, 50);
    expect(beforeCandidates).toEqual([]);

    // Step (b) delivers the initial request notice for no-tg-msg, and step (c2) does NOT double-notify it in the same run
    await runCronNow();
    expect((await bookingByPublicId(env.DB, 'young-10m'))?.expiry_reminded_at).toBeNull();
    expect((await bookingByPublicId(env.DB, 'live-claim'))?.expiry_reminded_at).toBeNull();
    expect((await bookingByPublicId(env.DB, 'no-tg-msg'))?.tg_message_id).not.toBeNull();
    expect((await bookingByPublicId(env.DB, 'no-tg-msg'))?.expiry_reminded_at).toBeNull();
    expect(bot()).toHaveLength(1);
    expect(String(bot()[0].text)).toContain('New call request');
    expect(String(bot()[0].text)).not.toContain('Reminder:');
  });

  it('PD3 sends reminder reply to tg_message_id with Approve/Decline, at-most-once across runs (Edge Case #2)', async () => {
    const b = await seedBooking({ public_id: 'nudge-1', tg_message_id: 88, expires_at: NOON + 2 * HOUR });
    await runCronNow();
    expect((await bookingByPublicId(env.DB, b.public_id))?.expiry_reminded_at).toBe(NOON);
    expect(bot()).toHaveLength(1);
    expect(bot()[0]).toMatchObject({
      method: 'sendMessage',
      reply_parameters: { message_id: 88, allow_sending_without_reply: true },
      reply_markup: {
        inline_keyboard: [
          [
            { text: 'Approve', callback_data: 'a:nudge-1:r0' },
            { text: 'Decline', callback_data: 'd:nudge-1:r0' },
          ],
        ],
      },
    });
    expect(String(bot()[0].text)).toContain('Reminder: Minh Tran’s request');
    expect(String(bot()[0].text)).toContain('expires in ~2 hours');
    expect(calls[0].body).not.toContain('parse_mode');

    // Second run sends nothing
    calls = [];
    await runCronNow();
    expect(bot()).toEqual([]);
  });

  it('PD4 tapping Approve or 2-step Decline (d: -> dbr: / dcr:) on a Reminder updates original card AND closes reminder cleanly', async () => {
    const b1 = await seedBooking({ public_id: 'nudge-approve', tg_message_id: 88, expires_at: NOON + 2 * HOUR });
    const reminderText1 = formatExpiryReminder(b1, NOON);
    await hook(press(`a:${b1.public_id}`, { msgId: 901, text: reminderText1 }));
    expect((await bookingByPublicId(env.DB, b1.public_id))?.status).toBe('confirmed');
    const edits = bot().filter((c) => c.method === 'editMessageText');
    expect(edits.map((e) => e.message_id)).toEqual([88, 901]);
    expect(String(edits[0].text)).toContain('Approved.');
    expect(String(edits[1].text)).toContain('Approved.');
    expect(String(edits[1].text)).not.toContain('Upcoming calls');

    // Decline from Reminder: d: swaps to dcr:/dbr: keeping reminder text; dbr: restores a:/d:; dcr: updates BOTH original card 89 and reminder 902
    const b2 = await seedBooking({ public_id: 'nudge-decline', tg_message_id: 89, expires_at: NOON + 2 * HOUR });
    const reminderText2 = formatExpiryReminder(b2, NOON);
    calls = [];
    await hook(press(`d:${b2.public_id}:r0`, { msgId: 902, text: reminderText2 }));
    expect(String(bot()[0].text)).toMatch(/^Reminder:/);
    expect(allCallbacks(kbOf(bot()[0]))).toEqual([`dcr:${b2.public_id}:r0`, `dbr:${b2.public_id}:r0`]);

    calls = [];
    await hook(press(`dbr:${b2.public_id}:r0`, { msgId: 902, text: reminderText2 }));
    expect(String(bot()[0].text)).toMatch(/^Reminder:/);
    expect(allCallbacks(kbOf(bot()[0]))).toEqual([`a:${b2.public_id}:r0`, `d:${b2.public_id}:r0`]);

    calls = [];
    await hook(press(`dcr:${b2.public_id}:r0`, { msgId: 902, text: reminderText2 }));
    expect((await bookingByPublicId(env.DB, b2.public_id))?.status).toBe('declined');
    const decEdits = bot().filter((c) => c.method === 'editMessageText');
    expect(decEdits.map((e) => e.message_id)).toEqual([89, 902]);
    expect(String(decEdits[0].text)).toContain('Declined.');
    expect(String(decEdits[1].text)).toContain('Declined.');
    expect(kbOf(decEdits[1])).toEqual([]);
  });

  it('PD5 parallel claimExpiryReminder calls let only one win (Edge Case #2)', async () => {
    const b = await seedBooking({ public_id: 'nudge-race', expires_at: NOON + 2 * HOUR });
    const [r1, r2] = await Promise.all([
      claimExpiryReminder(env.DB, b.id, NOON),
      claimExpiryReminder(env.DB, b.id, NOON + 1),
    ]);
    expect([r1, r2].filter(Boolean)).toHaveLength(1);
  });

  it('PD6 guest POST /api/reschedule on pending booking resets expiry_reminded_at to NULL (Edge Case #5)', async () => {
    const pubId = 'resched-pending-1';
    const token = await manageToken(MANAGE_SECRET, pubId);
    const hash = await sha256Hex(token);
    await seedBooking({
      public_id: pubId,
      start_utc: hostTimeToMs('2027-01-07', 10 * 60),
      end_utc: hostTimeToMs('2027-01-07', 10 * 60 + 30),
      cancel_token_hash: hash,
      created_at: NOON - 22 * HOUR,
      expires_at: NOON + 2 * HOUR,
      expiry_reminded_at: NOON - 30 * MIN,
      tg_message_id: 91,
    });
    expect((await bookingByPublicId(env.DB, pubId))?.expiry_reminded_at).not.toBeNull();

    const newStartIso = new Date(hostTimeToMs('2027-01-08', 11 * 60)).toISOString().replace('.000Z', 'Z');
    const res = await worker.fetch(
      new Request(`${SITE}/api/reschedule`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: SITE },
        body: JSON.stringify({ id: pubId, token, start: newStartIso, tz: 'UTC' }),
      }),
      PROD,
      createExecutionContext(),
    );
    expect(res.status).toBe(200);
    expect((await bookingByPublicId(env.DB, pubId))?.expiry_reminded_at).toBeNull();
  });

  it('PD7 Telegram failure during nudge keeps expiry_reminded_at set (no retry spam) and logs class only (Edge Case #9)', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const b = await seedBooking({ public_id: 'nudge-fail', expires_at: NOON + 2 * HOUR });
    botAnswer = () => Response.json({ ok: false, error_code: 500 }, { status: 500 });

    await runCronNow();
    expect((await bookingByPublicId(env.DB, b.public_id))?.expiry_reminded_at).toBe(NOON);
    expect(errSpy.mock.calls.flat().join('\n')).toContain('cron nudge-fail: expiry reminder failed (Error)');

    // Next run does NOT retry
    calls = [];
    await runCronNow();
    expect(calls).toEqual([]);
  });

  it('PD8 step (c2) failure does not block Morning Agenda or other cron steps (Edge Case #12)', async () => {
    vi.setSystemTime(MORNING_8AM);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    // Seed a confirmed call today so Morning Agenda (c3) fires
    await seedBooking({
      public_id: 'conf-today-1',
      status: 'confirmed',
      start_utc: hostTimeToMs('2027-01-04', 10 * 60),
      end_utc: hostTimeToMs('2027-01-04', 10 * 60 + 30),
      gcal_event_id: 'evt-1',
      decided_at: MORNING_8AM - HOUR,
    });
    // Simulate missing 0009 column query failure on upcomingExpiringPending
    const faultyDb = new Proxy(env.DB, {
      get: (db, key) =>
        key !== 'prepare'
          ? Reflect.get(db, key)
          : (sql: string) => {
              if (sql.includes('expiry_reminded_at IS NULL')) {
                throw new Error('no such column: expiry_reminded_at');
              }
              return db.prepare(sql);
            },
    });
    await runCronNow({ ...PROD, DB: faultyDb });
    expect(errSpy.mock.calls.flat().join('\n')).toContain('cron: expiry reminder query failed (Error)');
    expect(bot()).toHaveLength(1);
    expect(String(bot()[0].text)).toContain('Good morning! Agenda for Mon 4 Jan (2027-01-04):');
  });
});

describe('Step (c3) Morning Agenda Digest', () => {
  it('PD9 sends once at 08:00 host time with confirmed today, pending & busy blocks, silent on second run same day, fires next day (Edge Case #1)', async () => {
    vi.setSystemTime(MORNING_8AM);
    await seedBooking({
      public_id: 'c-today',
      status: 'confirmed',
      guest_name: 'Today Guest',
      start_utc: hostTimeToMs('2027-01-04', 10 * 60),
      end_utc: hostTimeToMs('2027-01-04', 10 * 60 + 30),
      gcal_event_id: 'evt-today',
      decided_at: MORNING_8AM - DAY,
    });
    await seedBooking({
      public_id: 'p-wait',
      status: 'pending',
      guest_name: 'Waiting Guest',
      start_utc: hostTimeToMs('2027-01-06', 14 * 60),
      end_utc: hostTimeToMs('2027-01-06', 14 * 60 + 30),
      created_at: MORNING_8AM - 2 * HOUR,
      expires_at: MORNING_8AM + 12 * HOUR,
    });
    await insertBusyBlock(env.DB, {
      public_id: 'busy-today',
      start_utc: hostTimeToMs('2027-01-04', 14 * 60),
      end_utc: hostTimeToMs('2027-01-04', 16 * 60),
      title: 'Deep work',
      recurrence_rule: null,
      recurrence_label: null,
      recurrence_end_utc: hostTimeToMs('2027-01-04', 16 * 60),
      gcal_event_id: 'gcal-busy-today',
      tg_message_id: null,
      dedup_key: null,
      created_at: MORNING_8AM - DAY,
    });

    await runCronNow();
    expect(bot()).toHaveLength(1);
    const text = String(bot()[0].text);
    expect(text).toContain('Good morning! Agenda for Mon 4 Jan (2027-01-04):');
    expect(text).toContain('Confirmed calls today (1):');
    expect(text).toContain('Today Guest');
    expect(text).toContain('Waiting for approval (1):');
    expect(text).toContain('Waiting Guest');
    expect(text).toContain('Busy blocks today (1):');
    expect(text).toContain('Deep work');
    expect(allCallbacks(kbOf(bot()[0]))).toEqual(['hub:up', 'b:d:0']);
    expect((await getDigestSettings(env.DB)).digestLastSentDate).toBe('2027-01-04');

    // Second run at 08:15 same day is silent
    vi.setSystemTime(MORNING_8AM + 15 * MIN);
    calls = [];
    await runCronNow();
    expect(bot()).toEqual([]);

    // Next morning at 08:00 fires again (pending still waiting!)
    vi.setSystemTime(MORNING_8AM + DAY);
    await env.DB.prepare("UPDATE bookings SET expires_at = ? WHERE public_id = 'p-wait'").bind(MORNING_8AM + 2 * DAY).run();
    calls = [];
    await runCronNow();
    expect(bot()).toHaveLength(1);
    expect(String(bot()[0].text)).toContain('Tue 5 Jan (2027-01-05)');
    expect((await getDigestSettings(env.DB)).digestLastSentDate).toBe('2027-01-05');
  });

  it('PD10 is 100% silent on empty days even when active recurring busy_blocks exist today (Edge Case #6)', async () => {
    vi.setSystemTime(MORNING_8AM);
    await insertBusyBlock(env.DB, {
      public_id: 'busy-daily',
      start_utc: hostTimeToMs('2027-01-04', 9 * 60),
      end_utc: hostTimeToMs('2027-01-04', 9 * 60 + 30),
      title: 'Daily standup',
      recurrence_rule: 'FREQ=DAILY',
      recurrence_label: 'Daily',
      recurrence_end_utc: null,
      gcal_event_id: 'gcal-busy-daily',
      tg_message_id: null,
      dedup_key: null,
      created_at: MORNING_8AM - DAY,
    });
    // Also a past confirmed call today that already ended before 08:00
    await seedBooking({
      public_id: 'c-ended-early',
      status: 'confirmed',
      start_utc: hostTimeToMs('2027-01-04', 6 * 60),
      end_utc: hostTimeToMs('2027-01-04', 6 * 60 + 30),
      gcal_event_id: 'evt-early',
      decided_at: MORNING_8AM - DAY,
    });

    await runCronNow();
    expect(bot()).toEqual([]);
    expect((await getDigestSettings(env.DB)).digestLastSentDate).toBe('');
  });

  it('PD11 sends when only pending exists (0 confirmed today) and when only confirmed today exists (0 pending)', async () => {
    vi.setSystemTime(MORNING_8AM);
    await seedBooking({
      public_id: 'p-only',
      status: 'pending',
      expires_at: MORNING_8AM + 12 * HOUR,
    });
    await runCronNow();
    expect(bot()).toHaveLength(1);
    expect(String(bot()[0].text)).toContain('Waiting for approval (1):');
    expect(String(bot()[0].text)).not.toContain('Confirmed calls today');

    // Reset next day with confirmed only
    await env.DB.prepare('DELETE FROM bookings').run();
    vi.setSystemTime(MORNING_8AM + DAY);
    await seedBooking({
      public_id: 'c-only',
      status: 'confirmed',
      start_utc: hostTimeToMs('2027-01-05', 11 * 60),
      end_utc: hostTimeToMs('2027-01-05', 11 * 60 + 30),
      gcal_event_id: 'evt-only',
      decided_at: MORNING_8AM,
    });
    calls = [];
    await runCronNow();
    expect(bot()).toHaveLength(1);
    expect(String(bot()[0].text)).toContain('Confirmed calls today (1):');
    expect(String(bot()[0].text)).not.toContain('Waiting for approval');
  });

  it('PD12 respects /digest off, custom hour (/digest 9), 2h window, late enable at 15:00, and hour=23 boundary (Edge Cases #7, #8)', async () => {
    await seedBooking({
      public_id: 'c-win',
      status: 'confirmed',
      start_utc: hostTimeToMs('2027-01-04', 23 * 60 + 30),
      end_utc: hostTimeToMs('2027-01-05', 0),
      gcal_event_id: 'evt-win',
      decided_at: MORNING_8AM - DAY,
      host_reminded_at: MORNING_8AM - DAY, // isolate step (c3) from step (c) pre-call brief at 23:15
    });

    // Disabled -> silent at 08:00
    await setDigestEnabled(env.DB, false, MORNING_8AM);
    vi.setSystemTime(MORNING_8AM);
    await runCronNow();
    expect(bot()).toEqual([]);

    // Enabled at 15:00 with digestHour=8 -> outside [8, 10), silent! (Edge Case #7)
    await setDigestEnabled(env.DB, true, hostTimeToMs('2027-01-04', 15 * 60));
    vi.setSystemTime(hostTimeToMs('2027-01-04', 15 * 60));
    await runCronNow();
    expect(bot()).toEqual([]);

    // Custom hour 9 -> silent at 08:45, fires at 09:45 (inside [9, 11))
    await setDigestHour(env.DB, 9, MORNING_8AM);
    vi.setSystemTime(hostTimeToMs('2027-01-04', 8 * 60 + 45));
    await runCronNow();
    expect(bot()).toEqual([]);

    vi.setSystemTime(hostTimeToMs('2027-01-04', 9 * 60 + 45));
    await runCronNow();
    expect(bot()).toHaveLength(1);

    // Hour 23 boundary: silent at 00:15 next day (must NOT wrap into next day!), fires at 23:15 (Edge Case #8)
    await setDigestHour(env.DB, 23, MORNING_8AM);
    await env.DB.prepare("DELETE FROM settings WHERE key = 'digest_last_sent_date'").run();
    vi.setSystemTime(hostTimeToMs('2027-01-05', 15)); // 00:15 Tue 5 Jan
    await seedBooking({
      public_id: 'c-tue',
      status: 'confirmed',
      start_utc: hostTimeToMs('2027-01-05', 10 * 60),
      end_utc: hostTimeToMs('2027-01-05', 10 * 60 + 30),
      gcal_event_id: 'evt-tue',
      decided_at: MORNING_8AM,
    });
    calls = [];
    await runCronNow();
    expect(bot()).toEqual([]);

    vi.setSystemTime(hostTimeToMs('2027-01-04', 23 * 60 + 15));
    calls = [];
    await runCronNow();
    expect(bot()).toHaveLength(1);
  });

  it('PD13 parallel cron runs at 08:00 send at most one Morning Agenda (Edge Case #1)', async () => {
    vi.setSystemTime(MORNING_8AM);
    await seedBooking({
      public_id: 'c-parallel',
      status: 'confirmed',
      start_utc: hostTimeToMs('2027-01-04', 10 * 60),
      end_utc: hostTimeToMs('2027-01-04', 10 * 60 + 30),
      gcal_event_id: 'evt-par',
      decided_at: MORNING_8AM - DAY,
    });
    await Promise.all([runCronNow(), runCronNow()]);
    expect(bot()).toHaveLength(1);
  });

  it('PD14 DEV_MODE cron writes expiry nudge & Morning Agenda to dev_outbox with zero network fetch (Edge Case #11)', async () => {
    vi.setSystemTime(MORNING_8AM);
    await seedBooking({
      public_id: 'dev-nudge',
      status: 'pending',
      created_at: MORNING_8AM - 3 * HOUR,
      expires_at: MORNING_8AM + 2 * HOUR,
      tg_message_id: 99,
    });
    await runCronNow(DEV);
    expect(calls).toEqual([]);
    const out = await outbox();
    const texts = out.filter((o) => o.kind === 'telegram.sendMessage').map((o) => String((JSON.parse(o.payload) as Json).text));
    expect(texts.some((t) => t.startsWith('Reminder:'))).toBe(true);
    expect(texts.some((t) => t.startsWith('Good morning! Agenda for'))).toBe(true);
  });
});

describe('/digest command, inline menu, /status, /help & formatting safety', () => {
  it('PD15 /digest opens interactive menu; buttons dg:1, dg:0, dgh:7/8/9 toggle and redraw idempotently', async () => {
    await hook(msg('/digest'));
    expect(String(bot()[0].text)).toBe('Morning digest: On (08:00 UTC)');
    expect(allCallbacks(kbOf(bot()[0]))).toEqual(['dg:1', 'dg:0', 'dgh:7', 'dgh:8', 'dgh:9', 'dg:test']);

    // Turn off via dg:0
    calls = [];
    await hook(press('dg:0', { msgId: 500 }));
    expect((await getDigestSettings(env.DB)).digestEnabled).toBe(false);
    expect(String(bot()[0].text)).toContain('Off');
    expect(bot()[1].text).toBe('Digest: Off');

    // Second dg:0 -> Already Off
    calls = [];
    await hook(press('dg:0', { msgId: 500 }));
    expect(bot()[1].text).toBe('Already Off');

    // Change hour via dgh:9
    calls = [];
    await hook(press('dgh:9', { msgId: 500 }));
    expect((await getDigestSettings(env.DB)).digestHour).toBe(9);
    expect(bot()[1].text).toBe('Digest: 09:00');

    // Turn on via dg:1
    calls = [];
    await hook(press('dg:1', { msgId: 500 }));
    expect((await getDigestSettings(env.DB)).digestEnabled).toBe(true);
    expect(bot()[1].text).toBe('Digest: On');
  });

  it('PD16 /digest on|off|<0..23>|invalid updates settings and /status + /help reflect digest state', async () => {
    await hook(msg('/digest off'));
    expect((await getDigestSettings(env.DB)).digestEnabled).toBe(false);
    expect(bot()[0].text).toBe('Morning digest is now Off.');

    calls = [];
    await hook(msg('/status'));
    expect(String(bot()[0].text)).toContain('Digest: Off');

    calls = [];
    await hook(msg('/digest 9'));
    expect((await getDigestSettings(env.DB)).digestHour).toBe(9);
    expect(String(bot()[0].text)).toContain('09:00 UTC (Off)');

    calls = [];
    await hook(msg('/digest on'));
    expect((await getDigestSettings(env.DB)).digestEnabled).toBe(true);

    calls = [];
    await hook(msg('/status'));
    expect(String(bot()[0].text)).toContain('Digest: On (09:00)');

    // Invalid args
    for (const bad of ['/digest 24', '/digest -1', '/digest abc', '/digest 8:30']) {
      calls = [];
      await hook(msg(bad));
      expect(String(bot()[0].text)).toContain('/digest [on|off|0..23|test]');
    }

    calls = [];
    await hook(msg('/help'));
    expect(String(bot()[0].text)).toContain('/digest');
  });

  it('PD17 /digest test and dg:test preview today without ever mutating digest_last_sent_date', async () => {
    // Empty day preview
    await hook(msg('/digest test'));
    expect(bot()[0].text).toBe('No confirmed calls today and no waiting requests.');
    expect((await getDigestSettings(env.DB)).digestLastSentDate).toBe('');

    // Non-empty day preview via button dg:test
    await seedBooking({
      public_id: 'c-prev',
      status: 'confirmed',
      guest_name: 'Preview Guest',
      start_utc: hostTimeToMs('2027-01-04', 15 * 60),
      end_utc: hostTimeToMs('2027-01-04', 15 * 60 + 30),
      gcal_event_id: 'evt-prev',
      decided_at: NOON - HOUR,
    });
    calls = [];
    await hook(press('dg:test', { msgId: 500 }));
    expect(bot()[0].method).toBe('sendMessage');
    expect(String(bot()[0].text)).toContain('Preview Guest');
    expect(bot()[1].text).toBe('Preview sent');
    expect((await getDigestSettings(env.DB)).digestLastSentDate).toBe('');
  });

  it('PD18 formatMorningAgenda truncates <= 3960 chars with "… (N more)", plain text, and callback_data <= 64 bytes (Edge Case #10)', () => {
    const encoder = new TextEncoder();
    const makeRow = (i: number, status: 'confirmed' | 'pending'): BookingRow => ({
      id: i + 1,
      public_id: `pub-${i}`,
      type: 60,
      start_utc: hostTimeToMs('2027-01-04', 9 * 60) + i * 15 * MIN,
      end_utc: hostTimeToMs('2027-01-04', 10 * 60) + i * 15 * MIN,
      guest_name: `Guest ${i} ${'X'.repeat(50)}`,
      guest_email: `g${i}@example.com`,
      guest_tz: 'UTC',
      language: 'en',
      topic: 'Topic',
      link: null,
      status,
      cancel_token_hash: 'h',
      decline_note: null,
      gcal_event_id: status === 'confirmed' ? `ev-${i}` : null,
      meet_url: null,
      tg_message_id: 100 + i,
      ip_hash: 'ip',
      created_at: MORNING_8AM - 2 * HOUR,
      expires_at: MORNING_8AM + 12 * HOUR,
      decided_at: null,
      reschedule_count: 0,
      rescheduled_at: null,
      host_reminded_at: null,
      extra_guests_json: null,
      invite_link_id: null,
      expiry_reminded_at: null,
    });

    const text = formatMorningAgenda(
      {
        hostDate: '2027-01-04',
        confirmedToday: Array.from({ length: 40 }, (_, i) => makeRow(i, 'confirmed')),
        pendingAll: Array.from({ length: 40 }, (_, i) => makeRow(40 + i, 'pending')),
        busyToday: Array.from({ length: 30 }, (_, i) => ({
          start: hostTimeToMs('2027-01-04', 9 * 60),
          end: hostTimeToMs('2027-01-04', 10 * 60),
          title: `Busy block ${i} ${'Y'.repeat(80)}`,
          recurrenceLabel: 'Daily',
        })),
      },
      MORNING_8AM,
    );
    expect(text.length).toBeLessThanOrEqual(3960);
    expect(text).toContain('… (');

    for (const cb of allCallbacks(digestMenuMessage(true, 8).reply_markup.inline_keyboard)) {
      expect(encoder.encode(cb).length).toBeLessThanOrEqual(64);
    }
  });

  it('PD19 Morning Agenda Telegram failure keeps digest_last_sent_date claimed (at-most-once) and logs class only (Edge Case #9)', async () => {
    vi.setSystemTime(MORNING_8AM);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await seedBooking({
      public_id: 'c-dg-fail',
      status: 'confirmed',
      start_utc: hostTimeToMs('2027-01-04', 10 * 60),
      end_utc: hostTimeToMs('2027-01-04', 10 * 60 + 30),
      gcal_event_id: 'evt-dg-fail',
      decided_at: MORNING_8AM - DAY,
    });
    botAnswer = () => Response.json({ ok: false, error_code: 502 }, { status: 502 });

    await runCronNow();
    expect((await getDigestSettings(env.DB)).digestLastSentDate).toBe('2027-01-04');
    expect(errSpy.mock.calls.flat().join('\n')).toContain('cron: morning digest send failed (Error)');

    // Next 15-min run does NOT retry sending the Morning Agenda Telegram message
    calls = [];
    vi.setSystemTime(MORNING_8AM + 15 * MIN);
    await runCronNow();
    expect(bot()).toEqual([]);
  });

  it('PD20 Morning Agenda still sends confirmed/pending even if busy_blocks table is unavailable', async () => {
    vi.setSystemTime(MORNING_8AM);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await seedBooking({
      public_id: 'c-no-busy-tbl',
      status: 'confirmed',
      guest_name: 'Resilient Guest',
      start_utc: hostTimeToMs('2027-01-04', 10 * 60),
      end_utc: hostTimeToMs('2027-01-04', 10 * 60 + 30),
      gcal_event_id: 'evt-resilient',
      decided_at: MORNING_8AM - DAY,
    });
    const faultyDb = new Proxy(env.DB, {
      get: (db, key) =>
        key !== 'prepare'
          ? Reflect.get(db, key)
          : (sql: string) => {
              if (sql.includes('FROM busy_blocks')) throw new Error('no such table: busy_blocks');
              return db.prepare(sql);
            },
    });
    await runCronNow({ ...PROD, DB: faultyDb });
    expect(errSpy.mock.calls.flat().join('\n')).toContain('cron: morning digest busy query failed (Error)');
    expect(bot()).toHaveLength(1);
    expect(String(bot()[0].text)).toContain('Resilient Guest');
  });

  it('PD21 /digest test command previews non-empty day with action buttons without burning claim; bad dgh: answers silently', async () => {
    await seedBooking({
      public_id: 'c-cmd-test',
      status: 'confirmed',
      guest_name: 'Command Preview',
      start_utc: hostTimeToMs('2027-01-04', 16 * 60),
      end_utc: hostTimeToMs('2027-01-04', 16 * 60 + 30),
      gcal_event_id: 'evt-cmd-test',
      decided_at: NOON - HOUR,
    });
    await hook(msg('/digest test'));
    expect(bot()).toHaveLength(1);
    expect(String(bot()[0].text)).toContain('Command Preview');
    expect(allCallbacks(kbOf(bot()[0]))).toEqual(['hub:up', 'b:d:0']);
    expect((await getDigestSettings(env.DB)).digestLastSentDate).toBe('');

    // Out-of-range dgh:24 answers silently without mutating digestHour
    calls = [];
    await hook(press('dgh:24', { msgId: 500 }));
    expect(bot()).toEqual([{ method: 'answerCallbackQuery', callback_query_id: 'cq-1' }]);
    expect((await getDigestSettings(env.DB)).digestHour).toBe(8);
  });

  it('PD22 stale Reminder Approve/Decline (:r0 after guest reschedule to :r1) refuses decision and redraws Reminder with :r1', async () => {
    const b = await seedBooking({ public_id: 'nudge-rev', tg_message_id: 95, expires_at: NOON + 2 * HOUR });
    const reminderText = formatExpiryReminder(b, NOON);

    // Guest reschedules pending booking -> reschedule_count becomes 1
    const movedStart = hostTimeToMs('2027-01-08', 15 * 60);
    await env.DB.prepare('UPDATE bookings SET start_utc = ?, end_utc = ?, reschedule_count = 1 WHERE public_id = ?')
      .bind(movedStart, movedStart + 30 * MIN, b.public_id)
      .run();

    // Stale Approve (:r0) refused -> 0 Google calls, Reminder redrawn with new time & :r1 buttons
    calls = [];
    await hook(press(`a:${b.public_id}:r0`, { msgId: 910, text: reminderText }));
    expect((await bookingByPublicId(env.DB, b.public_id))?.status).toBe('pending');
    expect(calls.filter((c) => c.url === INSERT_URL)).toEqual([]);
    expect(bot()[0].method).toBe('editMessageText');
    expect(String(bot()[0].text)).toContain('15:00');
    expect(allCallbacks(kbOf(bot()[0]))).toEqual([`a:${b.public_id}:r1`, `d:${b.public_id}:r1`]);
    expect(bot()[1].text).toContain('Updated to');

    // Stale Decline (:r0) also refused with 0 Resend emails
    calls = [];
    await hook(press(`d:${b.public_id}:r0`, { msgId: 910, text: reminderText }));
    expect((await bookingByPublicId(env.DB, b.public_id))?.status).toBe('pending');
    expect(calls.filter((c) => c.url === RESEND_URL)).toEqual([]);
    expect(bot().find((c) => c.method === 'answerCallbackQuery')?.text).toContain('Updated to');
    const refreshedText = String(bot()[0].text);

    // Fresh :r1 Approve succeeds and closes Reminder + updates original card 95
    calls = [];
    await hook(press(`a:${b.public_id}:r1`, { msgId: 910, text: refreshedText }));
    expect((await bookingByPublicId(env.DB, b.public_id))?.status).toBe('confirmed');
    expect(bot().filter((c) => c.method === 'editMessageText').map((e) => e.message_id)).toEqual([95, 910]);
  });

  it('PD23 digest buttons and /digest refuse false "Already On/08:00" when D1 settings read fails', async () => {
    await setDigestEnabled(env.DB, false, NOON);
    await setDigestHour(env.DB, 9, NOON);

    const faultyDb = new Proxy(env.DB, {
      get: (db, key) =>
        key !== 'prepare'
          ? Reflect.get(db, key)
          : (sql: string) => {
              if (sql.includes('FROM settings')) {
                return {
                  bind: () => ({
                    all: () => Promise.reject(new Error('D1 read timeout')),
                  }),
                };
              }
              return db.prepare(sql);
            },
    });

    calls = [];
    await hook(press('dg:1', { msgId: 500 }), { ...PROD, DB: faultyDb });
    expect(bot()).toEqual([
      { method: 'answerCallbackQuery', callback_query_id: 'cq-1', text: 'Couldn’t read digest settings right now, try again.' },
    ]);

    calls = [];
    await hook(press('dgh:8', { msgId: 500 }), { ...PROD, DB: faultyDb });
    expect(bot()).toEqual([
      { method: 'answerCallbackQuery', callback_query_id: 'cq-1', text: 'Couldn’t read digest settings right now, try again.' },
    ]);

    calls = [];
    await hook(msg('/digest on'), { ...PROD, DB: faultyDb });
    expect(bot()[0].text).toBe('Couldn’t read digest settings right now, try again.');

    // Original settings remain untouched
    expect(await getDigestSettings(env.DB)).toMatchObject({ digestEnabled: false, digestHour: 9 });
  });

  it('PD24 /digest off during in-flight cron agenda load aborts Morning Agenda atomically without consuming claim', async () => {
    vi.setSystemTime(MORNING_8AM);
    await seedBooking({
      public_id: 'c-race-off',
      status: 'confirmed',
      start_utc: hostTimeToMs('2027-01-04', 10 * 60),
      end_utc: hostTimeToMs('2027-01-04', 10 * 60 + 30),
      gcal_event_id: 'evt-race-off',
      decided_at: MORNING_8AM - DAY,
    });

    // Simulate owner running `/digest off` after initial settings read while busy_blocks query is in flight
    let toggled = false;
    const racingDb = new Proxy(env.DB, {
      get: (db, key) =>
        key !== 'prepare'
          ? Reflect.get(db, key)
          : (sql: string) => {
              const stmt = db.prepare(sql);
              if (!toggled && sql.includes('FROM busy_blocks')) {
                toggled = true;
                return {
                  bind: (...vals: unknown[]) => ({
                    all: async () => {
                      await setDigestEnabled(db, false, MORNING_8AM + 500);
                      return stmt.bind(...vals).all();
                    },
                  }),
                };
              }
              return stmt;
            },
    });

    calls = [];
    await runCronNow({ ...PROD, DB: racingDb });
    expect(bot()).toEqual([]);
    expect((await getDigestSettings(env.DB)).digestLastSentDate).toBe('');
  });

  it('PD25 51 pending requests display accurate total (51) and omitted count in both cron Morning Agenda and /digest test', async () => {
    vi.setSystemTime(MORNING_8AM);
    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < 51; i++) {
      const start = hostTimeToMs('2027-01-06', 9 * 60) + i * 30 * MIN;
      stmts.push(
        env.DB.prepare(
          `INSERT INTO bookings
            (public_id, type, start_utc, end_utc, guest_name, guest_email, guest_tz, language, topic, status,
             cancel_token_hash, ip_hash, tg_message_id, created_at, expires_at)
           VALUES (?, 30, ?, ?, ?, ?, 'UTC', 'en', 'Quick topic', 'pending', 'h', 'ip', ?, ?, ?)`,
        ).bind(`p-many-${i}`, start, start + 30 * MIN, `Guest ${i}`, `g${i}@example.com`, 1000 + i, MORNING_8AM - 2 * HOUR, MORNING_8AM + 12 * HOUR + i * MIN),
      );
    }
    await env.DB.batch(stmts);

    const assertAccurate51 = (text: string) => {
      expect(text).toContain('Waiting for approval (51):');
      const shownLines = text.split('\n').filter((l) => l.startsWith('- ')).length;
      const moreMatch = /… \((\d+) more\)/.exec(text);
      expect(moreMatch).not.toBeNull();
      expect(shownLines + Number(moreMatch![1])).toBe(51);
      expect(text.length).toBeLessThanOrEqual(3960);
    };

    // 1. /digest test preview
    calls = [];
    await hook(msg('/digest test'));
    assertAccurate51(String(bot()[0].text));
    expect((await getDigestSettings(env.DB)).digestLastSentDate).toBe('');

    // 2. Cron Morning Agenda
    calls = [];
    await runCronNow();
    assertAccurate51(String(bot()[0].text));
    expect((await getDigestSettings(env.DB)).digestLastSentDate).toBe('2027-01-04');
  });

  it('PD26 /status shows Digest: unavailable (not On 08:00) when settings read fails', async () => {
    await setDigestEnabled(env.DB, false, NOON);
    const faultyDb = new Proxy(env.DB, {
      get: (db, key) =>
        key !== 'prepare'
          ? Reflect.get(db, key)
          : (sql: string) => {
              if (sql.includes('FROM settings') && sql.includes('key IN (?1, ?2, ?3)')) {
                return {
                  bind: () => ({
                    all: () => Promise.reject(new Error('D1 settings read error')),
                  }),
                };
              }
              return db.prepare(sql);
            },
    });

    calls = [];
    await hook(msg('/status'), { ...PROD, DB: faultyDb });
    expect(String(bot()[0].text)).toContain('Digest: unavailable');
    expect(String(bot()[0].text)).not.toContain('Digest: On (08:00)');
  });
});
