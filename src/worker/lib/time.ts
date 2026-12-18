// Zone helpers: platform Intl only, no external time zone library and no hardcoded offset literal.
// Isomorphic on purpose (Worker, browser, Node): shared by the UI, slot engine, and emails.
import { HOST_TIME_ZONE } from '../../data/meet';

export const MINUTE_MS = 60_000;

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
