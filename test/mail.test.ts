import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MailError,
  declinedEmail,
  expiredEmail,
  hostCancelledEmail,
  receivedEmail,
  sendMail,
  type MailMessage,
  type MailTransport,
} from '../src/worker/lib/mail';
import * as fake from '../src/worker/lib/mail.fake';

afterEach(() => vi.restoreAllMocks());

// Fixtures (READINESS): all valid host slots. Sydney is UTC+11 in December, New York UTC-5. The row was made 2 days
// before the slot and waits 24 h for the owner (expires_at − created_at, the window receivedEmail states, DD-31).
const HOUR = 3_600_000;
const CREATED = 1797908400000 - 48 * HOUR;
const S1 = {
  guest_name: 'Minh',
  guest_tz: 'Australia/Sydney',
  type: 60,
  start_utc: 1797908400000,
  end_utc: 1797912000000,
  created_at: CREATED,
  expires_at: CREATED + 24 * HOUR,
};
const N1 = { ...S1, guest_tz: 'America/New_York' };
const N2 = { ...N1, start_utc: 1797913800000, end_utc: 1797917400000 };
const S2 = { ...S1, type: 30, start_utc: 1797931800000, end_utc: 1797933600000 };
const CANCEL = 'https://book.example.com/cancel?id=abc&token=xyz';
const BOOK = 'https://book.example.com/';
const NOTE = 'Sorry, I’m travelling that week. Could you pick a time in January?';
const INTRO = 'I can’t make the time you picked, so I’ve let it go.';
const PROBE = `<script>alert(1)</script> & Co "q" 'a'`;
const PROBE_HTML = '&lt;script&gt;alert(1)&lt;/script&gt; &amp; Co &quot;q&quot; &#39;a&#39;';
// Every header field x each line-break character (R5): a CR or LF would inject headers.
const LINE_BREAKS = (['to', 'subject', 'replyTo'] as const).flatMap((field) =>
  ['\r', '\n'].map((ch) => [field, ch] as const),
);

