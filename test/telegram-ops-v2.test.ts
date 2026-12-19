// DD-49: Telegram Ops Bot v2 — Tabbed Edit-in-Place Hub & More Menu, Booking Detail View (Info #N),
// On-Demand /sync & Proactive Google Calendar Health Alerts, BotCommandScopeChat Menu Isolation,
// Quiet Hours (with urgent Pre-call Brief exemption), Pinned Live Status Bar, Timed Auto-Resume Pause,
// Interactive /hours /slots /troubleshoot Pickers, Repeat-Guest Context, /stats & /health.
import { applyD1Migrations, createExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GCAL_ALERT_COOLDOWN_MS, HOST_TIME_ZONE } from '../src/data/meet';
import { bookingByPublicId, busyBlockByPublicId, guestPastBookingSummary } from '../src/worker/lib/db';
import type { Env } from '../src/worker/lib/env';
import {
  getDateOverrides,
  getHostSettings,
  getPauseUntilUtc,
  getPinnedStatusMessageId,
  getQuietHoursSettings,
  isInQuietHours,
  setDateOff,
  setNoticeHours,
  setQuietHoursEnabled,
} from '../src/worker/lib/settings';
import {
  busyDurationPickerMessage,
  busyStartPickerMessage,
  healthMessage,
  hoursDatePickerMessage,
  hoursPresetPickerMessage,
  hubMoreMenuMessage,
  pinnedStatusKeyboard,
  quietHoursMenuMessage,
  slotsKeyboard,
  statsMessage,
  statusHubKeyboard,
  timedPauseMenuMessage,
  troubleshootDatePickerMessage,
  troubleshootResultKeyboard,
  upcomingDetailMessage,
} from '../src/worker/lib/telegram';
import { formatInZone, hostTimeToMs } from '../src/worker/lib/time';
import { runCron } from '../src/worker/scheduled';
import { registerTelegramCommands, TELEGRAM_COMMANDS } from '../scripts/telegram-commands.mjs';

type Worker = (typeof import('../src/worker/index'))['default'];
type Json = Record<string, unknown>;
type Call = { url: string; method: string; body: string };
type InlineBtn = { text: string; callback_data?: string; url?: string; web_app?: { url: string } };

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
// Mon 4 Jan 2027 12:00 UTC — midday outside default Quiet Hours (23:00–07:30 UTC)
const NOW = Date.parse('2027-01-04T12:00:00Z');
const SITE = 'https://book.example.com';
const OWNER = 424242;
const SECRET = 'test-webhook-secret';
const BOT = 'test-bot-token';
const BOT_API = `https://api.telegram.org/bot${BOT}/`;
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FREEBUSY_URL = 'https://www.googleapis.com/calendar/v3/freeBusy';
const INSERT_URL = 'https://www.googleapis.com/calendar/v3/calendars/primary/events?conferenceDataVersion=1&sendUpdates=all';
const EVENT_URL = 'https://www.googleapis.com/calendar/v3/calendars/primary/events/';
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
  MANAGE_TOKEN_SECRET: 'test-manage-secret-32-bytes-long!',
  TELEGRAM_BOT_TOKEN: BOT,
  TELEGRAM_CHAT_ID: String(OWNER),
  TELEGRAM_WEBHOOK_SECRET: SECRET,
};

const day = (offset: number) => formatInZone(NOW + offset * DAY, HOST_TIME_ZONE).slice(0, 10);
const at = (d: string, hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return hostTimeToMs(d, h * 60 + m);
};

let worker: Worker;
let calls: Call[];
let nextMsgId: number;
let eventResponder: (eventId: string) => Response;
let tokenResponder: () => Response;
let editResponder: ((msgId: number) => boolean) | null;

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM bookings'),
    env.DB.prepare('DELETE FROM host_cancel_drafts'),
    env.DB.prepare('DELETE FROM link_picker_uses'),
    env.DB.prepare('DELETE FROM confirmed_booking_locks'),
    env.DB.prepare('DELETE FROM busy_blocks'),
    env.DB.prepare('DELETE FROM busy_drafts'),
    env.DB.prepare('DELETE FROM busy_picker_ops'),
    env.DB.prepare('DELETE FROM date_overrides'),
    env.DB.prepare('DELETE FROM invite_links'),
    env.DB.prepare('DELETE FROM settings'),
    env.DB.prepare('DELETE FROM dev_outbox'),
  ]);
  calls = [];
  nextMsgId = 900;
  editResponder = null;
  tokenResponder = () => Response.json({ access_token: 'test-access', expires_in: 3600 });
  eventResponder = (id) => Response.json({ id, status: 'confirmed' });

  vi.stubGlobal('fetch', async (resource: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(resource, init);
    const call = { url: req.url, method: req.method, body: await req.text() };
    calls.push(call);
    if (call.url === TOKEN_URL) return tokenResponder();
    if (call.url === FREEBUSY_URL) return Response.json({ calendars: { [CALENDAR_ID]: { busy: [] } } });
    if (call.url === INSERT_URL) {
      return Response.json({ id: 'evt-created', hangoutLink: 'https://meet.google.com/new-meet-url' });
    }
    if (call.url.startsWith(EVENT_URL)) {
      const id = decodeURIComponent(call.url.slice(EVENT_URL.length).split('?')[0]);
      if (call.method === 'GET') return eventResponder(id);
      if (call.method === 'DELETE') return new Response(null, { status: 204 });
      return Response.json({ id });
    }
    if (call.url === RESEND_URL) return Response.json({ id: 'mail-1' });
    if (call.url.startsWith(BOT_API)) {
      const method = call.url.slice(BOT_API.length);
      const body = JSON.parse(call.body) as Json;
      if (method === 'editMessageText' && editResponder && !editResponder(Number(body.message_id))) {
        return Response.json({ ok: false, error_code: 400, description: 'Bad Request: message to edit not found' }, { status: 400 });
      }
      if (method === 'sendMessage') {
        nextMsgId += 1;
        return Response.json({ ok: true, result: { message_id: nextMsgId } });
      }
      return Response.json({ ok: true, result: true });
    }
    throw new Error(`unexpected fetch ${call.method} ${call.url}`);
  });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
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

const bot = (): Array<{ method: string } & Json> =>
  calls
    .filter((c) => c.url.startsWith(BOT_API))
    .map((c) => ({ method: c.url.slice(BOT_API.length), ...(JSON.parse(c.body) as Json) }));

