// Pure slot engine & day diagnostics: no clock, no I/O. The caller passes now, the merged
// busy blocks of every enabled calendar, the D1 pending rows, and optionally the owner's notice,
// daily cap, paused flag, open windows and per-date overrides.
import {
  BUFFER_MS,
  DAILY_CAP_CALLS,
  DEFAULT_OPEN_WINDOWS,
  HORIZON_MS,
  isInviteCallMinutes,
  MIN_NOTICE_MS,
  normalizeWindows,
  OPEN_ISO_WEEKDAYS,
  START_STEP_MIN,
  type DateOverride,
  type InviteCallMinutes,
  type TimeWindow,
} from '../../data/meet';
import { DAY_MS, hostTimeToMs, isRealDate, MINUTE_MS } from './time';

/** Longest request: rangeEndDate at most this many days after rangeStartDate (`GET /api/slots`). */
export const MAX_RANGE_DAYS = 31;

type Interval = { start: number; end: number };

/** Fixed-priority slot diagnosis reason returned by `explainDaySlots()`. */
export type SlotReason =
  | 'FREE'
  | 'PAUSED'
  | 'DAY_OFF'
  | 'OUTSIDE_HOURS'
  | 'MIN_NOTICE'
  | 'HORIZON'
  | 'DAILY_CAP'
  | 'CALENDAR_BUSY'
  | 'CALENDAR_BUFFER'
  | 'PENDING_HOLD'
  | 'PENDING_BUFFER';

/** Diagnosis for one 30-minute start tick on a host date. */
export interface SlotExplanation {
  startMin: number;
  start: number;
  end: number;
  reason: SlotReason;
}

/** Bad caller input; the slots route answers 400 bad_request. */
export class SlotsInputError extends Error {}

/** UTC midnight of a real calendar date 'YYYY-MM-DD'. */
function parseDate(date: string): number {
  if (!isRealDate(date)) throw new SlotsInputError('dates must be real YYYY-MM-DD dates');
  return Date.parse(`${date}T00:00:00Z`);
}

interface SharedOptions {
  type: InviteCallMinutes;
  nowMs: number;
  busy: Array<Interval>;
  pending: Array<Interval>;
  bookedPerHostDay: Record<string, number>;
  minNoticeMs: number;
  dailyCap: number;
  paused: boolean;
  dateOverrides?: Record<string, DateOverride>;
  openWindows: readonly TimeWindow[];
}

function validateShared(o: SharedOptions): {
  blocks: Interval[];
  defaultWindows: TimeWindow[];
  overrides: Map<string, DateOverride>;
} {
  if (!isInviteCallMinutes(o.type)) throw new SlotsInputError('type must be a call type');
  const blocks = o.busy.concat(o.pending); // both get the buffer
  // Fail closed: NaN compares false, so an untrusted number would otherwise become a free slot.
  const numbers = [o.nowMs, o.minNoticeMs, o.dailyCap, ...Object.values(o.bookedPerHostDay), ...blocks.flatMap((b) => [b.start, b.end])];
  if (!numbers.every(Number.isFinite) || o.minNoticeMs < 0 || o.dailyCap < 0 || blocks.some((b) => b.end < b.start)) {
    throw new SlotsInputError('times, counts, cap and notice must be finite and non-negative; a block must not end before it starts');
  }
  const defaultWindows = normalizeWindows(o.openWindows);
  if (!defaultWindows) throw new SlotsInputError('openWindows must be valid non-overlapping 30-minute intervals');

  const overrides = new Map<string, DateOverride>();
  if (o.dateOverrides) {
    for (const [date, ov] of Object.entries(o.dateOverrides)) {
      if (ov.mode === 'off') {
        overrides.set(date, { mode: 'off' });
      } else if (ov.mode === 'custom') {
        const windows = normalizeWindows(ov.windows);
        if (!windows) throw new SlotsInputError('custom date override windows must be valid non-overlapping 30-minute intervals');
        overrides.set(date, { mode: 'custom', windows });
      } else {
        throw new SlotsInputError('date override mode must be off or custom');
      }
    }
  }
  return { blocks, defaultWindows, overrides };
}

