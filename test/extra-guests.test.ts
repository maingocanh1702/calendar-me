// Optional + Add guests and client-side RFC 5545 tentative .ics & /done copy.
import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bookingBody,
  GUEST_ERROR_MESSAGE,
  guestErrors,
  normalizeExtraGuests,
  outcomeFor,
  type BookingInput,
} from '../src/client/booking-form-rules';
import { formatDoneCopyText } from '../src/client/done-page';
import { buildTentativeIcs, escapeIcsText, foldIcsLine, formatIcsUtc, tentativeIcsFilename } from '../src/client/ics';
import { HOST_TIME_ZONE, RETENTION_DAYS } from '../src/data/meet';
import privacySource from '../src/pages/privacy.astro?raw';
import worker from '../src/worker/index';
import type { BookingRow } from '../src/worker/lib/db';
import type { Env } from '../src/worker/lib/env';
import { buildAttendees, createEvent, parseExtraGuests, type GoogleBooking } from '../src/worker/lib/google';
import { editPending, editStatus } from '../src/worker/lib/telegram';
import { formatInZone, hostTimeToMs } from '../src/worker/lib/time';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.parse('2027-01-04T12:00:00Z');
const SITE = 'https://book.example.com';
const LOCAL = 'http://localhost';
const WEBHOOK_SECRET = 'dev-local-webhook-secret';
const OWNER = 424242;
const TOPIC = 'Slow travel, indie products and books worth rereading';

const DEV: Env = {
  ...env,
  DEV_MODE: '1',
  SITE_URL: SITE,
  IP_SALT: 'test-salt',
  TELEGRAM_CHAT_ID: String(OWNER),
  TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
};

const day = (n: number) => formatInZone(NOW + n * DAY, HOST_TIME_ZONE).slice(0, 10);
const at = (date: string, hhmm: string) => hostTimeToMs(date, Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3)));
const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');
const D = day(8);

