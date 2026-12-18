// GET and POST /api/cancel (spec §2 item 8, §4, §5.1; DD-09; L7 READINESS P1–P10, P15, P16, decision table, K1–K12).
// Production mode stubs fetch (Google token, events.delete, the Bot API; any other URL throws) with synthetic values;
// DEV mode runs on the fakes into dev_outbox. Each test imports a fresh Worker: google.ts caches the access token.
import { applyD1Migrations, createExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLAIM_MS } from '../src/worker/lib/db';
import type { Env } from '../src/worker/lib/env';
import { sha256Hex } from '../src/worker/lib/security';

type Worker = (typeof import('../src/worker/index'))['default'];
type Json = Record<string, unknown>;
type Call = { url: string; method: string; body: string };
type Reply = { status: number; body: Json };

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.parse('2027-01-04T12:00:00Z'); // Mon 4 Jan, 12:00 host time (UTC)
const SITE = 'https://book.example.com';
const LOCAL = 'http://localhost';
const OWNER = 424242;
const BOT = 'test-bot-token';
const BOT_API = `https://api.telegram.org/bot${BOT}/`;
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const EVENT_URL = 'https://www.googleapis.com/calendar/v3/calendars/primary/events/';
const START = Date.parse('2027-01-08T10:00:00Z'); // Fri 8 Jan 10:00–11:00 UTC, 11:00 AM in Paris (type 60)
const MSG = 77; // tg_message_id of the seeded row
const TOKEN = 'q7Xn2vB9kLm4Rt8sWz1yHc6uJd3fGp5aEo0iNb-_Q2w'; // pub-1's cancel token (43 chars, as randomId(32))
const WRONG = 'q7Xn2vB9kLm4Rt8sWz1yHc6uJd3fGp5aEo0iNb-_Q2x'; // the same length, last character changed
const OTHER = 'Lk2Wq9Zr4Tx7Yb1Nc5Vm8Hd3Gf6Js0Pa-_Ue2Io9Rty'; // pub-2's token

const PROD: Env = {
  ...env,
  DEV_MODE: undefined,
  SITE_URL: SITE,
  GOOGLE_CLIENT_ID: 'test-client',
  GOOGLE_CLIENT_SECRET: 'test-secret',
  GOOGLE_REFRESH_TOKEN: 'test-refresh',
  RESEND_API_KEY: undefined,
  TELEGRAM_BOT_TOKEN: BOT,
  TELEGRAM_CHAT_ID: String(OWNER),
};
const DEV: Env = { ...PROD, DEV_MODE: '1', TELEGRAM_BOT_TOKEN: undefined };

const REQUEST = [
  'New call request · Deep dive, 60 min',
  '',
  'Fri 8 Jan · 10:00–11:00 UTC',
  '11:00 AM in Paris for the guest',
  '',
  'Ana Lee · ana@example.com',
  '',
  '“A seeded request about slow travel and books”',
].join('\n');
const CANCELLED = `${REQUEST}\n\nCancelled by the guest. The time is free again.`;
const NOTICE = 'Ana Lee cancelled 10:00–11:00 on Fri 8 Jan';
const CALENDAR_ONLY = {
  inline_keyboard: [[{ text: 'Open that day in Google Calendar', url: 'https://calendar.google.com/calendar/r/day/2027/1/8' }]],
};
const NO_PREVIEW = { link_preview_options: { is_disabled: true } };
const DONE: Reply = { status: 200, body: { status: 'cancelled' } };
const NOT_FOUND: Reply = { status: 404, body: { error: 'not_found' } };
const BAD_REQUEST: Reply = { status: 400, body: { error: 'bad_request', message: 'Something went wrong. Please try again.' } };
const TOO_LARGE: Reply = { status: 413, body: { error: 'too_large', message: 'That is too long.' } };
const ORIGIN: Reply = { status: 403, body: { error: 'origin', message: 'Request blocked.' } };
const SERVER_ERROR: Reply = { status: 500, body: { error: 'server', message: 'Something went wrong. Please try again.' } };
const CONFIRMED = { status: 'confirmed', gcal_event_id: 'evt-1', meet_url: 'https://meet.google.com/abc-defg-hij', decided_at: NOW - DAY };
const STATUSES = ['pending', 'confirmed', 'declined', 'expired', 'cancelled'] as const;

