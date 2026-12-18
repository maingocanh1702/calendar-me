// Pure date and time labels for the booking pages.
// Uses the same en-US h23 Intl.DateTimeFormat options as worker/lib/time.ts with per-zone caching so the timezone
// picker renders ~420 zones with zero repeated formatter allocations and identical strings in every engine.
import { HORIZON_MS, HOST_TIME_ZONE, HOST_TIME_ZONE_LABEL } from '../data/meet';

/** One free slot: the API's strings (`start` is sent back unchanged) and their UTC ms. */
export type Slot = { start: string; end: string; startMs: number; endMs: number };
/** A month-grid cell; null is a blank before the 1st. */
export type Cell = { date: string; day: number; open: boolean } | null;
/** Guest-selectable clock display format. */
export type ClockFormat = '12h' | '24h';

/** localStorage key for the guest's 12h / 24h preference. */
export const CLOCK_KEY = 'meets.clock';

/** Legacy CLDR / IANA zone aliases mapped to their canonical IANA names. */
export const ZONE_ALIASES: Readonly<Record<string, string>> = {
  'Africa/Asmera': 'Africa/Asmara',
  'Africa/Timbuktu': 'Africa/Bamako',
  'America/Buenos_Aires': 'America/Argentina/Buenos_Aires',
  'America/Catamarca': 'America/Argentina/Catamarca',
  'America/Coral_Harbour': 'America/Atikokan',
  'America/Cordoba': 'America/Argentina/Cordoba',
  'America/Fort_Wayne': 'America/Indiana/Indianapolis',
  'America/Godthab': 'America/Nuuk',
  'America/Indianapolis': 'America/Indiana/Indianapolis',
  'America/Jujuy': 'America/Argentina/Jujuy',
  'America/Knox_IN': 'America/Indiana/Knox',
  'America/Louisville': 'America/Kentucky/Louisville',
  'America/Mendoza': 'America/Argentina/Mendoza',
  'America/Montreal': 'America/Toronto',
  'America/Porto_Acre': 'America/Rio_Branco',
  'America/Rosario': 'America/Argentina/Cordoba',
  'America/Santa_Isabel': 'America/Tijuana',
  'America/Shiprock': 'America/Denver',
  'America/Virgin': 'America/Port_of_Spain',
  'Asia/Ashkhabad': 'Asia/Ashgabat',
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Chongqing': 'Asia/Shanghai',
  'Asia/Chungking': 'Asia/Shanghai',
  'Asia/Dacca': 'Asia/Dhaka',
  'Asia/Harbin': 'Asia/Shanghai',
  'Asia/Istanbul': 'Europe/Istanbul',
  'Asia/Kashgar': 'Asia/Urumqi',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'Asia/Macao': 'Asia/Macau',
  'Asia/Rangoon': 'Asia/Yangon',
  'Asia/Saigon': 'Asia/Ho_Chi_Minh',
  'Asia/Tel_Aviv': 'Asia/Jerusalem',
  'Asia/Thimbu': 'Asia/Thimphu',
  'Asia/Ujung_Pandang': 'Asia/Makassar',
  'Asia/Ulan_Bator': 'Asia/Ulaanbaatar',
  'Atlantic/Faeroe': 'Atlantic/Faroe',
  'Australia/ACT': 'Australia/Sydney',
  'Australia/Canberra': 'Australia/Sydney',
  'Australia/LHI': 'Australia/Lord_Howe',
  'Australia/NSW': 'Australia/Sydney',
  'Australia/North': 'Australia/Darwin',
  'Australia/Queensland': 'Australia/Brisbane',
  'Australia/South': 'Australia/Adelaide',
  'Australia/Tasmania': 'Australia/Hobart',
  'Australia/Victoria': 'Australia/Melbourne',
  'Australia/West': 'Australia/Perth',
  'Australia/Yancowinna': 'Australia/Broken_Hill',
  'Canada/Atlantic': 'America/Halifax',
  'Canada/Central': 'America/Winnipeg',
  'Canada/Eastern': 'America/Toronto',
  'Canada/Mountain': 'America/Edmonton',
  'Canada/Newfoundland': 'America/St_Johns',
  'Canada/Pacific': 'America/Vancouver',
  'Europe/Kiev': 'Europe/Kyiv',
  'Europe/Nicosia': 'Asia/Nicosia',
  'Europe/Tiraspol': 'Europe/Chisinau',
  'Pacific/Enderbury': 'Pacific/Kanton',
  'Pacific/Johnston': 'Pacific/Honolulu',
  'Pacific/Ponape': 'Pacific/Pohnpei',
  'Pacific/Samoa': 'Pacific/Pago_Pago',
  'Pacific/Truk': 'Pacific/Chuuk',
  'Pacific/Yap': 'Pacific/Chuuk',
  'US/Alaska': 'America/Anchorage',
  'US/Central': 'America/Chicago',
  'US/Eastern': 'America/New_York',
  'US/Hawaii': 'Pacific/Honolulu',
  'US/Mountain': 'America/Denver',
  'US/Pacific': 'America/Los_Angeles',
};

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
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