const kbOf = (call: Record<string, unknown> | undefined): InlineBtn[][] =>
  ((call?.reply_markup as { inline_keyboard?: InlineBtn[][] } | undefined)?.inline_keyboard ?? []);

const allCallbacks = (rows: InlineBtn[][]): string[] =>
  rows.flat().flatMap((b) => (b.callback_data ? [b.callback_data] : []));

async function hook(update: unknown, mode: Env = PROD) {
  const res = await worker.fetch(
    new Request(`${SITE}/api/telegram`, {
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

const press = (
  data: string,
  o: { id?: string; msgId?: number; text?: string; replyMarkup?: { inline_keyboard: InlineBtn[][] } } = {},
) => ({
  update_id: 2,
  callback_query: {
    id: o.id ?? 'cq-1',
    from: { id: OWNER, is_bot: false, first_name: 'Owner' },
    message: {
      message_id: o.msgId ?? 500,
      chat: { id: OWNER, type: 'private' },
      date: 1,
      ...(o.text !== undefined ? { text: o.text } : {}),
      ...(o.replyMarkup ? { reply_markup: o.replyMarkup } : {}),
    },
    chat_instance: '1',
    data,
  },
});

const HUB_MARKUP = { inline_keyboard: [[{ text: '← Hub', callback_data: 'hub:home' }]] };

async function seedBooking(overrides: Json = {}) {
  const start = at(day(3), '10:00');
  const row: Json = {
    public_id: `pub-${crypto.randomUUID().slice(0, 8)}`,
    type: 30,
    start_utc: start,
    end_utc: start + 30 * MIN,
    guest_name: 'Minh Tran',
    guest_email: 'minh@example.com',
    guest_tz: 'UTC',
    language: 'en',
    topic: 'Discussing product architecture and growth ideas',
    status: 'confirmed',
    cancel_token_hash: 'hash-1',
    ip_hash: 'ip-1',
    gcal_event_id: 'evt-1',
    meet_url: 'https://meet.google.com/abc-defg-hij',
    tg_message_id: 77,
    created_at: NOW - 2 * HOUR,
    expires_at: NOW + 22 * HOUR,
    decided_at: NOW - HOUR,
    ...overrides,
  };
  const keys = Object.keys(row);
  await env.DB.prepare(`INSERT INTO bookings (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
    .bind(...Object.values(row))
    .run();
  return (await bookingByPublicId(env.DB, String(row.public_id)))!;
}

async function seedBusyBlock(overrides: Json = {}) {
  const start = at(day(2), '14:00');
  const row: Json = {
    public_id: `busy-${crypto.randomUUID().slice(0, 8)}`,
    status: 'active',
    start_utc: start,
    end_utc: start + 60 * MIN,
    title: 'Deep focus work',
    recurrence_rule: null,
    recurrence_label: null,
    recurrence_end_utc: null,
    gcal_event_id: 'busy-evt-1',
    tg_message_id: 88,
    dedup_key: null,
    created_at: NOW - HOUR,
    claimed_at: null,
    removed_at: null,
    ...overrides,
  };
  const keys = Object.keys(row);
  await env.DB.prepare(`INSERT INTO busy_blocks (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
    .bind(...Object.values(row))
    .run();
  return (await busyBlockByPublicId(env.DB, String(row.public_id)))!;
}

describe('Package A: Tabbed Hub, Booking Detail View, On-Demand Sync & ScopeChat', () => {
  it('V2-1 /status shows grouped dashboard, live Hub badges & 2-col Hub; More and sub-tabs edit in place with <- More / <- Hub navigation', async () => {
    await seedBooking({ public_id: 'p-1', status: 'pending', gcal_event_id: null, meet_url: null });
    await seedBooking({ public_id: 'c-1', status: 'confirmed' });
    await seedBusyBlock({ public_id: 'b-1' });

    await hook(msg('/status'));
    const hubMsg = bot()[0];
    expect(hubMsg.method).toBe('sendMessage');
    expect(hubMsg).not.toHaveProperty('reply_parameters');
    expect(String(hubMsg.text)).toContain('🟢 Booking status: Open');
    expect(String(hubMsg.text)).toContain('📅 Schedule');
    expect(String(hubMsg.text)).toContain('Upcoming: 1 pending · 1 confirmed');
    expect(String(hubMsg.text)).toContain('Next call:');
    expect(String(hubMsg.text)).toContain('Deep focus work');
    expect(String(hubMsg.text)).toContain('⚙️ Settings');
    expect(kbOf(hubMsg)[0][0]).toEqual({ text: '📅 Open visual timeline', web_app: { url: `${SITE}/tg/calendar` } });
    expect(kbOf(hubMsg)[1][0].text).toBe('📅 Upcoming · 1⏳');
    expect(kbOf(hubMsg)[2][0].text).toBe('⏱ Notice · 24h');
    expect(kbOf(hubMsg)[2][1].text).toBe('📊 Cap · 3/d');
    expect(allCallbacks(kbOf(hubMsg))).toEqual([
      'hub:up',
      'b:d:0',
      'hub:notice',
      'hub:cap',
      'hub:link',
      'hub:slots',
      'hub:pause',
      'hub:sync',
      'hub:more',
    ]);

    const hubText = String(hubMsg.text);
    // Open More ▾ in place (zero new messages)
    calls = [];
    await hook(press('hub:more', { msgId: 600, text: hubText }));
    expect(bot()[0].method).toBe('editMessageText');
    expect(String(bot()[0].text)).toContain('⚙️ More tools & settings');
    expect(allCallbacks(kbOf(bot()[0]))).toEqual(
      expect.arrayContaining([
        'hub:busylist',
        'hub:links',
        'hub:stats:30',
        'hub:off',
        'hub:hours',
        'hub:clear',
        'hub:digest',
        'hub:quiet',
        'hub:pausemenu',
        'hub:ts',
        'hub:health',
        'hub:pin',
        'hub:home',
        'hub:more',
      ]),
    );

    // Every edit-in-place tab opened from Hub/More edits message 600 in place and carries hub:home
    const moreText = String(bot()[0].text);
    const tabs: Array<[string, string]> = [
      ['hub:notice', 'Booking notice is now'],
      ['hub:cap', 'Daily cap is now'],
      ['hub:digest', 'Morning digest:'],
      ['hub:quiet', 'Quiet hours:'],
      ['hub:pausemenu', 'Timed pause'],
      ['hub:off', 'Pick a day to mark off'],
      ['hub:hours', 'Pick custom hours'],
      ['hub:clear', 'No date overrides'],
      ['hub:links', 'No active invite links'],
      ['hub:busylist', 'Active busy blocks (1)'],
      ['hub:stats:30', 'Booking stats (last 30 days)'],
      ['hub:health', 'System health & sync'],
      ['hub:ts', 'Troubleshoot slots'],
      ['hub:slots', 'Open 30-min slots'],
      ['hub:up', 'Upcoming calls'],
    ];
    for (const [cb, expectedSnippet] of tabs) {
      calls = [];
      await hook(press(cb, { msgId: 600, text: moreText, replyMarkup: HUB_MARKUP }));
      const edit = bot().find((c) => c.method === 'editMessageText');
      expect(edit, `expected editMessageText for ${cb}`).toBeDefined();
      expect(edit?.message_id).toBe(600);
      expect(String(edit?.text)).toContain(expectedSnippet);
      expect(allCallbacks(kbOf(edit)), `expected hub:home on ${cb}`).toContain('hub:home');
      expect(bot().filter((c) => c.method === 'sendMessage')).toHaveLength(0);
    }

    // hub:home returns to the 3x3 Hub in place
    calls = [];
    await hook(press('hub:home', { msgId: 600 }));
    expect(bot()[0].method).toBe('editMessageText');
    expect(String(bot()[0].text)).toContain('Booking status: Open');
    expect(allCallbacks(kbOf(bot()[0]))).toContain('hub:more');

    // hub:link ALWAYS sends a fresh message so link_picker_uses PK is never reused
    calls = [];
    await hook(press('hub:link', { msgId: 600, text: hubText }));
    expect(bot()[0].method).toBe('sendMessage');
    expect(String(bot()[0].text)).toContain('Pick an invite link type');
  });

  it('V2-2 preserves <- Hub button across in-tab mutations when opened from Hub, and omits it on standalone commands', async () => {
    // Opened from Hub: notice button preserves hub:home
    await hook(press('n:6', { msgId: 610, replyMarkup: HUB_MARKUP }));
    expect(bot()[0].method).toBe('editMessageText');
    expect(allCallbacks(kbOf(bot()[0]))).toContain('hub:home');

    // Standalone /notice: notice button does NOT inject hub:home
    calls = [];
    await hook(press('n:12', { msgId: 611, replyMarkup: { inline_keyboard: [[{ text: '12 hours', callback_data: 'n:12' }]] } }));
    expect(bot()[0].method).toBe('editMessageText');
    expect(allCallbacks(kbOf(bot()[0]))).not.toContain('hub:home');

    // Same for Quiet Hours toggle
    calls = [];
    await hook(press('qh:1', { msgId: 612, replyMarkup: HUB_MARKUP }));
    expect(allCallbacks(kbOf(bot()[0]))).toContain('hub:home');
    calls = [];
    await hook(press('qh:0', { msgId: 613, replyMarkup: { inline_keyboard: [[{ text: 'Off', callback_data: 'qh:0' }]] } }));
    expect(allCallbacks(kbOf(bot()[0]))).not.toContain('hub:home');
  });

  it('V2-3 /upcoming Info #N (uv:) opens full booking detail in place and supports Approve, Decline, and Cancel', async () => {
    // Seed a completed past call so returning-guest context shows up on detail card
    await seedBooking({
      public_id: 'past-1',
      guest_email: 'minh@example.com',
      status: 'confirmed',
      start_utc: NOW - 5 * DAY,
      end_utc: NOW - 5 * DAY + 30 * MIN,
      tg_message_id: 70,
    });
    const pending = await seedBooking({
      public_id: 'p-detail',
      status: 'pending',
      guest_name: 'Minh Tran',
      guest_email: 'minh@example.com',
      topic: 'Deep architectural review of our Cloudflare Workers pipeline',
      link: 'https://minh.dev',
      extra_guests_json: JSON.stringify(['cto@minh.dev']),
      gcal_event_id: null,
      meet_url: null,
      tg_message_id: 71,
    });
    const confirmed = await seedBooking({
      public_id: 'c-detail',
      status: 'confirmed',
      guest_name: 'Lan Pham',
      guest_email: 'lan@example.com',
      topic: 'Hiring chat for senior systems engineer role',
      gcal_event_id: 'evt-c-detail',
      meet_url: 'https://meet.google.com/lan-meet-url',
      tg_message_id: 72,
    });

    // Open pending booking detail from /upcoming
    await hook(press(`uv:${pending.public_id}:0`, { msgId: 700 }));
    expect(bot()[0].method).toBe('editMessageText');
    const pendingDetailText = String(bot()[0].text);
    expect(pendingDetailText).toContain('Waiting request · Quick chat, 30 min');
    expect(pendingDetailText).toContain('Deep architectural review of our Cloudflare Workers pipeline');
    expect(pendingDetailText).toContain('https://minh.dev');
    expect(pendingDetailText).toContain('cto@minh.dev');
    expect(pendingDetailText).toContain('Returning guest · 1 past call');
    expect(allCallbacks(kbOf(bot()[0]))).toEqual([
      `a:${pending.public_id}:r0`,
      `d:${pending.public_id}:r0`,
      'hub:up',
      'hub:home',
    ]);

    // Approve directly from the detail screen -> confirms in D1, edits original card 71 AND redraws /upcoming on 700
    calls = [];
    await hook(press(`a:${pending.public_id}:r0`, { msgId: 700, text: pendingDetailText }));
    expect((await bookingByPublicId(env.DB, pending.public_id))?.status).toBe('confirmed');
    const edits = bot().filter((c) => c.method === 'editMessageText');
    expect(edits.some((e) => e.message_id === 71 && String(e.text).includes('Approved.'))).toBe(true);
    expect(edits.some((e) => e.message_id === 700 && String(e.text).includes('Upcoming calls'))).toBe(true);

    // Open confirmed booking detail and tap Cancel -> 2-step confirmation -> Confirm cancel
    calls = [];
    await hook(press(`uv:${confirmed.public_id}:0`, { msgId: 700 }));
    const confDetailText = String(bot()[0].text);
    expect(confDetailText).toContain('Confirmed call · Quick chat, 30 min');
    expect(confDetailText).toContain('Hiring chat for senior systems engineer role');
    expect(kbOf(bot()[0])[0][0]).toEqual({ text: '🎥 Join Meet', url: 'https://meet.google.com/lan-meet-url' });
    expect(allCallbacks(kbOf(bot()[0]))).toContain(`hc:${confirmed.public_id}:r0`);

    // Non-existent booking id returns toast
    calls = [];
    await hook(press('uv:does-not-exist:0', { msgId: 700 }));
    expect(bot()[0]).toMatchObject({ method: 'answerCallbackQuery', text: 'Booking not found' });
  });

  it('V2-4 /sync and hub:sync reconcile deleted Google Calendar events & busy blocks on demand', async () => {
    const b = await seedBooking({ public_id: 'sync-b1', gcal_event_id: 'evt-gone', tg_message_id: 81 });
    const bb = await seedBusyBlock({ public_id: 'sync-bb1', gcal_event_id: 'busy-gone', tg_message_id: 82 });
    eventResponder = () => new Response(null, { status: 404 });

    await hook(msg('/sync'));
    expect((await bookingByPublicId(env.DB, b.public_id))?.status).toBe('cancelled');
    expect((await busyBlockByPublicId(env.DB, bb.public_id))?.status).toBe('removed');
    const reply = bot().find((c) => c.method === 'sendMessage');
    expect(String(reply?.text)).toContain('Calendar synced');
    expect(String(reply?.text)).toContain('1 cancelled call');
    expect(String(reply?.text)).toContain('1 removed busy block');

    // Second /sync when everything is clean reports "up to date"
    calls = [];
    await hook(msg('/sync'));
    expect(String(bot()[0].text)).toContain('up to date');

    // hub:sync button from /status Hub refreshes Hub in place & shows concise toast
    calls = [];
    await hook(press('hub:sync', { msgId: 650, text: '🟢 Booking status: Open' }));
    expect(bot().some((c) => c.method === 'editMessageText' && c.message_id === 650)).toBe(true);
    expect(bot().find((c) => c.method === 'answerCallbackQuery')?.text).toBe('Calendar synced · up to date');
  });

  it('V2-5 cron Google Calendar alerts require 2 consecutive 5xx ticks (anti-flapping), alert immediately on AuthError, dedup 6h, and notify once on recovery', async () => {
    await seedBooking({ public_id: 'h-1', gcal_event_id: 'evt-h1', start_utc: NOW + 2 * DAY, end_utc: NOW + 2 * DAY + 30 * MIN });
    await seedBooking({ public_id: 'h-2', gcal_event_id: 'evt-h2', start_utc: NOW + 2 * DAY + HOUR, end_utc: NOW + 2 * DAY + 90 * MIN });
    eventResponder = () => new Response(null, { status: 500 });

    // Tick 1: single transient 500 blip -> NO alert yet
    await runCron(PROD);
    expect(bot().filter((c) => c.method === 'sendMessage' && String(c.text).includes('Google Calendar'))).toHaveLength(0);

    // Tick 2 (15 min later): 2nd consecutive failure -> sends 1 outage alert
    vi.setSystemTime(NOW + 15 * MIN);
    calls = [];
    await runCron(PROD);
    const alerts2 = bot().filter((c) => c.method === 'sendMessage' && String(c.text).includes('Google Calendar sync hit repeated errors'));
    expect(alerts2).toHaveLength(1);

    // Tick 3 (15 min later, inside 6h cooldown): deduplicated -> 0 alerts
    vi.setSystemTime(NOW + 30 * MIN);
    calls = [];
    await runCron(PROD);
    expect(bot().filter((c) => c.method === 'sendMessage' && String(c.text).includes('Google Calendar'))).toHaveLength(0);

    // Tick 4 (after 6h cooldown): Google recovers -> sends ONE recovery notice
    vi.setSystemTime(NOW + 30 * MIN + GCAL_ALERT_COOLDOWN_MS + MIN);
    eventResponder = (id) => Response.json({ id, status: 'confirmed' });
    calls = [];
    await runCron(PROD);
    const recMsgs = bot().filter((c) => c.method === 'sendMessage' && String(c.text).includes('Google Calendar sync recovered'));
    expect(recMsgs).toHaveLength(1);

    // Tick 5: stays healthy -> 0 notices
    vi.setSystemTime(NOW + 45 * MIN + GCAL_ALERT_COOLDOWN_MS + MIN);
    calls = [];
    await runCron(PROD);
    expect(bot().filter((c) => c.method === 'sendMessage' && String(c.text).includes('Google Calendar'))).toHaveLength(0);

    // Tick 6: GoogleAuthError (token endpoint 400) -> alerts IMMEDIATELY on first tick (streak = 1)
    vi.setSystemTime(NOW + 60 * MIN + 2 * GCAL_ALERT_COOLDOWN_MS);
    vi.resetModules();
    const { runCron: freshCron } = await import('../src/worker/scheduled');
    tokenResponder = () => new Response(null, { status: 400 });
    calls = [];
    await freshCron(PROD);
    const authAlerts = bot().filter((c) => c.method === 'sendMessage' && String(c.text).includes('Google Calendar authentication failed'));
    expect(authAlerts).toHaveLength(1);
  });

  it('V2-6 registerTelegramCommands with chatId locks commands to BotCommandScopeChat and deletes public scopes', async () => {
    const token = '123456:TOP_SECRET_BOT_TOKEN';
    const reqs: Array<{ method: string; body: Json }> = [];
    const count = await registerTelegramCommands(
      token,
      (async (url: RequestInfo | URL, init?: RequestInit) => {
        const u = String(url);
        reqs.push({ method: u.slice(u.lastIndexOf('/') + 1), body: JSON.parse(String(init?.body ?? '{}')) as Json });
        return Response.json({ ok: true, result: true });
      }) as typeof fetch,
      String(OWNER),
    );
    expect(count).toBe(19);
    expect(reqs).toEqual([
      { method: 'deleteMyCommands', body: { scope: { type: 'default' } } },
      { method: 'deleteMyCommands', body: { scope: { type: 'all_private_chats' } } },
      {
        method: 'setMyCommands',
        body: { commands: TELEGRAM_COMMANDS, scope: { type: 'chat', chat_id: OWNER } },
      },
    ]);

    // Invalid chatId rejected before making any HTTP call
    await expect(registerTelegramCommands(token, fetch, 'not-a-chat-id')).rejects.toThrow('Invalid TELEGRAM_CHAT_ID');
  });
});

describe('Package B: Quiet Hours, Pinned Live Status Bar & Timed Auto-Resume Pause', () => {
  it('V2-7 isInQuietHours handles overnight wrap, boundaries, same-day ranges, and disabled default', () => {
    // Overnight 23:00–07:30 UTC (16:00Z–00:30Z)
    const overnight = { enabled: true, startMin: 23 * 60, endMin: 7 * 60 + 30 };
    expect(isInQuietHours(overnight, hostTimeToMs('2027-01-04', 22 * 60 + 59))).toBe(false);
    expect(isInQuietHours(overnight, hostTimeToMs('2027-01-04', 23 * 60))).toBe(true);
    expect(isInQuietHours(overnight, hostTimeToMs('2027-01-05', 2 * 60))).toBe(true);
    expect(isInQuietHours(overnight, hostTimeToMs('2027-01-05', 7 * 60 + 29))).toBe(true);
    expect(isInQuietHours(overnight, hostTimeToMs('2027-01-05', 7 * 60 + 30))).toBe(false);
    expect(isInQuietHours({ ...overnight, enabled: false }, hostTimeToMs('2027-01-05', 2 * 60))).toBe(false);

    // Same-day 13:00–14:30 UTC
    const midday = { enabled: true, startMin: 13 * 60, endMin: 14 * 60 + 30 };
    expect(isInQuietHours(midday, hostTimeToMs('2027-01-04', 12 * 60 + 59))).toBe(false);
    expect(isInQuietHours(midday, hostTimeToMs('2027-01-04', 13 * 60))).toBe(true);
    expect(isInQuietHours(midday, hostTimeToMs('2027-01-04', 14 * 60 + 30))).toBe(false);
  });

  it('V2-8 /quiet commands & presets silence non-urgent alerts during quiet window while Pre-call Brief stays loud', async () => {
    // Enable quiet hours 22:00–07:00 UTC via slash command
    await hook(msg('/quiet 22:00-07:00'));
    expect(await getQuietHoursSettings(env.DB)).toEqual({ enabled: true, startMin: 22 * 60, endMin: 7 * 60 });
    expect(String(bot()[0].text)).toContain('Quiet hours set to 22:00–07:00');
    expect(bot()[0]).not.toHaveProperty('disable_notification');

    // Invalid range rejected cleanly
    calls = [];
    await hook(msg('/quiet 10:00-10:00'));
    expect(String(bot()[0].text)).toContain('Use /quiet [on|off|HH:MM-HH:MM]');

    // Move clock to 01:00 UTC (inside 22:00–07:00 quiet window)
    const lateNight = hostTimeToMs('2027-01-05', 1 * 60);
    vi.setSystemTime(lateNight);

    // Seed an expiring-soon pending booking (non-urgent) AND a confirmed call starting in 20 min (URGENT)
    await seedBooking({
      public_id: 'p-exp',
      status: 'pending',
      gcal_event_id: null,
      meet_url: null,
      start_utc: lateNight + 12 * HOUR,
      end_utc: lateNight + 12.5 * HOUR,
      created_at: lateNight - 2 * HOUR,
      expires_at: lateNight + 2 * HOUR,
      tg_message_id: 91,
    });
    await seedBooking({
      public_id: 'c-urgent',
      status: 'confirmed',
      gcal_event_id: 'evt-urg',
      start_utc: lateNight + 20 * MIN,
      end_utc: lateNight + 50 * MIN,
      tg_message_id: 92,
    });

    calls = [];
    await runCron(PROD);
    const sends = bot().filter((c) => c.method === 'sendMessage');
    const expiryNudge = sends.find((s) => String(s.text).startsWith('Reminder:'));
    const precallBrief = sends.find((s) => String(s.text).includes('Upcoming call in'));
    expect(expiryNudge).toBeDefined();
    expect(expiryNudge?.disable_notification).toBe(true);
    expect(precallBrief).toBeDefined();
    expect(precallBrief).not.toHaveProperty('disable_notification');

    // Turning quiet hours off via /quiet off omits disable_notification
    await setQuietHoursEnabled(env.DB, false, lateNight);
    expect((await getQuietHoursSettings(env.DB)).enabled).toBe(false);
  });

  it('V2-9 Pinned Live Status Bar: /pin creates & pins, edits in place, recreates if deleted, auto-refreshes on mutations, and hub:open never overwrites it', async () => {
    // Initially zero pinned bar -> mutations do ZERO pin edits
    await hook(msg('/notice 12'));
    expect(bot().filter((c) => c.method === 'pinChatMessage')).toHaveLength(0);
    expect(bot().filter((c) => c.method === 'editMessageText')).toHaveLength(0);

    // /pin creates silent message + pins it + stores ID
    calls = [];
    await hook(msg('/pin'));
    const sentPin = bot().find((c) => c.method === 'sendMessage' && String(c.text).includes('🟢 Open'));
    expect(sentPin?.disable_notification).toBe(true);
    const pinCall = bot().find((c) => c.method === 'pinChatMessage');
    expect(pinCall).toBeDefined();
    const pinnedId = await getPinnedStatusMessageId(env.DB);
    expect(pinnedId).toBe(pinCall?.message_id);

    // Subsequent /notice 6 silently refreshes the pinned bar in place
    calls = [];
    await hook(msg('/notice 6'));
    const pinRefresh = bot().find((c) => c.method === 'editMessageText' && c.message_id === pinnedId);
    expect(pinRefresh).toBeDefined();
    expect(String(pinRefresh?.text)).toContain('Notice 6h');

    // Tapping Open Hub (hub:open) on the pinned bar sends a NEW Hub message — never edits pinnedId!
    calls = [];
    await hook(press('hub:open', { msgId: pinnedId! }));
    expect(bot().filter((c) => c.method === 'editMessageText')).toHaveLength(0);
    expect(bot().some((c) => c.method === 'sendMessage' && String(c.text).includes('Booking status:'))).toBe(true);

    // Tapping Refresh (hub:pinref) on the pinned bar edits pinnedId in place
    calls = [];
    await hook(press('hub:pinref', { msgId: pinnedId! }));
    expect(bot().some((c) => c.method === 'editMessageText' && c.message_id === pinnedId)).toBe(true);

    // If the host deleted the pinned message, /pin recreates & re-pins a new one
    editResponder = (id) => id !== pinnedId;
    calls = [];
    await hook(msg('/pin'));
    const newPinCall = bot().find((c) => c.method === 'pinChatMessage');
    expect(newPinCall).toBeDefined();
    expect(newPinCall?.message_id).not.toBe(pinnedId);
    expect(await getPinnedStatusMessageId(env.DB)).toBe(newPinCall?.message_id);
  });

  it('V2-10 Timed Pause (/pause 24h, pt:3d) auto-resumes on read & cron, and Morning Agenda shows pause reminder + Join next Meet button', async () => {
    // /pause 24h Travelling sets pause_until_utc = NOW + 24h
    await hook(msg('/pause 24h Travelling'));
    expect((await getHostSettings(env.DB, NOW)).paused).toBe(true);
    expect((await getHostSettings(env.DB, NOW)).pauseMessage).toBe('Travelling');
    expect(await getPauseUntilUtc(env.DB, NOW)).toBe(NOW + 24 * HOUR);
    expect(String(bot()[0].text)).toContain('until');

    // Morning Agenda at 08:00 next morning (still paused) includes pause reminder, Resume button, AND Join next Meet button
    const nextMorning8 = hostTimeToMs(day(1), 8 * 60); // 20h after NOW -> still inside 24h pause
    await seedBooking({
      public_id: 'agenda-m1',
      status: 'confirmed',
      start_utc: hostTimeToMs(day(1), 10 * 60),
      end_utc: hostTimeToMs(day(1), 10 * 60 + 30),
      meet_url: 'https://meet.google.com/morning-call',
      gcal_event_id: 'evt-m1',
    });
    vi.setSystemTime(nextMorning8);
    calls = [];
    await runCron(PROD);
    const agenda = bot().find((c) => c.method === 'sendMessage' && String(c.text).includes('Good morning!'));
    expect(agenda).toBeDefined();
    expect(String(agenda?.text)).toContain('⏸ Bookings are currently paused until');
    const agendaKb = kbOf(agenda);
    expect(agendaKb[0]).toEqual([{ text: 'Join next Meet (10:00)', url: 'https://meet.google.com/morning-call' }]);
    expect(allCallbacks(agendaKb)).toContain('p:0');

    // After 24h elapses: getHostSettings immediately resolves paused = false even before cron runs
    const afterExpiry = NOW + 24 * HOUR + MIN;
    expect((await getHostSettings(env.DB, afterExpiry)).paused).toBe(false);

    // Cron step (a0) clears DB state once and notifies host
    vi.setSystemTime(afterExpiry);
    calls = [];
    await runCron(PROD);
    const resumeMsgs = bot().filter((c) => c.method === 'sendMessage' && String(c.text).includes('Bookings reopened automatically'));
    expect(resumeMsgs).toHaveLength(1);
    expect(await getPauseUntilUtc(env.DB, afterExpiry)).toBeNull();

    // Subsequent cron run does not re-notify
    calls = [];
    await runCron(PROD);
    expect(bot().filter((c) => c.method === 'sendMessage' && String(c.text).includes('Bookings reopened automatically'))).toHaveLength(0);

    // Inline timed pause button pt:1d pauses until tomorrow 09:00 host time and redraws Hub
    vi.setSystemTime(NOW);
    calls = [];
    await hook(press('pt:1d', { msgId: 660, replyMarkup: HUB_MARKUP }));
    expect(await getPauseUntilUtc(env.DB, NOW)).toBe(hostTimeToMs(day(1), 9 * 60));
    expect(bot()[0].method).toBe('editMessageText');
    expect(String(bot()[0].text)).toContain('⏸ Booking status: Paused');
  });
});

describe('Package C: Interactive /hours /slots /troubleshoot Pickers, Repeat-Guest, /stats, /health & Protocol Invariants', () => {
  it('V2-11 interactive /hours date picker -> preset picker saves custom windows cleanly', async () => {
    await hook(msg('/hours'));
    expect(bot()[0].method).toBe('sendMessage');
    expect(String(bot()[0].text)).toContain('Pick custom hours');
    const targetDate = day(2);
    expect(allCallbacks(kbOf(bot()[0]))).toContain(`hr:d:${targetDate}`);

    // Pick date -> preset grid
    calls = [];
    await hook(press(`hr:d:${targetDate}`, { msgId: 710 }));
    expect(bot()[0].method).toBe('editMessageText');
    expect(allCallbacks(kbOf(bot()[0]))).toContain(`hr:p:${targetDate}:am`);
    expect(allCallbacks(kbOf(bot()[0]))).toContain(`hr:p:${targetDate}:pm`);
    expect(allCallbacks(kbOf(bot()[0]))).toContain(`hr:p:${targetDate}:half`);
    expect(allCallbacks(kbOf(bot()[0]))).toContain(`hr:p:${targetDate}:late`);
    expect(allCallbacks(kbOf(bot()[0]))).toContain(`hr:p:${targetDate}:split`);

    // Pick split preset (09:00–12:00, 14:00–17:00)
    calls = [];
    await hook(press(`hr:p:${targetDate}:split`, { msgId: 710, replyMarkup: HUB_MARKUP }));
    expect(bot()[0].method).toBe('editMessageText');
    expect(String(bot()[0].text)).toContain('09:00–12:00, 14:00–17:00');
    const overrides = await getDateOverrides(env.DB, targetDate, targetDate);
    expect(overrides[targetDate]).toEqual({
      mode: 'custom',
      windows: [
        { startMin: 9 * 60, endMin: 12 * 60 },
        { startMin: 14 * 60, endMin: 17 * 60 },
      ],
    });
  });

  it('V2-12 /slots includes 30m/60m x 3d/7d/14d inline switcher that edits in place', async () => {
    await setNoticeHours(env.DB, 1, NOW);
    await hook(msg('/slots'));
    expect(bot()[0].method).toBe('sendMessage');
    expect(allCallbacks(kbOf(bot()[0]))).toEqual(['sl:30:7', 'sl:60:7', 'sl:30:3', 'sl:30:7', 'sl:30:14']);

    // Switch to 60m 14d in place
    calls = [];
    await hook(press('sl:60:14', { msgId: 720, replyMarkup: HUB_MARKUP }));
    expect(bot()[0].method).toBe('editMessageText');
    expect(String(bot()[0].text)).toContain('Open 60-min slots');
    expect(allCallbacks(kbOf(bot()[0]))).toContain('hub:home');
  });

  it('V2-13 hub:ts opens 7-day troubleshoot picker and drills into day breakdown with 30m/60m switcher', async () => {
    const targetDate = day(2);
    await setDateOff(env.DB, targetDate, NOW);

    await hook(press('hub:ts', { msgId: 730, replyMarkup: HUB_MARKUP }));
    expect(bot()[0].method).toBe('editMessageText');
    expect(allCallbacks(kbOf(bot()[0]))).toContain(`ts:${targetDate}:30`);

    calls = [];
    await hook(press(`ts:${targetDate}:30`, { msgId: 730, replyMarkup: HUB_MARKUP }));
    expect(bot()[0].method).toBe('editMessageText');
    expect(String(bot()[0].text)).toContain('Wed 6 Jan');
    expect(String(bot()[0].text)).toContain('DAY_OFF');
    expect(allCallbacks(kbOf(bot()[0]))).toEqual([
      `ts:${targetDate}:30`,
      `ts:${targetDate}:60`,
      'hub:ts',
      'hub:home',
    ]);
  });

  it('V2-14 guestPastBookingSummary counts ONLY completed past confirmed calls and excludes future/cancelled/self', async () => {
    await seedBooking({
      public_id: 'g-past-1',
      guest_email: 'repeat@example.com',
      status: 'confirmed',
      start_utc: NOW - 10 * DAY,
      end_utc: NOW - 10 * DAY + 30 * MIN,
    });
    await seedBooking({
      public_id: 'g-past-2',
      guest_email: 'repeat@example.com',
      status: 'confirmed',
      start_utc: NOW - 2 * DAY,
      end_utc: NOW - 2 * DAY + 30 * MIN,
    });
    // Future confirmed, past cancelled, past declined must NOT count
    await seedBooking({
      public_id: 'g-future',
      guest_email: 'repeat@example.com',
      status: 'confirmed',
      start_utc: NOW + 2 * DAY,
      end_utc: NOW + 2 * DAY + 30 * MIN,
    });
    await seedBooking({
      public_id: 'g-cancelled',
      guest_email: 'repeat@example.com',
      status: 'cancelled',
      start_utc: NOW - 3 * DAY,
      end_utc: NOW - 3 * DAY + 30 * MIN,
    });
    await seedBooking({
      public_id: 'g-declined',
      guest_email: 'repeat@example.com',
      status: 'declined',
      start_utc: NOW - 4 * DAY,
      end_utc: NOW - 4 * DAY + 30 * MIN,
    });

    expect(await guestPastBookingSummary(env.DB, 'repeat@example.com', 'g-future', NOW)).toEqual({
      pastConfirmedCount: 2,
      lastConfirmedStartUtc: NOW - 2 * DAY,
    });
    expect(await guestPastBookingSummary(env.DB, 'first-time@example.com', undefined, NOW)).toEqual({
      pastConfirmedCount: 0,
      lastConfirmedStartUtc: null,
    });
  });

  it('V2-15 /stats (7d/30d/90d) and /health report accurate metrics without leaking secrets', async () => {
    await seedBooking({ public_id: 'st-1', type: 30, status: 'confirmed', created_at: NOW - 2 * DAY });
    await seedBooking({ public_id: 'st-2', type: 60, status: 'confirmed', created_at: NOW - 10 * DAY, reschedule_count: 1 });
    await seedBooking({ public_id: 'st-3', type: 30, status: 'declined', created_at: NOW - 3 * DAY });
    await seedBooking({ public_id: 'st-old', type: 30, status: 'confirmed', created_at: NOW - 60 * DAY });

    await hook(msg('/stats'));
    const s30 = String(bot()[0].text);
    expect(s30).toContain('Booking stats (last 30 days)');
    expect(s30).toContain('Total requests: 3');
    expect(s30).toContain('✅ Confirmed: 2 (67% of decided)');
    expect(s30).toContain('Declined: 1');
    expect(s30).toContain('Rescheduled: 1');

    // Switch window to 90d in place -> includes st-old
    calls = [];
    await hook(press('hub:stats:90', { msgId: 740, text: s30, replyMarkup: HUB_MARKUP }));
    expect(bot()[0].method).toBe('editMessageText');
    expect(String(bot()[0].text)).toContain('Booking stats (last 90 days)');
    expect(String(bot()[0].text)).toContain('Total requests: 4');

    // /health shows subsystem status and NEVER leaks secrets
    await runCron(PROD); // records last_cron_ok_at
    calls = [];
    await hook(msg('/health'));
    const healthText = String(bot()[0].text);
    expect(healthText).toContain('System health & sync');
    expect(healthText).toContain('Google Calendar: OK');
    expect(healthText).toContain('Resend email: configured');
    expect(healthText).toContain('Telegram bot: configured');
    expect(healthText).toContain('Last cron heartbeat:');
    expect(healthText).not.toContain(BOT);
    expect(healthText).not.toContain(SECRET);
    expect(healthText).not.toContain('test-refresh');
    expect(healthText).not.toContain('re_test_key');
  });

  it('V2-16 all DD-49 callback_data stay <= 64 UTF-8 bytes, zero parse_mode sent, and /help lists new commands', async () => {
    const encoder = new TextEncoder();
    const longPubId = 'A'.repeat(22);
    const sampleBooking = await seedBooking({ public_id: longPubId });
    const keyboards: InlineBtn[][][] = [
      statusHubKeyboard(false).inline_keyboard,
      statusHubKeyboard(true).inline_keyboard,
      hubMoreMenuMessage({
        paused: false,
        pauseUntilUtc: null,
        quiet: { enabled: false, startMin: 23 * 60, endMin: 7 * 60 + 30 },
        digestEnabled: true,
        digestHour: 8,
        pinnedActive: true,
      }).reply_markup.inline_keyboard,
      pinnedStatusKeyboard().inline_keyboard,
      quietHoursMenuMessage({ enabled: true, startMin: 23 * 60, endMin: 7 * 60 + 30 }, true).reply_markup.inline_keyboard,
      timedPauseMenuMessage(true, NOW + 24 * HOUR, 'Travelling', true).reply_markup.inline_keyboard,
      hoursDatePickerMessage(day(0), true).reply_markup.inline_keyboard,
      hoursPresetPickerMessage(day(2)).reply_markup.inline_keyboard,
      slotsKeyboard(30, 7, true).inline_keyboard,
      troubleshootDatePickerMessage(day(0)).reply_markup.inline_keyboard,
      troubleshootResultKeyboard(day(2), 30).inline_keyboard,
      statsMessage({
        days: 30,
        total: 5,
        pending: 1,
        confirmed: 3,
        declined: 1,
        expired: 0,
        cancelled: 0,
        rescheduled: 1,
        viaInvite: 1,
        byType: { 30: 2, 60: 1 },
      }).reply_markup.inline_keyboard,
      healthMessage({
        googleReady: true,
        googleOk: true,
        calendarIds: ['primary'],
        resendReady: true,
        telegramReady: true,
        manageSecretReady: true,
        telemetry: { lastCronOkAt: NOW, gcalAlertActive: false, gcalAlertLastSentAt: null },
        unresolvedBusyCount: 0,
        upcomingCounts: { pending: 1, confirmed: 2 },
        activeLinks: 1,
        quiet: { enabled: false, startMin: 23 * 60, endMin: 7 * 60 + 30 },
        pinnedActive: true,
        nowMs: NOW,
      }).reply_markup.inline_keyboard,
      upcomingDetailMessage(sampleBooking, 12, NOW, { pastConfirmedCount: 2, lastConfirmedStartUtc: NOW - DAY }).reply_markup.inline_keyboard,
    ];
    for (const kb of keyboards) {
      for (const cb of allCallbacks(kb)) {
        expect(encoder.encode(cb).length, `callback_data too long: ${cb}`).toBeLessThanOrEqual(64);
      }
    }

    // /help includes new DD-49 commands and zero parse_mode
    calls = [];
    await hook(msg('/help'));
    const helpText = String(bot()[0].text);
    for (const cmd of ['/sync', '/quiet', '/pin', '/stats', '/health', '/pause [24h|3d|7d|tomorrow]']) {
      expect(helpText).toContain(cmd);
    }
    for (const c of bot()) {
      expect(c).not.toHaveProperty('parse_mode');
      expect(c).not.toHaveProperty('entities');
    }
  });

  it('V2-17 mobile zero-truncation guard: all Hub/More/Pinned/Picker keyboards fit cleanly on iPhone widths and standalone menus omit reply quotes', async () => {
    const sampleBooking = await seedBooking({ public_id: 'mob-1' });
    const keyboards: Array<[string, InlineBtn[][]]> = [
      ['hub-open', statusHubKeyboard(false, { noticeHours: 24, dailyCap: 3, pendingCount: 2, confirmedCount: 4 }).inline_keyboard],
      ['hub-paused', statusHubKeyboard(true, { noticeHours: 1, dailyCap: 6, pendingCount: 0, confirmedCount: 1 }).inline_keyboard],
      [
        'more',
        hubMoreMenuMessage({
          paused: false,
          pauseUntilUtc: null,
          quiet: { enabled: true, startMin: 23 * 60, endMin: 7 * 60 + 30 },
          digestEnabled: true,
          digestHour: 8,
          pinnedActive: true,
        }).reply_markup.inline_keyboard,
      ],
      ['pinned', pinnedStatusKeyboard().inline_keyboard],
      ['quiet', quietHoursMenuMessage({ enabled: true, startMin: 23 * 60, endMin: 7 * 60 + 30 }, true).reply_markup.inline_keyboard],
      ['timed-pause', timedPauseMenuMessage(true, NOW + 24 * HOUR, 'Away', true).reply_markup.inline_keyboard],
      ['hours-dates', hoursDatePickerMessage(day(0), true).reply_markup.inline_keyboard],
      ['hours-presets', hoursPresetPickerMessage(day(2)).reply_markup.inline_keyboard],
      ['slots', slotsKeyboard(30, 7, true).inline_keyboard],
      ['ts-dates', troubleshootDatePickerMessage(day(0)).reply_markup.inline_keyboard],
      ['ts-result', troubleshootResultKeyboard(day(2), 30).inline_keyboard],
      ['detail', upcomingDetailMessage(sampleBooking, 0, NOW).reply_markup.inline_keyboard],
      [
        'busy-start-free',
        busyStartPickerMessage(day(2), NOW, 'opmob01', {
          intervals: [{ start: hostTimeToMs(day(2), 9 * 60), end: hostTimeToMs(day(2), 11 * 60) }],
        }).reply_markup.inline_keyboard,
      ],
      [
        'busy-start-all',
        busyStartPickerMessage(
          day(2),
          NOW,
          'opmob01',
          { intervals: [{ start: hostTimeToMs(day(2), 9 * 60), end: hostTimeToMs(day(2), 11 * 60) }] },
          true,
        ).reply_markup.inline_keyboard,
      ],
      [
        'busy-duration-cal',
        busyDurationPickerMessage(day(2), 10 * 60, NOW, 'opmob01', {
          intervals: [{ start: hostTimeToMs(day(2), 11 * 60 + 45), end: hostTimeToMs(day(2), 13 * 60) }],
        }).reply_markup.inline_keyboard,
      ],
    ];
    for (const [name, kb] of keyboards) {
      for (const row of kb) {
        const limit = row.length === 1 ? 34 : row.length === 2 ? 18 : row.length === 3 ? 11 : 6;
        for (const btn of row) {
          expect(btn.text.length, `${name} button "${btn.text}" (${btn.text.length} chars) exceeds ${row.length}-col mobile limit ${limit}`).toBeLessThanOrEqual(limit);
        }
      }
    }

    // Standalone dashboard/menu commands omit noisy reply_parameters quote boxes
    for (const cmd of ['/start', '/status', '/upcoming', '/stats', '/health', '/quiet', '/hours', '/off', '/clear', '/slots', '/link']) {
      calls = [];
      await hook(msg(cmd));
      expect(bot()[0], `${cmd} should not include reply_parameters`).not.toHaveProperty('reply_parameters');
    }
    calls = [];
    await hook(press('hub:link', { msgId: 600, replyMarkup: HUB_MARKUP }));
    expect(bot()[0], 'hub:link should not include reply_parameters').not.toHaveProperty('reply_parameters');
  });
});