let worker: Worker;
let calls: Call[];
let remove: () => Response | Promise<Response>;
let botAnswer: () => Response;

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.batch([env.DB.prepare('DELETE FROM bookings'), env.DB.prepare('DELETE FROM dev_outbox')]);
  calls = [];
  remove = () => new Response(null, { status: 204 });
  botAnswer = () => Response.json({ ok: true, result: { message_id: 901 } });
  vi.stubGlobal('fetch', async (resource: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(resource, init);
    const call = { url: request.url, method: request.method, body: await request.text() };
    calls.push(call);
    if (call.url === TOKEN_URL) return Response.json({ access_token: 'test-access', expires_in: 3600 });
    if (call.url.startsWith(EVENT_URL) && call.method === 'DELETE') return remove();
    if (call.url.startsWith(BOT_API)) return botAnswer();
    throw new Error(`unexpected fetch ${call.url}`);
  });
  vi.spyOn(console, 'log').mockImplementation(() => {}); // the DEV fakes print every message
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

const rowOf = (publicId = 'pub-1') => env.DB.prepare('SELECT * FROM bookings WHERE public_id = ?').bind(publicId).first<Json>();
/** dev_outbox rows as [kind, payload], in order. */
const outbox = async () =>
  (await env.DB.prepare('SELECT kind, payload FROM dev_outbox ORDER BY id').all<{ kind: string; payload: string }>()).results.map(
    (o) => [o.kind, JSON.parse(o.payload) as Json],
  );
/** Bot API calls as { method, ...payload }, in call order. */
const bot = () =>
  calls.filter((c) => c.url.startsWith(BOT_API)).map((c) => ({ method: c.url.slice(BOT_API.length), ...(JSON.parse(c.body) as Json) }));
const deletes = () => calls.filter((c) => c.method === 'DELETE').map((c) => c.url);
const spyLogs = () => (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
const logLines = (spies: ReturnType<typeof spyLogs>) => spies.flatMap((s) => s.mock.calls.map((args) => args.join(' ')));

const edit = (text: string) => ({ method: 'editMessageText', chat_id: String(OWNER), message_id: MSG, text, reply_markup: CALENDAR_ONLY, ...NO_PREVIEW });
const notice = (text: string, replyTo: number | null = MSG) => ({
  method: 'sendMessage',
  chat_id: String(OWNER),
  text,
  ...NO_PREVIEW,
  ...(replyTo === null ? {} : { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } }),
});
/** A Bot API call as edit() and notice() describe it, as the DEV fake's dev_outbox row. */
const asOutbox = ({ method, ...payload }: Json) => [`telegram.${String(method)}`, payload];