describe('receivedEmail', () => {
  const mail = receivedEmail(S1, CANCEL);

  it('T1 subject names the day in the guest zone', () => {
    expect(mail.subject).toBe('I got your request for Tue, Dec 22');
  });

  it.each([
    'Hi Minh,',
    'Thanks for reaching out. Your request is with me and I’ll reply within 24 hours. The time is held for you until then.',
    'If I approve, a Google Calendar invite with the Meet link will follow.',
    'Deep dive · 60 min',
    'Tue, Dec 22 · 2:00–3:00 PM (Australia/Sydney)',
    'Google Meet, link sent once approved',
    'Alex',
    'Plans changed?',
    'Cancel this request',
  ])('T1 text and html contain %s', (copy) => {
    expect(mail.text).toContain(copy);
    expect(mail.html).toContain(copy);
  });

  it('T1 text writes the cancel link out, html escapes its ampersand inside href', () => {
    expect(mail.text).toContain(`Cancel this request: ${CANCEL}`);
    expect(mail.html).toContain('href="https://book.example.com/cancel?id=abc&amp;token=xyz"');
    expect(mail.html).not.toContain('&token');
  });

  it('T1 text layout: a blank line between paragraphs, the detail box as three lines, links written out (R12)', () => {
    expect(mail.text).toBe(
      [
        'Hi Minh,',
        '',
        'Thanks for reaching out. Your request is with me and I’ll reply within 24 hours. The time is held for you until then.',
        '',
        'Deep dive · 60 min\nTue, Dec 22 · 2:00–3:00 PM (Australia/Sydney)\nGoogle Meet, link sent once approved',
        '',
        'If I approve, a Google Calendar invite with the Meet link will follow.',
        '',
        'Alex',
        '',
        `Plans changed? Cancel this request: ${CANCEL}`,
      ].join('\n'),
    );
  });

  it('T2 New York guest: day and time move to the guest zone', () => {
    const ny = receivedEmail(N1, CANCEL);
    expect(ny.subject).toBe('I got your request for Mon, Dec 21');
    expect(ny.text).toContain('Mon, Dec 21 · 10:00–11:00 PM (America/New_York)');
    // The declined and expired subjects name the guest's day too, not the host's Tue, Dec 22.
    expect(declinedEmail(N1, NOTE, BOOK).subject).toBe('About your call on Mon, Dec 21');
    expect(expiredEmail(N1, BOOK).subject).toBe('About your call on Mon, Dec 21');
  });

  it('T3 each time carries its own period when start and end differ', () => {
    const ny = receivedEmail(N2, CANCEL);
    expect(ny.text).toContain('Mon, Dec 21 · 11:30 PM–12:30 AM (America/New_York)');
    // N2 starts 04:30Z and ends on Tue, Dec 22 in New York: all three subjects take the day of the start instant.
    expect(ny.subject).toBe('I got your request for Mon, Dec 21');
    expect(declinedEmail(N2, NOTE, BOOK).subject).toBe('About your call on Mon, Dec 21');
    expect(expiredEmail(N2, BOOK).subject).toBe('About your call on Mon, Dec 21');
  });

  it('T4 Quick chat, 30 minutes', () => {
    const quick = receivedEmail(S2, CANCEL);
    expect(quick.text).toContain('Quick chat · 30 min');
    expect(quick.text).toContain('Tue, Dec 22 · 8:30–9:00 PM (Australia/Sydney)');
  });

  it.each([
    [24 * HOUR, '24 hours'],
    [12 * HOUR, '12 hours'],
    [6 * HOUR, '6 hours'],
    [3 * HOUR, '3 hours'],
    [HOUR, '1 hour'],
    [30 * 60_000, '30 minutes'],
    [16 * HOUR + 59 * 60_000, '16 hours'],
  ])('T1 the reply window is the row’s expires_at − created_at (DD-31): %d ms → "%s"', (window, words) => {
    const m = receivedEmail({ ...S1, expires_at: S1.created_at + window }, CANCEL);
    const line = `Thanks for reaching out. Your request is with me and I’ll reply within ${words}. The time is held for you until then.`;
    expect(m.text).toContain(line);
    expect(m.html).toContain(line);
  });

  it('T4 times use plain ASCII spaces only (no U+202F or U+00A0 from Intl format())', () => {
    for (const m of [mail, receivedEmail(N2, CANCEL), receivedEmail(S2, CANCEL)]) {
      expect(m.text).not.toMatch(/[  ]/);
      expect(m.html).not.toMatch(/[  ]/);
    }
  });
});

describe('declinedEmail and expiredEmail', () => {
  const declined = declinedEmail(S1, NOTE, BOOK);
  const expired = expiredEmail(S1, BOOK);

  it('T5 subject names the day', () => {
    expect(declined.subject).toBe('About your call on Tue, Dec 22');
  });

  it.each(['Hi Minh,', `${INTRO} Here’s my note:`, NOTE, 'Pick another time', 'Alex'])(
    'T5 text and html contain %s',
    (copy) => {
      expect(declined.text).toContain(copy);
      expect(declined.html).toContain(copy);
    },
  );

  it('T5 the note is its own paragraph, as given; links point to the booking page', () => {
    expect(declined.text).toContain(`\n\n${NOTE}\n\n`);
    expect(declined.text).toContain(`Pick another time: ${BOOK}`);
    expect(declined.html).toContain(`href="${BOOK}"`);
    // A note written on several lines keeps its breaks: the text as given, the html as <br> (LF, CRLF and CR).
    expect(declinedEmail(S1, 'a\nb', BOOK).text).toContain('a\nb');
    for (const lineBreak of ['\n', '\r\n', '\r']) {
      expect(declinedEmail(S1, `a${lineBreak}b`, BOOK).html).toContain('a<br>b');
    }
  });

  it('T5 text layout: intro, note, link and signature, each its own paragraph', () => {
    expect(declined.text).toBe(
      [`Hi Minh,`, '', `${INTRO} Here’s my note:`, '', NOTE, '', `Pick another time: ${BOOK}`, '', 'Alex'].join('\n'),
    );
  });

  it('T6 expired: same subject, intro without the note sentence, no note', () => {
    expect(expired.subject).toBe('About your call on Tue, Dec 22');
    for (const body of [expired.text, expired.html]) {
      expect(body).toContain(INTRO);
      expect(body).toContain('Pick another time');
      expect(body).not.toContain('Here’s my note:');
      expect(body).not.toContain(NOTE);
    }
    // No empty note block either: the text is exactly greeting, intro, link, signature (R12), and the html
    // carries no note quote style (border-left).
    expect(expired.text).toBe(['Hi Minh,', '', INTRO, '', `Pick another time: ${BOOK}`, '', 'Alex'].join('\n'));
    expect(expired.html).not.toContain('border-left');
  });

  it.each([undefined, null, '', '  \n '])('T7 declined with note %j equals expired', (note) => {
    expect(declinedEmail(S1, note, BOOK)).toEqual(expired);
  });

  it('T7 a note with text is not treated as empty', () => {
    expect(declinedEmail(S1, ' x ', BOOK)).not.toEqual(expired);
  });
});

