// Zone helpers: platform Intl only, no external time zone library and no hardcoded offset literal.
// Isomorphic on purpose (Worker, browser, Node): shared by the UI, slot engine, and emails.
import { HOST_TIME_ZONE } from '../../data/meet';

export const MINUTE_MS = 60_000;
export const DAY_MS = 24 * 60 * MINUTE_MS;

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** True only for a real calendar date 'YYYY-MM-DD' (rejects '2027-02-30', '2027-1-05', ''). */
export function isRealDate(date: string): boolean {
  if (!ISO_DATE_RE.test(date)) return false;
  const ms = Date.parse(`${date}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === date;
}

const clocks = new Map<string, Intl.DateTimeFormat>();

const wallClock = (tz: string) => {
  let clock = clocks.get(tz);
  if (!clock) {
    clock = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23', // midnight is 00, never 24
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
    clocks.set(tz, clock);
  }
  return clock;
};

const wallParts = (clock: Intl.DateTimeFormat, ms: number) =>
  Object.fromEntries(clock.formatToParts(ms).map((p) => [p.type, p.value]));

const offsetMsAt = (clock: Intl.DateTimeFormat, ms: number) => {
  const p = wallParts(clock, ms);
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - ms;
};

/** Wall time of `ms` in IANA zone `tz` as 'YYYY-MM-DD HH:mm' (24 h). Throws RangeError for an unknown zone. */
export function formatInZone(ms: number, tz: string): string {
  const p = wallParts(wallClock(tz), ms);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

/**
 * UTC ms of wall time `minuteOfDay` minutes after 00:00 on date `date` ('YYYY-MM-DD') in `timeZone`
 * (defaults to `HOST_TIME_ZONE`). Two-pass offset lookup handles both fixed-offset and DST time zones.
 */
export function hostTimeToMs(date: string, minuteOfDay: number, timeZone = HOST_TIME_ZONE): number {
  const clock = wallClock(timeZone);
  const wall = Date.parse(`${date}T00:00:00Z`) + minuteOfDay * MINUTE_MS;
  const first = wall - offsetMsAt(clock, wall);
  return wall - offsetMsAt(clock, first);
}

/** `'GMT+11'`, `'GMT+5:30'`, `'GMT-5'`, `'GMT+0'`: the offset of IANA zone `tz` at instant `ms`. */
export function zoneGmtLabel(tz: string, ms: number): string {
  const at = Math.floor(ms / MINUTE_MS) * MINUTE_MS;
  const offsetMin = Math.round(offsetMsAt(wallClock(tz), at) / MINUTE_MS);
  const abs = Math.abs(offsetMin);
  const minutes = abs % 60 ? `:${String(abs % 60).padStart(2, '0')}` : '';
  return `GMT${offsetMin < 0 ? '-' : '+'}${Math.floor(abs / 60)}${minutes}`;
}
