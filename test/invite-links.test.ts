// Single-use / VIP invite links, Telegram /link & /links + Revoke, atomic db.batch consume,
// VIP auto-approve with Google fallback & D1 compensation, 90-day invite retention, CSP frame-ancestors headers,
// /invite pure helpers, /done confirmed view, and ?embed=1 mode.
import { applyD1Migrations, createScheduledController } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import headersFile from '../public/_headers?raw';
import { bookingBody, doneSummary, doneView, outcomeFor, parseDoneSummary } from '../src/client/booking-form-rules';
import { formatDoneCopyText } from '../src/client/done-page';
import { inviteCopyFor, inviteInactiveMessage, parseInviteCode, parseInviteMeta } from '../src/client/invite-page';
import { inviteSlotsQuery } from '../src/client/slot-time-formatting';
import { HOST_TIME_ZONE, INVITE_DEFAULT_TTL_MS, RETENTION_MS } from '../src/data/meet';
import baseSource from '../src/layouts/Base.astro?raw';
import bookSource from '../src/pages/book/[type].astro?raw';
import doneSource from '../src/pages/done.astro?raw';
import indexSource from '../src/pages/index.astro?raw';
import inviteSource from '../src/pages/invite.astro?raw';
import { createInviteLink, inviteLinkByCode } from '../src/worker/lib/db';
import type { Env } from '../src/worker/lib/env';
import { manageToken } from '../src/worker/lib/security';
import { setDateHours, setDateOff, setNoticeHours } from '../src/worker/lib/settings';
import { formatInZone, hostTimeToMs } from '../src/worker/lib/time';
import { parseLinkArg } from '../src/worker/routes/telegram';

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
const EVENTS_URL = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const RESEND_URL = 'https://api.resend.com/emails';
const TOPIC = 'Slow travel, indie products and books worth rereading';

const PROD: Env = {
  ...env,
  DEV_MODE: undefined,
  SITE_URL: SITE,
  HOST_NAME: 'Alex Rivera',
  MAIL_FROM: 'hi@example.com',
  IP_SALT: 'test-salt',
  MANAGE_TOKEN_SECRET: 'test-manage-secret-32-bytes-minimum-ok',
  TURNSTILE_SECRET: 'test-turnstile',
  GOOGLE_CLIENT_ID: 'test-client',
  GOOGLE_CLIENT_SECRET: 'test-secret',
  GOOGLE_REFRESH_TOKEN: 'test-refresh',
  GOOGLE_CALENDAR_IDS: 'primary',
  RESEND_API_KEY: 're_test_key',
  TELEGRAM_BOT_TOKEN: BOT,
  TELEGRAM_CHAT_ID: String(OWNER),
  TELEGRAM_WEBHOOK_SECRET: SECRET,
};

const DEV: Env = {
  ...PROD,
  DEV_MODE: '1',
  TELEGRAM_BOT_TOKEN: undefined,
  RESEND_API_KEY: undefined,
};

const day = (n: number) => formatInZone(NOW + n * DAY, HOST_TIME_ZONE).slice(0, 10);
const at = (date: string, hhmm: string) => hostTimeToMs(date, Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3)));
const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');
const D = day(8); // 2027-01-12, clear of fake-busy blocks

let worker: Worker;
let fetches: Array<{ method: string; url: string; body: string }>;
let freeBusy: () => Response | Promise<Response>;
let createEventResponse: () => Response | Promise<Response>;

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

const botCalls = (): Array<Json & { method: string }> =>
  fetches
    .filter((f) => f.url.startsWith(BOT_API))
    .map((f): Json & { method: string } => ({ method: f.url.slice(BOT_API.length), ...(JSON.parse(f.body) as Json) }));

async function hook(update: object, envOverride: Env = PROD, secret: string | null = SECRET) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (secret !== null) headers['x-telegram-bot-api-secret-token'] = secret;
  const res = await worker.fetch(
    new Request(`${envOverride.DEV_MODE === '1' ? LOCAL : SITE}/api/telegram`, {
      method: 'POST',
      headers,
      body: JSON.stringify(update),
    }),
    envOverride,
  );
  return { status: res.status, body: (await res.json()) as Json };
}

const ownerMsg = (text: string, messageId = 101, replyTo?: number) => ({
  message: {
    message_id: messageId,
    from: { id: OWNER },
    chat: { id: OWNER },
    text,
    ...(replyTo !== undefined ? { reply_to_message: { message_id: replyTo } } : {}),
  },
});

const ownerPress = (data: string, messageId = 202) => ({
  callback_query: {
    id: 'cb-1',
    from: { id: OWNER },
    data,
    message: { message_id: messageId, chat: { id: OWNER } },
  },
});

function bookingPayload(overrides: Record<string, unknown> = {}) {
  return {
    type: 30,
    start: iso(at(D, '10:00')),
    name: 'Ana Lee',
    email: 'ana@example.com',
    language: 'en',
    topic: TOPIC,
    tz: 'Europe/Paris',
    token: 'test-turnstile',
    website: '',
    elapsed: 5000,
    ...overrides,
  };
}

async function postBooking(body: Record<string, unknown>, envOverride: Env = PROD, ip = '203.0.113.10') {
  const base = envOverride.DEV_MODE === '1' ? LOCAL : SITE;
  const res = await worker.fetch(
    new Request(`${base}/api/bookings`, {
      method: 'POST',
      headers: { origin: base, 'content-type': 'application/json', 'cf-connecting-ip': ip },
      body: JSON.stringify(body),
    }),
    envOverride,
  );
  return { status: res.status, body: (await res.json()) as Json };
}

