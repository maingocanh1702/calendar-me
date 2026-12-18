// Manage links in Google Calendar invite & direct self-service reschedule.
// Covers HMAC deterministic manage tokens, backward compatibility with legacy random cancel_token_hash,
// Google createEvent manage links & updateEventTime PATCH, GET/POST /api/reschedule & /api/reschedule/slots,
// pending & confirmed reschedule flows, concurrency/race compensation, dailyCap/busy self-exclusion,
// limit_reached/too_close/past rules, plain-text safety, and pure frontend view/outcome state mapping.
import { applyD1Migrations, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rescheduleOutcome, rescheduleView } from '../src/client/reschedule-page';
import { HOST_TIME_ZONE } from '../src/data/meet';
import { CLAIM_MS } from '../src/worker/lib/db';
import type { Env } from '../src/worker/lib/env';
import * as googleLib from '../src/worker/lib/google';
import * as googleFake from '../src/worker/lib/google.fake';
import { receivedEmail, rescheduledEmail } from '../src/worker/lib/mail';
import { DEV_MANAGE_TOKEN_SECRET, manageToken, resolveManageSecret, sha256Hex } from '../src/worker/lib/security';
import { formatInZone, hostTimeToMs } from '../src/worker/lib/time';
import { excludeExactBusyBlock } from '../src/worker/routes/slots';

type Worker = (typeof import('../src/worker/index'))['default'];
type Json = Record<string, unknown>;
type Call = { url: string; method: string; body: string };
type Reply = { status: number; body: Json };

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.parse('2027-01-04T12:00:00Z'); // Mon 4 Jan 2027, 12:00 host time (UTC)
const SITE = 'https://book.example.com';
const LOCAL = 'http://localhost';
const OWNER = 424242;
const BOT = 'test-bot-token';
const BOT_API = `https://api.telegram.org/bot${BOT}/`;
const WEBHOOK_SECRET = 'test-webhook-secret';
const MANAGE_SECRET = 'prod-manage-token-secret-at-least-32-bytes-long!';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FREEBUSY_URL = 'https://www.googleapis.com/calendar/v3/freeBusy';
const INSERT_URL = 'https://www.googleapis.com/calendar/v3/calendars/primary/events?conferenceDataVersion=1&sendUpdates=all';
const EVENT_URL = 'https://www.googleapis.com/calendar/v3/calendars/primary/events/';
const RESEND_URL = 'https://api.resend.com/emails';
const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

const day = (n: number) => formatInZone(NOW + n * DAY, HOST_TIME_ZONE).slice(0, 10);
const at = (date: string, hhmm: string) => hostTimeToMs(date, Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3)));
const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');

const D1 = day(8); // Tue 12 Jan 2027 (clear of fake-busy.json)
const D2 = day(9); // Wed 13 Jan 2027
const START_OLD = at(D1, '10:00');
const END_OLD = START_OLD + 60 * MIN;
const START_NEW = at(D2, '14:00');
const END_NEW = START_NEW + 60 * MIN;
const MSG = 77;
const LEGACY_TOKEN = 'q7Xn2vB9kLm4Rt8sWz1yHc6uJd3fGp5aEo0iNb-_Q2w';

const PROD: Env = {
  ...env,
  DEV_MODE: undefined,
  SITE_URL: SITE,
  GOOGLE_CLIENT_ID: 'test-client',
  GOOGLE_CLIENT_SECRET: 'test-secret',
  GOOGLE_REFRESH_TOKEN: 'test-refresh',
  GOOGLE_CALENDAR_IDS: 'primary',
  RESEND_API_KEY: 're_test_key',
  TURNSTILE_SECRET: 'test-turnstile-secret',
  TELEGRAM_BOT_TOKEN: BOT,
  TELEGRAM_CHAT_ID: String(OWNER),
  TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
  MANAGE_TOKEN_SECRET: MANAGE_SECRET,
  IP_SALT: 'test-salt',
};
const DEV: Env = { ...PROD, DEV_MODE: '1', TELEGRAM_BOT_TOKEN: undefined, RESEND_API_KEY: undefined, MANAGE_TOKEN_SECRET: undefined };

const busyAnswer = (blocks: Array<[number, number]>) =>
  Response.json({
    calendars: { primary: { busy: blocks.map(([s, e]) => ({ start: new Date(s).toISOString(), end: new Date(e).toISOString() })) } },
  });

