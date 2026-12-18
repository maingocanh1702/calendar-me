// Shared pieces of the guest emails: a small block model that both the plain-text and HTML parts
// are rendered from, the one HTML escape, guest-zone date/time wording, and call line. Pure: no I/O, no secrets.
import { findCallType } from '../../../data/meet';

/** The `bookings` columns the emails read. */
export interface EmailBooking {
  guest_name: string;
  guest_tz: string;
  type: number;
  start_utc: number;
  end_utc: number;
}

export interface BuiltEmail {
  subject: string;
  text: string;
  html: string;
}

/** One block of an email body. Every string is plain text: the HTML renderer escapes all of it. */
export type Block =
  | { kind: 'para'; text: string }
  | { kind: 'box'; lines: [title: string, when: string, where: string] }
  | { kind: 'note'; text: string }
  | { kind: 'button'; label: string; url: string }
  | { kind: 'footer'; lead: string; label: string; url: string; secondaryLabel?: string; secondaryUrl?: string };

const partsOf = (format: Intl.DateTimeFormat, ms: number): Record<string, string> =>
  Object.fromEntries(format.formatToParts(ms).map((part) => [part.type, part.value]));

/** `Tue, Dec 22`: weekday, month and day of the start instant in `tz`. Throws RangeError for an unknown zone. */
export function formatDay(startMs: number, tz: string): string {
  const p = partsOf(
    new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric' }),
    startMs,
  );
  return `${p.weekday}, ${p.month} ${p.day}`;
}

/**
 * `2:00–3:00 PM`, or `11:30 PM–12:30 AM` when the period changes. Assembled from parts so the separator
 * before AM/PM is always one ASCII space.
 */
function formatTimeRange(startMs: number, endMs: number, tz: string): string {
  const clock = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit', hour12: true });
  const start = partsOf(clock, startMs);
  const end = partsOf(clock, endMs);
  const hm = (p: Record<string, string>) => `${p.hour}:${p.minute}`;
  return start.dayPeriod === end.dayPeriod
    ? `${hm(start)}–${hm(end)} ${end.dayPeriod}`
    : `${hm(start)} ${start.dayPeriod}–${hm(end)} ${end.dayPeriod}`;
}

/** `Tue, Dec 22 · 2:00–3:00 PM (Australia/Sydney)`. */
export const detailLine = (b: EmailBooking): string =>
  `${formatDay(b.start_utc, b.guest_tz)} · ${formatTimeRange(b.start_utc, b.end_utc, b.guest_tz)} (${b.guest_tz})`;

/** The call type entry for a booking `type` (public or invite). Throws for any other value. */
export function callType(type: number) {
  const call = findCallType(type);
  if (!call) throw new RangeError(`Unknown call type: ${type}`);
  return call;
}

/** `Deep dive · 60 min`. */
export function callLine(type: number): string {
  const { name, minutes } = callType(type);
  return `${name} · ${minutes} min`;
}

const textOf = (b: Block): string => {
  switch (b.kind) {
    case 'para':
    case 'note':
      return b.text;
    case 'box':
      return b.lines.join('\n');
    case 'button':
      return `${b.label}: ${b.url}`;
    case 'footer':
      return b.secondaryLabel && b.secondaryUrl
        ? `${b.lead}\n${b.label}: ${b.url}\n${b.secondaryLabel}: ${b.secondaryUrl}`
        : `${b.lead} ${b.label}: ${b.url}`;
  }
};

const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);

const INK = '#16231C';
const MUTED = '#5E6761';
const RULE = '#E3E3DC';
const PAPER = '#FAFAF7';
const ACCENT = '#E8C547';
const NOTE_INK = '#2C3A31';
const SERIF = 'Literata, Georgia, serif';
const SANS = "'Instrument Sans', sans-serif";

const htmlOf = (b: Block): string => {
  switch (b.kind) {
    case 'para':
      return `<p style="margin: 0 0 16px">${escapeHtml(b.text)}</p>`;
    case 'box': {
      const [title, when, where] = b.lines.map(escapeHtml);
      return [
        `<div style="margin: 0 0 16px; padding: 16px; background: ${PAPER}; border: 1px solid ${RULE}; border-radius: 4px; font-family: ${SANS}; font-size: 15px; line-height: 1.45">`,
        `<div style="font-weight: 600">${title}</div>`,
        `<div style="margin-top: 6px">${when}</div>`,
        `<div style="margin-top: 6px; color: ${MUTED}">${where}</div>`,
        '</div>',
      ].join('\n');
    }
    case 'note':
      return `<p style="margin: 0 0 16px; padding-left: 14px; border-left: 2px solid ${ACCENT}; color: ${NOTE_INK}">${escapeHtml(b.text).replace(/\r\n|\r|\n/g, '<br>')}</p>`;
    case 'button':
      return `<p style="margin: 0 0 16px"><a href="${escapeHtml(b.url)}" style="display: inline-block; height: 44px; line-height: 44px; padding: 0 20px; border-radius: 4px; background: ${INK}; color: ${PAPER}; font-family: ${SANS}; font-size: 15px; font-weight: 600; text-decoration: none">${escapeHtml(b.label)}</a></p>`;
    case 'footer': {
      const first = `<a href="${escapeHtml(b.url)}" style="color: ${INK}; font-weight: 600">${escapeHtml(b.label)}</a>`;
      const second =
        b.secondaryLabel && b.secondaryUrl
          ? ` · <a href="${escapeHtml(b.secondaryUrl)}" style="color: ${INK}; font-weight: 600">${escapeHtml(b.secondaryLabel)}</a>`
          : '';
      return `<p style="margin: 0; padding-top: 16px; border-top: 1px solid ${RULE}; font-family: ${SANS}; font-size: 14px; color: ${MUTED}">${escapeHtml(b.lead)} ${first}${second}</p>`;
    }
  }
};

/** Renders the subject and blocks into the `{ subject, text, html }` every builder returns. */
export function renderEmail(subject: string, blocks: Block[]): BuiltEmail {
  const html = [
    '<!doctype html>',
    '<html lang="en">',
    `<head><meta charset="utf-8"><title>${escapeHtml(subject)}</title></head>`,
    '<body style="margin: 0; background: #FFFFFF">',
    `<div style="max-width: 504px; margin: 0 auto; padding: 28px 24px; color: ${INK}; font-family: ${SERIF}; font-size: 16px; line-height: 1.6">`,
    ...blocks.map(htmlOf),
    '</div>',
    '</body>',
    '</html>',
  ].join('\n');
  return { subject, text: blocks.map(textOf).join('\n\n'), html };
}
