// POST /api/bookings (spec §3, §4, §5.1, §5.2; L4 READINESS R5–R11, T7–T22). Dev mode runs on the DEV_MODE
// fakes (Google from fake-busy.json, mail and Telegram into dev_outbox); production mode stubs fetch (Turnstile
// siteverify, Google token + freeBusy) with synthetic values and leaves RESEND_API_KEY unset. Each test imports a
// fresh Worker: google.ts caches the access token at module level.
import { applyD1Migrations, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HOST_TIME_ZONE } from '../src/data/meet';
import { insertIfFree } from '../src/worker/lib/db';
import type { Env } from '../src/worker/lib/env';
import { sha256Hex } from '../src/worker/lib/security';
import { formatInZone, hostTimeToMs } from '../src/worker/lib/time';

type Worker = (typeof import('../src/worker/index'))['default'];
type Row = { [column: string]: unknown; public_id: string; start_utc: number; cancel_token_hash: string };
type Reply = { status: number; text: string; body: Record<string, unknown> };
type Options = {
  env?: Env;
  base?: string;
  origin?: string | null;
  ip?: string;
  headers?: Record<string, string>;
  raw?: BodyInit;
  ctx?: ExecutionContext;
};

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.parse('2027-01-04T12:00:00Z'); // 12:00 host time (UTC) on 2027-01-04
const SITE = 'https://book.example.com';
const LOCAL = 'http://localhost';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FREEBUSY_URL = 'https://www.googleapis.com/calendar/v3/freeBusy';
const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const ID_RE = /^[A-Za-z0-9_-]{22}$/;
const TAKEN = { error: 'slot_taken', message: 'That time was just taken.' };
const TOPIC = 'Slow travel and the books that changed my mind';

const DEV: Env = { ...env, DEV_MODE: '1', SITE_URL: SITE, IP_SALT: 'test-salt' };
const PROD: Env = {
  ...env,
  DEV_MODE: undefined,
  SITE_URL: SITE,
  IP_SALT: 'test-salt',
  TURNSTILE_SECRET: 'test-turnstile-secret',
  GOOGLE_CLIENT_ID: 'test-client',
  GOOGLE_CLIENT_SECRET: 'test-secret',
  GOOGLE_REFRESH_TOKEN: 'test-refresh',
  GOOGLE_CALENDAR_IDS: 'primary',
  RESEND_API_KEY: undefined,
};

/** Host date 'YYYY-MM-DD' `n` days after NOW. */
const day = (n: number) => formatInZone(NOW + n * DAY, HOST_TIME_ZONE).slice(0, 10);
/** UTC ms of host wall time 'HH:mm' on host date `date`. */
const at = (date: string, hhmm: string) => hostTimeToMs(date, Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3)));
const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');
const D = day(8); // clear of the fake busy blocks (now + 26 h, + 49 h, + 5 d)

/** A valid body for D 10:00 host, type 30, with `overrides` applied (undefined drops a key). */
const input = (overrides: Record<string, unknown> = {}) => ({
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
});

// Independent of the code under test, so a broken hash in security.ts cannot agree with itself.
async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

const busyAnswer = (blocks: Array<[number, number]>) =>
  Response.json({
    calendars: { primary: { busy: blocks.map(([s, e]) => ({ start: new Date(s).toISOString(), end: new Date(e).toISOString() })) } },
  });

/** freeBusy answers wait until `n` calls are waiting: parallel submits all pass the fresh check before any insert. */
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

const streamOf = (...chunks: string[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
  });

let worker: Worker;
let fetches: Request[];
let freeBusy: () => Response | Promise<Response>;
let siteverify: () => Response;
let ipSeq: number;

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.batch([env.DB.prepare('DELETE FROM bookings'), env.DB.prepare('DELETE FROM dev_outbox')]);
  fetches = [];
  ipSeq = 0;
  freeBusy = () => busyAnswer([]);
  siteverify = () => Response.json({ success: true });
  vi.stubGlobal('fetch', async (resource: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(resource, init);
    fetches.push(request);
    if (request.url === TOKEN_URL) return Response.json({ access_token: 'test-access', expires_in: 3600 });
    if (request.url === FREEBUSY_URL) return freeBusy();
    if (request.url === SITEVERIFY_URL) return siteverify();
    throw new Error(`unexpected fetch ${request.url}`);
  });
  vi.spyOn(console, 'log').mockImplementation(() => {}); // the dev mailer and dev Telegram print every message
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

/** POSTs `body` as JSON (or `raw`) to the Worker, waits for its waitUntil work, returns status, text and JSON. */
async function submit(body: unknown, o: Options = {}): Promise<Reply> {
  const mode = o.env ?? DEV;
  const base = o.base ?? (mode.DEV_MODE === '1' ? LOCAL : SITE);
  const headers = new Headers({ 'content-type': 'application/json', 'cf-connecting-ip': o.ip ?? `198.51.100.${++ipSeq}` });
  const origin = o.origin === undefined ? base : o.origin;
  if (origin !== null) headers.set('origin', origin);
  for (const [name, value] of Object.entries(o.headers ?? {})) headers.set(name, value);
  const ctx = o.ctx ?? createExecutionContext();
  const request = new Request(`${base}/api/bookings`, { method: 'POST', headers, body: o.raw ?? JSON.stringify(body) });
  const res = await worker.fetch(request, mode, ctx);
  await waitOnExecutionContext(ctx); // rejects if a waitUntil task rejected
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as Record<string, unknown> };
}