async function getJson(path: string, envOverride: Env = PROD) {
  const base = envOverride.DEV_MODE === '1' ? LOCAL : SITE;
  const res = await worker.fetch(new Request(`${base}${path}`), envOverride);
  return { status: res.status, headers: res.headers, body: (await res.json()) as Json };
}

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM bookings'),
    env.DB.prepare('DELETE FROM invite_links'),
    env.DB.prepare('DELETE FROM dev_outbox'),
    env.DB.prepare('DELETE FROM settings'),
    env.DB.prepare('DELETE FROM date_overrides'),
  ]);
  fetches = [];
  freeBusy = () => busyAnswer([]);
  createEventResponse = () =>
    Response.json({ id: 'gcal-vip-1', hangoutLink: 'https://meet.google.com/vip-abcd-efg' });

  vi.stubGlobal('fetch', async (resource: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(resource, init);
    const body =
      req.method === 'GET' || req.method === 'DELETE' || req.url === TOKEN_URL || req.url === SITEVERIFY_URL
        ? ''
        : await req.text();
    fetches.push({ method: req.method, url: req.url, body });
    if (req.url === TOKEN_URL) return Response.json({ access_token: 'test-access', expires_in: 3600 });
    if (req.url === FREEBUSY_URL) return freeBusy();
    if (req.url.startsWith(`${EVENTS_URL}?`) && req.method === 'POST') return createEventResponse();
    if (req.url.startsWith(`${EVENTS_URL}/`) && req.method === 'DELETE') return new Response(null, { status: 204 });
    if (req.url.startsWith(`${EVENTS_URL}/`) && req.method === 'PATCH') return Response.json({ id: 'gcal-vip-1' });
    if (req.url === SITEVERIFY_URL) return Response.json({ success: true });
    if (req.url === RESEND_URL) return Response.json({ id: 'email-1' });
    if (req.url.startsWith(BOT_API)) {
      return Response.json({
        ok: true,
        result: req.url.endsWith('/sendMessage') ? { message_id: 900 + fetches.length } : true,
      });
    }
    throw new Error(`unexpected fetch ${req.method} ${req.url}`);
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

describe('Telegram /link, /links and Revoke callback (IL1–IL6)', () => {
  it('IL1 /link <15|30|45|60> creates a single-use manual link (16-byte base64url, 14-day TTL) and returns /invite?code=', async () => {
    for (const mins of [15, 30, 45, 60] as const) {
      fetches = [];
      const r = await hook(ownerMsg(`/link ${mins}`));
      expect(r.status).toBe(200);
      const sent = botCalls().find((c) => c.method === 'sendMessage');
      expect(sent?.text).toContain(`${SITE}/invite?code=`);
      const code = /\/invite\?code=([A-Za-z0-9_-]+)/.exec(String(sent?.text))?.[1];
      expect(code).toMatch(/^[A-Za-z0-9_-]{22}$/); // 16 random bytes base64url = 22 chars
      const row = await inviteLinkByCode(env.DB, code!);
      expect(row).toMatchObject({
        type: mins,
        auto_approve: 0,
        ignore_notice: 0,
        max_uses: 1,
        uses_count: 0,
        created_at: NOW,
        expires_at: NOW + INVITE_DEFAULT_TTL_MS,
        revoked_at: null,
      });
    }
  });

  it('IL2 /link 60 vip sets auto_approve=1, ignore_notice=1, label="VIP chat" and accepts case-insensitive VIP + @bot suffix', async () => {
    const r = await hook(ownerMsg('/link@mybookingbot 60 VIP'));
    expect(r.status).toBe(200);
    const sent = botCalls().find((c) => c.method === 'sendMessage');
    expect(String(sent?.text)).toContain('VIP link');
    expect(String(sent?.text)).toContain('Auto-approve: Yes');
    const code = /\/invite\?code=([A-Za-z0-9_-]+)/.exec(String(sent?.text))?.[1];
    expect(code).toBeTruthy();
    const row = await inviteLinkByCode(env.DB, code!);
    expect(row).toMatchObject({
      type: 60,
      label: 'VIP chat',
      auto_approve: 1,
      ignore_notice: 1,
      max_uses: 1,
      uses_count: 0,
    });
  });

  it('IL3 /link opens interactive picker with no args, rejects bad args with usage hint, and creates no rows; reply with /link goes to decline path', async () => {
    expect(parseLinkArg(undefined).ok).toBe(false);
    expect(parseLinkArg('20').ok).toBe(false);
    expect(parseLinkArg('30 nope').ok).toBe(false);
    expect(parseLinkArg('60 vip extra').ok).toBe(false);

    // No-arg /link opens the 1-tap inline type picker without creating any link.
    fetches = [];
    await hook(ownerMsg('/link'));
    const picker = botCalls().find((c) => c.method === 'sendMessage');
    expect(String(picker?.text)).toContain('Pick an invite link type');
    expect((picker?.reply_markup as { inline_keyboard: unknown[][] }).inline_keyboard).toHaveLength(2);

    for (const bad of ['/link 20', '/link 30 nope', '/link 60 vip extra']) {
      fetches = [];
      await hook(ownerMsg(bad));
      const sent = botCalls().find((c) => c.method === 'sendMessage');
      expect(String(sent?.text)).toContain('/link <15|30|45|60> [vip]');
    }
    const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM invite_links').first<{ n: number }>();
    expect(count?.n).toBe(0);

    // Reply containing /link must NOT create an invite link (declines or hints unknown request).
    fetches = [];
    await hook(ownerMsg('/link 30', 105, 999));
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM invite_links').first<{ n: number }>())?.n).toBe(0);
    expect(String(botCalls()[0]?.text)).toContain('Reply directly to a request message');
  });

  it('IL4 /links lists only active links with inline rev:<code> Revoke buttons (omits expired, revoked, used)', async () => {
    // Empty state first
    await hook(ownerMsg('/links'));
    expect(String(botCalls()[0]?.text)).toContain('No active invite links');

    await createInviteLink(env.DB, {
      code: 'active30code1234567890',
      type: 30,
      label: 'Quick chat',
      autoApprove: false,
      ignoreNotice: false,
      createdAt: NOW - HOUR,
      expiresAt: NOW + 10 * DAY,
    });
    await createInviteLink(env.DB, {
      code: 'active60vip12345678901',
      type: 60,
      label: 'VIP chat',
      autoApprove: true,
      ignoreNotice: true,
      createdAt: NOW,
      expiresAt: NOW + 14 * DAY,
    });
    await createInviteLink(env.DB, {
      code: 'expiredcode12345678901',
      type: 30,
      label: 'Expired',
      autoApprove: false,
      ignoreNotice: false,
      createdAt: NOW - 20 * DAY,
      expiresAt: NOW - 1000,
    });
    await env.DB.prepare(
      `INSERT INTO invite_links (code, type, label, auto_approve, ignore_notice, max_uses, uses_count, expires_at, created_at, revoked_at)
       VALUES ('usedcode12345678901234', 30, 'Used', 0, 0, 1, 1, ?1, ?2, NULL),
              ('revokedcode12345678901', 30, 'Revoked', 0, 0, 1, 0, ?1, ?2, ?2)`,
    )
      .bind(NOW + 10 * DAY, NOW - HOUR)
      .run();

    fetches = [];
    await hook(ownerMsg('/links'));
    const sent = botCalls().find((c) => c.method === 'sendMessage');
    const text = String(sent?.text);
    expect(text).toContain('Active invite links (2):');
    expect(text).toContain('active60vip12345678901');
    expect(text).toContain('active30code1234567890');
    expect(text).not.toContain('expiredcode12345678901');
    expect(text).not.toContain('usedcode12345678901234');
    expect(text).not.toContain('revokedcode12345678901');

    const kb = (sent?.reply_markup as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> }).inline_keyboard;
    expect(kb.map((row) => row[0].callback_data)).toEqual([
      'rev:active60vip12345678901',
      'rev:active30code1234567890',
    ]);
  });

  it('IL5 pressing Revoke callback revokes atomically, redraws /links message, and second press says Already revoked', async () => {
    await createInviteLink(env.DB, {
      code: 'revokeme12345678901234',
      type: 30,
      label: 'Quick chat',
      autoApprove: false,
      ignoreNotice: false,
      createdAt: NOW,
      expiresAt: NOW + 14 * DAY,
    });
    await createInviteLink(env.DB, {
      code: 'keepme1234567890123456',
      type: 60,
      label: 'VIP chat',
      autoApprove: true,
      ignoreNotice: true,
      createdAt: NOW,
      expiresAt: NOW + 14 * DAY,
    });

    await hook(ownerPress('rev:revokeme12345678901234', 555));
    const row = await inviteLinkByCode(env.DB, 'revokeme12345678901234');
    expect(row?.revoked_at).toBe(NOW);
    const edited = botCalls().find((c) => c.method === 'editMessageText');
    expect(edited?.message_id).toBe(555);
    expect(String(edited?.text)).not.toContain('revokeme12345678901234');
    expect(String(edited?.text)).toContain('keepme1234567890123456');
    const answer = botCalls().find((c) => c.method === 'answerCallbackQuery');
    expect(answer?.text).toBe('Link revoked');

    // Second click on same button is idempotent
    fetches = [];
    await hook(ownerPress('rev:revokeme12345678901234', 555));
    expect(botCalls().find((c) => c.method === 'answerCallbackQuery')?.text).toBe('Already revoked');

    // Unknown code answered silently without editing
    fetches = [];
    await hook(ownerPress('rev:doesnotexist1234567890', 555));
    expect(botCalls().find((c) => c.method === 'editMessageText')).toBeUndefined();
    expect(botCalls().find((c) => c.method === 'answerCallbackQuery')?.text).toBeUndefined();
  });

  it('IL6 non-owner chat or invalid webhook secret cannot create or revoke invite links', async () => {
    expect((await hook(ownerMsg('/link 30'), PROD, 'wrong-secret')).status).toBe(403);
    const stranger = { message: { message_id: 1, from: { id: 999999 }, chat: { id: 999999 }, text: '/link 60 vip' } };
    expect((await hook(stranger)).status).toBe(200);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM invite_links').first<{ n: number }>())?.n).toBe(0);
    expect(botCalls()).toEqual([]);
  });
});

describe('GET /api/invite and GET /api/slots?invite= (IL7–IL12)', () => {
  it('IL7 GET /api/invite returns safe metadata for valid link (no internal fields leaked) and 404 for missing/unknown', async () => {
    await createInviteLink(env.DB, {
      code: 'vipmeta123456789012345',
      type: 60,
      label: 'VIP chat',
      autoApprove: true,
      ignoreNotice: true,
      customWindowsJson: '[[1080,1260]]',
      createdAt: NOW,
      expiresAt: NOW + 14 * DAY,
    });
    const ok = await getJson('/api/invite?code=vipmeta123456789012345');
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('no-store');
    expect(ok.body).toEqual({
      type: 60,
      label: 'VIP chat',
      autoApprove: true,
      ignoreNotice: true,
      expiresAt: iso(NOW + 14 * DAY),
    });
    expect(ok.body).not.toHaveProperty('id');
    expect(ok.body).not.toHaveProperty('uses_count');
    expect(ok.body).not.toHaveProperty('custom_windows_json');

    expect((await getJson('/api/invite')).status).toBe(404);
    expect((await getJson('/api/invite?code=unknown123456789012345')).status).toBe(404);
    expect((await getJson('/api/invite?code=bad/chars!')).status).toBe(404);
  });

  it('IL8 GET /api/invite returns 410 for revoked, expired, and already-used links', async () => {
    await env.DB.prepare(
      `INSERT INTO invite_links (code, type, label, auto_approve, ignore_notice, max_uses, uses_count, expires_at, created_at, revoked_at)
       VALUES ('revoked123456789012345', 30, 'Quick chat', 0, 0, 1, 0, ?1, ?2, ?2),
              ('expired123456789012345', 30, 'Quick chat', 0, 0, 1, 0, ?3, ?2, NULL),
              ('usedup1234567890123456', 30, 'Quick chat', 0, 0, 1, 1, ?1, ?2, NULL)`,
    )
      .bind(NOW + DAY, NOW - HOUR, NOW)
      .run();

    const r1 = await getJson('/api/invite?code=revoked123456789012345');
    expect(r1.status).toBe(410);
    expect(r1.body.error).toBe('link_revoked');

    const r2 = await getJson('/api/invite?code=expired123456789012345');
    expect(r2.status).toBe(410);
    expect(r2.body.error).toBe('link_expired');

    const r3 = await getJson('/api/invite?code=usedup1234567890123456');
    expect(r3.status).toBe(410);
    expect(r3.body.error).toBe('link_used');
  });

  it('IL9 GET /api/slots?invite= computes 15-min and 45-min slots while public GET /api/slots?type=15|45 stays 400', async () => {
    await createInviteLink(env.DB, {
      code: 'call15code123456789012',
      type: 15,
      label: 'Quick intro',
      autoApprove: false,
      ignoreNotice: false,
      createdAt: NOW,
      expiresAt: NOW + 14 * DAY,
    });
    await createInviteLink(env.DB, {
      code: 'call45code123456789012',
      type: 45,
      label: 'Focused chat',
      autoApprove: false,
      ignoreNotice: false,
      createdAt: NOW,
      expiresAt: NOW + 14 * DAY,
    });

    const r15 = await getJson(`/api/slots?invite=call15code123456789012&from=${D}&to=${D}`);
    expect(r15.status).toBe(200);
    expect(r15.body.type).toBe(15);
    const s15 = r15.body.slots as Array<{ start: string; end: string }>;
    expect(s15[0]).toEqual({ start: iso(at(D, '09:00')), end: iso(at(D, '09:15')) });
    expect(s15[s15.length - 1]).toEqual({ start: iso(at(D, '16:30')), end: iso(at(D, '16:45')) });

    const r45 = await getJson(`/api/slots?invite=call45code123456789012&from=${D}&to=${D}`);
    expect(r45.status).toBe(200);
    expect(r45.body.type).toBe(45);
    const s45 = r45.body.slots as Array<{ start: string; end: string }>;
    expect(s45[0]).toEqual({ start: iso(at(D, '09:00')), end: iso(at(D, '09:45')) });
    expect(s45[s45.length - 1]).toEqual({ start: iso(at(D, '16:00')), end: iso(at(D, '16:45')) });

    // Public API still forbids 15 and 45
    expect((await getJson(`/api/slots?type=15&from=${D}&to=${D}`)).status).toBe(400);
    expect((await getJson(`/api/slots?type=45&from=${D}&to=${D}`)).status).toBe(400);
  });

  it('IL10 GET /api/slots?invite= honors ignore_notice=1 (noticeHours: 0, same-day slots open, past still blocked)', async () => {
    await setNoticeHours(env.DB, 24, NOW);
    const today = day(0); // NOW is 12:00 host time (UTC) on day(0)
    await createInviteLink(env.DB, {
      code: 'vipnotice1234567890123',
      type: 60,
      label: 'VIP chat',
      autoApprove: true,
      ignoreNotice: true,
      createdAt: NOW,
      expiresAt: NOW + 14 * DAY,
    });
    await createInviteLink(env.DB, {
      code: 'regnotice1234567890123',
      type: 60,
      label: 'Deep dive',
      autoApprove: false,
      ignoreNotice: false,
      createdAt: NOW,
      expiresAt: NOW + 14 * DAY,
    });

    const vipRes = await getJson(`/api/slots?invite=vipnotice1234567890123&from=${today}&to=${today}`);
    expect(vipRes.status).toBe(200);
    expect(vipRes.body.noticeHours).toBe(0);
    const vipStarts = (vipRes.body.slots as Array<{ start: string }>).map((s) => s.start);
    expect(vipStarts).toContain(iso(at(today, '12:00')));
    expect(vipStarts).toContain(iso(at(today, '16:00')));
    expect(vipStarts).not.toContain(iso(at(today, '11:30')));

    const regRes = await getJson(`/api/slots?invite=regnotice1234567890123&from=${today}&to=${today}`);
    expect(regRes.status).toBe(200);
    expect(regRes.body.noticeHours).toBe(24);
    expect(regRes.body.slots).toEqual([]);
  });

  it('IL11 GET /api/slots?invite= applies custom_windows_json while still respecting /off date overrides', async () => {
    const D2 = day(9);
    await setDateOff(env.DB, D2, NOW);
    // Public custom override on D should NOT clobber invite's explicit custom_windows_json
    await setDateHours(env.DB, D, [{ startMin: 10 * 60, endMin: 11 * 60 }], NOW);
    await createInviteLink(env.DB, {
      code: 'evening123456789012345',
      type: 30,
      label: 'Evening chat',
      autoApprove: false,
      ignoreNotice: false,
      customWindowsJson: '[[1080,1200]]', // 18:00–20:00 host time
      createdAt: NOW,
      expiresAt: NOW + 14 * DAY,
    });

    const res = await getJson(`/api/slots?invite=evening123456789012345&from=${D}&to=${D2}`);
    expect(res.status).toBe(200);
    const starts = (res.body.slots as Array<{ start: string }>).map((s) => s.start);
    expect(starts).toEqual([
      iso(at(D, '18:00')),
      iso(at(D, '18:30')),
      iso(at(D, '19:00')),
      iso(at(D, '19:30')),
    ]);
  });

  it('IL12 GET /api/slots?invite= fails closed (500) on corrupt custom_windows_json and 410 on revoked invite', async () => {
    await createInviteLink(env.DB, {
      code: 'corrupt123456789012345',
      type: 30,
      label: 'Broken',
      autoApprove: false,
      ignoreNotice: false,
      customWindowsJson: 'not-valid-json',
      createdAt: NOW,
      expiresAt: NOW + 14 * DAY,
    });
    expect((await getJson(`/api/slots?invite=corrupt123456789012345&from=${D}&to=${D}`)).status).toBe(500);

    await env.DB.prepare('UPDATE invite_links SET revoked_at = ? WHERE code = ?').bind(NOW, 'corrupt123456789012345').run();
    expect((await getJson(`/api/slots?invite=corrupt123456789012345&from=${D}&to=${D}`)).status).toBe(410);
  });
});

describe('POST /api/bookings with inviteCode: atomic consume, VIP auto-approve & fallbacks (IL13–IL20)', () => {
  it('IL13 regular single-use invite (45 min) books pending, sets invite_link_id, increments uses_count, and returns 410 on reuse', async () => {
    const invite = await createInviteLink(env.DB, {
      code: 'regular45code123456789',
      type: 45,
      label: 'Focused chat',
      autoApprove: false,
      ignoreNotice: false,
      createdAt: NOW,
      expiresAt: NOW + 14 * DAY,
    });

    const r = await postBooking(bookingPayload({ type: 45, inviteCode: invite.code }));
    expect(r.status).toBe(201);
    expect(r.body.status).toBe('pending');
    expect(typeof r.body.replyMinutes).toBe('number');

    const stored = await env.DB.prepare('SELECT * FROM bookings WHERE public_id = ?').bind(r.body.publicId).first<Json>();
    expect(stored).toMatchObject({ type: 45, status: 'pending', invite_link_id: invite.id });
    expect((await inviteLinkByCode(env.DB, invite.code))?.uses_count).toBe(1);

    // Telegram received normal Approve/Decline request & Resend received pending email
    expect(botCalls().some((c) => c.method === 'sendMessage' && String(c.text).includes('New call request · Focused chat, 45 min'))).toBe(true);
    expect(fetches.some((f) => f.url === RESEND_URL)).toBe(true);

    // Reusing the invite link fails with 410 on GET /api/invite and 409 link_used on POST /api/bookings
    expect((await getJson(`/api/invite?code=${invite.code}`)).status).toBe(410);
    const reuse = await postBooking(
      bookingPayload({ type: 45, start: iso(at(D, '14:00')), email: 'other@example.com', inviteCode: invite.code }),
      PROD,
      '203.0.113.11',
    );
    expect(reuse.status).toBe(409);
    expect(reuse.body.error).toBe('link_used');
  });

  it('IL14 concurrent double-consume barrier: two parallel bookings on one single-use link (different slots) -> exactly one 201 and one 409 link_used', async () => {
    const invite = await createInviteLink(env.DB, {
      code: 'racecode12345678901234',
      type: 30,
      label: 'Quick chat',
      autoApprove: false,
      ignoreNotice: false,
      createdAt: NOW,
      expiresAt: NOW + 14 * DAY,
    });
    freeBusy = barrier(2);
    const [r1, r2] = await Promise.all([
      postBooking(
        bookingPayload({ type: 30, start: iso(at(D, '09:00')), email: 'one@example.com', inviteCode: invite.code }),
        PROD,
        '203.0.113.21',
      ),
      postBooking(
        bookingPayload({ type: 30, start: iso(at(D, '15:00')), email: 'two@example.com', inviteCode: invite.code }),
        PROD,
        '203.0.113.22',
      ),
    ]);
    const sorted = [r1, r2].sort((a, b) => a.status - b.status);
    expect(sorted[0].status).toBe(201);
    expect(sorted[1].status).toBe(409);
    expect(sorted[1].body.error).toBe('link_used');

    const linkAfter = await inviteLinkByCode(env.DB, invite.code);
    expect(linkAfter?.uses_count).toBe(1);
    const bookingCount = await env.DB.prepare('SELECT COUNT(*) AS n FROM bookings').first<{ n: number }>();
    expect(bookingCount?.n).toBe(1);
  });

  it('IL15 failed booking guards (slot_taken, type mismatch, Google getBusy failure) NEVER burn the single-use invite link', async () => {
    const invite = await createInviteLink(env.DB, {
      code: 'noburn1234567890123456',
      type: 60,
      label: 'VIP chat',
      autoApprove: true,
      ignoreNotice: true,
      createdAt: NOW,
      expiresAt: NOW + 14 * DAY,
    });

    // Type mismatch -> 400 field
    const mismatch = await postBooking(bookingPayload({ type: 30, inviteCode: invite.code }));
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.field).toBe('type');
    expect((await inviteLinkByCode(env.DB, invite.code))?.uses_count).toBe(0);

    // Slot busy in Google -> 409 slot_taken
    freeBusy = () => busyAnswer([[at(D, '10:00'), at(D, '11:00')]]);
    const taken = await postBooking(bookingPayload({ type: 60, start: iso(at(D, '10:00')), inviteCode: invite.code }));
    expect(taken.status).toBe(409);
    expect(taken.body.error).toBe('slot_taken');
    expect((await inviteLinkByCode(env.DB, invite.code))?.uses_count).toBe(0);

    // Google freeBusy 500 -> 500 server, still not burned
    freeBusy = () => new Response('boom', { status: 500 });
    const err = await postBooking(bookingPayload({ type: 60, start: iso(at(D, '14:00')), inviteCode: invite.code }));
    expect(err.status).toBe(500);
    expect((await inviteLinkByCode(env.DB, invite.code))?.uses_count).toBe(0);

    // Now Google works -> link still works cleanly!
    freeBusy = () => busyAnswer([]);
    const ok = await postBooking(bookingPayload({ type: 60, start: iso(at(D, '14:00')), inviteCode: invite.code }));
    expect(ok.status).toBe(201);
    expect(ok.body.status).toBe('confirmed');
    expect((await inviteLinkByCode(env.DB, invite.code))?.uses_count).toBe(1);
  });

  it('IL16 VIP auto_approve=1 books immediately: calls Google createEvent, saves confirmed + meet_url + tg_message_id, sends Telegram "VIP call booked & confirmed", skips pending email', async () => {
    const invite = await createInviteLink(env.DB, {
      code: 'vipfast123456789012345',
      type: 60,
      label: 'VIP chat',
      autoApprove: true,
      ignoreNotice: true,
      createdAt: NOW,
      expiresAt: NOW + 14 * DAY,
    });
    const todaySlot = iso(at(day(0), '14:00')); // 2 hours ahead (inside 24h notice -> allowed by ignore_notice=1!)
    const r = await postBooking(
      bookingPayload({ type: 60, start: todaySlot, guests: ['co@example.com'], inviteCode: invite.code }),
    );
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ status: 'confirmed', publicId: expect.any(String) });

    const stored = await env.DB.prepare('SELECT * FROM bookings WHERE public_id = ?').bind(r.body.publicId).first<Json>();
    expect(stored).toMatchObject({
      status: 'confirmed',
      type: 60,
      gcal_event_id: 'gcal-vip-1',
      meet_url: 'https://meet.google.com/vip-abcd-efg',
      invite_link_id: invite.id,
    });
    expect(typeof stored?.tg_message_id).toBe('number');

    // Google createEvent received extra guests and manage links
    const gcalCall = fetches.find((f) => f.url.startsWith(`${EVENTS_URL}?`) && f.method === 'POST');
    expect(gcalCall).toBeDefined();
    const gcalBody = JSON.parse(gcalCall!.body) as { attendees: Array<{ email: string }>; description: string };
    expect(gcalBody.attendees).toEqual([{ email: 'ana@example.com' }, { email: 'co@example.com' }]);
    expect(gcalBody.description).toContain('/reschedule?id=');
    expect(gcalBody.description).toContain('/cancel?id=');

    // Telegram received VIP confirmed notice (with Join Meet + Calendar buttons, NO Approve/Decline)
    const tgSent = botCalls().find((c) => c.method === 'sendMessage');
    expect(String(tgSent?.text)).toContain('VIP call booked & confirmed');
    expect(JSON.stringify(tgSent?.reply_markup)).toContain('Join Google Meet');
    expect(JSON.stringify(tgSent?.reply_markup)).not.toContain('Approve');

    // Pending receivedEmail was NOT sent (Google Calendar sends the confirmed invite)
    expect(fetches.filter((f) => f.url === RESEND_URL)).toEqual([]);

    // Link is now exhausted (410)
    expect((await getJson(`/api/invite?code=${invite.code}`)).status).toBe(410);
  });

  it('IL17 fallback: when VIP Google createEvent throws GoogleError, claim releases, booking stays pending with Approve/Decline + receivedEmail, and host can still Approve', async () => {
    const invite = await createInviteLink(env.DB, {
      code: 'vipfallback12345678901',
      type: 60,
      label: 'VIP chat',
      autoApprove: true,
      ignoreNotice: true,
      createdAt: NOW,
      expiresAt: NOW + 14 * DAY,
    });
    createEventResponse = () => new Response('calendar unavailable', { status: 503 });

    const r = await postBooking(bookingPayload({ type: 60, start: iso(at(day(0), '14:00')), inviteCode: invite.code }));
    expect(r.status).toBe(201);
    expect(r.body.status).toBe('pending');
    expect(typeof r.body.replyMinutes).toBe('number');
    expect(Number(r.body.replyMinutes)).toBeGreaterThan(0);

    const stored = await env.DB.prepare('SELECT * FROM bookings WHERE public_id = ?').bind(r.body.publicId).first<Json>();
    expect(stored).toMatchObject({ status: 'pending', decided_at: null, gcal_event_id: null, invite_link_id: invite.id });
    expect((await inviteLinkByCode(env.DB, invite.code))?.uses_count).toBe(1);

    // Normal pending Telegram request with Approve/Decline + receivedEmail sent
    const tgSent = botCalls().find((c) => c.method === 'sendMessage');
    expect(String(tgSent?.text)).toContain('New call request');
    expect(JSON.stringify(tgSent?.reply_markup)).toContain(`a:${r.body.publicId}`);
    expect(fetches.some((f) => f.url === RESEND_URL)).toBe(true);

    // Host can now Approve once Google recovers!
    createEventResponse = () => Response.json({ id: 'gcal-recovered', hangoutLink: 'https://meet.google.com/ok' });
    fetches = [];
    await hook(ownerPress(`a:${r.body.publicId}`, Number(stored!.tg_message_id)));
    const approved = await env.DB.prepare('SELECT status, gcal_event_id FROM bookings WHERE public_id = ?')
      .bind(r.body.publicId)
      .first<Json>();
    expect(approved).toEqual({ status: 'confirmed', gcal_event_id: 'gcal-recovered' });
  });

  it('IL18 VIP compensation/rollback: if D1 finishDecision fails after Google createEvent succeeded, the orphaned Google event is deleted', async () => {
    const invite = await createInviteLink(env.DB, {
      code: 'vipcomp123456789012345',
      type: 60,
      label: 'VIP chat',
      autoApprove: true,
      ignoreNotice: true,
      createdAt: NOW,
      expiresAt: NOW + 14 * DAY,
    });

    // Proxy DB that fails ONLY on the finishDecision UPDATE (`SET status = ?1, gcal_event_id = ?2`).
    const faultyDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === 'prepare') {
          return (sql: string) => {
            const stmt = target.prepare(sql);
            if (sql.includes('SET status = ?1, gcal_event_id = ?2')) {
              return new Proxy(stmt, {
                get(sTarget, sProp) {
                  if (sProp === 'bind') {
                    return (...args: unknown[]) => {
                      const bound = sTarget.bind(...args);
                      return new Proxy(bound, {
                        get(bTarget, bProp) {
                          if (bProp === 'first') return async () => { throw new Error('simulated D1 write fault'); };
                          return Reflect.get(bTarget, bProp, bTarget);
                        },
                      });
                    };
                  }
                  return Reflect.get(sTarget, sProp, sTarget);
                },
              });
            }
            return stmt;
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const r = await postBooking(bookingPayload({ type: 60, inviteCode: invite.code }), { ...PROD, DB: faultyDb });
    expect(r.status).toBe(500);
    // Compensation deleted the orphaned Google Calendar event!
    expect(fetches.some((f) => f.method === 'DELETE' && f.url.includes('/events/gcal-vip-1'))).toBe(true);
    // And decision claim was released so the row is not stuck claimed
    const row = await env.DB.prepare('SELECT status, decided_at, gcal_event_id FROM bookings').first<Json>();
    expect(row).toEqual({ status: 'pending', decided_at: null, gcal_event_id: null });
  });

  it('IL19 15-min VIP booking supports full self-service lifecycle: /api/reschedule and /api/cancel both work cleanly', async () => {
    const invite = await createInviteLink(env.DB, {
      code: 'vip15life1234567890123',
      type: 15,
      label: 'VIP chat',
      autoApprove: true,
      ignoreNotice: true,
      createdAt: NOW,
      expiresAt: NOW + 14 * DAY,
    });
    const booked = await postBooking(bookingPayload({ type: 15, start: iso(at(D, '10:00')), inviteCode: invite.code }));
    expect(booked.status).toBe(201);
    expect(booked.body.status).toBe('confirmed');
    const publicId = String(booked.body.publicId);
    const token = await manageToken(PROD.MANAGE_TOKEN_SECRET!, publicId);

    // Reschedule GET + POST on 15-min confirmed VIP booking
    const rGet = await getJson(`/api/reschedule?id=${encodeURIComponent(publicId)}&token=${encodeURIComponent(token)}`);
    expect(rGet.status).toBe(200);
    expect(rGet.body).toMatchObject({ status: 'confirmed', type: 15, canReschedule: true });

    const rPost = await worker.fetch(
      new Request(`${SITE}/api/reschedule`, {
        method: 'POST',
        headers: { origin: SITE, 'content-type': 'application/json' },
        body: JSON.stringify({ id: publicId, token, start: iso(at(D, '14:00')), tz: 'Europe/Paris' }),
      }),
      PROD,
    );
    expect(rPost.status).toBe(200);
    expect((await rPost.json()) as Json).toMatchObject({ status: 'confirmed', type: 15, rescheduleCount: 1 });

    // Cancel POST on 15-min confirmed VIP booking
    const cPost = await worker.fetch(
      new Request(`${SITE}/api/cancel`, {
        method: 'POST',
        headers: { origin: SITE, 'content-type': 'application/json' },
        body: JSON.stringify({ id: publicId, token, note: 'Sorry, conflict!' }),
      }),
      PROD,
    );
    expect(cPost.status).toBe(200);
    expect((await cPost.json()) as Json).toEqual({ status: 'cancelled' });
  });

  it('IL20 cron 90-day retention prunes old unreferenced invite_links and preserves links still referenced by a booking', async () => {
    const oldTime = NOW - RETENTION_MS - DAY;
    const unrefOld = await createInviteLink(env.DB, {
      code: 'oldunref12345678901234',
      type: 30,
      label: 'Old unreferenced',
      autoApprove: false,
      ignoreNotice: false,
      createdAt: oldTime - 14 * DAY,
      expiresAt: oldTime,
    });
    const refOld = await createInviteLink(env.DB, {
      code: 'oldref1234567890123456',
      type: 30,
      label: 'Old referenced',
      autoApprove: false,
      ignoreNotice: false,
      createdAt: oldTime - 14 * DAY,
      expiresAt: oldTime,
    });
    const fresh = await createInviteLink(env.DB, {
      code: 'fresh12345678901234567',
      type: 30,
      label: 'Fresh',
      autoApprove: false,
      ignoreNotice: false,
      createdAt: NOW,
      expiresAt: NOW + 14 * DAY,
    });
    // Recent confirmed booking referencing refOld
    await env.DB.prepare(
      `INSERT INTO bookings (public_id, type, start_utc, end_utc, guest_name, guest_email, guest_tz, language, topic, status,
                             cancel_token_hash, ip_hash, created_at, expires_at, invite_link_id)
       VALUES ('pub-ref', 30, ?1, ?2, 'Ana', 'ana@example.com', 'UTC', 'en', 'Topic text long enough here', 'confirmed',
               'hash', 'ip', ?3, ?1, ?4)`,
    )
      .bind(NOW + 2 * DAY, NOW + 2 * DAY + 30 * MIN, NOW - DAY, refOld.id)
      .run();

    await worker.scheduled(createScheduledController({ cron: '*/15 * * * *', scheduledTime: NOW }), DEV);

    expect(await inviteLinkByCode(env.DB, unrefOld.code)).toBeNull();
    expect(await inviteLinkByCode(env.DB, refOld.code)).not.toBeNull();
    expect(await inviteLinkByCode(env.DB, fresh.code)).not.toBeNull();
  });
});