let worker: Worker;
let calls: Call[];
let freeBusy: () => Response | Promise<Response>;
let patchEvent: () => Response | Promise<Response>;
let insertEvent: () => Response | Promise<Response>;
let deleteEventResp: () => Response | Promise<Response>;

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM bookings'),
    env.DB.prepare('DELETE FROM dev_outbox'),
    env.DB.prepare('DELETE FROM settings'),
    env.DB.prepare('DELETE FROM date_overrides'),
  ]);
  calls = [];
  freeBusy = () => busyAnswer([]);
  patchEvent = () => Response.json({ id: 'evt-1' });
  insertEvent = () => Response.json({ id: 'evt-1', hangoutLink: 'https://meet.google.com/abc-defg-hij' });
  deleteEventResp = () => new Response(null, { status: 204 });

  vi.stubGlobal('fetch', async (resource: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(resource, init);
    const call = { url: req.url, method: req.method, body: await req.text() };
    calls.push(call);
    if (call.url === TOKEN_URL) return Response.json({ access_token: 'test-access', expires_in: 3600 });
    if (call.url === FREEBUSY_URL) return freeBusy();
    if (call.url === INSERT_URL) return insertEvent();
    if (call.url.startsWith(EVENT_URL) && call.method === 'PATCH') return patchEvent();
    if (call.url.startsWith(EVENT_URL) && call.method === 'DELETE') return deleteEventResp();
    if (call.url === SITEVERIFY_URL) return Response.json({ success: true });
    if (call.url === RESEND_URL) return Response.json({ id: 'mail-1' });
    if (call.url.startsWith(BOT_API)) {
      return Response.json({ ok: true, result: call.url.endsWith('/sendMessage') ? { message_id: 901 } : true });
    }
    throw new Error(`unexpected fetch ${call.method} ${call.url}`);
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

const baseOf = (mode: Env) => (mode.DEV_MODE === '1' ? LOCAL : SITE);
const rowOf = (publicId = 'pub-1') => env.DB.prepare('SELECT * FROM bookings WHERE public_id = ?').bind(publicId).first<Json>();
const outbox = async () =>
  (await env.DB.prepare('SELECT kind, payload FROM dev_outbox ORDER BY id').all<{ kind: string; payload: string }>()).results.map(
    (o) => [o.kind, JSON.parse(o.payload) as Json] as const,
  );
const bot = (): Array<Json & { method: string }> =>
  calls.filter((c) => c.url.startsWith(BOT_API)).map((c) => ({ method: c.url.slice(BOT_API.length), ...(JSON.parse(c.body) as Json) }));
const patches = () => calls.filter((c) => c.url.startsWith(EVENT_URL) && c.method === 'PATCH');
const mails = () => calls.filter((c) => c.url === RESEND_URL).map((c) => JSON.parse(c.body) as Json);

async function reply(res: Response): Promise<Reply> {
  expect(res.headers.get('content-type')).toMatch(/^application\/json/);
  expect(res.headers.get('cache-control')).toBe('no-store');
  return { status: res.status, body: (await res.json()) as Json };
}

async function seed(overrides: Json = {}, token?: string) {
  const publicId = String(overrides.public_id ?? 'pub-1');
  const actualToken = token ?? (await manageToken(MANAGE_SECRET, publicId));
  const type = Number(overrides.type ?? 60);
  const startUtc = Number(overrides.start_utc ?? START_OLD);
  const row: Json = {
    public_id: publicId,
    type,
    start_utc: startUtc,
    end_utc: overrides.end_utc ?? startUtc + type * MIN,
    guest_name: 'Ana Lee',
    guest_email: 'ana@example.com',
    guest_tz: 'Europe/Paris',
    language: 'en',
    topic: 'Slow travel and the books that changed my mind',
    status: 'pending',
    cancel_token_hash: overrides.cancel_token_hash ?? (await sha256Hex(actualToken)),
    ip_hash: 'seed-ip',
    created_at: NOW - HOUR,
    expires_at: NOW + 23 * HOUR,
    tg_message_id: MSG,
    reschedule_count: 0,
    rescheduled_at: null,
    ...overrides,
  };
  const keys = Object.keys(row);
  await env.DB.prepare(`INSERT INTO bookings (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
    .bind(...Object.values(row))
    .run();
  return { row: (await rowOf(publicId))!, token: actualToken };
}

async function getReschedule(id: string | undefined, token: string | undefined, mode = PROD): Promise<Reply> {
  const qs = new URLSearchParams();
  if (id !== undefined) qs.set('id', id);
  if (token !== undefined) qs.set('token', token);
  return reply(await worker.fetch(new Request(`${baseOf(mode)}/api/reschedule?${qs}`), mode, createExecutionContext()));
}

async function getRescheduleSlots(
  id: string,
  token: string,
  from: string,
  to: string,
  mode = PROD,
): Promise<Reply> {
  const qs = new URLSearchParams({ id, token, from, to });
  return reply(await worker.fetch(new Request(`${baseOf(mode)}/api/reschedule/slots?${qs}`), mode, createExecutionContext()));
}

async function postReschedule(
  body: unknown,
  o: { env?: Env; origin?: string | null; raw?: BodyInit; headers?: Record<string, string> } = {},
): Promise<Reply> {
  const mode = o.env ?? PROD;
  const headers = new Headers({ 'content-type': 'application/json', ...o.headers });
  const origin = o.origin === undefined ? baseOf(mode) : o.origin;
  if (origin !== null) headers.set('origin', origin);
  const req = new Request(`${baseOf(mode)}/api/reschedule`, {
    method: 'POST',
    headers,
    body: o.raw ?? JSON.stringify(body),
  });
  return reply(await worker.fetch(req, mode, createExecutionContext()));
}

describe('HMAC deterministic manage tokens & backward compatibility', () => {
  it('R1 manageToken is deterministic 43-char base64url and varies by secret and publicId', async () => {
    const t1 = await manageToken(MANAGE_SECRET, 'pub-1');
    const t1Again = await manageToken(MANAGE_SECRET, 'pub-1');
    const tOtherId = await manageToken(MANAGE_SECRET, 'pub-2');
    const tOtherSecret = await manageToken('other-secret-value', 'pub-1');

    expect(t1).toBe(t1Again);
    expect(t1).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(t1).not.toBe(tOtherId);
    expect(t1).not.toBe(tOtherSecret);
    await expect(manageToken('', 'pub-1')).rejects.toThrow();
    await expect(manageToken(MANAGE_SECRET, '')).rejects.toThrow();
  });

  it('R2 resolveManageSecret uses configured secret, falls back ONLY in localhost DEV_MODE, never on public hosts', () => {
    expect(resolveManageSecret(PROD, new Request(`${SITE}/api/bookings`))).toBe(MANAGE_SECRET);
    expect(resolveManageSecret(DEV, new Request(`${LOCAL}/api/bookings`))).toBe(DEV_MANAGE_TOKEN_SECRET);
    expect(resolveManageSecret({ DEV_MODE: '1', MANAGE_TOKEN_SECRET: undefined }, new Request(`${SITE}/api/bookings`))).toBeNull();
    expect(resolveManageSecret({ DEV_MODE: undefined, MANAGE_TOKEN_SECRET: undefined }, new Request(`${LOCAL}/api/bookings`))).toBeNull();
  });

  it('R3 POST /api/bookings generates deterministic HMAC token and includes both Reschedule & Cancel links in receivedEmail', async () => {
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request(`${SITE}/api/bookings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: SITE, 'cf-connecting-ip': '198.51.100.1' },
        body: JSON.stringify({
          type: 60,
          start: iso(START_OLD),
          name: 'Ana Lee',
          email: 'ana@example.com',
          language: 'en',
          topic: 'Slow travel and the books that changed my mind',
          tz: 'Europe/Paris',
          token: 'turnstile-ok',
          website: '',
          elapsed: 5000,
        }),
      }),
      PROD,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(201);
    const { publicId } = (await res.json()) as { publicId: string };
    const expectedToken = await manageToken(MANAGE_SECRET, publicId);
    const row = await rowOf(publicId);
    expect(row?.cancel_token_hash).toBe(await sha256Hex(expectedToken));
    expect(row?.reschedule_count).toBe(0);

    const sent = mails();
    expect(sent).toHaveLength(1);
    expect(String(sent[0].text)).toContain(`${SITE}/reschedule?id=${publicId}&token=${expectedToken}`);
    expect(String(sent[0].text)).toContain(`${SITE}/cancel?id=${publicId}&token=${expectedToken}`);
    expect(String(sent[0].html)).toContain(`href="${SITE}/reschedule?id=${publicId}&amp;token=${expectedToken}"`);
    expect(String(sent[0].html)).toContain(`href="${SITE}/cancel?id=${publicId}&amp;token=${expectedToken}"`);
  });

  it('R4 Approve embeds HTML-escaped Reschedule & Cancel links in Google Calendar event description for HMAC bookings, omits for legacy rows', async () => {
    const { token } = await seed({ public_id: 'pub-hmac' });
    await seed({ public_id: 'pub-legacy', tg_message_id: 78 }, LEGACY_TOKEN);

    const approve = (id: string, msgId: number) =>
      worker.fetch(
        new Request(`${SITE}/api/telegram`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': WEBHOOK_SECRET },
          body: JSON.stringify({
            update_id: 1,
            callback_query: {
              id: `cq-${id}`,
              from: { id: OWNER },
              data: `a:${id}`,
              message: { message_id: msgId, chat: { id: OWNER } },
            },
          }),
        }),
        PROD,
        createExecutionContext(),
      );

    expect((await approve('pub-hmac', MSG)).status).toBe(200);
    expect((await approve('pub-legacy', 78)).status).toBe(200);

    const inserts = calls.filter((c) => c.url === INSERT_URL).map((c) => JSON.parse(c.body) as { description: string });
    expect(inserts).toHaveLength(2);
    expect(inserts[0].description).toContain('Need to make changes?');
    expect(inserts[0].description).toContain(`Reschedule: ${SITE}/reschedule?id=pub-hmac&amp;token=${token}`);
    expect(inserts[0].description).toContain(`Cancel: ${SITE}/cancel?id=pub-hmac&amp;token=${token}`);
    expect(inserts[0].description).not.toContain('&token=');
    // Legacy booking's random cancel_token_hash does not match HMAC -> links omitted
    expect(inserts[1].description).not.toContain('Reschedule:');
    expect(inserts[1].description).not.toContain('Cancel:');
  });

  it('R5 backward compatibility: legacy random-token booking still authenticates on /api/cancel and /api/reschedule even with MANAGE_TOKEN_SECRET set', async () => {
    await seed({ public_id: 'pub-old' }, LEGACY_TOKEN);
    const cancelRes = await reply(
      await worker.fetch(new Request(`${SITE}/api/cancel?id=pub-old&token=${LEGACY_TOKEN}`), PROD, createExecutionContext()),
    );
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body).toMatchObject({ status: 'pending', type: 60 });

    const reschedRes = await getReschedule('pub-old', LEGACY_TOKEN);
    expect(reschedRes.status).toBe(200);
    expect(reschedRes.body).toMatchObject({ status: 'pending', canReschedule: true, reason: null });

    // Secret rotation: booking created with old secret still works when MANAGE_TOKEN_SECRET changes
    const rotatedEnv: Env = { ...PROD, MANAGE_TOKEN_SECRET: 'rotated-brand-new-secret-value-1234567890' };
    const { token: oldHmac } = await seed({ public_id: 'pub-rot' });
    expect((await getReschedule('pub-rot', oldHmac, rotatedEnv)).status).toBe(200);
  });

  it('R6 leaked MANAGE_TOKEN_SECRET cannot forge access to legacy pre-Phase-3 random-token bookings', async () => {
    await seed({ public_id: 'pub-legacy-only' }, LEGACY_TOKEN);
    const forgedHmac = await manageToken(MANAGE_SECRET, 'pub-legacy-only');

    expect((await getReschedule('pub-legacy-only', forgedHmac)).status).toBe(404);
    const cancelForged = await worker.fetch(
      new Request(`${SITE}/api/cancel?id=pub-legacy-only&token=${forgedHmac}`),
      PROD,
      createExecutionContext(),
    );
    expect(cancelForged.status).toBe(404);
    expect((await getReschedule('pub-legacy-only', LEGACY_TOKEN)).status).toBe(200);
  });
});