describe('hostCancelledEmail', () => {
  const withNote = hostCancelledEmail(S1, NOTE, BOOK);
  const withoutNote = hostCancelledEmail(S1, undefined, BOOK);

  it('HC1 subject names the day in the guest zone', () => {
    expect(withNote.subject).toBe('Call cancelled: Tue, Dec 22');
    expect(hostCancelledEmail(N1, NOTE, BOOK).subject).toBe('Call cancelled: Mon, Dec 21');
  });

  it('HC2 includes personal note, slot details, Pick another time CTA, and signature in text and html', () => {
    for (const copy of [
      'Hi Minh,',
      'I need to cancel our upcoming call. Here’s my note:',
      NOTE,
      'Deep dive · 60 min',
      'Tue, Dec 22 · 2:00–3:00 PM (Australia/Sydney)',
      'Cancelled on Google Calendar',
      'Pick another time',
      'Alex',
    ]) {
      expect(withNote.text).toContain(copy);
      expect(withNote.html).toContain(copy);
    }
    expect(withNote.text).toContain(`Pick another time: ${BOOK}`);
    expect(withNote.html).toContain(`href="${BOOK}"`);
  });

  it('HC3 omits note block when note is blank or missing', () => {
    expect(withoutNote.text).toContain('I need to cancel our upcoming call.');
    expect(withoutNote.text).not.toContain('Here’s my note:');
    expect(withoutNote.html).not.toContain('border-left');
    expect(hostCancelledEmail(S1, '   \n ', BOOK)).toEqual(withoutNote);
  });

  it('HC4 escapes guest_name, note, and bookUrl in HTML while preserving multiline breaks', () => {
    const evilUrl = 'https://x.example/?a="x"&b=<i>';
    const mail = hostCancelledEmail({ ...S1, guest_name: PROBE }, `${PROBE}\nsecond line`, evilUrl);
    expect(mail.html).not.toContain('<script');
    expect(mail.html).toContain(`Hi ${PROBE_HTML},`);
    expect(mail.html).toContain(`${PROBE_HTML}<br>second line`);
    expect(mail.html).toContain('href="https://x.example/?a=&quot;x&quot;&amp;b=&lt;i&gt;"');
    expect(mail.text).toContain(`Hi ${PROBE},`);
    expect(mail.text).toContain(`${PROBE}\nsecond line`);
  });

  it('HC5 throws for an unknown call type', () => {
    expect(() => hostCancelledEmail({ ...S1, type: 20 }, NOTE, BOOK)).toThrow(/call type/i);
  });
});

