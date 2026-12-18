// Pure slot engine (spec §3; DD-03, DD-08, DD-13, DD-23, DD-31): no clock, no I/O. The caller passes now, the merged
// busy blocks of every enabled calendar (DD-13), the D1 pending rows and, optionally, the owner's notice (DD-31).
import {
  BUFFER_MS,
  CALL_TYPES,
  DAILY_CAP_CALLS,
  HORIZON_MS,
  MIN_NOTICE_MS,
  OPEN_END_MIN,
  OPEN_ISO_WEEKDAYS,
  OPEN_START_MIN,
  START_STEP_MIN,
} from '../../data/meet';
import { MINUTE_MS, hostTimeToMs } from './time';

/** Longest request: rangeEndDate at most this many days after rangeStartDate (spec §5.1 `GET /api/slots`). */
export const MAX_RANGE_DAYS = 31;

const DAY_MS = 86_400_000; // one calendar day; UTC dates have no DST

type Interval = { start: number; end: number };

/** Bad caller input; the slots route answers 400 bad_request. */
export class SlotsInputError extends Error {}

/** UTC midnight of a real calendar date 'YYYY-MM-DD'. */
function parseDate(date: string): number {
  const ms = Date.parse(`${date}T00:00:00Z`);
  // The round trip rejects '2027-1-05', '2027-02-30', '05/01/2027' and ''.
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== date) {
    throw new SlotsInputError('dates must be real YYYY-MM-DD dates');
  }
  return ms;
}

/** Free slots of one call type over host dates rangeStartDate…rangeEndDate (both included), sorted by start. */
export function computeSlots({
  type,
  nowMs,
  rangeStartDate,
  rangeEndDate,
  busy,
  pending,
  bookedPerHostDay,
  minNoticeMs = MIN_NOTICE_MS,
}: {
  type: (typeof CALL_TYPES)[number]['minutes'];
  nowMs: number;
  rangeStartDate: string; // host-time YYYY-MM-DD
  rangeEndDate: string; // host-time YYYY-MM-DD, ≤ MAX_RANGE_DAYS after start
  busy: Array<Interval>; // from Google, any order, may overlap
  pending: Array<Interval>; // D1 pending rows
  bookedPerHostDay: Record<string, number>; // 'YYYY-MM-DD' -> count of pending + confirmed
  minNoticeMs?: number; // the owner's notice (DD-31); default the 24 h of spec §3
}): Array<Interval> {
  if (!CALL_TYPES.some((t) => t.minutes === type)) throw new SlotsInputError('type must be a call type');
  const first = parseDate(rangeStartDate);
  const last = parseDate(rangeEndDate);
  if (last < first || last - first > MAX_RANGE_DAYS * DAY_MS) {
    throw new SlotsInputError(`range must be 0 to ${MAX_RANGE_DAYS} days`);
  }
  const blocks = busy.concat(pending); // both get the buffer (spec §3 "Busy sources")
  // Fail closed: NaN compares false, so an untrusted number would otherwise become a free slot.
  // A negative notice would offer starts before now.
  const numbers = [nowMs, minNoticeMs, ...Object.values(bookedPerHostDay), ...blocks.flatMap((b) => [b.start, b.end])];
  if (!numbers.every(Number.isFinite) || minNoticeMs < 0 || blocks.some((b) => b.end < b.start)) {
    throw new SlotsInputError('times, counts and the notice must be finite, the notice ≥ 0; a block must not end before it starts');
  }
  const earliest = nowMs + minNoticeMs; // only the start is checked, bounds included
  const latest = nowMs + HORIZON_MS;
  const slots: Interval[] = [];

  for (let day = first; day <= last; day += DAY_MS) {
    const midnight = new Date(day);
    const date = midnight.toISOString().slice(0, 10);
    const isoWeekday = midnight.getUTCDay() || 7; // ISO: Monday 1 … Sunday 7
    if (!OPEN_ISO_WEEKDAYS.some((d) => d === isoWeekday)) continue;
    if ((bookedPerHostDay[date] ?? 0) >= DAILY_CAP_CALLS) continue;
    for (let min = OPEN_START_MIN; min + type <= OPEN_END_MIN; min += START_STEP_MIN) {
      const start = hostTimeToMs(date, min);
      const end = start + type * MINUTE_MS;
      if (start < earliest || start > latest) continue;
      // Half-open blocks widened by BUFFER_MS on both sides; touching the widened edge is free.
      // ponytail: every block scanned per candidate (≤ 32 days × 16 starts); sort + sweep if busy lists reach thousands.
      if (blocks.some((b) => start < b.end + BUFFER_MS && end > b.start - BUFFER_MS)) continue;
      slots.push({ start, end });
    }
  }
  return slots;
}