/** Inserts one request (Ana Lee, Fri 8 Jan 10:00 host, pending, message MSG) whose cancel token is `token`. */
async function seed(overrides: Json = {}, token = TOKEN) {
  const row: Json = {
    public_id: 'pub-1',
    type: 60,
    start_utc: START,
    end_utc: START + HOUR,
    guest_name: 'Ana Lee',
    guest_email: 'ana@example.com',
    guest_tz: 'Europe/Paris',
    language: 'en',
    topic: 'A seeded request about slow travel and books',
    status: 'pending',
    cancel_token_hash: await sha256Hex(token),
    ip_hash: 'seed-ip',
    created_at: NOW - HOUR,
    expires_at: NOW + 23 * HOUR,
    tg_message_id: MSG,
    ...overrides,
  };
  const keys = Object.keys(row);
  await env.DB.prepare(`INSERT INTO bookings (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
    .bind(...Object.values(row))
    .run();
  return (await rowOf(row.public_id as string))!;
}

async function reply(res: Response): Promise<Reply> {
  expect(res.headers.get('content-type')).toMatch(/^application\/json/);
  expect(res.headers.get('cache-control')).toBe('no-store');
  return { status: res.status, body: (await res.json()) as Json };
}
const baseOf = (mode: Env) => (mode.DEV_MODE === '1' ? LOCAL : SITE);

/** GET /api/cancel with `id` and `token` in the query (left out when undefined). */
async function look(id: string | undefined, token: string | undefined, mode = PROD): Promise<Reply> {
  const query = new URLSearchParams();
  if (id !== undefined) query.set('id', id);
  if (token !== undefined) query.set('token', token);
  return reply(await worker.fetch(new Request(`${baseOf(mode)}/api/cancel?${query}`), mode, createExecutionContext()));
}

type PostOptions = { env?: Env; origin?: string | null; raw?: BodyInit; headers?: Record<string, string> };
/** POST /api/cancel from the page's own origin unless `origin` says otherwise. */
async function post(body: unknown, o: PostOptions = {}): Promise<Reply> {
  const mode = o.env ?? PROD;
  const headers = new Headers({ 'content-type': 'application/json', ...o.headers });
  const origin = o.origin === undefined ? baseOf(mode) : o.origin;
  if (origin !== null) headers.set('origin', origin);
  const request = new Request(`${baseOf(mode)}/api/cancel`, { method: 'POST', headers, body: o.raw ?? JSON.stringify(body) });
  return reply(await worker.fetch(request, mode, createExecutionContext()));
}
const creds = (extra: Json = {}) => ({ id: 'pub-1', token: TOKEN, ...extra });

const streamOf = (...chunks: string[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
  });

describe('GET /api/cancel (K1, K2)', () => {
  it.each(STATUSES)('K1 a %s row → 200 with exactly status, type, start and end; the row unchanged', async (status) => {
    const before = await seed(status === 'pending' ? {} : { status, decided_at: NOW - DAY });
    expect(await look('pub-1', TOKEN)).toEqual({
      status: 200,
      body: { status, type: 60, start: '2027-01-08T10:00:00Z', end: '2027-01-08T11:00:00Z' },
    });
    expect(await rowOf()).toEqual(before);
    expect(calls).toEqual([]);
  });

  it('K1 a Quick chat → type 30 and its own end', async () => {
    await seed({ type: 30, end_utc: START + 30 * MIN });
    expect(await look('pub-1', TOKEN)).toEqual({
      status: 200,
      body: { status: 'pending', type: 30, start: '2027-01-08T10:00:00Z', end: '2027-01-08T10:30:00Z' },
    });
  });

  const lookups: Array<[string, string | undefined, string | undefined]> = [
    ['an unknown id', 'pub-unknown', TOKEN],
    ['a wrong token of the same length', 'pub-1', WRONG],
    ['another row’s token', 'pub-1', OTHER],
    ['no id', undefined, TOKEN],
    ['no token', 'pub-1', undefined],
    ['an empty id', '', TOKEN],
    ['an empty token', 'pub-1', ''],
  ];
  it.each(lookups)('K2 %s → 404 not_found in production and DEV; nothing written, no outbound call', async (_name, id, token) => {
    const before = await seed();
    await seed({ public_id: 'pub-2' }, OTHER);
    expect(await look(id, token)).toEqual(NOT_FOUND);
    expect(await look(id, token, DEV)).toEqual(NOT_FOUND);
    expect(await rowOf()).toEqual(before);
    expect(calls).toEqual([]);
    expect(await outbox()).toEqual([]);
  });
});

describe('POST /api/cancel: credentials and checks in order (K2, K3)', () => {
  const bodies: Array<[string, Json]> = [
    ['an unknown id', { id: 'pub-unknown', token: TOKEN }],
    ['a wrong token of the same length', { id: 'pub-1', token: WRONG }],
    ['another row’s token', { id: 'pub-1', token: OTHER }],
    ['no id', { token: TOKEN }],
    ['no token', { id: 'pub-1' }],
    ['an empty id', { id: '', token: TOKEN }],
    ['an empty token', { id: 'pub-1', token: '' }],
    ['a number id', { id: 1, token: TOKEN }],
    ['an array token', { id: 'pub-1', token: [TOKEN] }],
    ['a null token', { id: 'pub-1', token: null }],
  ];
  it.each(bodies)('K2 %s → 404 not_found in production and DEV; nothing written, no outbound call', async (_name, body) => {
    const before = await seed(CONFIRMED);
    await seed({ public_id: 'pub-2' }, OTHER);
    expect(await post(body)).toEqual(NOT_FOUND);
    expect(await post(body, { env: DEV })).toEqual(NOT_FOUND);
    expect(await rowOf()).toEqual(before);
    expect(calls).toEqual([]);
    expect(await outbox()).toEqual([]);
  });

  const origins: Array<[string, string | null]> = [
    ['no Origin', null],
    ['a foreign Origin', 'https://evil.example'],
    ['a localhost Origin in production', 'http://localhost:4321'],
  ];
  it.each(origins)('K3 %s with valid credentials → 403 origin; the row unchanged', async (_name, origin) => {
    const before = await seed();
    expect(await post(creds(), { origin })).toEqual(ORIGIN);
    expect(await rowOf()).toEqual(before);
    expect(calls).toEqual([]);
  });

  it.each(origins.slice(0, 2))(
    'K3 %s with valid credentials and a body over 20 000 bytes → 403 origin, not 413 (same-origin is checked first); the row unchanged',
    async (_name, origin) => {
      const before = await seed();
      expect(await post(undefined, { origin, raw: JSON.stringify(creds()).padEnd(20_001, ' ') })).toEqual(ORIGIN);
      expect(await rowOf()).toEqual(before);
      expect(calls).toEqual([]);
    },
  );

  it('K3 content-length over 20 000 → 413; 20 001 bytes streamed without it → 413; exactly 20 000 bytes pass', async () => {
    const before = await seed();
    const json = JSON.stringify(creds());
    expect(await post(undefined, { raw: streamOf(json), headers: { 'content-length': '20001' } })).toEqual(TOO_LARGE);
    const big = json.padEnd(20_001, ' ');
    expect(await post(undefined, { raw: streamOf(big.slice(0, 10_000), big.slice(10_000)) })).toEqual(TOO_LARGE);
    expect(await rowOf()).toEqual(before);
    expect(calls).toEqual([]);
    expect(await post(undefined, { raw: streamOf(json.padEnd(20_000, ' ')) })).toEqual(DONE);
  });

  it.each(['{"id": "pub-1",', '[]', 'null', '"pub-1"', '42'])('K3 body %s → 400 bad_request; the row unchanged', async (raw) => {
    const before = await seed();
    expect(await post(undefined, { raw })).toEqual(BAD_REQUEST);
    expect(await rowOf()).toEqual(before);
  });

  it.each([['a number', 42], ['an object', { text: 'hi' }], ['an array', ['hi']], ['true', true]] as Array<[string, unknown]>)(
    'K3 a note that is %s → 400 bad_request; the row unchanged',
    async (_name, note) => {
      const before = await seed();
      expect(await post(creds({ note }))).toEqual(BAD_REQUEST);
      expect(await rowOf()).toEqual(before);
      expect(calls).toEqual([]);
    },
  );

  it('K3 a note of the wrong type → 400 bad_request, checked before the credentials; the row unchanged', async () => {
    const before = await seed();
    expect(await post({ id: 'pub-1', token: WRONG, note: 7 })).toEqual(BAD_REQUEST);
    expect(await rowOf()).toEqual(before);
    expect(calls).toEqual([]);
  });

  const notes: Array<[string, unknown, string]> = [
    ['absent', undefined, CANCELLED],
    ['null', null, CANCELLED],
    ['of whitespace only', ' \n\t ', CANCELLED],
    ['of exactly 1 700 units (shown whole, P10)', 'n'.repeat(1_700), `${CANCELLED}\n${'n'.repeat(1_700)}`],
    ['of 5 000 characters (no limit of its own, P4; Telegram shows its first 1 699 and "…", P10)', 'n'.repeat(5_000), `${CANCELLED}\n${'n'.repeat(1_699)}…`],
    ['whose unit 1 699 starts a surrogate pair (cut before the pair, P10)', `${'n'.repeat(1_698)}\u{1F600}n`, `${CANCELLED}\n${'n'.repeat(1_698)}…`],
    ['with control and zero-width characters', '​Sorry,\r\nsomething\u0007 came up.‮', `${CANCELLED}\nSorry,\nsomething came up.`],
  ];
  it.each(notes)('K3 a note %s → cancelled; the edit shows the cleaned note as its own last line, or no note line', async (_name, note, text) => {
    await seed();
    expect(await post(note === undefined ? creds() : creds({ note }))).toEqual(DONE);
    expect(bot()).toEqual([edit(text)]);
  });

  // P10 (review r02): the longest request the booking field limits allow, so only the note's cut keeps each Telegram
  // text within Telegram's 4096 characters.
  const MAXIMAL = {
    guest_name: 'N'.repeat(60),
    guest_email: `${'e'.repeat(242)}@example.com`, // 254
    extra_guests_json: JSON.stringify([`${'a'.repeat(242)}@example.com`, `${'b'.repeat(242)}@example.com`]), // 2 × 254
    topic: 't'.repeat(1_000),
    link: `https://example.com/${'l'.repeat(280)}`, // 300
  };
  const LONG_NOTE = 'x'.repeat(5_000);
  const CUT = `${'x'.repeat(1_699)}…`;

  it('K3 a maximal pending request with a 5 000-character note → cancelled; the edit within 4096 characters, ending with the cut note, calendar-only keyboard', async () => {
    await seed(MAXIMAL);
    expect(await post(creds({ note: LONG_NOTE }))).toEqual(DONE);
    const sent: Json[] = bot();
    expect(sent.map((c) => c.method)).toEqual(['editMessageText']);
    expect(sent[0].reply_markup).toEqual(CALENDAR_ONLY);
    expect(String(sent[0].text).length).toBeLessThanOrEqual(4096);
    expect(String(sent[0].text).endsWith(`\n\nCancelled by the guest. The time is free again.\n${CUT}`)).toBe(true);
  });

  it('K3 a maximal confirmed request with a 5 000-character note → cancelled; the edit and the notice within 4096 characters, the notice ending with the cut note', async () => {
    await seed({ ...CONFIRMED, ...MAXIMAL });
    expect(await post(creds({ note: LONG_NOTE }))).toEqual(DONE);
    const sent: Json[] = bot();
    expect(sent.map((c) => c.method)).toEqual(['editMessageText', 'sendMessage']);
    for (const c of sent) expect(String(c.text).length).toBeLessThanOrEqual(4096);
    expect(sent[1].text).toBe(`${'N'.repeat(60)} cancelled 10:00–11:00 on Fri 8 Jan\n${CUT}`);
  });
});