describe('Google updateEventTime (real & fake)', () => {
  it('R7 real updateEventTime sends PATCH ?sendUpdates=all with ISO start/end and guards bad inputs', async () => {
    await googleLib.updateEventTime(PROD, 'evt/123', START_NEW, END_NEW);
    const p = patches();
    expect(p).toHaveLength(1);
    expect(p[0].url).toBe(`${EVENT_URL}evt%2F123?sendUpdates=all`);
    expect(JSON.parse(p[0].body)).toEqual({
      start: { dateTime: new Date(START_NEW).toISOString() },
      end: { dateTime: new Date(END_NEW).toISOString() },
    });

    await expect(googleLib.updateEventTime(PROD, '', START_NEW, END_NEW)).rejects.toThrow();
    await expect(googleLib.updateEventTime(PROD, '.', START_NEW, END_NEW)).rejects.toThrow();
    await expect(googleLib.updateEventTime(PROD, '..', START_NEW, END_NEW)).rejects.toThrow();
    await expect(googleLib.updateEventTime(PROD, 'evt-1', END_NEW, START_NEW)).rejects.toThrow(RangeError);

    patchEvent = () => new Response('fail', { status: 500 });
    await expect(googleLib.updateEventTime(PROD, 'evt-1', START_NEW, END_NEW)).rejects.toBeInstanceOf(googleLib.GoogleError);
  });

  it('R8 fake createEvent with manageUrls & fake updateEventTime record to dev_outbox without network', async () => {
    await googleFake.createEvent(
      DEV,
      {
        public_id: 'pub-dev',
        type: 30,
        start_utc: START_OLD,
        end_utc: START_OLD + 30 * MIN,
        guest_name: 'Ana',
        guest_email: 'ana@example.com',
        language: 'en',
        topic: '<b>Topic</b>',
        link: null,
      },
      { rescheduleUrl: `${SITE}/reschedule?id=pub-dev&token=tok`, cancelUrl: `${SITE}/cancel?id=pub-dev&token=tok` },
    );
    await googleFake.updateEventTime(DEV, 'dev-pub-dev', START_NEW, END_NEW);
    const rows = await outbox();
    expect(rows).toEqual([
      [
        'google.create',
        {
          eventId: 'dev-pub-dev',
          publicId: 'pub-dev',
          description: expect.stringContaining(`Reschedule: ${SITE}/reschedule?id=pub-dev&amp;token=tok`),
        },
      ],
      [
        'google.patch',
        { eventId: 'dev-pub-dev', start: new Date(START_NEW).toISOString(), end: new Date(END_NEW).toISOString() },
      ],
    ]);
    expect(String(rows[0][1].description)).toContain('&lt;b&gt;Topic&lt;/b&gt;');
    expect(calls).toEqual([]);
  });
});

