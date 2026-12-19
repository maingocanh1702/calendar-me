// Integration tests for Telegram /busy interactive picker, 1-line command,
// RRULE presets & custom weekdays, atomic claim & deterministic ID reconciliation, concurrent races,
// revision-bound out-of-order edit protection, ownership-checked cancel cleanup, overlap warnings,
// list/remove (1-off & series confirm + pre-delete claim), DEV_MODE /api/slots sync & privacy,
// /status, /troubleshoot truncation, and cron retention.
import { applyD1Migrations, createExecutionContext, createScheduledController, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HOST_TIME_ZONE, HOST_TIME_ZONE_LABEL, RETENTION_MS } from '../src/data/meet';
import { BUSY_DRAFT_TTL_MS } from '../src/worker/lib/busy-rules';
import type { BusyBlockRow, BusyDraftRow } from '../src/worker/lib/db';
import type { Env } from '../src/worker/lib/env';
import { sha256Hex } from '../src/worker/lib/security';
import { formatInZone, hostTimeToMs } from '../src/worker/lib/time';

type Worker = (typeof import('../src/worker/index'))['default'];
type Json = Record<string, unknown>;
type Call = { url: string; method: string; body: string };

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
// Fri 8 Jan 2027, 12:00 host time
const NOW = hostTimeToMs('2027-01-08', 12 * 60);
const SITE = 'https://book.example.com';
const LOCAL = 'http://localhost';
const OWNER = 424242;
const SECRET = 'test-webhook-secret';
const BOT = 'test-bot-token';
const BOT_API = `https://api.telegram.org/bot${BOT}/`;
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FREEBUSY_URL = 'https://www.googleapis.com/calendar/v3/freeBusy';
const BUSY_INSERT_URL = 'https://www.googleapis.com/calendar/v3/calendars/primary/events?sendUpdates=none';
const EVENT_URL = 'https://www.googleapis.com/calendar/v3/calendars/primary/events/';
const PICKER_MSG = 500;
const OP = 'testop01';
const OWN_MSG = 600;
const D = '2027-01-12'; // Tue 12 Jan 2027

