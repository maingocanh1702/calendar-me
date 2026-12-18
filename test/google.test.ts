// Google client (READINESS A1–A6, B1–B6, C1–C5, D1–D3, F1–F4, N1). No real network: every fetch
// hits the stub below. Each test imports fresh modules: the access-token cache is module state (R6).
import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fakeBusy from '../dev/fake-busy.json';
import type { Env } from '../src/worker/lib/env';
import type { GoogleBooking } from '../src/worker/lib/google';

type Google = typeof import('../src/worker/lib/google');
type Fake = typeof import('../src/worker/lib/google.fake');
type EventBody = {
  summary: string;
  description: string;
  start: unknown;
  end: unknown;
  attendees: unknown;
  conferenceData: { createRequest: unknown };
};

const MIN = 60_000;
const NOW = Date.parse('2027-01-04T00:00:00Z');
const FROM = Date.parse('2027-01-05T00:00:00Z');
const TO = Date.parse('2027-01-06T00:00:00Z');
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FREEBUSY_URL = 'https://www.googleapis.com/calendar/v3/freeBusy';
const EVENTS_URL = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
const AUTH_EXPIRED = 'Google authorization expired — owner must re-run google:auth';

const ENV: Env = {
  ...env,
  GOOGLE_CLIENT_ID: 'test-client-id',
  GOOGLE_CLIENT_SECRET: 'test-client-secret',
  GOOGLE_REFRESH_TOKEN: 'test-refresh-token',
  GOOGLE_CALENDAR_IDS: 'primary',
};
const envWith = (overrides: Partial<Env>): Env => ({ ...ENV, ...overrides });
const TWO_CALENDARS = envWith({ GOOGLE_CALENDAR_IDS: 'primary,work@example.com' });

const BOOKING: GoogleBooking = {
  public_id: 'pub_abc123',
  type: 60,
  start_utc: Date.parse('2027-01-05T03:00:00Z'),
  end_utc: Date.parse('2027-01-05T03:00:00Z') + 60 * MIN,
  guest_name: 'Minh Tran',
  guest_email: 'minh@example.com',
  language: 'en',
  topic: 'Books and slow travel, nothing work related',
  link: 'https://example.com/minh',
};

// N1: answers are consumed in order; an Error answer rejects like a network failure. A call with
// no answer left is recorded in `unscripted` and the afterEach fails the test, even when the code
// under test caught the stub's error.
let script: Array<Response | Error> = [];
let calls: Request[] = [];
let unscripted: string[] = [];
let g: Google;
let fake: Fake;

const ok = (body: unknown) => Response.json(body);
const status = (code: number) => Response.json({ error: { code, message: 'stub' } }, { status: code });
const token = (accessToken = 'test-access-1', expiresIn = 3600) =>
  ok({ access_token: accessToken, expires_in: expiresIn, token_type: 'Bearer' });
const freeBusy = (calendars: Record<string, unknown>) => ok({ kind: 'calendar#freeBusy', calendars });
const at = (iso: string) => Date.parse(iso);

// The error a call must reject with. A5: no error message carries a token or a secret.
async function rejection(promise: Promise<unknown>): Promise<Error> {
  const error = await promise.then(() => undefined, (e: unknown) => e);
  expect(error).toBeInstanceOf(Error);
  for (const secret of ['test-refresh-token', 'test-client-secret', 'test-access-1']) {
    expect((error as Error).message).not.toContain(secret);
  }
  return error as Error;
}

beforeEach(async () => {
  script = [];
  calls = [];
  unscripted = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    calls.push(request);
    const answer = script.shift();
    if (!answer) {
      unscripted.push(`${request.method} ${request.url}`);
      throw new Error('unscripted fetch');
    }
    if (answer instanceof Error) throw answer;
    return answer;
  });
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.resetModules();
  g = await import('../src/worker/lib/google');
  fake = await import('../src/worker/lib/google.fake');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  expect(unscripted, 'unscripted fetch calls').toEqual([]);
  expect(script.length, 'scripted answers left unused').toBe(0);
});

