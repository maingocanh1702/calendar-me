// L8 READINESS I1, I2 (spec §7 Quality; WORKER-RULES 9): guest text reaches the page as plain text only, and the
// only third-party script is Turnstile. Every UI source file is read as text (Vite `?raw`), so a new file is
// scanned without a list to update.
import { describe, expect, it } from 'vitest';
import { doneView } from '../src/client/booking-form-rules';

const SOURCES: Record<string, string> = import.meta.glob(
  ['../src/client/**/*', '../src/pages/**/*', '../src/layouts/**/*', '../src/components/**/*'],
  { query: '?raw', import: 'default', eager: true },
);
const files = Object.keys(SOURCES);
const clientFiles = files.filter((f) => f.startsWith('../src/client/'));
const markupFiles = files.filter((f) => !f.startsWith('../src/client/'));
const TURNSTILE_URL = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
const hostsIn = (text: string) => [...text.matchAll(/https?:\/\/([\w.-]+)/g)].map((m) => m[1]);
// Every API that parses a string as HTML (matched case-insensitively: markup attributes such as srcdoc are). The
// `document.write` entry already covers `document.writeln`; both are listed so the list reads complete.
const HTML_SINKS = [
  'innerHTML',
  'outerHTML',
  'insertAdjacentHTML',
  'document.write',
  'document.writeln',
  'set:html',
  'setHTMLUnsafe',
  'createContextualFragment',
  'parseFromString',
  'srcdoc',
];

describe('guest text is plain text (I1)', () => {
  it('the scan reads every UI file as text', () => {
    expect(files).toEqual(
      expect.arrayContaining([
        '../src/client/book-details-step.ts',
        '../src/client/book-time-step.ts',
        '../src/client/done-page.ts',
        '../src/layouts/Base.astro',
        '../src/pages/book/[type].astro',
        '../src/pages/done.astro',
        '../src/pages/index.astro',
        '../src/pages/privacy.astro',
      ]),
    );
    for (const f of files) expect(typeof SOURCES[f], f).toBe('string');
    expect(SOURCES['../src/client/done-page.ts']).toContain('textContent');
  });

  it('no UI file turns strings into HTML', () => {
    const hits = files.flatMap((f) =>
      HTML_SINKS.filter((sink) => SOURCES[f].toLowerCase().includes(sink.toLowerCase())).map((sink) => `${f}: ${sink}`),
    );
    expect(hits).toEqual([]);
  });

  it('/done returns a name that looks like HTML exactly as typed (not escaped, not parsed)', () => {
    const summary = { email: 'minh@example.com', type: 60, start: '2026-12-22T03:00:00Z', end: '2026-12-22T04:00:00Z', tz: 'Australia/Sydney' };
    const later = 'I’ll look at your request and reply within 24 hours. Until then the time is held for you.';
    expect(doneView({ ...summary, name: '<img/src=x/onerror=alert(1)>' }).thanks).toBe(`Thanks, <img/src=x/onerror=alert(1)>. ${later}`);
    // "Thanks, Minh." takes the first word of the name, so this one shows its first word, still raw.
    expect(doneView({ ...summary, name: '<img src=x onerror=alert(1)>' }).thanks).toBe(`Thanks, <img. ${later}`);
    expect(doneView({ ...summary, name: 'Minh', email: '<b>minh</b>@example.com' }).now).toBe(
      'A copy of this request is on its way to <b>minh</b>@example.com.',
    );
  });
});

describe('cancel, reschedule & invite tokens', () => {
  it('/cancel, /reschedule and /invite set referrer policy same-origin in <head>, before the font stylesheet request', () => {
    expect(SOURCES['../src/pages/cancel.astro']).toMatch(/<meta\s+slot="head"\s+name="referrer"\s+content="same-origin"\s*\/>/);
    expect(SOURCES['../src/pages/reschedule.astro']).toMatch(/<meta\s+slot="head"\s+name="referrer"\s+content="same-origin"\s*\/>/);
    expect(SOURCES['../src/pages/invite.astro']).toMatch(/<meta\s+slot="head"\s+name="referrer"\s+content="same-origin"\s*\/>/);
    expect(SOURCES['../src/layouts/Base.astro']).toMatch(/<head>[\s\S]*<slot name="head" \/>[\s\S]*fonts\.googleapis\.com[\s\S]*<\/head>/);
  });
});

const TG_MINIAPP_PAGE = '../src/pages/tg/calendar.astro';
const TG_WEBAPP_SDK_URL = 'https://telegram.org/js/telegram-web-app.js';

describe('scripts (I2)', () => {
  it('guest pages and layouts load no script by URL; owner Telegram Mini App loads only the official Telegram SDK', () => {
    for (const f of markupFiles) {
      if (f === TG_MINIAPP_PAGE) {
        const scriptSrcs = [...SOURCES[f].matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]);
        expect(scriptSrcs, f).toEqual([TG_WEBAPP_SDK_URL]);
      } else {
        expect(SOURCES[f], f).not.toMatch(/<script\b[^>]*\bsrc\s*=/i);
      }
    }
  });

  it('the only host browser code talks to is Turnstile', () => {
    for (const f of clientFiles) for (const host of hostsIn(SOURCES[f])) expect(host, f).toBe('challenges.cloudflare.com');
    expect(SOURCES['../src/client/book-details-step.ts']).toContain(`'${TURNSTILE_URL}'`);
  });

  it('guest pages link directly only to the font stylesheet; Telegram Mini App adds only telegram.org', () => {
    const guestHosts = new Set(
      markupFiles.filter((f) => f !== TG_MINIAPP_PAGE).flatMap((f) => hostsIn(SOURCES[f])),
    );
    expect([...guestHosts].sort()).toEqual(['fonts.googleapis.com']);
    const miniAppHosts = new Set(hostsIn(SOURCES[TG_MINIAPP_PAGE]));
    expect([...miniAppHosts].sort()).toEqual(['fonts.googleapis.com', 'telegram.org']);
  });
});