const PROD: Env = {
  ...env,
  DEV_MODE: undefined,
  SITE_URL: SITE,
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

let worker: Worker;
let calls: Call[];
let renderedMarkups: Map<number, unknown>;
let busyInsert: (body: Record<string, unknown>) => Response | Promise<Response>;
let busyGet: (eventId: string) => Response | Promise<Response>;
let busyDelete: (eventId: string) => Response | Promise<Response>;
let freeBusy: () => Response | Promise<Response>;
let busyEventsList: (calendarId: string) => Response | Promise<Response>;

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM busy_blocks'),
    env.DB.prepare('DELETE FROM busy_command_dedup'),
    env.DB.prepare('DELETE FROM busy_picker_ops'),
    env.DB.prepare('DELETE FROM busy_drafts'),
    env.DB.prepare('DELETE FROM bookings'),
    env.DB.prepare('DELETE FROM settings'),
    env.DB.prepare('DELETE FROM date_overrides'),
    env.DB.prepare('DELETE FROM dev_outbox'),
  ]);
  await env.DB.prepare(
    `INSERT INTO busy_picker_ops (op_id, tg_message_id, status, created_at, expires_at, closed_at)
     VALUES (?, ?, 'open', ?, ?, NULL)`,
  )
    .bind(OP, PICKER_MSG, NOW, NOW + BUSY_DRAFT_TTL_MS)
    .run();
  calls = [];
  renderedMarkups = new Map();
  let evtSeq = 0;
  busyInsert = (body) => Response.json({ id: typeof body.id === 'string' ? body.id : `gcal-busy-${++evtSeq}` });
  busyGet = () => new Response(null, { status: 404 });
  busyDelete = () => new Response(null, { status: 204 });
  freeBusy = () => Response.json({ calendars: { primary: { busy: [] } } });
  busyEventsList = () => Response.json({ items: [] });
  vi.stubGlobal('fetch', async (resource: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(resource, init);
    const bodyText = await request.text();
    const call = { url: request.url, method: request.method, body: bodyText };
    calls.push(call);
    if (call.url === TOKEN_URL) return Response.json({ access_token: 'test-access', expires_in: 3600 });
    if (call.url === FREEBUSY_URL) return freeBusy();
    const listMatch = /^https:\/\/www\.googleapis\.com\/calendar\/v3\/calendars\/([^/]+)\/events\?/.exec(call.url);
    if (listMatch && call.method === 'GET') {
      return busyEventsList(decodeURIComponent(listMatch[1]));
    }
    if (call.url === BUSY_INSERT_URL && call.method === 'POST') return busyInsert(JSON.parse(bodyText) as Record<string, unknown>);
    if (call.url.startsWith(EVENT_URL) && call.method === 'GET') {
      const eventId = decodeURIComponent(call.url.slice(EVENT_URL.length).split('?')[0]);
      return busyGet(eventId);
    }
    if (call.url.startsWith(EVENT_URL) && call.method === 'DELETE') {
      const eventId = decodeURIComponent(call.url.slice(EVENT_URL.length).split('?')[0]);
      return busyDelete(eventId);
    }
    if (call.url.startsWith(BOT_API)) {
      const parsed = JSON.parse(bodyText) as { message_id?: number; reply_markup?: unknown };
      if (call.url.endsWith('/sendMessage')) {
        const sentId = 900 + calls.length;
        if (parsed.reply_markup !== undefined) renderedMarkups.set(sentId, parsed.reply_markup);
        return Response.json({ ok: true, result: { message_id: sentId } });
      }
      if (call.url.endsWith('/editMessageText') && typeof parsed.message_id === 'number') {
        renderedMarkups.set(parsed.message_id, parsed.reply_markup);
      }
      return Response.json({ ok: true, result: true });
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

const bot = (): Array<Json & { method: string }> =>
  calls.filter((c) => c.url.startsWith(BOT_API)).map((c) => ({ method: c.url.slice(BOT_API.length), ...(JSON.parse(c.body) as Json) }));
const busyInserts = () => calls.filter((c) => c.url === BUSY_INSERT_URL && c.method === 'POST');
const busyDeletes = () => calls.filter((c) => c.url.startsWith(EVENT_URL) && c.method === 'DELETE');
const allBlocks = async () => (await env.DB.prepare('SELECT * FROM busy_blocks ORDER BY id').all<BusyBlockRow>()).results;
const draftOf = (msgId = PICKER_MSG) =>
  env.DB.prepare('SELECT * FROM busy_drafts WHERE tg_message_id = ?').bind(msgId).first<BusyDraftRow>();
const revOf = async (msgId = PICKER_MSG) => (await draftOf(msgId))!.revision;
async function seedOp(opId: string, msgId: number, nowMs = Date.now()) {
  await env.DB.prepare(
    `INSERT INTO busy_picker_ops (op_id, tg_message_id, status, created_at, expires_at, closed_at)
     VALUES (?, ?, 'open', ?, ?, NULL)`,
  )
    .bind(opId, msgId, nowMs, nowMs + BUSY_DRAFT_TTL_MS)
    .run();
}
const outbox = async () =>
  (await env.DB.prepare('SELECT kind, payload FROM dev_outbox ORDER BY id').all<{ kind: string; payload: string }>()).results;

async function hook(update: unknown, o: { env?: Env; secret?: string | null } = {}) {
  const mode = o.env ?? PROD;
  const headers = new Headers({ 'content-type': 'application/json' });
  if (o.secret !== null) headers.set('x-telegram-bot-api-secret-token', o.secret ?? SECRET);
  const base = mode.DEV_MODE === '1' ? LOCAL : SITE;
  const res = await worker.fetch(
    new Request(`${base}/api/telegram`, { method: 'POST', headers, body: JSON.stringify(update) }),
    mode,
    createExecutionContext(),
  );
  return { status: res.status, body: (await res.json()) as Json };
}

const msg = (
  text: string,
  o: { id?: number; from?: number; chat?: number; to?: number; replyMarkup?: unknown } = {},
) => {
  const markup = o.to === undefined ? undefined : o.replyMarkup === null ? undefined : (o.replyMarkup ?? renderedMarkups.get(o.to));
  return {
    update_id: 100,
    message: {
      message_id: o.id ?? OWN_MSG,
      from: { id: o.from ?? OWNER, is_bot: false, first_name: 'Owner' },
      chat: { id: o.chat ?? OWNER, type: 'private' },
      date: 1,
      text,
      ...(o.to === undefined
        ? {}
        : {
            reply_to_message: {
              message_id: o.to,
              chat: { id: OWNER },
              date: 1,
              ...(markup !== undefined ? { reply_markup: markup } : {}),
            },
          }),
    },
  };
};

let cqSeq = 0;
const press = (data: string, o: { id?: string; msgId?: number; from?: number; chat?: number } = {}) => ({
  update_id: 101,
  callback_query: {
    id: o.id ?? `cq-${++cqSeq}`,
    from: { id: o.from ?? OWNER, is_bot: false, first_name: 'Owner' },
    message: { message_id: o.msgId ?? PICKER_MSG, chat: { id: o.chat ?? OWNER, type: 'private' }, date: 1, text: 'Picker' },
    chat_instance: '1',
    data,
  },
});

async function seedBooking(overrides: Record<string, unknown> = {}) {
  const start = hostTimeToMs(D, 14 * 60);
  const row: Record<string, unknown> = {
    public_id: `bk-${crypto.randomUUID().slice(0, 8)}`,
    type: 30,
    start_utc: start,
    end_utc: start + 30 * MIN,
    guest_name: 'Minh Tran',
    guest_email: 'minh@example.com',
    guest_tz: 'UTC',
    language: 'en',
    topic: 'Swapping stories about books and travel',
    status: 'confirmed',
    cancel_token_hash: 'h-seed',
    ip_hash: 'ip-seed',
    created_at: NOW - HOUR,
    expires_at: NOW + DAY,
    decided_at: NOW - 30 * MIN,
    ...overrides,
  };
  const keys = Object.keys(row);
  await env.DB.prepare(`INSERT INTO bookings (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
    .bind(...Object.values(row))
    .run();
}

describe('Telegram /busy end-to-end & edge cases', () => {
  it('TB1 full interactive picker (/busy -> date -> start -> duration -> Save) creates opaque private Google event & D1 row, plain text only', async () => {
    expect(await hook(msg('/busy'))).toEqual({ status: 200, body: { ok: true } });
    expect(bot()[0].text).toContain('Step 1 of 4');
    const step1Markup = JSON.stringify(bot()[0].reply_markup);
    const opMatch = /b:dt:2027-01-08:([A-Za-z0-9_-]{6,16})/.exec(step1Markup);
    expect(opMatch).not.toBeNull();
    const realOp = opMatch![1];
    const realMsgId = 900 + calls.length;

    calls = [];
    await hook(press(`b:d:1:${realOp}`, { msgId: realMsgId }));
    expect(JSON.stringify(bot()[0].reply_markup)).toContain(`b:dt:2027-01-15:${realOp}`);

    calls = [];
    await hook(press(`b:dt:${D}:${realOp}`, { msgId: realMsgId }));
    expect(bot()[0].text).toContain('Step 2 of 4');
    expect(JSON.stringify(bot()[0].reply_markup)).toContain(`b:s:${D}:840:${realOp}`);
    expect(JSON.stringify(bot()[0].reply_markup)).toContain(`b:all:${D}:${realOp}`);

    calls = [];
    await hook(press(`b:s:${D}:840:${realOp}`, { msgId: realMsgId })); // 14:00
    expect(bot()[0].text).toContain('Step 3 of 4');
    expect(JSON.stringify(bot()[0].reply_markup)).toContain(`b:e:${D}:840:960:${realOp}`);

    calls = [];
    await hook(press(`b:e:${D}:840:960:${realOp}`, { msgId: realMsgId })); // 14:00-16:00
    expect(bot()[0].text).toContain('Step 4 of 4');
    const rev = await revOf(realMsgId);
    expect(await draftOf(realMsgId)).toMatchObject({ step: 'review', op_id: realOp, host_date: D, start_min: 840, end_min: 960 });

    calls = [];
    await hook(press(`b:ok:${realOp}:${rev}`, { msgId: realMsgId }));
    expect(busyInserts()).toHaveLength(1);
    const body = JSON.parse(busyInserts()[0].body) as Record<string, unknown>;
    expect(body).toMatchObject({
      summary: 'Busy',
      transparency: 'opaque',
      visibility: 'private',
      start: { dateTime: new Date(hostTimeToMs(D, 840)).toISOString(), timeZone: HOST_TIME_ZONE },
      end: { dateTime: new Date(hostTimeToMs(D, 960)).toISOString(), timeZone: HOST_TIME_ZONE },
    });
    expect(String(body.id)).toMatch(/^[a-v0-9]{34}$/);
    expect(body).not.toHaveProperty('attendees');
    expect(body).not.toHaveProperty('conferenceData');

    const blocks = await allBlocks();
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      status: 'active',
      title: 'Busy',
      gcal_event_id: body.id,
      tg_message_id: realMsgId,
      dedup_key: `picker:${realMsgId}`,
      removed_at: null,
    });
    expect((await draftOf(realMsgId))?.step).toBe('saved');
    expect(bot().every((b) => !('parse_mode' in b))).toBe(true);
    expect(JSON.stringify(bot()[0].reply_markup)).toContain(`b:rm:${blocks[0].public_id}`);
    expect(JSON.stringify(bot()[0].reply_markup)).toContain('calendar.google.com/calendar/r/day/2027/1/12');
  });

  it('TB2 Step 4 Reply attaches private task title (plain text) and rejects >120 chars without losing draft', async () => {
    await hook(press(`b:e:${D}:840:960:${OP}`));
    calls = [];

    await hook(msg('x'.repeat(121), { to: PICKER_MSG }));
    expect(bot()[0].text).toContain('120 characters');
    expect((await draftOf())?.step).toBe('review');
    expect(busyInserts()).toHaveLength(0);

    calls = [];
    await hook(msg('  Họp *team* <b>Q1</b>\u0007  ', { to: PICKER_MSG }));
    expect(busyInserts()).toHaveLength(1);
    const blocks = await allBlocks();
    expect(blocks[0].title).toBe('Họp *team* <b>Q1</b>');
    expect((await draftOf())?.step).toBe('saved');
    expect(bot().every((b) => !('parse_mode' in b))).toBe(true);
  });

  it('TB3 Repeat presets (wd4 on Sat shifts to Mon, switching back to once restores Sat) and Custom weekdays toggle create private RRULE events', async () => {
    await hook(press(`b:e:2027-01-09:540:600:${OP}`));
    await hook(press(`b:rep:${OP}:${await revOf()}`));
    calls = [];
    await hook(press(`b:rs:wd4:${OP}:${await revOf()}`));
    expect(bot()[0].text).toContain('Mon 11 Jan');
    expect(bot()[0].text).toContain('Weekdays · 4 weeks');
    expect(await draftOf()).toMatchObject({
      step: 'review',
      host_date: '2027-01-09',
      start_utc: hostTimeToMs('2027-01-11', 540),
    });

    // Switching back to "Once" restores original Saturday 2027-01-09 09:00
    calls = [];
    await hook(press(`b:rep:${OP}:${await revOf()}`));
    expect(JSON.stringify(bot()[0].reply_markup)).toContain('Weekly (Sat)');
    calls = [];
    await hook(press(`b:rs:once:${OP}:${await revOf()}`));
    expect(bot()[0].text).toContain('Sat 9 Jan');
    expect(await draftOf()).toMatchObject({
      step: 'review',
      host_date: '2027-01-09',
      start_utc: hostTimeToMs('2027-01-09', 540),
      recurrence_rule: null,
    });

    // Switch to Custom days -> toggle off Sat (bit 5), toggle on Mon (0), Wed (2), Fri (4) + Ongoing -> Done -> Save
    await hook(press(`b:rep:${OP}:${await revOf()}`));
    await hook(press(`b:rcm:${OP}:${await revOf()}`));
    await hook(press(`b:rc:5:${OP}`));
    await hook(press(`b:rc:0:${OP}`));
    await hook(press(`b:rc:2:${OP}`));
    await hook(press(`b:rc:4:${OP}`));
    await hook(press(`b:rw:0:${OP}`));
    calls = [];
    await hook(press(`b:rd:${OP}:${await revOf()}`));
    expect(bot()[0].text).toContain('Mon 11 Jan');
    expect(bot()[0].text).toContain('Weekly (Mon, Wed, Fri) · ongoing');

    calls = [];
    await hook(press(`b:ok:${OP}:${await revOf()}`));
    const body = JSON.parse(busyInserts()[0].body) as Record<string, unknown>;
    expect(body.recurrence).toEqual(['RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR']);
    expect(body.visibility).toBe('private');
    const blocks = await allBlocks();
    expect(blocks[0]).toMatchObject({
      status: 'active',
      start_utc: hostTimeToMs('2027-01-11', 540),
      recurrence_rule: 'FREQ=WEEKLY;BYDAY=MO,WE,FR',
      recurrence_end_utc: null,
    });
  });

  it('TB4 double-tap Save AND genuine simultaneous Save + Reply create at most 1 Google event (Edge Case #1)', async () => {
    await hook(press(`b:e:${D}:840:960:${OP}`));
    const rev1 = await revOf();
    calls = [];

    await Promise.all([hook(press(`b:ok:${OP}:${rev1}`, { id: 'cq-a' })), hook(press(`b:ok:${OP}:${rev1}`, { id: 'cq-b' }))]);
    expect(busyInserts()).toHaveLength(1);
    expect(await allBlocks()).toHaveLength(1);

    // Genuine simultaneous Save (b:ok) + Reply on a second picker message
    const PICKER_2 = 502;
    const OP2 = 'testop02';
    await seedOp(OP2, PICKER_2);
    await hook(press(`b:e:${D}:600:660:${OP2}`, { msgId: PICKER_2 }));
    const rev2 = await revOf(PICKER_2);
    calls = [];
    await Promise.all([
      hook(press(`b:ok:${OP2}:${rev2}`, { msgId: PICKER_2, id: 'cq-race' })),
      hook(msg('Simultaneous task title', { id: 602, to: PICKER_2 })),
    ]);
    expect(busyInserts()).toHaveLength(1);
    expect(await allBlocks()).toHaveLength(2);
  });

  it('TB5 GoogleError on createBusyEvent restores draft to review so retry succeeds; private title never logged (Edge Case #3)', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await hook(press(`b:e:${D}:840:960:${OP}`));
    calls = [];
    busyInsert = () => new Response('boom', { status: 500 });

    await hook(msg('Top secret medical appointment', { to: PICKER_MSG }));
    expect(bot()[0].text).toBe('Google error, try again');
    expect((await draftOf())?.step).toBe('review');
    const errLogs = errSpy.mock.calls.flat().join(' ');
    expect(errLogs).toContain('GoogleError');
    expect(errLogs).not.toContain('Top secret medical appointment');

    const firstId = (JSON.parse(busyInserts()[0].body) as Record<string, unknown>).id;
    calls = [];
    busyInsert = (body) => Response.json({ id: String(body.id) });
    await hook(msg('Top secret medical appointment', { to: PICKER_MSG }));
    expect((JSON.parse(busyInserts()[0].body) as Record<string, unknown>).id).toBe(firstId);
    const blocks = await allBlocks();
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ status: 'active', title: 'Top secret medical appointment', gcal_event_id: firstId });
  });

  it('TB6 D1 activateBusyBlock failure triggers compensation deleteBusyEvent, rotates op_public_id, and retry succeeds even when deleted event ID returns 409 (Edge Case #4)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await hook(press(`b:e:${D}:840:960:${OP}`));
    const rev = await revOf();
    const deletedIds = new Set<string>();
    busyInsert = (body) => {
      const id = String(body.id);
      if (deletedIds.has(id)) return Response.json({ error: { code: 409 } }, { status: 409 });
      return Response.json({ id });
    };
    busyGet = (eventId) =>
      deletedIds.has(eventId)
        ? Response.json({ id: eventId, status: 'cancelled' })
        : new Response(null, { status: 404 });
    busyDelete = (eventId) => {
      deletedIds.add(eventId);
      return new Response(null, { status: 204 });
    };
    calls = [];

    await env.DB.prepare(
      "CREATE TRIGGER fail_busy_activate BEFORE UPDATE OF status ON busy_blocks WHEN NEW.status = 'active' BEGIN SELECT RAISE(ABORT, 'd1 down'); END",
    ).run();
    try {
      const res = await hook(press(`b:ok:${OP}:${rev}`));
      expect(res.status).toBe(500);
    } finally {
      await env.DB.prepare('DROP TRIGGER fail_busy_activate').run();
    }
    expect(busyInserts()).toHaveLength(1);
    const createdId = String((JSON.parse(busyInserts()[0].body) as Record<string, unknown>).id);
    expect(busyDeletes()).toHaveLength(1);
    expect(busyDeletes()[0].url).toContain(`${createdId}?sendUpdates=none`);
    expect(await allBlocks()).toHaveLength(0);
    expect((await draftOf())?.step).toBe('review');

    // Retrying Save from the restored picker MUST use a brand-new event ID (never reusing deletedId -> 409)!
    calls = [];
    await hook(press(`b:ok:${OP}:${await revOf()}`));
    expect(busyInserts()).toHaveLength(1);
    const retryId = String((JSON.parse(busyInserts()[0].body) as Record<string, unknown>).id);
    expect(retryId).not.toBe(createdId);
    expect((await allBlocks())[0]).toMatchObject({ status: 'active', gcal_event_id: retryId });
  });

  it('TB7 leaving Step 4 via Back or Cancel prevents later replies from saving (Edge Case #7)', async () => {
    await hook(press(`b:e:${D}:840:960:${OP}`));
    expect((await draftOf())?.step).toBe('review');
    await hook(press(`b:back:${OP}:${await revOf()}`));
    expect((await draftOf())?.step).toBe('duration');

    calls = [];
    await hook(msg('Should not save on step 3', { to: PICKER_MSG }));
    expect(busyInserts()).toHaveLength(0);
    expect(bot()[0].text).toContain('Finish picking a date and time first');

    await hook(press(`b:all:${D}:${OP}`));
    expect((await draftOf())?.step).toBe('review');
    await hook(press(`b:x:${OP}`));
    expect((await draftOf())?.step).toBe('cancelled');

    calls = [];
    await hook(msg('Should not save after cancel', { to: PICKER_MSG }));
    expect(busyInserts()).toHaveLength(0);
    expect(bot()[0].text).toContain('Reply directly to a request message');
  });

  it('TB8 expired draft (>30m), past-time Save (marks cancelled cleanly), and stale past-time callbacks are rejected (Edge Cases #8 & #11)', async () => {
    await hook(press(`b:e:${D}:840:960:${OP}`));
    const rev1 = await revOf();
    vi.setSystemTime(NOW + BUSY_DRAFT_TTL_MS + 1000);

    calls = [];
    await hook(press(`b:ok:${OP}:${rev1}`));
    expect(busyInserts()).toHaveLength(0);
    expect(bot().some((b) => String(b.text ?? '').includes('expired'))).toBe(true);
    expect(await draftOf()).toBeNull();

    // Expired on Reply path too (fresh picker session)
    vi.setSystemTime(NOW);
    const EXP_MSG = 505;
    await seedOp('opexp002', EXP_MSG, NOW);
    await hook(press(`b:e:${D}:840:960:opexp002`, { msgId: EXP_MSG }));
    vi.setSystemTime(NOW + BUSY_DRAFT_TTL_MS + 1000);
    calls = [];
    await hook(msg('Task after expiry', { to: EXP_MSG }));
    expect(busyInserts()).toHaveLength(0);
    expect(bot().some((b) => String(b.text ?? '').includes('expired'))).toBe(true);

    // Slot passes while draft is still unexpired
    const PASS_MSG = 506;
    const t20 = hostTimeToMs('2027-01-08', 12 * 60 + 20);
    vi.setSystemTime(t20);
    await seedOp('oppass03', PASS_MSG, t20);
    await hook(press('b:e:2027-01-08:750:780:oppass03', { msgId: PASS_MSG })); // 12:30-13:00
    const revPass = await revOf(PASS_MSG);
    vi.setSystemTime(hostTimeToMs('2027-01-08', 13 * 60 + 5));
    await env.DB.batch([
      env.DB.prepare('UPDATE busy_drafts SET expires_at = ? WHERE tg_message_id = ?').bind(
        hostTimeToMs('2027-01-08', 13 * 60 + 30),
        PASS_MSG,
      ),
      env.DB.prepare('UPDATE busy_picker_ops SET expires_at = ? WHERE op_id = ?').bind(
        hostTimeToMs('2027-01-08', 13 * 60 + 30),
        'oppass03',
      ),
    ]);
    calls = [];
    await hook(press(`b:ok:oppass03:${revPass}`, { msgId: PASS_MSG }));
    expect(busyInserts()).toHaveLength(0);
    expect((await draftOf(PASS_MSG))?.step).toBe('cancelled');

    // Stale date callback from yesterday
    vi.setSystemTime(NOW);
    await seedOp('oppast04', 599, NOW);
    calls = [];
    await hook(press('b:dt:2027-01-07:oppast04', { msgId: 599 }));
    expect(bot()[0].text).toContain('no longer valid');
  });

  it('TB9 1-line /busy (1-off, range, recurring auto-advance) + dedup_key prevents duplicate on webhook retry (Edge Cases #2 & #12)', async () => {
    await hook(msg('/busy weekdays 09:00-09:30 Standup', { id: 701 }));
    expect(busyInserts()).toHaveLength(1);
    expect(bot()[0].text).toContain('First occurrence: Mon 11 Jan');
    expect((await allBlocks())[0]).toMatchObject({ status: 'active', title: 'Standup', dedup_key: 'cmd:701' });

    calls = [];
    await hook(msg('/busy weekdays 09:00-09:30 Standup', { id: 701 }));
    expect(busyInserts()).toHaveLength(0);
    expect(bot()).toHaveLength(0);
    expect(await allBlocks()).toHaveLength(1);

    calls = [];
    await hook(msg('/busy 2027-01-12..2027-01-14 14:00-16:00 Offsite', { id: 702 }));
    expect(busyInserts()).toHaveLength(1);
    expect(JSON.parse(busyInserts()[0].body)).toMatchObject({ recurrence: ['RRULE:FREQ=DAILY;COUNT=3'], visibility: 'private' });
  });

  it('TB10 overlap warning lists overlapping pending/confirmed bookings without cancelling them (Edge Case #14)', async () => {
    await seedBooking({ public_id: 'bk-conf', status: 'confirmed', guest_name: 'Minh Tran' });
    await seedBooking({
      public_id: 'bk-pend',
      status: 'pending',
      guest_name: 'Lan Pham',
      start_utc: hostTimeToMs('2027-01-13', 14 * 60),
      end_utc: hostTimeToMs('2027-01-13', 14 * 60 + 30),
    });

    await hook(msg('/busy 2027-01-12..2027-01-13 13:30-15:00 Workshop', { id: 710 }));
    expect(await allBlocks()).toHaveLength(1);
    expect(bot()[0].text).toContain('not cancelled');
    expect(bot()[0].text).toContain('Minh Tran (confirmed)');
    expect(bot()[0].text).toContain('Lan Pham (pending)');

    const statuses = (await env.DB.prepare('SELECT public_id, status FROM bookings ORDER BY public_id').all()).results;
    expect(statuses).toEqual([
      { public_id: 'bk-conf', status: 'confirmed' },
      { public_id: 'bk-pend', status: 'pending' },
    ]);
  });

  it('TB11 /busy list + Remove: 1-off immediate, recurring 2-step confirm + Back, Google 404 OK, double-tap idempotent (Edge Cases #5 & #6)', async () => {
    await hook(msg(`/busy ${D} 14:00-15:00 One-off task`, { id: 720 }));
    await hook(msg('/busy daily 16:00-17:00 x3d Series task', { id: 721 }));
    const [oneOff, series] = await allBlocks();

    calls = [];
    await hook(msg('/busy list', { id: 722 }));
    expect(bot()[0].text).toContain('One-off task');
    expect(bot()[0].text).toContain('Series task');

    calls = [];
    busyDelete = () => new Response(null, { status: 404 });
    await hook(press(`b:rls:${oneOff.public_id}`));
    expect(busyDeletes()).toHaveLength(1);
    expect(bot().find((b) => b.method === 'answerCallbackQuery')?.text).toBe('Block removed');

    calls = [];
    await hook(press(`b:rls:${oneOff.public_id}`));
    expect(busyDeletes()).toHaveLength(0);
    expect(bot().find((b) => b.method === 'answerCallbackQuery')?.text).toBe('Already removed');

    calls = [];
    await hook(press(`b:rm:${series.public_id}`));
    expect(busyDeletes()).toHaveLength(0);
    expect(bot()[0].text).toContain('Remove this recurring busy series?');
    expect(JSON.stringify(bot()[0].reply_markup)).toContain(`b:rmc:${series.public_id}`);

    calls = [];
    await hook(press(`b:rmk:${series.public_id}`));
    expect(bot()[0].text).toContain('Busy block saved · Series task');

    calls = [];
    busyDelete = () => new Response(null, { status: 204 });
    await hook(press(`b:rmc:${series.public_id}`));
    expect(busyDeletes()).toHaveLength(1);
    expect(bot().find((b) => b.method === 'answerCallbackQuery')?.text).toBe('Series removed');
    const refreshed = await env.DB.prepare('SELECT status, removed_at FROM busy_blocks WHERE public_id = ?')
      .bind(series.public_id)
      .first<{ status: string; removed_at: number | null }>();
    expect(refreshed).toEqual({ status: 'removed', removed_at: NOW });
  });

  it('TB12 onReply checks bookingByTgMessage FIRST so decline-with-note stays 100% intact (Edge Case #10)', async () => {
    await seedBooking({ public_id: 'bk-req', status: 'pending', tg_message_id: 777 });
    await hook(msg('/busy 14:00-15:00 Not a busy command', { to: 777 }), { env: DEV });
    const row = await env.DB.prepare("SELECT status, decline_note FROM bookings WHERE public_id = 'bk-req'").first();
    expect(row).toEqual({ status: 'declined', decline_note: '/busy 14:00-15:00 Not a busy command' });
    expect(await allBlocks()).toHaveLength(0);
  });

  it('TB13 DEV_MODE /api/slots blocks busy time (+15m buffer) with zero title leakage and reopens after Remove', async () => {
    const getSlots = async () => {
      const ctx = createExecutionContext();
      const res = await worker.fetch(new Request(`${LOCAL}/api/slots?type=30&from=${D}&to=${D}`), DEV, ctx);
      await waitOnExecutionContext(ctx);
      return { status: res.status, raw: await res.text() };
    };

    const before = await getSlots();
    expect(before.status).toBe(200);
    const beforeStarts = (JSON.parse(before.raw).slots as Array<{ start: string }>).map((s) =>
      formatInZone(Date.parse(s.start), HOST_TIME_ZONE).slice(11),
    );
    expect(beforeStarts).toContain('14:00');
    expect(beforeStarts).toContain('13:30');

    const secretTitle = 'PRIVATE_SALARY_REVIEW_XYZ';
    await hook(msg(`/busy ${D} 14:00-15:00 ${secretTitle}`, { id: 730 }), { env: DEV });
    const [block] = await allBlocks();
    expect((await outbox()).some((o) => o.kind === 'google.busy.create')).toBe(true);

    const during = await getSlots();
    expect(during.raw).not.toContain(secretTitle);
    const duringStarts = (JSON.parse(during.raw).slots as Array<{ start: string }>).map((s) =>
      formatInZone(Date.parse(s.start), HOST_TIME_ZONE).slice(11),
    );
    expect(duringStarts).not.toContain('13:30');
    expect(duringStarts).not.toContain('14:00');
    expect(duringStarts).not.toContain('14:30');
    expect(duringStarts).not.toContain('15:00');
    expect(duringStarts).toContain('13:00');
    expect(duringStarts).toContain('15:30');

    await hook(press(`b:rm:${block.public_id}`), { env: DEV });
    expect((await outbox()).some((o) => o.kind === 'google.busy.delete')).toBe(true);
    const after = await getSlots();
    const afterStarts = (JSON.parse(after.raw).slots as Array<{ start: string }>).map((s) =>
      formatInZone(Date.parse(s.start), HOST_TIME_ZONE).slice(11),
    );
    expect(afterStarts).toContain('14:00');
    expect(afterStarts).toContain('13:30');
  });

  it('TB14 /status, /troubleshoot and /help reflect active busy blocks', async () => {
    await hook(msg('/busy weekdays 14:00-15:00 Deep focus', { id: 740 }));

    calls = [];
    await hook(msg('/status', { id: 741 }));
    expect(bot()[0].text).toContain('Busy blocks (upcoming):');
    expect(bot()[0].text).toContain('Deep focus');

    calls = [];
    await hook(msg(`/troubleshoot ${D} 30`, { id: 742 }));
    expect(bot()[0].text).toContain('Busy blocks:');
    expect(bot()[0].text).toContain('14:00–15:00 (Weekdays · ongoing) — Deep focus');

    calls = [];
    await hook(msg('/help', { id: 743 }));
    expect(bot()[0].text).toContain('/busy');
  });

  it('TB15 cron step (d) prunes expired drafts, >90d finished/removed/unleased-removing blocks, while NEVER deleting ongoing active or unresolved ongoing creating rules', async () => {
    const oldStart = NOW - RETENTION_MS - 30 * DAY;
    const oldEnd = oldStart + HOUR;
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO busy_drafts (tg_message_id, step, revision, op_public_id, host_date, start_min, end_min, start_utc, end_utc, created_at, expires_at)
         VALUES (1001, 'review', 1, 'op-exp', '2027-01-12', 840, 900, ?, ?, ?, ?)`,
      ).bind(NOW, NOW + HOUR, NOW - HOUR, NOW - MIN),
      env.DB.prepare(
        `INSERT INTO busy_drafts (tg_message_id, step, revision, op_public_id, host_date, start_min, end_min, start_utc, end_utc, created_at, expires_at)
         VALUES (1002, 'review', 1, 'op-live', '2027-01-12', 840, 900, ?, ?, ?, ?)`,
      ).bind(NOW, NOW + HOUR, NOW, NOW + BUSY_DRAFT_TTL_MS),
      // Old finished active 1-off -> pruned
      env.DB.prepare(
        `INSERT INTO busy_blocks (public_id, status, start_utc, end_utc, title, recurrence_end_utc, gcal_event_id, created_at)
         VALUES ('old-once', 'active', ?, ?, 'Old once', ?, 'g-1', ?)`,
      ).bind(oldStart, oldEnd, oldEnd, oldStart),
      // Old removed ongoing -> pruned
      env.DB.prepare(
        `INSERT INTO busy_blocks (public_id, status, start_utc, end_utc, title, recurrence_rule, recurrence_end_utc, gcal_event_id, created_at, removed_at)
         VALUES ('old-removed', 'removed', ?, ?, 'Old removed', 'FREQ=DAILY', NULL, 'g-2', ?, ?)`,
      ).bind(oldStart, oldEnd, oldStart, oldEnd),
      // Old finished failed-finalization removing (unleased) -> pruned after 90 days!
      env.DB.prepare(
        `INSERT INTO busy_blocks (public_id, status, start_utc, end_utc, title, recurrence_end_utc, gcal_event_id, created_at, claimed_at)
         VALUES ('old-removing', 'removing', ?, ?, 'Private finished removing', ?, 'g-4', ?, NULL)`,
      ).bind(oldStart, oldEnd, oldEnd, oldStart),
      // ACTIVE ongoing rule created >120d ago -> KEPT
      env.DB.prepare(
        `INSERT INTO busy_blocks (public_id, status, start_utc, end_utc, title, recurrence_rule, recurrence_end_utc, gcal_event_id, created_at)
         VALUES ('ongoing-alive', 'active', ?, ?, 'Eternal standup', 'FREQ=WEEKLY;BYDAY=MO', NULL, 'g-3', ?)`,
      ).bind(oldStart, oldEnd, oldStart),
      // Unresolved ongoing creating rule -> KEPT (never discarded solely by creation age!)
      env.DB.prepare(
        `INSERT INTO busy_blocks (public_id, status, start_utc, end_utc, title, recurrence_rule, recurrence_end_utc, gcal_event_id, created_at)
         VALUES ('ongoing-creating', 'creating', ?, ?, 'Pending ongoing', 'FREQ=DAILY', NULL, 'g-5', ?)`,
      ).bind(oldStart, oldEnd, oldStart),
    ]);

    await worker.scheduled(createScheduledController({ cron: '*/15 * * * *', scheduledTime: NOW }), DEV);

    const remainingDrafts = (await env.DB.prepare('SELECT tg_message_id FROM busy_drafts').all<{ tg_message_id: number }>()).results;
    expect(remainingDrafts.map((d) => d.tg_message_id)).toEqual([1002]);
    const remainingBlocks = (await env.DB.prepare('SELECT public_id FROM busy_blocks ORDER BY public_id').all<{ public_id: string }>()).results;
    expect(remainingBlocks.map((b) => b.public_id)).toEqual(['ongoing-alive', 'ongoing-creating']);
  });

  it('TB16 strangers and invalid webhook secret cannot control /busy or b:* callbacks', async () => {
    expect(await hook(msg('/busy 14:00-15:00 Hack', { from: 999 }))).toEqual({ status: 200, body: { ok: true } });
    expect(await hook(press('b:d:0', { chat: 999 }))).toEqual({ status: 200, body: { ok: true } });
    expect(await hook(msg('/busy'), { secret: 'wrong' })).toEqual({ status: 403, body: { error: 'forbidden' } });
    expect(calls).toHaveLength(0);
    expect(await allBlocks()).toHaveLength(0);
  });

  it('TB17 concurrent 1-line webhook retries reserve dedup_key atomically before Google POST -> exactly 1 Google insert', async () => {
    let releaseGoogle!: () => void;
    const gate = new Promise<void>((r) => (releaseGoogle = r));
    busyInsert = async (body) => {
      await gate;
      return Response.json({ id: String(body.id) });
    };
    busyDelete = () => new Response('delete down', { status: 500 });

    const p1 = hook(msg(`/busy ${D} 14:00-15:00 Concurrent sync`, { id: 801 }));
    const p2 = hook(msg(`/busy ${D} 14:00-15:00 Concurrent sync`, { id: 801 }));
    releaseGoogle();
    await Promise.all([p1, p2]);

    expect(busyInserts()).toHaveLength(1);
    expect(busyDeletes()).toHaveLength(0);
    const blocks = await allBlocks();
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ status: 'active', dedup_key: 'cmd:801' });
  });

  it('TB18 ambiguous Google failure (event created on Google, response lost) + retry reconciles 409 via GET -> 1 event, 1 D1 row, 0 orphans', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await hook(press(`b:e:${D}:840:960:${OP}`));
    const createdEvents = new Map<string, Record<string, unknown>>();
    let firstAttempt = true;
    busyInsert = (body) => {
      const id = String(body.id);
      if (createdEvents.has(id)) return Response.json({ error: { code: 409 } }, { status: 409 });
      createdEvents.set(id, {
        id,
        status: 'confirmed',
        summary: body.summary,
        transparency: body.transparency,
        visibility: body.visibility,
        start: body.start,
        end: body.end,
        recurrence: body.recurrence,
        extendedProperties: body.extendedProperties,
      });
      if (firstAttempt) {
        firstAttempt = false;
        throw new TypeError('Network dropped after Google created event');
      }
      return Response.json({ id });
    };
    busyGet = (eventId) => {
      const found = createdEvents.get(eventId);
      return found ? Response.json(found) : new Response(null, { status: 404 });
    };

    calls = [];
    await hook(press(`b:ok:${OP}:${await revOf()}`));
    expect(bot().find((b) => b.method === 'answerCallbackQuery')?.text).toBe('Google error, try again');
    expect(createdEvents.size).toBe(1);

    // Retry reuses the exact same deterministic event ID -> 409 -> reconciled via GET -> 1 event total!
    calls = [];
    await hook(press(`b:ok:${OP}:${await revOf()}`));
    expect(createdEvents.size).toBe(1);
    expect(bot().find((b) => b.method === 'answerCallbackQuery')?.text).toBe('Busy block saved');
    const blocks = await allBlocks();
    expect(blocks).toHaveLength(1);
    expect(blocks[0].status).toBe('active');
    expect(createdEvents.has(blocks[0].gcal_event_id)).toBe(true);
  });

  it('TB19 stale callbacks cannot resurrect saved or cancelled pickers (even after cron pruning), and concurrent Repeat + Save cannot corrupt state', async () => {
    await hook(press(`b:e:${D}:840:960:${OP}`));
    const rev = await revOf();
    await hook(press(`b:ok:${OP}:${rev}`));
    expect(await allBlocks()).toHaveLength(1);

    calls = [];
    await hook(press(`b:e:${D}:600:660:${OP}`));
    expect(bot().find((b) => b.method === 'answerCallbackQuery')?.text).toBe('Already saved');
    expect((await draftOf())?.step).toBe('saved');

    calls = [];
    await hook(press(`b:rep:${OP}:${rev}`));
    expect(bot().find((b) => b.method === 'answerCallbackQuery')?.text).toBe('Already saved');

    // Cancel a picker -> advance 35m -> run cron pruning -> replay duration + original b:ok:<op>:1 MUST be rejected!
    const CANCEL_MSG = 510;
    const CANCEL_OP = 'opcan010';
    await seedOp(CANCEL_OP, CANCEL_MSG, NOW);
    await hook(press(`b:e:${D}:600:660:${CANCEL_OP}`, { msgId: CANCEL_MSG }));
    const cRev = await revOf(CANCEL_MSG);
    await hook(press(`b:x:${CANCEL_OP}`, { msgId: CANCEL_MSG }));
    expect((await draftOf(CANCEL_MSG))?.step).toBe('cancelled');

    calls = [];
    await hook(press(`b:e:${D}:600:660:${CANCEL_OP}`, { msgId: CANCEL_MSG }));
    expect(bot().find((b) => b.method === 'answerCallbackQuery')?.text).toBe('Picker closed');
    await hook(press(`b:ok:${CANCEL_OP}:${cRev}`, { msgId: CANCEL_MSG }));
    expect(await allBlocks()).toHaveLength(1);

    // Advance 35 min past draft TTL & run cron pruning (deletes cancelled busy_drafts row)
    vi.setSystemTime(NOW + BUSY_DRAFT_TTL_MS + 5 * MIN);
    await worker.scheduled(createScheduledController({ cron: '*/15 * * * *', scheduledTime: Date.now() }), DEV);
    expect(await draftOf(CANCEL_MSG)).toBeNull();
    // Replaying duration + b:ok:1 from the cancelled operation MUST NOT recreate a draft or call Google!
    calls = [];
    await hook(press(`b:e:${D}:600:660:${CANCEL_OP}`, { msgId: CANCEL_MSG }));
    expect(await draftOf(CANCEL_MSG)).toBeNull();
    expect(bot().find((b) => b.method === 'answerCallbackQuery')?.text).toBe('Picker closed');
    await hook(press(`b:ok:${CANCEL_OP}:${cRev}`, { msgId: CANCEL_MSG }));
    expect(busyInserts()).toHaveLength(0);
    expect(await allBlocks()).toHaveLength(1);

    // Even after 90-day pruning deletes the busy_picker_ops row completely, stale opId is STILL rejected!
    await env.DB.prepare('DELETE FROM busy_picker_ops WHERE op_id = ?').bind(CANCEL_OP).run();
    calls = [];
    await hook(press(`b:e:${D}:600:660:${CANCEL_OP}`, { msgId: CANCEL_MSG }));
    await hook(press(`b:ok:${CANCEL_OP}:${cRev}`, { msgId: CANCEL_MSG }));
    expect(busyInserts()).toHaveLength(0);
    expect(await allBlocks()).toHaveLength(1);

    vi.setSystemTime(NOW);
    const RACE_MSG = 511;
    const RACE_OP = 'oprac011';
    await seedOp(RACE_OP, RACE_MSG, NOW);
    await hook(press(`b:e:${D}:600:660:${RACE_OP}`, { msgId: RACE_MSG }));
    const rRev = await revOf(RACE_MSG);
    let releaseSave!: () => void;
    const saveGate = new Promise<void>((r) => (releaseSave = r));
    busyInsert = async (body) => {
      await saveGate;
      return Response.json({ id: String(body.id) });
    };
    const saveP = hook(press(`b:ok:${RACE_OP}:${rRev}`, { msgId: RACE_MSG }));
    const repP = hook(press(`b:rep:${RACE_OP}:${rRev}`, { msgId: RACE_MSG }));
    releaseSave();
    await Promise.all([saveP, repP]);
    expect((await draftOf(RACE_MSG))?.step).toBe('saved');
    expect((await allBlocks()).filter((b) => b.tg_message_id === RACE_MSG)).toHaveLength(1);
  });

  it('TB20 replies while Repeat or Custom-days menu is open are rejected without consuming draft; replying after Done saves the recurrence', async () => {
    await hook(press(`b:e:${D}:840:960:${OP}`));
    await hook(press(`b:rep:${OP}:${await revOf()}`));
    expect((await draftOf())?.step).toBe('repeat');

    calls = [];
    await hook(msg('Premature reply on Repeat menu', { to: PICKER_MSG }));
    expect(busyInserts()).toHaveLength(0);
    expect(bot()[0].text).toContain('Finish choosing repeat options first');
    expect((await draftOf())?.step).toBe('repeat');

    await hook(press(`b:rcm:${OP}:${await revOf()}`));
    await hook(press(`b:rc:4:${OP}`)); // toggle Fri (Tue already set)
    expect((await draftOf())?.step).toBe('custom');

    calls = [];
    await hook(msg('Premature reply on Custom menu', { to: PICKER_MSG }));
    expect(busyInserts()).toHaveLength(0);
    expect(bot()[0].text).toContain('Finish choosing repeat options first');

    await hook(press(`b:rd:${OP}:${await revOf()}`));
    expect((await draftOf())?.step).toBe('review');
    calls = [];
    await hook(msg('Recurring deep work', { to: PICKER_MSG }));
    expect(busyInserts()).toHaveLength(1);
    const body = JSON.parse(busyInserts()[0].body) as Record<string, unknown>;
    expect(String((body.recurrence as string[])[0])).toContain('BYDAY=TU,FR');
  });

  it('TB21 simultaneous weekday toggles preserve all selections and duplicate callback deliveries do not re-flip', async () => {
    await hook(press(`b:e:${D}:840:960:${OP}`));
    await hook(press(`b:rep:${OP}:${await revOf()}`));
    await hook(press(`b:rcm:${OP}:${await revOf()}`));

    await Promise.all([
      hook(press(`b:rc:2:${OP}`, { id: 'cb-wed-1' })),
      hook(press(`b:rc:4:${OP}`, { id: 'cb-fri-1' })),
    ]);
    expect((await draftOf())?.custom_days_mask).toBe((1 << 1) | (1 << 2) | (1 << 4)); // 22

    await hook(press(`b:rc:2:${OP}`, { id: 'cb-wed-1' }));
    expect((await draftOf())?.custom_days_mask).toBe(22);
  });

  it('TB22 concurrent Remove claims atomically (1 Google DELETE) and failed D1 finalization remains retryable', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await hook(msg(`/busy ${D} 14:00-15:00 Concurrent remove`, { id: 820 }));
    const [block] = await allBlocks();

    let releaseDel!: () => void;
    const delGate = new Promise<void>((r) => (releaseDel = r));
    busyDelete = async () => {
      await delGate;
      return new Response(null, { status: 204 });
    };
    calls = [];
    const r1 = hook(press(`b:rm:${block.public_id}`, { id: 'rm-1' }));
    const r2 = hook(press(`b:rm:${block.public_id}`, { id: 'rm-2' }));
    releaseDel();
    await Promise.all([r1, r2]);
    expect(busyDeletes()).toHaveLength(1);
    expect((await allBlocks())[0].status).toBe('removed');

    await hook(msg(`/busy ${D} 15:00-16:00 Retry finalize`, { id: 821 }));
    const block2 = (await allBlocks()).find((b) => b.title === 'Retry finalize')!;
    busyDelete = () => new Response(null, { status: 204 });
    await env.DB.prepare(
      "CREATE TRIGGER fail_remove_finalize BEFORE UPDATE OF status ON busy_blocks WHEN NEW.status = 'removed' BEGIN SELECT RAISE(ABORT, 'finalize fail'); END",
    ).run();
    try {
      const res = await hook(press(`b:rm:${block2.public_id}`, { id: 'rm-fail' }));
      expect(res.status).toBe(500);
    } finally {
      await env.DB.prepare('DROP TRIGGER fail_remove_finalize').run();
    }
    const mid = await env.DB.prepare('SELECT status, claimed_at FROM busy_blocks WHERE public_id = ?')
      .bind(block2.public_id)
      .first<{ status: string; claimed_at: number | null }>();
    expect(mid).toEqual({ status: 'removing', claimed_at: null });

    calls = [];
    busyDelete = () => new Response(null, { status: 404 });
    await hook(press(`b:rm:${block2.public_id}`, { id: 'rm-retry' }));
    expect(bot().find((b) => b.method === 'answerCallbackQuery')?.text).toBe('Block removed');
    const done = await env.DB.prepare('SELECT status, removed_at FROM busy_blocks WHERE public_id = ?')
      .bind(block2.public_id)
      .first<{ status: string; removed_at: number | null }>();
    expect(done).toEqual({ status: 'removed', removed_at: NOW });
  });

  it('TB23 DB failures are distinguished from empty results (/busy list error & post-save overlap verification warning)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await env.DB.prepare('ALTER TABLE busy_blocks RENAME TO busy_blocks_away').run();
    try {
      await hook(msg('/busy list', { id: 830 }));
      expect(bot()[0].text).toContain('Couldn’t load busy blocks');
      expect(bot()[0].text).not.toContain('No active busy blocks');
    } finally {
      await env.DB.prepare('ALTER TABLE busy_blocks_away RENAME TO busy_blocks').run();
    }

    await env.DB.prepare('ALTER TABLE bookings RENAME TO bookings_away').run();
    calls = [];
    try {
      await hook(msg(`/busy ${D} 14:00-15:00 Verify warning`, { id: 831 }));
      expect(bot()[0].text).toContain('Busy block saved · Verify warning');
      expect(bot()[0].text).toContain('could not verify overlapping bookings');
    } finally {
      await env.DB.prepare('ALTER TABLE bookings_away RENAME TO bookings').run();
    }
  });

  it('TB24 /troubleshoot truncates 35 maximum-length busy blocks cleanly under Telegram 4096-char limit', async () => {
    const maxTitle = 'T'.repeat(120);
    const stmts = [];
    for (let i = 0; i < 35; i++) {
      const start = hostTimeToMs(D, 9 * 60 + i * 10);
      stmts.push(
        env.DB.prepare(
          `INSERT INTO busy_blocks (public_id, status, start_utc, end_utc, title, recurrence_end_utc, gcal_event_id, created_at)
           VALUES (?, 'active', ?, ?, ?, ?, ?, ?)`,
        ).bind(`long-${i}`, start, start + 30 * MIN, maxTitle, start + 30 * MIN, `g-long-${i}`, NOW),
      );
    }
    await env.DB.batch(stmts);

    calls = [];
    await hook(msg(`/troubleshoot ${D} 30`, { id: 840 }));
    const text = String(bot()[0].text ?? '');
    expect(text.length).toBeLessThan(4096);
    expect(text).toContain('Busy blocks:');
    expect(text).toContain('more)');
  });

  it('TB25 applied D1 activation + lost response + failed verification read preserves the Google event (zero DELETEs)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await hook(press(`b:e:${D}:840:960:${OP}`));
    const rev = await revOf();

    // Wrap env.DB so activateBusyBlock applies in SQLite, then throws; subsequent verification SELECT also throws.
    let activateCommitted = false;
    const realPrepare = env.DB.prepare.bind(env.DB);
    const flakyDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === 'prepare') {
          return (sql: string) => {
            const stmt = realPrepare(sql);
            if (sql.includes("SET status = 'active'")) {
              return new Proxy(stmt, {
                get(sTarget, sProp, sRec) {
                  if (sProp === 'bind') {
                    return (...args: unknown[]) => {
                      const bound = sTarget.bind(...args);
                      return new Proxy(bound, {
                        get(bTarget, bProp) {
                          if (bProp === 'first') {
                            return async () => {
                              await bTarget.first(); // actually commits 'active' in D1!
                              activateCommitted = true;
                              throw new Error('D1 response lost after commit');
                            };
                          }
                          return Reflect.get(bTarget, bProp);
                        },
                      });
                    };
                  }
                  return Reflect.get(sTarget, sProp, sRec);
                },
              });
            }
            if (activateCommitted && sql.includes('SELECT * FROM busy_blocks WHERE public_id')) {
              return { bind: () => ({ first: () => Promise.reject(new Error('D1 verification read lost')) }) };
            }
            return stmt;
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    calls = [];
    const res = await hook(press(`b:ok:${OP}:${rev}`), { env: { ...PROD, DB: flakyDb } });
    expect(res.status).toBe(500);
    expect(activateCommitted).toBe(true);
    expect(busyInserts()).toHaveLength(1);
    expect(busyDeletes()).toHaveLength(0); // Google event preserved!
    expect((await allBlocks())[0].status).toBe('active');
  });

  it('TB26 Cancel verifies Google ownership marker before deleting: refuses deletion on mismatch and preserves retryable state on GET 500', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await hook(press(`b:e:${D}:840:960:${OP}`));

    // First Save hits 409 against an UNRELATED event owned by someone else -> leaves creating row
    busyInsert = () => Response.json({ error: { code: 409 } }, { status: 409 });
    busyGet = (eventId) =>
      Response.json({
        id: eventId,
        status: 'confirmed',
        extendedProperties: { private: { meetsBusyBlockId: 'unrelated-other-block' } },
      });
    await hook(press(`b:ok:${OP}:${await revOf()}`));
    expect((await allBlocks())[0].status).toBe('creating');

    // If GET fails during Cancel -> refuses deletion, keeps draft live for retry, answers GOOGLE_ERROR
    calls = [];
    busyGet = () => new Response('google down', { status: 500 });
    await hook(press(`b:x:${OP}`));
    expect(busyDeletes()).toHaveLength(0);
    expect(bot().find((b) => b.method === 'answerCallbackQuery')?.text).toBe('Google error, try again');
    expect((await draftOf())?.step).toBe('review');

    // When GET confirms ownership mismatch -> Cancel marks ONLY local row 'cancelled', NEVER deletes unrelated Google event!
    calls = [];
    busyGet = (eventId) =>
      Response.json({
        id: eventId,
        status: 'confirmed',
        extendedProperties: { private: { meetsBusyBlockId: 'unrelated-other-block' } },
      });
    await hook(press(`b:x:${OP}`));
    expect(busyDeletes()).toHaveLength(0);
    expect((await allBlocks())[0].status).toBe('cancelled');
    expect((await draftOf())?.step).toBe('cancelled');
  });

  it('TB27 ambiguous 1-line command failure provides Retry/Cancel buttons, retype + redelivery + cancel replay stay 100% idempotent', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const events = new Map<string, Record<string, unknown>>();
    let dropOnce = true;
    busyInsert = (body) => {
      const id = String(body.id);
      if (events.has(id)) return Response.json({ error: { code: 409 } }, { status: 409 });
      events.set(id, {
        id,
        status: 'confirmed',
        summary: body.summary,
        transparency: body.transparency,
        visibility: body.visibility,
        start: body.start,
        end: body.end,
        recurrence: body.recurrence,
        extendedProperties: body.extendedProperties,
      });
      if (dropOnce) {
        dropOnce = false;
        throw new TypeError('Response lost after insert');
      }
      return Response.json({ id });
    };
    busyGet = (eventId) => {
      const found = events.get(eventId);
      return found ? Response.json(found) : new Response(null, { status: 404 });
    };
    busyDelete = (eventId) => {
      events.delete(eventId);
      return new Response(null, { status: 204 });
    };

    // 1. Tap Retry button (b:ret:<publicId>)
    await hook(msg('/busy weekdays 09:00-09:30 Standup', { id: 860 }));
    const [pending1] = await allBlocks();
    expect(pending1.status).toBe('creating');
    expect(JSON.stringify(bot()[0].reply_markup)).toContain(`b:ret:${pending1.public_id}`);
    expect(JSON.stringify(bot()[0].reply_markup)).toContain(`b:retx:${pending1.public_id}`);

    calls = [];
    await hook(press(`b:ret:${pending1.public_id}`));
    expect(events.size).toBe(1);
    expect((await allBlocks())[0].status).toBe('active');
    expect(bot().find((b) => b.method === 'answerCallbackQuery')?.text).toBe('Busy block saved');

    // 2. Retyping identical 1-line command (862 recovering 861) + sequential & concurrent redeliveries of 862 -> ZERO duplicates!
    dropOnce = true;
    calls = [];
    await hook(msg('/busy weekdays 10:00-10:30 Focus', { id: 861 }));
    expect(events.size).toBe(2);
    calls = [];
    await Promise.all([
      hook(msg('/busy weekdays 10:00-10:30 Focus', { id: 862 })),
      hook(msg('/busy weekdays 10:00-10:30 Focus', { id: 862 })),
    ]);
    // Sequential redelivery of 862 AFTER success must also be deduped!
    await hook(msg('/busy weekdays 10:00-10:30 Focus', { id: 862 }));
    expect(events.size).toBe(2);
    const activeAfter = (await allBlocks()).filter((b) => b.status === 'active');
    expect(activeAfter).toHaveLength(2);

    // 3. Cancelling a failed command keeps a cancelled tombstone so replaying message 863 NEVER recreates it!
    dropOnce = true;
    await hook(msg('/busy weekdays 11:00-11:30 CancelMe', { id: 863 }));
    const pending3 = (await allBlocks()).find((b) => b.title === 'CancelMe')!;
    expect(events.size).toBe(3);
    await hook(press(`b:retx:${pending3.public_id}`));
    expect(events.size).toBe(2);
    expect((await allBlocks()).find((b) => b.public_id === pending3.public_id)?.status).toBe('cancelled');
    // Replay of 863 must NOT recreate!
    await hook(msg('/busy weekdays 11:00-11:30 CancelMe', { id: 863 }));
    expect(events.size).toBe(2);
  });

  it('TB28 reserved picker payload is immutable across retries (cannot switch repeat or overwrite title while reconciliation is pending)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await hook(press(`b:e:${D}:840:960:${OP}`));
    const events = new Map<string, Record<string, unknown>>();
    let dropOnce = true;
    busyInsert = (body) => {
      const id = String(body.id);
      if (events.has(id)) return Response.json({ error: { code: 409 } }, { status: 409 });
      events.set(id, {
        id,
        status: 'confirmed',
        summary: body.summary,
        transparency: body.transparency,
        visibility: body.visibility,
        start: body.start,
        end: body.end,
        recurrence: body.recurrence,
        extendedProperties: body.extendedProperties,
      });
      if (dropOnce) {
        dropOnce = false;
        throw new TypeError('Lost reply save response');
      }
      return Response.json({ id });
    };
    busyGet = (eventId) => {
      const found = events.get(eventId);
      return found ? Response.json(found) : new Response(null, { status: 404 });
    };

    // Reply save creates 'Appointment' on Google then drops response
    await hook(msg('Appointment', { to: PICKER_MSG }));
    expect((await allBlocks())[0]).toMatchObject({ status: 'creating', title: 'Appointment' });

    // Trying to edit Repeat while reservation is pending is refused!
    calls = [];
    await hook(press(`b:rep:${OP}:${await revOf()}`));
    expect(bot().find((b) => b.method === 'answerCallbackQuery')?.text).toContain('Tap Save to retry or Cancel');

    // Replying with a DIFFERENT title is refused without mutating the reserved title!
    calls = [];
    await hook(msg('Different title', { to: PICKER_MSG }));
    expect(bot()[0].text).toContain('Appointment');
    expect((await allBlocks())[0].title).toBe('Appointment');

    // Clicking Save retries & reconciles preserving original title 'Appointment' (NOT overwriting with 'Busy'!)
    calls = [];
    await hook(press(`b:ok:${OP}:${await revOf()}`));
    expect(events.size).toBe(1);
    expect((await allBlocks())[0]).toMatchObject({ status: 'active', title: 'Appointment' });
  });

  it('TB29 out-of-order stale review Save callback (wrong revision) and out-of-step preset/custom callbacks are rejected and redrawn', async () => {
    // Open review 14:00-16:00 (rev 1), then change duration to 14:00-15:00 (rev 2)
    await hook(press(`b:e:${D}:840:960:${OP}`));
    const staleRev = await revOf();
    await hook(press(`b:e:${D}:840:900:${OP}`));
    const currentRev = await revOf();
    expect(currentRev).toBeGreaterThan(staleRev);

    // Pressing stale b:ok:<op>:<staleRev> from delayed edit does NOT save; redraws authoritative 14:00-15:00 card
    calls = [];
    await hook(press(`b:ok:${OP}:${staleRev}`));
    expect(busyInserts()).toHaveLength(0);
    expect(bot()[0].text).toContain('14:00–15:00');
    expect(bot().find((b) => b.method === 'answerCallbackQuery')?.text).toContain('Updated');

    // Preset callback b:rs:d5:<op>:<rev> while still on 'review' (not 'repeat') is rejected!
    calls = [];
    await hook(press(`b:rs:d5:${OP}:${currentRev}`));
    expect((await draftOf())?.recurrence_rule).toBeNull();
    expect(bot().find((b) => b.method === 'answerCallbackQuery')?.text).toContain('View updated');

    // Custom Done callback b:rd:<op>:<rev> while on 'repeat' (not 'custom') is rejected!
    await hook(press(`b:rep:${OP}:${await revOf()}`));
    const repRev = await revOf();
    calls = [];
    await hook(press(`b:rd:${OP}:${repRev}`));
    expect((await draftOf())?.step).toBe('repeat');
    expect(bot().find((b) => b.method === 'answerCallbackQuery')?.text).toContain('View updated');

    // Back after 20m keeps draft alive across 30m cron prune, AND even if draft row is manually deleted while op
    // remains open, monotonic next_revision ensures a newly picked time NEVER reuses revision 1!
    const MONO_MSG = 515;
    const MONO_OP = 'opmono15';
    await seedOp(MONO_OP, MONO_MSG, NOW);
    await hook(press(`b:e:${D}:840:960:${MONO_OP}`, { msgId: MONO_MSG }));
    expect(await revOf(MONO_MSG)).toBe(1);
    vi.setSystemTime(NOW + 20 * MIN);
    await hook(press(`b:back:${MONO_OP}:1`, { msgId: MONO_MSG }));
    vi.setSystemTime(NOW + 31 * MIN);
    await worker.scheduled(createScheduledController({ cron: '*/15 * * * *', scheduledTime: Date.now() }), DEV);
    // Draft survived because Back extended draft expires_at in sync with op; force-delete draft row to also verify
    // monotonic next_revision prevents revision 1 reuse even after draft re-creation!
    await env.DB.prepare('DELETE FROM busy_drafts WHERE tg_message_id = ?').bind(MONO_MSG).run();
    await hook(press(`b:e:${D}:840:900:${MONO_OP}`, { msgId: MONO_MSG }));
    expect(await revOf(MONO_MSG)).toBeGreaterThan(1);
    calls = [];
    await hook(press(`b:ok:${MONO_OP}:1`, { msgId: MONO_MSG }));
    expect(busyInserts()).toHaveLength(0);
    expect(bot().find((b) => b.method === 'answerCallbackQuery')?.text).toContain('Updated');
  });

  it('TB30 expired picker (interactive expiry + cron prune) preserves recovery for unresolved ongoing Google event and surfaces it in /busy list', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const events = new Map<string, Record<string, unknown>>();
    let dropOnce = true;
    busyInsert = (body) => {
      const id = String(body.id);
      if (events.has(id)) return Response.json({ error: { code: 409 } }, { status: 409 });
      events.set(id, {
        id,
        status: 'confirmed',
        summary: body.summary,
        transparency: body.transparency,
        visibility: body.visibility,
        start: body.start,
        end: body.end,
        recurrence: body.recurrence,
        extendedProperties: body.extendedProperties,
      });
      if (dropOnce) {
        dropOnce = false;
        throw new TypeError('Response lost');
      }
      return Response.json({ id });
    };
    busyGet = (eventId) => {
      const found = events.get(eventId);
      return found ? Response.json(found) : new Response(null, { status: 404 });
    };

    // Build an ongoing weekly busy block in the picker, then fail ambiguously on Save
    await hook(press(`b:e:${D}:840:960:${OP}`));
    await hook(press(`b:rep:${OP}:${await revOf()}`));
    await hook(press(`b:rs:wk0:${OP}:${await revOf()}`));
    const rev = await revOf();
    await hook(press(`b:ok:${OP}:${rev}`));
    const [pending] = await allBlocks();
    expect(pending.status).toBe('creating');
    expect(pending.recurrence_end_utc).toBeNull();
    expect(events.size).toBe(1);

    // Advance past 30-min picker TTL (interactive expiry) -> pressing Save upgrades picker to b:ret:/b:retx:
    vi.setSystemTime(NOW + BUSY_DRAFT_TTL_MS + 60_000);
    calls = [];
    await hook(press(`b:ok:${OP}:${rev}`));
    expect(JSON.stringify(bot()[0].reply_markup)).toContain(`b:ret:${pending.public_id}`);
    expect(JSON.stringify(bot()[0].reply_markup)).toContain(`b:retx:${pending.public_id}`);

    // Run cron pruneExpiredBusyDrafts -> draft is gone, yet /busy list STILL shows pending sync with Retry/Cancel!
    await worker.scheduled(createScheduledController({ cron: '*/15 * * * *', scheduledTime: Date.now() }), DEV);
    expect(await draftOf()).toBeNull();

    calls = [];
    await hook(msg('/busy list', { id: 870 }));
    expect(bot()[0].text).toContain('Pending Google sync (1)');
    expect(JSON.stringify(bot()[0].reply_markup)).toContain(`b:lret:${pending.public_id}`);
    expect(JSON.stringify(bot()[0].reply_markup)).toContain(`b:lretx:${pending.public_id}`);

    // Recovering via /busy list Retry reconciles 409 -> active block, 1 event total!
    calls = [];
    await hook(press(`b:lret:${pending.public_id}`));
    expect(events.size).toBe(1);
    expect((await allBlocks())[0].status).toBe('active');
    expect(bot().find((b) => b.method === 'answerCallbackQuery')?.text).toBe('Busy block saved');
  });

  it('TB31 reply-to-save verifies revision from reply_to_message.reply_markup (stale or missing markup redraws without saving)', async () => {
    // Open review 14:00-16:00 (rev 1) and snapshot its rendered markup
    await hook(press(`b:e:${D}:840:960:${OP}`));
    const staleMarkup = renderedMarkups.get(PICKER_MSG);
    // Change duration to 14:00-15:00 (rev 2)
    await hook(press(`b:e:${D}:840:900:${OP}`));

    // Reply against delayed/stale rev 1 card -> refuses save and redraws 14:00-15:00
    calls = [];
    await hook(msg('Stale reply title', { to: PICKER_MSG, replyMarkup: staleMarkup }));
    expect(busyInserts()).toHaveLength(0);
    expect(bot().some((b) => b.method === 'editMessageText' && String(b.text).includes('14:00–15:00'))).toBe(true);
    expect(bot().some((b) => b.method === 'sendMessage' && String(b.text).includes('Review card updated'))).toBe(true);

    // Reply with missing reply_markup -> refuses save and redraws authoritative card
    calls = [];
    await hook(msg('No markup title', { to: PICKER_MSG, replyMarkup: null }));
    expect(busyInserts()).toHaveLength(0);
    expect(bot().some((b) => b.method === 'sendMessage' && String(b.text).includes('Review card updated'))).toBe(true);

    // Reply with verified current rev 2 markup -> saves 14:00-15:00 cleanly!
    calls = [];
    await hook(msg('Verified title', { to: PICKER_MSG }));
    expect(busyInserts()).toHaveLength(1);
    expect((await allBlocks())[0]).toMatchObject({ status: 'active', title: 'Verified title' });
  });

  it('TB32 expired retry claim (> CLAIM_MS) reclaimed by Cancel rejects stale 409 AND cleans up delayed successful Google POST (reopening cancelling if cleanup fails)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const events = new Map<string, Record<string, unknown>>();
    let releaseStalePost!: () => void;
    const staleGate = new Promise<void>((r) => (releaseStalePost = r));
    let postStarted!: () => void;
    const postReady = new Promise<void>((r) => (postStarted = r));

    // Part A: Initial Google POST stalls past CLAIM_MS; Cancel finishes while POST is in flight (404);
    // THEN the delayed POST SUCCEEDS on Google -> late executor MUST detect 'cancelled' and DELETE the event!
    busyInsert = async (body) => {
      const id = String(body.id);
      postStarted();
      await staleGate;
      events.set(id, {
        id,
        status: 'confirmed',
        summary: body.summary,
        transparency: body.transparency,
        visibility: body.visibility,
        start: body.start,
        end: body.end,
        recurrence: body.recurrence,
        extendedProperties: body.extendedProperties,
      });
      return Response.json({ id });
    };
    busyGet = (eventId) => {
      const found = events.get(eventId);
      return found ? Response.json(found) : new Response(null, { status: 404 });
    };
    busyDelete = (eventId) => {
      events.delete(eventId);
      return new Response(null, { status: 204 });
    };

    const slowCmdP = hook(msg(`/busy weekly 14:00-15:00 Delayed insert`, { id: 880 }));
    await postReady;
    const [pending] = await allBlocks();

    // Advance 6 min (> CLAIM_MS) and Cancel via /busy list -> sees 404 -> marks D1 'cancelled'
    vi.setSystemTime(NOW + 6 * MIN);
    calls = [];
    await hook(press(`b:lretx:${pending.public_id}`, { id: 'cq-cancel-wins' }));
    expect((await allBlocks())[0].status).toBe('cancelled');
    expect(bot().find((b) => b.method === 'answerCallbackQuery')?.text).toBe('Cancelled');

    // Now the delayed Google POST completes (200 OK!) -> stale executor cleans up via ownership-verified DELETE!
    releaseStalePost();
    await slowCmdP;
    expect(events.size).toBe(0);
    expect((await allBlocks())[0].status).toBe('cancelled');

    // Part B: If that late-insert cleanup DELETE fails (Google 500), D1 reopens 'cancelling' so /busy list can retry cleanup!
    let releaseStalePost2!: () => void;
    const staleGate2 = new Promise<void>((r) => (releaseStalePost2 = r));
    let postStarted2!: () => void;
    const postReady2 = new Promise<void>((r) => (postStarted2 = r));
    busyInsert = async (body) => {
      const id = String(body.id);
      postStarted2();
      await staleGate2;
      events.set(id, {
        id,
        status: 'confirmed',
        summary: body.summary,
        transparency: body.transparency,
        visibility: body.visibility,
        start: body.start,
        end: body.end,
        recurrence: body.recurrence,
        extendedProperties: body.extendedProperties,
      });
      return Response.json({ id });
    };
    busyDelete = () => new Response('delete down', { status: 500 });

    const slowCmdP2 = hook(msg(`/busy weekly 15:00-16:00 Failed late cleanup`, { id: 881 }));
    await postReady2;
    const pending2 = (await allBlocks()).find((b) => b.title === 'Failed late cleanup')!;
    vi.setSystemTime(NOW + 12 * MIN);
    await hook(press(`b:lretx:${pending2.public_id}`, { id: 'cq-cancel-2' }));
    expect((await allBlocks()).find((b) => b.public_id === pending2.public_id)?.status).toBe('cancelled');

    releaseStalePost2();
    await slowCmdP2;
    // Cleanup failed -> row reopened to unleased 'cancelling' so it appears in /busy list for retryable cleanup!
    expect(events.size).toBe(1);
    expect((await allBlocks()).find((b) => b.public_id === pending2.public_id)?.status).toBe('cancelling');

    // Part C: Delayed Google POST commits on Google then drops its response AFTER Cancel won ->
    // releaseBusyBlockCreatingLease returns false, executor verifies 'cancelled' and cleans up Google event!
    let releaseStalePost3!: () => void;
    const staleGate3 = new Promise<void>((r) => (releaseStalePost3 = r));
    let postStarted3!: () => void;
    const postReady3 = new Promise<void>((r) => (postStarted3 = r));
    busyInsert = async (body) => {
      const id = String(body.id);
      postStarted3();
      await staleGate3;
      events.set(id, {
        id,
        status: 'confirmed',
        summary: body.summary,
        transparency: body.transparency,
        visibility: body.visibility,
        start: body.start,
        end: body.end,
        recurrence: body.recurrence,
        extendedProperties: body.extendedProperties,
      });
      throw new TypeError('Response lost AFTER Google committed!');
    };
    busyDelete = (eventId) => {
      events.delete(eventId);
      return new Response(null, { status: 204 });
    };

    const slowCmdP3 = hook(msg(`/busy weekly 16:00-17:00 Lost response after cancel`, { id: 882 }));
    await postReady3;
    const pending3 = (await allBlocks()).find((b) => b.title === 'Lost response after cancel')!;
    vi.setSystemTime(NOW + 18 * MIN);
    await hook(press(`b:lretx:${pending3.public_id}`, { id: 'cq-cancel-3' }));
    expect((await allBlocks()).find((b) => b.public_id === pending3.public_id)?.status).toBe('cancelled');

    const sizeBeforeDrop = events.size;
    releaseStalePost3();
    await slowCmdP3;
    expect(events.size).toBe(sizeBeforeDrop); // committed late event was cleaned up immediately!

    // Part D: Delayed POST loses lease to Retry B (which activates 'active'), then original executor's verification
    // SELECT fails -> original executor MUST NOT delete the live active Google event!
    let releaseStalePost4!: () => void;
    const staleGate4 = new Promise<void>((r) => (releaseStalePost4 = r));
    let postStarted4!: () => void;
    const postReady4 = new Promise<void>((r) => (postStarted4 = r));
    let firstPost4 = true;
    busyInsert = async (body) => {
      const id = String(body.id);
      if (firstPost4) {
        firstPost4 = false;
        events.set(id, {
          id,
          status: 'confirmed',
          summary: body.summary,
          transparency: body.transparency,
          visibility: body.visibility,
          start: body.start,
          end: body.end,
          recurrence: body.recurrence,
          extendedProperties: body.extendedProperties,
        });
        postStarted4();
        await staleGate4;
        return Response.json({ id });
      }
      return Response.json({ error: { code: 409 } }, { status: 409 });
    };
    const realPrepare = env.DB.prepare.bind(env.DB);
    let failVerifyRead = false;
    const flakyVerifyDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === 'prepare') {
          return (sql: string) => {
            if (failVerifyRead && sql.includes('SELECT * FROM busy_blocks WHERE public_id')) {
              return { bind: () => ({ first: () => Promise.reject(new Error('D1 verify read failed')) }) };
            }
            return realPrepare(sql);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const slowCmdP4 = hook(msg(`/busy weekly 10:00-11:00 Active protected`, { id: 883 }), { env: { ...PROD, DB: flakyVerifyDb } });
    await postReady4;
    const pending4 = (await allBlocks()).find((b) => b.title === 'Active protected')!;
    // Advance past CLAIM_MS and let Retry B reconcile 409 and activate the block!
    vi.setSystemTime(NOW + 24 * MIN);
    await hook(press(`b:ret:${pending4.public_id}`, { id: 'cq-retry4-wins' }));
    expect((await allBlocks()).find((b) => b.public_id === pending4.public_id)?.status).toBe('active');
    expect(events.has(pending4.gcal_event_id)).toBe(true);
    // Now fail verification read on slowCmdP4 and wake it up -> MUST NOT delete the active Google event!
    failVerifyRead = true;
    releaseStalePost4();
    await slowCmdP4;
    expect(events.has(pending4.gcal_event_id)).toBe(true);
    expect((await allBlocks()).find((b) => b.public_id === pending4.public_id)?.status).toBe('active');

    // Part E (Astra r02 #4): Delayed POST completes AFTER Cancel marked 'cancelled' AND activateBusyBlock throws ->
    // activation exception path MUST still run ownership-verified Google DELETE (and reopen 'cancelling' if DELETE fails)!
    failVerifyRead = false;
    let releaseStalePost5!: () => void;
    const staleGate5 = new Promise<void>((r) => (releaseStalePost5 = r));
    let postStarted5!: () => void;
    const postReady5 = new Promise<void>((r) => (postStarted5 = r));
    busyInsert = async (body) => {
      const id = String(body.id);
      postStarted5();
      await staleGate5;
      events.set(id, {
        id,
        status: 'confirmed',
        summary: body.summary,
        transparency: body.transparency,
        visibility: body.visibility,
        start: body.start,
        end: body.end,
        recurrence: body.recurrence,
        extendedProperties: body.extendedProperties,
      });
      return Response.json({ id });
    };
    let throwActivate5 = false;
    const flakyActDb5 = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === 'prepare') {
          return (sql: string) => {
            if (throwActivate5 && sql.includes("SET status = 'active'")) {
              return { bind: () => ({ first: () => Promise.reject(new Error('D1 activation threw')) }) };
            }
            return realPrepare(sql);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const slowCmdP5 = hook(msg(`/busy weekly 11:00-12:00 Cancelled activation throw`, { id: 884 }), {
      env: { ...PROD, DB: flakyActDb5 },
    });
    await postReady5;
    const pending5 = (await allBlocks()).find((b) => b.title === 'Cancelled activation throw')!;
    vi.setSystemTime(NOW + 30 * MIN);
    await hook(press(`b:lretx:${pending5.public_id}`, { id: 'cq-cancel-5' }));
    expect((await allBlocks()).find((b) => b.public_id === pending5.public_id)?.status).toBe('cancelled');

    throwActivate5 = true;
    releaseStalePost5();
    await slowCmdP5;
    expect(events.has(pending5.gcal_event_id)).toBe(false); // Cleaned up despite activation exception!
    expect((await allBlocks()).find((b) => b.public_id === pending5.public_id)?.status).toBe('cancelled');
  });

  it('TB33 unreadable ownership GET preserves recovery state AND concurrent Reply + Cancel never strands picker in saving', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await hook(press(`b:e:${D}:840:960:${OP}`));
    const rev = await revOf();

    // First Save fails ambiguously leaving a creating reservation
    busyInsert = () => {
      throw new TypeError('Drop');
    };
    await hook(press(`b:ok:${OP}:${rev}`));
    expect((await allBlocks())[0].status).toBe('creating');

    // Cancel hits truncated HTTP 200 JSON during ownership check -> MUST throw GoogleError and preserve cancelling recovery + review step!
    calls = [];
    busyGet = () => new Response('{"id":"truncated', { status: 200 });
    await hook(press(`b:x:${OP}`));
    expect(bot().find((b) => b.method === 'answerCallbackQuery')?.text).toBe('Google error, try again');
    expect((await allBlocks())[0].status).toBe('cancelling');
    expect((await draftOf())?.step).toBe('review');

    // Concurrent Cancel (awaiting Google GET) + Reply -> Cancel exclusively holds 'cancelling', Reply returns BUSY,
    // and Cancel cleanly finishes in terminal 'cancelled' (never stranded in 'saving')!
    let releaseGet!: () => void;
    const getGate = new Promise<void>((r) => (releaseGet = r));
    let getEntered!: () => void;
    const getReady = new Promise<void>((r) => (getEntered = r));
    busyGet = async () => {
      getEntered();
      await getGate;
      return new Response(null, { status: 404 });
    };

    const cancelP = hook(press(`b:x:${OP}`, { id: 'cq-x-race' }));
    await getReady;
    const replyP = hook(msg('Concurrent reply', { to: PICKER_MSG }));
    releaseGet();
    await Promise.all([cancelP, replyP]);

    expect((await draftOf())?.step).toBe('cancelled');
    expect((await allBlocks())[0].status).toBe('cancelled');
  });

  it('TB34 retrying an elapsed reservation never inserts a new historical event (reconciles via GET only) while ongoing series still retry', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // Create a failing 12:15-12:30 reservation on today (NOW is 12:00) where Google never created the event
    busyInsert = () => new Response('google 500', { status: 500 });
    await hook(msg('/busy today 12:15-12:30 Short task', { id: 890 }));
    const [shortPending] = await allBlocks();
    expect(shortPending.status).toBe('creating');

    // Also create a failing ongoing weekly reservation starting today 12:15-12:30
    await hook(msg('/busy weekly 12:15-12:30 Eternal sync', { id: 891 }));
    const ongoingPending = (await allBlocks()).find((b) => b.title === 'Eternal sync')!;
    expect(ongoingPending.recurrence_end_utc).toBeNull();

    // Advance time to 13:00 (after 12:15-12:30 has ended!)
    vi.setSystemTime(NOW + HOUR);
    busyInsert = (body) => Response.json({ id: String(body.id) });
    busyGet = () => new Response(null, { status: 404 });

    // Retrying the elapsed one-off MUST NOT POST createBusyEvent — GET sees 404 -> marks cancelled & says Time already passed!
    calls = [];
    await hook(press(`b:ret:${shortPending.public_id}`));
    expect(busyInserts()).toHaveLength(0);
    expect((await allBlocks()).find((b) => b.public_id === shortPending.public_id)?.status).toBe('cancelled');
    expect(bot().find((b) => b.method === 'answerCallbackQuery')?.text).toBe('Time already passed');

    // Retrying an elapsed reservation where Google HAD actually created the event reconciles via GET without POSTing!
    busyInsert = () => new Response('500', { status: 500 });
    vi.setSystemTime(NOW);
    await hook(msg('/busy today 12:15-12:30 Already on GCal', { id: 892 }));
    const gcalPending = (await allBlocks()).find((b) => b.title === 'Already on GCal')!;
    vi.setSystemTime(NOW + HOUR);
    busyInsert = (body) => Response.json({ id: String(body.id) });
    busyGet = (eventId) =>
      Response.json({
        id: eventId,
        status: 'confirmed',
        summary: gcalPending.title,
        transparency: 'opaque',
        visibility: 'private',
        start: { dateTime: new Date(gcalPending.start_utc).toISOString() },
        end: { dateTime: new Date(gcalPending.end_utc).toISOString() },
        extendedProperties: { private: { meetsBusyBlockId: gcalPending.public_id } },
      });
    calls = [];
    await hook(press(`b:ret:${gcalPending.public_id}`));
    expect(busyInserts()).toHaveLength(0);
    expect((await allBlocks()).find((b) => b.public_id === gcalPending.public_id)?.status).toBe('active');
    expect(bot().find((b) => b.method === 'answerCallbackQuery')?.text).toBe('Time already passed');

    // Ongoing recurring series is NOT elapsed -> retrying it DOES insert and activate normally!
    calls = [];
    await hook(press(`b:ret:${ongoingPending.public_id}`));
    expect(busyInserts()).toHaveLength(1);
    expect((await allBlocks()).find((b) => b.public_id === ongoingPending.public_id)?.status).toBe('active');
    expect(bot().find((b) => b.method === 'answerCallbackQuery')?.text).toBe('Busy block saved');
  });

  it('TB35 confirmed reschedule never bypasses a host /busy block sharing the identical window or 15-min buffer (DEV_MODE & merged Google freeBusy)', async () => {
    const token = 'resched-secret-tok-1';
    const tokenHash = await sha256Hex(token);
    const start14 = hostTimeToMs(D, 14 * 60);
    const end15 = hostTimeToMs(D, 15 * 60);
    await seedBooking({
      public_id: 'bk-conf-same',
      type: 60,
      start_utc: start14,
      end_utc: end15,
      status: 'confirmed',
      gcal_event_id: 'gcal-bk-conf-same',
      cancel_token_hash: tokenHash,
    });
    // Host blocks the EXACT same 14:00-15:00 window with /busy
    await hook(msg(`/busy ${D} 14:00-15:00 Host private block`, { id: 895 }), { env: DEV });

    const checkReschedule = async (mode: Env, origin: string) => {
      // GET /api/reschedule/slots must block 14:30-15:30 (overlaps 14:00-15:00) AND 15:00-16:00 (15m buffer!)
      const slotsCtx = createExecutionContext();
      const slotsRes = await worker.fetch(
        new Request(`${origin}/api/reschedule/slots?id=bk-conf-same&token=${token}&from=${D}&to=${D}`),
        mode,
        slotsCtx,
      );
      await waitOnExecutionContext(slotsCtx);
      expect(slotsRes.status).toBe(200);
      const starts = ((await slotsRes.json()) as { slots: Array<{ start: string }> }).slots.map((s) =>
        formatInZone(Date.parse(s.start), HOST_TIME_ZONE).slice(11),
      );
      expect(starts).not.toContain('13:30');
      expect(starts).not.toContain('14:00');
      expect(starts).not.toContain('14:30');
      expect(starts).not.toContain('15:00'); // 15-min buffer after 15:00 busy end!
      expect(starts).toContain('15:30');

      // POST /api/reschedule to 14:30-15:30 OR 15:00-16:00 must return 409 slot_taken!
      for (const blockedMin of [14 * 60 + 30, 15 * 60]) {
        const postCtx = createExecutionContext();
        const postRes = await worker.fetch(
          new Request(`${origin}/api/reschedule`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin },
            body: JSON.stringify({
              id: 'bk-conf-same',
              token,
              start: new Date(hostTimeToMs(D, blockedMin)).toISOString(),
              tz: HOST_TIME_ZONE,
            }),
          }),
          mode,
          postCtx,
        );
        await waitOnExecutionContext(postCtx);
        expect(postRes.status).toBe(409);
        expect(((await postRes.json()) as { error: string }).error).toBe('slot_taken');
      }
    };

    // 1. DEV_MODE check
    await checkReschedule(DEV, LOCAL);

    // 2. Production check with mocked Google freeBusy merging both events into ONE [14:00, 15:00] block!
    freeBusy = () =>
      Response.json({
        calendars: {
          primary: { busy: [{ start: new Date(start14).toISOString(), end: new Date(end15).toISOString() }] },
        },
      });
    await checkReschedule(PROD, SITE);

    // 3. Unresolved 'creating' and 'removing' host busy blocks overlapping 14:00-15:00 MUST ALSO stay protected!
    await env.DB.prepare("UPDATE busy_blocks SET status = 'creating'").run();
    await checkReschedule(PROD, SITE);
    await env.DB.prepare("UPDATE busy_blocks SET status = 'removing'").run();
    await checkReschedule(PROD, SITE);

    // 4. Stale D1 active busy block deleted directly in Google Calendar on an UNRELATED interval (10:00-11:00)
    // must NOT override Google availability during confirmed reschedule!
    await env.DB.prepare('DELETE FROM busy_blocks').run();
    const staleStart = hostTimeToMs(D, 10 * 60);
    const staleEnd = hostTimeToMs(D, 11 * 60);
    await env.DB.prepare(
      `INSERT INTO busy_blocks (public_id, status, start_utc, end_utc, title, recurrence_end_utc, gcal_event_id, created_at)
       VALUES ('stale-gcal-del', 'active', ?, ?, 'Deleted in GCal', ?, 'g-stale', ?)`,
    )
      .bind(staleStart, staleEnd, staleEnd, NOW)
      .run();
    // Google reports ONLY the booking's own 14:00-15:00 (10:00-11:00 is free on Google) -> reschedule to 10:00 MUST be offered!
    const slotsCtx = createExecutionContext();
    const slotsRes = await worker.fetch(
      new Request(`${SITE}/api/reschedule/slots?id=bk-conf-same&token=${token}&from=${D}&to=${D}`),
      PROD,
      slotsCtx,
    );
    await waitOnExecutionContext(slotsCtx);
    const openStarts = ((await slotsRes.json()) as { slots: Array<{ start: string }> }).slots.map((s) =>
      formatInZone(Date.parse(s.start), HOST_TIME_ZONE).slice(11),
    );
    expect(openStarts).toContain('10:00');
  });

  it('TB36 stalled compensation DELETE (> CLAIM_MS) transitions to exclusive cancelling state so neither failed Cancel nor Retry can activate a deleted event', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await hook(press(`b:e:${D}:840:960:${OP}`));
    const rev = await revOf();

    const events = new Map<string, Record<string, unknown>>();
    busyInsert = (body) => {
      const id = String(body.id);
      if (events.has(id)) return Response.json({ error: { code: 409 } }, { status: 409 });
      events.set(id, {
        id,
        status: 'confirmed',
        summary: body.summary,
        transparency: body.transparency,
        visibility: body.visibility,
        start: body.start,
        end: body.end,
        recurrence: body.recurrence,
        extendedProperties: body.extendedProperties,
      });
      return Response.json({ id });
    };
    busyGet = (eventId) => {
      const found = events.get(eventId);
      return found ? Response.json(found) : new Response(null, { status: 404 });
    };
    let releaseDel!: () => void;
    const delGate = new Promise<void>((r) => (releaseDel = r));
    let delStarted!: () => void;
    const delReady = new Promise<void>((r) => (delStarted = r));
    busyDelete = async (eventId) => {
      delStarted();
      await delGate;
      events.delete(eventId);
      return new Response(null, { status: 204 });
    };

    await env.DB.prepare(
      "CREATE TRIGGER fail_activate_comp BEFORE UPDATE OF status ON busy_blocks WHEN NEW.status = 'active' BEGIN SELECT RAISE(ABORT, 'd1 activate fail'); END",
    ).run();

    const saveP = hook(press(`b:ok:${OP}:${rev}`, { id: 'cq-comp-save' }));
    await delReady;
    // Drop trigger now, advance past CLAIM_MS, run a FAILED intervening Cancel (GET 500) AND then attempt Retry!
    await env.DB.prepare('DROP TRIGGER fail_activate_comp').run();
    const [inComp] = await allBlocks();
    expect(inComp.status).toBe('cancelling');

    vi.setSystemTime(NOW + 6 * MIN);
    busyGet = () => new Response('google 500', { status: 500 });
    await hook(press(`b:retx:${inComp.public_id}`, { id: 'cq-cancel-500' }));
    // Failed intervening Cancel MUST preserve 'cancelling' monotonically (NEVER revert to 'creating')!
    expect((await allBlocks())[0].status).toBe('cancelling');

    busyGet = (eventId) => {
      const found = events.get(eventId);
      return found ? Response.json(found) : new Response(null, { status: 404 });
    };
    calls = [];
    await hook(press(`b:ret:${inComp.public_id}`, { id: 'cq-retry-blocked' }));
    // Retry MUST STILL NOT reclaim/activate the 'cancelling' compensation row!
    expect(bot().find((b) => b.method === 'answerCallbackQuery')?.text).toBe('Working on it, try again in a moment');
    expect((await allBlocks())[0].status).toBe('cancelling');

    // Compensation DELETE finishes -> Google has 0 events, D1 has 0 active rows (never active+missing!)
    releaseDel();
    const res = await saveP;
    expect(res.status).toBe(500);
    expect(events.size).toBe(0);
    expect((await allBlocks()).filter((b) => b.status === 'active')).toHaveLength(0);
  });

  it('TB37 list-based Retry delivers overlap & verification-failure warnings, /busy list reserves pending-sync space over 20 long active blocks, and malformed b:all date returns 200', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // 1. Advisory: malformed callback b:all:2027-99-99:<op> returns 200 toast, never 500
    calls = [];
    const badRes = await hook(press(`b:all:2027-99-99:${OP}`));
    expect(badRes.status).toBe(200);
    expect(bot().find((b) => b.method === 'answerCallbackQuery')?.text).toContain('no longer valid');

    // 2. Seed 20 max-length active recurring blocks + 1 max-length unresolved pending block -> /busy list keeps Pending sync + Retry/Cancel buttons!
    const longTitle = 'A'.repeat(120);
    const stmts = [];
    for (let i = 0; i < 20; i++) {
      const start = hostTimeToMs(D, 9 * 60 + i * 15);
      stmts.push(
        env.DB.prepare(
          `INSERT INTO busy_blocks (public_id, status, start_utc, end_utc, title, recurrence_rule, recurrence_label, recurrence_end_utc, gcal_event_id, created_at)
           VALUES (?, 'active', ?, ?, ?, 'FREQ=WEEKLY;BYDAY=TU', 'Weekly (Tue) · ongoing', NULL, ?, ?)`,
        ).bind(`act-${i}`, start, start + 30 * MIN, `${longTitle.slice(0, 115)}-${i}`, `g-act-${i}`, NOW),
      );
    }
    await env.DB.batch(stmts);

    // Seed a confirmed booking at 14:00-14:30 and a failing /busy over it
    await seedBooking({ public_id: 'bk-list-ov', status: 'confirmed', guest_name: 'Overlap Guest' });
    busyInsert = () => new Response('500', { status: 500 });
    await hook(msg(`/busy ${D} 14:00-15:00 ${'P'.repeat(120)}`, { id: 898 }));
    const pendingOv = (await allBlocks()).find((b) => b.status === 'creating')!;

    calls = [];
    await hook(msg('/busy list', { id: 899 }));
    const listText = String(bot()[0].text ?? '');
    const listMarkup = JSON.stringify(bot()[0].reply_markup);
    expect(listText.length).toBeLessThan(4096);
    expect(listText).toContain('Pending Google sync (1)');
    expect(listMarkup).toContain(`b:lret:${pendingOv.public_id}`);
    expect(listMarkup).toContain(`b:lretx:${pendingOv.public_id}`);
    expect(listMarkup).toContain('b:lsp:1:0'); // active list pagination

    // 3. List-based Retry (b:lret:) over the confirmed booking MUST send the overlap warning!
    busyInsert = (body) => Response.json({ id: String(body.id) });
    calls = [];
    await hook(press(`b:lret:${pendingOv.public_id}`));
    expect(bot().some((b) => b.method === 'sendMessage' && String(b.text).includes('Overlap Guest (confirmed)'))).toBe(true);

    // 4. List-based Retry with broken bookings table MUST send overlap verification warning!
    busyInsert = () => new Response('500', { status: 500 });
    await hook(msg(`/busy ${D} 15:00-16:00 Verify fail retry`, { id: 900 }));
    const pendingVf = (await allBlocks()).find((b) => b.status === 'creating')!;
    busyInsert = (body) => Response.json({ id: String(body.id) });
    await env.DB.prepare('ALTER TABLE bookings RENAME TO bookings_away').run();
    calls = [];
    try {
      await hook(press(`b:lret:${pendingVf.public_id}`));
      expect(
        bot().some((b) => b.method === 'sendMessage' && String(b.text).includes('could not verify overlapping bookings')),
      ).toBe(true);
    } finally {
      await env.DB.prepare('ALTER TABLE bookings_away RENAME TO bookings').run();
    }
  });

  it('TB38 1-line /busy D1 activation failure replies clearly (never silent 500 or silent redelivery)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});

    // Case (a): activation fails, undo DELETE succeeds -> block is cancelled, owner receives explicit revert reply + redelivery also replies
    await env.DB.prepare(
      "CREATE TRIGGER fail_cmd_activate BEFORE UPDATE OF status ON busy_blocks WHEN NEW.status = 'active' BEGIN SELECT RAISE(ABORT, 'd1 down'); END",
    ).run();
    try {
      const res1 = await hook(msg(`/busy ${D} 14:00-15:00 Reverted task`, { id: 951 }));
      expect(res1.status).toBe(200);
      expect(busyInserts()).toHaveLength(1);
      expect(busyDeletes()).toHaveLength(1);
      expect(String(bot()[0]?.text ?? '')).toContain('reverted on Google Calendar');
      expect((await allBlocks())[0]?.status).toBe('cancelled');

      // Redelivery of the same message_id also informs the owner instead of staying silent
      calls = [];
      const redel1 = await hook(msg(`/busy ${D} 14:00-15:00 Reverted task`, { id: 951 }));
      expect(redel1.status).toBe(200);
      expect(busyInserts()).toHaveLength(0);
      expect(String(bot()[0]?.text ?? '')).toContain('could not be saved and was reverted');

      // Case (b): activation fails AND undo DELETE fails -> block stays cancelling, owner & redelivery both get /busy list pointer
      // AND retyping the identical command with a NEW message_id MUST NOT create a duplicate reservation or Google event!
      calls = [];
      busyDelete = () => new Response('500', { status: 500 });
      const res2 = await hook(msg(`/busy ${D} 15:00-16:00 Cancelling task`, { id: 952 }));
      expect(res2.status).toBe(200);
      expect(String(bot()[0]?.text ?? '')).toContain('/busy list');
      expect(String(bot()[0]?.text ?? '')).not.toContain('send it again');
      const cancellingRow = (await allBlocks()).find((b) => b.dedup_key === 'cmd:952')!;
      expect(cancellingRow.status).toBe('cancelling');

      // /busy list shows Clean up (not Retry) for cancelling reservations
      calls = [];
      await hook(msg('/busy list', { id: 954 }));
      const listMarkup = JSON.stringify(bot()[0]?.reply_markup ?? {});
      expect(listMarkup).toContain(`Clean up P1`);
      expect(listMarkup).not.toContain(`b:lret:${cancellingRow.public_id}`);

      // Same-message redelivery points to /busy list cleanup
      calls = [];
      const redel2 = await hook(msg(`/busy ${D} 15:00-16:00 Cancelling task`, { id: 952 }));
      expect(redel2.status).toBe(200);
      expect(String(bot()[0]?.text ?? '')).toContain('/busy list');
      expect(busyInserts()).toHaveLength(0);

      // Retyped identical command with a NEW message_id maps to the same cancelling reservation (0 duplicate rows / 0 Google POSTs!)
      calls = [];
      const blocksBeforeRetype = (await allBlocks()).length;
      const retype = await hook(msg(`/busy ${D} 15:00-16:00 Cancelling task`, { id: 953 }));
      expect(retype.status).toBe(200);
      expect(busyInserts()).toHaveLength(0);
      expect((await allBlocks()).length).toBe(blocksBeforeRetype);
      expect(String(bot()[0]?.text ?? '')).toContain('Clean up');
    } finally {
      await env.DB.prepare('DROP TRIGGER fail_cmd_activate').run();
    }
  });

  it('TB39 stale picker Save paused before reservation cannot create a busy block after Cancel closed the picker', async () => {
    await hook(press(`b:e:${D}:840:900:${OP}`));
    const rev = await revOf();

    // Intercept the reservation batch right after claimBusyDraft succeeds, pause Save > CLAIM_MS while Cancel closes picker
    let savePaused!: () => void;
    const saveAtReserve = new Promise<void>((r) => (savePaused = r));
    let releaseSave!: () => void;
    const saveGate = new Promise<void>((r) => (releaseSave = r));
    let intercepted = false;
    const realBatch = env.DB.batch.bind(env.DB);
    const delayedReserveDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === 'batch') {
          return async (stmts: D1PreparedStatement[]) => {
            if (!intercepted) {
              intercepted = true;
              savePaused();
              await saveGate;
            }
            return realBatch(stmts);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    calls = [];
    const staleSaveP = hook(press(`b:ok:${OP}:${rev}`, { id: 'cq-stale-save' }), {
      env: { ...PROD, DB: delayedReserveDb },
    });
    await saveAtReserve;

    // Advance past CLAIM_MS and cancel the picker cleanly
    vi.setSystemTime(NOW + 6 * MIN);
    await hook(press(`b:x:${OP}`, { id: 'cq-cancel-picker' }));
    expect((await draftOf())?.step).toBe('cancelled');

    // Resume stale Save -> conditional reservation refuses, ZERO busy_blocks rows & ZERO Google POSTs!
    releaseSave();
    await staleSaveP;
    expect(await allBlocks()).toEqual([]);
    expect(busyInserts()).toEqual([]);
  });

  it('TB40 list-based Retry compensation rotates op_public_id on the original review draft so subsequent picker Save uses a fresh ID', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await hook(press(`b:e:${D}:840:900:${OP}`));
    const rev = await revOf();

    // Initial Save fails on Google 500 -> draft returns to `review` while `creating` reservation holds original op_public_id
    busyInsert = () => new Response('500', { status: 500 });
    await hook(press(`b:ok:${OP}:${rev}`, { id: 'cq-save-fail' }));
    const draftAfterFail = await draftOf();
    expect(draftAfterFail?.step).toBe('review');
    const oldOpId = draftAfterFail!.op_public_id;

    // Retry from /busy list: Google POST succeeds, activateBusyBlock fails, compensation DELETE succeeds!
    busyInsert = (body) => Response.json({ id: String(body.id) });
    busyDelete = () => new Response(null, { status: 204 });
    await env.DB.prepare(
      "CREATE TRIGGER fail_list_ret_act BEFORE UPDATE OF status ON busy_blocks WHEN NEW.status = 'active' BEGIN SELECT RAISE(ABORT, 'd1 err'); END",
    ).run();
    try {
      await hook(press(`b:lret:${oldOpId}`, { id: 'cq-list-ret', msgId: 777 })).catch(() => {});
    } finally {
      await env.DB.prepare('DROP TRIGGER fail_list_ret_act').run();
    }

    // Compensated row is deleted AND original `review` draft rotated its op_public_id away from the Google tombstone!
    expect(await allBlocks()).toEqual([]);
    const draftAfterComp = await draftOf();
    expect(draftAfterComp?.step).toBe('review');
    expect(draftAfterComp?.op_public_id).not.toBe(oldOpId);

    // Retrying from the original picker now succeeds with a brand-new public_id / Google event ID!
    calls = [];
    await hook(press(`b:ok:${OP}:${await revOf()}`, { id: 'cq-save-recovered' }));
    expect((await allBlocks())[0]).toMatchObject({ status: 'active', public_id: draftAfterComp!.op_public_id });
  });

  it('TB41 overlap warning catches bookings crossing nowMs + HORIZON_MS on the final bookable host date (preview & save)', async () => {
    // At NOW = Fri 8 Jan 2027 12:00 host, NOW + 30d = Sun 7 Feb 2027 12:00 host.
    // Booking at 11:30-12:30 host on 2027-02-07 starts inside HORIZON_MS and ends 30m past it;
    // busy block at 12:15-13:00 host on 2027-02-07 starts past nowMs + HORIZON_MS yet overlaps the booking!
    const lastDate = formatInZone(NOW + 30 * DAY, HOST_TIME_ZONE).slice(0, 10);
    await seedBooking({
      public_id: 'bk-horizon-edge',
      status: 'confirmed',
      guest_name: 'Horizon Edge Guest',
      start_utc: hostTimeToMs(lastDate, 11 * 60 + 30),
      end_utc: hostTimeToMs(lastDate, 12 * 60 + 30),
    });

    // 1. 1-line command Save at 12:15-13:00 on final bookable host date warns about Horizon Edge Guest!
    calls = [];
    await hook(msg(`/busy ${lastDate} 12:15-13:00 Horizon check`, { id: 980 }));
    expect(String(bot()[0]?.text ?? '')).toContain('Horizon Edge Guest (confirmed)');

    // 2. Picker Review preview at 12:00-13:00 on final bookable host date ALSO warns about Horizon Edge Guest!
    calls = [];
    await hook(press(`b:e:${lastDate}:720:780:${OP}`));
    expect(String(bot()[0]?.text ?? '')).toContain('Horizon Edge Guest (confirmed)');
  });

  it('TB42 first-time recurring picker save rejects an already-ended first occurrence on both button and reply paths', async () => {
    // Set clock to 16:55 host time today so full day (09:00-17:00) is still valid when picked
    const today = '2027-01-08';
    const at1655 = hostTimeToMs(today, 16 * 60 + 55);
    const at1701 = hostTimeToMs(today, 17 * 60 + 1);

    // Path 1: Save button (b:ok:)
    vi.setSystemTime(at1655);
    const op1 = 'op1rec01';
    const msgId1 = 620;
    await seedOp(op1, msgId1, at1655);
    await hook(press(`b:all:${today}:${op1}`, { msgId: msgId1 })); // 09:00-17:00
    await hook(press(`b:rep:${op1}:${await revOf(msgId1)}`, { msgId: msgId1 }));
    await hook(press(`b:rs:d3:${op1}:${await revOf(msgId1)}`, { msgId: msgId1 })); // Repeat 3 days

    // Advance past today's 17:00 end_utc (still within 30m draft TTL!)
    vi.setSystemTime(at1701);
    calls = [];
    await hook(press(`b:ok:${op1}:${await revOf(msgId1)}`, { id: 'cq-elapsed-rec-btn', msgId: msgId1 }));
    expect(busyInserts()).toEqual([]);
    expect(await allBlocks()).toEqual([]);
    expect(bot().find((c) => c.method === 'answerCallbackQuery')?.text).toBe('Time already passed');

    // Path 2: Reply with task name
    vi.setSystemTime(at1655);
    const op2 = 'op2rec02';
    const msgId2 = 621;
    await seedOp(op2, msgId2, at1655);
    await hook(press(`b:all:${today}:${op2}`, { msgId: msgId2 }));
    await hook(press(`b:rep:${op2}:${await revOf(msgId2)}`, { msgId: msgId2 }));
    await hook(press(`b:rs:d3:${op2}:${await revOf(msgId2)}`, { msgId: msgId2 }));

    vi.setSystemTime(at1701);
    calls = [];
    await hook(msg('Late recurring title', { id: 992, to: msgId2 }));
    expect(busyInserts()).toEqual([]);
    expect(await allBlocks()).toEqual([]);
    expect(bot().some((c) => c.method === 'sendMessage' && String(c.text).includes('already passed'))).toBe(true);
  });

  it('TB43 Step 2 & Step 3 sync live Google Calendar freeBusy + event titles (multi-calendar): 🔴/🟢 timeline, 1-tap gap block, 3-col ⛔/🟢 toggle & ⚠️ durations', async () => {
    const multiEnv: Env = { ...PROD, GOOGLE_CALENDAR_IDS: 'primary,work@example.com' };
    freeBusy = () =>
      Response.json({
        calendars: {
          primary: {
            busy: [
              {
                start: new Date(hostTimeToMs(D, 9 * 60)).toISOString(),
                end: new Date(hostTimeToMs(D, 10 * 60 + 30)).toISOString(),
              },
            ],
          },
          'work@example.com': {
            busy: [
              {
                start: new Date(hostTimeToMs(D, 13 * 60 + 45)).toISOString(),
                end: new Date(hostTimeToMs(D, 15 * 60)).toISOString(),
              },
            ],
          },
        },
      });
    busyEventsList = (calId) => {
      if (calId === 'primary') {
        return Response.json({
          items: [
            {
              summary: 'Weekly sync',
              status: 'confirmed',
              start: { dateTime: new Date(hostTimeToMs(D, 9 * 60)).toISOString() },
              end: { dateTime: new Date(hostTimeToMs(D, 10 * 60 + 30)).toISOString() },
            },
          ],
        });
      }
      return new Response('forbidden', { status: 403 });
    };

    calls = [];
    await hook(press(`b:dt:${D}:${OP}`), { env: multiEnv });
    expect(bot()[0].text).toContain('🔴 09:00–10:30 · Weekly sync (1h 30m)');
    expect(bot()[0].text).toContain('🟢 10:30–13:45 · Free (3h 15m)');
    expect(bot()[0].text).toContain('🔴 13:45–15:00 · Busy (1h 15m)');
    expect(bot()[0].text).toContain('🟢 15:00–17:00 · Free (2h)');
    const step2Btns = ((bot()[0].reply_markup as { inline_keyboard: Array<Array<{ text: string; callback_data?: string }>> }).inline_keyboard).flat();
    expect(step2Btns.map((b) => b.text)).not.toContain('⛔ 09:00');
    expect(step2Btns.map((b) => b.text)).not.toContain('🟢 09:00');
    expect(step2Btns.map((b) => b.text)).toContain('🟢 10:30');
    expect(step2Btns.map((b) => b.text)).not.toContain('🟢 14:00');
    expect(step2Btns.map((b) => b.text)).toContain('🟢 15:00');
    expect(step2Btns).toContainEqual({ text: '⛔ Block 10:30–13:45 (3h 15m)', callback_data: `b:e:${D}:630:825:${OP}` });
    expect(step2Btns).toContainEqual({ text: '⛔ Block 15:00–17:00 (2h)', callback_data: `b:e:${D}:900:1020:${OP}` });
    expect(step2Btns).toContainEqual({ text: 'Show all times (incl. busy)', callback_data: `b:dta:${D}:${OP}` });

    calls = [];
    await hook(press(`b:dta:${D}:${OP}`), { env: multiEnv });
    const allKb = (bot()[0].reply_markup as { inline_keyboard: Array<Array<{ text: string; callback_data?: string }>> }).inline_keyboard;
    expect(allKb[0]).toHaveLength(3);
    const allBtns = allKb.flat();
    expect(allBtns.map((b) => b.text)).toContain('⛔ 09:00');
    expect(allBtns.map((b) => b.text)).toContain('⛔ 14:00');
    expect(allBtns.map((b) => b.text)).toContain('🟢 10:30');
    expect(allBtns).toContainEqual({ text: 'Free times only', callback_data: `b:dt:${D}:${OP}` });

    calls = [];
    await hook(press(`b:s:${D}:660:${OP}`), { env: multiEnv });
    expect(bot()[0].text).toContain('🔴 09:00–10:30 · Weekly sync (1h 30m)');
    const step3Btns = ((bot()[0].reply_markup as { inline_keyboard: Array<Array<{ text: string; callback_data?: string }>> }).inline_keyboard).flat();
    expect(step3Btns.map((b) => b.text)).toContain('2.5h (→ 13:30)');
    expect(step3Btns).toContainEqual({ text: 'Until 13:45 (next busy)', callback_data: `b:e:${D}:660:825:${OP}` });
    expect(step3Btns.map((b) => b.text)).toContain('3h (→ 14:00) ⚠️');
    expect(step3Btns.map((b) => b.text)).toContain('Until 17:00 ⚠️');

    calls = [];
    await hook(press(`b:e:${D}:630:825:${OP}`), { env: multiEnv });
    expect(bot()[0].text).toContain(`10:30–13:45 ${HOST_TIME_ZONE_LABEL} (3h 15m)`);
    expect(bot()[0].text).not.toContain('Calendar already busy');

    calls = [];
    await hook(press(`b:e:${D}:660:825:${OP}`), { env: multiEnv });
    expect(bot()[0].text).toContain(`11:00–13:45 ${HOST_TIME_ZONE_LABEL} (2h 45m)`);
    expect(bot()[0].text).not.toContain('Calendar already busy');

    calls = [];
    await hook(press(`b:e:${D}:660:870:${OP}`), { env: multiEnv });
    expect(bot()[0].text).toContain('📅 Calendar already busy on Tue 12 Jan: 13:45–15:00');

    calls = [];
    await hook(press(`b:back:${OP}:${await revOf()}`), { env: multiEnv });
    expect(bot()[0].text).toContain('🔴 09:00–10:30 · Weekly sync (1h 30m)');
    expect(bot().every((b) => !('parse_mode' in b))).toBe(true);
  });

  it('TB44 Step 2/3 fail open cleanly when Google Calendar freeBusy errors (never blocks /busy)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    freeBusy = () => new Response('upstream error', { status: 500 });

    calls = [];
    await hook(press(`b:dt:${D}:${OP}`));
    expect(bot()[0].text).toContain('Step 2 of 4');
    expect(bot()[0].text).toContain('Couldn’t load Google Calendar busy times');
    expect(JSON.stringify(bot()[0].reply_markup)).toContain(`b:s:${D}:540:${OP}`);

    calls = [];
    await hook(press(`b:s:${D}:540:${OP}`));
    expect(bot()[0].text).toContain('Step 3 of 4');
    expect(bot()[0].text).toContain('Couldn’t load Google Calendar busy times');
    expect(JSON.stringify(bot()[0].reply_markup)).toContain(`b:e:${D}:540:600:${OP}`);

    calls = [];
    await hook(press(`b:e:${D}:540:600:${OP}`));
    expect(bot()[0].text).toContain('Step 4 of 4');
  });

  it('TB45 Step 4 Repeat preset shifting Sat -> Mon checks Calendar busy times on the shifted Monday occurrence', async () => {
    const sat = '2027-01-09';
    const mon = '2027-01-11';
    freeBusy = () =>
      Response.json({
        calendars: {
          primary: {
            busy: [
              {
                start: new Date(hostTimeToMs(mon, 9 * 60)).toISOString(),
                end: new Date(hostTimeToMs(mon, 10 * 60)).toISOString(),
              },
            ],
          },
        },
      });

    calls = [];
    await hook(press(`b:e:${sat}:540:600:${OP}`));
    expect(bot()[0].text).not.toContain('Calendar already busy');

    await hook(press(`b:rep:${OP}:${await revOf()}`));
    calls = [];
    await hook(press(`b:rs:wd4:${OP}:${await revOf()}`));
    expect(bot()[0].text).toContain('Starts on Mon 11 Jan');
    expect(bot()[0].text).toContain('📅 Calendar already busy on Mon 11 Jan: 09:00–10:00');
  });

  it('TB46 DEV_MODE /busy Step 2 reads active D1 busy_blocks via google.fake.ts with zero outbound fetch', async () => {
    calls = [];
    await hook(msg(`/busy ${D} 10:00-11:30 Deep work`, { id: 993 }), { env: DEV });
    expect(calls).toHaveLength(0);

    const devOp = 'devop51a';
    const devMsg = 710;
    await seedOp(devOp, devMsg, NOW);
    await hook(press(`b:dt:${D}:${devOp}`, { msgId: devMsg }), { env: DEV });
    expect(calls).toHaveLength(0);
    const edits = (await outbox()).filter((o) => o.kind === 'telegram.editMessageText');
    const lastEdit = JSON.parse(edits[edits.length - 1].payload) as {
      text: string;
      reply_markup: { inline_keyboard: Array<Array<{ text: string }>> };
    };
    expect(lastEdit.text).toContain('🔴 10:00–11:30 · Deep work (1h 30m)');
    const labels = lastEdit.reply_markup.inline_keyboard.flat().map((b) => b.text);
    expect(labels).not.toContain('🟢 10:00');
    expect(labels).not.toContain('🟢 10:30');
    expect(labels).not.toContain('🟢 11:00');
    expect(labels).toContain('🟢 11:30');
    expect(labels).toContain('⛔ Block 09:00–10:00 (1h)');
    expect(labels).toContain('⛔ Block 11:30–17:00 (5h 30m)');
  });

  it('TB47 concurrent Cancel and double-tap races during in-flight freeBusy never overwrite newer Step 2/3/4 views', async () => {
    let releaseFb!: () => void;
    const fbGate = new Promise<void>((r) => (releaseFb = r));
    let fbEntered!: () => void;
    const fbReady = new Promise<void>((r) => (fbEntered = r));
    freeBusy = async () => {
      fbEntered();
      await fbGate;
      return Response.json({ calendars: { primary: { busy: [] } } });
    };

    const step2P = hook(press(`b:dt:${D}:${OP}`, { id: 'cq-dt-race' }));
    await fbReady;
    await hook(press(`b:x:${OP}`, { id: 'cq-cancel-race' }));
    releaseFb();
    await step2P;

    const edits1 = bot().filter((b) => b.method === 'editMessageText');
    expect(edits1).toHaveLength(1);
    expect(edits1[0].text).toBe('Busy-time picker cancelled.');
    expect(bot().some((b) => b.method === 'answerCallbackQuery' && b.text === 'Picker closed')).toBe(true);

    const op2 = 'oprace51b';
    const msg2 = 711;
    await seedOp(op2, msg2, NOW);
    let releaseSlowStart!: () => void;
    const slowStartGate = new Promise<void>((r) => (releaseSlowStart = r));
    let slowStartEntered!: () => void;
    const slowStartReady = new Promise<void>((r) => (slowStartEntered = r));
    let fbCount = 0;
    freeBusy = async () => {
      fbCount += 1;
      if (fbCount === 1) {
        slowStartEntered();
        await slowStartGate;
      }
      return Response.json({ calendars: { primary: { busy: [] } } });
    };

    calls = [];
    const tap10P = hook(press(`b:s:${D}:600:${op2}`, { id: 'cq-s-10', msgId: msg2 }));
    await slowStartReady;
    await hook(press(`b:s:${D}:660:${op2}`, { id: 'cq-s-11', msgId: msg2 }));
    releaseSlowStart();
    await tap10P;

    const edits2 = bot().filter((b) => b.method === 'editMessageText');
    expect(edits2).toHaveLength(1);
    expect(edits2[0].text).toContain('from 11:00');

    const op3 = 'oprace51c';
    const msg3 = 712;
    await seedOp(op3, msg3, NOW);
    let releaseRevFb!: () => void;
    const revFbGate = new Promise<void>((r) => (releaseRevFb = r));
    let revFbEntered!: () => void;
    const revFbReady = new Promise<void>((r) => (revFbEntered = r));
    freeBusy = async () => {
      revFbEntered();
      await revFbGate;
      return Response.json({ calendars: { primary: { busy: [] } } });
    };

    calls = [];
    const revP = hook(press(`b:e:${D}:660:720:${op3}`, { id: 'cq-rev-race', msgId: msg3 }));
    await revFbReady;
    await hook(press(`b:x:${op3}`, { id: 'cq-rev-cancel', msgId: msg3 }));
    releaseRevFb();
    await revP;

    const edits3 = bot().filter((b) => b.method === 'editMessageText');
    expect(edits3).toHaveLength(1);
    expect(edits3[0].text).toBe('Busy-time picker cancelled.');
  });
});