describe('access token (task 1)', () => {
  it('A1 POSTs the refresh-token grant as a form once and returns access_token', async () => {
    script.push(token());
    expect(await g.getAccessToken(ENV)).toBe('test-access-1');
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('POST');
    expect(calls[0].url).toBe(TOKEN_URL);
    expect(calls[0].headers.get('content-type')).toMatch(/^application\/x-www-form-urlencoded/);
    expect(Object.fromEntries(await calls[0].formData())).toEqual({
      grant_type: 'refresh_token',
      client_id: 'test-client-id',
      client_secret: 'test-client-secret',
      refresh_token: 'test-refresh-token',
    });
  });

  // The lifetime comes from the answer's expires_in, minus 60 s.
  it.each([
    [3600, 3_539_999, 3_540_000],
    [120, 59_999, 60_000],
  ])('A2 expires_in %i: same token at T + %i ms, a new one at T + %i ms', async (expiresIn, reusedAt, refreshedAt) => {
    script.push(token('test-access-1', expiresIn));
    expect(await g.getAccessToken(ENV)).toBe('test-access-1');
    vi.setSystemTime(NOW + reusedAt);
    expect(await g.getAccessToken(ENV)).toBe('test-access-1');
    expect(calls).toHaveLength(1);
    vi.setSystemTime(NOW + refreshedAt);
    script.push(token('test-access-2'));
    expect(await g.getAccessToken(ENV)).toBe('test-access-2');
    expect(calls).toHaveLength(2);
  });

  it.each([400, 401])('A3 A5 token endpoint %i -> GoogleAuthError with the fixed message; nothing cached', async (code) => {
    script.push(status(code));
    const error = await rejection(g.getAccessToken(ENV));
    expect(error).toBeInstanceOf(g.GoogleAuthError);
    expect(error).toBeInstanceOf(g.GoogleError);
    expect(error.message).toBe(AUTH_EXPIRED);
    script.push(token());
    expect(await g.getAccessToken(ENV)).toBe('test-access-1');
    expect(calls.map((r) => r.url)).toEqual([TOKEN_URL, TOKEN_URL]);
  });

  it.each([
    ['500', () => status(500)],
    ['200 without access_token', () => ok({ expires_in: 3600 })],
    ['200 with a non-string access_token', () => ok({ access_token: 42, expires_in: 3600 })],
    ['200 without expires_in', () => ok({ access_token: 'test-access-1' })],
    ['200 with a non-number expires_in', () => ok({ access_token: 'test-access-1', expires_in: '3600' })],
    // JSON.parse reads 1e999 as Infinity.
    ['200 with a non-finite expires_in', () => new Response('{"access_token":"test-access-1","expires_in":1e999}')],
    ['200 with a non-JSON body', () => new Response('<html></html>')],
    ['network failure', () => new TypeError('Network connection lost.')],
  ])('A3 A5 token endpoint %s -> GoogleError, not GoogleAuthError; nothing cached', async (_, answer) => {
    script.push(answer());
    const error = await rejection(g.getAccessToken(ENV));
    expect(error).toBeInstanceOf(g.GoogleError);
    expect(error).not.toBeInstanceOf(g.GoogleAuthError);
    script.push(token());
    expect(await g.getAccessToken(ENV)).toBe('test-access-1');
    expect(calls.map((r) => r.url)).toEqual([TOKEN_URL, TOKEN_URL]);
  });

  it.each(['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN'])(
    'A4 %s undefined or empty -> GoogleAuthError, no fetch',
    async (name) => {
      for (const value of [undefined, '']) {
        const error = await rejection(g.getAccessToken(envWith({ [name]: value } as Partial<Env>)));
        expect(error).toBeInstanceOf(g.GoogleAuthError);
        expect(error.message).toBe(AUTH_EXPIRED);
      }
      expect(calls).toHaveLength(0);
    },
  );

  it('A6 a Calendar 401 rejects and drops the token: the next getBusy refreshes before freeBusy', async () => {
    script.push(token('test-access-1'), status(401));
    expect(await rejection(g.getBusy(ENV, FROM, TO))).toBeInstanceOf(g.GoogleError);
    script.push(token('test-access-2'), freeBusy({ primary: { busy: [] } }));
    expect(await g.getBusy(ENV, FROM, TO)).toEqual([]);
    expect(calls.map((r) => r.url)).toEqual([TOKEN_URL, FREEBUSY_URL, TOKEN_URL, FREEBUSY_URL]);
    expect(calls[3].headers.get('authorization')).toBe('Bearer test-access-2');
  });

  it('A6 a 401 from events.insert drops the token too: the next Calendar call refreshes first', async () => {
    script.push(token('test-access-1'), status(401));
    expect(await rejection(g.createEvent(ENV, BOOKING))).toBeInstanceOf(g.GoogleError);
    script.push(token('test-access-2'), ok({ id: 'evt123' }));
    await g.createEvent(ENV, BOOKING);
    expect(calls.map((r) => r.url.split('?')[0])).toEqual([TOKEN_URL, EVENTS_URL, TOKEN_URL, EVENTS_URL]);
    expect(calls[3].headers.get('authorization')).toBe('Bearer test-access-2');
  });
});

