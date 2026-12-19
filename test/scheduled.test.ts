// The cron (spec §2 item 7, §3 "Pending expiry", §4, §5.1 `scheduled`; DD-08; L7 READINESS P11–P14, decision table,
// S1–S10) through worker.scheduled from index.ts. Production mode stubs the Bot API (any other URL throws) with
// synthetic values and leaves RESEND_API_KEY unset, so the real mailer fails with MailError before any connection; DEV mode
// runs on the fakes into dev_outbox.
import { applyD1Migrations, createScheduledController } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/worker/index';
import { CLAIM_MS, type BookingRow } from '../src/worker/lib/db';
import type { Env } from '../src/worker/lib/env';
import { expiredEmail } from '../src/worker/lib/mail';

type Json = Record<string, unknown>;
type Call = { url: string; body: string };

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.parse('2027-01-04T12:00:00Z'); // Mon 4 Jan, 12:00 host time (UTC)
const SITE = 'https://book.example.com';
const OWNER = 424242;
const BOT = 'test-bot-token';
const BOT_API = `https://api.telegram.org/bot${BOT}/`;
const START = Date.parse('2027-01-08T10:00:00Z'); // Fri 8 Jan 10:00–11:00 UTC, 11:00 AM in Paris (type 60)
const MSG = 77; // tg_message_id of the seeded row

const PROD: Env = { ...env, DEV_MODE: undefined, SITE_URL: SITE, RESEND_API_KEY: undefined, TELEGRAM_BOT_TOKEN: BOT, TELEGRAM_CHAT_ID: String(OWNER) };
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
const EXPIRED = `${REQUEST}\n\nExpired. The time is free again.`;
const ANNOUNCED = `${REQUEST}\n\nExpires in 23 hours if you don’t decide. Reply to this message to decline with a note.`;
const CALENDAR = { text: 'Open that day in Google Calendar', url: 'https://calendar.google.com/calendar/r/day/2027/1/8' };
const NO_PREVIEW = { link_preview_options: { is_disabled: true } };

let calls: Call[];
let botAnswer: () => Response | Promise<Response>;
let logged: Record<'log' | 'error', { mock: { calls: unknown[][] } }>;

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.batch([env.DB.prepare('DELETE FROM bookings'), env.DB.prepare('DELETE FROM dev_outbox')]);
  calls = [];
  botAnswer = () => Response.json({ ok: true, result: { message_id: 900 + calls.length } });
  vi.stubGlobal('fetch', async (resource: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(resource, init);
    const call = { url: request.url, body: await request.text() };
    calls.push(call);
    if (call.url.startsWith(BOT_API)) return botAnswer();
    throw new Error(`unexpected fetch ${call.url}`);
  });
  logged = {
    log: vi.spyOn(console, 'log').mockImplementation(() => {}), // the DEV fakes print every message
    error: vi.spyOn(console, 'error').mockImplementation(() => {}),
  };
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** One cron run, as the runtime starts it. */
const run = (mode = PROD) => worker.scheduled(createScheduledController({ cron: '*/15 * * * *', scheduledTime: NOW }), mode);

const rowOf = (publicId = 'pub-1') => env.DB.prepare('SELECT * FROM bookings WHERE public_id = ?').bind(publicId).first<Json>();
const statusCounts = async () =>
  (await env.DB.prepare('SELECT status, COUNT(*) AS n FROM bookings GROUP BY status ORDER BY status').all<Json>()).results;
/** dev_outbox rows as [kind, payload], in order. */
const outbox = async () =>
  (await env.DB.prepare('SELECT kind, payload FROM dev_outbox ORDER BY id').all<{ kind: string; payload: string }>()).results.map(
    (o): [string, Json] => [o.kind, JSON.parse(o.payload) as Json],
  );