describe('CSP frame-ancestors headers, /invite & /done pure rules, and ?embed=1 (IL21–IL25)', () => {
  it('IL21 worker attaches CSP frame-ancestors header on static asset responses (no wildcard) and denies framing on token pages', async () => {
    const fetchAsset = async (path: string) => {
      const assets = { fetch: vi.fn(async () => new Response('<html>ok</html>', { headers: { 'content-type': 'text/html' } })) };
      return worker.fetch(new Request(`${SITE}${path}`), { ...PROD, ASSETS: assets as unknown as Fetcher });
    };

    for (const path of ['/', '/book/30', '/book/60', '/done', '/privacy']) {
      const res = await fetchAsset(path);
      const csp = res.headers.get('content-security-policy');
      expect(csp, path).toBe("frame-ancestors 'self' https://example.com");
      expect(csp, path).not.toContain('*');
    }
    for (const path of ['/invite', '/invite/', '/cancel', '/cancel/', '/reschedule', '/reschedule/']) {
      const res = await fetchAsset(path);
      expect(res.headers.get('content-security-policy'), path).toBe("frame-ancestors 'none'");
    }
  });

  it('IL22 public/_headers defines matching non-wildcard frame-ancestors rules for static assets and token pages', () => {
    expect(headersFile).toContain("Content-Security-Policy: frame-ancestors 'self' https://example.com");
    expect(headersFile).not.toMatch(/frame-ancestors[^;\n]*\*/);
    for (const route of ['/cancel', '/reschedule', '/invite']) {
      expect(headersFile).toContain(route);
    }
    expect(headersFile).toContain("Content-Security-Policy: frame-ancestors 'none'");
  });

  it('IL23 /invite client helpers validate code, metadata, inactive messages, VIP copy, and inviteSlotsQuery', () => {
    expect(parseInviteCode('?code=abcDEF_0123-xyz')).toBe('abcDEF_0123-xyz');
    expect(parseInviteCode('?code=')).toBeNull();
    expect(parseInviteCode('?code=bad/code!')).toBeNull();

    const meta = parseInviteMeta({
      type: 60,
      label: 'VIP chat',
      autoApprove: true,
      ignoreNotice: true,
      expiresAt: '2027-01-18T05:00:00Z',
    });
    expect(meta).toEqual({
      type: 60,
      label: 'VIP chat',
      autoApprove: true,
      ignoreNotice: true,
      expiresAt: '2027-01-18T05:00:00Z',
    });
    expect(parseInviteMeta({ type: 20, label: 'Bad', autoApprove: false, ignoreNotice: false, expiresAt: '2027-01-18T05:00:00Z' })).toBeNull();
    expect(inviteCopyFor(meta!).submitLabel).toBe('Book call');
    expect(inviteCopyFor({ ...meta!, autoApprove: false }).submitLabel).toBe('Send request');
    expect(inviteInactiveMessage(410, { error: 'link_used' })).toContain('already been used');
    expect(inviteInactiveMessage(410, { error: 'link_revoked' })).toContain('expired or been revoked');
    expect(inviteInactiveMessage(404, { error: 'not_found' })).toContain('couldn’t find');

    const qs = new URLSearchParams(inviteSlotsQuery('vipCode123', NOW));
    expect(qs.get('invite')).toBe('vipCode123');
    expect(qs.get('from')).toBe('2027-01-04');
    expect(qs.get('to')).toBe('2027-02-03');
  });

  it('IL24 /done confirmed state, custom callLabel, 15/45-min types, bookingBody inviteCode & link_inactive outcomes', () => {
    const body = bookingBody({
      type: 45,
      start: iso(at(D, '10:00')),
      name: 'Ana',
      email: 'ana@example.com',
      language: 'en',
      topic: TOPIC,
      link: '',
      tz: 'Europe/Paris',
      website: '',
      elapsed: 3200,
      token: 'tok',
      inviteCode: '  vipCode123  ',
    });
    expect(body.inviteCode).toBe('vipCode123');
    expect(outcomeFor({ status: 409, data: { error: 'link_used', message: 'Used up.' } })).toEqual({
      kind: 'link_inactive',
      message: 'Used up.',
    });
    expect(outcomeFor({ status: 410, data: { error: 'link_revoked', message: 'Revoked.' } })).toEqual({
      kind: 'link_inactive',
      message: 'Revoked.',
    });

    const summary = doneSummary(
      {
        name: 'Ana Lee',
        email: 'ana@example.com',
        type: 60,
        start: '2027-01-12T03:00:00Z',
        end: '2027-01-12T04:00:00Z',
        tz: 'Asia/Ho_Chi_Minh',
        callLabel: 'VIP chat',
      },
      { status: 201, data: { status: 'confirmed', publicId: 'pub-vip' } },
    );
    expect(summary.status).toBe('confirmed');
    expect(summary.callLabel).toBe('VIP chat');

    const parsed = parseDoneSummary(JSON.stringify(summary));
    expect(parsed).toEqual(summary);
    const view = doneView(parsed, '12h');
    expect(view.call).toBe('VIP chat · 60 min');
    expect(view.thanks).toContain('Your call is confirmed');
    expect(view.now).toContain('Google Calendar invite with the Meet link has been sent to ana@example.com');
    expect(formatDoneCopyText({ call: view.call!, when: view.when!, zone: view.zone!, status: 'confirmed' })).toContain(
      'Status: Confirmed — invite sent',
    );
  });

  it('IL25 Base.astro and pages wire ?embed=1 (index/book/done only), /done confirmed ids, and /invite referrer hygiene', () => {
    expect(baseSource).toContain("dataset.embed = '1'");
    expect(indexSource).toContain('embeddable');
    expect(bookSource).toContain('embeddable');
    expect(doneSource).toContain('embeddable');
    expect(doneSource).toContain('id="done-status-text"');
    expect(inviteSource).not.toContain('embeddable');
    expect(inviteSource).toContain('<meta slot="head" name="referrer" content="same-origin" />');
    expect(inviteSource).toContain('id="invite-invalid"');
  });
});