describe('cancel a pending request (K4, K5, P15)', () => {
  it.each([['without a note', undefined], ['with a note', 'Something came up, sorry!']])(
    'K4 %s → 200 cancelled, decided_at = now, one edit of the request message; no Google call',
    async (_name, note) => {
      await seed();
      expect(await post(note === undefined ? creds() : creds({ note }))).toEqual(DONE);
      expect(await rowOf()).toMatchObject({ status: 'cancelled', decided_at: NOW, gcal_event_id: null });
      expect(bot()).toEqual([edit(note === undefined ? CANCELLED : `${CANCELLED}\n${note}`)]);
      expect(calls).toHaveLength(1);
    },
  );

  it.each([['no claim', null], ['a claim exactly CLAIM_MS old (stale)', NOW - CLAIM_MS]])('K5 %s → cancelled', async (_name, decidedAt) => {
    await seed({ decided_at: decidedAt });
    expect(await post(creds())).toEqual(DONE);
    expect(await rowOf()).toMatchObject({ status: 'cancelled', decided_at: NOW });
  });

  it('K5 a claim younger than CLAIM_MS (an owner decision is running) → 409 pending; the row unchanged, nothing sent', async () => {
    const before = await seed({ decided_at: NOW - CLAIM_MS + 1 });
    expect(await post(creds())).toEqual({ status: 409, body: { status: 'pending' } });
    expect(await rowOf()).toEqual(before);
    expect(calls).toEqual([]);
  });

  it('P15 a pending row past expires_at before the cron ran → GET pending, POST cancelled', async () => {
    await seed({ expires_at: NOW - MIN });
    expect((await look('pub-1', TOKEN)).body).toMatchObject({ status: 'pending' });
    expect(await post(creds())).toEqual(DONE);
    expect(await rowOf()).toMatchObject({ status: 'cancelled', decided_at: NOW });
  });
});