describe('escaping and safety', () => {
  const row = { ...S1, guest_name: PROBE, topic: '<script>topic()</script>' };

  it.each([
    ['receivedEmail', () => receivedEmail(row, CANCEL)],
    ['declinedEmail', () => declinedEmail(row, 'a note', BOOK)],
    ['expiredEmail', () => expiredEmail(row, BOOK)],
  ])('T8 %s: guest name is escaped in html, unchanged in text; topic never appears', (_name, build) => {
    const mail = build();
    expect(mail.html).not.toContain('<script');
    expect(mail.html).toContain(`Hi ${PROBE_HTML},`);
    expect(mail.text).toContain(`Hi ${PROBE},`);
    expect(mail.html).not.toContain('topic()');
    expect(mail.text).not.toContain('topic()');
  });

  it('T8 declinedEmail: the note is escaped in html, unchanged in text', () => {
    const mail = declinedEmail(S1, PROBE, BOOK);
    expect(mail.html).not.toContain('<script');
    expect(mail.html).toContain(PROBE_HTML);
    expect(mail.text).toContain(PROBE);
  });

  it('T8 urls are escaped too: a quote cannot leave the href attribute', () => {
    const evil = 'https://x.example/?a="onmouseover="alert(1)&b=<i>';
    const escaped = 'https://x.example/?a=&quot;onmouseover=&quot;alert(1)&amp;b=&lt;i&gt;';
    expect(receivedEmail(S1, evil).html).toContain(`href="${escaped}"`);
    expect(declinedEmail(S1, NOTE, evil).html).toContain(`href="${escaped}"`);
    expect(expiredEmail(S1, evil).html).toContain(`href="${escaped}"`);
  });

  it.each([
    ['receivedEmail', receivedEmail(S1, CANCEL)],
    ['declinedEmail', declinedEmail(S1, NOTE, BOOK)],
    ['expiredEmail', expiredEmail(S1, BOOK)],
  ])('T10 %s html: one document, block layout, no script, link or image', (_name, mail) => {
    expect(mail.html).toMatch(/^<!doctype html>/i);
    for (const banned of ['<script', '<link', '<img', 'flex']) expect(mail.html).not.toContain(banned);
  });

  it.each([
    ['receivedEmail', () => receivedEmail({ ...S1, type: 20 }, CANCEL)],
    ['declinedEmail', () => declinedEmail({ ...S1, type: 20 }, NOTE, BOOK)],
    ['expiredEmail', () => expiredEmail({ ...S1, type: 20 }, BOOK)],
  ])('T9 %s throws for an unknown call type', (_name, build) => {
    expect(build).toThrow(/call type/i);
  });
});