describe('GET /api/reschedule eligibility and authentication', () => {
  it('R9 invalid or missing credentials return 404 not_found', async () => {
    const { token } = await seed();
    const wrong = `${token.slice(0, -1)}${token.endsWith('a') ? 'b' : 'a'}`;
    for (const [id, tok] of [
      ['pub-missing', token],
      ['pub-1', wrong],
      [undefined, token],
      ['pub-1', undefined],
      ['', token],
      ['pub-1', ''],
    ] as Array<[string | undefined, string | undefined]>) {
      expect(await getReschedule(id, tok)).toEqual({ status: 404, body: { error: 'not_found' } });
    }
  });

  it('R10 reports canReschedule true for active future booking and exact reasons for past, too_close, limit_reached, terminal', async () => {
    const { token: tokOk } = await seed({ public_id: 'pub-ok', status: 'confirmed', gcal_event_id: 'evt-1' });
    expect(await getReschedule('pub-ok', tokOk)).toEqual({
      status: 200,
      body: {
        status: 'confirmed',
        canReschedule: true,
        reason: null,
        type: 60,
        start: iso(START_OLD),
        end: iso(END_OLD),
        guestTz: 'Europe/Paris',
        rescheduleCount: 0,
        maxReschedules: 2,
        noticeHours: 24,
      },
    });

    // past
    const { token: tokPast } = await seed({ public_id: 'pub-past', start_utc: NOW - MIN, end_utc: NOW + 59 * MIN });
    expect((await getReschedule('pub-past', tokPast)).body).toMatchObject({ canReschedule: false, reason: 'past' });

    // too_close: 1 ms under 24h notice -> blocked; exactly 24h -> allowed
    const { token: tokClose } = await seed({ public_id: 'pub-close', start_utc: NOW + 24 * HOUR - 1, end_utc: NOW + 25 * HOUR });
    expect((await getReschedule('pub-close', tokClose)).body).toMatchObject({ canReschedule: false, reason: 'too_close' });
    const { token: tokExact } = await seed({ public_id: 'pub-exact', start_utc: NOW + 24 * HOUR, end_utc: NOW + 25 * HOUR });
    expect((await getReschedule('pub-exact', tokExact)).body).toMatchObject({ canReschedule: true, reason: null });

    // Respects dynamic /notice setting (e.g., 6 hours)
    await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('notice_hours', '6', ?)").bind(NOW).run();
    const { token: tokSix } = await seed({ public_id: 'pub-6h', start_utc: NOW + 10 * HOUR, end_utc: NOW + 11 * HOUR });
    expect((await getReschedule('pub-6h', tokSix)).body).toMatchObject({ canReschedule: true, reason: null, noticeHours: 6 });

    // limit_reached
    const { token: tokLim } = await seed({ public_id: 'pub-lim', reschedule_count: 2 });
    expect((await getReschedule('pub-lim', tokLim)).body).toMatchObject({ canReschedule: false, reason: 'limit_reached' });

    // terminal statuses
    for (const status of ['declined', 'expired', 'cancelled'] as const) {
      const { token: tokTerm } = await seed({ public_id: `pub-${status}`, status, decided_at: NOW - HOUR });
      expect((await getReschedule(`pub-${status}`, tokTerm)).body).toMatchObject({
        status,
        canReschedule: false,
        reason: null,
      });
    }
  });
});

