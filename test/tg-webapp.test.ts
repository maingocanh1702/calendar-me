// Telegram Mini App Calendar (/tg/calendar) & /api/tg/* tests (DD-53):
// HMAC-SHA256 initData verification, owner pin, GET /api/tg/day timeline + week strip + Google fail-open,
// POST /api/tg/busy (one-off, recurring, idempotency, overlap warnings, Google retry), DELETE /api/tg/busy/:publicId,
// CSP framing rules, Hub & /busy WebApp buttons, and pure Outlook overlap-packing layout math.
import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clampCreateRange,
  computeTimelineHours,
  defaultCreateRange,
  findMinuteOverlaps,
  fmtDurationMin,
  fmtMin,
  packOverlappingSpans,
} from '../src/client/tg-calendar-layout';
import worker, { assetFrameCsp } from '../src/worker/index';
import { addCalendarDays } from '../src/worker/lib/busy-rules';
import { bookingByPublicId, busyBlockByPublicId, insertBusyBlock } from '../src/worker/lib/db';
import type { Env } from '../src/worker/lib/env';
import { manageToken, sha256Hex } from '../src/worker/lib/security';
import { setDateHours, setDateOff } from '../src/worker/lib/settings';
import { busyDatePickerMessage, statusHubKeyboard, timelineWebAppUrl, timelineWebAppUrlForChat } from '../src/worker/lib/telegram';
import { TMA_MAX_AUTH_AGE_SEC, TMA_MAX_FUTURE_SKEW_SEC, verifyTelegramInitData } from '../src/worker/lib/tg-webapp-auth';
import { hostTimeToMs } from '../src/worker/lib/time';

const TODAY = '2026-12-21';
const NOW = hostTimeToMs(TODAY, 9 * 60); // Mon 2026-12-21 09:00 host time
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const SITE = 'https://book.example.com';
const BOT_TOKEN = '123456:TEST-SECRET-BOT-TOKEN-XYZ';
const OWNER_ID = '424242';

const PROD: Env = {
  ...env,
  DEV_MODE: undefined,
  SITE_URL: SITE,
  HOST_NAME: 'Alex Rivera',
  MAIL_FROM: 'hi@example.com',
  GOOGLE_CALENDAR_IDS: 'primary,work@example.com',
  GOOGLE_CLIENT_ID: 'cid',
  GOOGLE_CLIENT_SECRET: 'csec',
  GOOGLE_REFRESH_TOKEN: 'rtok',
  TELEGRAM_BOT_TOKEN: BOT_TOKEN,
  TELEGRAM_CHAT_ID: OWNER_ID,
  TELEGRAM_WEBHOOK_SECRET: 'wh-sec',
  RESEND_API_KEY: 're_test_key',
  MANAGE_TOKEN_SECRET: 'test-manage-secret-32-chars-minimum',
};

const DEV_ENV: Env = {
  ...PROD,
  DEV_MODE: '1',
  SITE_URL: 'http://localhost:8787',
  TELEGRAM_BOT_TOKEN: undefined,
  TELEGRAM_CHAT_ID: undefined,
};