describe('cancel a confirmed call (K6–K8, P16)', () => {
  it.each([['without a note', undefined], ['with a note', 'Something came up, sorry!']])(
    'K6 %s → one events.delete before the row changes, cancelled, the status line edited, then the notice as a reply',
    async (_name, note) => {
      let statusAtDelete: unknown;
      remove = async () => {
        statusAtDelete = (await rowOf())?.status;
        return new Response(null, { status: 204 });
      };
      await seed(CONFIRMED);
      expect(await post(note === undefined ? creds() : creds({ note }))).toEqual(DONE);
      expect(deletes()).toEqual([`${EVENT_URL}evt-1?sendUpdates=all`]);
      expect(statusAtDelete).toBe('confirmed');
      expect(await rowOf()).toMatchObject({ status: 'cancelled', decided_at: NOW });
      expect(bot()).toEqual([edit(CANCELLED), notice(note === undefined ? NOTICE : `${NOTICE}\n${note}`)]);
    },
  );

  it.each([404, 410])('K6 Google answers %s (the event is already gone) → cancelled the same way', async (code) => {
    remove = () => new Response(null, { status: code });
    await seed(CONFIRMED);
    expect(await post(creds())).toEqual(DONE);
    expect(deletes()).toHaveLength(1);
    expect(await rowOf()).toMatchObject({ status: 'cancelled', decided_at: NOW });
    expect(bot()).toEqual([edit(CANCELLED), notice(NOTICE)]);
  });

  it('K6 Google answers 500 → 500 server; the row still confirmed, no Telegram; one log line with the class only', async () => {
    const logs = spyLogs();
    remove = () => new Response('backend error', { status: 500 });
    const before = await seed(CONFIRMED);
    expect(await post(creds({ note: 'A private note' }))).toEqual(SERVER_ERROR);
    expect(await rowOf()).toEqual(before);
    expect(bot()).toEqual([]);
    expect(logLines(logs)).toEqual(['POST /api/cancel failed (GoogleError)']);
  });

  it('K7 a cancelled row → 200 cancelled again; no Google, no Telegram, decided_at unchanged', async () => {
    const before = await seed({ ...CONFIRMED, status: 'cancelled' });
    expect(await post(creds())).toEqual(DONE);
    expect(await rowOf()).toEqual(before);
    expect(calls).toEqual([]);
  });

  it('K7 two POSTs on a confirmed row → both 200; one events.delete and one notice in total', async () => {
    await seed(CONFIRMED);
    expect(await post(creds())).toEqual(DONE);
    expect(await post(creds({ note: 'again' }))).toEqual(DONE);
    expect(deletes()).toHaveLength(1);
    expect(bot()).toEqual([edit(CANCELLED), notice(NOTICE)]);
  });

  it.each(['declined', 'expired'])('K8 a %s row → 409 with its status; nothing written or sent', async (status) => {
    const before = await seed({ status, decided_at: NOW - DAY });
    expect(await post(creds())).toEqual({ status: 409, body: { status } });
    expect(await rowOf()).toEqual(before);
    expect(calls).toEqual([]);
  });

  it('P16 a confirmed call whose time has passed → the event deleted, cancelled', async () => {
    await seed({ ...CONFIRMED, start_utc: NOW - DAY, end_utc: NOW - DAY + HOUR, expires_at: NOW - 2 * DAY });
    expect(await post(creds())).toEqual(DONE);
    expect(deletes()).toHaveLength(1);
    expect(await rowOf()).toMatchObject({ status: 'cancelled', decided_at: NOW });
  });
});