const zoneFormatters = new Map<string, Intl.DateTimeFormat>();
const canonicalCache = new Map<string, string>();

/** Cached en-US h23 formatter matching worker/lib/time.ts; throws RangeError for unknown zones without caching them. */
export function cachedFormatter(tz: string): Intl.DateTimeFormat {
  let f = zoneFormatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
    const resolved = f.resolvedOptions().timeZone;
    const existing = zoneFormatters.get(resolved);
    if (existing) {
      zoneFormatters.set(tz, existing);
      return existing;
    }
    zoneFormatters.set(resolved, f);
    zoneFormatters.set(tz, f);
  }
  return f;
}

/** True for a zone id the platform knows (cachedFormatter throws a RangeError for any other). */
export function isZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz) return false;
  try {
    cachedFormatter(tz);
    return true;
  } catch {
    return false;
  }
}

/** Resolves case-insensitive IANA names through Intl and maps legacy aliases to canonical IANA ids. */
export function canonicalZone(tz: string): string {
  const cached = canonicalCache.get(tz);
  if (cached !== undefined) return cached;
  let resolved: string;
  try {
    resolved = cachedFormatter(tz).resolvedOptions().timeZone;
  } catch {
    return tz;
  }
  const cachedResolved = canonicalCache.get(resolved);
  if (cachedResolved !== undefined) return cachedResolved;
  const mapped = Object.hasOwn(ZONE_ALIASES, resolved) ? ZONE_ALIASES[resolved] : resolved;
  const final = mapped !== resolved && isZone(mapped) ? mapped : resolved;
  canonicalCache.set(resolved, final);
  return final;
}

/** The browser's zone (canonicalized), or the host zone when the browser gives none that works. */
export function pickZone(detected: unknown): string {
  if (typeof detected !== 'string') return HOST_TIME_ZONE;
  const trimmed = detected.trim();
  if (!trimmed) return HOST_TIME_ZONE;
  const normalized = canonicalZone(trimmed);
  return isZone(normalized) ? normalized : HOST_TIME_ZONE;
}

/** True for a calendar-valid 'YYYY-MM-DD' date string (rejects rolled dates such as 2026-02-30). */
export function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function wall(ms: number, tz: string) {
  const parts = Object.fromEntries(cachedFormatter(tz).formatToParts(ms).map((p) => [p.type, p.value]));
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  const text = `${date} ${parts.hour}:${parts.minute}`;
  return { text, date, hour: Number(parts.hour), minute: parts.minute };
}

/** 'YYYY-MM-DD' of an instant in `tz`. */
export const guestDate = (ms: number, tz: string) => wall(ms, tz).date;

/** '1:00 PM'. */
export function clock12(ms: number, tz: string): string {
  const { hour, minute } = wall(ms, tz);
  return `${hour % 12 || 12}:${minute} ${hour < 12 ? 'AM' : 'PM'}`;
}

/** '13:00', '09:30' (24-hour, zero-padded). */
export function clock24(ms: number, tz: string): string {
  return wall(ms, tz).text.slice(11, 16);
}

