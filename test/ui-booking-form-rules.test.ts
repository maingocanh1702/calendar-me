// L8 READINESS I6–I9: the request body, field checks that give the Worker's own verdicts, the answer → outcome
// table and the /done view. The Worker is called with the honeypot filled: it answers 400 {field} or 201 right after
// its field checks, before any binding (routes/bookings.ts handleBookings), so `{}` stands in for Env.
import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  bookingBody,
  cancelBody,
  cancelOutcome,
  cancelView,
  doneSummary,
  doneView,
  fieldErrors,
  outcomeFor,
  parseDoneSummary,
  topicCounter,
  type Answer,
  type BookingInput,
  type CancelOutcome,
  type CancelView,
  type FormValues,
  type InlineField,
  type Outcome,
} from '../src/client/booking-form-rules';
import worker from '../src/worker/index';
import type { Env } from '../src/worker/lib/env';
import { sha256Hex } from '../src/worker/lib/security';

const SLOT = '2026-12-22T03:00:00Z';
const VALID: FormValues = { name: 'Minh Tran', email: 'minh@example.com', topic: 'Running, startups and life in Vietnam.', link: '' };
const input = (values: Partial<FormValues> = {}, extra: Partial<BookingInput> = {}): BookingInput => ({
  ...VALID,
  ...values,
  type: 60,
  start: SLOT,
  language: 'en',
  tz: 'Australia/Sydney',
  website: '',
  elapsed: 5000,
  token: '',
  ...extra,
});