const rows = async () => (await env.DB.prepare('SELECT * FROM bookings ORDER BY id').all<Row>()).results;
const outbox = async () =>
  (await env.DB.prepare('SELECT kind, payload FROM dev_outbox ORDER BY id').all<{ kind: string; payload: string }>()).results;

/** Inserts one bookings row (default: pending, day(12) 10:00 = D+4, created 2 days ago by another IP), `overrides` applied. */
async function seed(overrides: Record<string, unknown> = {}) {
  const type = (overrides.type as number | undefined) ?? 30;
  const start = (overrides.start_utc as number | undefined) ?? at(day(12), '10:00');
  const row: Record<string, unknown> = {
    public_id: crypto.randomUUID(),
    type,
    start_utc: start,
    end_utc: start + type * MIN,
    guest_name: 'Seed Guest',
    guest_email: 'seed@example.com',
    guest_tz: 'UTC',
    language: 'en',
    topic: 'A seeded row for this test',
    status: 'pending',
    cancel_token_hash: 'seed-hash',
    ip_hash: 'seed-ip',
    created_at: NOW - 2 * DAY,
    expires_at: NOW + DAY,
    ...overrides,
  };
  const keys = Object.keys(row);
  await env.DB.prepare(`INSERT INTO bookings (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
    .bind(...Object.values(row))
    .run();
}

/** Seeds one `cancelled` row from `ipHash` per entry of `minutesAgo`, created that many minutes before NOW (rate-limit rows). */
const ipRows = async (ipHash: string, minutesAgo: number[]) => {
  for (const ago of minutesAgo) await seed({ ip_hash: ipHash, status: 'cancelled', created_at: NOW - ago * MIN });
};

/** insertIfFree called directly: 30 min at `start` on D by direct@example.com from ip_hash 'direct-ip', created NOW.
 * Returns the stored row's public_id ('direct-id'), or null when a guard stopped the insert. */
async function insertDirect(start: number): Promise<string | null> {
  const row = await insertIfFree(
    env.DB,
    {
      public_id: 'direct-id',
      type: 30,
      start_utc: start,
      end_utc: start + 30 * MIN,
      guest_name: 'Direct Guest',
      guest_email: 'direct@example.com',
      guest_tz: 'UTC',
      language: 'en',
      topic: TOPIC,
      link: null,
      cancel_token_hash: 'direct-hash',
      ip_hash: 'direct-ip',
      created_at: NOW,
      expires_at: NOW + DAY,
    },
    { start: at(D, '00:00'), end: at(day(9), '00:00') },
  );
  return row?.public_id ?? null;
}

describe('POST /api/bookings: success and side effects (R5, R7, R8, R10)', () => {
  it('T7 dev: 201 with a 22-char publicId and one pending row, expires_at = created + 24 h', async () => {
    const start = at(D, '10:00');
    const r = await submit(input({ type: 60, start: iso(start) }), { ip: '192.0.2.7' });
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ status: 'pending', publicId: expect.stringMatching(ID_RE), replyMinutes: 24 * 60 });
    const all = await rows();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({
      public_id: r.body.publicId,
      status: 'pending',
      type: 60,
      start_utc: start,
      end_utc: start + 60 * MIN,
      guest_name: 'Ana Lee',
      guest_email: 'ana@example.com',
      guest_tz: 'Europe/Paris',
      language: 'en',
      topic: TOPIC,
      link: null,
      decline_note: null,
      gcal_event_id: null,
      meet_url: null,
      tg_message_id: null,
      decided_at: null,
      created_at: NOW,
      expires_at: NOW + 24 * HOUR,
    });
    expect(all[0].ip_hash).toBe(await sha256('192.0.2.7:test-salt'));
  });

  it('T7 expires_at = start − 12 h when that is earlier; the link is stored trimmed', async () => {
    const start = at(day(1), '16:00'); // now + 28 h, clear of the fake busy block at now + 26 h
    const r = await submit(input({ start: iso(start), language: 'en', link: ' https://example.com/ana ' }));
    expect(r.status).toBe(201);
    expect((await rows())[0]).toMatchObject({ created_at: NOW, expires_at: start - 12 * HOUR, language: 'en', link: 'https://example.com/ana' });
    expect(r.body.replyMinutes).toBe(16 * 60); // expires_at − created_at = 28 h − 12 h (DD-31)
  });

  it('T8 dev: received email with the cancel link; the token is stored only as its SHA-256; telegram.new row', async () => {
    const r = await submit(input());
    expect(r.status).toBe(201);
    const publicId = r.body.publicId as string;
    const [row] = await rows();
    const out = await outbox();
    const mails = out.filter((o) => o.kind === 'mail').map((o) => JSON.parse(o.payload) as Record<string, string>);
    expect(mails).toHaveLength(1);
    expect(mails[0].to).toBe('ana@example.com');
    expect(mails[0].subject).toMatch(/^I got your request for /);
    const link = mails[0].text.match(/https:\/\/book\.example\.com\/cancel\?id=([A-Za-z0-9_-]+)&token=([A-Za-z0-9_-]+)/);
    expect(link?.[1]).toBe(publicId);
    const token = link![2];
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(row.cancel_token_hash).toBe(await sha256(token));
    expect(await sha256Hex(token)).toBe(row.cancel_token_hash);
    expect(Object.values(row)).not.toContain(token);
    expect(JSON.stringify(row)).not.toContain(token);
    expect(r.text).not.toContain(token);
    expect(out.filter((o) => o.kind === 'telegram.new').map((o) => JSON.parse(o.payload))).toEqual([{ publicId }]);
  });

  it('T21 production: 201 and a row; the mail failure (RESEND_API_KEY unset) is logged without guest data; waitUntil settles', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = createExecutionContext();
    const waitUntil = vi.spyOn(ctx, 'waitUntil');
    const r = await submit(input(), { env: PROD, ip: '192.0.2.44', ctx });
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ status: 'pending', publicId: expect.stringMatching(ID_RE), replyMinutes: 24 * 60 });
    expect(waitUntil).toHaveBeenCalledTimes(1);
    expect(await rows()).toEqual([expect.objectContaining({ public_id: r.body.publicId, status: 'pending' })]);
    expect(await outbox()).toEqual([]);
    const verify = fetches.find((f) => f.url === SITEVERIFY_URL)!;
    expect(Object.fromEntries(await verify.formData())).toEqual({
      secret: 'test-turnstile-secret',
      response: 'test-turnstile',
      remoteip: '192.0.2.44',
    });
    expect(error).toHaveBeenCalledTimes(1);
    const logged = error.mock.calls.flat().map(String).join('\n');
    expect(logged).toContain(r.body.publicId as string);
    for (const guest of ['Ana Lee', 'ana@example.com', TOPIC, 'Europe/Paris']) expect(logged).not.toContain(guest);
  });
});

describe('POST /api/bookings: slot, race and caps (R5 steps 10–12, R8, R9)', () => {
  it('T9 production: two parallel submits for one slot -> one 201, one 409 slot_taken, one row', async () => {
    freeBusy = barrier(2);
    const replies = await Promise.all([
      submit(input({ email: 'first@example.com' }), { env: PROD }),
      submit(input({ email: 'second@example.com' }), { env: PROD }),
    ]);
    expect(replies.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(replies.find((r) => r.status === 409)!.body).toEqual(TAKEN);
    expect(await rows()).toHaveLength(1);
  });

  it('T9 production: parallel submits for D 10:00 and D 10:30 (only the 15-min buffer apart) -> one 201, one 409 slot_taken, one row', async () => {
    freeBusy = barrier(2);
    const replies = await Promise.all([
      submit(input({ email: 'first@example.com' }), { env: PROD }),
      submit(input({ email: 'second@example.com', start: iso(at(D, '10:30')) }), { env: PROD }),
    ]);
    expect(replies.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(replies.find((r) => r.status === 409)!.body).toEqual(TAKEN);
    expect(await rows()).toHaveLength(1);
  });

  // Guard a alone: one seeded row on D, then insertIfFree with another email and IP, so guards b to d pass.
  it.each([
    ['a pending row 10:30–11:00 blocks 10:00–10:30 (buffer before the row)', 'pending', '10:30', '10:00', false],
    ['a pending row 10:00–10:30 blocks 10:30–11:00 (buffer after the row)', 'pending', '10:00', '10:30', false],
    ['a pending row 10:00–10:30 leaves 10:45–11:15 free (touching the widened edge)', 'pending', '10:00', '10:45', true],
    ['a pending row 10:45–11:15 leaves 10:00–10:30 free (touching the widened start edge)', 'pending', '10:45', '10:00', true],
    ['a confirmed row 10:00–10:30 does not block 10:00–10:30 (spec §3 Busy sources)', 'confirmed', '10:00', '10:00', true],
    ['a declined row 10:00–10:30 does not block 10:00–10:30', 'declined', '10:00', '10:00', true],
    ['an expired row 10:00–10:30 does not block 10:00–10:30', 'expired', '10:00', '10:00', true],
    ['a cancelled row 10:00–10:30 does not block 10:00–10:30', 'cancelled', '10:00', '10:00', true],
  ])('T9 guard a direct: %s', async (_case, status, seeded, hhmm, free) => {
    await seed({ status, start_utc: at(D, seeded) });
    expect(await insertDirect(at(D, hhmm))).toBe(free ? 'direct-id' : null);
  });

  it.each([
    ['today 16:00 host (under notice)', 30, at(day(0), '16:00')],
    ['day+10 17:30 host (after open hours)', 30, at(day(10), '17:30')],
    ['day+10 09:15 host (off the 30-min step)', 30, at(day(10), '09:15')],
    ['day+31 10:00 host (past the horizon)', 30, at(day(31), '10:00')],
    ['type 60 at 16:30 host (ends after 17:00)', 60, at(day(10), '16:30')],
  ])('T10 %s -> 409 slot_taken, no row', async (_case, type, start) => {
    const r = await submit(input({ type, start: iso(start) }));
    expect(r.status).toBe(409);
    expect(r.body).toEqual(TAKEN);
    expect(await rows()).toEqual([]);
  });

  it('T11 production: Google busy over the slot at submit -> 409 slot_taken, no row', async () => {
    freeBusy = () => busyAnswer([[at(D, '09:45'), at(D, '10:15')]]);
    const r = await submit(input(), { env: PROD });
    expect(r.status).toBe(409);
    expect(r.body).toEqual(TAKEN);
    expect(fetches.some((f) => f.url === FREEBUSY_URL)).toBe(true);
    expect(await rows()).toEqual([]);
  });

  it('T11 an existing pending row 10:00–10:30 blocks 10:30 (buffer) but not 11:00', async () => {
    await seed({ start_utc: at(D, '10:00') });
    const taken = await submit(input({ start: iso(at(D, '10:30')) }));
    expect(taken.status).toBe(409);
    expect(taken.body).toEqual(TAKEN);
    const ok = await submit(input({ start: iso(at(D, '11:00')) }));
    expect(ok.status).toBe(201);
    expect(await rows()).toHaveLength(2);
  });

  it('T12 production: a pending and a future confirmed row for the email -> 409 email_limit before any Google call', async () => {
    await seed({ guest_email: 'Guest@Example.com', start_utc: at(day(12), '10:00') });
    await seed({ guest_email: 'Guest@Example.com', status: 'confirmed', start_utc: at(day(13), '10:00') });
    const r = await submit(input({ email: 'guest@EXAMPLE.com' }), { env: PROD });
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ error: 'email_limit', message: expect.stringContaining('hi@example.com') });
    expect(fetches.filter((f) => f.url !== SITEVERIFY_URL)).toEqual([]);
    expect(await rows()).toHaveLength(2);
  });

  it.each([
    ['declined', { status: 'declined' }],
    ['expired', { status: 'expired' }],
    ['cancelled', { status: 'cancelled' }],
    ['confirmed in the past', { status: 'confirmed', start_utc: NOW - 2 * DAY }],
  ])('T12 two %s rows for the email do not count -> 201', async (_case, kind) => {
    await seed({ guest_email: 'Guest@Example.com', start_utc: at(day(12), '10:00'), ...kind });
    await seed({ guest_email: 'Guest@Example.com', start_utc: at(day(13), '10:00'), ...kind });
    const r = await submit(input({ email: 'guest@EXAMPLE.com' }), { env: PROD });
    expect(r.status).toBe(201);
  });

  it('T13 production: email cap race, 1 active row + two parallel submits -> one 201, one 409 email_limit', async () => {
    await seed({ guest_email: 'race@example.com' });
    freeBusy = barrier(2);
    const replies = await Promise.all([
      submit(input({ email: 'race@example.com', start: iso(at(D, '09:00')) }), { env: PROD }),
      submit(input({ email: 'RACE@example.com', start: iso(at(day(9), '15:00')) }), { env: PROD }),
    ]);
    expect(replies.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(replies.find((r) => r.status === 409)!.body).toEqual({ error: 'email_limit', message: expect.any(String) });
    const active = await env.DB.prepare("SELECT COUNT(*) AS n FROM bookings WHERE guest_email = 'race@example.com' COLLATE NOCASE")
      .first<{ n: number }>();
    expect(active?.n).toBe(2);
  });

  it('T13 production: day cap race, 2 rows on D + two parallel submits that day -> one 201, one 409 slot_taken', async () => {
    await seed({ status: 'confirmed', start_utc: at(D, '11:00') });
    await seed({ status: 'confirmed', start_utc: at(D, '12:00') });
    freeBusy = barrier(2);
    const replies = await Promise.all([
      submit(input({ email: 'one@example.com', start: iso(at(D, '09:00')) }), { env: PROD }),
      submit(input({ email: 'two@example.com', start: iso(at(D, '15:00')) }), { env: PROD }),
    ]);
    expect(replies.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(replies.find((r) => r.status === 409)!.body).toEqual(TAKEN);
    const onDay = await env.DB.prepare('SELECT COUNT(*) AS n FROM bookings WHERE start_utc >= ? AND start_utc < ?')
      .bind(at(D, '00:00'), at(day(9), '00:00'))
      .first<{ n: number }>();
    expect(onDay?.n).toBe(3);
  });

  it("T13 rows of other host days do not count toward D's cap (D holds 2 rows; one at host midnight after D, one the day before, one D+4) -> 201", async () => {
    // D at DAILY_CAP_CALLS − 1, so any counted row of another day turns the answer into 409.
    await seed({ status: 'confirmed', start_utc: at(D, '11:00') });
    await seed({ status: 'confirmed', start_utc: at(D, '12:00') });
    await seed({ start_utc: at(day(9), '00:00') }); // D's host day ends here, exclusive
    await seed({ status: 'confirmed', start_utc: at(day(7), '23:30') });
    await seed({ status: 'confirmed' }); // day(12) 10:00 = D+4
    const r = await submit(input());
    expect(r.status).toBe(201);
    expect(await rows()).toContainEqual(expect.objectContaining({ public_id: r.body.publicId, start_utc: at(D, '10:00') }));
  });

  it("T13 declined, expired and cancelled rows on D do not count toward D's cap (3 such rows) -> 201", async () => {
    await seed({ status: 'declined', start_utc: at(D, '11:00') });
    await seed({ status: 'expired', start_utc: at(D, '12:00') });
    await seed({ status: 'cancelled', start_utc: at(D, '13:00') });
    expect((await submit(input())).status).toBe(201);
  });
});

describe('POST /api/bookings: anti-spam (R5 steps 6–9)', () => {
  it('T14 honeypot -> 201 with a real-shaped publicId, no row, no outbox row (before the fill-time check)', async () => {
    const r = await submit(input({ website: 'x', elapsed: undefined }));
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ status: 'pending', publicId: expect.stringMatching(ID_RE) });
    expect(await rows()).toEqual([]);
    expect(await outbox()).toEqual([]);
  });

  it.each([[1999], [undefined], ['abc']])('T15 elapsed %j -> 400 too_fast, no row', async (elapsed) => {
    const r = await submit(input({ elapsed }));
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ error: 'too_fast', message: 'Please take a moment and try again.' });
    expect(await rows()).toEqual([]);
  });

  it('T15 elapsed 2000 passes', async () => {
    expect((await submit(input({ elapsed: 2000 }))).status).toBe(201);
  });

  it.each([
    ['an empty token', PROD, SITE, { token: '' }, () => Response.json({ success: true }), false],
    ['TURNSTILE_SECRET unset', { ...PROD, TURNSTILE_SECRET: undefined }, SITE, {}, () => Response.json({ success: true }), false],
    ['siteverify success false', PROD, SITE, {}, () => Response.json({ success: false }), true],
    ['siteverify fetch throws', PROD, SITE, {}, () => { throw new Error('network down'); }, true],
    ['DEV_MODE 1 on a non-localhost host', { ...PROD, DEV_MODE: '1' }, SITE, {}, () => Response.json({ success: false }), true],
  ] as const)('T16 production Turnstile, %s -> 403 captcha, no row', async (_case, mode, base, overrides, answer, called) => {
    siteverify = answer;
    const r = await submit(input(overrides), { env: mode, base });
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ error: 'captcha', message: expect.any(String) });
    expect(fetches.some((f) => f.url === SITEVERIFY_URL)).toBe(called);
    expect(fetches.filter((f) => f.url !== SITEVERIFY_URL)).toEqual([]);
    expect(await rows()).toEqual([]);
  });

  describe('T17 rate limit on the salted IP hash', () => {
    const IP = '192.0.2.99';
    const DAY_12 = [11, 30, 60, 120, 180, 240, 300, 400, 500, 700, 1000, 1430]; // minutes ago: 12 rows in 24 h, none in 10 min

    it('T17 3 rows from the caller in the last 10 min -> 429 rate, no new row', async () => {
      await ipRows(await sha256(`${IP}:test-salt`), [1, 5, 9]);
      const r = await submit(input(), { ip: IP });
      expect(r.status).toBe(429);
      expect(r.body).toEqual({ error: 'rate', message: expect.any(String) });
      expect(await rows()).toHaveLength(3);
    });

    it('T17 production: 3 rows from the caller in 10 min and the email at its cap -> 429 rate before the email cap and any Google call (R5 step 9)', async () => {
      await ipRows(await sha256(`${IP}:test-salt`), [1, 5, 9]);
      await seed({ guest_email: 'ana@example.com', start_utc: at(day(12), '10:00') });
      await seed({ guest_email: 'ana@example.com', status: 'confirmed', start_utc: at(day(13), '10:00') });
      const r = await submit(input({ email: 'ana@example.com' }), { env: PROD, ip: IP });
      expect(r.status).toBe(429);
      expect(r.body).toEqual({ error: 'rate', message: expect.any(String) });
      expect(fetches.filter((f) => f.url !== SITEVERIFY_URL)).toEqual([]);
      expect(await rows()).toHaveLength(5);
    });

    it('T17 12 rows from the caller in the last 24 h, all older than 10 min -> 429 rate', async () => {
      await ipRows(await sha256(`${IP}:test-salt`), DAY_12);
      const r = await submit(input(), { ip: IP });
      expect(r.status).toBe(429);
      expect(await rows()).toHaveLength(12);
    });

    it('T17 2 rows in 10 min and 11 in 24 h, or rows older than 24 h, stay under the limit -> 201', async () => {
      const ipHash = await sha256(`${IP}:test-salt`);
      await ipRows(ipHash, [2, 8, 20, 40, 90, 200, 400, 600, 800, 1000, 1200]);
      await ipRows(ipHash, [1441, 1500, 2000]);
      expect((await submit(input(), { ip: IP })).status).toBe(201);
    });

    it('T17 rows of another ip_hash do not count -> 201', async () => {
      await ipRows(await sha256('192.0.2.98:test-salt'), [1, 2, 3, 4]);
      expect((await submit(input(), { ip: IP })).status).toBe(201);
    });

    it.each([
      ['2 rows in the last 10 min plus 1 created exactly 10 min ago', [2, 8, 10]],
      ['11 rows in the last 24 h (older than 10 min) plus 1 created exactly 24 h ago', [...DAY_12.slice(1), 24 * 60]],
    ])('T17 %s -> 201 (a row at the window start does not count, as comments)', async (_case, minutesAgo) => {
      await ipRows(await sha256(`${IP}:test-salt`), minutesAgo);
      expect((await submit(input(), { ip: IP })).status).toBe(201);
    });

    it('T17 production race (DD-25): 4 parallel submits from one IP, other emails and days -> three 201, one 429 rate', async () => {
      freeBusy = barrier(4);
      const replies = await Promise.all(
        [D, day(9), day(10), day(11)].map((date, i) =>
          submit(input({ email: `guest${i}@example.com`, start: iso(at(date, '10:00')) }), { env: PROD, ip: IP }),
        ),
      );
      expect(replies.map((r) => r.status).sort()).toEqual([201, 201, 201, 429]);
      expect(replies.find((r) => r.status === 429)!.body).toEqual({ error: 'rate', message: expect.any(String) });
      const ipHash = await sha256(`${IP}:test-salt`);
      expect((await rows()).filter((r) => r.ip_hash === ipHash)).toHaveLength(3);
    });

    it('T17 production race, both caps (DD-25): email with 1 active row, IP with 2 rows in 10 min, 2 parallel submits -> one 201, one 429 rate', async () => {
      await seed({ guest_email: 'both@example.com' });
      await ipRows(await sha256(`${IP}:test-salt`), [1, 5]);
      freeBusy = barrier(2);
      const replies = await Promise.all([
        submit(input({ email: 'both@example.com', start: iso(at(D, '10:00')) }), { env: PROD, ip: IP }),
        submit(input({ email: 'both@example.com', start: iso(at(day(9), '10:00')) }), { env: PROD, ip: IP }),
      ]);
      // Guards c and d both stop the second insert; the recheck asks about the rate first (R5 step 12).
      expect(replies.map((r) => r.status).sort()).toEqual([201, 429]);
      expect(replies.find((r) => r.status === 429)!.body).toEqual({ error: 'rate', message: expect.any(String) });
      expect((await rows()).filter((r) => r.guest_email === 'both@example.com' && r.status === 'pending')).toHaveLength(2);
    });

    // Guard d alone: the seeded rows are `cancelled` (guards a to c pass), then insertIfFree from 'direct-ip' at NOW.
    it.each([
      ['3 rows of the IP in the last 10 min -> no row', 'direct-ip', [1, 5, 9], false],
      ['2 rows of the IP in the last 10 min -> row', 'direct-ip', [1, 9], true],
      ['12 rows of the IP in the last 24 h, all older than 10 min -> no row', 'direct-ip', DAY_12, false],
      ['11 rows of the IP in the last 24 h, all older than 10 min -> row', 'direct-ip', DAY_12.slice(1), true],
      ['3 rows of another ip_hash in the last 10 min -> row', 'other-ip', [1, 5, 9], true],
      ['12 rows of another ip_hash in the last 24 h -> row', 'other-ip', DAY_12, true],
      ['2 rows in the last 10 min plus 1 created exactly 10 min ago -> row', 'direct-ip', [1, 9, 10], true],
      ['11 rows in the last 24 h plus 1 created exactly 24 h ago -> row', 'direct-ip', [...DAY_12.slice(1), 24 * 60], true],
    ])('T17 guard d direct (DD-25): %s', async (_case, ipHash, minutesAgo, stored) => {
      await ipRows(ipHash, minutesAgo);
      expect(await insertDirect(at(D, '10:00'))).toBe(stored ? 'direct-id' : null);
    });
  });
});

describe('POST /api/bookings: origin, size and JSON (R5 steps 2–4)', () => {
  it.each([
    ['a foreign Origin', DEV, 'https://evil.example'],
    ['no Origin', DEV, null],
    ['a localhost Origin in production', PROD, 'http://localhost:4321'],
  ] as const)('T18 %s -> 403 origin', async (_case, mode, origin) => {
    const r = await submit(input(), { env: mode, origin });
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ error: 'origin', message: 'Request blocked.' });
    expect(await rows()).toEqual([]);
  });

  it('T18 dev accepts Origin http://localhost:4321 (the Astro dev server)', async () => {
    expect((await submit(input(), { origin: 'http://localhost:4321' })).status).toBe(201);
  });

  it('T18 content-length 20 001 -> 413 too_large before the body is read', async () => {
    const r = await submit(undefined, { raw: streamOf(JSON.stringify(input())), headers: { 'content-length': '20001' } });
    expect(r.status).toBe(413);
    expect(r.body).toEqual({ error: 'too_large', message: 'That is too long.' });
    expect(await rows()).toEqual([]);
  });

  it('T18 20 001 bytes streamed without content-length -> 413; exactly 20 000 bytes pass', async () => {
    const json = JSON.stringify(input());
    const padded = (size: number) => json + ' '.repeat(size - json.length);
    const big = padded(20_001);
    const tooLarge = await submit(undefined, { raw: streamOf(big.slice(0, 10_000), big.slice(10_000)) });
    expect(tooLarge.status).toBe(413);
    expect(await rows()).toEqual([]);
    const fits = await submit(undefined, { raw: streamOf(padded(20_000)) });
    expect(fits.status).toBe(201);
  });

  it.each(['{"type": 30,', '[]', 'null', '"text"', '42'])('T18 body %s -> 400 bad_request', async (raw) => {
    const r = await submit(undefined, { raw });
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ error: 'bad_request', message: expect.any(String) });
    expect(await rows()).toEqual([]);
  });
});

describe('POST /api/bookings: check order (R5 steps 2–9)', () => {
  const IP = '192.0.2.77';

  // Each case fails both checks of one adjacent pair. Pinned elsewhere: steps 6–7 (T14), 9–10 (T17 production), 10–11 (T12 production).
  // Steps 4–5 are pinned by T18: a body that is not a JSON object ([], "text", 42) answers 400 bad_request, not 400 field.
  it.each([
    ['origin (step 2) before size (step 3), dev: a foreign Origin and content-length 20 001', [], 403, { error: 'origin' }, [],
      () => submit(undefined, { origin: 'https://evil.example', raw: streamOf(JSON.stringify(input())), headers: { 'content-length': '20001' } })],
    ['size (step 3) before JSON (step 4), dev: 20 001 bytes of invalid JSON streamed without content-length', [], 413, { error: 'too_large' }, [],
      () => submit(undefined, { raw: streamOf('x'.repeat(10_000), 'x'.repeat(10_001)) })],
    ['fields (step 5) before honeypot (step 6), dev: email noat and website x', [], 400, { error: 'field', field: 'email' }, [],
      () => submit(input({ email: 'noat', website: 'x' }))],
    ['too_fast (step 7) before Turnstile (step 8), production: elapsed 1999 and siteverify success false', [], 400, { error: 'too_fast' }, [],
      () => submit(input({ elapsed: 1999 }), { env: PROD })],
    ['Turnstile (step 8) before rate (step 9), production: 3 rows of the IP in 10 min and siteverify success false', [1, 5, 9], 403,
      { error: 'captcha' }, [SITEVERIFY_URL], () => submit(input(), { env: PROD, ip: IP })],
  ])("R5 order: a request that fails two adjacent checks gets the earlier check's answer: %s", async (_pair, ipRowsAgo, status, error, fetched, send) => {
    siteverify = () => Response.json({ success: false });
    await ipRows(await sha256(`${IP}:test-salt`), ipRowsAgo);
    const r = await send();
    expect(r.status).toBe(status);
    expect(r.body).toEqual({ ...error, message: expect.any(String) });
    expect(fetches.map((f) => f.url)).toEqual(fetched); // too_fast: no siteverify call; captcha: siteverify only, no Google
    expect(await rows()).toHaveLength(ipRowsAgo.length); // no new row
  });
});

describe('POST /api/bookings: fields (R6)', () => {
  const a = (n: number) => 'a'.repeat(n);

  it.each([
    ['type', { type: 45 }],
    ['type', { type: '30' }],
    ['type', { type: undefined }],
    ['start', { start: '2027-01-05 10:00' }],
    ['start', { start: 'tomorrow' }],
    ['start', { start: '2027-02-30T03:00:00Z' }], // DD-25: V8 rolls it over to 2 March
    ['start', { start: '+010000-01-01T00:00:00Z' }], // expanded year: round-trips in V8, only START_RE refuses it
    ['name', { name: '' }],
    ['name', { name: a(61) }],
    ['name', { name: 'see www.x.com' }],
    ['email', { email: 'a b@x.com' }],
    ['email', { email: 'a,b@x.com' }],
    ['email', { email: 'a>b@x.com' }],
    ['email', { email: 'noat' }],
    ['email', { email: `${a(243)}@example.com` }],
    ['language', { language: 'fr' }],
    ['language', { language: undefined }],
    ['topic', { topic: a(19) }],
    ['topic', { topic: a(1001) }],
    ['topic', { topic: 'Links: https://a.example https://b.example www.c.example' }],
    ['link', { link: 'ftp://x.com' }],
    ['link', { link: `https://example.com/${a(281)}` }],
    ['link', { link: 'javascript:alert(1)' }],
    ['tz', { tz: 'Mars/Base' }],
    ['tz', { tz: '+07:00' }],
    ['tz', { tz: '' }],
    ['type', { type: 45, tz: '' }],
    ['name', { name: '', email: 'noat' }],
    ['topic', { topic: 'too short', link: 'ftp://x.com' }],
  ])('T19 field %s: %j -> 400 field', async (field, overrides) => {
    const r = await submit(input(overrides));
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ error: 'field', field, message: expect.any(String) });
    expect(await rows()).toEqual([]);
  });

  it('T19 an offered start in the .000Z form passes (DD-25)', async () => {
    expect((await submit(input({ start: iso(at(D, '10:00')).replace('Z', '.000Z') }))).status).toBe(201);
  });

  it('T19 the email message is the design copy', async () => {
    expect((await submit(input({ email: 'noat' }))).body.message).toBe('Enter a full email address, like name@example.com.');
  });

  it('T19 boundary values pass: name 1 and 60, email 254, topic 20 and 1000 with 2 links, link 300', async () => {
    const twoLinks = 'https://a.example and https://b.example ';
    const long = input({
      name: a(60),
      email: `${a(242)}@example.com`,
      topic: twoLinks + a(1000 - twoLinks.length),
      link: `https://example.com/${a(280)}`,
      tz: 'America/Argentina/Buenos_Aires',
    });
    expect((await submit(long)).status).toBe(201);
    const short = input({ name: 'A', email: 'b@example.com', topic: a(20), start: iso(at(D, '14:00')) });
    expect((await submit(short)).status).toBe(201);
  });

  it('T20 cleaning: invisible and control characters stripped, whitespace folded, CRLF -> LF, HTML kept as text', async () => {
    const r = await submit(
      input({
        name: '  Ana\u0000 ​\u0085 Lee \n',
        email: '  Guest.Name@Example.COM ',
        topic: 'Line one\r\nLine two\r\n\r\n\r\n\r\n<b>hi</b> and a few more words',
        link: ' https://example.com/ana‏ ',
        tz: ' Europe/Paris ',
      }),
    );
    expect(r.status).toBe(201);
    expect((await rows())[0]).toMatchObject({
      guest_name: 'Ana Lee',
      guest_email: 'Guest.Name@Example.COM',
      topic: 'Line one\nLine two\n\n<b>hi</b> and a few more words',
      link: 'https://example.com/ana',
      guest_tz: 'Europe/Paris',
    });
  });
});