const bodyOf = (overrides: Record<string, unknown> = {}) => ({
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

async function postBooking(body: Record<string, unknown>, envOverride = DEV) {
  const req = new Request(`${LOCAL}/api/bookings`, {
    method: 'POST',
    headers: { origin: LOCAL, 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.10' },
    body: JSON.stringify(body),
  });
  const res = await worker.fetch(req, envOverride);
  return { status: res.status, data: (await res.json()) as Record<string, unknown> };
}

async function approveViaWebhook(publicId: string, tgMessageId: number, envOverride = DEV) {
  const req = new Request(`${LOCAL}/api/telegram`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-telegram-bot-api-secret-token': WEBHOOK_SECRET,
    },
    body: JSON.stringify({
      callback_query: {
        id: 'cb-1',
        from: { id: OWNER },
        data: `a:${publicId}`,
        message: { message_id: tgMessageId, chat: { id: OWNER } },
      },
    }),
  });
  return worker.fetch(req, envOverride);
}

const outbox = async () =>
  (await env.DB.prepare('SELECT kind, payload FROM dev_outbox ORDER BY id').all<{ kind: string; payload: string }>()).results.map(
    (r) => ({ kind: r.kind, payload: JSON.parse(r.payload) as Record<string, unknown> }),
  );

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM bookings'),
    env.DB.prepare('DELETE FROM dev_outbox'),
    env.DB.prepare('DELETE FROM settings'),
    env.DB.prepare('DELETE FROM date_overrides'),
  ]);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('extra guests API, Telegram & Google integration (EG1–EG6)', () => {
  it('EG1 accepts omitted, null, or empty guests and leaves extra_guests_json NULL with no Guests line', async () => {
    for (const [idx, guests] of [
      [0, undefined],
      [1, null],
      [2, []],
    ] as const) {
      await env.DB.batch([env.DB.prepare('DELETE FROM bookings'), env.DB.prepare('DELETE FROM dev_outbox')]);
      const payload = bodyOf({ start: iso(at(D, `1${idx}:00`)) });
      if (guests !== undefined) (payload as Record<string, unknown>).guests = guests;
      const res = await postBooking(payload);
      expect(res.status).toBe(201);
      const row = await env.DB.prepare('SELECT extra_guests_json FROM bookings WHERE public_id = ?')
        .bind(res.data.publicId)
        .first<{ extra_guests_json: string | null }>();
      expect(row?.extra_guests_json).toBeNull();
      const tgMsg = (await outbox()).find((o) => o.kind === 'telegram.sendMessage');
      expect(String(tgMsg?.payload.text)).not.toContain('Guests:');
    }
  });

  it('EG2 stores up to 2 extra guests, shows Guests line in Telegram, and passes all 3 attendees + manage links on Approve', async () => {
    const res = await postBooking(bodyOf({ guests: ['  co1@example.com ', 'co2@example.com'] }));
    expect(res.status).toBe(201);
    const publicId = String(res.data.publicId);

    const row = await env.DB.prepare('SELECT * FROM bookings WHERE public_id = ?').bind(publicId).first<BookingRow>();
    expect(row?.extra_guests_json).toBe(JSON.stringify(['co1@example.com', 'co2@example.com']));

    const beforeApprove = await outbox();
    const requestMsg = beforeApprove.find((o) => o.kind === 'telegram.sendMessage');
    expect(String(requestMsg?.payload.text)).toContain('Ana Lee · ana@example.com\nGuests: co1@example.com, co2@example.com');

    const approveRes = await approveViaWebhook(publicId, row!.tg_message_id!);
    expect(approveRes.status).toBe(200);

    const afterApprove = await outbox();
    const gcalCreate = afterApprove.find((o) => o.kind === 'google.create');
    expect(gcalCreate?.payload.attendees).toEqual([
      { email: 'ana@example.com' },
      { email: 'co1@example.com' },
      { email: 'co2@example.com' },
    ]);
    // Cancel and Reschedule links stay in the Google event description (visible to all attendees).
    expect(String(gcalCreate?.payload.description)).toContain('Reschedule: https://book.example.com/reschedule?id=');
    expect(String(gcalCreate?.payload.description)).toContain('Cancel: https://book.example.com/cancel?id=');
  });

  it('EG3 real Google createEvent sends primary + extra guests in attendees and deduplicates case-insensitively', async () => {
    const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      if (req.url === 'https://oauth2.googleapis.com/token') {
        return Response.json({ access_token: 'tok-1', expires_in: 3600 });
      }
      sent.push({ url: req.url, body: (await req.json()) as Record<string, unknown> });
      return Response.json({ id: 'evt-real-1', hangoutLink: 'https://meet.google.com/xyz-abcd-efg' });
    });

    const prodEnv: Env = {
      ...env,
      DEV_MODE: undefined,
      GOOGLE_CLIENT_ID: 'cid',
      GOOGLE_CLIENT_SECRET: 'csec',
      GOOGLE_REFRESH_TOKEN: 'rtok',
      GOOGLE_CALENDAR_IDS: 'primary',
    };
    const booking: GoogleBooking = {
      public_id: 'pub-real-1',
      type: 30,
      start_utc: at(D, '10:00'),
      end_utc: at(D, '10:30'),
      guest_name: 'Ana Lee',
      guest_email: 'ana@example.com',
      language: 'en',
      topic: TOPIC,
      link: null,
      extra_guests_json: JSON.stringify(['co1@example.com', 'ANA@example.com', 'co2@example.com']),
    };

    const result = await createEvent(prodEnv, booking, {
      rescheduleUrl: `${SITE}/reschedule?id=pub-real-1&token=t`,
      cancelUrl: `${SITE}/cancel?id=pub-real-1&token=t`,
    });
    expect(result).toEqual({ eventId: 'evt-real-1', meetUrl: 'https://meet.google.com/xyz-abcd-efg' });
    expect(sent).toHaveLength(1);
    // parseExtraGuests skips primary duplicate before capping at 2, so both distinct extra guests are kept.
    expect(sent[0].body.attendees).toEqual([
      { email: 'ana@example.com' },
      { email: 'co1@example.com' },
      { email: 'co2@example.com' },
    ]);
    expect(String(sent[0].body.description)).toContain('Reschedule:');
    expect(String(sent[0].body.description)).toContain('Cancel:');

    expect(
      buildAttendees({
        guest_email: 'ana@example.com',
        extra_guests_json: JSON.stringify(['co1@example.com', 'co2@example.com']),
      }),
    ).toEqual([{ email: 'ana@example.com' }, { email: 'co1@example.com' }, { email: 'co2@example.com' }]);
  });

  const invalidCases: Array<[string, unknown, string]> = [
    ['more than 2 guests', ['a@example.com', 'b@example.com', 'c@example.com'], GUEST_ERROR_MESSAGE.too_many],
    ['non-array string', 'co@example.com', 'Add up to 2 valid guest email addresses.'],
    ['non-array object', { email: 'co@example.com' }, 'Add up to 2 valid guest email addresses.'],
    ['non-string element', [123], GUEST_ERROR_MESSAGE.invalid],
    ['null element', [null], GUEST_ERROR_MESSAGE.invalid],
    ['empty string element', [''], GUEST_ERROR_MESSAGE.invalid],
    ['whitespace-only element', ['   '], GUEST_ERROR_MESSAGE.invalid],
    ['malformed email', ['not-an-email'], GUEST_ERROR_MESSAGE.invalid],
    ['email with space', ['co guest@example.com'], GUEST_ERROR_MESSAGE.invalid],
    ['email over 254 chars', [`${'a'.repeat(243)}@example.com`], GUEST_ERROR_MESSAGE.invalid],
    ['duplicate of primary email (exact)', ['ana@example.com'], GUEST_ERROR_MESSAGE.self_dup],
    ['duplicate of primary email (case-insensitive)', ['ANA@Example.com'], GUEST_ERROR_MESSAGE.self_dup],
    ['duplicate among extra guests (exact)', ['co@example.com', 'co@example.com'], GUEST_ERROR_MESSAGE.dup],
    ['duplicate among extra guests (case-insensitive)', ['co@example.com', 'CO@Example.com'], GUEST_ERROR_MESSAGE.dup],
  ];

  it.each(invalidCases)('EG4 rejects %s with 400 field:guests and stores nothing', async (_label, guests, expectedMsg) => {
    const res = await postBooking(bodyOf({ guests }));
    expect(res.status).toBe(400);
    expect(res.data).toEqual({ error: 'field', field: 'guests', message: expectedMsg });
    const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM bookings').first<{ n: number }>();
    expect(count?.n).toBe(0);
  });

  it('EG5 strips invisible chars in guest emails and parseExtraGuests handles corrupt/malformed DB data safely', async () => {
    const res = await postBooking(bodyOf({ guests: ['\u200Bco1@example.com\u200F'] }));
    expect(res.status).toBe(201);
    const row = await env.DB.prepare('SELECT extra_guests_json FROM bookings WHERE public_id = ?')
      .bind(res.data.publicId)
      .first<{ extra_guests_json: string | null }>();
    expect(row?.extra_guests_json).toBe(JSON.stringify(['co1@example.com']));

    expect(parseExtraGuests(null)).toEqual([]);
    expect(parseExtraGuests('not-json')).toEqual([]);
    expect(parseExtraGuests('{"a":1}')).toEqual([]);
    expect(parseExtraGuests('[123, "", "a@x.com", "A@X.COM", "b@x.com", "c@x.com"]')).toEqual(['a@x.com', 'b@x.com']);
  });

  it('EG6 Telegram editPending and editStatus preserve the Guests line in plain text', async () => {
    const sent: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', async (_url: RequestInfo | URL, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({ ok: true, result: true });
    });
    const prodEnv: Env = { ...env, DEV_MODE: undefined, TELEGRAM_BOT_TOKEN: 'bot-tok', TELEGRAM_CHAT_ID: String(OWNER) };
    const row: BookingRow = {
      id: 1,
      public_id: 'pub-tg-1',
      type: 30,
      start_utc: at(D, '10:00'),
      end_utc: at(D, '10:30'),
      guest_name: 'Ana Lee',
      guest_email: 'ana@example.com',
      guest_tz: 'Europe/Paris',
      language: 'en',
      topic: TOPIC,
      link: null,
      status: 'pending',
      cancel_token_hash: 'h',
      decline_note: null,
      gcal_event_id: null,
      meet_url: null,
      tg_message_id: 88,
      ip_hash: 'ip',
      created_at: NOW,
      expires_at: NOW + 24 * HOUR,
      decided_at: null,
      reschedule_count: 0,
      rescheduled_at: null,
      host_reminded_at: null,
      extra_guests_json: JSON.stringify(['co1@example.com', 'co2@example.com']),
      invite_link_id: null,
      expiry_reminded_at: null,
    };

    await editPending(prodEnv, row);
    await editStatus(prodEnv, row, 'confirmed');
    expect(sent).toHaveLength(2);
    for (const call of sent) {
      expect(String(call.text)).toContain('Guests: co1@example.com, co2@example.com');
      expect(call).not.toHaveProperty('parse_mode');
    }
  });
});