describe('POST /api/reschedule: pending branch', () => {
  it('R11 moves pending booking atomically, edits Telegram keeping Approve/Decline, replies with note, sends rescheduledEmail', async () => {
    const { token } = await seed({ decided_at: NOW - CLAIM_MS }); // stale claim must also be cleared
    const res = await postReschedule({ id: 'pub-1', token, start: iso(START_NEW), tz: 'Asia/Ho_Chi_Minh', note: 'Flight shifted!' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: 'pending',
      type: 60,
      start: iso(START_NEW),
      end: iso(END_NEW),
      guestTz: 'Asia/Ho_Chi_Minh',
      rescheduleCount: 1,
      maxReschedules: 2,
      replyMinutes: 24 * 60,
    });

    const updated = await rowOf('pub-1');
    expect(updated).toMatchObject({
      status: 'pending',
      start_utc: START_NEW,
      end_utc: END_NEW,
      guest_tz: 'Asia/Ho_Chi_Minh',
      reschedule_count: 1,
      rescheduled_at: NOW,
      decided_at: null,
      expires_at: NOW + 24 * HOUR,
    });

    // Telegram: editMessageText with Approve/Decline buttons + updated calendar day, then sendMessage reply with note
    const tgCalls = bot();
    expect(tgCalls.map((c) => c.method)).toEqual(['editMessageText', 'sendMessage']);
    expect(tgCalls[0].message_id).toBe(MSG);
    expect(String(tgCalls[0].text)).toContain('Wed 13 Jan · 14:00–15:00 UTC');
    expect(tgCalls[0].reply_markup).toEqual({
      inline_keyboard: [
        [
          { text: 'Approve', callback_data: 'a:pub-1' },
          { text: 'Decline', callback_data: 'd:pub-1' },
        ],
        [{ text: 'Open that day in Google Calendar', url: 'https://calendar.google.com/calendar/r/day/2027/1/13' }],
      ],
    });
    expect(String(tgCalls[1].text)).toContain('Ana Lee moved their request:');
    expect(String(tgCalls[1].text)).toContain('Flight shifted!');
    expect(tgCalls[1].reply_parameters).toEqual({ message_id: MSG, allow_sending_without_reply: true });

    // Rescheduled email sent with both manage links
    const sent = mails();
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toBe('Request updated for Wed, Jan 13');
    expect(String(sent[0].text)).toContain(`${SITE}/reschedule?id=pub-1&token=${token}`);
    expect(String(sent[0].text)).toContain(`${SITE}/cancel?id=pub-1&token=${token}`);
    expect(patches()).toEqual([]);
  });

  it('R12 active host decision claim (Approve/Decline in flight) returns 409 busy without touching Google or row', async () => {
    const { row: before, token } = await seed({ decided_at: NOW - CLAIM_MS + 1 });
    const res = await postReschedule({ id: 'pub-1', token, start: iso(START_NEW), tz: 'Europe/Paris' });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: 'busy', status: 'pending' });
    expect(await rowOf('pub-1')).toEqual(before);
    expect(calls).toEqual([]);
  });

  it('R13 race: host approves pending row while freeBusy runs -> 409 busy, nothing mutated or sent', async () => {
    const { token } = await seed();
    freeBusy = async () => {
      await env.DB.prepare("UPDATE bookings SET status = 'confirmed', gcal_event_id = 'evt-9', decided_at = ? WHERE public_id = 'pub-1'")
        .bind(NOW)
        .run();
      return busyAnswer([]);
    };
    const res = await postReschedule({ id: 'pub-1', token, start: iso(START_NEW), tz: 'Europe/Paris' });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: 'busy', status: 'confirmed' });
    expect(await rowOf('pub-1')).toMatchObject({ status: 'confirmed', start_utc: START_OLD, reschedule_count: 0 });
    expect(bot()).toEqual([]);
    expect(mails()).toEqual([]);
  });

  it('R14 pending overlap with another pending row within 15-min buffer -> 409 slot_taken', async () => {
    const { token } = await seed();
    await seed({ public_id: 'pub-other', start_utc: START_NEW + 60 * MIN, end_utc: START_NEW + 120 * MIN, guest_email: 'other@example.com' });
    const res = await postReschedule({ id: 'pub-1', token, start: iso(START_NEW), tz: 'Europe/Paris' });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: 'slot_taken' });
  });

  it('R14b pending request already past expires_at (before cron runs) cannot be revived via reschedule', async () => {
    for (const [id, expiresAt] of [
      ['pub-exp-eq', NOW],
      ['pub-exp-past', NOW - MIN],
    ] as const) {
      const { row: before, token } = await seed({ public_id: id, expires_at: expiresAt });
      const getRes = await getReschedule(id, token);
      expect(getRes.status).toBe(200);
      expect(getRes.body).toMatchObject({ status: 'expired', canReschedule: false, reason: null });

      const slotsRes = await getRescheduleSlots(id, token, D1, D2);
      expect(slotsRes.status).toBe(200);
      expect(slotsRes.body.slots).toEqual([]);

      const postRes = await postReschedule({ id, token, start: iso(START_NEW), tz: 'Europe/Paris' });
      expect(postRes.status).toBe(409);
      expect(postRes.body).toMatchObject({ error: 'not_reschedulable', status: 'expired' });
      expect(await rowOf(id)).toEqual(before);
    }
    expect(calls).toEqual([]);
  });

  it('R14c SQL guard expires_at > now rejects pending row that expires mid-request', async () => {
    const { token } = await seed({ expires_at: NOW + 1 });
    freeBusy = async () => {
      await env.DB.prepare("UPDATE bookings SET expires_at = ? WHERE public_id = 'pub-1'").bind(NOW).run();
      return busyAnswer([]);
    };
    const res = await postReschedule({ id: 'pub-1', token, start: iso(START_NEW), tz: 'Europe/Paris' });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: 'not_reschedulable', status: 'expired' });
    expect((await rowOf('pub-1'))?.start_utc).toBe(START_OLD);
    expect(bot()).toEqual([]);
    expect(mails()).toEqual([]);
  });
});