describe('getBusy (task 2)', () => {
  it('B1 POSTs freeBusy with the bearer token, the window and every trimmed calendar id', async () => {
    script.push(token(), freeBusy({ primary: { busy: [] }, 'work@example.com': { busy: [] } }));
    await g.getBusy(envWith({ GOOGLE_CALENDAR_IDS: ' primary , work@example.com ,' }), FROM, TO);
    expect(calls).toHaveLength(2);
    expect(calls[1].method).toBe('POST');
    expect(calls[1].url).toBe(FREEBUSY_URL);
    expect(calls[1].headers.get('authorization')).toBe('Bearer test-access-1');
    expect(calls[1].headers.get('content-type')).toBe('application/json');
    expect(await calls[1].json()).toEqual({
      timeMin: new Date(FROM).toISOString(),
      timeMax: new Date(TO).toISOString(),
      items: [{ id: 'primary' }, { id: 'work@example.com' }],
    });
  });

  it('B2 merges the busy blocks of every calendar as unix ms', async () => {
    script.push(
      token(),
      freeBusy({
        primary: { busy: [{ start: '2027-01-05T03:00:00Z', end: '2027-01-05T04:00:00Z' }] },
        'work@example.com': {
          busy: [
            { start: '2027-01-05T03:30:00Z', end: '2027-01-05T05:00:00Z' },
            { start: '2027-01-05T07:00:00Z', end: '2027-01-05T08:00:00Z' },
          ],
        },
      }),
    );
    const busy = await g.getBusy(TWO_CALENDARS, FROM, TO);
    expect(busy.sort((a, b) => a.start - b.start)).toEqual([
      { start: at('2027-01-05T03:00:00Z'), end: at('2027-01-05T04:00:00Z') },
      { start: at('2027-01-05T03:30:00Z'), end: at('2027-01-05T05:00:00Z') },
      { start: at('2027-01-05T07:00:00Z'), end: at('2027-01-05T08:00:00Z') },
    ]);
  });

  it('B3 A5 a calendar with errors rejects even when the other calendar has busy data', async () => {
    script.push(
      token(),
      freeBusy({
        primary: { busy: [{ start: '2027-01-05T03:00:00Z', end: '2027-01-05T04:00:00Z' }] },
        'work@example.com': { busy: [], errors: [{ domain: 'global', reason: 'notFound' }] },
      }),
    );
    expect(await rejection(g.getBusy(TWO_CALENDARS, FROM, TO))).toBeInstanceOf(g.GoogleError);
  });

  it('B3 A5 a requested calendar missing from the answer rejects', async () => {
    script.push(token(), freeBusy({ primary: { busy: [] } }));
    expect(await rejection(g.getBusy(TWO_CALENDARS, FROM, TO))).toBeInstanceOf(g.GoogleError);
  });

  it('B3 an empty errors list next to busy data is not an error: the busy data is returned', async () => {
    script.push(
      token(),
      freeBusy({ primary: { busy: [{ start: '2027-01-05T03:00:00Z', end: '2027-01-05T04:00:00Z' }], errors: [] } }),
    );
    expect(await g.getBusy(ENV, FROM, TO)).toEqual([{ start: at('2027-01-05T03:00:00Z'), end: at('2027-01-05T04:00:00Z') }]);
  });

  it.each([403, 500])('B4 A5 freeBusy %i -> GoogleError', async (code) => {
    script.push(token(), status(code));
    expect(await rejection(g.getBusy(ENV, FROM, TO))).toBeInstanceOf(g.GoogleError);
  });

  it('B4 A5 freeBusy 200 with a body that is not JSON -> GoogleError, not a SyntaxError', async () => {
    script.push(token(), new Response('<html></html>'));
    expect(await rejection(g.getBusy(ENV, FROM, TO))).toBeInstanceOf(g.GoogleError);
  });

  it.each([
    ['start', { start: 'not a date', end: '2027-01-05T04:00:00Z' }],
    ['end', { start: '2027-01-05T03:00:00Z', end: 'soon' }],
    ['missing end', { start: '2027-01-05T03:00:00Z' }],
    ['null entry', null],
    ['start that is not a string', { start: 0, end: 0 }],
  ])('B5 A5 an unparseable busy %s -> GoogleError', async (_, block) => {
    script.push(token(), freeBusy({ primary: { busy: [block] } }));
    expect(await rejection(g.getBusy(ENV, FROM, TO))).toBeInstanceOf(g.GoogleError);
  });

  it.each(['', ' , '])('B6 GOOGLE_CALENDAR_IDS %j -> GoogleError, no fetch', async (ids) => {
    expect(await rejection(g.getBusy(envWith({ GOOGLE_CALENDAR_IDS: ids }), FROM, TO))).toBeInstanceOf(g.GoogleError);
    expect(calls).toHaveLength(0);
  });
});

