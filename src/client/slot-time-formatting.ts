// Pure date and time labels for the booking pages.
// Every wall time comes from formatInZone (lib/time.ts), so the browser reads a zone exactly as the Worker does and
// the strings are the same in every engine (no locale-dependent Intl output).
import { HORIZON_MS, HOST_TIME_ZONE, HOST_TIME_ZONE_LABEL } from '../data/meet';
import { formatInZone } from '../worker/lib/time';

/** One free slot: the API's strings (`start` is sent back unchanged) and their UTC ms. */
export type Slot = { start: string; end: string; startMs: number; endMs: number };
/** A month-grid cell; null is a blank before the 1st. */
export type Cell = { date: string; day: number; open: boolean } | null;

/** Common IANA zones offered besides the detected one, west to east. */
export const COMMON_ZONES = [
  'America/Los_Angeles',
  'America/Denver',
  'America/Chicago',
  'America/New_York',
  'America/Sao_Paulo',
  'UTC',
  'Europe/London',
  'Europe/Paris',
  'Africa/Lagos',
  'Africa/Cairo',
  'Africa/Nairobi',
  'Asia/Dubai',
  'Asia/Kolkata',
  'Asia/Bangkok',
  'Asia/Ho_Chi_Minh',
  'Asia/Singapore',
  'Asia/Tokyo',
  'Australia/Sydney',
  'Pacific/Auckland',
];

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']; // the grid starts on Monday

/** True for a zone id the platform knows (formatInZone throws a RangeError for any other). */
export function isZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz) return false;
  try {
    formatInZone(0, tz);
    return true;
  } catch {
    return false;
  }
}

/** The browser's zone, or the host zone when the browser gives none that works (copy.md). */
export const pickZone = (detected: unknown): string => (isZone(detected) ? detected : HOST_TIME_ZONE);

function wall(ms: number, tz: string) {
  const text = formatInZone(ms, tz); // 'YYYY-MM-DD HH:mm', 24 h
  return { text, date: text.slice(0, 10), hour: Number(text.slice(11, 13)), minute: text.slice(14, 16) };
}

/** 'YYYY-MM-DD' of an instant in `tz`. */
export const guestDate = (ms: number, tz: string) => wall(ms, tz).date;

/** '1:00 PM'. */
export function clock12(ms: number, tz: string): string {
  const { hour, minute } = wall(ms, tz);
  return `${hour % 12 || 12}:${minute} ${hour < 12 ? 'AM' : 'PM'}`;
}

/** Host time in the time list, 24 h without a leading zero: '9:00'. */
export function hostClock(ms: number): string {
  const { hour, minute } = wall(ms, HOST_TIME_ZONE);
  return `${hour}:${minute}`;
}

/** '2:00–3:00 PM'; both periods when they differ: '11:30 AM–12:30 PM'. */
export function range12(startMs: number, endMs: number, tz: string): string {
  const from = clock12(startMs, tz);
  const to = clock12(endMs, tz);
  return from.slice(-2) === to.slice(-2) ? `${from.slice(0, -3)}–${to}` : `${from}–${to}`;
}