/** Formats `ms` in `tz` using 12-hour ('1:00 PM') or 24-hour ('13:00') notation. */
export function clock(ms: number, tz: string, fmt: ClockFormat = '12h'): string {
  return fmt === '24h' ? clock24(ms, tz) : clock12(ms, tz);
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

/** Formats a start–end range in `tz` using 12h ('2:00–3:00 PM') or 24h ('14:00–15:00'). */
export function timeRange(startMs: number, endMs: number, tz: string, fmt: ClockFormat = '12h'): string {
  return fmt === '24h' ? `${clock24(startMs, tz)}–${clock24(endMs, tz)}` : range12(startMs, endMs, tz);
}

/** Parses a stored clock preference, or null when unrecognized. */
export const parseClockFormat = (raw: unknown): ClockFormat | null => (raw === '12h' || raw === '24h' ? raw : null);

/** Infers a default clock format from an Intl hourCycle ('h23'/'h24' → '24h', else '12h'). */
export const defaultClockFormat = (hourCycle?: string): ClockFormat =>
  hourCycle === 'h23' || hourCycle === 'h24' ? '24h' : '12h';

/** Detects 12h vs 24h from the platform locale's hourCycle. */
export function detectClockFormat(locale?: string): ClockFormat {
  try {
    return defaultClockFormat(new Intl.DateTimeFormat(locale, { hour: 'numeric' }).resolvedOptions().hourCycle);
  } catch {
    return '12h';
  }
}

/** Reads the guest's clock preference from localStorage (falling back to browser hourCycle, then '12h'). */
export function readClockFormat(): ClockFormat {
  try {
    const stored = parseClockFormat(localStorage.getItem(CLOCK_KEY));
    if (stored) return stored;
  } catch {
    // storage unavailable or blocked
  }
  return detectClockFormat();
}

/** Persists the guest's clock preference to localStorage; silently ignores storage errors. */
export function writeClockFormat(fmt: ClockFormat): void {
  try {
    localStorage.setItem(CLOCK_KEY, fmt);
  } catch {
    // storage unavailable or blocked
  }
}

function dateParts(date: string) {
  const [y, m, d] = date.split('-').map(Number);
  return { y, m, d, weekday: (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7 };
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

/** 'GMT+11', 'GMT+5:30', 'GMT-5', 'GMT+0': the offset of `tz` at `ms`. */
export function gmtLabel(tz: string, ms: number): string {
  const at = Math.floor(ms / 60_000) * 60_000;
  const offset = (Date.parse(`${wall(at, tz).text.replace(' ', 'T')}:00Z`) - at) / 60_000;
  const abs = Math.abs(offset);
  const minutes = abs % 60 ? `:${String(abs % 60).padStart(2, '0')}` : '';
  return `GMT${offset < 0 ? '-' : '+'}${Math.floor(abs / 60)}${minutes}`;
}

/** True when `tz` has the same UTC offset as HOST_TIME_ZONE at instant `ms` (DST-safe). */
export function isSameOffsetAsHost(ms: number, tz: string): boolean {
  return gmtLabel(tz, ms) === gmtLabel(HOST_TIME_ZONE, ms);
}

/** Select options: the canonical detected zone first, then the common list (including host zone) without duplicates. */
export function zoneOptions(detected: string, nowMs: number): Array<{ id: string; label: string }> {
  const primary = pickZone(detected);
  const base = COMMON_ZONES.includes(HOST_TIME_ZONE) ? COMMON_ZONES : [HOST_TIME_ZONE, ...COMMON_ZONES];
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const raw of [primary, ...base]) {
    const id = canonicalZone(raw);
    if (seen.has(id) || !isZone(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids.map((id) => ({ id, label: `${id} (${gmtLabel(id, nowMs)})` }));
}

/**
 * Full deduplicated IANA zone list for the searchable timezone picker:
 * detected zone first, then remaining COMMON_ZONES (plus HOST_TIME_ZONE), then remaining runtime-supported zones sorted.
 */
export function allZoneIds(detected: string, supported?: readonly string[]): string[] {
  const primary = pickZone(detected);
  const base = COMMON_ZONES.includes(HOST_TIME_ZONE) ? COMMON_ZONES : [HOST_TIME_ZONE, ...COMMON_ZONES];
  const intl = Intl as unknown as { supportedValuesOf?: (key: 'timeZone') => string[] };
  let runtimeZones: readonly string[];
  if (supported) {
    runtimeZones = supported;
  } else {
    try {
      runtimeZones = typeof intl.supportedValuesOf === 'function' ? intl.supportedValuesOf('timeZone') : COMMON_ZONES;
    } catch {
      runtimeZones = COMMON_ZONES;
    }
  }
  const seen = new Set<string>();
  const ordered: string[] = [];
  const push = (raw: string) => {
    const id = canonicalZone(raw);
    if (seen.has(id) || !isZone(id)) return;
    seen.add(id);
    ordered.push(id);
  };
  push(primary);
  for (const z of base) push(z);
  const rest: string[] = [];
  for (const raw of runtimeZones) {
    const id = canonicalZone(raw);
    if (seen.has(id) || !isZone(id)) continue;
    seen.add(id);
    rest.push(id);
  }
  rest.sort((a, b) => a.localeCompare(b));
  return [...ordered, ...rest];
}

/** GET /api/slots query: host dates of now and of now + HORIZON_MS. */
export function slotsQuery(type: number, nowMs: number): string {
  const host = (ms: number) => guestDate(ms, HOST_TIME_ZONE);
  return new URLSearchParams({ type: String(type), from: host(nowMs), to: host(nowMs + HORIZON_MS) }).toString();
}

/** GET /api/slots query for a private invite link: invite code + horizon host date range. */
export function inviteSlotsQuery(code: string, nowMs: number): string {
  const host = (ms: number) => guestDate(ms, HOST_TIME_ZONE);
  return new URLSearchParams({ invite: code, from: host(nowMs), to: host(nowMs + HORIZON_MS) }).toString();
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

/** 'YYYY-MM-DD' + n days, UTC calendar math (no DST effects). */
export function addDays(date: string, n: number): string {
  const { y, m, d } = dateParts(date);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** Monday of the week that contains `date`. */
export function weekStart(date: string): string {
  return addDays(date, -dateParts(date).weekday);
}

/** Page start dates (Mondays): from weekStart(today) through the week that contains `last`, every 7 × weeksPerPage days. */
export function rollingPages(today: string, last: string, weeksPerPage: 1 | 2): string[] {
  const first = weekStart(today);
  const stepDays = 7 * weeksPerPage;
  const pages: string[] = [first];
  let next = addDays(first, stepDays);
  while (next <= last) {
    pages.push(next);
    next = addDays(next, stepDays);
  }
  return pages;
}

/** 7 × weeks cells from `start` (a Monday); never null; open when `open.has(date)`. */
export function rollingGrid(
  start: string,
  weeks: number,
  open: { has(date: string): boolean },
): Array<Exclude<Cell, null>> {
  const count = Math.max(0, Math.floor(weeks)) * 7;
  const cells: Array<Exclude<Cell, null>> = [];
  for (let i = 0; i < count; i++) {
    const date = addDays(start, i);
    cells.push({ date, day: Number(date.slice(8, 10)), open: open.has(date) });
  }
  return cells;
}

/** 'Dec 14 – 27', 'Dec 28 – Jan 10' (visible title for rolling pages). */
export function rangeTitle(start: string, end: string): string {
  const a = dateParts(start);
  const b = dateParts(end);
  const mA = MONTHS[a.m - 1].slice(0, 3);
  const mB = MONTHS[b.m - 1].slice(0, 3);
  return a.y === b.y && a.m === b.m ? `${mA} ${a.d} – ${b.d}` : `${mA} ${a.d} – ${mB} ${b.d}`;
}

/** 'December 14 to 27, 2026', 'December 28, 2026 to January 10, 2027' (aria-live text). */
export function rangeLabel(start: string, end: string): string {
  const a = dateParts(start);
  const b = dateParts(end);
  const mA = MONTHS[a.m - 1];
  const mB = MONTHS[b.m - 1];
  if (a.y === b.y && a.m === b.m) return `${mA} ${a.d} to ${b.d}, ${a.y}`;
  if (a.y === b.y) return `${mA} ${a.d} to ${mB} ${b.d}, ${b.y}`;
  return `${mA} ${a.d}, ${a.y} to ${mB} ${b.d}, ${b.y}`;
}

/** Index of the last page whose start ≤ date, clamped to [0, pages.length - 1]. */
export function pageOf(date: string, pages: readonly string[]): number {
  for (let i = pages.length - 1; i >= 0; i--) {
    if (pages[i] <= date) return i;
  }
  return 0;
}

/** 'JAN' for the first day of a month, otherwise null. */
export function monthMarker(date: string): string | null {
  const { m, d } = dateParts(date);
  return d === 1 ? MONTHS[m - 1].slice(0, 3).toUpperCase() : null;
}

/** 'Tue, Dec 22 · 2:00–3:00 PM' or 'Tue, Dec 22 · 14:00–15:00'. */
export const whenLine = (startMs: number, endMs: number, tz: string, fmt: ClockFormat = '12h') =>
  `${shortDate(guestDate(startMs, tz))} · ${timeRange(startMs, endMs, tz, fmt)}`;

/** The lines that describe a picked slot, per screen (hides host sublabel when guest offset matches host offset). */
export function slotSummary(slot: Slot, tz: string, callName: string, fmt: ClockFormat = '12h') {
  const zone = pickZone(tz);
  const date = shortDate(guestDate(slot.startMs, zone));
  const place = city(zone);
  const sameOffset = isSameOffsetAsHost(slot.startMs, zone);
  const guestRange = timeRange(slot.startMs, slot.endMs, zone, fmt);
  return {
    when: whenLine(slot.startMs, slot.endMs, zone, fmt),
    hostTime: sameOffset ? '' : `${timeRange(slot.startMs, slot.endMs, HOST_TIME_ZONE, fmt)} ${HOST_TIME_ZONE_LABEL}`,
    mobileTitle: `${callName} · ${date}`,
    mobileTimes: sameOffset
      ? `${guestRange} ${place}`
      : `${guestRange} ${place} · ${clock(slot.startMs, HOST_TIME_ZONE, fmt)} ${HOST_TIME_ZONE_LABEL}`,
    bar: `${date} · ${clock(slot.startMs, zone, fmt)} ${place} time`,
  };
}