describe('createEvent (task 3)', () => {
  // Creates the event and returns the JSON body sent to Google (the test scripts the token first).
  async function sentEvent(booking: GoogleBooking) {
    script.push(ok({ id: 'evt123' }));
    await g.createEvent(ENV, booking);
    return calls.at(-1)!.json<EventBody>();
  }

  it('C1 one POST to primary events with conferenceDataVersion=1, sendUpdates=all and the bearer token', async () => {
    script.push(token(), ok({ id: 'evt123' }));
    await g.createEvent(ENV, BOOKING);
    expect(calls).toHaveLength(2);
    const url = new URL(calls[1].url);
    expect(calls[1].method).toBe('POST');
    expect(`${url.origin}${url.pathname}`).toBe(EVENTS_URL);
    expect(url.searchParams.get('conferenceDataVersion')).toBe('1');
    expect(url.searchParams.get('sendUpdates')).toBe('all');
    expect(calls[1].headers.get('authorization')).toBe('Bearer test-access-1');
    expect(calls[1].headers.get('content-type')).toBe('application/json');
  });

  it('C2 body: summary by call type, UTC times, the guest as only attendee, a Meet create request', async () => {
    script.push(token());
    const deep = await sentEvent(BOOKING);
    expect(deep.summary).toBe('Minh Tran × Alex · Deep dive');
    expect(deep.start).toEqual({ dateTime: '2027-01-05T03:00:00.000Z' });
    expect(deep.end).toEqual({ dateTime: '2027-01-05T04:00:00.000Z' });
    expect(deep.attendees).toEqual([{ email: 'minh@example.com' }]);
    expect(deep.conferenceData.createRequest).toEqual({
      requestId: 'pub_abc123',
      conferenceSolutionKey: { type: 'hangoutsMeet' },
    });
    expect(deep).not.toHaveProperty('reminders');
    const quick = await sentEvent({ ...BOOKING, type: 30, end_utc: BOOKING.start_utc + 30 * MIN });
    expect(quick.summary).toBe('Minh Tran × Alex · Quick chat');
  });

  it('C3 description: topic and optional link; guest values HTML-escaped; summary not escaped', async () => {
    script.push(token());
    expect((await sentEvent(BOOKING)).description).toBe(
      'Topic: Books and slow travel, nothing work related\nLink: https://example.com/minh',
    );
    expect((await sentEvent({ ...BOOKING, link: null })).description).toBe(
      'Topic: Books and slow travel, nothing work related',
    );
    expect((await sentEvent({ ...BOOKING, link: '' })).description).toBe(
      'Topic: Books and slow travel, nothing work related',
    );
    const topic = (await sentEvent({ ...BOOKING, topic: `<script>alert(1)</script> & "x" 'y'` })).description;
    expect(topic).toContain('&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;x&quot; &#39;y&#39;');
    expect(topic).not.toContain('<script');
    const link = (await sentEvent({ ...BOOKING, link: 'https://example.com/"><b>' })).description;
    expect(link).toContain('Link: https://example.com/&quot;&gt;&lt;b&gt;');
    expect(link).not.toContain('<b>');
    expect((await sentEvent({ ...BOOKING, guest_name: 'Tom & Jerry' })).summary).toBe(
      'Tom & Jerry × Alex · Deep dive',
    );
  });

  it('C4 maps the answer to {eventId, meetUrl}; meetUrl is null without hangoutLink', async () => {
    script.push(token(), ok({ id: 'evt123', hangoutLink: 'https://meet.google.com/abc-defg-hij' }), ok({ id: 'evt124' }));
    expect(await g.createEvent(ENV, BOOKING)).toEqual({
      eventId: 'evt123',
      meetUrl: 'https://meet.google.com/abc-defg-hij',
    });
    expect(await g.createEvent(ENV, BOOKING)).toEqual({ eventId: 'evt124', meetUrl: null });
  });

  it.each([
    ['an answer without id', () => ok({ hangoutLink: 'https://meet.google.com/abc-defg-hij' })],
    ['an answer with a non-string id', () => ok({ id: 42 })],
    ['409', () => status(409)],
    ['500', () => status(500)],
    ['200 with a body that is not JSON', () => new Response('<html></html>')],
  ])('C4 A5 %s -> GoogleError', async (_, answer) => {
    script.push(token(), answer());
    expect(await rejection(g.createEvent(ENV, BOOKING))).toBeInstanceOf(g.GoogleError);
  });

  it('C5 an unknown call type (45) throws before any fetch', async () => {
    await rejection(g.createEvent(ENV, { ...BOOKING, type: 45 }));
    expect(calls).toHaveLength(0);
  });
});

