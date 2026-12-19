// Telegram Ops Hub — Control Hub (/start & /status), unknown slash-command hint, /upcoming,
// Host Cancel (hc: -> hcc:/hcb: / reply note, Google 404/500, daily_cap release, pre-call brief prevention,
// concurrent guest cancel, stray reply guard, cron expiry cleanup), 2-step Decline + Join Google Meet,
// interactive /link, /off, /clear pickers, today/tomorrow date shortcuts, and setMyCommands script.
import { applyD1Migrations, createExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HOST_TIME_ZONE } from '../src/data/meet';
import {
  bookingByPublicId,
  HOST_CANCEL_DRAFT_TTL_MS,
  hostCancelDraftByMessage,
  listUpcomingBookings,
  upsertHostCancelDraft,
} from '../src/worker/lib/db';
import type { Env } from '../src/worker/lib/env';
import { manageToken, sha256Hex } from '../src/worker/lib/security';
import { getDateOverrides, getHostSettings, setBookingsPaused, setDailyCap, setDateHours, setDateOff } from '../src/worker/lib/settings';
import {
  clearOverridesMessage,
  hostCancelConfirmMessage,
  linkMenuMessage,
  offPickerMessage,
  statusHubKeyboard,
  upcomingCallsMessage,
  upcomingDeclineConfirmMessage,
} from '../src/worker/lib/telegram';
import { formatInZone, hostTimeToMs } from '../src/worker/lib/time';
import { runCron } from '../src/worker/scheduled';
import { registerTelegramCommands, TELEGRAM_COMMANDS } from '../scripts/telegram-commands.mjs';

type Worker = (typeof import('../src/worker/index'))['default'];
type Json = Record<string, unknown>;
type Call = { url: string; method: string; body: string };
type Outbox = { id: number; kind: string; payload: string };
type InlineBtn = { text: string; callback_data?: string; url?: string; web_app?: { url: string } };

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = hostTimeToMs('2027-01-04', 12 * 60); // Mon 4 Jan 2027 12:00 host time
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
const RESEND_URL = 'https://api.resend.com/emails';
const CALENDAR_ID = 'owner@example.com';

const MANAGE_SECRET = 'test-manage-secret-32-bytes-long!';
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

const day = (offset: number) => formatInZone(NOW + offset * DAY, HOST_TIME_ZONE).slice(0, 10);
const at = (d: string, hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return hostTimeToMs(d, h * 60 + m);
};

