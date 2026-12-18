// Client-side RFC 5545 tentative .ics generator for /done.
// Pure functions, zero dependencies, CRLF line endings, TEXT escaping, and 75-octet UTF-8 line folding.
import { HOST } from '../data/meet';

const encoder = new TextEncoder();
const MAX_LINE_OCTETS = 75;
const UNSAFE_CTRL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

export interface TentativeIcsInput {
  callName: string;
  startMs: number;
  endMs: number;
  nowMs?: number;
  hostName?: string;
  uid?: string;
  description?: string;
}

const uidDomain = (() => {
  try {
    return new URL(HOST.siteUrl).hostname || 'example.com';
  } catch {
    return 'example.com';
  }
})();

/** Formats a UTC timestamp in unix ms as RFC 5545 DATE-TIME Form #2 (`YYYYMMDDTHHMMSSZ`). */
export function formatIcsUtc(ms: number): string {
  if (!Number.isFinite(ms)) throw new RangeError('Invalid timestamp');
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`
  );
}

/** Escapes an RFC 5545 TEXT value (backslash, semicolon, comma, and line breaks) and strips unsafe control chars. */
export function escapeIcsText(value: string): string {
  return value
    .replace(UNSAFE_CTRL, '')
    .replace(/\\/g, '\\\\')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,');
}

/** Folds one RFC 5545 content line so every physical line is at most 75 UTF-8 octets without splitting code points. */
export function foldIcsLine(line: string): string {
  if (encoder.encode(line).length <= MAX_LINE_OCTETS) return line;
  const parts: string[] = [];
  let current = '';
  let currentBytes = 0;
  let limit = MAX_LINE_OCTETS;
  for (const ch of line) {
    const chBytes = encoder.encode(ch).length;
    if (currentBytes + chBytes > limit && current.length > 0) {
      parts.push(current);
      current = ch;
      currentBytes = chBytes;
      limit = MAX_LINE_OCTETS - 1;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) parts.push(current);
  return parts.join('\r\n ');
}

function safeUid(raw: string | undefined, startMs: number, endMs: number): string {
  const cleaned = (raw ?? '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 64);
  const local = cleaned || `tentative-${startMs}-${endMs}`;
  return `${local}@${uidDomain}`;
}

/** Builds a complete RFC 5545 VCALENDAR string with STATUS:TENTATIVE for a pending booking request. */
export function buildTentativeIcs(input: TentativeIcsInput): string {
  if (!Number.isFinite(input.startMs) || !Number.isFinite(input.endMs) || input.endMs <= input.startMs) {
    throw new RangeError('Invalid start/end timestamps');
  }
  const nowMs = input.nowMs ?? Date.now();
  const hostName = input.hostName ?? HOST.name;
  const summary = `Tentative: ${input.callName} with ${hostName}`;
  const description =
    input.description ??
    `Tentative hold while waiting for approval from ${hostName}. Once approved, a Google Calendar invite with the Meet link will follow.`;

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    `PRODID:-//${escapeIcsText(hostName)}//Book a Call//EN`,
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${safeUid(input.uid, input.startMs, input.endMs)}`,
    `DTSTAMP:${formatIcsUtc(nowMs)}`,
    `DTSTART:${formatIcsUtc(input.startMs)}`,
    `DTEND:${formatIcsUtc(input.endMs)}`,
    'STATUS:TENTATIVE',
    'TRANSP:OPAQUE',
    `SUMMARY:${escapeIcsText(summary)}`,
    `DESCRIPTION:${escapeIcsText(description)}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  return `${lines.map(foldIcsLine).join('\r\n')}\r\n`;
}

/** Suggests a clean ASCII filename like `tentative-call-2026-12-22.ics`. */
export function tentativeIcsFilename(startMs: number): string {
  if (!Number.isFinite(startMs)) return 'tentative-call.ics';
  const d = new Date(startMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `tentative-call-${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}.ics`;
}