describe('deleteEvent (task 4)', () => {
  it('D1 one DELETE of the encoded id with sendUpdates=all and the bearer token; 204 resolves undefined', async () => {
    script.push(token(), new Response(null, { status: 204 }));
    expect(await g.deleteEvent(ENV, 'evt/1')).toBeUndefined();
    expect(calls).toHaveLength(2);
    expect(calls[1].method).toBe('DELETE');
    expect(calls[1].url).toBe(`${EVENTS_URL}/evt%2F1?sendUpdates=all`);
    expect(calls[1].headers.get('authorization')).toBe('Bearer test-access-1');
  });

  it.each([404, 410])('D2 %i resolves: the event is already gone', async (code) => {
    script.push(token(), status(code));
    expect(await g.deleteEvent(ENV, 'evt123')).toBeUndefined();
  });

  it('D2 two deletes in a row (204, then 410) both resolve', async () => {
    script.push(token(), new Response(null, { status: 204 }), status(410));
    await g.deleteEvent(ENV, 'evt123');
    await g.deleteEvent(ENV, 'evt123');
    expect(calls.map((r) => r.method)).toEqual(['POST', 'DELETE', 'DELETE']);
  });

  it.each([500, 403])('D2 A5 %i -> GoogleError', async (code) => {
    script.push(token(), status(code));
    expect(await rejection(g.deleteEvent(ENV, 'evt123'))).toBeInstanceOf(g.GoogleError);
  });

  // '.' and '..' survive encodeURIComponent and the URL parser resolves them as dot segments
  // (…/events/ and …/calendars/primary/), where a 404 would read as "deleted" (R8).
  it.each(['', '.', '..'])('D3 event id %j throws before any fetch', async (eventId) => {
    await rejection(g.deleteEvent(ENV, eventId));
    expect(calls).toHaveLength(0);
  });
});

