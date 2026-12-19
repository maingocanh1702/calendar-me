// Pure host busy-time rules (DD-45, Phase 6): date-token resolver, 1-line `/busy` parser,
// RFC 5545 RRULE builders for presets & custom weekdays, DST-safe occurrence expander, and formatters.
// Leaf module: zero I/O, zero network, all wall-clock conversions anchored to HOST_TIME_ZONE via hostTimeToMs().
import { HOST_TIME_ZONE, HOST_TIME_ZONE_LABEL, OPEN_END_MIN, OPEN_START_MIN, START_STEP_MIN } from '../../data/meet';
import { clean } from './security';
import { DAY_MS, formatInZone, hostTimeToMs, isRealDate, MINUTE_MS } from './time';

export const BUSY_TITLE_MAX = 120;
export const BUSY_DEFAULT_TITLE = 'Busy';
export const BUSY_DRAFT_TTL_MS = 30 * MINUTE_MS;
export const BUSY_MAX_DAILY_COUNT = 60;
export const BUSY_MAX_WEEKS = 26;
export const BUSY_MAX_UNTIL_DAYS = 180;
export const BUSY_WEEKDAY_CODES = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'] as const;
export const BUSY_WEEKDAY_LABELS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;

export type BusyWeekdayCode = (typeof BUSY_WEEKDAY_CODES)[number];
export type BusyRecurrencePreset = 'once' | 'd3' | 'd5' | 'd7' | 'wd4' | 'wd0' | 'wk4' | 'wk0';
export type BusyCustomWeeks = 0 | 4 | 8;

const WEEKDAYS_MASK = 0b0011111; // MO..FR

const WEEKDAY_TOKEN_TO_BIT = new Map<string, number>([
  ['mo', 0],
  ['mon', 0],
  ['monday', 0],
  ['tu', 1],
  ['tue', 1],
  ['tues', 1],
  ['tuesday', 1],
  ['we', 2],
  ['wed', 2],
  ['wednesday', 2],
  ['th', 3],
  ['thu', 3],
  ['thur', 3],
  ['thurs', 3],
  ['thursday', 3],
  ['fr', 4],
  ['fri', 4],
  ['friday', 4],
  ['sa', 5],
  ['sat', 5],
  ['saturday', 5],
  ['su', 6],
  ['sun', 6],
  ['sunday', 6],
]);

const CODE_TO_BIT = new Map<string, number>([
  ['MO', 0],
  ['TU', 1],
  ['WE', 2],
  ['TH', 3],
  ['FR', 4],
  ['SA', 5],
  ['SU', 6],
]);

const TIME_RANGE_RE = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/;
const REPEAT_COUNT_RE = /^x(\d+)([dw])?$/i;
const RRULE_UNTIL_UTC_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/i;
const RRULE_UNTIL_DATE_RE = /^(\d{4})(\d{2})(\d{2})$/;

const zoneClockCache = new Map<string, Intl.DateTimeFormat>();
const dayLabelFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: HOST_TIME_ZONE,
  weekday: 'short',
  day: 'numeric',
  month: 'short',
});

function zoneClock(timeZone: string): Intl.DateTimeFormat {
  let fmt = zoneClockCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
    zoneClockCache.set(timeZone, fmt);
  }
  return fmt;
}

/**
 * Converts wall time (`date` 'YYYY-MM-DD' + `minuteOfDay`) in `timeZone` to UTC unix ms.
 * Uses `hostTimeToMs` directly for `HOST_TIME_ZONE` and a two-pass Intl offset lookup for arbitrary
 * DST-observing zones so recurring expansions stay DST-safe across spring-forward and fall-back.
 */
export function zoneTimeToMs(date: string, minuteOfDay: number, timeZone: string = HOST_TIME_ZONE): number {
  if (timeZone === HOST_TIME_ZONE) return hostTimeToMs(date, minuteOfDay);
  const wall = Date.parse(`${date}T00:00:00Z`) + minuteOfDay * MINUTE_MS;
  const clock = zoneClock(timeZone);
  const offsetAt = (ms: number) => {
    const p = Object.fromEntries(clock.formatToParts(ms).map((part) => [part.type, part.value]));
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - ms;
  };
  const first = wall - offsetAt(wall);
  return wall - offsetAt(first);
}