/** Validates a slot date range and shared inputs without running the full loop (used for early exits in routes/slots). */
export function validateRangeBounds(rangeStartDate: string, rangeEndDate: string): { firstMs: number; lastMs: number } {
  const firstMs = parseDate(rangeStartDate);
  const lastMs = parseDate(rangeEndDate);
  if (lastMs < firstMs || lastMs - firstMs > MAX_RANGE_DAYS * DAY_MS) {
    throw new SlotsInputError(`range must be 0 to ${MAX_RANGE_DAYS} days`);
  }
  return { firstMs, lastMs };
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
  dailyCap = DAILY_CAP_CALLS,
  paused = false,
  dateOverrides,
  openWindows = DEFAULT_OPEN_WINDOWS,
}: {
  type: InviteCallMinutes;
  nowMs: number;
  rangeStartDate: string; // host-time YYYY-MM-DD
  rangeEndDate: string; // host-time YYYY-MM-DD, ≤ MAX_RANGE_DAYS after start
  busy: Array<Interval>; // from Google, any order, may overlap
  pending: Array<Interval>; // D1 pending rows
  bookedPerHostDay: Record<string, number>; // 'YYYY-MM-DD' -> count of pending + confirmed
  minNoticeMs?: number;
  dailyCap?: number;
  paused?: boolean;
  dateOverrides?: Record<string, DateOverride>;
  openWindows?: readonly TimeWindow[];
}): Array<Interval> {
  const { firstMs, lastMs } = validateRangeBounds(rangeStartDate, rangeEndDate);
  const { blocks, defaultWindows, overrides } = validateShared({
    type,
    nowMs,
    busy,
    pending,
    bookedPerHostDay,
    minNoticeMs,
    dailyCap,
    paused,
    dateOverrides,
    openWindows,
  });
  if (paused) return [];

  const earliest = nowMs + minNoticeMs; // only the start is checked, bounds included
  const latest = nowMs + HORIZON_MS;
  const slots: Interval[] = [];

  for (let day = firstMs; day <= lastMs; day += DAY_MS) {
    const midnight = new Date(day);
    const date = midnight.toISOString().slice(0, 10);
    const override = overrides.get(date);
    if (override?.mode === 'off') continue;
    let windows: readonly TimeWindow[];
    if (override?.mode === 'custom') {
      windows = override.windows;
    } else {
      const isoWeekday = midnight.getUTCDay() || 7; // ISO: Monday 1 … Sunday 7
      if (!OPEN_ISO_WEEKDAYS.some((d) => d === isoWeekday)) continue;
      windows = defaultWindows;
    }
    if ((bookedPerHostDay[date] ?? 0) >= dailyCap) continue;
    for (const w of windows) {
      for (let min = w.startMin; min + type <= w.endMin; min += START_STEP_MIN) {
        const start = hostTimeToMs(date, min);
        const end = start + type * MINUTE_MS;
        if (start < earliest || start > latest) continue;
        // Half-open blocks widened by BUFFER_MS on both sides; touching the widened edge is free.
        if (blocks.some((b) => start < b.end + BUFFER_MS && end > b.start - BUFFER_MS)) continue;
        slots.push({ start, end });
      }
    }
  }
  return slots;
}

/**
 * Explains every 30-minute start tick (00:00..23:30 host time) on `hostDate` with a single reason chosen in fixed
 * priority order: PAUSED → DAY_OFF → OUTSIDE_HOURS → HORIZON → MIN_NOTICE → DAILY_CAP → CALENDAR_BUSY →
 * PENDING_HOLD → CALENDAR_BUFFER → PENDING_BUFFER → FREE.
 * Entries with reason === 'FREE' match computeSlots() for that hostDate identically.
 */
export function explainDaySlots({
  type,
  nowMs,
  hostDate,
  busy,
  pending,
  bookedPerHostDay,
  minNoticeMs = MIN_NOTICE_MS,
  dailyCap = DAILY_CAP_CALLS,
  paused = false,
  dateOverrides,
  openWindows = DEFAULT_OPEN_WINDOWS,
}: {
  type: InviteCallMinutes;
  nowMs: number;
  hostDate: string; // host-time YYYY-MM-DD
  busy: Array<Interval>;
  pending: Array<Interval>;
  bookedPerHostDay: Record<string, number>;
  minNoticeMs?: number;
  dailyCap?: number;
  paused?: boolean;
  dateOverrides?: Record<string, DateOverride>;
  openWindows?: readonly TimeWindow[];
}): SlotExplanation[] {
  const dayMs = parseDate(hostDate);
  const { defaultWindows, overrides } = validateShared({
    type,
    nowMs,
    busy,
    pending,
    bookedPerHostDay,
    minNoticeMs,
    dailyCap,
    paused,
    dateOverrides,
    openWindows,
  });

  const earliest = nowMs + minNoticeMs;
  const latest = nowMs + HORIZON_MS;
  const override = overrides.get(hostDate);
  const isoWeekday = new Date(dayMs).getUTCDay() || 7;
  const dayWindows: readonly TimeWindow[] =
    override?.mode === 'custom'
      ? override.windows
      : override?.mode === 'off'
        ? []
        : OPEN_ISO_WEEKDAYS.some((d) => d === isoWeekday)
          ? defaultWindows
          : [];
  const atDailyCap = (bookedPerHostDay[hostDate] ?? 0) >= dailyCap;

  const out: SlotExplanation[] = [];
  for (let startMin = 0; startMin < 24 * 60; startMin += START_STEP_MIN) {
    const start = hostTimeToMs(hostDate, startMin);
    const end = start + type * MINUTE_MS;
    let reason: SlotReason;
    if (paused) {
      reason = 'PAUSED';
    } else if (override?.mode === 'off') {
      reason = 'DAY_OFF';
    } else if (!dayWindows.some((w) => startMin >= w.startMin && startMin + type <= w.endMin)) {
      reason = 'OUTSIDE_HOURS';
    } else if (start > latest) {
      reason = 'HORIZON';
    } else if (start < earliest) {
      reason = 'MIN_NOTICE';
    } else if (atDailyCap) {
      reason = 'DAILY_CAP';
    } else if (busy.some((b) => start < b.end && end > b.start)) {
      reason = 'CALENDAR_BUSY';
    } else if (pending.some((p) => start < p.end && end > p.start)) {
      reason = 'PENDING_HOLD';
    } else if (busy.some((b) => start < b.end + BUFFER_MS && end > b.start - BUFFER_MS)) {
      reason = 'CALENDAR_BUFFER';
    } else if (pending.some((p) => start < p.end + BUFFER_MS && end > p.start - BUFFER_MS)) {
      reason = 'PENDING_BUFFER';
    } else {
      reason = 'FREE';
    }
    out.push({ startMin, start, end, reason });
  }
  return out;
}