describe('POST /api/bookings: Google failure (R1)', () => {
  it('T22 production: freeBusy 500 at submit -> 500 server, no row, no Google text in the body', async () => {
    freeBusy = () => Response.json({ error: { code: 500, message: 'backend' } }, { status: 500 });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = await submit(input(), { env: PROD });
    expect(r.status).toBe(500);
    expect(r.body).toEqual({ error: 'server', message: expect.any(String) });
    expect(r.text).not.toMatch(/freeBusy|google|calendar/i);
    expect(error.mock.calls.flat().map(String).join('\n')).not.toContain('freeBusy');
    expect(await rows()).toEqual([]);
  });
});

// The owner's notice (DD-31; L12 invariants): the booking route and GET /api/slots offer the same starts; the expiry and
// replyMinutes follow the notice; the guest email and the owner's Telegram line state the same window.
describe('POST /api/bookings with the notice setting (DD-31)', () => {
  const T = at(D, '10:00'); // the start of input()
  const DEV_TG: Env = { ...DEV, TELEGRAM_CHAT_ID: '424242' }; // the dev Telegram then writes the request message too
  const CASES = [
    [24, 12 * HOUR, '12 hours'],
    [12, 6 * HOUR, '6 hours'],
    [6, 3 * HOUR, '3 hours'],
    [1, 30 * MIN, '30 minutes'],
  ] as const;
  const setNotice = (hours: number) =>
    env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('notice_hours', ?, ?)").bind(String(hours), NOW).run();
  /** GET /api/slots (dev, type 30) for host date `date`: the notice it reports and its slot starts. */
  async function offered(date: string) {
    const res = await worker.fetch(new Request(`${LOCAL}/api/slots?type=30&from=${date}&to=${date}`), DEV, createExecutionContext());
    const body = (await res.json()) as { noticeHours: number; slots: Array<{ start: string }> };
    return { noticeHours: body.noticeHours, starts: body.slots.map((s) => s.start) };
  }

  afterEach(() => env.DB.prepare('DELETE FROM settings').run());

  it.each(CASES)(
    'notice %i h: 1 min short of the notice neither route offers the start; at the notice both do, and the request waits %d ms',
    async (hours, window, words) => {
      await setNotice(hours);
      vi.setSystemTime(T - hours * HOUR + MIN);
      expect(await offered(D)).toEqual({ noticeHours: hours, starts: expect.not.arrayContaining([iso(T)]) });
      expect(await submit(input())).toMatchObject({ status: 409, body: TAKEN });
      expect(await rows()).toEqual([]);

      const created = T - hours * HOUR;
      vi.setSystemTime(created);
      expect((await offered(D)).starts).toContain(iso(T));
      const r = await submit(input(), { env: DEV_TG });
      expect(r.status).toBe(201);
      const [row] = await rows();
      expect(row).toMatchObject({ start_utc: T, created_at: created, expires_at: created + window });
      const expires = row.expires_at as number;
      expect(created < expires && expires < T).toBe(true);
      expect(r.body).toEqual({ status: 'pending', publicId: row.public_id, replyMinutes: window / MIN });

      const out = await outbox();
      const mail = JSON.parse(out.find((o) => o.kind === 'mail')!.payload) as { text: string };
      expect(mail.text).toContain(`I’ll reply within ${words}.`);
      const telegram = JSON.parse(out.find((o) => o.kind === 'telegram.sendMessage')!.payload) as { text: string };
      expect(telegram.text).toContain(`Expires in ${words} if you don’t decide.`);
    },
  );

  it('one successful POST reads the notice once: the slot check and the expiry use the same read (build task 3)', async () => {
    await setNotice(6);
    const settingsSql: string[] = [];
    // The real D1 binding, recording every statement that names the settings table.
    const DB = new Proxy(env.DB, {
      get(target, key) {
        if (key === 'prepare') {
          return (query: string) => {
            if (/\bsettings\b/i.test(query)) settingsSql.push(query);
            return target.prepare(query);
          };
        }
        const value: unknown = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const r = await submit(input(), { env: { ...DEV, DB } });
    expect(r.status).toBe(201);
    expect(settingsSql).toHaveLength(1);
    expect(settingsSql[0]).toMatch(/^\s*SELECT\b/i);
  });

  it.each([24, 12, 6, 1])('notice %i h: a slot 20 days ahead expires 24 h after the request (replyMinutes 1440)', async (hours) => {
    await setNotice(hours);
    const r = await submit(input({ start: iso(at(day(20), '10:00')) }));
    expect(r.status).toBe(201);
    expect((await rows())[0]).toMatchObject({ created_at: NOW, expires_at: NOW + 24 * HOUR });
    expect(r.body.replyMinutes).toBe(24 * 60);
  });
});