describe('client extra guest rules & /privacy disclosure (EG7–EG8)', () => {
  const baseInput: BookingInput = {
    name: 'Ana Lee',
    email: 'ana@example.com',
    topic: TOPIC,
    link: '',
    type: 30,
    start: iso(at(D, '10:00')),
    language: 'en',
    tz: 'Europe/Paris',
    website: '',
    elapsed: 5000,
    token: 'tok',
  };

  it('EG7 guestErrors, normalizeExtraGuests, bookingBody and outcomeFor match API rules', () => {
    expect(guestErrors(['co1@example.com', 'co2@example.com'], 'ana@example.com')).toEqual([null, null]);
    expect(guestErrors(['', 'co1@example.com'], 'ana@example.com')).toEqual([null, null]);
    expect(guestErrors(['bad-email'], 'ana@example.com')).toEqual([GUEST_ERROR_MESSAGE.invalid]);
    expect(guestErrors(['ANA@example.com'], 'ana@example.com')).toEqual([GUEST_ERROR_MESSAGE.self_dup]);
    expect(guestErrors(['co@example.com', 'CO@example.com'], 'ana@example.com')).toEqual([null, GUEST_ERROR_MESSAGE.dup]);
    expect(guestErrors(['a@x.com', 'b@x.com', 'c@x.com'], 'ana@example.com')).toEqual([
      null,
      null,
      GUEST_ERROR_MESSAGE.too_many,
    ]);

    expect(normalizeExtraGuests(['  co1@example.com ', '', '   ', 'co2@example.com'])).toEqual([
      'co1@example.com',
      'co2@example.com',
    ]);
    expect(bookingBody({ ...baseInput, guests: ['', '   '] })).not.toHaveProperty('guests');
    expect(bookingBody({ ...baseInput, guests: ['  co1@example.com ', ''] }).guests).toEqual(['co1@example.com']);
    expect(
      outcomeFor({ status: 400, data: { error: 'field', field: 'guests', message: GUEST_ERROR_MESSAGE.self_dup } }),
    ).toEqual({ kind: 'field', field: 'guests', message: GUEST_ERROR_MESSAGE.self_dup });
  });

  it('EG7b client guestErrors verdicts and messages match Worker POST /api/bookings (honeypot parity)', async () => {
    const cases: Array<[string, string[]]> = [
      ['valid two guests', ['co1@example.com', 'co2@example.com']],
      ['valid with blank row stripped', ['', 'co1@example.com']],
      ['malformed email', ['not-an-email']],
      ['duplicate of primary (case-insensitive)', ['ANA@example.com']],
      ['duplicate extra guests (case-insensitive)', ['co@example.com', 'CO@example.com']],
      ['more than 2 guests', ['a@example.com', 'b@example.com', 'c@example.com']],
    ];
    for (const [label, rawGuests] of cases) {
      const clientFirstError = guestErrors(rawGuests, baseInput.email).find((e) => e !== null) ?? null;
      const built = bookingBody({ ...baseInput, guests: rawGuests, website: 'bot-honeypot' });
      const res = await worker.fetch(
        new Request('https://meets.test/api/bookings', {
          method: 'POST',
          headers: { origin: 'https://meets.test', 'content-type': 'application/json' },
          body: JSON.stringify(built),
        }),
        {} as Env,
      );
      const data = (await res.json()) as Record<string, unknown>;
      if (clientFirstError === null) {
        expect(res.status, label).toBe(201);
      } else {
        expect(res.status, label).toBe(400);
        expect(data, label).toEqual({ error: 'field', field: 'guests', message: clientFirstError });
      }
    }
  });

  it('EG8 /privacy explicitly documents extra guest emails and 90-day deletion', () => {
    expect(privacySource.toLowerCase()).toContain('extra guest emails');
    expect(privacySource).toContain('attendees');
    expect(privacySource).toContain('{RETENTION_DAYS} days');
    expect(RETENTION_DAYS).toBe(90);
  });
});

