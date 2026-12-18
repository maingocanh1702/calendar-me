// Pure navigation state for the shared date picker.
// Zero DOM dependencies so every transition (month mode on desktop, rolling 1-/2-week pages on phones,
// timezone changes, deep links, empty pages, and mode switches) is unit-tested directly in workerd.
import { HORIZON_MS } from '../data/meet';
import {
  addDays,
  addMonth,
  guestDate,
  pageOf,
  pickZone,
  rollingPages,
} from './slot-time-formatting';

export type PickerMode = 'month' | 'rolling';

export type PickerState = {
  mode: PickerMode;
  weeksPerPage: 1 | 2;
  today: string; // guest-zone date ('YYYY-MM-DD')
  lastDate: string; // guestDate(now + HORIZON_MS)
  month: string; // 'YYYY-MM' (month mode and the mobile Month sheet)
  page: number; // rolling mode page index
};

export type Open = { has(date: string): boolean };

/** Horizon month bounds ['YYYY-MM', 'YYYY-MM'] derived from `today` and `lastDate`. */
export function monthBounds(s: Pick<PickerState, 'today' | 'lastDate'>): { first: string; last: string } {
  return { first: s.today.slice(0, 7), last: s.lastDate.slice(0, 7) };
}

function clampMonth(month: string, first: string, last: string): string {
  if (month < first) return first;
  if (month > last) return last;
  return month;
}

function pagesFor(s: Pick<PickerState, 'today' | 'lastDate' | 'weeksPerPage'>): string[] {
  return rollingPages(s.today, s.lastDate, s.weeksPerPage);
}

/** Initializes picker state for `nowMs` in `tz`, synced to `day` (or page 0 / first month when null). */
export function initPicker(args: {
  mode: PickerMode;
  weeksPerPage: 1 | 2;
  nowMs: number;
  tz: string;
  day: string | null;
}): PickerState {
  const zone = pickZone(args.tz);
  const today = guestDate(args.nowMs, zone);
  const lastDate = guestDate(args.nowMs + HORIZON_MS, zone);
  const base: PickerState = {
    mode: args.mode,
    weeksPerPage: args.weeksPerPage,
    today,
    lastDate,
    month: today.slice(0, 7),
    page: 0,
  };
  return syncToDay(base, args.day);
}

/** Visible date range of the current rolling page, or the full month bounds in month mode. */
export function visibleRange(s: PickerState): { start: string; end: string } {
  if (s.mode === 'month') {
    const start = `${s.month}-01`;
    const end = addDays(`${addMonth(s.month, 1)}-01`, -1);
    return { start, end };
  }
  const pages = pagesFor(s);
  const idx = Math.max(0, Math.min(s.page, pages.length - 1));
  const start = pages[idx];
  const end = addDays(start, 7 * s.weeksPerPage - 1);
  return { start, end };
}

/** True when `date` lies inside the currently visible rolling page or month. */
export function isVisible(s: PickerState, date: string): boolean {
  const { start, end } = visibleRange(s);
  return date >= start && date <= end;
}

/** True when stepping backward (-1) or forward (+1) stays within the booking horizon. */
export function canStep(s: PickerState, delta: -1 | 1): boolean {
  if (s.mode === 'month') {
    const { first, last } = monthBounds(s);
    return delta < 0 ? s.month > first : s.month < last;
  }
  const pages = pagesFor(s);
  return delta < 0 ? s.page > 0 : s.page < pages.length - 1;
}

/** First open date ≥ `start` and ≤ `end`, or null when none is open. */
export function firstOpenIn(start: string, end: string, open: Open): string | null {
  for (let d = start; d <= end; d = addDays(d, 1)) {
    if (open.has(d)) return d;
  }
  return null;
}

/** First open date strictly after `date` within the horizon (`[today, lastDate]`), or null. */
export function nextOpenAfter(date: string, s: PickerState, open: Open): string | null {
  const next = addDays(date, 1);
  const start = next < s.today ? s.today : next;
  if (start > s.lastDate) return null;
  return firstOpenIn(start, s.lastDate, open);
}

/**
 * Moves one page or month and returns the updated state and day.
 * - `month` mode (desktop): changes `month` only and preserves `day`.
 * - `rolling` mode (mobile): keeps `day` when still visible and open on the new page, else selects the
 *   first open day of the new page, else null. Callers preserve any picked slot on the bottom bar.
 */
export function step(
  s: PickerState,
  delta: -1 | 1,
  day: string | null,
  open: Open,
): { state: PickerState; day: string | null } {
  if (!canStep(s, delta)) return { state: s, day };
  if (s.mode === 'month') {
    return { state: { ...s, month: addMonth(s.month, delta) }, day };
  }
  const nextPage = s.page + delta;
  const moved: PickerState = { ...s, page: nextPage };
  const range = visibleRange(moved);
  const nextDay =
    day && isVisible(moved, day) && open.has(day) ? day : firstOpenIn(range.start, range.end, open);
  const { first, last } = monthBounds(moved);
  const anchorMonth = (nextDay ?? range.start).slice(0, 7);
  return {
    state: { ...moved, month: clampMonth(anchorMonth, first, last) },
    day: nextDay,
  };
}

/** Moves the view so `day` is visible (deep link, sheet pick, zone change, reload); null resets to start. */
export function syncToDay(s: PickerState, day: string | null): PickerState {
  const { first, last } = monthBounds(s);
  if (!day) return { ...s, month: first, page: 0 };
  const pages = pagesFor(s);
  return {
    ...s,
    month: clampMonth(day.slice(0, 7), first, last),
    page: pageOf(day, pages),
  };
}

/** Switches between desktop `month` and mobile `rolling` mode while keeping `day` in view. */
export function withMode(s: PickerState, mode: PickerMode, day: string | null): PickerState {
  const next: PickerState = { ...s, mode };
  return day ? syncToDay(next, day) : next;
}

/** Updates `weeksPerPage` (e.g. on orientation change) while keeping `day` or the current window in view. */
export function withWeeksPerPage(s: PickerState, weeksPerPage: 1 | 2, day: string | null): PickerState {
  if (s.weeksPerPage === weeksPerPage) return s;
  if (day) return syncToDay({ ...s, weeksPerPage }, day);
  const oldStart = visibleRange(s).start;
  const nextPages = rollingPages(s.today, s.lastDate, weeksPerPage);
  return { ...s, weeksPerPage, page: pageOf(oldStart, nextPages) };
}

/** Recomputes `today`, `lastDate`, and page/month indices after a time zone change (or midnight rollover). */
export function withZone(s: PickerState, nowMs: number, tz: string, day: string | null): PickerState {
  const zone = pickZone(tz);
  const today = guestDate(nowMs, zone);
  const lastDate = guestDate(nowMs + HORIZON_MS, zone);
  return syncToDay({ ...s, today, lastDate }, day);
}