/** Signs a genuine Telegram WebApp initData query string with HMAC-SHA256("WebAppData", botToken). */
async function signInitData(
  fields: Record<string, string>,
  botToken: string = BOT_TOKEN,
): Promise<string> {
  const enc = new TextEncoder();
  const pairs = Object.entries(fields).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const checkString = pairs.map(([k, v]) => `${k}=${v}`).join('\n');
  const k1 = await crypto.subtle.importKey('raw', enc.encode('WebAppData'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const secretKey = await crypto.subtle.sign('HMAC', k1, enc.encode(botToken));
  const k2 = await crypto.subtle.importKey('raw', secretKey, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', k2, enc.encode(checkString));
  const hash = Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, '0')).join('');
  const params = new URLSearchParams(fields);
  params.set('hash', hash);
  return params.toString();
}

async function ownerAuthHeader(overrides?: Partial<{ userId: number; authDate: number; botToken: string }>): Promise<string> {
  const initData = await signInitData(
    {
      auth_date: String(overrides?.authDate ?? Math.floor(NOW / 1000) - 60),
      query_id: 'AAHdF6IQAAAAAN0XohDhrOrc',
      user: JSON.stringify({ id: overrides?.userId ?? Number(OWNER_ID), first_name: 'Owner' }),
    },
    overrides?.botToken ?? BOT_TOKEN,
  );
  return `tma ${initData}`;
}

interface FetchCall {
  method: string;
  url: string;
  body?: string;
}

let calls: FetchCall[] = [];
let googleHandler: (url: string, init?: RequestInit) => Response | Promise<Response>;

const jsonRes = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

async function seedBooking(overrides: Partial<{
  public_id: string;
  type: number;
  start_utc: number;
  end_utc: number;
  guest_name: string;
  guest_email: string;
  status: string;
  gcal_event_id: string | null;
  meet_url: string | null;
  expires_at: number;
  topic: string;
  link: string | null;
  extra_guests_json: string | null;
  tg_message_id: number | null;
  reschedule_count: number;
  cancel_token_hash: string;
}> = {}) {
  const publicId = overrides.public_id ?? 'bk-tma-1';
  const startUtc = overrides.start_utc ?? hostTimeToMs(TODAY, 11 * 60);
  const endUtc = overrides.end_utc ?? hostTimeToMs(TODAY, 11 * 60 + 30);
  await env.DB.prepare(
    `INSERT INTO bookings (public_id, type, start_utc, end_utc, guest_name, guest_email, guest_tz, language, topic, link,
                           extra_guests_json, status, cancel_token_hash, gcal_event_id, meet_url, tg_message_id, ip_hash,
                           created_at, expires_at, reschedule_count)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'America/Los_Angeles', 'en', ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, 'iphash', ?15, ?16, ?17)`,
  )
    .bind(
      publicId,
      overrides.type ?? 30,
      startUtc,
      endUtc,
      overrides.guest_name ?? 'Alex Chen',
      overrides.guest_email ?? 'alex@example.com',
      overrides.topic ?? 'Product roadmap chat',
      overrides.link ?? 'https://example.com/alex',
      overrides.extra_guests_json ?? null,
      overrides.status ?? 'confirmed',
      overrides.cancel_token_hash ?? 'tokhash',
      overrides.gcal_event_id === undefined ? 'gcal-ev-bk-1' : overrides.gcal_event_id,
      overrides.meet_url === undefined ? 'https://meet.google.com/abc-defg-hij' : overrides.meet_url,
      overrides.tg_message_id ?? null,
      NOW - 2 * HOUR,
      overrides.expires_at ?? NOW + 12 * HOUR,
      overrides.reschedule_count ?? 0,
    )
    .run();
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM bookings'),
    env.DB.prepare('DELETE FROM busy_blocks'),
    env.DB.prepare('DELETE FROM busy_drafts'),
    env.DB.prepare('DELETE FROM busy_picker_ops'),
    env.DB.prepare('DELETE FROM busy_command_dedup'),
    env.DB.prepare('DELETE FROM date_overrides'),
    env.DB.prepare('DELETE FROM settings'),
    env.DB.prepare('DELETE FROM dev_outbox'),
  ]);
  calls = [];
  googleHandler = (url, init) => {
    if (url.startsWith('https://oauth2.googleapis.com/token')) {
      return jsonRes({ access_token: 'tok-test', expires_in: 3600 });
    }
    if (url.includes('/freeBusy')) {
      return jsonRes({
        calendars: {
          primary: { busy: [] },
          'work@example.com': { busy: [] },
        },
      });
    }
    if (url.includes('/events?') && (!init?.method || init.method === 'GET')) {
      return jsonRes({ items: [] });
    }
    if (url.includes('/calendars/primary/events?conferenceDataVersion=1&sendUpdates=all') && init?.method === 'POST') {
      return jsonRes({ id: 'gcal-meet-ev-1', hangoutLink: 'https://meet.google.com/new-meet-xyz' });
    }
    if (url.includes('/calendars/primary/events?sendUpdates=none') && init?.method === 'POST') {
      const parsed = init.body ? (JSON.parse(String(init.body)) as { id?: string }) : {};
      return jsonRes({ id: parsed.id ?? 'gcal-new-busy-1' });
    }
    if (url.includes('/calendars/primary/events/') && init?.method === 'DELETE') {
      return new Response(null, { status: 204 });
    }
    if (url.startsWith('https://api.resend.com/emails') && init?.method === 'POST') {
      return jsonRes({ id: 'email-id-1' });
    }
    return jsonRes({ ok: true, result: { message_id: 99 } });
  };
  vi.stubGlobal('fetch', async (resource: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof resource === 'string' ? resource : resource instanceof URL ? resource.toString() : resource.url;
    calls.push({ method: init?.method ?? 'GET', url, body: typeof init?.body === 'string' ? init.body : undefined });
    return googleHandler(url, init);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('Telegram Mini App HMAC-SHA256 initData auth (DD-53)', () => {
  it('TMA-1 accepts valid owner initData and rejects tampered sig, wrong token, wrong user, expired, future skew, and duplicate keys', async () => {
    const nowSec = Math.floor(NOW / 1000);
    const valid = await signInitData({
      auth_date: String(nowSec - 120),
      user: JSON.stringify({ id: Number(OWNER_ID), first_name: 'Owner' }),
    });
    expect(await verifyTelegramInitData(valid, BOT_TOKEN, OWNER_ID, nowSec)).toEqual({
      ok: true,
      userId: OWNER_ID,
      authDate: nowSec - 120,
    });

    // Tampered payload
    expect(await verifyTelegramInitData(valid.replace('Owner', 'Evil'), BOT_TOKEN, OWNER_ID, nowSec)).toEqual({
      ok: false,
      reason: 'invalid_signature',
    });

    // Wrong bot token
    expect(await verifyTelegramInitData(valid, 'wrong-token', OWNER_ID, nowSec)).toEqual({
      ok: false,
      reason: 'invalid_signature',
    });

    // Valid Telegram signature from a non-owner user -> forbidden
    const otherUser = await signInitData({
      auth_date: String(nowSec - 60),
      user: JSON.stringify({ id: 999999, first_name: 'Stranger' }),
    });
    expect(await verifyTelegramInitData(otherUser, BOT_TOKEN, OWNER_ID, nowSec)).toEqual({
      ok: false,
      reason: 'forbidden',
    });

    // Expired auth_date (> 24h)
    const expired = await signInitData({
      auth_date: String(nowSec - TMA_MAX_AUTH_AGE_SEC - 10),
      user: JSON.stringify({ id: Number(OWNER_ID) }),
    });
    expect(await verifyTelegramInitData(expired, BOT_TOKEN, OWNER_ID, nowSec)).toEqual({
      ok: false,
      reason: 'expired',
    });

    // Future clock skew (> 5m)
    const future = await signInitData({
      auth_date: String(nowSec + TMA_MAX_FUTURE_SKEW_SEC + 10),
      user: JSON.stringify({ id: Number(OWNER_ID) }),
    });
    expect(await verifyTelegramInitData(future, BOT_TOKEN, OWNER_ID, nowSec)).toEqual({
      ok: false,
      reason: 'future_clock',
    });

    // Duplicate hash / auth_date smuggling rejected
    expect(await verifyTelegramInitData(`${valid}&hash=${'a'.repeat(64)}`, BOT_TOKEN, OWNER_ID, nowSec)).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });

  it('TMA-2 enforces 401/403/503 on production routes, never leaks secrets, and allows localhost DEV_MODE preview only', async () => {
    // No header in production -> 401
    const r401 = await worker.fetch(new Request(`${SITE}/api/tg/day`), PROD);
    expect(r401.status).toBe(401);
    expect(await r401.text()).not.toContain(BOT_TOKEN);

    // DEV_MODE=1 on non-localhost host STILL rejected (C5)
    const rNonLocal = await worker.fetch(new Request(`${SITE}/api/tg/day`), { ...PROD, DEV_MODE: '1' });
    expect(rNonLocal.status).toBe(401);

    // Non-owner signed initData -> 403
    const r403 = await worker.fetch(
      new Request(`${SITE}/api/tg/day`, {
        headers: { authorization: await ownerAuthHeader({ userId: 777777 }) },
      }),
      PROD,
    );
    expect(r403.status).toBe(403);
    expect((await r403.json() as { error: string }).error).toBe('forbidden');

    // Missing bot secrets in prod -> 503
    const r503 = await worker.fetch(
      new Request(`${SITE}/api/tg/day`, {
        headers: { authorization: await ownerAuthHeader() },
      }),
      { ...PROD, TELEGRAM_BOT_TOKEN: undefined },
    );
    expect(r503.status).toBe(503);

    // Localhost DEV_MODE preview without header -> 200 (zero outbound network)
    const rDev = await worker.fetch(new Request('http://localhost:8787/api/tg/day'), DEV_ENV);
    expect(rDev.status).toBe(200);
    expect(calls).toHaveLength(0);

    // Supergroup config: TELEGRAM_CHAT_ID is negative group ID, TELEGRAM_OWNER_ID pins auth to owner user ID
    const forumEnv: Env = { ...PROD, TELEGRAM_CHAT_ID: '-1006019339731', TELEGRAM_OWNER_ID: OWNER_ID };
    const rForumOwner = await worker.fetch(
      new Request(`${SITE}/api/tg/day`, { headers: { authorization: await ownerAuthHeader() } }),
      forumEnv,
    );
    expect(rForumOwner.status).toBe(200);
    const rForumStranger = await worker.fetch(
      new Request(`${SITE}/api/tg/day`, { headers: { authorization: await ownerAuthHeader({ userId: 777777 }) } }),
      forumEnv,
    );
    expect(rForumStranger.status).toBe(403);
  });
});

describe('GET /api/tg/day timeline & week strip (DD-53)', () => {
  it('TMA-3 merges Google Calendar events, unnamed freeBusy, bot busy blocks, and confirmed/pending bookings without duplicates', async () => {
    // Past confirmed call for returning-guest count
    await seedBooking({
      public_id: 'bk-past',
      start_utc: NOW - 10 * DAY,
      end_utc: NOW - 10 * DAY + 30 * 60_000,
      guest_email: 'alex@example.com',
      status: 'confirmed',
      gcal_event_id: 'ev-past',
    });
    // Today confirmed booking (11:00-11:30 host time)
    await seedBooking({
      public_id: 'bk-conf',
      start_utc: hostTimeToMs(TODAY, 11 * 60),
      end_utc: hostTimeToMs(TODAY, 11 * 60 + 30),
      guest_name: 'Alex Chen',
      guest_email: 'alex@example.com',
      status: 'confirmed',
      gcal_event_id: 'ev-conf-1',
      meet_url: 'https://meet.google.com/aaa-bbbb-ccc',
      extra_guests_json: JSON.stringify(['co@example.com']),
    });
    // Today unexpired pending booking (14:00-14:30 host time)
    await seedBooking({
      public_id: 'bk-pend',
      start_utc: hostTimeToMs(TODAY, 14 * 60),
      end_utc: hostTimeToMs(TODAY, 14 * 60 + 30),
      guest_name: 'Minh Nguyen',
      guest_email: 'minh@example.com',
      status: 'pending',
      gcal_event_id: null,
      meet_url: null,
      expires_at: NOW + 6 * HOUR,
    });
    // Already-expired pending booking (must be filtered out)
    await seedBooking({
      public_id: 'bk-exp',
      start_utc: hostTimeToMs(TODAY, 15 * 60),
      end_utc: hostTimeToMs(TODAY, 15 * 60 + 30),
      guest_name: 'Ghost Guest',
      guest_email: 'ghost@example.com',
      status: 'pending',
      gcal_event_id: null,
      meet_url: null,
      expires_at: NOW - 1000,
    });
    // Active bot busy block (13:00-14:00 host time)
    await insertBusyBlock(env.DB, {
      public_id: 'bb-1',
      start_utc: hostTimeToMs(TODAY, 13 * 60),
      end_utc: hostTimeToMs(TODAY, 14 * 60),
      title: 'Deep work',
      recurrence_rule: null,
      recurrence_label: null,
      recurrence_end_utc: hostTimeToMs(TODAY, 14 * 60),
      gcal_event_id: 'mb-bot-ev-1',
      tg_message_id: null,
      dedup_key: 'tma:seed-1',
      created_at: NOW - HOUR,
    });

    // Wednesday date override = off
    const wed = addCalendarDays(TODAY, 2);
    await setDateOff(env.DB, wed, NOW);

    googleHandler = (url) => {
      if (url.startsWith('https://oauth2.googleapis.com/token')) return jsonRes({ access_token: 'tok', expires_in: 3600 });
      if (url.includes('/freeBusy')) {
        return jsonRes({
          calendars: {
            primary: {
              busy: [
                // External named meeting 09:00-10:30
                { start: new Date(hostTimeToMs(TODAY, 9 * 60)).toISOString(), end: new Date(hostTimeToMs(TODAY, 10 * 60 + 30)).toISOString() },
                // Confirmed booking duplicate on primary 11:00-11:30
                { start: new Date(hostTimeToMs(TODAY, 11 * 60)).toISOString(), end: new Date(hostTimeToMs(TODAY, 11 * 60 + 30)).toISOString() },
                // Bot busy duplicate on primary 13:00-14:00
                { start: new Date(hostTimeToMs(TODAY, 13 * 60)).toISOString(), end: new Date(hostTimeToMs(TODAY, 14 * 60)).toISOString() },
                // Tomorrow external busy for week-strip dot
                { start: new Date(hostTimeToMs(addCalendarDays(TODAY, 1), 10 * 60)).toISOString(), end: new Date(hostTimeToMs(addCalendarDays(TODAY, 1), 11 * 60)).toISOString() },
              ],
            },
            'work@example.com': {
              busy: [
                // Unnamed secondary calendar busy 15:30-16:30
                { start: new Date(hostTimeToMs(TODAY, 15 * 60 + 30)).toISOString(), end: new Date(hostTimeToMs(TODAY, 16 * 60 + 30)).toISOString() },
              ],
            },
          },
        });
      }
      if (url.includes('/calendars/primary/events?')) {
        return jsonRes({
          items: [
            {
              id: 'ext-1',
              htmlLink: 'https://www.google.com/calendar/event?eid=ext1',
              summary: 'Product design sync',
              status: 'confirmed',
              start: { dateTime: new Date(hostTimeToMs(TODAY, 9 * 60)).toISOString() },
              end: { dateTime: new Date(hostTimeToMs(TODAY, 10 * 60 + 30)).toISOString() },
            },
            {
              id: 'ev-conf-1', // matches confirmed booking -> must be deduplicated
              summary: 'Alex Chen × Alex · Quick chat',
              status: 'confirmed',
              start: { dateTime: new Date(hostTimeToMs(TODAY, 11 * 60)).toISOString() },
              end: { dateTime: new Date(hostTimeToMs(TODAY, 11 * 60 + 30)).toISOString() },
            },
            {
              id: 'mb-bot-ev-1', // matches bot busy block -> must be deduplicated
              summary: 'Deep work',
              status: 'confirmed',
              start: { dateTime: new Date(hostTimeToMs(TODAY, 13 * 60)).toISOString() },
              end: { dateTime: new Date(hostTimeToMs(TODAY, 14 * 60)).toISOString() },
            },
          ],
        });
      }
      if (url.includes('/calendars/work%40example.com/events?')) {
        return new Response(null, { status: 403 }); // secondary calendar shares free/busy only
      }
      return jsonRes({});
    };

    const res = await worker.fetch(
      new Request(`${SITE}/api/tg/day?date=${TODAY}`, {
        headers: { authorization: await ownerAuthHeader() },
      }),
      PROD,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const data = (await res.json()) as {
      date: string;
      calendarUnavailable: boolean;
      busyBlocks: Array<{ source: string; publicId: string | null; title: string; startMin: number; endMin: number; isUnnamed: boolean; htmlLink: string | null }>;
      bookings: Array<{ publicId: string; status: string; pastConfirmedCount: number; extraGuests: string[] }>;
      freeGaps: Array<{ startMin: number; endMin: number }>;
      weekDays: Array<{ date: string; isOff: boolean; hasBusy: boolean; hasConfirmed: boolean; hasPending: boolean }>;
    };

    expect(data.date).toBe(TODAY);
    expect(data.calendarUnavailable).toBe(false);
    // Bookings: confirmed + unexpired pending (expired bk-exp excluded)
    expect(data.bookings.map((b) => b.publicId)).toEqual(['bk-conf', 'bk-pend']);
    expect(data.bookings[0].pastConfirmedCount).toBe(1);
    expect(data.bookings[0].extraGuests).toEqual(['co@example.com']);

    // Busy blocks: external named + bot busy + unnamed secondary (ZERO duplicates for bk-conf or bb-1!)
    expect(data.busyBlocks.map((b) => ({ source: b.source, title: b.title, startMin: b.startMin, endMin: b.endMin, publicId: b.publicId }))).toEqual([
      { source: 'gcal', title: 'Product design sync', startMin: 9 * 60, endMin: 10 * 60 + 30, publicId: null },
      { source: 'bot', title: 'Deep work', startMin: 13 * 60, endMin: 14 * 60, publicId: 'bb-1' },
      { source: 'gcal', title: 'Busy', startMin: 15 * 60 + 30, endMin: 16 * 60 + 30, publicId: null },
    ]);
    expect(data.busyBlocks[0].htmlLink).toBe('https://www.google.com/calendar/event?eid=ext1');
    expect(data.busyBlocks[2].isUnnamed).toBe(true);

    // Free gaps inside 09:00-17:00 after subtracting 09:00-10:30, 11:00-11:30, 13:00-14:00, 14:00-14:30, 15:30-16:30
    expect(data.freeGaps.map((g) => [g.startMin, g.endMin])).toEqual([
      [10 * 60 + 30, 11 * 60],
      [11 * 60 + 30, 13 * 60],
      [14 * 60 + 30, 15 * 60 + 30],
      [16 * 60 + 30, 17 * 60],
    ]);

    // Week strip (Mon..Sun): Mon has all 3 dots, Tue has busy only, Wed is off
    expect(data.weekDays).toHaveLength(7);
    expect(data.weekDays[0]).toMatchObject({ date: TODAY, hasBusy: true, hasConfirmed: true, hasPending: true, isOff: false });
    expect(data.weekDays[1]).toMatchObject({ date: addCalendarDays(TODAY, 1), hasBusy: true, hasConfirmed: false, hasPending: false });
    expect(data.weekDays[2]).toMatchObject({ date: wed, isOff: true });
  });

  it('TMA-4 fails open when Google freeBusy returns 500, honors custom date_overrides, and validates date bounds', async () => {
    const tue = addCalendarDays(TODAY, 1);
    await setDateHours(env.DB, tue, [{ startMin: 10 * 60, endMin: 12 * 60 }], NOW);
    await seedBooking({
      public_id: 'bk-tue',
      start_utc: hostTimeToMs(tue, 10 * 60),
      end_utc: hostTimeToMs(tue, 10 * 60 + 30),
      status: 'confirmed',
    });

    // Healthy Google Calendar -> custom date_overrides produce custom freeGaps
    const resHealthy = await worker.fetch(
      new Request(`${SITE}/api/tg/day?date=${tue}`, { headers: { authorization: await ownerAuthHeader() } }),
      PROD,
    );
    expect(resHealthy.status).toBe(200);
    const healthyData = (await resHealthy.json()) as {
      calendarUnavailable: boolean;
      openWindows: Array<{ startMin: number; endMin: number }>;
      bookings: Array<{ publicId: string }>;
      freeGaps: Array<{ startMin: number; endMin: number }>;
    };
    expect(healthyData.calendarUnavailable).toBe(false);
    expect(healthyData.openWindows).toEqual([{ startMin: 10 * 60, endMin: 12 * 60 }]);
    expect(healthyData.bookings.map((b) => b.publicId)).toEqual(['bk-tue']);
    expect(healthyData.freeGaps.map((g) => [g.startMin, g.endMin])).toEqual([[10 * 60 + 30, 12 * 60]]);

    // Google freeBusy 500 -> fails open with calendarUnavailable=true and omits freeGaps so availability is never overstated
    googleHandler = (url) => {
      if (url.startsWith('https://oauth2.googleapis.com/token')) return jsonRes({ access_token: 'tok', expires_in: 3600 });
      if (url.includes('/freeBusy')) return new Response('err', { status: 500 });
      return jsonRes({ items: [] });
    };

    const errLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await worker.fetch(
        new Request(`${SITE}/api/tg/day?date=${tue}`, { headers: { authorization: await ownerAuthHeader() } }),
        PROD,
      );
      expect(res.status).toBe(200);
      const data = (await res.json()) as {
        calendarUnavailable: boolean;
        openWindows: Array<{ startMin: number; endMin: number }>;
        bookings: Array<{ publicId: string }>;
        freeGaps: Array<{ startMin: number; endMin: number }>;
      };
      expect(data.calendarUnavailable).toBe(true);
      expect(data.openWindows).toEqual([{ startMin: 10 * 60, endMin: 12 * 60 }]);
      expect(data.bookings.map((b) => b.publicId)).toEqual(['bk-tue']);
      expect(data.freeGaps).toEqual([]);
    } finally {
      errLog.mockRestore();
    }

    // Invalid & out-of-range dates -> 400
    for (const bad of ['2026-02-30', addCalendarDays(TODAY, -10), addCalendarDays(TODAY, 40)]) {
      const r = await worker.fetch(
        new Request(`${SITE}/api/tg/day?date=${bad}`, { headers: { authorization: await ownerAuthHeader() } }),
        PROD,
      );
      expect(r.status, bad).toBe(400);
    }
  });
});

describe('POST /api/tg/busy & DELETE /api/tg/busy/:publicId (DD-53)', () => {
  it('TMA-5 creates one-off & recurring busy blocks, deduplicates idempotencyKey, detects conflict, and reports booking overlaps', async () => {
    const tue = addCalendarDays(TODAY, 1);
    await seedBooking({
      public_id: 'bk-ov',
      start_utc: hostTimeToMs(tue, 14 * 60),
      end_utc: hostTimeToMs(tue, 14 * 60 + 30),
      guest_name: 'Lan',
      status: 'confirmed',
    });

    const auth = await ownerAuthHeader();
    const body = JSON.stringify({
      date: tue,
      startMin: 13 * 60 + 30,
      endMin: 15 * 60,
      title: 'Client workshop',
      repeat: 'once',
      idempotencyKey: 'idem-key-0001',
    });

    const r1 = await worker.fetch(
      new Request(`${SITE}/api/tg/busy`, {
        method: 'POST',
        headers: { authorization: auth, origin: SITE, 'content-type': 'application/json' },
        body,
      }),
      PROD,
    );
    expect(r1.status).toBe(201);
    const d1 = (await r1.json()) as {
      ok: boolean;
      idempotent: boolean;
      block: { publicId: string; title: string; isRecurring: boolean };
      overlaps: Array<{ publicId: string; guestName: string }>;
    };
    expect(d1.ok).toBe(true);
    expect(d1.idempotent).toBe(false);
    expect(d1.block.title).toBe('Client workshop');
    expect(d1.overlaps).toHaveLength(1);
    expect(d1.overlaps[0].guestName).toBe('Lan');

    const googlePostsBefore = calls.filter((c) => c.method === 'POST' && c.url.includes('/events?sendUpdates=none')).length;
    expect(googlePostsBefore).toBe(1);

    // Exact replay with same idempotencyKey -> 200 idempotent, ZERO extra Google insert
    const r2 = await worker.fetch(
      new Request(`${SITE}/api/tg/busy`, {
        method: 'POST',
        headers: { authorization: auth, origin: SITE, 'content-type': 'application/json' },
        body,
      }),
      PROD,
    );
    expect(r2.status).toBe(200);
    const d2 = (await r2.json()) as { idempotent: boolean; block: { publicId: string } };
    expect(d2.idempotent).toBe(true);
    expect(d2.block.publicId).toBe(d1.block.publicId);
    expect(calls.filter((c) => c.method === 'POST' && c.url.includes('/events?sendUpdates=none')).length).toBe(1);

    // Same idempotencyKey with DIFFERENT time -> 409 idempotency_conflict
    const rConflict = await worker.fetch(
      new Request(`${SITE}/api/tg/busy`, {
        method: 'POST',
        headers: { authorization: auth, origin: SITE, 'content-type': 'application/json' },
        body: JSON.stringify({
          date: tue,
          startMin: 15 * 60,
          endMin: 16 * 60,
          title: 'Different',
          repeat: 'once',
          idempotencyKey: 'idem-key-0001',
        }),
      }),
      PROD,
    );
    expect(rConflict.status).toBe(409);

    // Concurrent duplicate POST with same idempotencyKey while first Google insert is in flight -> one 201, one 409 in_flight, one row
    let releaseInsert!: () => void;
    const insertGate = new Promise<void>((resolve) => {
      releaseInsert = resolve;
    });
    const baseHandler = googleHandler;
    let enteredInsert = false;
    googleHandler = async (url, init) => {
      if (url.includes('/events?sendUpdates=none') && init?.method === 'POST' && !enteredInsert) {
        enteredInsert = true;
        await insertGate;
      }
      return baseHandler(url, init);
    };
    const raceBody = JSON.stringify({
      date: tue,
      startMin: 16 * 60,
      endMin: 17 * 60,
      title: 'Race guard',
      repeat: 'once',
      idempotencyKey: 'race-idem-key-01',
    });
    const makeRaceReq = () =>
      worker.fetch(
        new Request(`${SITE}/api/tg/busy`, {
          method: 'POST',
          headers: { authorization: auth, origin: SITE, 'content-type': 'application/json' },
          body: raceBody,
        }),
        PROD,
      );
    const insertsBeforeRace = calls.filter((c) => c.method === 'POST' && c.url.includes('/events?sendUpdates=none')).length;
    const p1 = makeRaceReq();
    // Flush microtasks so p1 reserves the row and pauses on Google insert
    await vi.waitFor(() => expect(enteredInsert).toBe(true));
    const rInFlight = await makeRaceReq();
    expect(rInFlight.status).toBe(409);
    expect((await rInFlight.json() as { error: string }).error).toBe('in_flight');
    releaseInsert();
    const rWinner = await p1;
    expect(rWinner.status).toBe(201);
    googleHandler = baseHandler;
    expect(calls.filter((c) => c.method === 'POST' && c.url.includes('/events?sendUpdates=none')).length).toBe(
      insertsBeforeRace + 1,
    );
    const raceRowCount = await env.DB.prepare("SELECT COUNT(*) AS n FROM busy_blocks WHERE dedup_key = 'tma:race-idem-key-01'").first<{ n: number }>();
    expect(raceRowCount?.n).toBe(1);

    // Recurring weekdays starting on Saturday -> auto-adjusts to Monday
    const sat = addCalendarDays(TODAY, 5); // 2026-12-26 (Sat)
    const rRec = await worker.fetch(
      new Request(`${SITE}/api/tg/busy`, {
        method: 'POST',
        headers: { authorization: auth, origin: SITE, 'content-type': 'application/json' },
        body: JSON.stringify({ date: sat, startMin: 9 * 60, endMin: 10 * 60, repeat: 'wd4' }),
      }),
      PROD,
    );
    expect(rRec.status).toBe(201);
    const dRec = (await rRec.json()) as { adjustedDate: string | null; block: { isRecurring: boolean; recurrenceLabel: string } };
    expect(dRec.adjustedDate).toBe(addCalendarDays(sat, 2)); // Monday
    expect(dRec.block.isRecurring).toBe(true);
    expect(dRec.block.recurrenceLabel).toBe('Weekdays · 4 weeks');
  });

  it('TMA-6 validates POST /api/tg/busy inputs, origin, past times, and recovers cleanly after a Google 500 retry', async () => {
    const auth = await ownerAuthHeader();
    const post = (body: unknown, origin: string = SITE) =>
      worker.fetch(
        new Request(`${SITE}/api/tg/busy`, {
          method: 'POST',
          headers: { authorization: auth, origin, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
        PROD,
      );

    // Cross-origin rejected
    expect((await post({ date: TODAY, startMin: 10 * 60, endMin: 11 * 60 }, 'https://evil.example')).status).toBe(403);
    // Past time on today (NOW is 09:00 host time, 08:00-09:00 already ended)
    expect((await post({ date: TODAY, startMin: 8 * 60, endMin: 9 * 60 })).status).toBe(400);
    // Too short (< 15m)
    expect((await post({ date: TODAY, startMin: 10 * 60, endMin: 10 * 60 + 10 })).status).toBe(400);
    // Title > 120 chars
    expect((await post({ date: TODAY, startMin: 10 * 60, endMin: 11 * 60, title: 'x'.repeat(121) })).status).toBe(400);
    // Unsupported repeat
    expect((await post({ date: TODAY, startMin: 10 * 60, endMin: 11 * 60, repeat: 'yearly' })).status).toBe(400);

    // Google 500 on first try -> 502, lease released -> retry with same idempotencyKey succeeds with 201!
    let failOnce = true;
    const prevHandler = googleHandler;
    googleHandler = (url, init) => {
      if (url.includes('/events?sendUpdates=none') && init?.method === 'POST' && failOnce) {
        failOnce = false;
        return new Response('boom', { status: 500 });
      }
      return prevHandler(url, init);
    };
    const errLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const payload = { date: TODAY, startMin: 14 * 60, endMin: 15 * 60, title: 'Retry block', idempotencyKey: 'retry-key-01' };
      const rFail = await post(payload);
      expect(rFail.status).toBe(502);
      const rOk = await post(payload);
      expect(rOk.status).toBe(201);
      const dOk = (await rOk.json()) as { block: { publicId: string } };
      const row = await busyBlockByPublicId(env.DB, dOk.block.publicId);
      expect(row?.status).toBe('active');
    } finally {
      errLog.mockRestore();
    }
  });

  it('TMA-7 DELETE /api/tg/busy/:publicId atomically removes, is idempotent, releases lease on Google 500, and guards bad URLs', async () => {
    const auth = await ownerAuthHeader();
    await insertBusyBlock(env.DB, {
      public_id: 'del-block-1',
      start_utc: hostTimeToMs(TODAY, 15 * 60),
      end_utc: hostTimeToMs(TODAY, 16 * 60),
      title: 'Errand',
      recurrence_rule: null,
      recurrence_label: null,
      recurrence_end_utc: hostTimeToMs(TODAY, 16 * 60),
      gcal_event_id: 'mb-del-1',
      tg_message_id: 777,
      dedup_key: 'tma:del-1',
      created_at: NOW - 1000,
    });

    // Unauthenticated malformed percent-encoding returns 401 (never 500)
    const rUnauthBad = await worker.fetch(new Request(`${SITE}/api/tg/busy/%E0%A4%A`, { method: 'DELETE' }), PROD);
    expect(rUnauthBad.status).toBe(401);

    // Cross-origin rejected
    const rCross = await worker.fetch(
      new Request(`${SITE}/api/tg/busy/del-block-1`, {
        method: 'DELETE',
        headers: { authorization: auth, origin: 'https://evil.example' },
      }),
      PROD,
    );
    expect(rCross.status).toBe(403);

    // Unknown id -> 404
    const r404 = await worker.fetch(
      new Request(`${SITE}/api/tg/busy/missing-block`, {
        method: 'DELETE',
        headers: { authorization: auth, origin: SITE },
      }),
      PROD,
    );
    expect(r404.status).toBe(404);

    // Google 500 on DELETE -> 502 and lease released back to active
    let failDelete = true;
    const prevHandler = googleHandler;
    googleHandler = (url, init) => {
      if (url.includes('/events/mb-del-1') && init?.method === 'DELETE' && failDelete) {
        failDelete = false;
        return new Response('err', { status: 500 });
      }
      return prevHandler(url, init);
    };
    const errLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const r502 = await worker.fetch(
        new Request(`${SITE}/api/tg/busy/del-block-1`, {
          method: 'DELETE',
          headers: { authorization: auth, origin: SITE },
        }),
        PROD,
      );
      expect(r502.status).toBe(502);
      expect((await busyBlockByPublicId(env.DB, 'del-block-1'))?.status).toBe('active');
    } finally {
      errLog.mockRestore();
    }

    // Retry DELETE succeeds and updates original Telegram busy card
    const rDel = await worker.fetch(
      new Request(`${SITE}/api/tg/busy/del-block-1`, {
        method: 'DELETE',
        headers: { authorization: auth, origin: SITE },
      }),
      PROD,
    );
    expect(rDel.status).toBe(200);
    expect(await rDel.json()).toMatchObject({ ok: true, removed: true, alreadyRemoved: false, publicId: 'del-block-1' });
    expect((await busyBlockByPublicId(env.DB, 'del-block-1'))?.status).toBe('removed');
    const tgEdit = calls.find((c) => c.url.includes('/editMessageText') && c.body?.includes('"message_id":777'));
    expect(tgEdit?.body).toContain('Removed busy block');

    // Second DELETE is strictly idempotent (zero extra Google DELETE)
    const delCallsBefore = calls.filter((c) => c.method === 'DELETE').length;
    const rDelAgain = await worker.fetch(
      new Request(`${SITE}/api/tg/busy/del-block-1`, {
        method: 'DELETE',
        headers: { authorization: auth, origin: SITE },
      }),
      PROD,
    );
    expect(rDelAgain.status).toBe(200);
    expect(await rDelAgain.json()).toMatchObject({ ok: true, removed: true, alreadyRemoved: true });
    expect(calls.filter((c) => c.method === 'DELETE').length).toBe(delCallsBefore);
  });
});

describe('CSP framing, Telegram WebApp buttons & pure layout math (DD-53)', () => {
  it('TMA-8 allows Telegram Web framing only on /tg/calendar without wildcards and keeps /cancel & / strict', () => {
    const tgCsp = assetFrameCsp('/tg/calendar');
    expect(tgCsp).toBe("frame-ancestors 'self' https://web.telegram.org https://webk.telegram.org https://webz.telegram.org");
    expect(tgCsp).not.toContain('*');
    expect(assetFrameCsp('/tg/calendar/')).toBe(tgCsp);
    expect(assetFrameCsp('/cancel')).toBe("frame-ancestors 'none'");
    expect(assetFrameCsp('/')).toBe("frame-ancestors 'self' https://example.com");
  });

  it('TMA-9 attaches HTTPS-only WebApp Timeline button only for private chats (not negative group IDs) on both Control Hub and /busy Step 1', () => {
    expect(timelineWebAppUrl('https://book.example.com/')).toBe('https://book.example.com/tg/calendar');
    expect(timelineWebAppUrl('http://localhost:8787')).toBeNull();
    expect(timelineWebAppUrl(undefined)).toBeNull();

    expect(timelineWebAppUrlForChat({ SITE_URL: SITE, TELEGRAM_CHAT_ID: '424242' })).toBe(`${SITE}/tg/calendar`);
    expect(timelineWebAppUrlForChat({ SITE_URL: SITE, TELEGRAM_CHAT_ID: '-1006019339731' })).toBeNull();
    expect(timelineWebAppUrlForChat({ SITE_URL: SITE, TELEGRAM_CHAT_ID: '' })).toBeNull();
    expect(timelineWebAppUrlForChat({ SITE_URL: 'http://localhost:8787', TELEGRAM_CHAT_ID: '424242' })).toBeNull();

    const hubWithApp = statusHubKeyboard(false, undefined, 'https://book.example.com/tg/calendar').inline_keyboard;
    expect(hubWithApp[0]).toEqual([{ text: '📅 Open visual timeline', web_app: { url: 'https://book.example.com/tg/calendar' } }]);
    expect(hubWithApp[0][0].text.length).toBeLessThanOrEqual(34);

    const hubNoApp = statusHubKeyboard(false, undefined, null).inline_keyboard;
    expect(hubNoApp[0][0]).toHaveProperty('callback_data', 'hub:up');

    const busyWithApp = busyDatePickerMessage(TODAY, 0, 2, 'op1234', 'https://book.example.com/tg/calendar').reply_markup.inline_keyboard;
    expect(busyWithApp[0]).toEqual([{ text: '📅 Open visual timeline', web_app: { url: 'https://book.example.com/tg/calendar' } }]);
    expect(busyWithApp[0][0].text.length).toBeLessThanOrEqual(34);
  });

  it('TMA-10 pure timeline layout math packs overlapping clusters side-by-side and formats hours cleanly', () => {
    expect(fmtMin(9 * 60 + 30)).toBe('09:30');
    expect(fmtMin(24 * 60)).toBe('24:00');
    expect(fmtDurationMin(30)).toBe('30m');
    expect(fmtDurationMin(90)).toBe('1h 30m');

    // Default 07:00-20:00, expands for early/late timed events, ignores all-day
    expect(computeTimelineHours([{ startMin: 0, endMin: 1440, isAllDay: true }], [{ startMin: 540, endMin: 1020 }])).toEqual({
      startHour: 7,
      endHour: 20,
    });
    expect(computeTimelineHours([{ startMin: 5 * 60 + 30, endMin: 21 * 60 + 15 }], [])).toEqual({
      startHour: 5,
      endHour: 22,
    });

    // Overlap cluster packing: A (09:00-11:00) & B (10:00-11:30) collide -> 2 cols; C (13:00-14:00) stays full width (1 col)
    const packed = packOverlappingSpans([
      { id: 'a', startMin: 540, endMin: 660 },
      { id: 'b', startMin: 600, endMin: 690 },
      { id: 'c', startMin: 780, endMin: 840 },
    ]);
    const byId = Object.fromEntries(packed.map((p) => [p.item.id, p]));
    expect(byId.a).toMatchObject({ column: 0, columnCount: 2 });
    expect(byId.b).toMatchObject({ column: 1, columnCount: 2 });
    expect(byId.c).toMatchObject({ column: 0, columnCount: 1 });

    // Default create range prefers first free gap capped at 1h
    expect(
      defaultCreateRange({
        date: TODAY,
        today: TODAY,
        nowHostMin: 9 * 60,
        freeGaps: [{ startMin: 10 * 60 + 30, endMin: 13 * 60 }],
        openWindows: [{ startMin: 9 * 60, endMin: 17 * 60 }],
      }),
    ).toEqual({ startMin: 10 * 60 + 30, endMin: 11 * 60 + 30 });

    expect(
      findMinuteOverlaps(600, 660, [
        { startMin: 540, endMin: 600 }, // touching only -> no overlap
        { startMin: 630, endMin: 690 }, // overlaps
      ]),
    ).toHaveLength(1);

    // Exact gap boundaries (e.g., after a 45-min call) are preserved without widening into neighbors
    expect(clampCreateRange(9 * 60 + 45, 11 * 60)).toEqual({ startMin: 9 * 60 + 45, endMin: 11 * 60 });
    expect(clampCreateRange(10 * 60 + 15, 10 * 60 + 20)).toEqual({ startMin: 10 * 60 + 15, endMin: 10 * 60 + 30 });
  });
});

describe('POST /api/tg/bookings/:publicId/approve & /decline (DD-54)', () => {
  it('TMA-11 approves a pending booking directly from Mini App, embeds manage links, creates Meet, and syncs original Telegram card', async () => {
    const pubId = 'pend-approve-1';
    const tok = await manageToken(PROD.MANAGE_TOKEN_SECRET!, pubId);
    const hash = await sha256Hex(tok);
    await seedBooking({
      public_id: pubId,
      start_utc: hostTimeToMs(TODAY, 14 * 60),
      end_utc: hostTimeToMs(TODAY, 14 * 60 + 30),
      guest_name: 'Minh Tran',
      guest_email: 'minh@example.com',
      status: 'pending',
      gcal_event_id: null,
      meet_url: null,
      tg_message_id: 888,
      cancel_token_hash: hash,
      reschedule_count: 1,
    });

    const auth = await ownerAuthHeader();
    const res = await worker.fetch(
      new Request(`${SITE}/api/tg/bookings/${pubId}/approve`, {
        method: 'POST',
        headers: { authorization: auth, origin: SITE, 'content-type': 'application/json' },
        body: JSON.stringify({ expectedRescheduleCount: 1 }),
      }),
      PROD,
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      ok: boolean;
      status: string;
      booking: { publicId: string; meetUrl: string | null; status: string };
    };
    expect(data).toMatchObject({
      ok: true,
      status: 'confirmed',
      booking: { publicId: pubId, status: 'confirmed', meetUrl: 'https://meet.google.com/new-meet-xyz' },
    });

    const row = await bookingByPublicId(env.DB, pubId);
    expect(row?.status).toBe('confirmed');
    expect(row?.gcal_event_id).toBe('gcal-meet-ev-1');
    expect(row?.meet_url).toBe('https://meet.google.com/new-meet-xyz');

    // Google event insert included Reschedule/Cancel links for matching HMAC token
    const gcalPost = calls.find((c) => c.method === 'POST' && c.url.includes('conferenceDataVersion=1'));
    expect(gcalPost?.body).toContain(`/reschedule?id=${pubId}`);
    expect(gcalPost?.body).toContain(`/cancel?id=${pubId}`);

    // Original Telegram request card was edited in place to confirmed
    const tgEdit = calls.find((c) => c.url.includes('/editMessageText') && c.body?.includes('"message_id":888'));
    expect(tgEdit?.body).toContain('Approved');
  });

  it('TMA-12 handles approve conflict, stale revision, Google 500, already-decided, auth/origin guards, and concurrent double-approve', async () => {
    const pubId = 'pend-edge-1';
    await seedBooking({
      public_id: pubId,
      start_utc: hostTimeToMs(TODAY, 15 * 60),
      end_utc: hostTimeToMs(TODAY, 15 * 60 + 30),
      status: 'pending',
      gcal_event_id: null,
      meet_url: null,
      reschedule_count: 2,
    });
    const auth = await ownerAuthHeader();
    const postApprove = (id: string, body?: unknown, origin: string = SITE) =>
      worker.fetch(
        new Request(`${SITE}/api/tg/bookings/${id}/approve`, {
          method: 'POST',
          headers: { authorization: auth, origin, 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
        PROD,
      );

    // Unauthenticated & cross-origin rejected
    expect((await worker.fetch(new Request(`${SITE}/api/tg/bookings/${pubId}/approve`, { method: 'POST' }), PROD)).status).toBe(401);
    expect((await postApprove(pubId, {}, 'https://evil.example')).status).toBe(403);
    expect((await postApprove('missing-id', {})).status).toBe(404);

    // Stale reschedule revision -> 409 stale_revision, row stays pending & claim released
    const rStale = await postApprove(pubId, { expectedRescheduleCount: 1 });
    expect(rStale.status).toBe(409);
    expect((await rStale.json() as { error: string }).error).toBe('stale_revision');
    expect((await bookingByPublicId(env.DB, pubId))?.decided_at).toBeNull();

    // Live Google Calendar freeBusy conflict -> 409 slot_conflict, zero createEvent
    const baseHandler = googleHandler;
    googleHandler = (url, init) => {
      if (url.includes('/freeBusy')) {
        return jsonRes({
          calendars: {
            primary: {
              busy: [
                {
                  start: new Date(hostTimeToMs(TODAY, 15 * 60)).toISOString(),
                  end: new Date(hostTimeToMs(TODAY, 15 * 60 + 30)).toISOString(),
                },
              ],
            },
            'work@example.com': { busy: [] },
          },
        });
      }
      return baseHandler(url, init);
    };
    const rConf = await postApprove(pubId, { expectedRescheduleCount: 2 });
    expect(rConf.status).toBe(409);
    expect((await rConf.json() as { error: string }).error).toBe('slot_conflict');
    expect(calls.filter((c) => c.url.includes('conferenceDataVersion=1'))).toHaveLength(0);
    expect((await bookingByPublicId(env.DB, pubId))?.status).toBe('pending');
    expect((await bookingByPublicId(env.DB, pubId))?.decided_at).toBeNull();

    // Google events.insert 500 -> 502 google_error, claim released
    googleHandler = (url, init) => {
      if (url.includes('conferenceDataVersion=1')) return new Response('err', { status: 500 });
      return baseHandler(url, init);
    };
    const errLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const r502 = await postApprove(pubId, { expectedRescheduleCount: 2 });
      expect(r502.status).toBe(502);
      expect((await bookingByPublicId(env.DB, pubId))?.status).toBe('pending');
      expect((await bookingByPublicId(env.DB, pubId))?.decided_at).toBeNull();
    } finally {
      errLog.mockRestore();
    }

    // Concurrent double-approve -> one 200 confirmed, one 409 in_flight, exactly ONE Google event created
    let releaseCreate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    let enteredCreate = false;
    googleHandler = async (url, init) => {
      if (url.includes('conferenceDataVersion=1') && !enteredCreate) {
        enteredCreate = true;
        await gate;
      }
      return baseHandler(url, init);
    };
    const createsBefore = calls.filter((c) => c.url.includes('conferenceDataVersion=1')).length;
    const p1 = postApprove(pubId, { expectedRescheduleCount: 2 });
    await vi.waitFor(() => expect(enteredCreate).toBe(true));
    const rRace = await postApprove(pubId, { expectedRescheduleCount: 2 });
    expect(rRace.status).toBe(409);
    expect((await rRace.json() as { error: string }).error).toBe('in_flight');
    releaseCreate();
    const rWin = await p1;
    expect(rWin.status).toBe(200);
    googleHandler = baseHandler;
    expect(calls.filter((c) => c.url.includes('conferenceDataVersion=1')).length).toBe(createsBefore + 1);

    // Subsequent approve on already-confirmed booking -> 409 already_decided
    const rAgain = await postApprove(pubId, { expectedRescheduleCount: 2 });
    expect(rAgain.status).toBe(409);
    expect(await rAgain.json()).toMatchObject({ error: 'already_decided', status: 'confirmed' });
  });

  it('TMA-13 declines pending bookings with & without note, enforces 1000-char limit, handles MailError & stale rev, and syncs Telegram card', async () => {
    const pubId = 'pend-decline-1';
    await seedBooking({
      public_id: pubId,
      start_utc: hostTimeToMs(TODAY, 16 * 60),
      end_utc: hostTimeToMs(TODAY, 16 * 60 + 30),
      guest_name: 'Hoa Le',
      guest_email: 'hoa@example.com',
      status: 'pending',
      gcal_event_id: null,
      meet_url: null,
      tg_message_id: 999,
      reschedule_count: 0,
    });
    const auth = await ownerAuthHeader();
    const postDecline = (id: string, body?: unknown, origin: string = SITE) =>
      worker.fetch(
        new Request(`${SITE}/api/tg/bookings/${id}/decline`, {
          method: 'POST',
          headers: { authorization: auth, origin, 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
        PROD,
      );

    // Unauthenticated bad percent-encoding returns 401 (never 500)
    expect((await worker.fetch(new Request(`${SITE}/api/tg/bookings/%E0%A4%A/decline`, { method: 'POST' }), PROD)).status).toBe(401);

    // Note > 1000 chars -> 400 invalid_note, zero emails sent
    const rTooLong = await postDecline(pubId, { note: 'a'.repeat(1001) });
    expect(rTooLong.status).toBe(400);
    expect(calls.filter((c) => c.url.includes('api.resend.com'))).toHaveLength(0);

    // Stale revision -> 409 stale_revision, zero emails sent
    const rStale = await postDecline(pubId, { note: 'Sorry!', expectedRescheduleCount: 5 });
    expect(rStale.status).toBe(409);
    expect((await rStale.json() as { error: string }).error).toBe('stale_revision');
    expect(calls.filter((c) => c.url.includes('api.resend.com'))).toHaveLength(0);

    // Resend 500 (persistent across mail.ts retry) -> 502 mail_error, row stays pending, claim released
    const baseHandler = googleHandler;
    let failMail = true;
    googleHandler = (url, init) => {
      if (url.startsWith('https://api.resend.com/emails') && failMail) {
        return new Response('err', { status: 500 });
      }
      return baseHandler(url, init);
    };
    const errLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const r502 = await postDecline(pubId, { note: 'Travelling next week', expectedRescheduleCount: 0 });
      expect(r502.status).toBe(502);
      expect((await bookingByPublicId(env.DB, pubId))?.status).toBe('pending');
      expect((await bookingByPublicId(env.DB, pubId))?.decided_at).toBeNull();
    } finally {
      failMail = false;
      errLog.mockRestore();
    }

    // Retry succeeds -> email sent with note, D1 declined, Telegram card updated
    const rOk = await postDecline(pubId, { note: 'Travelling next week', expectedRescheduleCount: 0 });
    expect(rOk.status).toBe(200);
    expect(await rOk.json()).toMatchObject({
      ok: true,
      status: 'declined',
      booking: { publicId: pubId, status: 'declined', declineNote: 'Travelling next week' },
    });
    const row = await bookingByPublicId(env.DB, pubId);
    expect(row?.status).toBe('declined');
    expect(row?.decline_note).toBe('Travelling next week');
    const mailCall = calls.filter((c) => c.url.includes('api.resend.com')).at(-1);
    expect(mailCall?.body).toContain('Travelling next week');
    const tgEdit = calls.find((c) => c.url.includes('/editMessageText') && c.body?.includes('"message_id":999'));
    expect(tgEdit?.body).toContain('Declined');

    // Second decline on a different pending booking with empty body (no note) succeeds cleanly
    const pub2 = 'pend-decline-2';
    await seedBooking({
      public_id: pub2,
      start_utc: hostTimeToMs(TODAY, 16 * 60 + 30),
      end_utc: hostTimeToMs(TODAY, 17 * 60),
      status: 'pending',
      gcal_event_id: null,
      meet_url: null,
    });
    const rNoNote = await postDecline(pub2);
    expect(rNoNote.status).toBe(200);
    expect((await bookingByPublicId(env.DB, pub2))?.decline_note).toBeNull();
  });

  it('TMA-14 supports DEV_MODE localhost approve & decline with zero outbound network calls', async () => {
    await seedBooking({
      public_id: 'dev-pend-1',
      start_utc: hostTimeToMs(TODAY, 14 * 60),
      end_utc: hostTimeToMs(TODAY, 14 * 60 + 30),
      status: 'pending',
      gcal_event_id: null,
      meet_url: null,
    });
    await seedBooking({
      public_id: 'dev-pend-2',
      start_utc: hostTimeToMs(TODAY, 15 * 60),
      end_utc: hostTimeToMs(TODAY, 15 * 60 + 30),
      status: 'pending',
      gcal_event_id: null,
      meet_url: null,
    });

    const rApp = await worker.fetch(
      new Request('http://localhost:8787/api/tg/bookings/dev-pend-1/approve', {
        method: 'POST',
        headers: { origin: 'http://localhost:8787', 'content-type': 'application/json' },
        body: '{}',
      }),
      DEV_ENV,
    );
    expect(rApp.status).toBe(200);
    expect((await bookingByPublicId(env.DB, 'dev-pend-1'))?.status).toBe('confirmed');

    const rDec = await worker.fetch(
      new Request('http://localhost:8787/api/tg/bookings/dev-pend-2/decline', {
        method: 'POST',
        headers: { origin: 'http://localhost:8787', 'content-type': 'application/json' },
        body: JSON.stringify({ note: 'Local test' }),
      }),
      DEV_ENV,
    );
    expect(rDec.status).toBe(200);
    expect((await bookingByPublicId(env.DB, 'dev-pend-2'))?.status).toBe('declined');
    expect(calls).toHaveLength(0);
  });
});