/** Adds `days` calendar days to a real 'YYYY-MM-DD' date using pure UTC calendar math (DST-free). */
export function addCalendarDays(date: string, days: number): string {
  if (!isRealDate(date) || !Number.isInteger(days)) {
    throw new RangeError('addCalendarDays requires a real YYYY-MM-DD date and integer days');
  }
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Whole calendar days from `fromDate` to `toDate` (positive when `toDate > fromDate`). */
export function calendarDaysDiff(fromDate: string, toDate: string): number {
  return Math.round((Date.parse(`${toDate}T00:00:00Z`) - Date.parse(`${fromDate}T00:00:00Z`)) / DAY_MS);
}

/** ISO weekday of a real 'YYYY-MM-DD' date: 1 = Monday … 7 = Sunday. */
export function isoWeekdayOf(date: string): 1 | 2 | 3 | 4 | 5 | 6 | 7 {
  if (!isRealDate(date)) throw new RangeError('isoWeekdayOf requires a real YYYY-MM-DD date');
  const dow = new Date(Date.parse(`${date}T00:00:00Z`)).getUTCDay();
  return (dow === 0 ? 7 : dow) as 1 | 2 | 3 | 4 | 5 | 6 | 7;
}

/**
 * Resolves a date token (`today`, `tomorrow`, `tmr`, or real `YYYY-MM-DD`) relative to `today` (host date).
 * Shared across PR 1 `/busy` and PR 2 `/off`, `/clear`, `/hours`, `/troubleshoot`.
 */
export function resolveDateToken(token: string, today: string): string | null {
  if (!isRealDate(today)) return null;
  const trimmed = token.trim();
  const lower = trimmed.toLowerCase();
  if (lower === 'today') return today;
  if (lower === 'tomorrow' || lower === 'tmr') return addCalendarDays(today, 1);
  return isRealDate(trimmed) ? trimmed : null;
}

/** Formats minutes after midnight (0..1440) as 'HH:MM' ('24:00' allowed for end of day). */
export function formatBusyMinutes(totalMin: number): string {
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/** Formats a UTC instant in RFC 5545 `UNTIL` format (`YYYYMMDDTHHMMSSZ`). */
export function formatRruleUntilUtc(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

/** Cleans and validates an optional host busy title (≤ 120 chars, default 'Busy'). */
export function cleanBusyTitle(raw: string | undefined): { ok: true; title: string } | { ok: false; message: string } {
  const cleaned = raw ? clean(raw).replace(/\s+/g, ' ').trim() : '';
  if (cleaned.length > BUSY_TITLE_MAX) {
    return { ok: false, message: `Task name must be at most ${BUSY_TITLE_MAX} characters.` };
  }
  return { ok: true, title: cleaned || BUSY_DEFAULT_TITLE };
}

function firstMatchingDateOnOrAfter(startDate: string, mask: number): string {
  for (let offset = 0; offset < 7; offset++) {
    const candidate = addCalendarDays(startDate, offset);
    if ((mask & (1 << (isoWeekdayOf(candidate) - 1))) !== 0) return candidate;
  }
  throw new RangeError('weekday mask must be non-empty');
}

function lastMatchingDateOnOrBefore(endDate: string, mask: number): string {
  for (let offset = 0; offset < 7; offset++) {
    const candidate = addCalendarDays(endDate, -offset);
    if ((mask & (1 << (isoWeekdayOf(candidate) - 1))) !== 0) return candidate;
  }
  throw new RangeError('weekday mask must be non-empty');
}

function codesFromMask(mask: number): BusyWeekdayCode[] {
  return BUSY_WEEKDAY_CODES.filter((_, idx) => (mask & (1 << idx)) !== 0);
}

function labelsFromMask(mask: number): string[] {
  return BUSY_WEEKDAY_LABELS.filter((_, idx) => (mask & (1 << idx)) !== 0);
}

function formatDayShort(ms: number): string {
  const p = Object.fromEntries(dayLabelFormatter.formatToParts(ms).map((part) => [part.type, part.value]));
  return `${p.weekday} ${p.day} ${p.month}`;
}

function parseWeekdayList(token: string): number | null {
  const parts = token.split(',');
  if (parts.length === 0) return null;
  let mask = 0;
  for (const part of parts) {
    const key = part.trim().toLowerCase();
    const bit = key ? WEEKDAY_TOKEN_TO_BIT.get(key) : undefined;
    if (bit === undefined) return null;
    mask |= 1 << bit;
  }
  return mask > 0 ? mask : null;
}

function parseTimeSpec(token: string): { ok: true; startMin: number; endMin: number } | { ok: false; message: string } {
  if (token.toLowerCase() === 'all') {
    return { ok: true, startMin: OPEN_START_MIN, endMin: OPEN_END_MIN };
  }
  const m = TIME_RANGE_RE.exec(token);
  if (!m) {
    return {
      ok: false,
      message: 'Use HH:MM-HH:MM (e.g. 14:00-16:00) or "all" for full open hours.',
    };
  }
  const startH = Number(m[1]);
  const startM = Number(m[2]);
  const endH = Number(m[3]);
  const endM = Number(m[4]);
  const validStart = startH >= 0 && startH <= 23 && startM >= 0 && startM <= 59;
  const validEnd = (endH >= 0 && endH <= 23 && endM >= 0 && endM <= 59) || (endH === 24 && endM === 0);
  if (!validStart || !validEnd) {
    return { ok: false, message: 'Times must be within 00:00..24:00.' };
  }
  const startMin = startH * 60 + startM;
  const endMin = endH * 60 + endM;
  if (startMin >= endMin) {
    return { ok: false, message: 'End time must be after start time (e.g. 14:00-16:00).' };
  }
  return { ok: true, startMin, endMin };
}

function popToken(input: string): [string, string] | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const m = /^(\S+)(?:\s+([\s\S]+))?$/.exec(trimmed);
  if (!m) return null;
  return [m[1], m[2]?.trim() ?? ''];
}

export interface BuiltRecurrence {
  hostDate: string;
  startUtc: number;
  endUtc: number;
  rule: string | null;
  label: string | null;
  endUtcSeries: number | null;
  adjustedDate: boolean;
}

/** Builds a Google Calendar RRULE + series bounds for the interactive `/busy` Repeat presets. */
export function buildBusyRecurrence(
  preset: BusyRecurrencePreset,
  hostDate: string,
  startMin: number,
  endMin: number,
): BuiltRecurrence {
  if (!isRealDate(hostDate) || !Number.isInteger(startMin) || !Number.isInteger(endMin) || startMin < 0 || endMin > 1440 || endMin <= startMin) {
    throw new RangeError('buildBusyRecurrence: invalid hostDate or minute bounds');
  }
  const baseStart = hostTimeToMs(hostDate, startMin);
  const baseEnd = hostTimeToMs(hostDate, endMin);

  if (preset === 'once') {
    return { hostDate, startUtc: baseStart, endUtc: baseEnd, rule: null, label: null, endUtcSeries: baseEnd, adjustedDate: false };
  }
  if (preset === 'd3' || preset === 'd5' || preset === 'd7') {
    const count = Number(preset.slice(1));
    const lastDate = addCalendarDays(hostDate, count - 1);
    return {
      hostDate,
      startUtc: baseStart,
      endUtc: baseEnd,
      rule: `FREQ=DAILY;COUNT=${count}`,
      label: `Daily · ${count} days`,
      endUtcSeries: hostTimeToMs(lastDate, endMin),
      adjustedDate: false,
    };
  }
  if (preset === 'wd4' || preset === 'wd0') {
    const effectiveDate = firstMatchingDateOnOrAfter(hostDate, WEEKDAYS_MASK);
    const startUtc = hostTimeToMs(effectiveDate, startMin);
    const endUtc = hostTimeToMs(effectiveDate, endMin);
    const adjustedDate = effectiveDate !== hostDate;
    if (preset === 'wd0') {
      return {
        hostDate: effectiveDate,
        startUtc,
        endUtc,
        rule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR',
        label: 'Weekdays · ongoing',
        endUtcSeries: null,
        adjustedDate,
      };
    }
    const untilBound = addCalendarDays(effectiveDate, 4 * 7 - 1);
    const lastMatch = lastMatchingDateOnOrBefore(untilBound, WEEKDAYS_MASK);
    const untilUtc = hostTimeToMs(addCalendarDays(lastMatch, 1), 0) - 1000;
    return {
      hostDate: effectiveDate,
      startUtc,
      endUtc,
      rule: `FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;UNTIL=${formatRruleUntilUtc(untilUtc)}`,
      label: 'Weekdays · 4 weeks',
      endUtcSeries: hostTimeToMs(lastMatch, endMin),
      adjustedDate,
    };
  }
  // wk4 | wk0
  const bit = isoWeekdayOf(hostDate) - 1;
  const code = BUSY_WEEKDAY_CODES[bit];
  const dayLabel = BUSY_WEEKDAY_LABELS[bit];
  if (preset === 'wk0') {
    return {
      hostDate,
      startUtc: baseStart,
      endUtc: baseEnd,
      rule: `FREQ=WEEKLY;BYDAY=${code}`,
      label: `Weekly (${dayLabel}) · ongoing`,
      endUtcSeries: null,
      adjustedDate: false,
    };
  }
  const lastMatch = addCalendarDays(hostDate, 3 * 7);
  const untilUtc = hostTimeToMs(addCalendarDays(lastMatch, 1), 0) - 1000;
  return {
    hostDate,
    startUtc: baseStart,
    endUtc: baseEnd,
    rule: `FREQ=WEEKLY;BYDAY=${code};UNTIL=${formatRruleUntilUtc(untilUtc)}`,
    label: `Weekly (${dayLabel}) · 4 weeks`,
    endUtcSeries: hostTimeToMs(lastMatch, endMin),
    adjustedDate: false,
  };
}

/** Builds a Google Calendar RRULE + series bounds from the interactive Custom days bitmask (1..127) and weeks (0|4|8). */
export function buildCustomWeeklyRecurrence(
  mask: number,
  weeks: BusyCustomWeeks,
  hostDate: string,
  startMin: number,
  endMin: number,
): BuiltRecurrence {
  if (!Number.isInteger(mask) || mask < 1 || mask > 127) {
    throw new RangeError('custom days mask must be an integer between 1 and 127');
  }
  if (weeks !== 0 && weeks !== 4 && weeks !== 8) {
    throw new RangeError('custom weeks must be 0, 4, or 8');
  }
  if (!isRealDate(hostDate) || !Number.isInteger(startMin) || !Number.isInteger(endMin) || startMin < 0 || endMin > 1440 || endMin <= startMin) {
    throw new RangeError('buildCustomWeeklyRecurrence: invalid hostDate or minute bounds');
  }
  const effectiveDate = firstMatchingDateOnOrAfter(hostDate, mask);
  const startUtc = hostTimeToMs(effectiveDate, startMin);
  const endUtc = hostTimeToMs(effectiveDate, endMin);
  const adjustedDate = effectiveDate !== hostDate;
  const codes = codesFromMask(mask).join(',');
  const dayNames = mask === WEEKDAYS_MASK ? 'Weekdays' : labelsFromMask(mask).join(', ');
  if (weeks === 0) {
    return {
      hostDate: effectiveDate,
      startUtc,
      endUtc,
      rule: `FREQ=WEEKLY;BYDAY=${codes}`,
      label: mask === WEEKDAYS_MASK ? 'Weekdays · ongoing' : `Weekly (${dayNames}) · ongoing`,
      endUtcSeries: null,
      adjustedDate,
    };
  }
  const untilBound = addCalendarDays(effectiveDate, weeks * 7 - 1);
  const lastMatch = lastMatchingDateOnOrBefore(untilBound, mask);
  const untilUtc = hostTimeToMs(addCalendarDays(lastMatch, 1), 0) - 1000;
  return {
    hostDate: effectiveDate,
    startUtc,
    endUtc,
    rule: `FREQ=WEEKLY;BYDAY=${codes};UNTIL=${formatRruleUntilUtc(untilUtc)}`,
    label: mask === WEEKDAYS_MASK ? `Weekdays · ${weeks} weeks` : `Weekly (${dayNames}) · ${weeks} weeks`,
    endUtcSeries: hostTimeToMs(lastMatch, endMin),
    adjustedDate,
  };
}

export interface ParsedBusyBlock {
  hostDate: string;
  startMin: number;
  endMin: number;
  startUtc: number;
  endUtc: number;
  title: string;
  recurrenceRule: string | null;
  recurrenceLabel: string | null;
  recurrenceEndUtc: number | null;
  autoAdvanced: boolean;
}

export type ParseBusyResult =
  | { ok: true; kind: 'list' }
  | { ok: true; kind: 'block'; block: ParsedBusyBlock }
  | { ok: false; message: string };

const BUSY_USAGE = [
  'Examples:',
  '/busy 14:00-16:00 Team sync',
  '/busy tomorrow all Offsite',
  '/busy 2026-12-20..2026-12-25 09:00-11:00 Travel',
  '/busy weekdays 09:00-09:30 x4w Standup',
  '/busy mon,wed,fri 14:00-15:00 until 2027-01-31 Deep work',
  '/busy list',
].join('\n');

/**
 * Pure parser for 1-line `/busy <arg>` commands (DD-45 §2.2).
 * Supports `list`, single date (default today), consecutive range `A..B`, and recurring specs
 * (`daily`, `weekdays`, `weekly`, `mon,wed,fri`) with optional `x<N>[d|w]` or `until <date>`, plus title ≤ 120 chars.
 */
export function parseBusyCommand(arg: string, nowMs: number, horizonEnd: string): ParseBusyResult {
  const today = formatInZone(nowMs, HOST_TIME_ZONE).slice(0, 10);
  const firstPop = popToken(arg);
  if (!firstPop) return { ok: false, message: BUSY_USAGE };
  const [tok1, rest1] = firstPop;
  const tok1Lower = tok1.toLowerCase();

  if (tok1Lower === 'list' && !rest1) {
    return { ok: true, kind: 'list' };
  }

  // 1. Recurring specs: daily | weekdays | weekly | mon,wed,fri
  const isDaily = tok1Lower === 'daily';
  const isWeekdays = tok1Lower === 'weekdays';
  const isWeekly = tok1Lower === 'weekly';
  const customMask = !isDaily && !isWeekdays && !isWeekly ? parseWeekdayList(tok1) : null;
  if (isDaily || isWeekdays || isWeekly || customMask !== null) {
    const timePop = popToken(rest1);
    if (!timePop) return { ok: false, message: `Specify a time range or "all".\n\n${BUSY_USAGE}` };
    const [timeTok, afterTime] = timePop;
    const parsedTime = parseTimeSpec(timeTok);
    if (!parsedTime.ok) return parsedTime;
    const { startMin, endMin } = parsedTime;

    const todayPassed = hostTimeToMs(today, endMin) <= nowMs;
    const baseCandidate = todayPassed ? addCalendarDays(today, 1) : today;

    let mask = 0;
    let effectiveDate = baseCandidate;
    if (isDaily) {
      effectiveDate = baseCandidate;
    } else {
      if (isWeekdays) mask = WEEKDAYS_MASK;
      else if (isWeekly) mask = 1 << (isoWeekdayOf(today) - 1);
      else mask = customMask!;
      effectiveDate = firstMatchingDateOnOrAfter(baseCandidate, mask);
    }
    const autoAdvanced = effectiveDate !== today;
    const startUtc = hostTimeToMs(effectiveDate, startMin);
    const endUtc = hostTimeToMs(effectiveDate, endMin);

    // Optional bound: x<N>[d|w] OR until <date>
    let remainingForTitle = afterTime;
    let recurrenceRule: string;
    let recurrenceLabel: string;
    let recurrenceEndUtc: number | null;

    const nextPop = popToken(afterTime);
    const nextTok = nextPop?.[0] ?? '';
    const nextRest = nextPop?.[1] ?? '';
    const countMatch = REPEAT_COUNT_RE.exec(nextTok);
    const isUntil = nextTok.toLowerCase() === 'until';

    if (countMatch) {
      const n = Number(countMatch[1]);
      const unit = (countMatch[2] ?? '').toLowerCase();
      remainingForTitle = nextRest;
      if (isDaily) {
        if (unit === 'w') {
          const days = n * 7;
          if (n < 1 || days > BUSY_MAX_DAILY_COUNT) {
            return { ok: false, message: `Daily repeat can be at most ${BUSY_MAX_DAILY_COUNT} days.` };
          }
          const lastDate = addCalendarDays(effectiveDate, days - 1);
          recurrenceRule = `FREQ=DAILY;COUNT=${days}`;
          recurrenceLabel = `Daily · ${days} days`;
          recurrenceEndUtc = hostTimeToMs(lastDate, endMin);
        } else {
          if (n < 2 || n > BUSY_MAX_DAILY_COUNT) {
            return { ok: false, message: `Daily repeat count must be between 2 and ${BUSY_MAX_DAILY_COUNT} days.` };
          }
          const lastDate = addCalendarDays(effectiveDate, n - 1);
          recurrenceRule = `FREQ=DAILY;COUNT=${n}`;
          recurrenceLabel = `Daily · ${n} days`;
          recurrenceEndUtc = hostTimeToMs(lastDate, endMin);
        }
      } else {
        if (unit === 'd') {
          return { ok: false, message: `Use x<N>w (1–${BUSY_MAX_WEEKS} weeks) or until YYYY-MM-DD for weekly repeats.` };
        }
        if (n < 1 || n > BUSY_MAX_WEEKS) {
          return { ok: false, message: `Weekly repeat must be between 1 and ${BUSY_MAX_WEEKS} weeks.` };
        }
        const untilBound = addCalendarDays(effectiveDate, n * 7 - 1);
        const lastMatch = lastMatchingDateOnOrBefore(untilBound, mask);
        const untilUtc = hostTimeToMs(addCalendarDays(lastMatch, 1), 0) - 1000;
        const codes = codesFromMask(mask).join(',');
        const dayNames = mask === WEEKDAYS_MASK ? 'Weekdays' : labelsFromMask(mask).join(', ');
        recurrenceRule = `FREQ=WEEKLY;BYDAY=${codes};UNTIL=${formatRruleUntilUtc(untilUtc)}`;
        recurrenceLabel =
          mask === WEEKDAYS_MASK
            ? `Weekdays · ${n} ${n === 1 ? 'week' : 'weeks'}`
            : `Weekly (${dayNames}) · ${n} ${n === 1 ? 'week' : 'weeks'}`;
        recurrenceEndUtc = hostTimeToMs(lastMatch, endMin);
      }
    } else if (isUntil) {
      const datePop = popToken(nextRest);
      if (!datePop) return { ok: false, message: 'Provide a date after "until" (e.g. until 2027-01-31).' };
      const [untilTok, afterUntil] = datePop;
      const untilDate = resolveDateToken(untilTok, today);
      if (!untilDate) return { ok: false, message: 'Invalid "until" date. Use YYYY-MM-DD.' };
      if (untilDate < effectiveDate) {
        return { ok: false, message: `The "until" date must be on or after ${effectiveDate}.` };
      }
      if (calendarDaysDiff(effectiveDate, untilDate) > BUSY_MAX_UNTIL_DAYS) {
        return { ok: false, message: `Repeat "until" date can be at most ${BUSY_MAX_UNTIL_DAYS} days ahead.` };
      }
      remainingForTitle = afterUntil;
      if (isDaily) {
        const untilUtc = hostTimeToMs(addCalendarDays(untilDate, 1), 0) - 1000;
        recurrenceRule = `FREQ=DAILY;UNTIL=${formatRruleUntilUtc(untilUtc)}`;
        recurrenceLabel = `Daily · until ${formatDayShort(hostTimeToMs(untilDate, 12 * 60))}`;
        recurrenceEndUtc = hostTimeToMs(untilDate, endMin);
      } else {
        const lastMatch = lastMatchingDateOnOrBefore(untilDate, mask);
        if (lastMatch < effectiveDate) {
          return { ok: false, message: `No matching weekdays occur on or before ${untilDate}.` };
        }
        const untilUtc = hostTimeToMs(addCalendarDays(lastMatch, 1), 0) - 1000;
        const codes = codesFromMask(mask).join(',');
        const dayNames = mask === WEEKDAYS_MASK ? 'Weekdays' : labelsFromMask(mask).join(', ');
        const untilLabel = formatDayShort(hostTimeToMs(untilDate, 12 * 60));
        recurrenceRule = `FREQ=WEEKLY;BYDAY=${codes};UNTIL=${formatRruleUntilUtc(untilUtc)}`;
        recurrenceLabel =
          mask === WEEKDAYS_MASK ? `Weekdays · until ${untilLabel}` : `Weekly (${dayNames}) · until ${untilLabel}`;
        recurrenceEndUtc = hostTimeToMs(lastMatch, endMin);
      }
    } else {
      // Ongoing recurrence
      if (isDaily) {
        recurrenceRule = 'FREQ=DAILY';
        recurrenceLabel = 'Daily · ongoing';
        recurrenceEndUtc = null;
      } else {
        const codes = codesFromMask(mask).join(',');
        const dayNames = mask === WEEKDAYS_MASK ? 'Weekdays' : labelsFromMask(mask).join(', ');
        recurrenceRule = `FREQ=WEEKLY;BYDAY=${codes}`;
        recurrenceLabel = mask === WEEKDAYS_MASK ? 'Weekdays · ongoing' : `Weekly (${dayNames}) · ongoing`;
        recurrenceEndUtc = null;
      }
    }

    const titleRes = cleanBusyTitle(remainingForTitle);
    if (!titleRes.ok) return titleRes;

    return {
      ok: true,
      kind: 'block',
      block: {
        hostDate: effectiveDate,
        startMin,
        endMin,
        startUtc,
        endUtc,
        title: titleRes.title,
        recurrenceRule,
        recurrenceLabel,
        recurrenceEndUtc,
        autoAdvanced,
      },
    };
  }

  // 2. Consecutive date range: YYYY-MM-DD..YYYY-MM-DD (also accepts today..YYYY-MM-DD etc.)
  if (tok1.includes('..')) {
    const rangeParts = tok1.split('..');
    if (rangeParts.length !== 2) return { ok: false, message: `Invalid date range.\n\n${BUSY_USAGE}` };
    const startDate = resolveDateToken(rangeParts[0], today);
    const endDate = resolveDateToken(rangeParts[1], today);
    if (!startDate || !endDate) {
      return { ok: false, message: 'Invalid date in range. Use YYYY-MM-DD..YYYY-MM-DD.' };
    }
    if (startDate < today || startDate > horizonEnd) {
      return { ok: false, message: `Start date must be between ${today} and ${horizonEnd} (${HOST_TIME_ZONE_LABEL} time).` };
    }
    if (endDate < startDate) {
      return { ok: false, message: 'Range end date must be after start date.' };
    }
    const count = calendarDaysDiff(startDate, endDate) + 1;
    if (count < 2 || count > BUSY_MAX_DAILY_COUNT) {
      return { ok: false, message: `Date range must cover between 2 and ${BUSY_MAX_DAILY_COUNT} consecutive days.` };
    }
    const timePop = popToken(rest1);
    if (!timePop) return { ok: false, message: `Specify a time range or "all".\n\n${BUSY_USAGE}` };
    const [timeTok, rawTitle] = timePop;
    const parsedTime = parseTimeSpec(timeTok);
    if (!parsedTime.ok) return parsedTime;
    const { startMin, endMin } = parsedTime;
    const startUtc = hostTimeToMs(startDate, startMin);
    const endUtc = hostTimeToMs(startDate, endMin);
    if (endUtc <= nowMs) {
      return { ok: false, message: 'That time on the start date has already passed.' };
    }
    const titleRes = cleanBusyTitle(rawTitle);
    if (!titleRes.ok) return titleRes;
    return {
      ok: true,
      kind: 'block',
      block: {
        hostDate: startDate,
        startMin,
        endMin,
        startUtc,
        endUtc,
        title: titleRes.title,
        recurrenceRule: `FREQ=DAILY;COUNT=${count}`,
        recurrenceLabel: `Daily · ${count} days`,
        recurrenceEndUtc: hostTimeToMs(endDate, endMin),
        autoAdvanced: false,
      },
    };
  }

  // 3. Single date (explicit date token or implicit today)
  let date = today;
  let timeTok: string;
  let rawTitle: string;

  const resolvedDate = resolveDateToken(tok1, today);
  if (resolvedDate !== null) {
    date = resolvedDate;
    const timePop = popToken(rest1);
    if (!timePop) return { ok: false, message: `Specify a time range or "all".\n\n${BUSY_USAGE}` };
    [timeTok, rawTitle] = timePop;
  } else if (tok1Lower === 'all' || TIME_RANGE_RE.test(tok1)) {
    timeTok = tok1;
    rawTitle = rest1;
  } else {
    return { ok: false, message: `Could not parse "${tok1}".\n\n${BUSY_USAGE}` };
  }

  if (date < today || date > horizonEnd) {
    return { ok: false, message: `Date must be between ${today} and ${horizonEnd} (${HOST_TIME_ZONE_LABEL} time).` };
  }
  const parsedTime = parseTimeSpec(timeTok);
  if (!parsedTime.ok) return parsedTime;
  const { startMin, endMin } = parsedTime;
  const startUtc = hostTimeToMs(date, startMin);
  const endUtc = hostTimeToMs(date, endMin);
  if (endUtc <= nowMs) {
    return { ok: false, message: 'That time has already passed. Pick a later time or another date.' };
  }
  const titleRes = cleanBusyTitle(rawTitle);
  if (!titleRes.ok) return titleRes;

  return {
    ok: true,
    kind: 'block',
    block: {
      hostDate: date,
      startMin,
      endMin,
      startUtc,
      endUtc,
      title: titleRes.title,
      recurrenceRule: null,
      recurrenceLabel: null,
      recurrenceEndUtc: endUtc,
      autoAdvanced: false,
    },
  };
}

export interface ExpandableBusyBlock {
  start_utc: number;
  end_utc: number;
  recurrence_rule?: string | null;
  recurrence_end_utc?: number | null;
}

function parseRruleUntilMs(raw: string, timeZone: string): number | undefined {
  const utcMatch = RRULE_UNTIL_UTC_RE.exec(raw);
  if (utcMatch) {
    return Date.UTC(
      Number(utcMatch[1]),
      Number(utcMatch[2]) - 1,
      Number(utcMatch[3]),
      Number(utcMatch[4]),
      Number(utcMatch[5]),
      Number(utcMatch[6]),
    );
  }
  const dateMatch = RRULE_UNTIL_DATE_RE.exec(raw);
  if (dateMatch) {
    const date = `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}`;
    if (isRealDate(date)) return zoneTimeToMs(addCalendarDays(date, 1), 0, timeZone) - 1000;
  }
  return undefined;
}

/**
 * Expands a one-off or recurring (`FREQ=DAILY` / `FREQ=WEEKLY`) busy block into concrete UTC intervals
 * overlapping `[fromMs, toMs)`. Uses `hostTimeToMs` / `zoneTimeToMs` so recurring wall times stay DST-safe.
 */
export function expandBusyOccurrences(
  block: ExpandableBusyBlock,
  fromMs: number,
  toMs: number,
  timeZone: string = HOST_TIME_ZONE,
): Array<{ start: number; end: number }> {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) return [];
  if (!Number.isFinite(block.start_utc) || !Number.isFinite(block.end_utc) || block.end_utc <= block.start_utc) return [];

  const durationMs = block.end_utc - block.start_utc;
  const rawRule = block.recurrence_rule?.trim() ?? '';
  if (!rawRule) {
    return block.start_utc < toMs && block.end_utc > fromMs ? [{ start: block.start_utc, end: block.end_utc }] : [];
  }
  if (block.start_utc >= toMs) return [];
  if (block.recurrence_end_utc != null && block.recurrence_end_utc <= fromMs) return [];

  const normalized = rawRule.replace(/^RRULE:/i, '');
  const parts = new Map<string, string>();
  for (const segment of normalized.split(';')) {
    const eq = segment.indexOf('=');
    if (eq <= 0) continue;
    parts.set(segment.slice(0, eq).toUpperCase(), segment.slice(eq + 1));
  }

  const freq = parts.get('FREQ')?.toUpperCase();
  if (freq !== 'DAILY' && freq !== 'WEEKLY') {
    return block.start_utc < toMs && block.end_utc > fromMs ? [{ start: block.start_utc, end: block.end_utc }] : [];
  }

  const rawInterval = parts.get('INTERVAL');
  const interval = rawInterval && /^\d+$/.test(rawInterval) && Number(rawInterval) >= 1 ? Number(rawInterval) : 1;
  const rawCount = parts.get('COUNT');
  const count = rawCount && /^\d+$/.test(rawCount) && Number(rawCount) >= 1 ? Number(rawCount) : undefined;
  const rawUntil = parts.get('UNTIL');
  const untilMs = rawUntil ? parseRruleUntilMs(rawUntil, timeZone) : undefined;

  const baseLocal = formatInZone(block.start_utc, timeZone);
  const baseDate = baseLocal.slice(0, 10);
  const startMin = Number(baseLocal.slice(11, 13)) * 60 + Number(baseLocal.slice(14, 16));

  const winStartDate = addCalendarDays(formatInZone(fromMs, timeZone).slice(0, 10), -1);
  const winEndDate = addCalendarDays(formatInZone(toMs, timeZone).slice(0, 10), 1);

  const out: Array<{ start: number; end: number }> = [];

  if (freq === 'DAILY') {
    const minDays = Math.max(0, calendarDaysDiff(baseDate, winStartDate));
    const startIdx = Math.max(0, Math.floor(minDays / interval));
    const maxDays = Math.max(0, calendarDaysDiff(baseDate, winEndDate));
    const endIdx = Math.floor(maxDays / interval);
    for (let i = startIdx; i <= endIdx; i++) {
      if (count !== undefined && i >= count) break;
      const d = addCalendarDays(baseDate, i * interval);
      const occStart = zoneTimeToMs(d, startMin, timeZone);
      if (untilMs !== undefined && occStart > untilMs) break;
      if (occStart >= toMs) break;
      const occEnd = occStart + durationMs;
      if (occStart < toMs && occEnd > fromMs) out.push({ start: occStart, end: occEnd });
    }
    return out;
  }

  // FREQ=WEEKLY
  let mask = 0;
  const rawByDay = parts.get('BYDAY');
  if (rawByDay) {
    for (const code of rawByDay.split(',')) {
      const bit = CODE_TO_BIT.get(code.trim().toUpperCase());
      if (bit !== undefined) mask |= 1 << bit;
    }
  }
  if (mask === 0) mask = 1 << (isoWeekdayOf(baseDate) - 1);

  const baseMonday = addCalendarDays(baseDate, -(isoWeekdayOf(baseDate) - 1));
  const matchesDay = (date: string): boolean => {
    if ((mask & (1 << (isoWeekdayOf(date) - 1))) === 0) return false;
    if (interval > 1) {
      const curMonday = addCalendarDays(date, -(isoWeekdayOf(date) - 1));
      const weeksDiff = Math.round(calendarDaysDiff(baseMonday, curMonday) / 7);
      if (weeksDiff < 0 || weeksDiff % interval !== 0) return false;
    }
    return true;
  };

  if (count !== undefined) {
    // COUNT requires counting matching days from baseDate (bounded to winEndDate).
    const maxDays = Math.max(0, calendarDaysDiff(baseDate, winEndDate));
    let seen = 0;
    for (let offset = 0; offset <= maxDays; offset++) {
      const d = addCalendarDays(baseDate, offset);
      if (!matchesDay(d)) continue;
      const occStart = zoneTimeToMs(d, startMin, timeZone);
      if (occStart < block.start_utc) continue;
      if (untilMs !== undefined && occStart > untilMs) break;
      seen += 1;
      if (seen > count) break;
      if (occStart >= toMs) break;
      const occEnd = occStart + durationMs;
      if (occStart < toMs && occEnd > fromMs) out.push({ start: occStart, end: occEnd });
    }
    return out;
  }

  // No COUNT: jump straight to max(baseDate, winStartDate) so multi-year ongoing rules run in O(window days).
  const startDate = winStartDate > baseDate ? winStartDate : baseDate;
  const totalDays = calendarDaysDiff(startDate, winEndDate);
  for (let offset = 0; offset <= totalDays; offset++) {
    const d = addCalendarDays(startDate, offset);
    if (!matchesDay(d)) continue;
    const occStart = zoneTimeToMs(d, startMin, timeZone);
    if (occStart < block.start_utc) continue;
    if (untilMs !== undefined && occStart > untilMs) break;
    if (occStart >= toMs) break;
    const occEnd = occStart + durationMs;
    if (occStart < toMs && occEnd > fromMs) out.push({ start: occStart, end: occEnd });
  }
  return out;
}

/** Human-readable compact duration for a busy block: e.g. '30m', '1h', '1h 30m', '8h'. */
export function formatBusyDuration(startUtc: number, endUtc: number): string {
  const totalMin = Math.max(1, Math.round((endUtc - startUtc) / MINUTE_MS));
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h === 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
}

/** Formats one concise host-only summary line for `/busy list` and `/status` (plain text). */
export function formatBusySummaryLine(block: {
  start_utc: number;
  end_utc: number;
  title: string;
  recurrence_label?: string | null;
}): string {
  const day = formatDayShort(block.start_utc);
  const startLocal = formatInZone(block.start_utc, HOST_TIME_ZONE);
  const endLocal = formatInZone(block.end_utc, HOST_TIME_ZONE);
  const startHHMM = startLocal.slice(11);
  let endHHMM = endLocal.slice(11);
  if (endHHMM === '00:00' && block.end_utc > block.start_utc && formatInZone(block.end_utc - 1, HOST_TIME_ZONE).slice(0, 10) === startLocal.slice(0, 10)) {
    endHHMM = '24:00';
  }
  const times = `${startHHMM}–${endHHMM}`;
  const repeat = block.recurrence_label ? ` (${block.recurrence_label})` : '';
  return `${day} · ${times}${repeat} — ${block.title}`;
}

// ---- Google Calendar day-busy helpers for /busy picker ----

export interface BusyInterval {
  start: number;
  end: number;
}

export interface NamedBusyEvent {
  start: number;
  end: number;
  summary: string;
}

export interface DayCalendarBusy {
  /** Busy intervals for a host date (clipped & merged internally by pickers if raw). */
  intervals: readonly BusyInterval[];
  /** Optional named opaque events overlapping the day (private owner-only Telegram display). */
  events?: readonly NamedBusyEvent[];
  /** True when Google Calendar `freeBusy` failed so the picker fails open with a warning. */
  unavailable?: boolean;
}

export type DayTimelineEntry =
  | { kind: 'busy'; start: number; end: number; label: string }
  | { kind: 'free'; start: number; end: number };

export interface BlockableFreeGap {
  start: number;
  end: number;
  startMin: number;
  endMin: number;
}

/** Clips `raw` UTC intervals to `[00:00, 24:00]` of host `date`, sorts ascending, and merges touching/overlapping spans. */
export function clipAndMergeDayBusy(date: string, raw: readonly BusyInterval[]): BusyInterval[] {
  const dayStart = hostTimeToMs(date, 0);
  const dayEnd = hostTimeToMs(date, 24 * 60);
  const clipped: BusyInterval[] = [];
  for (const item of raw) {
    if (!Number.isFinite(item.start) || !Number.isFinite(item.end) || item.end <= item.start) continue;
    const start = Math.max(dayStart, item.start);
    const end = Math.min(dayEnd, item.end);
    if (end > start) clipped.push({ start, end });
  }
  clipped.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: BusyInterval[] = [];
  for (const cur of clipped) {
    const last = merged[merged.length - 1];
    if (last && cur.start <= last.end) {
      if (cur.end > last.end) last.end = cur.end;
    } else {
      merged.push({ start: cur.start, end: cur.end });
    }
  }
  return merged;
}

/** True when `[startMs, endMs)` is 100% covered by a single interval in a merged, disjoint busy list. */
export function isRangeFullyCovered(startMs: number, endMs: number, merged: readonly BusyInterval[]): boolean {
  if (endMs <= startMs) return false;
  return merged.some((b) => b.start <= startMs && b.end >= endMs);
}

/** True when `[startMs, endMs)` overlaps any interval in `merged`. */
export function hasIntervalOverlap(startMs: number, endMs: number, merged: readonly BusyInterval[]): boolean {
  if (endMs <= startMs) return false;
  return merged.some((b) => b.start < endMs && b.end > startMs);
}

/** Returns intervals in `merged` that overlap `[startMs, endMs)`. */
export function overlappingIntervals(startMs: number, endMs: number, merged: readonly BusyInterval[]): BusyInterval[] {
  if (endMs <= startMs) return [];
  return merged.filter((b) => b.start < endMs && b.end > startMs);
}

/**
 * Finds the next busy interval starting strictly after `startMin` on host `date` (returns integer minute-of-day,
 * or null if `startMin` itself already falls inside a busy interval or no later busy interval starts on `date`).
 */
export function nextBusyStartMinAfter(date: string, startMin: number, merged: readonly BusyInterval[]): number | null {
  const startMs = hostTimeToMs(date, startMin);
  const dayEnd = hostTimeToMs(date, 24 * 60);
  if (merged.some((b) => b.start <= startMs && b.end > startMs)) return null;
  for (const b of merged) {
    if (b.start <= startMs) continue;
    if (b.start >= dayEnd) return null;
    const hhmm = formatInZone(b.start, HOST_TIME_ZONE).slice(11);
    const min = Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
    if (min > startMin && min < 24 * 60 && hostTimeToMs(date, min) > startMs && hostTimeToMs(date, min) <= b.start) {
      return min;
    }
    return null;
  }
  return null;
}

/** Formats merged host-day busy intervals into a compact plain-text list (e.g. '09:00–10:30, 14:00–15:30'). */
export function formatDayBusyRanges(date: string, merged: readonly BusyInterval[], maxShown = 8): string {
  if (merged.length === 0) return '';
  const dayStart = hostTimeToMs(date, 0);
  const dayEnd = hostTimeToMs(date, 24 * 60);
  if (merged.length === 1 && merged[0].start <= dayStart && merged[0].end >= dayEnd) {
    return 'All day (00:00–24:00)';
  }
  const fmtStart = (ms: number) => (ms <= dayStart ? '00:00' : formatInZone(ms, HOST_TIME_ZONE).slice(11));
  const fmtEnd = (ms: number) => {
    const ceilMs = Math.min(dayEnd, Math.ceil(ms / MINUTE_MS) * MINUTE_MS);
    return ceilMs >= dayEnd ? '24:00' : formatInZone(ceilMs, HOST_TIME_ZONE).slice(11);
  };
  const shown = merged.slice(0, maxShown).map((b) => `${fmtStart(b.start)}–${fmtEnd(b.end)}`);
  const extra = merged.length - shown.length;
  return extra > 0 ? `${shown.join(', ')} (+${extra} more)` : shown.join(', ');
}

/** Subtracts sorted disjoint `cut` intervals from sorted disjoint `base` intervals (`base \ cut`). */
export function subtractIntervals(base: readonly BusyInterval[], cut: readonly BusyInterval[]): BusyInterval[] {
  const out: BusyInterval[] = [];
  for (const b of base) {
    if (b.end <= b.start) continue;
    let cursor = b.start;
    for (const c of cut) {
      if (c.end <= cursor) continue;
      if (c.start >= b.end) break;
      if (c.start > cursor) out.push({ start: cursor, end: c.start });
      if (c.end > cursor) cursor = c.end;
      if (cursor >= b.end) break;
    }
    if (cursor < b.end) out.push({ start: cursor, end: b.end });
  }
  return out;
}

const TIMELINE_TITLE_MAX = 32;

function shortenTimelineTitle(raw: string): string {
  const cleaned = clean(raw).replace(/\s+/g, ' ').trim();
  if (!cleaned) return BUSY_DEFAULT_TITLE;
  const chars = Array.from(cleaned);
  if (chars.length <= TIMELINE_TITLE_MAX) return cleaned;
  let end = TIMELINE_TITLE_MAX - 1;
  while (end > 1 && (chars[end - 1] === '\u200d' || chars[end] === '\u200d' || chars[end] === '\ufe0f')) {
    end -= 1;
  }
  return `${chars.slice(0, end).join('').trimEnd()}…`;
}

/**
 * Builds a chronological day timeline combining `freeBusy`-verified named events, unnamed `freeBusy` fallback
 * blocks (`Busy`), and remaining free gaps inside `[openStartMin, openEndMin]`.
 * `mergedBusy` stays the single source of truth: named events are intersected with `mergedBusy` so `events.list`
 * can never invent busy time that `freeBusy` says is free.
 */
export function buildDayTimeline(
  date: string,
  mergedBusy: readonly BusyInterval[],
  rawEvents: readonly NamedBusyEvent[] = [],
  openStartMin = OPEN_START_MIN,
  openEndMin = OPEN_END_MIN,
): DayTimelineEntry[] {
  const dayStart = hostTimeToMs(date, 0);
  const dayEnd = hostTimeToMs(date, 24 * 60);
  const openStartMs = hostTimeToMs(date, openStartMin);
  const openEndMs = hostTimeToMs(date, openEndMin);

  const namedEntries: Array<{ kind: 'busy'; start: number; end: number; label: string }> = [];
  const seen = new Set<string>();
  for (const ev of rawEvents) {
    if (!Number.isFinite(ev.start) || !Number.isFinite(ev.end) || ev.end <= ev.start) continue;
    const clippedStart = Math.max(dayStart, ev.start);
    const clippedEnd = Math.min(dayEnd, ev.end);
    if (clippedEnd <= clippedStart) continue;
    const label = shortenTimelineTitle(ev.summary);
    for (const m of overlappingIntervals(clippedStart, clippedEnd, mergedBusy)) {
      const start = Math.max(clippedStart, m.start);
      const end = Math.min(clippedEnd, m.end);
      if (end <= start) continue;
      const key = `${start}:${end}:${label.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      namedEntries.push({ kind: 'busy', start, end, label });
    }
  }

  const covered = clipAndMergeDayBusy(date, namedEntries);
  const uncovered = subtractIntervals(mergedBusy, covered);
  const busyEntries: DayTimelineEntry[] = [
    ...namedEntries,
    ...uncovered.map((u) => ({ kind: 'busy' as const, start: u.start, end: u.end, label: BUSY_DEFAULT_TITLE })),
  ];
  const freeEntries: DayTimelineEntry[] = subtractIntervals([{ start: openStartMs, end: openEndMs }], mergedBusy).map((f) => ({
    kind: 'free' as const,
    start: f.start,
    end: f.end,
  }));

  return [...busyEntries, ...freeEntries].sort(
    (a, b) => a.start - b.start || (a.kind === b.kind ? a.end - b.end : a.kind === 'busy' ? -1 : 1),
  );
}

/** Formats the chronological `🔴 Busy / 🟢 Free` timeline lines for private owner Telegram pickers. */
export function formatDayTimeline(
  date: string,
  mergedBusy: readonly BusyInterval[],
  rawEvents: readonly NamedBusyEvent[] = [],
  maxLines = 10,
): string {
  const openStartMs = hostTimeToMs(date, OPEN_START_MIN);
  const openEndMs = hostTimeToMs(date, OPEN_END_MIN);
  if (mergedBusy.length === 0) {
    return `🟢 ${formatBusyMinutes(OPEN_START_MIN)}–${formatBusyMinutes(OPEN_END_MIN)} · Free all day (${formatBusyDuration(openStartMs, openEndMs)})`;
  }
  const dayStart = hostTimeToMs(date, 0);
  const dayEnd = hostTimeToMs(date, 24 * 60);
  const fmtStart = (ms: number) => (ms <= dayStart ? '00:00' : formatInZone(ms, HOST_TIME_ZONE).slice(11));
  const fmtEnd = (ms: number) => {
    const ceilMs = Math.min(dayEnd, Math.ceil(ms / MINUTE_MS) * MINUTE_MS);
    return ceilMs >= dayEnd ? '24:00' : formatInZone(ceilMs, HOST_TIME_ZONE).slice(11);
  };
  const entries = buildDayTimeline(date, mergedBusy, rawEvents);
  const lines = entries.slice(0, maxLines).map((e) => {
    if (e.kind === 'free') {
      return `🟢 ${fmtStart(e.start)}–${fmtEnd(e.end)} · Free (${formatBusyDuration(e.start, e.end)})`;
    }
    if (e.start <= dayStart && e.end >= dayEnd) {
      return `🔴 All day · ${e.label}`;
    }
    return `🔴 ${fmtStart(e.start)}–${fmtEnd(e.end)} · ${e.label} (${formatBusyDuration(e.start, e.end)})`;
  });
  const extra = entries.length - lines.length;
  if (extra > 0) lines.push(`… (+${extra} more)`);
  return lines.join('\n');
}

function msToHostMinute(date: string, ms: number, mode: 'ceil' | 'floor'): number {
  const dayStart = hostTimeToMs(date, 0);
  const dayEnd = hostTimeToMs(date, 24 * 60);
  if (ms <= dayStart) return 0;
  if (ms >= dayEnd) return 24 * 60;
  const rounded = (mode === 'ceil' ? Math.ceil(ms / MINUTE_MS) : Math.floor(ms / MINUTE_MS)) * MINUTE_MS;
  if (rounded >= dayEnd) return 24 * 60;
  if (rounded <= dayStart) return 0;
  const hhmm = formatInZone(rounded, HOST_TIME_ZONE).slice(11);
  return Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
}

/**
 * Computes up to `maxGaps` future open-hour free gaps (`>= START_STEP_MIN` wide, excluding an already-full open
 * day) for 1-tap `⛔ Block HH:MM–HH:MM` shortcuts in Step 2.
 */
export function computeBlockableFreeGaps(
  date: string,
  mergedBusy: readonly BusyInterval[],
  nowMs: number,
  maxGaps = 3,
): BlockableFreeGap[] {
  if (mergedBusy.length === 0) return [];
  const openStartMs = hostTimeToMs(date, OPEN_START_MIN);
  const openEndMs = hostTimeToMs(date, OPEN_END_MIN);
  const free = subtractIntervals([{ start: openStartMs, end: openEndMs }], mergedBusy);
  const out: BlockableFreeGap[] = [];
  for (const g of free) {
    if (g.end <= nowMs) continue;
    let startMin = msToHostMinute(date, g.start, 'ceil');
    if (hostTimeToMs(date, startMin) <= nowMs) {
      let nextTick = Math.ceil(startMin / START_STEP_MIN) * START_STEP_MIN;
      while (nextTick < OPEN_END_MIN && hostTimeToMs(date, nextTick) <= nowMs) {
        nextTick += START_STEP_MIN;
      }
      startMin = nextTick;
    }
    const endMin = msToHostMinute(date, g.end, 'floor');
    if (endMin - startMin < START_STEP_MIN) continue;
    if (startMin === OPEN_START_MIN && endMin === OPEN_END_MIN) continue;
    const start = hostTimeToMs(date, startMin);
    const end = hostTimeToMs(date, endMin);
    if (end <= nowMs || end <= start) continue;
    out.push({ start, end, startMin, endMin });
    if (out.length >= maxGaps) break;
  }
  return out;
}