let worker: Worker;
let calls: Call[];
let deleteStatus: number;
let resendStatus: number;
let botEditOk: boolean;
let insertResponse: () => Response;
let deleteResponse: (() => Response | Promise<Response>) | null;
let patchResponse: (() => Response | Promise<Response>) | null;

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
  deleteStatus = 204;
  resendStatus = 200;
  botEditOk = true;
  deleteResponse = null;
  patchResponse = null;
  insertResponse = () => Response.json({ id: 'evt-new', hangoutLink: 'https://meet.google.com/aaa-bbbb-ccc' });
  vi.stubGlobal('fetch', async (resource: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(resource, init);
    const call = { url: req.url, method: req.method, body: await req.text() };
    calls.push(call);
    if (call.url === TOKEN_URL) return Response.json({ access_token: 'test-access', expires_in: 3600 });
    if (call.url === FREEBUSY_URL) return Response.json({ calendars: { [CALENDAR_ID]: { busy: [] } } });
    if (call.url === INSERT_URL) return insertResponse();
    if (call.url.startsWith(EVENT_URL) && call.method === 'PATCH') {
      if (patchResponse) return patchResponse();
      return Response.json({ id: 'evt-patched' });
    }
    if (call.url.startsWith(EVENT_URL) && call.method === 'DELETE') {
      if (deleteResponse) return deleteResponse();
      return deleteStatus === 204 ? new Response(null, { status: 204 }) : new Response('err', { status: deleteStatus });
    }
    if (call.url === RESEND_URL) {
      return resendStatus === 200 ? Response.json({ id: 'mail-1' }) : new Response('err', { status: resendStatus });
    }
    if (call.url.startsWith(BOT_API)) {
      if (call.url.endsWith('/editMessageText') && !botEditOk) {
        return Response.json({ ok: false, error_code: 500, description: 'Internal error' }, { status: 500 });
      }
      return Response.json({
        ok: true,
        result: call.url.endsWith('/sendMessage') ? { message_id: 900 + calls.length } : true,
      });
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

const bot = (): Array<{ method: string } & Json> =>
  calls
    .filter((c) => c.url.startsWith(BOT_API))
    .map((c) => ({ method: c.url.slice(BOT_API.length), ...(JSON.parse(c.body) as Json) }));
const outbox = async () => (await env.DB.prepare('SELECT id, kind, payload FROM dev_outbox ORDER BY id').all<Outbox>()).results;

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

const hccMarkup = (publicId: string, rev = 0) => ({
  inline_keyboard: [[{ text: 'Confirm cancel', callback_data: `hcc:${publicId}:r${rev}` }, { text: 'Back', callback_data: `hcb:${publicId}:r${rev}` }]],
});

const msg = (text: string, o: { id?: number; to?: number; replyMarkup?: { inline_keyboard: InlineBtn[][] } } = {}) => ({
  update_id: 1,
  message: {
    message_id: o.id ?? 50,
    from: { id: OWNER, is_bot: false, first_name: 'Owner' },
    chat: { id: OWNER, type: 'private' },
    date: 1,
    text,
    ...(o.to !== undefined
      ? {
          reply_to_message: {
            message_id: o.to,
            chat: { id: OWNER },
            date: 1,
            ...(o.replyMarkup ? { reply_markup: o.replyMarkup } : {}),
          },
        }
      : {}),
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
    topic: 'Product chat',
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

const kbOf = (call: Record<string, unknown> | undefined): InlineBtn[][] =>
  ((call?.reply_markup as { inline_keyboard?: InlineBtn[][] } | undefined)?.inline_keyboard ?? []);

const allCallbacks = (rows: InlineBtn[][]): string[] =>
  rows.flat().flatMap((b) => (b.callback_data ? [b.callback_data] : []));

describe('O1 Control Hub (/start, /status) & unknown slash commands', () => {
  it('OH1 /start and /status send dashboard with Control Hub inline keyboard (Pause when open, Resume when paused)', async () => {
    expect(await hook(msg('/start'))).toEqual({ status: 200, body: { ok: true } });
    const first = bot()[0];
    expect(first.method).toBe('sendMessage');
    expect(String(first.text)).toContain('Booking status: Open');
    expect(allCallbacks(kbOf(first))).toEqual([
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
    expect(calls[0].body).not.toContain('parse_mode');

    // When paused, button swaps to Resume (p:0)
    await setBookingsPaused(env.DB, true, 'Away', NOW);
    calls = [];
    await hook(msg('/status'));
    const second = bot()[0];
    expect(String(second.text)).toContain('Booking status: Paused — Away');
    expect(allCallbacks(kbOf(second))).toContain('p:0');
    expect(allCallbacks(kbOf(second))).not.toContain('hub:pause');
  });

  it('OH2 Control Hub callbacks route to /upcoming, /notice, /cap, Pause/Resume toggle, /link picker, and /slots', async () => {
    // hub:notice
    await hook(press('hub:notice'));
    expect(bot().map((c) => c.method)).toEqual(['sendMessage', 'answerCallbackQuery']);
    expect(String(bot()[0].text)).toContain('Booking notice is now');

    // hub:cap
    calls = [];
    await hook(press('hub:cap'));
    expect(String(bot()[0].text)).toContain('Daily cap is now');

    // hub:pause from /status redraws hub in place with Resume button
    calls = [];
    await hook(press('hub:pause', { msgId: 600, text: 'Booking status: Open\nNotice: 24 hours' }));
    expect((await getHostSettings(env.DB)).paused).toBe(true);
    expect(bot()[0].method).toBe('editMessageText');
    expect(String(bot()[0].text)).toContain('Booking status: Paused');
    expect(allCallbacks(kbOf(bot()[0]))).toContain('p:0');
    expect(bot()[1].text).toBe('Bookings paused');

    // Second hub:pause reports Already paused
    calls = [];
    await hook(press('hub:pause', { msgId: 600, text: 'Booking status: Paused' }));
    expect(bot()[1].text).toBe('Already paused');

    // p:0 from /status redraws hub back to Open with Pause button
    calls = [];
    await hook(press('p:0', { msgId: 600, text: 'Booking status: Paused' }));
    expect((await getHostSettings(env.DB)).paused).toBe(false);
    expect(bot()[0].method).toBe('editMessageText');
    expect(String(bot()[0].text)).toContain('Booking status: Open');
    expect(allCallbacks(kbOf(bot()[0]))).toContain('hub:pause');
    expect(bot()[1].text).toBe('Bookings resumed');

    // hub:link opens 1-tap invite link picker
    calls = [];
    await hook(press('hub:link'));
    expect(String(bot()[0].text)).toContain('Pick an invite link type');
    expect(allCallbacks(kbOf(bot()[0]))).toEqual(['lk:15:0', 'lk:30:0', 'lk:45:0', 'lk:60:0', 'lk:30:1', 'lk:60:1']);

    // hub:slots sends copy-pasteable 30m 7-day open slots as a message (not callback toast)
    calls = [];
    await hook(press('hub:slots'));
    expect(bot()[0].method).toBe('sendMessage');
    expect(String(bot()[0].text)).toContain('Open 30-min slots');
    expect(bot()[1]).toEqual({ method: 'answerCallbackQuery', callback_query_id: 'cq-1' });
  });

  it('OH3 unknown slash commands (including long/control chars) return fixed hint without echoing input (Edge Case #10)', async () => {
    const evil = `/weird_cmd_${'x'.repeat(120)}\u0007\u202e secret-arg`;
    await hook(msg(evil));
    expect(bot()).toHaveLength(1);
    expect(bot()[0].text).toBe('Unknown command. Send /help to see commands.');
    expect(String(bot()[0].text)).not.toContain('weird_cmd');
    expect(String(bot()[0].text)).not.toContain('secret-arg');
  });
});

describe('O2 /upcoming ordering, empty state, truncation & actions', () => {
  it('OH4 /upcoming handles empty state and Refresh button edits in place', async () => {
    await hook(msg('/upcoming'));
    expect(bot()[0].text).toBe('No upcoming calls or waiting requests.');
    expect(allCallbacks(kbOf(bot()[0]))).toEqual(['hub:up', 'hub:sync', 'hub:home']);

    // Pressing Refresh (hub:up) on /upcoming edits in place
    calls = [];
    await hook(press('hub:up', { msgId: 700, text: 'No upcoming calls or waiting requests.' }));
    expect(bot()[0]).toMatchObject({ method: 'editMessageText', message_id: 700, text: 'No upcoming calls or waiting requests.' });
  });

  it('OH5 /upcoming sorts pending urgent-first (expires_at ASC) and confirmed earliest-first (start_utc ASC), omitting past confirmed', async () => {
    await seedBooking({
      public_id: 'p-later',
      status: 'pending',
      guest_name: 'Later Expiry',
      gcal_event_id: null,
      meet_url: null,
      start_utc: at(day(2), '10:00'),
      end_utc: at(day(2), '10:30'),
      expires_at: NOW + 18 * HOUR,
      tg_message_id: 11,
    });
    await seedBooking({
      public_id: 'p-urgent',
      status: 'pending',
      guest_name: 'Urgent Guest',
      gcal_event_id: null,
      meet_url: null,
      start_utc: at(day(5), '15:00'),
      end_utc: at(day(5), '15:30'),
      expires_at: NOW + 2 * HOUR,
      tg_message_id: 12,
    });
    await seedBooking({
      public_id: 'c-late',
      status: 'confirmed',
      guest_name: 'Second Call',
      start_utc: at(day(6), '14:00'),
      end_utc: at(day(6), '14:30'),
      meet_url: null, // Edge Case #8: no Meet button when meet_url is NULL
      tg_message_id: 13,
    });
    await seedBooking({
      public_id: 'c-soon',
      status: 'confirmed',
      guest_name: 'First Call',
      start_utc: at(day(2), '11:00'),
      end_utc: at(day(2), '11:30'),
      meet_url: 'https://meet.google.com/xyz-uvwx-yz1',
      tg_message_id: 14,
    });
    // Past confirmed must be omitted
    await seedBooking({
      public_id: 'c-past',
      status: 'confirmed',
      guest_name: 'Past Call',
      start_utc: NOW - 2 * HOUR,
      end_utc: NOW - HOUR,
      tg_message_id: 15,
    });

    const data = await listUpcomingBookings(env.DB, NOW, 15);
    expect(data.pending.map((r) => r.public_id)).toEqual(['p-urgent', 'p-later']);
    expect(data.confirmed.map((r) => r.public_id)).toEqual(['c-soon', 'c-late']);

    await hook(msg('/upcoming'));
    const text = String(bot()[0].text);
    expect(text).toContain('Waiting for approval (2):');
    expect(text).toContain('Confirmed upcoming (2):');
    expect(text.indexOf('Urgent Guest')).toBeLessThan(text.indexOf('Later Expiry'));
    expect(text.indexOf('First Call')).toBeLessThan(text.indexOf('Second Call'));
    expect(text).not.toContain('Past Call');

    const kb = kbOf(bot()[0]);
    expect(kb).toEqual([
      [
        { text: '✅ #1', callback_data: 'a:p-urgent:r0' },
        { text: '❌ #1', callback_data: 'd:p-urgent:r0' },
        { text: 'ℹ️ Info #1', callback_data: 'uv:p-urgent:0' },
      ],
      [
        { text: '✅ #2', callback_data: 'a:p-later:r0' },
        { text: '❌ #2', callback_data: 'd:p-later:r0' },
        { text: 'ℹ️ Info #2', callback_data: 'uv:p-later:0' },
      ],
      [
        { text: '🎥 Meet #1', url: 'https://meet.google.com/xyz-uvwx-yz1' },
        { text: 'ℹ️ Info #1', callback_data: 'uv:c-soon:0' },
        { text: '🚫 #1', callback_data: 'hc:c-soon:r0' },
      ],
      [
        { text: 'ℹ️ Info #2', callback_data: 'uv:c-late:0' },
        { text: '🚫 Cancel #2', callback_data: 'hc:c-late:r0' },
      ],
      [
        { text: '🔄 Refresh', callback_data: 'hub:up' },
        { text: '🔄 Sync', callback_data: 'hub:sync' },
        { text: '← Hub', callback_data: 'hub:home' },
      ],
    ]);
  });

  it('OH6 /upcoming truncates safely under 3900 chars with "… (N more)" and caps action rows at 10 (Edge Case #9)', async () => {
    const many = Array.from({ length: 20 }, (_, i) => ({
      public_id: `pub-${i}`,
      type: 30,
      start_utc: at(day(2 + (i % 10)), '10:00') + i * 30 * MIN,
      end_utc: at(day(2 + (i % 10)), '10:30') + i * 30 * MIN,
      guest_name: `Very Long Guest Name Number ${i} ${'A'.repeat(45)}`,
      guest_email: `g${i}@example.com`,
      guest_tz: 'UTC',
      language: 'en' as const,
      topic: 'Topic',
      link: null,
      status: 'confirmed' as const,
      cancel_token_hash: 'h',
      decline_note: null,
      gcal_event_id: `ev-${i}`,
      meet_url: 'https://meet.google.com/aaa-bbbb-ccc',
      tg_message_id: 100 + i,
      ip_hash: 'ip',
      created_at: NOW - HOUR,
      expires_at: NOW + DAY,
      decided_at: NOW,
      reschedule_count: 0,
      rescheduled_at: null,
      host_reminded_at: null,
      extra_guests_json: null,
      invite_link_id: null,
      expiry_reminded_at: null,
      id: i + 1,
    }));
    const rendered = upcomingCallsMessage({ pending: [], confirmed: many.slice(0, 15), confirmedTotal: 20 }, NOW);
    expect(rendered.text.length).toBeLessThanOrEqual(3900);
    expect(rendered.text).toMatch(/… \(\d+ more\)/);
    // Max 10 booking rows + 1 nav row + 1 Sync/Hub row = 12 rows total
    expect(rendered.reply_markup.inline_keyboard.length).toBeLessThanOrEqual(12);
  });

  it('OH7 Approve and 2-step Decline from /upcoming update the original card AND redraw /upcoming in place', async () => {
    const p1 = await seedBooking({
      public_id: 'p-up-1',
      status: 'pending',
      guest_name: 'Approve Me',
      gcal_event_id: null,
      meet_url: null,
      tg_message_id: 201,
    });
    const p2 = await seedBooking({
      public_id: 'p-up-2',
      status: 'pending',
      guest_name: 'Decline Me',
      start_utc: at(day(4), '10:00'),
      end_utc: at(day(4), '10:30'),
      gcal_event_id: null,
      meet_url: null,
      tg_message_id: 202,
    });

    // Approve p1 from /upcoming (msg 500)
    await hook(press(`a:${p1.public_id}`, { msgId: 500, text: 'Upcoming calls\n\nWaiting for approval (2):' }));
    expect((await bookingByPublicId(env.DB, p1.public_id))?.status).toBe('confirmed');
    const edits = bot().filter((c) => c.method === 'editMessageText');
    expect(edits.map((e) => e.message_id)).toEqual([201, 500]);
    expect(String(edits[1].text)).toContain('Confirmed upcoming (1):');
    expect(bot().find((c) => c.method === 'answerCallbackQuery')?.text).toBe('Approved');

    // Decline p2 from /upcoming: d: shows confirm (dcu:/dbu:), dbu: goes back, dcu: declines & updates card 202 + /upcoming 500
    calls = [];
    await hook(press(`d:${p2.public_id}:r0`, { msgId: 500, text: 'Upcoming calls\n\nWaiting for approval (1):' }));
    expect(allCallbacks(kbOf(bot()[0]))).toEqual([`dcu:${p2.public_id}:r0`, `dbu:${p2.public_id}:r0`]);

    calls = [];
    await hook(press(`dbu:${p2.public_id}:r0`, { msgId: 500 }));
    expect(String(bot()[0].text)).toContain('Upcoming calls');

    calls = [];
    await hook(press(`dcu:${p2.public_id}:r0`, { msgId: 500 }));
    expect((await bookingByPublicId(env.DB, p2.public_id))?.status).toBe('declined');
    const declineEdits = bot().filter((c) => c.method === 'editMessageText');
    expect(declineEdits.map((e) => e.message_id)).toEqual([202, 500]);
    expect(String(declineEdits[1].text)).toContain('Confirmed upcoming (1):');
    expect(String(declineEdits[1].text)).not.toContain('Waiting for approval');
  });
});

describe('O3 Host Cancel for confirmed calls (Edge Cases #1–#4, #7, #11)', () => {
  it('OH8 hc: -> hcb: (Back) deletes host_cancel_drafts and restores /upcoming without cancelling', async () => {
    const b = await seedBooking({ public_id: 'c-back', tg_message_id: 301 });
    await hook(press(`hc:${b.public_id}`, { msgId: 500, text: 'Upcoming calls\n\nConfirmed upcoming (1):' }));
    expect(await hostCancelDraftByMessage(env.DB, 500)).toMatchObject({
      booking_public_id: 'c-back',
      expected_reschedule_count: 0,
      source_view: 'upcoming',
    });
    expect(allCallbacks(kbOf(bot()[0]))).toEqual(['hcc:c-back:r0', 'hcb:c-back:r0']);

    calls = [];
    await hook(press(`hcb:${b.public_id}:r0`, { msgId: 500 }));
    expect(await hostCancelDraftByMessage(env.DB, 500)).toBeNull();
    expect((await bookingByPublicId(env.DB, 'c-back'))?.status).toBe('confirmed');
    expect(String(bot()[0].text)).toContain('Upcoming calls');
  });

  it('OH9 hc: -> hcc: deletes Google event (no extra Resend mail), sets D1 cancelled, frees daily_cap & stops pre-call brief', async () => {
    const soonStart = NOW + 20 * MIN;
    await setDailyCap(env.DB, 1, NOW);
    const b = await seedBooking({
      public_id: 'c-confirm',
      start_utc: soonStart,
      end_utc: soonStart + 30 * MIN,
      gcal_event_id: 'evt-cancel-1',
      tg_message_id: 302,
    });

    await hook(press(`hc:${b.public_id}`, { msgId: 500, text: 'Upcoming calls\n\nConfirmed upcoming (1):' }));
    calls = [];
    await hook(press(`hcc:${b.public_id}`, { msgId: 500 }));

    // Google DELETE called with sendUpdates=all; NO Resend email sent when no personal note
    const deletes = calls.filter((c) => c.method === 'DELETE');
    expect(deletes.map((c) => c.url)).toEqual([`${EVENT_URL}evt-cancel-1?sendUpdates=all`]);
    expect(calls.filter((c) => c.url === RESEND_URL)).toEqual([]);

    // D1 status cancelled & draft deleted
    expect((await bookingByPublicId(env.DB, 'c-confirm'))?.status).toBe('cancelled');
    expect(await hostCancelDraftByMessage(env.DB, 500)).toBeNull();

    // Original card 302 edited with "Cancelled by host." (not "Cancelled by the guest"), /upcoming 500 redrawn
    const edits = bot().filter((c) => c.method === 'editMessageText');
    expect(edits.map((e) => e.message_id)).toEqual([302, 500]);
    expect(String(edits[0].text)).toContain('Cancelled by host.');
    expect(String(edits[0].text)).not.toContain('Cancelled by the guest');
    expect(String(edits[1].text)).toBe('No upcoming calls or waiting requests.');

    // Pre-call brief does NOT fire for cancelled call
    calls = [];
    await runCron(PROD);
    expect(bot()).toEqual([]);

    // Double-tap hcc: is idempotent (Already cancelled, no second Google delete)
    calls = [];
    await hook(press(`hcc:${b.public_id}`, { msgId: 500 }));
    expect(calls.filter((c) => c.method === 'DELETE')).toEqual([]);
    expect(bot().find((c) => c.method === 'answerCallbackQuery')?.text).toBe('Already cancelled');
  });

  it('OH10 hc: -> reply with personal note deletes Google event, cancels D1, AND emails guest via hostCancelledEmail', async () => {
    const b = await seedBooking({ public_id: 'c-note', gcal_event_id: 'evt-note', tg_message_id: 303 });
    await hook(press(`hc:${b.public_id}`, { msgId: 500, text: 'Upcoming calls\n\nConfirmed upcoming (1):' }));

    // Over-1000-char note is rejected WITHOUT consuming the draft
    calls = [];
    await hook(msg('x'.repeat(1001), { id: 60, to: 500, replyMarkup: hccMarkup(b.public_id) }));
    expect(String(bot()[0].text)).toContain('1000 characters');
    expect(await hostCancelDraftByMessage(env.DB, 500)).not.toBeNull();

    // Valid note cancels + emails guest
    calls = [];
    await hook(msg('Sorry, a family conflict came up — please pick another slot!', { id: 61, to: 500, replyMarkup: hccMarkup(b.public_id) }));
    expect((await bookingByPublicId(env.DB, 'c-note'))?.status).toBe('cancelled');
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(1);
    const mails = calls.filter((c) => c.url === RESEND_URL);
    expect(mails).toHaveLength(1);
    const mailBody = JSON.parse(mails[0].body) as { to: string[]; subject: string; text: string; html: string };
    expect(mailBody.to).toEqual(['minh@example.com']);
    expect(mailBody.subject).toMatch(/^Call cancelled: /);
    expect(mailBody.text).toContain('Sorry, a family conflict came up');
    expect(mailBody.text).toContain(`Pick another time: ${SITE}/`);
    expect(bot().some((c) => c.method === 'sendMessage' && String(c.text).includes('emailed your note'))).toBe(true);
  });

  it('OH11 Google 404/410 on deleteEvent still cancels cleanly; Google 500 keeps confirmed & restores draft (Edge Case #3)', async () => {
    const b1 = await seedBooking({ public_id: 'c-404', gcal_event_id: 'evt-404', tg_message_id: 304 });
    deleteStatus = 404;
    await hook(press(`hc:${b1.public_id}`, { msgId: 501, text: 'Upcoming calls' }));
    calls = [];
    await hook(press(`hcc:${b1.public_id}`, { msgId: 501 }));
    expect((await bookingByPublicId(env.DB, 'c-404'))?.status).toBe('cancelled');

    const b2 = await seedBooking({ public_id: 'c-500', gcal_event_id: 'evt-500', tg_message_id: 305 });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    deleteStatus = 500;
    await hook(press(`hc:${b2.public_id}:r0`, { msgId: 502, text: 'Upcoming calls' }));
    calls = [];
    await hook(msg('Need to cancel', { id: 62, to: 502, replyMarkup: hccMarkup(b2.public_id) }));
    expect((await bookingByPublicId(env.DB, 'c-500'))?.status).toBe('confirmed');
    expect(await hostCancelDraftByMessage(env.DB, 502)).not.toBeNull(); // Draft restored for retry!
    expect(calls.filter((c) => c.url === RESEND_URL)).toEqual([]);
    expect(bot()[0].text).toBe('Google error, try again');

    // Retry after Google recovers succeeds!
    deleteStatus = 204;
    calls = [];
    await hook(msg('Need to cancel', { id: 63, to: 502, replyMarkup: hccMarkup(b2.public_id) }));
    expect((await bookingByPublicId(env.DB, 'c-500'))?.status).toBe('cancelled');
    expect(calls.filter((c) => c.url === RESEND_URL)).toHaveLength(1);
  });

  it('OH12 Resend failure after Google+D1 cancel keeps cancellation and warns host (Edge Case #4)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const b = await seedBooking({ public_id: 'c-mailfail', gcal_event_id: 'evt-mf', tg_message_id: 306 });
    resendStatus = 422;
    await hook(press(`hc:${b.public_id}:r0`, { msgId: 503, text: 'Upcoming calls' }));
    calls = [];
    await hook(msg('Sorry about this', { id: 64, to: 503, replyMarkup: hccMarkup(b.public_id) }));
    expect((await bookingByPublicId(env.DB, 'c-mailfail'))?.status).toBe('cancelled');
    expect(bot().find((c) => c.method === 'sendMessage')?.text).toBe(
      'Call cancelled on Google Calendar, but personal note email failed to send.',
    );
  });

  it('OH13 concurrent hcc: + reply race & concurrent guest /cancel execute cancel & email at most once (Edge Cases #1, #2)', async () => {
    const b = await seedBooking({ public_id: 'c-race', gcal_event_id: 'evt-race', tg_message_id: 307 });
    await hook(press(`hc:${b.public_id}:r0`, { msgId: 504, text: 'Upcoming calls' }));
    calls = [];
    await Promise.all([
      hook(press(`hcc:${b.public_id}:r0`, { id: 'cq-race', msgId: 504 })),
      hook(msg('Personal note race', { id: 65, to: 504, replyMarkup: hccMarkup(b.public_id) })),
    ]);
    expect((await bookingByPublicId(env.DB, 'c-race'))?.status).toBe('cancelled');
    // Exactly one branch won claimHostCancelDraft, so at most 1 Google delete and at most 1 Resend email
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(1);
    expect(calls.filter((c) => c.url === RESEND_URL).length).toBeLessThanOrEqual(1);

    // Concurrent guest /cancel before host finishes cancelConfirmed -> no hostCancelledEmail sent
    const b2 = await seedBooking({ public_id: 'c-guest-won', gcal_event_id: 'evt-gw', tg_message_id: 308 });
    await hook(press(`hc:${b2.public_id}:r0`, { msgId: 505, text: 'Upcoming calls' }));
    await env.DB.prepare("UPDATE bookings SET status = 'cancelled' WHERE public_id = 'c-guest-won'").run();
    calls = [];
    await hook(msg('Note after guest cancelled', { id: 66, to: 505, replyMarkup: hccMarkup(b2.public_id) }));
    expect(calls.filter((c) => c.url === RESEND_URL)).toEqual([]);
    expect(bot().find((c) => c.method === 'sendMessage')?.text).toBe('Already cancelled');
  });

  it('OH14 stray reply to an old confirmed booking card NEVER cancels it; ended calls & expired drafts are rejected and pruned by cron (Edge Cases #7, #11)', async () => {
    const b = await seedBooking({ public_id: 'c-stray', gcal_event_id: 'evt-stray', tg_message_id: 309 });
    await hook(msg('Sounds great, see you then!', { id: 70, to: 309 }));
    expect((await bookingByPublicId(env.DB, 'c-stray'))?.status).toBe('confirmed');
    expect(calls.filter((c) => c.method === 'DELETE')).toEqual([]);
    expect(bot()[0].text).toBe('Already confirmed');

    // Ended confirmed call refuses Host Cancel without calling Google or emailing
    const ended = await seedBooking({
      public_id: 'c-ended',
      gcal_event_id: 'evt-ended',
      start_utc: NOW - 2 * HOUR,
      end_utc: NOW - HOUR,
      tg_message_id: 310,
    });
    calls = [];
    await hook(press(`hc:${ended.public_id}`, { msgId: 598, text: 'Upcoming calls' }));
    expect(calls.filter((c) => c.method === 'DELETE')).toEqual([]);
    expect((await bookingByPublicId(env.DB, 'c-ended'))?.status).toBe('confirmed');
    expect(bot().find((c) => c.method === 'answerCallbackQuery')?.text).toBe('That call has already ended.');

    // Expired draft (>15m old) is rejected on reply and cleaned up by cron step (d)
    await upsertHostCancelDraft(env.DB, {
      tg_message_id: 599,
      booking_public_id: b.public_id,
      expected_reschedule_count: 0,
      source_view: 'upcoming',
      created_at: NOW - HOST_CANCEL_DRAFT_TTL_MS - MIN,
      expires_at: NOW - MIN,
    });
    calls = [];
    await hook(msg('Late cancel note', { id: 71, to: 599, replyMarkup: hccMarkup(b.public_id) }));
    expect((await bookingByPublicId(env.DB, 'c-stray'))?.status).toBe('confirmed');
    expect(String(bot()[0].text)).toContain('expired');

    // Seed another expired draft and confirm cron prunes it
    await upsertHostCancelDraft(env.DB, {
      tg_message_id: 600,
      booking_public_id: b.public_id,
      expected_reschedule_count: 0,
      source_view: 'card',
      created_at: NOW - HOST_CANCEL_DRAFT_TTL_MS - 2 * MIN,
      expires_at: NOW - 2 * MIN,
    });
    await runCron(PROD);
    expect(await hostCancelDraftByMessage(env.DB, 600)).toBeNull();
  });
});

describe('O4 2-step Decline edge cases & Join Google Meet', () => {
  it('OH15 Back (db:) on a card already decided elsewhere syncs real status and answers Already <status> (Edge Case #6)', async () => {
    const b = await seedBooking({
      public_id: 'p-decided',
      status: 'confirmed',
      meet_url: 'https://meet.google.com/aaa-bbbb-ccc',
      tg_message_id: 401,
    });
    await hook(press(`db:${b.public_id}`, { msgId: 401 }));
    expect(bot()[0].method).toBe('editMessageText');
    expect(String(bot()[0].text)).toContain('Approved.');
    expect(kbOf(bot()[0])[0][0]).toEqual({ text: 'Join Google Meet', url: 'https://meet.google.com/aaa-bbbb-ccc' });
    expect(bot()[1].text).toBe('Already confirmed');
  });

  it('OH16 dc: after guest already cancelled answers Already cancelled and sends no decline email (Edge Case #5)', async () => {
    const b = await seedBooking({
      public_id: 'p-cancelled',
      status: 'pending',
      gcal_event_id: null,
      meet_url: null,
      tg_message_id: 402,
    });
    await hook(press(`d:${b.public_id}`, { msgId: 402 }));
    await env.DB.prepare("UPDATE bookings SET status = 'cancelled' WHERE public_id = 'p-cancelled'").run();
    calls = [];
    await hook(press(`dc:${b.public_id}`, { msgId: 402 }));
    expect(calls.filter((c) => c.url === RESEND_URL)).toEqual([]);
    expect(bot()).toEqual([{ method: 'answerCallbackQuery', callback_query_id: 'cq-1', text: 'Already cancelled' }]);
  });

  it('OH17 reply directly to a pending request still declines immediately in 1 step with note', async () => {
    const b = await seedBooking({
      public_id: 'p-reply',
      status: 'pending',
      gcal_event_id: null,
      meet_url: null,
      tg_message_id: 403,
    });
    await hook(msg('Cannot make it this week', { id: 80, to: 403 }), DEV);
    expect(await bookingByPublicId(env.DB, b.public_id)).toMatchObject({
      status: 'declined',
      decline_note: 'Cannot make it this week',
    });
    expect((await outbox()).map((o) => o.kind)).toEqual(['mail', 'telegram.editMessageText', 'telegram.sendMessage']);
  });
});

describe('O5 Interactive /link, /off, /clear pickers & today/tomorrow date shortcuts', () => {
  it('OH18 /link interactive picker creates standard and VIP links on 1 tap', async () => {
    await hook(msg('/link'));
    expect(allCallbacks(kbOf(bot()[0]))).toEqual(['lk:15:0', 'lk:30:0', 'lk:45:0', 'lk:60:0', 'lk:30:1', 'lk:60:1']);

    calls = [];
    await hook(press('lk:60:1', { msgId: 710 }));
    expect(bot()[0].method).toBe('editMessageText');
    expect(String(bot()[0].text)).toContain('Created single-use VIP link');
    expect(String(bot()[0].text)).toContain('/invite?code=');
    expect(kbOf(bot()[0])).toEqual([]);
    expect(bot()[1].text).toBe('Link created');
  });

  it('OH19 /off with no args sends 7-day picker; tapping off:<date> marks day off; stale past date rejected', async () => {
    const today = day(0);
    const tomorrow = day(1);
    await hook(msg('/off'));
    const cbs = allCallbacks(kbOf(bot()[0]));
    expect(cbs).toHaveLength(7);
    expect(cbs[0]).toBe(`off:${today}`);
    expect(cbs[1]).toBe(`off:${tomorrow}`);

    calls = [];
    await hook(press(`off:${tomorrow}`, { msgId: 720 }));
    expect(await getDateOverrides(env.DB, tomorrow, tomorrow)).toEqual({ [tomorrow]: { mode: 'off' } });
    expect(String(bot()[0].text)).toContain(`(${tomorrow}) as off`);
    expect(bot()[1].text).toBe('Day marked off');

    // Stale past date rejected
    calls = [];
    await hook(press(`off:${day(-1)}`, { msgId: 721 }));
    expect(String(bot()[0].text)).toContain('Date must be between');
  });

  it('OH20 /clear with no args lists upcoming overrides with Clear buttons and redraws on click (idempotent double-tap)', async () => {
    const d1 = day(2);
    const d2 = day(4);
    // Empty state
    await hook(msg('/clear'));
    expect(bot()[0].text).toBe('No date overrides in the next 30 days.');

    // Populate two overrides
    await setDateOff(env.DB, d1, NOW);
    await setDateHours(env.DB, d2, [{ startMin: 600, endMin: 720 }], NOW);
    calls = [];
    await hook(msg('/clear'));
    expect(allCallbacks(kbOf(bot()[0]))).toEqual([`clr:${d1}`, `clr:${d2}`]);

    // Click clr:d1 -> clears d1 and redraws with only d2
    calls = [];
    await hook(press(`clr:${d1}`, { msgId: 730 }));
    expect(allCallbacks(kbOf(bot()[0]))).toEqual([`clr:${d2}`]);
    expect(bot()[1].text).toBe('Override cleared');

    // Double-tap clr:d1 -> Already cleared
    calls = [];
    await hook(press(`clr:${d1}`, { msgId: 730 }));
    expect(bot()[1].text).toBe('Already cleared');
  });

  it('OH21 today / tomorrow / tmr date shortcuts work on /off, /hours, /clear, and /troubleshoot', async () => {
    const today = day(0);
    const tomorrow = day(1);

    await hook(msg('/off tomorrow'));
    expect(await getDateOverrides(env.DB, tomorrow, tomorrow)).toEqual({ [tomorrow]: { mode: 'off' } });

    await hook(msg('/hours today 10:00-12:00'));
    expect(await getDateOverrides(env.DB, today, today)).toEqual({
      [today]: { mode: 'custom', windows: [{ startMin: 600, endMin: 720 }] },
    });

    calls = [];
    await hook(msg('/troubleshoot tmr 60'));
    expect(String(bot()[0].text)).toContain('(60 min)');
    expect(String(bot()[0].text)).toContain('DAY_OFF');

    await hook(msg('/clear tmr'));
    expect(await getDateOverrides(env.DB, tomorrow, tomorrow)).toEqual({});
  });
});

describe('O6 setMyCommands script, callback_data <= 64 bytes & plain-text safety', () => {
  it('OH22 registerTelegramCommands sends all 19 host commands to all_private_chats (when no chatId) and never leaks token on failure', async () => {
    expect(TELEGRAM_COMMANDS.map((c) => c.command)).toEqual([
      'status',
      'upcoming',
      'busy',
      'sync',
      'slots',
      'link',
      'links',
      'notice',
      'cap',
      'pause',
      'resume',
      'off',
      'hours',
      'clear',
      'troubleshoot',
      'digest',
      'quiet',
      'stats',
      'help',
    ]);
    for (const c of TELEGRAM_COMMANDS) {
      expect(c.command).toMatch(/^[a-z0-9_]{1,32}$/);
      expect(c.description.length).toBeGreaterThanOrEqual(3);
      expect(c.description.length).toBeLessThanOrEqual(256);
    }

    const secretToken = '999999:SECRET_BOT_TOKEN_DO_NOT_LEAK';
    let capturedUrl = '';
    let capturedBody = '';
    const count = await registerTelegramCommands(secretToken, (async (url: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedBody = String(init?.body ?? '');
      return Response.json({ ok: true, result: true });
    }) as typeof fetch);
    expect(count).toBe(19);
    expect(capturedUrl).toBe(`https://api.telegram.org/bot${secretToken}/setMyCommands`);
    expect(JSON.parse(capturedBody)).toEqual({
      commands: TELEGRAM_COMMANDS,
      scope: { type: 'all_private_chats' },
    });

    // Failure error messages must NEVER contain the token
    const netErr = await registerTelegramCommands(secretToken, async () => {
      throw new TypeError(`fetch failed for https://api.telegram.org/bot${secretToken}/setMyCommands`);
    }).catch((e: unknown) => e);
    expect(netErr).toBeInstanceOf(Error);
    expect((netErr as Error).message).not.toContain(secretToken);

    const httpErr = await registerTelegramCommands(secretToken, async () =>
      Response.json({ ok: false, error_code: 401, description: `Unauthorized ${secretToken}` }, { status: 401 }),
    ).catch((e: unknown) => e);
    expect(httpErr).toBeInstanceOf(Error);
    expect((httpErr as Error).message).toBe('Telegram setMyCommands failed (HTTP 401)');
    expect((httpErr as Error).message).not.toContain(secretToken);
  });

  it('OH23 every Phase 2 inline callback_data stays <= 64 UTF-8 bytes and /help lists new Ops Hub commands', async () => {
    const encoder = new TextEncoder();
    const longPubId = 'A'.repeat(22); // randomId(16) = 22 base64url chars
    const sampleBooking = await seedBooking({ public_id: longPubId });
    const keyboards: InlineBtn[][][] = [
      statusHubKeyboard(false).inline_keyboard,
      statusHubKeyboard(true).inline_keyboard,
      linkMenuMessage().reply_markup.inline_keyboard,
      offPickerMessage(day(0)).reply_markup.inline_keyboard,
      clearOverridesMessage({ [day(1)]: { mode: 'off' } }).reply_markup.inline_keyboard,
      upcomingCallsMessage({ pending: [{ ...sampleBooking, status: 'pending' }], confirmed: [sampleBooking] }, NOW).reply_markup
        .inline_keyboard,
      hostCancelConfirmMessage(sampleBooking).reply_markup.inline_keyboard,
      upcomingDeclineConfirmMessage(sampleBooking).reply_markup.inline_keyboard,
    ];
    for (const kb of keyboards) {
      for (const cb of allCallbacks(kb)) {
        expect(encoder.encode(cb).length).toBeLessThanOrEqual(64);
      }
    }

    calls = [];
    await hook(msg('/help'));
    const helpText = String(bot()[0].text);
    for (const cmd of ['/start', '/status', '/upcoming', '/busy', '/link', '/off', '/clear']) {
      expect(helpText).toContain(cmd);
    }
    expect(calls[0].body).not.toContain('parse_mode');
  });
});

describe('O7 Hardening regressions (Host Cancel reply/DB recovery, revision-bound callbacks, idempotent /link, pagination)', () => {
  it('OH24 Host Cancel edit failure preserves prior draft and mismatched/missing reply markup never cancels the wrong booking', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const a = await seedBooking({ public_id: 'c-first', guest_email: 'a@example.com', gcal_event_id: 'evt-a', tg_message_id: 311 });
    const b = await seedBooking({ public_id: 'c-second', guest_email: 'b@example.com', gcal_event_id: 'evt-b', tg_message_id: 312 });

    // Open cancel prompt for A on msg 500
    await hook(press(`hc:${a.public_id}:r0`, { msgId: 500, text: 'Upcoming calls' }));
    expect((await hostCancelDraftByMessage(env.DB, 500))?.booking_public_id).toBe(a.public_id);

    // Telegram editMessageText fails when tapping hc:B on msg 500 -> draft MUST stay A (never silently switch to B)
    botEditOk = false;
    calls = [];
    await hook(press(`hc:${b.public_id}:r0`, { msgId: 500, text: 'Upcoming calls' }));
    expect(bot().find((c) => c.method === 'answerCallbackQuery')?.text).toBe('Couldn’t update message, try again.');
    expect((await hostCancelDraftByMessage(env.DB, 500))?.booking_public_id).toBe(a.public_id);

    // Reply with missing reply_markup OR mismatched markup (B while draft holds A) refuses to cancel either booking
    botEditOk = true;
    calls = [];
    await hook(msg('Sorry wrong card', { id: 90, to: 500 }));
    await hook(msg('Sorry mismatched card', { id: 91, to: 500, replyMarkup: hccMarkup(b.public_id) }));
    expect((await bookingByPublicId(env.DB, a.public_id))?.status).toBe('confirmed');
    expect((await bookingByPublicId(env.DB, b.public_id))?.status).toBe('confirmed');
    expect(calls.filter((c) => c.method === 'DELETE')).toEqual([]);
    expect(calls.filter((c) => c.url === RESEND_URL)).toEqual([]);
    expect(bot().some((c) => c.method === 'sendMessage' && String(c.text).includes('Cancel prompt changed'))).toBe(true);
  });

  it('OH25 D1 failure after Google DELETE releases draft for retry (unapplied) and finalizes cleanly when write applied before throwing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // Case (a): cancelConfirmed throws before applying -> lease released, booking stays confirmed, retry via 404 succeeds
    const b1 = await seedBooking({ public_id: 'c-db-fail', gcal_event_id: 'evt-dbf', tg_message_id: 313 });
    await hook(press(`hc:${b1.public_id}:r0`, { msgId: 510, text: 'Upcoming calls' }));

    let failCancelSql = true;
    const flakyDb = new Proxy(env.DB, {
      get: (db, key) =>
        key !== 'prepare'
          ? Reflect.get(db, key)
          : (sql: string) => {
              if (failCancelSql && sql.includes("SET status = 'cancelled'")) {
                return {
                  bind: () => ({
                    first: () => Promise.reject(new Error('D1 transient write error')),
                  }),
                };
              }
              return db.prepare(sql);
            },
    });
    calls = [];
    await hook(press(`hcc:${b1.public_id}:r0`, { msgId: 510 }), { ...PROD, DB: flakyDb });
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(1);
    expect((await bookingByPublicId(env.DB, b1.public_id))?.status).toBe('confirmed');
    expect((await hostCancelDraftByMessage(env.DB, 510))?.claimed_at).toBeNull();
    expect(bot().find((c) => c.method === 'answerCallbackQuery')?.text).toContain('Database error after cancelling on Google Calendar');

    // Replay hcc: after D1 recovers -> Google returns 404 (already deleted), D1 cancels cleanly!
    failCancelSql = false;
    deleteStatus = 404;
    calls = [];
    await hook(press(`hcc:${b1.public_id}:r0`, { msgId: 510 }));
    expect((await bookingByPublicId(env.DB, b1.public_id))?.status).toBe('cancelled');
    expect(await hostCancelDraftByMessage(env.DB, 510)).toBeNull();

    // Case (b): cancelConfirmed applies in D1 then throws (lost ack) -> re-read sees cancelled, emails note & cleans draft
    deleteStatus = 204;
    const b2 = await seedBooking({ public_id: 'c-lost-ack', gcal_event_id: 'evt-ack', tg_message_id: 314 });
    await hook(press(`hc:${b2.public_id}:r0`, { msgId: 511, text: 'Upcoming calls' }));
    const lostAckDb = new Proxy(env.DB, {
      get: (db, key) =>
        key !== 'prepare'
          ? Reflect.get(db, key)
          : (sql: string) => {
              const stmt = db.prepare(sql);
              if (!sql.includes("SET status = 'cancelled'")) return stmt;
              return {
                bind: (...vals: unknown[]) => ({
                  first: async () => {
                    await stmt.bind(...vals).first();
                    throw new Error('D1 lost ack after commit');
                  },
                }),
              };
            },
    });
    calls = [];
    await hook(msg('Sorry lost ack', { id: 92, to: 511, replyMarkup: hccMarkup(b2.public_id) }), { ...PROD, DB: lostAckDb });
    expect((await bookingByPublicId(env.DB, b2.public_id))?.status).toBe('cancelled');
    expect(await hostCancelDraftByMessage(env.DB, 511)).toBeNull();
    expect(calls.filter((c) => c.url === RESEND_URL)).toHaveLength(1);
    expect(bot().some((c) => c.method === 'sendMessage' && String(c.text).includes('emailed your note'))).toBe(true);
  });

  it('OH26 stale /upcoming callbacks (:r0 after guest reschedule to :r1) refuse approve/decline/cancel and refresh slot', async () => {
    const p = await seedBooking({
      public_id: 'p-rev',
      status: 'pending',
      gcal_event_id: null,
      meet_url: null,
      tg_message_id: 315,
    });
    const c = await seedBooking({
      public_id: 'c-rev',
      status: 'confirmed',
      gcal_event_id: 'evt-rev',
      tg_message_id: 316,
    });

    // Simulate guest reschedule bumping reschedule_count 0 -> 1
    const movedStart = at(day(5), '15:00');
    await env.DB.prepare('UPDATE bookings SET start_utc = ?, end_utc = ?, reschedule_count = 1 WHERE public_id IN (?, ?)')
      .bind(movedStart, movedStart + 30 * MIN, p.public_id, c.public_id)
      .run();

    // Stale Approve (:r0) refused -> 0 Google calls, redraws /upcoming with :r1
    calls = [];
    await hook(press(`a:${p.public_id}:r0`, { msgId: 520, text: 'Upcoming calls' }));
    expect((await bookingByPublicId(env.DB, p.public_id))?.status).toBe('pending');
    expect(calls.filter((x) => x.url === INSERT_URL)).toEqual([]);
    expect(bot().find((x) => x.method === 'answerCallbackQuery')?.text).toContain('Updated to');
    expect(allCallbacks(kbOf(bot()[0]))).toContain(`a:${p.public_id}:r1`);

    // Stale Host Cancel (:r0) refused -> 0 draft rows created
    calls = [];
    await hook(press(`hc:${c.public_id}:r0`, { msgId: 520, text: 'Upcoming calls' }));
    expect(await hostCancelDraftByMessage(env.DB, 520)).toBeNull();
    expect(bot().find((x) => x.method === 'answerCallbackQuery')?.text).toContain('Updated to');

    // Fresh :r1 Approve and Host Cancel both succeed
    calls = [];
    await hook(press(`a:${p.public_id}:r1`, { msgId: 520, text: 'Upcoming calls' }));
    expect((await bookingByPublicId(env.DB, p.public_id))?.status).toBe('confirmed');

    calls = [];
    await hook(press(`hc:${c.public_id}:r1`, { msgId: 520, text: 'Upcoming calls' }));
    await hook(press(`hcc:${c.public_id}:r1`, { msgId: 520 }));
    expect((await bookingByPublicId(env.DB, c.public_id))?.status).toBe('cancelled');
  });

  it('OH27 replayed & parallel /link picker callbacks mint strictly one invite link and cron prunes old uses', async () => {
    calls = [];
    await Promise.all([
      hook(press('lk:60:1', { id: 'cq-lk-1', msgId: 715 })),
      hook(press('lk:60:1', { id: 'cq-lk-2', msgId: 715 })),
    ]);
    const rows = (await env.DB.prepare('SELECT code FROM invite_links').all<{ code: string }>()).results;
    expect(rows).toHaveLength(1);
    const code = rows[0].code;

    // Sequential replay returns exact same URL and answers Already created
    calls = [];
    await hook(press('lk:60:1', { id: 'cq-lk-3', msgId: 715 }));
    expect((await env.DB.prepare('SELECT code FROM invite_links').all<{ code: string }>()).results).toHaveLength(1);
    expect(String(bot()[0].text)).toContain(`/invite?code=${code}`);
    expect(bot()[1].text).toBe('Already created');

    // Cron prunes old link_picker_uses (>90d) while keeping recent rows
    await env.DB.prepare('INSERT INTO link_picker_uses (tg_message_id, invite_code, created_at) VALUES (?, ?, ?)')
      .bind(111, 'old-code', NOW - 91 * DAY)
      .run();
    await runCron(PROD);
    const remaining = (await env.DB.prepare('SELECT tg_message_id FROM link_picker_uses ORDER BY tg_message_id').all<{ tg_message_id: number }>()).results;
    expect(remaining.map((r) => r.tg_message_id)).toEqual([715]);
  });

  it('OH28 /upcoming paginates past 10 bookings via hub:up:<page> so every call (#11, #12) is actionable', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 12; i++) {
      const start = at(day(2 + Math.floor(i / 4)), '10:00') + (i % 4) * HOUR;
      const b = await seedBooking({
        public_id: `c-pg-${String(i + 1).padStart(2, '0')}`,
        guest_name: `Guest ${i + 1}`,
        start_utc: start,
        end_utc: start + 30 * MIN,
        gcal_event_id: `evt-pg-${i + 1}`,
        tg_message_id: 800 + i,
      });
      ids.push(b.public_id);
    }

    // Page 1 shows #1..#10 + Next -> (hub:up:1)
    calls = [];
    await hook(msg('/upcoming'));
    expect(String(bot()[0].text)).toContain('Upcoming calls (page 1/2)');
    expect(String(bot()[0].text)).toContain('#10 ·');
    expect(String(bot()[0].text)).not.toContain('#11 ·');
    expect(allCallbacks(kbOf(bot()[0]))).toContain('hub:up:1');
    expect(kbOf(bot()[0]).length).toBe(12); // 10 booking rows + 1 nav row + 1 Sync/Hub row

    // Page 2 shows #11 and #12 WITH Cancel #11 button + <- Prev (hub:up:0)
    calls = [];
    await hook(press('hub:up:1', { msgId: 530 }));
    expect(bot()[0].method).toBe('editMessageText');
    expect(String(bot()[0].text)).toContain('Upcoming calls (page 2/2)');
    expect(String(bot()[0].text)).toContain('#11 ·');
    expect(String(bot()[0].text)).toContain('#12 ·');
    const page2Cbs = allCallbacks(kbOf(bot()[0]));
    expect(page2Cbs).toContain(`hc:${ids[10]}:r0`);
    expect(page2Cbs).toContain(`hc:${ids[11]}:r0`);
    expect(page2Cbs).toContain('hub:up:0');

    // Host can cancel #11 directly from page 2
    calls = [];
    await hook(press(`hc:${ids[10]}:r0`, { msgId: 530, text: String(bot()[0]?.text ?? 'Upcoming calls (page 2/2)') }));
    await hook(press(`hcc:${ids[10]}:r0`, { msgId: 530 }));
    expect((await bookingByPublicId(env.DB, ids[10]))?.status).toBe('cancelled');
  });

  it('OH29 confirmed guest reschedule and Telegram Host Cancel serialize on a shared booking lock so a moved call is never cancelled', async () => {
    // Subcase A: Guest reschedule acquires lock first -> in-flight Host Cancel sees BUSY with 0 Google DELETEs;
    // once guest reschedule commits revision 1, stale Host Cancel (:r0) refuses and keeps the moved call confirmed.
    const pubA = 'c-ser-a';
    const tokA = await manageToken(MANAGE_SECRET, pubA);
    await seedBooking({
      public_id: pubA,
      status: 'confirmed',
      start_utc: at(day(4), '10:00'),
      end_utc: at(day(4), '10:30'),
      gcal_event_id: 'evt-ser-a',
      cancel_token_hash: await sha256Hex(tokA),
      tg_message_id: 340,
    });
    await hook(press(`hc:${pubA}:r0`, { msgId: 540, text: 'Upcoming calls' }));

    let patchStarted!: () => void;
    const patchReady = new Promise<void>((r) => (patchStarted = r));
    let releasePatch!: () => void;
    const patchGate = new Promise<void>((r) => (releasePatch = r));
    patchResponse = async () => {
      patchStarted();
      await patchGate;
      return Response.json({ id: 'evt-ser-a' });
    };

    const newStartIso = new Date(at(day(5), '11:00')).toISOString().replace('.000Z', 'Z');
    const reschedP = worker.fetch(
      new Request(`${SITE}/api/reschedule`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: SITE },
        body: JSON.stringify({ id: pubA, token: tokA, start: newStartIso, tz: 'UTC' }),
      }),
      PROD,
      createExecutionContext(),
    );
    await patchReady;

    // While guest PATCH holds confirmed_booking_locks, Host Cancel refuses without calling Google DELETE
    calls = [];
    await hook(press(`hcc:${pubA}:r0`, { id: 'cq-hc-busy', msgId: 540 }));
    expect(calls.filter((c) => c.method === 'DELETE')).toEqual([]);
    expect(bot().find((c) => c.method === 'answerCallbackQuery')?.text).toBe('Working on it, try again in a moment');

    // Guest reschedule finishes and bumps reschedule_count to 1
    releasePatch();
    const reschedRes = await reschedP;
    expect(reschedRes.status).toBe(200);
    expect(await bookingByPublicId(env.DB, pubA)).toMatchObject({ status: 'confirmed', reschedule_count: 1 });

    // Replaying stale :r0 Host Cancel now refuses with Updated to ... and NEVER cancels the moved appointment
    calls = [];
    await hook(press(`hcc:${pubA}:r0`, { id: 'cq-hc-stale', msgId: 540 }));
    expect(calls.filter((c) => c.method === 'DELETE')).toEqual([]);
    expect(await bookingByPublicId(env.DB, pubA)).toMatchObject({ status: 'confirmed', reschedule_count: 1 });
    expect(bot().find((c) => c.method === 'answerCallbackQuery')?.text).toContain('Updated to');

    // Subcase B: Host Cancel acquires lock first -> concurrent guest reschedule gets 409 busy with 0 Google PATCHes
    patchResponse = null;
    const pubB = 'c-ser-b';
    const tokB = await manageToken(MANAGE_SECRET, pubB);
    await seedBooking({
      public_id: pubB,
      status: 'confirmed',
      start_utc: at(day(6), '10:00'),
      end_utc: at(day(6), '10:30'),
      gcal_event_id: 'evt-ser-b',
      cancel_token_hash: await sha256Hex(tokB),
      tg_message_id: 341,
    });
    await hook(press(`hc:${pubB}:r0`, { msgId: 541, text: 'Upcoming calls' }));

    let delStarted!: () => void;
    const delReady = new Promise<void>((r) => (delStarted = r));
    let releaseDel!: () => void;
    const delGate = new Promise<void>((r) => (releaseDel = r));
    deleteResponse = async () => {
      delStarted();
      await delGate;
      return new Response(null, { status: 204 });
    };

    const cancelP = hook(press(`hcc:${pubB}:r0`, { id: 'cq-hc-first', msgId: 541 }));
    await delReady;

    calls = [];
    const reschedBlocked = await worker.fetch(
      new Request(`${SITE}/api/reschedule`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: SITE },
        body: JSON.stringify({
          id: pubB,
          token: tokB,
          start: new Date(at(day(7), '11:00')).toISOString().replace('.000Z', 'Z'),
          tz: 'UTC',
        }),
      }),
      PROD,
      createExecutionContext(),
    );
    expect(reschedBlocked.status).toBe(409);
    expect((await reschedBlocked.json()) as Json).toMatchObject({ error: 'busy' });
    expect(calls.filter((c) => c.method === 'PATCH')).toEqual([]);

    releaseDel();
    await cancelP;
    expect((await bookingByPublicId(env.DB, pubB))?.status).toBe('cancelled');
  });

  it('OH30 guest reschedule between d: and dc: on original request card rejects stale decline and redraws updated card', async () => {
    const b = await seedBooking({
      public_id: 'p-card-rev',
      status: 'pending',
      start_utc: at(day(3), '10:00'),
      end_utc: at(day(3), '10:30'),
      gcal_event_id: null,
      meet_url: null,
      tg_message_id: 410,
    });

    // Step 1: tap Decline on original request card -> renders revision-bound dc:<pub>:r0 / db:<pub>:r0
    calls = [];
    await hook(press(`d:${b.public_id}`, { msgId: 410, text: 'New call request · Quick chat, 30 min' }));
    expect(allCallbacks(kbOf(bot()[0]))).toEqual([`dc:${b.public_id}:r0`, `db:${b.public_id}:r0`]);

    // Guest reschedules between the two taps -> reschedule_count becomes 1
    const movedStart = at(day(6), '15:00');
    await env.DB.prepare('UPDATE bookings SET start_utc = ?, end_utc = ?, reschedule_count = 1 WHERE public_id = ?')
      .bind(movedStart, movedStart + 30 * MIN, b.public_id)
      .run();

    // Step 2 with stale :r0 -> refused, 0 Resend emails, card redrawn with new time & Approve/Decline
    calls = [];
    await hook(press(`dc:${b.public_id}:r0`, { msgId: 410, text: 'New call request · Quick chat, 30 min' }));
    expect((await bookingByPublicId(env.DB, b.public_id))?.status).toBe('pending');
    expect(calls.filter((c) => c.url === RESEND_URL)).toEqual([]);
    expect(bot()[0].method).toBe('editMessageText');
    expect(String(bot()[0].text)).toContain('15:00');
    expect(bot()[1].text).toContain('Updated to');

    // Fresh 2-step Decline emits :r1 and succeeds
    calls = [];
    await hook(press(`d:${b.public_id}`, { msgId: 410, text: 'New call request · Quick chat, 30 min' }));
    expect(allCallbacks(kbOf(bot()[0]))).toEqual([`dc:${b.public_id}:r1`, `db:${b.public_id}:r1`]);
    calls = [];
    await hook(press(`dc:${b.public_id}:r1`, { msgId: 410, text: 'New call request · Quick chat, 30 min' }));
    expect((await bookingByPublicId(env.DB, b.public_id))?.status).toBe('declined');
    expect(calls.filter((c) => c.url === RESEND_URL)).toHaveLength(1);
  });
});