function dateParts(date: string) {
  const [y, m, d] = date.split('-').map(Number);
  return { y, m, d, weekday: (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7 }; // 0 = Monday
}

/** 'Tuesday, December 22': day title and day button label. */
export function longDate(date: string): string {
  const p = dateParts(date);
  return `${WEEKDAYS[p.weekday]}, ${MONTHS[p.m - 1]} ${p.d}`;
}

/** 'Tue, Dec 22'. */
export function shortDate(date: string): string {
  const p = dateParts(date);
  return `${WEEKDAYS[p.weekday].slice(0, 3)}, ${MONTHS[p.m - 1].slice(0, 3)} ${p.d}`;
}

/** 'December 2026' for '2026-12'. */
export function monthTitle(month: string): string {
  const p = dateParts(`${month}-01`);
  return `${MONTHS[p.m - 1]} ${p.y}`;
}

/** 'Australia/Sydney' → 'Sydney', 'America/Argentina/Buenos_Aires' → 'Buenos Aires'. */
export const city = (tz: string) => tz.slice(tz.lastIndexOf('/') + 1).replace(/_/g, ' ');

/** 'GMT+11', 'GMT+5:30', 'GMT-5', 'GMT+0': the offset of `tz` at `ms` (design 02 select labels). */
export function gmtLabel(tz: string, ms: number): string {
  const at = Math.floor(ms / 60_000) * 60_000; // formatInZone shows whole minutes
  const offset = (Date.parse(`${wall(at, tz).text.replace(' ', 'T')}:00Z`) - at) / 60_000;
  const abs = Math.abs(offset);
  const minutes = abs % 60 ? `:${String(abs % 60).padStart(2, '0')}` : '';
  return `GMT${offset < 0 ? '-' : '+'}${Math.floor(abs / 60)}${minutes}`;
}

/** Select options: the detected zone first, then the common list (including the host zone) without duplicates. */
export function zoneOptions(detected: string, nowMs: number): Array<{ id: string; label: string }> {
  const base = COMMON_ZONES.includes(HOST_TIME_ZONE) ? COMMON_ZONES : [HOST_TIME_ZONE, ...COMMON_ZONES];
  return [detected, ...base.filter((z) => z !== detected)].map((id) => ({ id, label: `${id} (${gmtLabel(id, nowMs)})` }));
}

/** GET /api/slots query: host dates of now and of now + HORIZON_MS (30 days apart, within MAX_RANGE_DAYS). */
export function slotsQuery(type: number, nowMs: number): string {
  const host = (ms: number) => guestDate(ms, HOST_TIME_ZONE);
  return new URLSearchParams({ type: String(type), from: host(nowMs), to: host(nowMs + HORIZON_MS) }).toString();
}

/** The slots of a GET /api/slots answer, or null when it has no slot list; entries that do not parse are dropped. */
export function parseSlots(data: unknown): Slot[] | null {
  const list: unknown = data && typeof data === 'object' ? (data as { slots?: unknown }).slots : undefined;
  if (!Array.isArray(list)) return null;
  return list.flatMap((item: unknown) => {
    const { start, end } = (item && typeof item === 'object' ? item : {}) as { start?: unknown; end?: unknown };
    if (typeof start !== 'string' || typeof end !== 'string') return [];
    const startMs = Date.parse(start);
    const endMs = Date.parse(end);
    return startMs < endMs ? [{ start, end, startMs, endMs }] : [];
  });
}

/** Slots by guest-zone date, in time order (the API sorts by start). */
export function byGuestDate(slots: Slot[], tz: string): Map<string, Slot[]> {
  const days = new Map<string, Slot[]>();
  for (const slot of slots) {
    const date = guestDate(slot.startMs, tz);
    const list = days.get(date);
    if (list) list.push(slot);
    else days.set(date, [slot]);
  }
  return days;
}

/** Month grid of 'YYYY-MM', Monday first: blanks, then every date, open when it has a slot. */
export function monthGrid(month: string, open: { has(date: string): boolean }): Cell[] {
  const { y, m, weekday } = dateParts(`${month}-01`);
  const length = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const cells: Cell[] = Array.from({ length: weekday }, () => null);
  for (let day = 1; day <= length; day++) {
    const date = `${month}-${String(day).padStart(2, '0')}`;
    cells.push({ date, day, open: open.has(date) });
  }
  return cells;
}

/** The months the booking horizon touches in `tz`: month navigation stays between them. */
export const horizonMonths = (nowMs: number, tz: string) => ({
  first: guestDate(nowMs, tz).slice(0, 7),
  last: guestDate(nowMs + HORIZON_MS, tz).slice(0, 7),
});

/** 'YYYY-MM' moved by `delta` months. */
export function addMonth(month: string, delta: number): string {
  const { y, m } = dateParts(`${month}-01`);
  return new Date(Date.UTC(y, m - 1 + delta, 1)).toISOString().slice(0, 7);
}

/** 'Tue, Dec 22 · 2:00–3:00 PM' (step 2 summary, /done). */
export const whenLine = (startMs: number, endMs: number, tz: string) =>
  `${shortDate(guestDate(startMs, tz))} · ${range12(startMs, endMs, tz)}`;

/** The lines that describe a picked slot, per screen. */
export function slotSummary(slot: Slot, tz: string, callName: string) {
  const date = shortDate(guestDate(slot.startMs, tz));
  const place = city(tz);
  return {
    when: whenLine(slot.startMs, slot.endMs, tz),
    hostTime: `${range12(slot.startMs, slot.endMs, HOST_TIME_ZONE)} ${HOST_TIME_ZONE_LABEL}`,
    mobileTitle: `${callName} · ${date}`,
    mobileTimes: `${range12(slot.startMs, slot.endMs, tz)} ${place} · ${clock12(slot.startMs, HOST_TIME_ZONE)} ${HOST_TIME_ZONE_LABEL}`,
    bar: `${date} · ${clock12(slot.startMs, tz)} ${place} time`,
  };
}
