// Host pre-call Telegram brief and 90-day retention cleanup.
// Covers the 35-min brief window, plain-text formatting & inline Meet/Calendar buttons, atomic no-duplicate claim
// before send, no retry on failed send, reset on confirmed reschedule, and 90-day retention with RUN_CAP.
import { applyD1Migrations, createScheduledController } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PRECALL_WINDOW_MS, RETENTION_MS } from '../src/data/meet';
import worker from '../src/worker/index';
import { claimHostBrief, type BookingRow } from '../src/worker/lib/db';
import type { Env } from '../src/worker/lib/env';
import { manageToken, sha256Hex } from '../src/worker/lib/security';
import { RUN_CAP } from '../src/worker/scheduled';

type Json = Record<string, unknown>;
type Call = { url: string; body: string };

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.parse('2027-01-08T13:40:00Z'); // Fri 8 Jan 13:40 host time (UTC)
const SITE = 'https://book.example.com';
const OWNER = 424242;
const BOT = 'test-bot-token';
const BOT_API = `https://api.telegram.org/bot${BOT}/`;
const MANAGE_SECRET = 'test-manage-secret-32-bytes-minimum-len';

const PROD: Env = {
  ...env,
  DEV_MODE: undefined,
  SITE_URL: SITE,
  RESEND_API_KEY: undefined,
  TELEGRAM_BOT_TOKEN: BOT,
  TELEGRAM_CHAT_ID: String(OWNER),
  MANAGE_TOKEN_SECRET: MANAGE_SECRET,
};
const DEV: Env = {
  ...PROD,
  DEV_MODE: '1',
  TELEGRAM_BOT_TOKEN: undefined,
};

let calls: Call[];
let botAnswer: () => Response | Promise<Response>;
let logged: Record<'log' | 'error', { mock: { calls: unknown[][] } }>;

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM bookings'),
    env.DB.prepare('DELETE FROM dev_outbox'),
    env.DB.prepare('DELETE FROM settings'),
    env.DB.prepare('DELETE FROM date_overrides'),
  ]);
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
    log: vi.spyOn(console, 'log').mockImplementation(() => {}),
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

const run = (mode = PROD) =>
  worker.scheduled(createScheduledController({ cron: '*/15 * * * *', scheduledTime: Date.now() }), mode);

const rowOf = (publicId: string) =>
  env.DB.prepare('SELECT * FROM bookings WHERE public_id = ?').bind(publicId).first<BookingRow>();

const bot = () =>
  calls
    .filter((c) => c.url.startsWith(BOT_API))
    .map((c): Json => ({ method: c.url.slice(BOT_API.length), ...(JSON.parse(c.body) as Json) }));

const outbox = async () =>
  (await env.DB.prepare('SELECT kind, payload FROM dev_outbox ORDER BY id').all<{ kind: string; payload: string }>()).results.map(
    (o): [string, Json] => [o.kind, JSON.parse(o.payload) as Json],
  );

const lines = (method: 'log' | 'error') => logged[method].mock.calls.map((args) => args.join(' '));