/** Bot API calls as { method, ...payload }, in call order. */
const bot = () =>
  calls.filter((c) => c.url.startsWith(BOT_API)).map((c): Json => ({ method: c.url.slice(BOT_API.length), ...(JSON.parse(c.body) as Json) }));
/** Public ids of the request messages sent, in order. */
const announced = () =>
  bot()
    .filter((c) => c.method === 'sendMessage')
    .map((c) => /"a:([^"]+)"/.exec(JSON.stringify(c.reply_markup))?.[1]);
const lines = (method: 'log' | 'error') => logged[method].mock.calls.map((args) => args.join(' '));

const edit = (text: string, messageId = MSG) => ({
  method: 'editMessageText',
  chat_id: String(OWNER),
  message_id: messageId,
  text,
  reply_markup: { inline_keyboard: [[CALENDAR]] },
  ...NO_PREVIEW,
});
const announce = (publicId = 'pub-1') => ({
  method: 'sendMessage',
  chat_id: String(OWNER),
  text: ANNOUNCED,
  reply_markup: {
    inline_keyboard: [[{ text: 'Approve', callback_data: `a:${publicId}` }, { text: 'Decline', callback_data: `d:${publicId}` }], [CALENDAR]],
  },
  ...NO_PREVIEW,
});
/** A Bot API call as edit() describes it, as the DEV fake's dev_outbox row. */
const asOutbox = ({ method, ...payload }: Json): [string, Json] => [`telegram.${String(method)}`, payload];