describe('POST /api/reschedule: confirmed branch', () => {
  const CONFIRMED_BASE: Json = {
    status: 'confirmed',
    gcal_event_id: 'evt-1',
    meet_url: 'https://meet.google.com/abc-defg-hij',
    decided_at: NOW - HOUR,
  };

  it('R15 moves confirmed call directly: PATCHes Google, updates D1, edits + replies Telegram, no redundant Resend email', async () => {
    const { token } = await seed(CONFIRMED_BASE);
    const res = await postReschedule({
      id: 'pub-1',
      token,
      start: iso(START_NEW),
      tz: 'Australia/Sydney',
      note: 'Moving to tomorrow afternoon',
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: 'confirmed',
      type: 60,
      start: iso(START_NEW),
      end: iso(END_NEW),
      guestTz: 'Australia/Sydney',
      rescheduleCount: 1,
      maxReschedules: 2,
    });

    const p = patches();
    expect(p).toHaveLength(1);
    expect(p[0].url).toBe(`${EVENT_URL}evt-1?sendUpdates=all`);
    expect(JSON.parse(p[0].body)).toEqual({
      start: { dateTime: new Date(START_NEW).toISOString() },
      end: { dateTime: new Date(END_NEW).toISOString() },
    });

    expect(await rowOf('pub-1')).toMatchObject({
      status: 'confirmed',
      start_utc: START_NEW,
      end_utc: END_NEW,
      guest_tz: 'Australia/Sydney',
      reschedule_count: 1,
      rescheduled_at: NOW,
      meet_url: 'https://meet.google.com/abc-defg-hij',
    });

    const tgCalls = bot();
    expect(tgCalls.map((c) => c.method)).toEqual(['editMessageText', 'sendMessage']);
    expect(String(tgCalls[0].text)).toContain('Rescheduled by the guest.');
    expect(String(tgCalls[1].text)).toBe('Ana Lee rescheduled 10:00–11:00 on Tue 12 Jan → 14:00–15:00 on Wed 13 Jan\nMoving to tomorrow afternoon');
    expect(tgCalls[1].reply_parameters).toEqual({ message_id: MSG, allow_sending_without_reply: true });
    expect(mails()).toEqual([]); // Google sendUpdates=all notifies the guest
  });

  it('R16 enforces max 2 reschedules per booking: move #1 and #2 succeed, move #3 returns 409 limit_reached', async () => {
    const { token } = await seed(CONFIRMED_BASE);
    const slot2 = at(day(10), '11:00');
    const slot3 = at(day(11), '11:00');

    expect((await postReschedule({ id: 'pub-1', token, start: iso(START_NEW), tz: 'Europe/Paris' })).status).toBe(200);
    expect((await postReschedule({ id: 'pub-1', token, start: iso(slot2), tz: 'Europe/Paris' })).status).toBe(200);
    expect((await rowOf('pub-1'))?.reschedule_count).toBe(2);

    const third = await postReschedule({ id: 'pub-1', token, start: iso(slot3), tz: 'Europe/Paris' });
    expect(third.status).toBe(409);
    expect(third.body).toMatchObject({ error: 'limit_reached' });
    expect((await getReschedule('pub-1', token)).body).toMatchObject({ canReschedule: false, reason: 'limit_reached', rescheduleCount: 2 });
  });

  it('R17 Google PATCH 500 -> 500 server, D1 row unchanged, no Telegram sent', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    patchEvent = () => new Response('google down', { status: 500 });
    const { row: before, token } = await seed(CONFIRMED_BASE);
    const res = await postReschedule({ id: 'pub-1', token, start: iso(START_NEW), tz: 'Europe/Paris' });
    expect(res.status).toBe(500);
    expect(await rowOf('pub-1')).toEqual(before);
    expect(bot()).toEqual([]);
  });

  it('R18 race on confirmed booking: parallel reschedule wins while ours PATCHes -> reverts Google to winner time and returns 409 busy', async () => {
    const { token } = await seed(CONFIRMED_BASE);
    const winnerStart = at(day(10), '15:00');
    const winnerEnd = winnerStart + 60 * MIN;
    let patchCount = 0;
    patchEvent = async () => {
      patchCount += 1;
      if (patchCount === 1) {
        await env.DB.prepare('UPDATE bookings SET start_utc = ?, end_utc = ?, reschedule_count = 1 WHERE public_id = ?')
          .bind(winnerStart, winnerEnd, 'pub-1')
          .run();
      }
      return Response.json({ id: 'evt-1' });
    };

    const res = await postReschedule({ id: 'pub-1', token, start: iso(START_NEW), tz: 'Europe/Paris' });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: 'busy', status: 'confirmed' });

    const p = patches();
    expect(p).toHaveLength(2);
    expect(JSON.parse(p[1].body)).toEqual({
      start: { dateTime: new Date(winnerStart).toISOString() },
      end: { dateTime: new Date(winnerEnd).toISOString() },
    });
    expect(bot()).toEqual([]);
  });

  it('R19 race on confirmed booking: parallel cancel while ours PATCHes -> returns 409 busy and does NOT revert deleted Google event', async () => {
    const { token } = await seed(CONFIRMED_BASE);
    patchEvent = async () => {
      await env.DB.prepare("UPDATE bookings SET status = 'cancelled', decided_at = ? WHERE public_id = 'pub-1'").bind(NOW).run();
      return Response.json({ id: 'evt-1' });
    };
    const res = await postReschedule({ id: 'pub-1', token, start: iso(START_NEW), tz: 'Europe/Paris' });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: 'busy', status: 'cancelled' });
    expect(patches()).toHaveLength(1); // no revert PATCH on cancelled event
    expect(bot()).toEqual([]);
  });

  it('R20 compensation: D1 UPDATE throws before applying -> reverts Google event to old time and returns 500', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { token } = await seed(CONFIRMED_BASE);
    const faultyDb = new Proxy(env.DB, {
      get: (db, key) =>
        key !== 'prepare'
          ? Reflect.get(db, key)
          : (sql: string) => {
              const stmt = db.prepare(sql);
              if (!sql.includes('SET start_utc')) return stmt;
              const bind = stmt.bind.bind(stmt);
              return Object.assign(stmt, {
                bind: (...vals: unknown[]) =>
                  Object.assign(bind(...vals), {
                    first: async () => {
                      throw new Error('D1 transient write error');
                    },
                  }),
              });
            },
    });
    const res = await postReschedule(
      { id: 'pub-1', token, start: iso(START_NEW), tz: 'Europe/Paris' },
      { env: { ...PROD, DB: faultyDb } },
    );
    expect(res.status).toBe(500);
    const p = patches();
    expect(p).toHaveLength(2);
    expect(JSON.parse(p[1].body)).toEqual({
      start: { dateTime: new Date(START_OLD).toISOString() },
      end: { dateTime: new Date(END_OLD).toISOString() },
    });
  });

  it('R20b race between two confirmed bookings moving into overlapping slot (stale freeBusy): second gets 409 slot_taken and reverts Google', async () => {
    const { token } = await seed(CONFIRMED_BASE);
    // Another confirmed booking already occupies START_NEW in D1 while Google freeBusy is stubbed empty (simulating concurrent PATCHes)
    await seed({
      ...CONFIRMED_BASE,
      public_id: 'pub-other-confirmed',
      gcal_event_id: 'evt-other',
      guest_email: 'other@example.com',
      start_utc: START_NEW,
      end_utc: END_NEW,
    });
    const res = await postReschedule({ id: 'pub-1', token, start: iso(START_NEW), tz: 'Europe/Paris' });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: 'slot_taken' });
    expect((await rowOf('pub-1'))?.start_utc).toBe(START_OLD);
    // Reverted Google PATCH back to START_OLD
    const p = patches();
    expect(p).toHaveLength(2);
    expect(JSON.parse(p[1].body)).toEqual({
      start: { dateTime: new Date(START_OLD).toISOString() },
      end: { dateTime: new Date(END_OLD).toISOString() },
    });
    expect(bot()).toEqual([]);
  });
});