describe('DEV_MODE fake and googleFor (task 5)', () => {
  beforeEach(() => applyD1Migrations(env.DB, env.TEST_MIGRATIONS));

  const lastOutboxId = async () =>
    (await env.DB.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM dev_outbox').first<{ id: number }>())!.id;
  const outboxSince = async (id: number) => {
    const { results } = await env.DB.prepare('SELECT kind, payload FROM dev_outbox WHERE id > ? ORDER BY id')
      .bind(id)
      .all<{ kind: string; payload: string }>();
    return results.map((row) => ({ kind: row.kind, payload: JSON.parse(row.payload) as unknown }));
  };

  it.each(['http://localhost:8787/', 'http://127.0.0.1/', 'http://[::1]/'])('F1 DEV_MODE "1" on %s -> the fake', (url) => {
    const client = g.googleFor(envWith({ DEV_MODE: '1' }), new Request(url));
    expect(client.getBusy).toBe(fake.getBusy);
    expect(client.createEvent).toBe(fake.createEvent);
    expect(client.deleteEvent).toBe(fake.deleteEvent);
  });

  it.each([
    ['1', 'https://book.example.com/'],
    [undefined, 'http://localhost:8787/'],
  ])('F1 DEV_MODE %j on %s -> the real client', (DEV_MODE, url) => {
    const client = g.googleFor(envWith({ DEV_MODE }), new Request(url));
    expect(client.getBusy).toBe(g.getBusy);
    expect(client.createEvent).toBe(g.createEvent);
    expect(client.deleteEvent).toBe(g.deleteEvent);
  });

  it('F2 fake getBusy: one block per dev/fake-busy.json entry, relative to now, cut by the window', async () => {
    const blocks = fakeBusy.map(({ startInMinutes, durationMinutes }) => {
      const start = NOW + startInMinutes * 60_000;
      return { start, end: start + durationMinutes * 60_000 };
    });
    // R7: at least 2 entries, all between 24 h and 30 days ahead; in order and not overlapping.
    expect(blocks.length).toBeGreaterThanOrEqual(2);
    for (const block of blocks) {
      expect(block.start).toBeGreaterThanOrEqual(NOW + 24 * 60 * MIN);
      expect(block.end).toBeLessThanOrEqual(NOW + 30 * 24 * 60 * MIN);
    }
    expect(blocks[1].start).toBeGreaterThanOrEqual(blocks[0].end);
    expect(await fake.getBusy(ENV, NOW, NOW + 31 * 24 * 60 * MIN)).toEqual(blocks);
    expect(await fake.getBusy(ENV, NOW, blocks[0].start)).toEqual([]);
    expect(await fake.getBusy(ENV, blocks[0].start, blocks[0].end)).toEqual([blocks[0]]);
    // Half-open: a window that starts exactly at the first block's end does not return it.
    expect(await fake.getBusy(ENV, blocks[0].end, blocks[1].end)).toEqual([blocks[1]]);
    expect(calls).toHaveLength(0);
  });

  it('F3 fake createEvent returns the dev ids and adds one google.create row; no fetch', async () => {
    const since = await lastOutboxId();
    expect(await fake.createEvent(ENV, BOOKING)).toEqual({
      eventId: 'dev-pub_abc123',
      meetUrl: 'https://meet.google.com/dev-xxxx',
    });
    expect(await outboxSince(since)).toEqual([
      { kind: 'google.create', payload: { eventId: 'dev-pub_abc123', publicId: 'pub_abc123' } },
    ]);
    expect(calls).toHaveLength(0);
  });

  it('F4 fake deleteEvent adds one google.delete row with the event id; no fetch', async () => {
    const since = await lastOutboxId();
    expect(await fake.deleteEvent(ENV, 'dev-pub_abc123')).toBeUndefined();
    expect(await outboxSince(since)).toEqual([{ kind: 'google.delete', payload: { eventId: 'dev-pub_abc123' } }]);
    expect(calls).toHaveLength(0);
  });
});

describe('no network (N1)', () => {
  it('N1 fetch is stubbed: an unscripted call is recorded even when the code under test catches it', async () => {
    await rejection(g.getAccessToken(ENV));
    expect(unscripted).toEqual([`POST ${TOKEN_URL}`]);
    unscripted = []; // made on purpose here; the afterEach fails every other test that leaves one
  });
});