describe('races (K9)', () => {
  /** env.DB whose first read of a row by public id returns what it read and then runs `sql`: a parallel request that
   * changes the row between this request's read and its UPDATE. */
  const changedAfterRead = (sql: string): D1Database => {
    let fired = false;
    return new Proxy(env.DB, {
      get: (db, key) =>
        key !== 'prepare'
          ? Reflect.get(db, key)
          : (query: string) => {
              const statement = db.prepare(query);
              if (fired || !query.startsWith('SELECT * FROM bookings WHERE public_id')) return statement;
              const bind = statement.bind.bind(statement);
              return Object.assign(statement, {
                bind: (...values: unknown[]) => {
                  const bound = bind(...values);
                  const first = bound.first.bind(bound);
                  return Object.assign(bound, {
                    first: async () => {
                      const read = await first();
                      fired = true;
                      await db.prepare(sql).run();
                      return read;
                    },
                  });
                },
              });
            },
    });
  };

  it('K9 a pending row approved in parallel after our read → 409 confirmed; no Google, no Telegram', async () => {
    await seed();
    const DB = changedAfterRead(`UPDATE bookings SET status = 'confirmed', gcal_event_id = 'evt-1', decided_at = ${NOW} WHERE public_id = 'pub-1'`);
    expect(await post(creds(), { env: { ...PROD, DB } })).toEqual({ status: 409, body: { status: 'confirmed' } });
    expect(await rowOf()).toMatchObject({ status: 'confirmed', gcal_event_id: 'evt-1' });
    expect(calls).toEqual([]);
  });

  it('K9 a pending row approved in parallel with decided_at = now − CLAIM_MS (a slow request; only status = pending stops our UPDATE) → 409 confirmed; the row untouched, no Google, no Telegram', async () => {
    await seed();
    const DB = changedAfterRead(`UPDATE bookings SET status = 'confirmed', gcal_event_id = 'evt-1', decided_at = ${NOW - CLAIM_MS} WHERE public_id = 'pub-1'`);
    expect(await post(creds(), { env: { ...PROD, DB } })).toEqual({ status: 409, body: { status: 'confirmed' } });
    expect(await rowOf()).toMatchObject({ status: 'confirmed', gcal_event_id: 'evt-1', decided_at: NOW - CLAIM_MS });
    expect(calls).toEqual([]);
  });

  it('K9 a pending row cancelled by a parallel request after our read → 200; no Telegram from us', async () => {
    await seed();
    const DB = changedAfterRead(`UPDATE bookings SET status = 'cancelled', decided_at = ${NOW - MIN} WHERE public_id = 'pub-1'`);
    expect(await post(creds(), { env: { ...PROD, DB } })).toEqual(DONE);
    expect(await rowOf()).toMatchObject({ status: 'cancelled', decided_at: NOW - MIN });
    expect(calls).toEqual([]);
  });

  it('K9 a confirmed row cancelled by a parallel request while our events.delete runs → 200; no Telegram from us', async () => {
    remove = async () => {
      await env.DB.prepare(`UPDATE bookings SET status = 'cancelled', decided_at = ? WHERE public_id = 'pub-1'`).bind(NOW - MIN).run();
      return new Response(null, { status: 404 });
    };
    await seed(CONFIRMED);
    expect(await post(creds())).toEqual(DONE);
    expect(deletes()).toHaveLength(1);
    expect(bot()).toEqual([]);
    expect(await rowOf()).toMatchObject({ status: 'cancelled', decided_at: NOW - MIN });
  });
});