describe('excludeBookingId & excludeExactBusyBlock (dailyCap & fail-closed busy)', () => {
  it('R21 moving within a day already at dailyCap (3/3 including self) succeeds; moving to another full day fails 409 slot_taken', async () => {
    // D1 has 3 bookings total (including pub-1 itself) -> dailyCap=3 is full for new guests, but pub-1 can move on D1!
    const { token } = await seed({ public_id: 'pub-1', status: 'confirmed', gcal_event_id: 'evt-1', start_utc: at(D1, '10:00') });
    await seed({ public_id: 'pub-d1-2', status: 'confirmed', start_utc: at(D1, '12:00'), guest_email: 'b@example.com' });
    await seed({ public_id: 'pub-d1-3', status: 'confirmed', start_utc: at(D1, '15:00'), guest_email: 'c@example.com' });
    // D2 has 3 OTHER bookings -> full for pub-1
    await seed({ public_id: 'pub-d2-1', status: 'confirmed', start_utc: at(D2, '09:00'), guest_email: 'd@example.com' });
    await seed({ public_id: 'pub-d2-2', status: 'confirmed', start_utc: at(D2, '11:00'), guest_email: 'e@example.com' });
    await seed({ public_id: 'pub-d2-3', status: 'confirmed', start_utc: at(D2, '13:00'), guest_email: 'f@example.com' });

    // Google freeBusy includes pub-1's own exact block [10:00, 11:00]
    freeBusy = () => busyAnswer([[at(D1, '10:00'), at(D1, '11:00')]]);

    const slotsRes = await getRescheduleSlots('pub-1', token, D1, D2);
    expect(slotsRes.status).toBe(200);
    const starts = (slotsRes.body.slots as Array<{ start: string }>).map((s) => s.start);
    expect(starts).toContain(iso(at(D1, '13:30')));
    expect(starts).toContain(iso(at(D1, '10:30'))); // adjacent to own exact block is free!
    expect(starts).not.toContain(iso(at(D1, '10:00'))); // current slot itself omitted
    expect(starts.some((s) => s.startsWith(D2))).toBe(false); // D2 is full (3 other bookings)

    // Move on same full day D1 succeeds
    const sameDay = await postReschedule({ id: 'pub-1', token, start: iso(at(D1, '13:30')), tz: 'Europe/Paris' });
    expect(sameDay.status).toBe(200);

    // Move to full day D2 fails
    const otherFullDay = await postReschedule({ id: 'pub-1', token, start: iso(at(D2, '15:30')), tz: 'Europe/Paris' });
    expect(otherFullDay.status).toBe(409);
    expect(otherFullDay.body).toMatchObject({ error: 'slot_taken' });
  });

  it('R22 excludeExactBusyBlock is fail-closed: removes at most one exact match, keeps merged/wider blocks and second calendar duplicates', () => {
    const target = { start: START_OLD, end: END_OLD };
    // Exact match removed
    expect(excludeExactBusyBlock([target], target)).toEqual([]);
    // Merged wider block kept (fail-closed)
    const merged = { start: START_OLD - 30 * MIN, end: END_OLD };
    expect(excludeExactBusyBlock([merged], target)).toEqual([merged]);
    // Duplicate exact block from second calendar: removes only ONE, keeps the other
    expect(excludeExactBusyBlock([target, target], target)).toEqual([target]);
  });
});