describe('RFC 5545 client-side tentative .ics & /done copy (ICS1–ICS5)', () => {
  const startMs = Date.parse('2026-12-22T03:00:00Z');
  const endMs = Date.parse('2026-12-22T04:00:00Z');
  const nowMs = Date.parse('2026-12-20T09:15:30Z');

  it('ICS1 builds valid RFC 5545 VCALENDAR with STATUS:TENTATIVE, UTC timestamps, and CRLF endings', () => {
    const ics = buildTentativeIcs({ callName: 'Deep dive', startMs, endMs, nowMs, uid: 'pub-123' });
    expect(ics.endsWith('\r\n')).toBe(true);
    // No bare LF without preceding CR.
    expect(ics.replace(/\r\n/g, '')).not.toContain('\n');
    expect(ics.replace(/\r\n/g, '')).not.toContain('\r');

    const unfolded = ics.replace(/\r\n /g, '');
    expect(unfolded).toContain('BEGIN:VCALENDAR\r\n');
    expect(unfolded).toContain('VERSION:2.0\r\n');
    expect(unfolded).toContain('BEGIN:VEVENT\r\n');
    expect(unfolded).toContain('UID:pub-123@example.com\r\n');
    expect(unfolded).toContain('DTSTAMP:20261220T091530Z\r\n');
    expect(unfolded).toContain('DTSTART:20261222T030000Z\r\n');
    expect(unfolded).toContain('DTEND:20261222T040000Z\r\n');
    expect(unfolded).toContain('STATUS:TENTATIVE\r\n');
    expect(unfolded).toContain('TRANSP:OPAQUE\r\n');
    expect(unfolded).toContain('SUMMARY:Tentative: Deep dive with Alex Rivera\r\n');
    expect(unfolded).toContain('END:VEVENT\r\n');
    expect(unfolded).toContain('END:VCALENDAR\r\n');
  });

  it('ICS2 escapes RFC 5545 special chars (backslash, semicolon, comma, newlines) and prevents property injection', () => {
    expect(escapeIcsText('a\\b;c,d\r\ne\nf\rg\x00h')).toBe('a\\\\b\\;c\\,d\\ne\\nf\\ngh');

    const ics = buildTentativeIcs({
      callName: 'Chat; with, \\notes\r\nATTENDEE:mailto:evil@example.com',
      startMs,
      endMs,
      nowMs,
      description: 'Line 1\nLine 2; a, b \\ c\r\nBEGIN:VALARM',
    });
    const unfoldedLines = ics.replace(/\r\n /g, '').split('\r\n').filter(Boolean);
    expect(unfoldedLines.some((l) => l.startsWith('ATTENDEE:'))).toBe(false);
    expect(unfoldedLines.some((l) => l.startsWith('BEGIN:VALARM'))).toBe(false);
    expect(unfoldedLines.find((l) => l.startsWith('SUMMARY:'))).toBe(
      'SUMMARY:Tentative: Chat\\; with\\, \\\\notes\\nATTENDEE:mailto:evil@example.com with Alex Rivera',
    );
    expect(unfoldedLines.find((l) => l.startsWith('DESCRIPTION:'))).toBe(
      'DESCRIPTION:Line 1\\nLine 2\\; a\\, b \\\\ c\\nBEGIN:VALARM',
    );
  });

  it('ICS3 folds lines to at most 75 UTF-8 octets without splitting multibyte characters or emoji', () => {
    const encoder = new TextEncoder();
    const longAscii = `SUMMARY:${'A'.repeat(180)}`;
    const foldedAscii = foldIcsLine(longAscii);
    for (const part of foldedAscii.split('\r\n')) {
      expect(encoder.encode(part).length).toBeLessThanOrEqual(75);
    }
    expect(foldedAscii.replace(/\r\n /g, '')).toBe(longAscii);

    const longUtf8 = `DESCRIPTION:${'Trò chuyện thân mật về cuộc sống và công nghệ 🚀 '.repeat(6)}`;
    const foldedUtf8 = foldIcsLine(longUtf8);
    for (const part of foldedUtf8.split('\r\n')) {
      expect(encoder.encode(part).length).toBeLessThanOrEqual(75);
      // Re-encoding and decoding must never yield U+FFFD replacement chars (no split code points).
      expect(new TextDecoder().decode(encoder.encode(part))).not.toContain('\uFFFD');
    }
    expect(foldedUtf8.replace(/\r\n /g, '')).toBe(longUtf8);

    const ics = buildTentativeIcs({ callName: 'Deep dive', startMs, endMs, nowMs });
    for (const line of ics.split('\r\n')) {
      expect(encoder.encode(line).length).toBeLessThanOrEqual(75);
    }
  });

  it('ICS4 validates timestamps and formats UTC + filename cleanly', () => {
    expect(formatIcsUtc(startMs)).toBe('20261222T030000Z');
    expect(() => formatIcsUtc(NaN)).toThrow(RangeError);
    expect(() => buildTentativeIcs({ callName: 'Quick chat', startMs: endMs, endMs: startMs })).toThrow(RangeError);
    expect(() => buildTentativeIcs({ callName: 'Quick chat', startMs: NaN, endMs })).toThrow(RangeError);
    expect(tentativeIcsFilename(startMs)).toBe('tentative-call-2026-12-22.ics');
    expect(tentativeIcsFilename(NaN)).toBe('tentative-call.ics');
  });

  it('ICS5 formats /done Copy details text cleanly', () => {
    expect(
      formatDoneCopyText({
        call: 'Deep dive · 60 min',
        when: 'Tue, Dec 22 · 2:00–3:00 PM',
        zone: 'Australia/Sydney',
      }),
    ).toBe('Deep dive · 60 min with Alex Rivera\nTue, Dec 22 · 2:00–3:00 PM (Australia/Sydney)\nStatus: Waiting for approval');
  });
});