async function workerAnswer(body: object) {
  const request = new Request('https://meets.test/api/bookings', {
    method: 'POST',
    headers: { origin: 'https://meets.test', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const res = await worker.fetch(request, {} as Env);
  return { status: res.status, data: (await res.json()) as Record<string, unknown> };
}

describe('request body (I6)', () => {
  it('type is the number, start the API string, language en by default, link "" when blank', () => {
    expect(bookingBody(input({ link: '   ' }, { language: '', elapsed: 4321.6, token: 'tok', website: '' }))).toEqual({
      type: 60,
      start: SLOT,
      name: 'Minh Tran',
      email: 'minh@example.com',
      language: 'en',
      topic: VALID.topic,
      link: '',
      tz: 'Australia/Sydney',
      token: 'tok',
      website: '',
      elapsed: 4322,
    });
    expect(bookingBody(input({}, { language: 'unknown' })).language).toBe('en');
  });

  it('the built body passes every field check of the Worker (honeypot path: 201)', async () => {
    const answer = await workerAnswer(bookingBody(input({}, { website: 'filled by a bot' })));
    expect(answer.status).toBe(201);
    expect(answer.data.status).toBe('pending');
  });
});

const x = (n: number, c = 'x') => c.repeat(n);
const FIELD_ROWS: Array<[label: string, verdict: 'ok' | InlineField, values: Partial<FormValues>]> = [
  ['name of 60 chars', 'ok', { name: x(60) }],
  ['name of 61 chars', 'name', { name: x(61) }],
  ['name whose spaces collapse to 60 chars', 'ok', { name: `${x(30)}    ${x(29)}` }],
  ['blank name', 'name', { name: '   ' }],
  ['name with a link', 'name', { name: 'Minh www.example.com' }],
  ['email minh@example (dotless domain, valid for the API)', 'ok', { email: 'minh@example' }],
  ['email without @', 'email', { email: 'minh' }],
  ['email with a space', 'email', { email: 'minh tran@example.com' }],
  ['email of 254 chars', 'ok', { email: `${x(242, 'a')}@example.com` }],
  ['email of 255 chars', 'email', { email: `${x(243, 'a')}@example.com` }],
  ['email padded with spaces', 'ok', { email: '  minh@example.com ' }],
  ['topic of 19 chars', 'topic', { topic: x(19) }],
  ['topic of 20 chars', 'ok', { topic: x(20) }],
  ['topic of 1000 chars', 'ok', { topic: x(1000) }],
  ['topic of 1001 chars', 'topic', { topic: x(1001) }],
  ['topic of 19 chars after trimming', 'topic', { topic: `  ${x(19)}\n\n\n` }],
  ['topic of 19 chars plus a zero-width space', 'topic', { topic: `${x(19)}​` }],
  ['topic whose blank lines collapse to 20 chars', 'ok', { topic: `${x(9)}\n\n\n\n${x(9)}` }],
  ['topic with 2 links', 'ok', { topic: 'See https://a.example and www.b.example for context.' }],
  ['topic with 3 links', 'topic', { topic: 'See https://a.example, https://b.example and www.c.example.' }],
  ['link of 300 chars', 'ok', { link: `https://${x(292)}` }],
  ['link of 301 chars', 'link', { link: `https://${x(293)}` }],
  ['ftp link', 'link', { link: 'ftp://example.com' }],
  ['link without a scheme', 'link', { link: 'example.com' }],
  ['link with a space', 'link', { link: 'https://example.com/a b' }],
  ['link padded with spaces', 'ok', { link: '  https://example.com  ' }],
  ['blank link', 'ok', { link: '   ' }],
];

describe('client field checks give the Worker’s verdict and message (I7)', () => {
  it.each(FIELD_ROWS)('%s → %s', async (_label, verdict, values) => {
    const client = fieldErrors({ ...VALID, ...values });
    const answer = await workerAnswer(bookingBody(input(values, { website: 'filled by a bot' })));
    if (verdict === 'ok') {
      expect(answer.status).toBe(201);
      expect(client).toEqual({});
    } else {
      expect(answer.status).toBe(400);
      expect(answer.data).toMatchObject({ error: 'field', field: verdict });
      expect(client).toEqual({ [verdict]: answer.data.message });
    }
  });

  it('the topic counter counts what the topic check counts', () => {
    expect(topicCounter(x(130))).toBe('130 / 1,000');
    expect(topicCounter(`  ${x(9)}\n\n\n\n${x(9)}​  `)).toBe('20 / 1,000');
    expect(topicCounter('')).toBe('0 / 1,000');
  });
});

// API copy from routes/bookings.ts (MESSAGE, FIELD_MESSAGE) and the router's 500 answer.
const WRONG = 'Something went wrong. Please try again.';
const answer = (status: number, data: unknown): Answer => ({ status, data });
const form = (message: string): Outcome => ({ kind: 'form', message });
const fieldAnswer = (field: string, message: string) => answer(400, { error: 'field', field, message });
const ANSWER_ROWS: Array<[label: string, answer: Answer, outcome: Outcome]> = [
  ['201 pending', answer(201, { status: 'pending', publicId: 'abc' }), { kind: 'done' }],
  ['400 field name', fieldAnswer('name', 'N'), { kind: 'field', field: 'name', message: 'N' }],
  ['400 field email', fieldAnswer('email', 'E'), { kind: 'field', field: 'email', message: 'E' }],
  ['400 field topic', fieldAnswer('topic', 'T'), { kind: 'field', field: 'topic', message: 'T' }],
  ['400 field link', fieldAnswer('link', 'L'), { kind: 'field', field: 'link', message: 'L' }],
  ['400 field start', fieldAnswer('start', 'Choose a time.'), form('Choose a time.')],
  ['400 field tz', fieldAnswer('tz', 'Choose a valid time zone.'), form('Choose a valid time zone.')],
  ['400 field type', fieldAnswer('type', 'Choose a call type.'), form('Choose a call type.')],
  ['400 field language', fieldAnswer('language', 'Language must be English.'), form('Language must be English.')],
  ['400 field toString', fieldAnswer('toString', 'X'), form('X')],
  ['400 too_fast', answer(400, { error: 'too_fast', message: 'Please take a moment and try again.' }), form('Please take a moment and try again.')],
  ['400 bad_request', answer(400, { error: 'bad_request', message: WRONG }), form(WRONG)],
  ['403 origin', answer(403, { error: 'origin', message: 'Request blocked.' }), form('Request blocked.')],
  [
    '403 captcha',
    answer(403, { error: 'captcha', message: 'The spam check failed. Please reload the page and try again.' }),
    form('The spam check failed. Please reload the page and try again.'),
  ],
  ['413 too_large', answer(413, { error: 'too_large', message: 'That is too long.' }), form('That is too long.')],
  ['429 rate', answer(429, { error: 'rate', message: 'Too many requests. Please try again later.' }), form('Too many requests. Please try again later.')],
  [
    '409 email_limit',
    answer(409, { error: 'email_limit', message: 'You already have 2 open requests. Cancel one, or email hi@example.com.' }),
    form('You already have 2 open requests. Cancel one, or email hi@example.com.'),
  ],
  [
    '409 slot_taken',
    answer(409, { error: 'slot_taken', message: 'That time was just taken.' }),
    { kind: 'slot_taken', message: 'That time was just taken.' },
  ],
  ['500 server', answer(500, { error: 'server', message: WRONG }), form(WRONG)],
  ['502 without a JSON body', answer(502, null), form(WRONG)],
  ['404 without a message', answer(404, { error: 'not_found' }), form(WRONG)],
  ['network failure', null, form(WRONG)],
];

describe('answer → outcome (I8)', () => {
  it.each(ANSWER_ROWS)('%s', (_label, given, outcome) => {
    expect(outcomeFor(given)).toEqual(outcome);
  });
});

describe('/done view (I9)', () => {
  const summary = { name: 'Minh Tran', email: 'minh@example.com', type: 60, start: SLOT, end: '2026-12-22T04:00:00Z', tz: 'Australia/Sydney' };
  const later = 'I’ll look at your request and reply within 24 hours. Until then the time is held for you.';

  it('shows the booking from the stored summary (design 04)', () => {
    expect(doneView(parseDoneSummary(JSON.stringify(summary)))).toEqual({
      thanks: `Thanks, Minh. ${later}`,
      call: 'Deep dive · 60 min',
      when: 'Tue, Dec 22 · 2:00–3:00 PM',
      zone: 'Australia/Sydney',
      now: 'A copy of this request is on its way to minh@example.com.',
    });
  });

  it.each([
    ['nothing stored', null],
    ['empty', ''],
    ['not JSON', 'not json'],
    ['null', 'null'],
    ['an array', '[]'],
    ['an unknown call type', JSON.stringify({ ...summary, type: 20 })],
    ['an unknown zone', JSON.stringify({ ...summary, tz: 'Mars/Base' })],
    ['a start that is not a time', JSON.stringify({ ...summary, start: 'soon' })],
    ['a blank name', JSON.stringify({ ...summary, name: '  ' })],
    ['no email', JSON.stringify({ ...summary, email: undefined })],
  ])('without a usable summary (%s) the page is neutral, with no guest data', (_label, raw) => {
    expect(parseDoneSummary(raw)).toBeNull();
    expect(doneView(parseDoneSummary(raw))).toEqual({
      thanks: `Thanks. ${later}`,
      call: null,
      when: null,
      zone: null,
      now: 'A copy of this request is on its way to your email.',
    });
  });

  // DD-31: the summary keeps replyMinutes of the 201 answer; one stored without it keeps the 24 hours text (above).
  it.each([
    [1440, '24 hours'],
    [720, '12 hours'],
    [360, '6 hours'],
    [180, '3 hours'],
    [960, '16 hours'],
    [60, '1 hour'],
    [30, '30 minutes'],
  ])('a stored replyMinutes %i says "reply within %s"', (replyMinutes, words) => {
    const parsed = parseDoneSummary(JSON.stringify({ ...summary, replyMinutes }));
    expect(parsed).toEqual({ ...summary, replyMinutes });
    expect(doneView(parsed).thanks).toBe(`Thanks, Minh. I’ll look at your request and reply within ${words}. Until then the time is held for you.`);
  });

  it.each([
    ['a string', '720'],
    ['zero', 0],
    ['negative', -30],
    ['a fraction', 12.5],
    ['null', null],
    ['true', true],
    ['an object', { minutes: 720 }],
  ])('a replyMinutes that is %s is dropped: the booking still shows, with the 24 hours text', (_label, replyMinutes) => {
    const parsed = parseDoneSummary(JSON.stringify({ ...summary, replyMinutes }));
    expect(parsed).toStrictEqual(summary);
    expect(doneView(parsed).thanks).toBe(`Thanks, Minh. ${later}`);
  });

  // The summary that book-details-step.ts stores after a 201 (DD-31), read back the way /done reads it.
  describe('doneSummary: built from what was sent and the 201 answer', () => {
    const sent = { ...summary, name: '  Minh Tran ', email: ' minh@example.com  ' };
    const created = (data: unknown) => answer(201, data);

    it('keeps the answer’s replyMinutes and trims the name and email; /done states that window', () => {
      const stored = doneSummary(sent, created({ status: 'pending', publicId: 'abc', replyMinutes: 720 }));
      expect(stored).toStrictEqual({ ...summary, replyMinutes: 720 });
      expect(doneView(parseDoneSummary(JSON.stringify(stored))).thanks).toBe(
        'Thanks, Minh. I’ll look at your request and reply within 12 hours. Until then the time is held for you.',
      );
    });

    it.each([
      ['missing', created({ status: 'pending', publicId: 'abc' })],
      ['a string', created({ status: 'pending', publicId: 'abc', replyMinutes: '720' })],
      ['null', created({ status: 'pending', publicId: 'abc', replyMinutes: null })],
      ['0', created({ status: 'pending', publicId: 'abc', replyMinutes: 0 })],
      ['in an answer without a JSON body', created(null)],
      ['in an answer that is a number', created(720)],
      ['in no answer at all', null],
    ])('a replyMinutes that is %s is left out; /done shows the 24 hours text', (_label, given) => {
      const stored = doneSummary(sent, given);
      expect(stored).toStrictEqual(summary);
      expect(doneView(parseDoneSummary(JSON.stringify(stored))).thanks).toBe(`Thanks, Minh. ${later}`);
    });
  });
});

// /cancel (L8 READINESS run 2, I17–I19): GET answer → view and POST answer → outcome, one row per status or error
// (API copy from routes/cancel.ts and the router's 500), the POST body, then the contract rows on the real Worker (I18).
const SLOT_END = '2026-12-22T04:00:00Z';
const SYDNEY = 'Australia/Sydney';
const DEEP_DIVE = 'Deep dive · 60 min';
const ASKING_SYDNEY: CancelView = { kind: 'asking', call: DEEP_DIVE, when: 'Tue, Dec 22 · 2:00–3:00 PM Sydney' }; // design 07
/** A GET 200 body as routes/cancel.ts sends it (a pending Deep dive at SLOT), with `fields` changed. */
const booking = (fields: Record<string, unknown> = {}) => answer(200, { status: 'pending', type: 60, start: SLOT, end: SLOT_END, ...fields });
const FAILED: CancelView = { kind: 'failed' };

const VIEW_ROWS: Array<[label: string, given: Answer, tz: string, view: CancelView]> = [
  ['200 pending', booking(), SYDNEY, ASKING_SYDNEY],
  ['200 confirmed', booking({ status: 'confirmed' }), SYDNEY, ASKING_SYDNEY],
  [
    '200 pending, guest zone America/New_York',
    booking(),
    'America/New_York',
    { kind: 'asking', call: DEEP_DIVE, when: 'Mon, Dec 21 · 10:00–11:00 PM New York' },
  ],
  [
    '200 pending, a 30-minute call',
    booking({ type: 30, end: '2026-12-22T03:30:00Z' }),
    SYDNEY,
    { kind: 'asking', call: 'Quick chat · 30 min', when: 'Tue, Dec 22 · 2:00–2:30 PM Sydney' },
  ],
  ['200 cancelled', booking({ status: 'cancelled' }), SYDNEY, { kind: 'already' }],
  ['200 declined', booking({ status: 'declined' }), SYDNEY, { kind: 'declined' }],
  ['200 expired', booking({ status: 'expired' }), SYDNEY, { kind: 'expired' }],
  ['404 not_found', answer(404, { error: 'not_found' }), SYDNEY, { kind: 'invalid' }],
  ['500 server', answer(500, { error: 'server', message: WRONG }), SYDNEY, FAILED],
  ['502 without a JSON body', answer(502, null), SYDNEY, FAILED],
  ['network failure', null, SYDNEY, FAILED],
  ['200 with status "unknown"', booking({ status: 'unknown' }), SYDNEY, FAILED],
  ['200 with type 20', booking({ type: 20 }), SYDNEY, FAILED],
  ['200 with type "60" (a string)', booking({ type: '60' }), SYDNEY, FAILED],
  ['200 with start "nope"', booking({ start: 'nope' }), SYDNEY, FAILED],
  ['200 without end', booking({ end: undefined }), SYDNEY, FAILED],
  ['200 cancelled with type 20', booking({ status: 'cancelled', type: 20 }), SYDNEY, FAILED],
  ['200 without a JSON body', answer(200, null), SYDNEY, FAILED],
];

describe('/cancel: GET answer → view (I17)', () => {
  it.each(VIEW_ROWS)('%s', (_label, given, tz, view) => {
    expect(cancelView(given, tz)).toEqual(view);
  });
});

const RETRY: CancelOutcome = { kind: 'retry', message: 'Please try again in a moment.' };
const alertWith = (message: string): CancelOutcome => ({ kind: 'error', message });
const OUTCOME_ROWS: Array<[label: string, given: Answer, outcome: CancelOutcome]> = [
  ['200 cancelled', answer(200, { status: 'cancelled' }), { kind: 'cancelled' }],
  ['409 declined', answer(409, { status: 'declined' }), { kind: 'declined' }],
  ['409 expired', answer(409, { status: 'expired' }), { kind: 'expired' }],
  ['409 pending (an owner decision held the row)', answer(409, { status: 'pending' }), RETRY],
  ['409 confirmed', answer(409, { status: 'confirmed' }), RETRY],
  ['404 not_found', answer(404, { error: 'not_found' }), { kind: 'invalid' }],
  ['400 bad_request', answer(400, { error: 'bad_request', message: WRONG }), alertWith(WRONG)],
  ['403 origin', answer(403, { error: 'origin', message: 'Request blocked.' }), alertWith('Request blocked.')],
  ['413 too_large', answer(413, { error: 'too_large', message: 'That is too long.' }), alertWith('That is too long.')],
  ['500 server', answer(500, { error: 'server', message: WRONG }), alertWith(WRONG)],
  ['500 without a message', answer(500, { error: 'server' }), alertWith(WRONG)],
  ['500 with an empty message', answer(500, { error: 'server', message: '' }), alertWith(WRONG)],
  ['200 with another body', answer(200, { status: 'pending' }), alertWith(WRONG)],
  ['409 with another status', answer(409, { status: 'cancelled' }), alertWith(WRONG)],
  ['502 without a JSON body', answer(502, null), alertWith(WRONG)],
  ['network failure', null, alertWith(WRONG)],
];

describe('/cancel: POST answer → outcome (I17)', () => {
  it.each(OUTCOME_ROWS)('%s', (_label, given, outcome) => {
    expect(cancelOutcome(given)).toEqual(outcome);
  });

  it('the body is exactly id, token and the note as typed (the API cleans and trims it) (I19)', () => {
    expect(cancelBody('pub-1', 'tok', '  Sorry, something came up.\n')).toStrictEqual({
      id: 'pub-1',
      token: 'tok',
      note: '  Sorry, something came up.\n',
    });
    expect(cancelBody('pub-1', 'tok', '')).toStrictEqual({ id: 'pub-1', token: 'tok', note: '' });
  });
});

// GET and a POST on a declined row only: neither reaches a Google or Telegram client (routes/cancel.ts).
describe('/cancel against the real Worker (I18)', () => {
  const SITE = 'https://meets.test';
  const TOKEN = 'ui-cancel-token-of-the-pending-request-00001';
  const DECLINED_TOKEN = 'ui-cancel-token-of-the-declined-request-0002';
  const BAD_TOKEN = 'ui-cancel-token-of-the-pending-request-00002';
  const DAY = 24 * 60 * 60_000;

  /** One request at SLOT (Deep dive) whose cancel link carries `token`, seeded as test/cancel.test.ts does. */
  async function seed(publicId: string, status: string, token: string) {
    const start = Date.parse(SLOT);
    const row: Record<string, unknown> = {
      public_id: publicId,
      type: 60,
      start_utc: start,
      end_utc: Date.parse(SLOT_END),
      guest_name: VALID.name,
      guest_email: VALID.email,
      guest_tz: SYDNEY,
      language: 'en',
      topic: VALID.topic,
      status,
      cancel_token_hash: await sha256Hex(token),
      ip_hash: 'seed-ip',
      created_at: start - 3 * DAY,
      expires_at: start - 2 * DAY,
    };
    const keys = Object.keys(row);
    await env.DB.prepare(`INSERT INTO bookings (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
      .bind(...Object.values(row))
      .run();
  }

  const read = async (res: Response): Promise<Answer> => ({ status: res.status, data: await res.json() });
  const get = (id: string, token: string) =>
    worker.fetch(new Request(`${SITE}/api/cancel?${new URLSearchParams({ id, token })}`), env).then(read);
  const post = (body: object) =>
    worker
      .fetch(
        new Request(`${SITE}/api/cancel`, {
          method: 'POST',
          headers: { origin: SITE, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
        env,
      )
      .then(read);

  beforeEach(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    await env.DB.prepare('DELETE FROM bookings').run();
    await seed('pub-pending', 'pending', TOKEN);
    await seed('pub-declined', 'declined', DECLINED_TOKEN);
  });

  it('GET with the link’s token → asking, in the guest zone (design 07’s example)', async () => {
    const reply = await get('pub-pending', TOKEN);
    expect(reply).toEqual({ status: 200, data: { status: 'pending', type: 60, start: SLOT, end: SLOT_END } });
    expect(cancelView(reply, SYDNEY)).toEqual(ASKING_SYDNEY);
  });

  it('GET with a wrong token → invalid link', async () => {
    const reply = await get('pub-pending', BAD_TOKEN);
    expect(reply).toEqual({ status: 404, data: { error: 'not_found' } });
    expect(cancelView(reply, SYDNEY)).toEqual({ kind: 'invalid' });
  });

  it('POST of the page’s body on a declined request → 409 → nothing to cancel (declined)', async () => {
    const reply = await post(cancelBody('pub-declined', DECLINED_TOKEN, 'Sorry, something came up.'));
    expect(reply).toEqual({ status: 409, data: { status: 'declined' } });
    expect(cancelOutcome(reply)).toEqual({ kind: 'declined' });
  });
});