describe('Validation, security, paused state, and plain-text safety', () => {
  it('R23 origin, size, JSON, bad fields, same_time, and paused checks', async () => {
    const { token } = await seed();
    expect((await postReschedule({ id: 'pub-1', token, start: iso(START_NEW), tz: 'Europe/Paris' }, { origin: 'https://evil.example' })).status).toBe(403);
    expect(
      (await postReschedule(undefined, { raw: JSON.stringify({ id: 'pub-1', token }), headers: { 'content-length': '20001' } })).status,
    ).toBe(413);
    expect((await postReschedule(undefined, { raw: '{bad' })).status).toBe(400);
    expect((await postReschedule({ id: 'pub-1', token, start: iso(START_NEW), tz: 'Europe/Paris', note: 123 })).status).toBe(400);
    expect((await postReschedule({ id: 'pub-1', token, start: '2027-02-30T03:00:00Z', tz: 'Europe/Paris' })).status).toBe(400);
    expect((await postReschedule({ id: 'pub-1', token, start: iso(START_NEW), tz: 'Mars/Base' })).status).toBe(400);
    expect((await postReschedule({ id: 'pub-1', token, start: iso(START_NEW), tz: 'Europe/Paris', note: 'x'.repeat(501) })).status).toBe(400);
    expect((await postReschedule({ id: 'pub-1', token, start: iso(START_OLD), tz: 'Europe/Paris' })).body).toMatchObject({ error: 'same_time' });

    // Paused schedule blocks reschedule fail-closed
    await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('bookings_paused', '1', ?)").bind(NOW).run();
    const pausedRes = await postReschedule({ id: 'pub-1', token, start: iso(START_NEW), tz: 'Europe/Paris' });
    expect(pausedRes.status).toBe(409);
    expect(pausedRes.body).toMatchObject({ error: 'paused' });
  });

  it('R24 plain-text safety: HTML payloads in guest name and note are escaped in email HTML and unparsed in Telegram', async () => {
    const xss = '<script>alert(1)</script> & "quoted"';
    const { token } = await seed({ guest_name: xss });
    const res = await postReschedule({ id: 'pub-1', token, start: iso(START_NEW), tz: 'Europe/Paris', note: xss });
    expect(res.status).toBe(200);

    // Email HTML escapes everything; plain text preserves raw text
    const sent = mails()[0];
    expect(String(sent.html)).not.toContain('<script');
    expect(String(sent.html)).toContain('&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;quoted&quot;');
    expect(String(sent.text)).toContain(xss);

    // Telegram has no parse_mode or entities
    for (const call of bot()) {
      expect(call).not.toHaveProperty('parse_mode');
      expect(call).not.toHaveProperty('entities');
    }

    // Direct email template check for receivedEmail with rescheduleUrl and rescheduledEmail
    const rec = receivedEmail(
      { guest_name: xss, guest_tz: 'UTC', type: 30, start_utc: START_OLD, end_utc: START_OLD + 30 * MIN, created_at: NOW, expires_at: NOW + 24 * HOUR },
      `${SITE}/cancel?id=a&token=b`,
      `${SITE}/reschedule?id=a&token=b`,
    );
    expect(rec.html).toContain('href="https://book.example.com/reschedule?id=a&amp;token=b"');
    expect(rec.html).toContain('href="https://book.example.com/cancel?id=a&amp;token=b"');
    expect(rec.html).not.toContain('<script');
    const resch = rescheduledEmail(
      { guest_name: xss, guest_tz: 'UTC', type: 30, start_utc: START_NEW, end_utc: START_NEW + 30 * MIN, created_at: NOW - 10 * HOUR, expires_at: NOW + 24 * HOUR, rescheduled_at: NOW },
      `${SITE}/cancel?id=a&token=b`,
      `${SITE}/reschedule?id=a&token=b`,
    );
    expect(resch.text).toContain('reply within 24 hours');
    expect(resch.html).not.toContain('<script');
  });

  it('R25 client pure state mappers cover all 6 UI states cleanly', () => {
    const baseData = {
      status: 'confirmed',
      canReschedule: true,
      reason: null,
      type: 60,
      start: iso(START_OLD),
      end: iso(END_OLD),
      guestTz: 'Asia/Ho_Chi_Minh',
      rescheduleCount: 0,
      maxReschedules: 2,
      noticeHours: 24,
    };
    expect(rescheduleView({ status: 200, data: baseData }).kind).toBe('ready');
    expect(rescheduleView({ status: 200, data: { ...baseData, canReschedule: false, reason: 'past' } })).toMatchObject({ kind: 'blocked', reason: 'past' });
    expect(rescheduleView({ status: 200, data: { ...baseData, canReschedule: false, reason: 'too_close' } })).toMatchObject({ kind: 'blocked', reason: 'too_close' });
    expect(rescheduleView({ status: 200, data: { ...baseData, canReschedule: false, reason: 'limit_reached' } })).toMatchObject({ kind: 'blocked', reason: 'limit_reached' });
    expect(rescheduleView({ status: 200, data: { ...baseData, status: 'cancelled', canReschedule: false } })).toMatchObject({ kind: 'terminal', status: 'cancelled' });
    expect(rescheduleView({ status: 404, data: { error: 'not_found' } })).toEqual({ kind: 'invalid' });
    expect(rescheduleView(null)).toEqual({ kind: 'failed' });

    expect(rescheduleOutcome({ status: 200, data: { ...baseData, start: iso(START_NEW), end: iso(END_NEW), rescheduleCount: 1 } }).kind).toBe('success');
    expect(rescheduleOutcome({ status: 409, data: { error: 'slot_taken', message: 'Taken' } })).toEqual({ kind: 'slot_taken', message: 'Taken' });
    expect(rescheduleOutcome({ status: 409, data: { error: 'limit_reached', message: 'Max' } })).toEqual({ kind: 'blocked', reason: 'limit_reached', message: 'Max' });
    expect(rescheduleOutcome({ status: 409, data: { error: 'not_reschedulable', status: 'expired' } }).kind).toBe('terminal');
    expect(rescheduleOutcome({ status: 404, data: { error: 'not_found' } })).toEqual({ kind: 'invalid' });
    expect(rescheduleOutcome(null).kind).toBe('error');
  });
});