/** Inserts one request (Ana Lee, Fri 8 Jan 10:00 host, pending, created an hour ago, message MSG); returns it. */
async function seed(overrides: Json = {}) {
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
    cancel_token_hash: 'seed-hash',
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

/** Runs `body` while the temporary SQLite trigger `test_trigger` (made from `definition`) exists; always drops it. */
async function withTrigger<T>(definition: string, body: () => Promise<T>): Promise<T> {
  await env.DB.prepare(`CREATE TRIGGER test_trigger ${definition}`).run();
  try {
    return await body();
  } finally {
    await env.DB.prepare('DROP TRIGGER test_trigger').run();
  }
}

describe('step (a): expiry (S1–S4)', () => {
  it('S1 expires_at = now → expired, decided_at = now', async () => {
    await seed({ expires_at: NOW });
    await run(DEV);
    expect(await rowOf()).toMatchObject({ status: 'expired', decided_at: NOW });
  });

  it('S1 expires_at = now + 1 → pending and untouched; nothing sent', async () => {
    // expiry_reminded_at marks step (c2) already done so S1 isolates step (a)'s expires_at = now + 1 boundary.
    const before = await seed({ expires_at: NOW + 1, expiry_reminded_at: NOW - MIN });
    await run(DEV);
    await run(PROD);
    expect(await rowOf()).toEqual(before);
    expect(await outbox()).toEqual([]);
    expect(calls).toEqual([]);
  });

  it.each([['no claim', null], ['a claim exactly CLAIM_MS old (stale)', NOW - CLAIM_MS]])('S2 a due row with %s → expired', async (_name, decidedAt) => {
    await seed({ expires_at: NOW - MIN, decided_at: decidedAt });
    await run(DEV);
    expect(await rowOf()).toMatchObject({ status: 'expired', decided_at: NOW });
  });

  it('S2 a due row under a live claim (an owner decision is running) → untouched; no email, no edit', async () => {
    const before = await seed({ expires_at: NOW - MIN, decided_at: NOW - CLAIM_MS + 1 });
    await run(DEV);
    await run(PROD);
    expect(await rowOf()).toEqual(before);
    expect(await outbox()).toEqual([]);
    expect(calls).toEqual([]);
  });

  it.each(['confirmed', 'declined', 'expired', 'cancelled'])('S3 a %s row with expires_at ≤ now → untouched; nothing sent', async (status) => {
    const before = await seed({ status, expires_at: NOW - MIN, decided_at: NOW - DAY });
    await run(DEV);
    await run(PROD);
    expect(await rowOf()).toEqual(before);
    expect(await outbox()).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('S4 DEV: one expired email (expiredEmail with SITE_URL/) to the guest, then one edit "Expired…" with the calendar-only keyboard', async () => {
    const before = await seed({ expires_at: NOW - MIN });
    await run(DEV);
    expect(await outbox()).toEqual([
      ['mail', { to: 'ana@example.com', ...expiredEmail(before as unknown as BookingRow, `${SITE}/`) }],
      asOutbox(edit(EXPIRED)),
    ]);
    expect(calls).toEqual([]);
  });

  it('S4 production: one Bot API edit; a row without tg_message_id expires without any Telegram call', async () => {
    await seed({ expires_at: NOW - MIN });
    await seed({ public_id: 'pub-2', expires_at: NOW - MIN, tg_message_id: null });
    await run();
    expect(bot()).toEqual([edit(EXPIRED)]);
    expect(await rowOf('pub-2')).toMatchObject({ status: 'expired', decided_at: NOW, tg_message_id: null });
  });
});

describe('step (b): Telegram retry (S5, S6, S11, S12)', () => {
  it('S5 a pending row without a message id, created 60 001 ms ago → one request message with Approve/Decline, sent under the claim; its id stored, the claim released', async () => {
    await seed({ tg_message_id: null, created_at: NOW - 60_001 });
    let during: Json | null = null;
    botAnswer = async () => {
      during = await rowOf();
      return Response.json({ ok: true, result: { message_id: 901 } });
    };
    await run();
    expect(bot()).toEqual([announce()]);
    expect(during).toMatchObject({ decided_at: NOW });
    expect(await rowOf()).toMatchObject({ status: 'pending', tg_message_id: 901, decided_at: null });
  });

  const untouched: Array<[string, Json]> = [
    ['created exactly 60 000 ms ago', { tg_message_id: null, created_at: NOW - 60_000 }],
    ['with a message id', {}],
    ['under a live claim', { tg_message_id: null, decided_at: NOW - CLAIM_MS + 1 }],
    ...(['confirmed', 'declined', 'expired', 'cancelled'] as const).map(
      (status): [string, Json] => [`${status}, without a message id`, { status, tg_message_id: null, decided_at: NOW - DAY }],
    ),
  ];
  it.each(untouched)('S5 a row %s → not sent; unchanged', async (_name, overrides) => {
    const before = await seed(overrides);
    await run();
    expect(calls).toEqual([]);
    expect(await rowOf()).toEqual(before);
    // Not a retry candidate either (P13's select): the run counts 0, so the row takes no LIMIT slot.
    expect(lines('log')).toEqual(['cron: 0 expired, 0 notices retried, 0 briefs sent, 0 pruned']);
  });

  it('S5 a due row without a message id → expired, not announced', async () => {
    await seed({ tg_message_id: null, expires_at: NOW });
    await run();
    expect(calls).toEqual([]);
    expect(await rowOf()).toMatchObject({ status: 'expired', tg_message_id: null });
  });

  it('S6 a failing send (ok:false) leaves the id NULL and releases the claim; the next row is still sent; the next run sends it', async () => {
    await seed({ tg_message_id: null, created_at: NOW - 2 * HOUR });
    await seed({ public_id: 'pub-2', tg_message_id: null });
    botAnswer = () =>
      calls.length === 1
        ? Response.json({ ok: false, error_code: 429, description: 'Too Many Requests' })
        : Response.json({ ok: true, result: { message_id: 900 + calls.length } });
    await run();
    expect(await rowOf()).toMatchObject({ status: 'pending', tg_message_id: null, decided_at: null });
    expect(await rowOf('pub-2')).toMatchObject({ tg_message_id: 902 });
    expect(lines('error')).toEqual(['cron pub-1: telegram retry failed (Error)']);
    await run();
    expect(await rowOf()).toMatchObject({ tg_message_id: 903 });
    expect(announced()).toEqual(['pub-1', 'pub-2', 'pub-1']);
  });

  // P13 (Codex r01): the second candidate changes after the select, while the first one's request message is sent.
  const changes: Array<[string, Json]> = [
    ['cancelled', { status: 'cancelled', decided_at: NOW }],
    ['claimed by an owner decision (L6)', { decided_at: NOW }],
    ['given a message id', { tg_message_id: MSG }],
  ];
  it.each(changes)('S11 the second candidate %s after the select → one request message only; the second row keeps its state', async (_name, change) => {
    await seed({ tg_message_id: null, created_at: NOW - 2 * HOUR });
    await seed({ public_id: 'pub-2', tg_message_id: null });
    let changed: Json | null = null;
    botAnswer = async () => {
      if (calls.length === 1) {
        const keys = Object.keys(change);
        await env.DB.prepare(`UPDATE bookings SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE public_id = 'pub-2'`)
          .bind(...Object.values(change))
          .run();
        changed = await rowOf('pub-2');
      }
      return Response.json({ ok: true, result: { message_id: 900 + calls.length } });
    };
    await run();
    expect(bot()).toEqual([announce()]);
    expect(await rowOf('pub-2')).toEqual(changed); // status, tg_message_id and decided_at: no claim left behind
  });

  // P13 (review r02): step (a) outlasts CLAIM_MS (e.g. SMTP timeouts): the clock moves on while the expired row's edit
  // is answered, so a claim dated with the run's start would already be stale when written.
  it('S12 a step (a) slower than CLAIM_MS → the retry claim carries the claim time; a candidate due by then is not announced, its row unchanged', async () => {
    const later = NOW + CLAIM_MS + MIN;
    await seed({ expires_at: NOW - MIN }); // expired in step (a)
    await seed({ public_id: 'pub-2', tg_message_id: null, created_at: NOW - 2 * HOUR }); // announced
    const due = await seed({ public_id: 'pub-3', tg_message_id: null, expires_at: NOW + CLAIM_MS }); // between NOW and later
    let during: Json | null = null;
    botAnswer = async () => {
      const method = calls[calls.length - 1].url.slice(BOT_API.length);
      if (method === 'editMessageText') vi.setSystemTime(later);
      if (method === 'sendMessage') during = await rowOf('pub-2');
      return Response.json({ ok: true, result: { message_id: 900 + calls.length } });
    };
    await run();
    expect(announced()).toEqual(['pub-2']);
    expect(during).toMatchObject({ decided_at: later });
    expect(await rowOf('pub-3')).toEqual(due); // decided_at back to NULL: the claim released
  });
});

describe('isolation, cap and repeated runs (S7–S9)', () => {
  it('S7 row 1’s email failing stops neither its edit nor row 2’s email and edit', async () => {
    await seed({ expires_at: NOW - 2 * MIN });
    await seed({ public_id: 'pub-2', guest_name: 'Bao Tran', guest_email: 'bao@example.com', expires_at: NOW - MIN, tg_message_id: 78 });
    const failMail = "BEFORE INSERT ON dev_outbox WHEN NEW.kind = 'mail' AND NEW.payload LIKE '%ana@example.com%' BEGIN SELECT RAISE(ABORT, 'mail down'); END";
    await withTrigger(failMail, () => run(DEV));
    const sent = (await outbox()).map(([kind, payload]) => `${kind} ${String(payload.to ?? payload.message_id)}`).sort();
    expect(sent).toEqual(['mail bao@example.com', 'telegram.editMessageText 77', 'telegram.editMessageText 78']);
    expect(await statusCounts()).toEqual([{ status: 'expired', n: 2 }]);
    expect(lines('error')).toEqual(['cron pub-1: expired email failed (Error)']);
  });

  it('S7 the expiry statement failing (a trigger raises) does not stop the retry; scheduled resolves', async () => {
    await seed({ tg_message_id: null, expires_at: NOW }); // due: not expired (step a fails) and not announced either
    await seed({ public_id: 'pub-2', tg_message_id: null }); // not due: announced
    const failExpiry = "BEFORE UPDATE OF status ON bookings WHEN NEW.status = 'expired' BEGIN SELECT RAISE(ABORT, 'expiry down'); END";
    await withTrigger(failExpiry, () => expect(run()).resolves.toBeUndefined());
    expect(await rowOf()).toMatchObject({ status: 'pending', tg_message_id: null, decided_at: null });
    expect(await rowOf('pub-2')).toMatchObject({ status: 'pending', tg_message_id: 901 });
    expect(announced()).toEqual(['pub-2']);
    expect(lines('error')).toEqual(['cron: expiry failed (Error)']);
    expect(lines('log')).toEqual(['cron: 0 expired, 1 notices retried, 0 briefs sent, 0 pruned']); // the due row is not a retry candidate (P13)
  });

  it('S8 51 due rows → the 50 with the earliest expires_at expire; 1 stays pending', async () => {
    // Inserted latest expiry first, so the id order and the expires_at order disagree.
    for (let i = 0; i <= 50; i++) await seed({ public_id: `due-${i}`, expires_at: NOW - i * MIN, tg_message_id: null });
    await run();
    expect(await statusCounts()).toEqual([{ status: 'expired', n: 50 }, { status: 'pending', n: 1 }]);
    expect(await rowOf('due-0')).toMatchObject({ status: 'pending', decided_at: null });
  });

  it('S8 49 due rows and 3 unsent → 49 expired, then 1 sent: the oldest unsent', async () => {
    for (let i = 0; i < 49; i++) await seed({ public_id: `due-${i}`, expires_at: NOW - MIN, tg_message_id: null });
    // Inserted newest first, so the id order and the created_at order disagree.
    for (let i = 0; i < 3; i++) await seed({ public_id: `new-${i}`, tg_message_id: null, created_at: NOW - (2 + i) * MIN });
    await run();
    expect(await statusCounts()).toEqual([{ status: 'expired', n: 49 }, { status: 'pending', n: 3 }]);
    expect(announced()).toEqual(['new-2']);
  });

  it('S9 a second run right after the first sends nothing more', async () => {
    await seed({ expires_at: NOW - MIN });
    await seed({ public_id: 'pub-2', tg_message_id: null });
    await run(DEV);
    const first = await outbox();
    expect(first.map(([kind]) => kind).sort()).toEqual(['mail', 'telegram.editMessageText', 'telegram.new', 'telegram.sendMessage']);
    await run(DEV);
    expect(await outbox()).toEqual(first);
  });
});

describe('clients (S10)', () => {
  it('S10 DEV_MODE=1 → dev_outbox only and zero fetch, even with a bot token set', async () => {
    await seed({ expires_at: NOW - MIN });
    await seed({ public_id: 'pub-2', tg_message_id: null });
    await run({ ...DEV, TELEGRAM_BOT_TOKEN: BOT });
    expect((await outbox()).map(([kind]) => kind).sort()).toEqual(['mail', 'telegram.editMessageText', 'telegram.new', 'telegram.sendMessage']);
    expect(calls).toEqual([]);
  });

  it('S10 DEV_MODE unset → the Bot API and the real mailer: no RESEND_API_KEY → MailError logged by class; the row still expired', async () => {
    await seed({ expires_at: NOW - MIN });
    await run();
    expect(await rowOf()).toMatchObject({ status: 'expired', decided_at: NOW });
    expect(bot()).toEqual([edit(EXPIRED)]);
    expect(await outbox()).toEqual([]);
    expect(lines('error')).toEqual(['cron pub-1: expired email failed (MailError)']);
    expect(lines('log')).toEqual(['cron: 1 expired, 0 notices retried, 0 briefs sent, 0 pruned']);
  });
});