describe('DEV_MODE on localhost (K10)', () => {
  it('K10 a confirmed row → the fakes only: google.delete, the edit and the notice in dev_outbox; zero fetch', async () => {
    await seed(CONFIRMED);
    expect((await look('pub-1', TOKEN, DEV)).body).toMatchObject({ status: 'confirmed' });
    expect(await post(creds({ note: 'Sorry!' }), { env: DEV })).toEqual(DONE);
    expect(await outbox()).toEqual([
      ['google.delete', { eventId: 'evt-1' }],
      asOutbox(edit(CANCELLED)),
      asOutbox(notice(`${NOTICE}\nSorry!`)),
    ]);
    expect(await rowOf()).toMatchObject({ status: 'cancelled', decided_at: NOW });
    expect(calls).toEqual([]);
  });

  it('K10 a pending row → one telegram.editMessageText in dev_outbox; zero fetch', async () => {
    await seed();
    expect(await post(creds({ note: 'Sorry!' }), { env: DEV })).toEqual(DONE);
    expect(await outbox()).toEqual([asOutbox(edit(`${CANCELLED}\nSorry!`))]);
    expect(calls).toEqual([]);
  });
});

describe('Telegram is best effort (K11, K12)', () => {
  it('K11 tg_message_id NULL, pending → cancelled without any Bot API call', async () => {
    await seed({ tg_message_id: null });
    expect(await post(creds({ note: 'Sorry!' }))).toEqual(DONE);
    expect(await rowOf()).toMatchObject({ status: 'cancelled', decided_at: NOW });
    expect(calls).toEqual([]);
  });

  it('K11 tg_message_id NULL, confirmed → the notice without reply_parameters, no edit', async () => {
    await seed({ ...CONFIRMED, tg_message_id: null });
    expect(await post(creds())).toEqual(DONE);
    expect(bot()).toEqual([notice(NOTICE, null)]);
  });

  const failures: Array<[string, () => Response]> = [
    ['answers ok:false', () => Response.json({ ok: false, error_code: 400, description: 'Bad Request: message to edit not found' })],
    [
      'throws',
      () => {
        throw new Error('network down');
      },
    ],
  ];
  it.each(failures)('K12 the Bot API %s → still 200 cancelled, pending and confirmed', async (_name, failing) => {
    botAnswer = failing;
    await seed();
    await seed({ ...CONFIRMED, public_id: 'pub-2' }, OTHER);
    expect(await post(creds())).toEqual(DONE);
    expect(await post({ id: 'pub-2', token: OTHER })).toEqual(DONE);
    expect(await rowOf()).toMatchObject({ status: 'cancelled' });
    expect(await rowOf('pub-2')).toMatchObject({ status: 'cancelled' });
    expect(bot().map((c) => c.method)).toEqual(['editMessageText', 'editMessageText', 'sendMessage']);
  });

  it('K12 the edit throws (a call type it does not know) → still 200 and the notice sent; one log line, public id and class only', async () => {
    const logs = spyLogs();
    await seed({ ...CONFIRMED, type: 20 });
    expect(await post(creds({ note: 'A private note' }))).toEqual(DONE);
    expect(bot()).toEqual([notice(`${NOTICE}\nA private note`)]);
    expect(logLines(logs)).toEqual(['cancel pub-1: telegram edit failed (Error)']);
  });
});