describe('sendMail (fake fetch)', () => {
  const KEY = 're_test_Ab1';
  const withKey = { ...env, RESEND_API_KEY: KEY };
  const URL_ = 'https://api.resend.com/emails';
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const BODY_MARK = 'body-mark-7731';
  const msg: MailMessage = { to: 'guest@example.com', subject: 'Hello', text: 'plain body', html: '<p>html body</p>' };
  const ok = () => new Response(JSON.stringify({ id: 'msg-1' }), { status: 200 });
  const failed = (status: number) => new Response(JSON.stringify({ message: BODY_MARK }), { status });
  // One scripted answer per request. A request beyond the script rejects, so a wrong retry count shows up in
  // toHaveBeenCalledTimes instead of passing by luck.
  const script = (...steps: (Response | Error)[]) => {
    const transport = vi.fn<MailTransport>().mockRejectedValue(new Error('unscripted request'));
    for (const step of steps) {
      if (step instanceof Error) transport.mockRejectedValueOnce(step);
      else transport.mockResolvedValueOnce(step);
    }
    return transport;
  };
  const headersOf = (transport: ReturnType<typeof script>, call: number) =>
    transport.mock.calls[call][1].headers as Record<string, string>;
  const bodyOf = (transport: ReturnType<typeof script>, call: number) =>
    JSON.parse(transport.mock.calls[call][1].body as string) as Record<string, unknown>;
  const consoleSpies = () => (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m));

  afterEach(() => vi.unstubAllGlobals());

  it('M1 one POST to Resend with the key, the host as From and to as a one-element array', async () => {
    const transport = script(ok());
    await expect(sendMail(withKey, msg, transport)).resolves.toBeUndefined();
    expect(transport).toHaveBeenCalledTimes(1);
    const [url, init] = transport.mock.calls[0];
    expect(url).toBe(URL_);
    expect(init.method).toBe('POST');
    expect(headersOf(transport, 0)).toEqual({
      Authorization: `Bearer ${KEY}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': expect.stringMatching(UUID),
    });
    expect(bodyOf(transport, 0)).toEqual({
      from: 'Alex Rivera <hi@example.com>',
      to: [msg.to],
      subject: msg.subject,
      text: msg.text,
      html: msg.html,
    });
  });

  it('M1 the default transport is the global fetch: two-argument calls work (C11)', async () => {
    const fetchSpy = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => ok());
    vi.stubGlobal('fetch', fetchSpy);
    await expect(sendMail(withKey, msg)).resolves.toBeUndefined();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0][0]).toBe(URL_);
  });

  it('M1 every sendMail call draws its own Idempotency-Key', async () => {
    const transport = script(ok(), ok());
    await sendMail(withKey, msg, transport);
    await sendMail(withKey, msg, transport);
    expect(headersOf(transport, 1)['Idempotency-Key']).not.toBe(headersOf(transport, 0)['Idempotency-Key']);
  });

  it('M2 replyTo maps to reply_to, and the field is absent when not given', async () => {
    const given = script(ok());
    await sendMail(withKey, { ...msg, replyTo: 'me@example.com' }, given);
    expect(bodyOf(given, 0).reply_to).toBe('me@example.com');
    const absent = script(ok());
    await sendMail(withKey, msg, absent);
    expect(bodyOf(absent, 0)).not.toHaveProperty('reply_to');
  });

  it.each([
    ['HTTP 500', () => failed(500)],
    ['HTTP 503', () => failed(503)],
    ['HTTP 429', () => failed(429)],
    ['a network error', () => new Error('Network connection lost')],
  ])('M3 %s then 200 resolves after one retry, with the same Idempotency-Key', async (_name, first) => {
    const transport = script(first(), ok());
    await expect(sendMail(withKey, msg, transport)).resolves.toBeUndefined();
    expect(transport).toHaveBeenCalledTimes(2);
    expect(headersOf(transport, 0)['Idempotency-Key']).toMatch(UUID);
    expect(headersOf(transport, 1)['Idempotency-Key']).toBe(headersOf(transport, 0)['Idempotency-Key']);
    expect(transport.mock.calls[1][1].body).toBe(transport.mock.calls[0][1].body);
  });

  it.each([400, 401, 403, 404, 409, 422])('M4 HTTP %i is permanent: MailError, exactly one request', async (status) => {
    const transport = script(failed(status), ok());
    const error = await sendMail(withKey, msg, transport).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MailError);
    expect((error as MailError).message).toBe(`Resend send failed (status ${status})`);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['HTTP 500 twice', () => [failed(500), failed(500)]],
    ['HTTP 429 then HTTP 500', () => [failed(429), failed(500)]],
    ['a network error twice', () => [new Error('first'), new Error('second')]],
    ['a network error then HTTP 500', () => [new Error('first'), failed(500)]],
  ])('M5 %s: exactly two requests, then MailError', async (_name, steps) => {
    const transport = script(...steps(), ok());
    await expect(sendMail(withKey, msg, transport)).rejects.toBeInstanceOf(MailError);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['no id', '{}'],
    ['an empty id', '{"id":""}'],
    ['a numeric id', '{"id":7}'],
    ['a body that is not JSON', 'accepted'],
  ])('M6 HTTP 200 with %s is a failure: MailError, exactly one request', async (_name, body) => {
    const transport = script(new Response(body, { status: 200 }), ok());
    await expect(sendMail(withKey, msg, transport)).rejects.toBeInstanceOf(MailError);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, ''])('M7 RESEND_API_KEY %j fails closed before any request', async (RESEND_API_KEY) => {
    const transport = script(ok());
    await expect(sendMail({ ...env, RESEND_API_KEY }, msg, transport)).rejects.toBeInstanceOf(MailError);
    expect(transport).not.toHaveBeenCalled();
  });

  it.each(LINE_BREAKS)('M8 %s containing %j is refused before any request', async (field, ch) => {
    const transport = script(ok());
    const bad: MailMessage = { ...msg, replyTo: 'me@example.com', [field]: `x${ch}Bcc: evil@example.com` };
    await expect(sendMail(withKey, bad, transport)).rejects.toBeInstanceOf(MailError);
    expect(transport).not.toHaveBeenCalled();
  });

  it.each((['HOST_NAME', 'MAIL_FROM'] as const).flatMap((name) => ['\r', '\n', '<', '>'].map((ch) => [name, ch] as const)))(
    'M9 %s containing %j is refused before any request (it would break the From header)',
    async (name, ch) => {
      const transport = script(ok());
      await expect(sendMail({ ...withKey, [name]: `x${ch}y` }, msg, transport)).rejects.toBeInstanceOf(MailError);
      expect(transport).not.toHaveBeenCalled();
    },
  );

  it('M10 sendMail writes nothing to the console; no MailError message or cause holds the key, recipient, subject or response body (R6)', async () => {
    const spies = consoleSpies();
    const secretMsg: MailMessage = { ...msg, to: 'private-guest@example.com', subject: 'Private subject line' };
    const leaky = new Error(`socket reset: ${KEY} ${secretMsg.to} ${secretMsg.subject}`);
    await sendMail(withKey, secretMsg, script(ok()));
    const errors = [
      await sendMail(withKey, secretMsg, script(failed(422))).catch((e: unknown) => e),
      await sendMail(withKey, secretMsg, script(failed(500), failed(500))).catch((e: unknown) => e),
      await sendMail(withKey, secretMsg, script(leaky, leaky)).catch((e: unknown) => e),
      await sendMail(withKey, secretMsg, script(new Response(`{"id":"","note":"${BODY_MARK}"}`, { status: 200 }))).catch(
        (e: unknown) => e,
      ),
      await sendMail({ ...env, RESEND_API_KEY: undefined }, secretMsg, script(ok())).catch((e: unknown) => e),
    ];
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(errors).toHaveLength(5);
    for (const error of errors) {
      expect(error).toBeInstanceOf(MailError);
      expect((error as MailError).cause).toBeUndefined();
      for (const secret of [KEY, secretMsg.to, secretMsg.subject, BODY_MARK]) {
        expect((error as MailError).message).not.toContain(secret);
      }
    }
  });
});

describe('mail.fake (DEV_MODE)', () => {
  const noKey = { ...env, RESEND_API_KEY: undefined };
  const msg: MailMessage = {
    to: 'guest@example.com',
    subject: 'Hello',
    text: 'plain body',
    html: '<p>html body</p>',
    replyTo: 'me@example.com',
  };
  const outbox = async () =>
    (await env.DB.prepare('SELECT id, kind, payload, created_at FROM dev_outbox ORDER BY id').all<{
      id: number;
      kind: string;
      payload: string;
      created_at: number;
    }>()).results;

  beforeEach(() => applyD1Migrations(env.DB, env.TEST_MIGRATIONS));

  it('F1 writes one console line and one dev_outbox row, and needs no RESEND_API_KEY', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const before = await outbox();
    const t0 = Date.now();
    await expect(fake.sendMail(noKey, msg)).resolves.toBeUndefined();
    const t1 = Date.now();
    const rows = await outbox();
    expect(rows).toHaveLength(before.length + 1);
    const row = rows[rows.length - 1];
    expect(row.kind).toBe('mail');
    expect(JSON.parse(row.payload)).toEqual(msg);
    expect(typeof row.created_at).toBe('number');
    expect(row.created_at).toBeGreaterThanOrEqual(t0);
    expect(row.created_at).toBeLessThanOrEqual(t1);
    expect(log).toHaveBeenCalledTimes(1);
    const line = String(log.mock.calls[0][0]);
    expect(line).toContain(msg.to);
    expect(line).toContain(msg.subject);
    expect(line.indexOf(msg.subject)).toBeLessThan(line.indexOf(msg.text));
  });

  it.each(LINE_BREAKS)('F2 %s containing %j is refused and nothing is stored', async (field, ch) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const before = await outbox();
    const bad: MailMessage = { ...msg, [field]: `x${ch}Bcc: evil@example.com` };
    await expect(fake.sendMail(noKey, bad)).rejects.toBeInstanceOf(MailError);
    expect(await outbox()).toHaveLength(before.length);
    expect(log).not.toHaveBeenCalled();
  });
});