async function seed(overrides: Partial<BookingRow> = {}): Promise<BookingRow> {
  const start = overrides.start_utc ?? NOW + 20 * MIN; // 14:00 UTC
  const type = overrides.type ?? 60;
  const row: Record<string, unknown> = {
    public_id: `pub-${crypto.randomUUID().slice(0, 8)}`,
    type,
    start_utc: start,
    end_utc: overrides.end_utc ?? start + type * MIN,
    guest_name: 'Sam Patel',
    guest_email: 'sam@example.com',
    guest_tz: 'UTC',
    language: 'en',
    topic: 'Swapping stories about indie software and writing',
    link: 'https://sam.dev',
    status: 'confirmed',
    cancel_token_hash: 'seed-hash',
    gcal_event_id: 'evt-1',
    meet_url: 'https://meet.google.com/abc-defg-hij',
    tg_message_id: 77,
    ip_hash: 'seed-ip',
    created_at: NOW - 2 * DAY,
    expires_at: NOW - DAY,
    decided_at: NOW - DAY,
    reschedule_count: 0,
    rescheduled_at: null,
    host_reminded_at: null,
    extra_guests_json: null,
    ...overrides,
  };
  const keys = Object.keys(row);
  await env.DB.prepare(`INSERT INTO bookings (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
    .bind(...Object.values(row))
    .run();
  return (await rowOf(row.public_id as string))!;
}

async function withTrigger<T>(definition: string, body: () => Promise<T>): Promise<T> {
  await env.DB.prepare(`CREATE TRIGGER test_trigger ${definition}`).run();
  try {
    return await body();
  } finally {
    await env.DB.prepare('DROP TRIGGER test_trigger').run();
  }
}

describe('host pre-call Telegram brief (PB1–PB10)', () => {
  it('PB1 enforces the (now, now + 35 min] window boundaries precisely', async () => {
    await seed({ public_id: 'at-now', start_utc: NOW });
    await seed({ public_id: 'plus-1ms', start_utc: NOW + 1 });
    await seed({ public_id: 'plus-20m', start_utc: NOW + 20 * MIN });
    await seed({ public_id: 'plus-35m', start_utc: NOW + PRECALL_WINDOW_MS });
    await seed({ public_id: 'plus-35m-1ms', start_utc: NOW + PRECALL_WINDOW_MS + 1 });

    await run();

    expect((await rowOf('at-now'))?.host_reminded_at).toBeNull();
    expect((await rowOf('plus-1ms'))?.host_reminded_at).toBe(NOW);
    expect((await rowOf('plus-20m'))?.host_reminded_at).toBe(NOW);
    expect((await rowOf('plus-35m'))?.host_reminded_at).toBe(NOW);
    expect((await rowOf('plus-35m-1ms'))?.host_reminded_at).toBeNull();

    const sent = bot();
    expect(sent).toHaveLength(3);
    expect(sent[0].text).toContain('Upcoming call in ~1 min · Deep dive (60 min)');
    expect(sent[1].text).toContain('Upcoming call in ~20 min · Deep dive (60 min)');
    expect(sent[2].text).toContain('Upcoming call in ~35 min · Deep dive (60 min)');
  });

  it.each(['pending', 'declined', 'expired', 'cancelled'] as const)(
    'PB2 never briefs a %s booking even inside the 35-min window',
    async (status) => {
      const id = `status-${status}`;
      await seed({
        public_id: id,
        status,
        start_utc: NOW + 20 * MIN,
        // Beyond the 3-hour pending expiry nudge window so PB2 isolates pre-call brief exclusion.
        expires_at: NOW + 4 * HOUR,
        decided_at: status === 'pending' ? null : NOW - DAY,
      });
      await run();
      expect(calls).toEqual([]);
      expect((await rowOf(id))?.host_reminded_at).toBeNull();
    },
  );

  it('PB3 formats plain-text brief with name, host time, guests, link, topic and replies to tg_message_id', async () => {
    const topic = 'Let’s talk *bold* & <script>alert(1)</script> ideas';
    await seed({
      public_id: 'brief-full',
      start_utc: NOW + 20 * MIN, // 14:00–15:00 UTC
      guest_name: '<b>Sam</b> Patel',
      guest_email: 'sam@example.com',
      language: 'en',
      link: 'https://sam.dev',
      topic,
      extra_guests_json: JSON.stringify(['co1@example.com', 'co2@example.com']),
      tg_message_id: 77,
      meet_url: 'https://meet.google.com/abc-defg-hij',
    });

    await run();

    expect(bot()).toStrictEqual([
      {
        method: 'sendMessage',
        chat_id: String(OWNER),
        text: [
          'Upcoming call in ~20 min · Deep dive (60 min)',
          '14:00–15:00 UTC',
          '<b>Sam</b> Patel · sam@example.com',
          'Guests: co1@example.com, co2@example.com',
          'https://sam.dev',
          '',
          `“${topic}”`,
        ].join('\n'),
        reply_markup: {
          inline_keyboard: [
            [{ text: 'Join Google Meet', url: 'https://meet.google.com/abc-defg-hij' }],
            [{ text: 'Open that day in Google Calendar', url: 'https://calendar.google.com/calendar/r/day/2027/1/8' }],
          ],
        },
        link_preview_options: { is_disabled: true },
        reply_parameters: { message_id: 77, allow_sending_without_reply: true },
      },
    ]);
    expect(bot()[0]).not.toHaveProperty('parse_mode');
    expect(bot()[0]).not.toHaveProperty('entities');
  });

  it('PB4 omits Meet button when meet_url is null or non-http, omits link/guests lines when null, and works without tg_message_id', async () => {
    await seed({
      public_id: 'no-meet',
      type: 30,
      start_utc: NOW + 15 * MIN, // 13:55–14:25 UTC
      language: 'en',
      link: null,
      meet_url: null,
      tg_message_id: null,
    });
    await seed({
      public_id: 'bad-meet',
      type: 30,
      start_utc: NOW + 25 * MIN,
      language: 'en',
      link: null,
      meet_url: 'javascript:alert(1)',
      tg_message_id: null,
    });

    await run();

    const sent = bot();
    expect(sent).toHaveLength(2);
    expect(sent[0].text).toBe(
      [
        'Upcoming call in ~15 min · Quick chat (30 min)',
        '13:55–14:25 UTC',
        'Sam Patel · sam@example.com',
        '',
        '“Swapping stories about indie software and writing”',
      ].join('\n'),
    );
    expect(sent[0]).not.toHaveProperty('reply_parameters');
    expect(sent[0].reply_markup).toEqual({
      inline_keyboard: [[{ text: 'Open that day in Google Calendar', url: 'https://calendar.google.com/calendar/r/day/2027/1/8' }]],
    });
    expect(sent[1].reply_markup).toEqual({
      inline_keyboard: [[{ text: 'Open that day in Google Calendar', url: 'https://calendar.google.com/calendar/r/day/2027/1/8' }]],
    });
  });

  it('PB5 claims atomically: repeated cron runs and parallel claimHostBrief never duplicate a brief', async () => {
    const row = await seed({ public_id: 'atomic-1', start_utc: NOW + 20 * MIN });

    const [a, b] = await Promise.all([
      claimHostBrief(env.DB, row.id, NOW, PRECALL_WINDOW_MS),
      claimHostBrief(env.DB, row.id, NOW + 1, PRECALL_WINDOW_MS),
    ]);
    const winners = [a, b].filter(Boolean);
    expect(winners).toHaveLength(1);

    // Cron sees host_reminded_at already claimed and sends nothing.
    await run();
    expect(calls).toEqual([]);

    // Fresh row: two sequential cron runs send exactly one brief total.
    await seed({ public_id: 'atomic-2', start_utc: NOW + 25 * MIN });
    await run();
    await run();
    expect(bot()).toHaveLength(1);
    expect((await rowOf('atomic-2'))?.host_reminded_at).toBe(NOW);
  });

  it('PB6 claims BEFORE sending: a failed Telegram send keeps host_reminded_at set, logs error class only, and never retries', async () => {
    await seed({ public_id: 'fail-1', start_utc: NOW + 15 * MIN });
    await seed({ public_id: 'ok-2', start_utc: NOW + 25 * MIN });

    let duringFirstSend: BookingRow | null = null;
    botAnswer = async () => {
      if (calls.length === 1) {
        duringFirstSend = await rowOf('fail-1');
        return Response.json({ ok: false, error_code: 500, description: 'Internal error' });
      }
      return Response.json({ ok: true, result: { message_id: 902 } });
    };

    await run();
    expect((duringFirstSend as BookingRow | null)?.host_reminded_at).toBe(NOW);
    expect((await rowOf('fail-1'))?.host_reminded_at).toBe(NOW);
    expect((await rowOf('ok-2'))?.host_reminded_at).toBe(NOW);
    expect(lines('error')).toEqual(['cron fail-1: pre-call brief failed (Error)']);
    expect(lines('error')[0]).not.toContain(BOT);
    expect(lines('error')[0]).not.toContain('sam@example.com');
    expect(lines('log')).toEqual(['cron: 0 expired, 0 notices retried, 1 briefs sent, 0 pruned']);

    // Next cron run does NOT retry fail-1.
    calls = [];
    await run();
    expect(calls).toEqual([]);
  });

  it('PB7 skips sending if a candidate is cancelled or rescheduled out of the 35-min window after select', async () => {
    await seed({ public_id: 'first-ok', start_utc: NOW + 10 * MIN });
    await seed({ public_id: 'mid-cancelled', start_utc: NOW + 20 * MIN });
    await seed({ public_id: 'mid-moved', start_utc: NOW + 25 * MIN });

    botAnswer = async () => {
      if (calls.length === 1) {
        await env.DB.prepare("UPDATE bookings SET status = 'cancelled', decided_at = ? WHERE public_id = 'mid-cancelled'")
          .bind(NOW)
          .run();
        await env.DB.prepare('UPDATE bookings SET start_utc = ?, end_utc = ? WHERE public_id = ?')
          .bind(NOW + 2 * DAY, NOW + 2 * DAY + HOUR, 'mid-moved')
          .run();
      }
      return Response.json({ ok: true, result: { message_id: 901 } });
    };

    await run();
    expect(bot()).toHaveLength(1);
    expect((await rowOf('mid-cancelled'))?.host_reminded_at).toBeNull();
    expect((await rowOf('mid-moved'))?.host_reminded_at).toBeNull();
  });

  it('PB8 confirmed reschedule resets host_reminded_at = NULL so a fresh brief fires for the new slot', async () => {
    const publicId = 'resched-brief-1';
    const token = await manageToken(MANAGE_SECRET, publicId);
    const tokenHash = await sha256Hex(token);
    const oldStart = Date.parse('2027-01-12T10:00:00Z'); // Tue 12 Jan 10:00 UTC
    const newStart = Date.parse('2027-01-13T11:00:00Z'); // Wed 13 Jan 11:00 UTC

    await seed({
      public_id: publicId,
      type: 60,
      start_utc: oldStart,
      end_utc: oldStart + HOUR,
      cancel_token_hash: tokenHash,
      host_reminded_at: NOW - HOUR, // previously reminded
      gcal_event_id: 'dev-evt-resched',
    });

    const req = new Request('http://localhost/api/reschedule', {
      method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({
        id: publicId,
        token,
        start: new Date(newStart).toISOString(),
        tz: 'UTC',
      }),
    });
    const res = await worker.fetch(req, DEV);
    expect(res.status).toBe(200);

    const moved = await rowOf(publicId);
    expect(moved?.start_utc).toBe(newStart);
    expect(moved?.host_reminded_at).toBeNull();

    // Advance clock to 20 min before the new start: cron sends a fresh pre-call brief.
    vi.setSystemTime(newStart - 20 * MIN);
    await run(PROD);
    expect((await rowOf(publicId))?.host_reminded_at).toBe(newStart - 20 * MIN);
    expect(bot()).toHaveLength(1);
    expect(bot()[0].text).toContain('Upcoming call in ~20 min · Deep dive (60 min)');
    expect(bot()[0].text).toContain('11:00–12:00 UTC');
  });

  it('PB9 DEV_MODE writes brief to dev_outbox with zero fetch; unconfigured Telegram skips brief without claiming', async () => {
    await seed({ public_id: 'dev-brief', start_utc: NOW + 20 * MIN });

    // Unconfigured PROD (no token): does not claim, no fetch.
    await run({ ...PROD, TELEGRAM_BOT_TOKEN: undefined });
    expect(calls).toEqual([]);
    expect((await rowOf('dev-brief'))?.host_reminded_at).toBeNull();

    // DEV_MODE=1 with TELEGRAM_CHAT_ID: claims and writes dev_outbox without outbound fetch.
    await run(DEV);
    expect(calls).toEqual([]);
    expect((await rowOf('dev-brief'))?.host_reminded_at).toBe(NOW);
    const rows = await outbox();
    expect(rows).toHaveLength(1);
    expect(rows[0][0]).toBe('telegram.sendMessage');
    expect(rows[0][1].text).toContain('Upcoming call in ~20 min');
  });

  it('PB10 respects RUN_CAP and processes earliest confirmed calls first', async () => {
    for (let i = 0; i < RUN_CAP + 3; i++) {
      await seed({ public_id: `cap-${i}`, start_utc: NOW + (RUN_CAP + 3 - i) * 1000 });
    }
    await run();
    expect(bot()).toHaveLength(RUN_CAP);
    // Earliest 50 (highest i) claimed; latest 3 (i = 0, 1, 2) still unreminded.
    expect((await rowOf(`cap-${RUN_CAP + 2}`))?.host_reminded_at).toBe(NOW);
    expect((await rowOf('cap-0'))?.host_reminded_at).toBeNull();
    expect((await rowOf('cap-1'))?.host_reminded_at).toBeNull();
    expect((await rowOf('cap-2'))?.host_reminded_at).toBeNull();
  });
});

describe('90-day retention cleanup (RT1–RT6)', () => {
  it('RT1 deletes confirmed bookings only when end_utc < now - 90 days', async () => {
    const cutoff = NOW - RETENTION_MS;
    await seed({ public_id: 'conf-old', status: 'confirmed', start_utc: cutoff - HOUR, end_utc: cutoff - 1 });
    await seed({ public_id: 'conf-edge', status: 'confirmed', start_utc: cutoff - HOUR, end_utc: cutoff });
    await seed({
      public_id: 'conf-old-created-recent-end',
      status: 'confirmed',
      created_at: cutoff - 30 * DAY,
      start_utc: cutoff + DAY,
      end_utc: cutoff + DAY + HOUR,
    });
    await seed({ public_id: 'conf-future', status: 'confirmed', start_utc: NOW + 5 * DAY, end_utc: NOW + 5 * DAY + HOUR });

    await run();

    expect(await rowOf('conf-old')).toBeNull();
    expect(await rowOf('conf-edge')).not.toBeNull();
    expect(await rowOf('conf-old-created-recent-end')).not.toBeNull();
    expect(await rowOf('conf-future')).not.toBeNull();
  });

  it.each(['declined', 'expired', 'cancelled'] as const)(
    'RT2 deletes %s bookings only when decided_at < now - 90 days',
    async (status) => {
      const cutoff = NOW - RETENTION_MS;
      await seed({ public_id: `${status}-old`, status, end_utc: NOW + DAY, decided_at: cutoff - 1 });
      await seed({ public_id: `${status}-edge`, status, end_utc: cutoff - 10 * DAY, decided_at: cutoff });
      await seed({ public_id: `${status}-recent`, status, end_utc: cutoff - 10 * DAY, decided_at: cutoff + 1 });

      await run();

      expect(await rowOf(`${status}-old`)).toBeNull();
      expect(await rowOf(`${status}-edge`)).not.toBeNull();
      expect(await rowOf(`${status}-recent`)).not.toBeNull();
    },
  );

  it('RT3 never deletes pending bookings via retention cleanup', async () => {
    const cutoff = NOW - RETENTION_MS;
    await seed({
      public_id: 'pend-old',
      status: 'pending',
      created_at: cutoff - 10 * DAY,
      start_utc: cutoff - 5 * DAY,
      end_utc: cutoff - 5 * DAY + HOUR,
      expires_at: NOW + DAY, // still unexpired so step (a) leaves it pending
      decided_at: null,
    });

    await run();
    expect(await rowOf('pend-old')).not.toBeNull();
  });

  it('RT4 caps booking deletions at RUN_CAP per run and finishes remaining rows on the next run', async () => {
    const cutoff = NOW - RETENTION_MS;
    const total = RUN_CAP + 5;
    for (let i = 0; i < total; i++) {
      await seed({ public_id: `prune-${i}`, status: 'cancelled', decided_at: cutoff - DAY - i });
    }

    await run();
    const afterFirst = await env.DB.prepare('SELECT COUNT(*) AS n FROM bookings').first<{ n: number }>();
    expect(afterFirst?.n).toBe(5);
    expect(lines('log')).toEqual([`cron: 0 expired, 0 notices retried, 0 briefs sent, ${RUN_CAP} pruned`]);

    await run();
    const afterSecond = await env.DB.prepare('SELECT COUNT(*) AS n FROM bookings').first<{ n: number }>();
    expect(afterSecond?.n).toBe(0);
  });

  it('RT5 prunes dev_outbox rows older than 90 days up to RUN_CAP while keeping recent rows', async () => {
    const cutoff = NOW - RETENTION_MS;
    for (let i = 0; i < RUN_CAP + 3; i++) {
      await env.DB.prepare('INSERT INTO dev_outbox (kind, payload, created_at) VALUES (?, ?, ?)')
        .bind('mail', `{"i":${i}}`, cutoff - 1 - i)
        .run();
    }
    await env.DB.prepare('INSERT INTO dev_outbox (kind, payload, created_at) VALUES (?, ?, ?)')
      .bind('mail', '{"keep":"edge"}', cutoff)
      .run();
    await env.DB.prepare('INSERT INTO dev_outbox (kind, payload, created_at) VALUES (?, ?, ?)')
      .bind('mail', '{"keep":"recent"}', NOW - DAY)
      .run();

    await run();
    const afterFirst = await env.DB.prepare('SELECT COUNT(*) AS n FROM dev_outbox').first<{ n: number }>();
    expect(afterFirst?.n).toBe(5); // 3 old remaining + 2 kept

    await run();
    const afterSecond = await env.DB.prepare('SELECT kind, payload FROM dev_outbox ORDER BY id').all<{ kind: string; payload: string }>();
    expect(afterSecond.results.map((r) => r.payload)).toEqual(['{"keep":"edge"}', '{"keep":"recent"}']);
  });

  it('RT6 retention booking failure is isolated: brief and outbox cleanup still run and scheduled resolves', async () => {
    const cutoff = NOW - RETENTION_MS;
    await seed({ public_id: 'upcoming-1', status: 'confirmed', start_utc: NOW + 20 * MIN });
    await seed({ public_id: 'old-1', status: 'expired', decided_at: cutoff - DAY });
    await env.DB.prepare('INSERT INTO dev_outbox (kind, payload, created_at) VALUES (?, ?, ?)')
      .bind('mail', '{"old":true}', cutoff - DAY)
      .run();

    const failDelete = "BEFORE DELETE ON bookings BEGIN SELECT RAISE(ABORT, 'delete blocked'); END";
    await withTrigger(failDelete, () => expect(run()).resolves.toBeUndefined());

    expect((await rowOf('upcoming-1'))?.host_reminded_at).toBe(NOW);
    expect(await rowOf('old-1')).not.toBeNull();
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM dev_outbox').first<{ n: number }>()).toEqual({ n: 0 });
    expect(lines('error')).toEqual(['cron: retention bookings failed (Error)']);
  });
});
