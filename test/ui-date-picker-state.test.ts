// Pure date picker navigation state tests for date-picker-state.ts.
import { describe, expect, it } from 'vitest';
import {
  canStep,
  firstOpenIn,
  initPicker,
  isVisible,
  nextOpenAfter,
  step,
  syncToDay,
  visibleRange,
  withMode,
  withWeeksPerPage,
  withZone,
} from '../src/client/date-picker-state';

const at = (utc: string) => Date.parse(utc);

describe('date-picker navigation state', () => {
  const sampleNow = at('2026-12-18T10:00:00Z');

  it('initPicker initializes rolling 2-week state for a guest zone', () => {
    const s = initPicker({
      mode: 'rolling',
      weeksPerPage: 2,
      nowMs: sampleNow,
      tz: 'Asia/Ho_Chi_Minh',
      day: '2026-12-19',
    });
    expect(s.today).toBe('2026-12-18');
    expect(s.lastDate).toBe('2027-01-17');
    expect(s.page).toBe(0);
    expect(visibleRange(s)).toEqual({ start: '2026-12-14', end: '2026-12-27' });
  });

  it('initPicker aligns page 0 across +14 / -11 week-boundary zones (Pacific/Kiritimati vs Pacific/Pago_Pago)', () => {
    const sunNoonUtc = at('2026-12-20T12:00:00Z');
    const east = initPicker({
      mode: 'rolling',
      weeksPerPage: 2,
      nowMs: sunNoonUtc,
      tz: 'Pacific/Kiritimati',
      day: null,
    });
    const west = initPicker({
      mode: 'rolling',
      weeksPerPage: 2,
      nowMs: sunNoonUtc,
      tz: 'Pacific/Pago_Pago',
      day: null,
    });
    expect(east.today).toBe('2026-12-21');
    expect(visibleRange(east).start).toBe('2026-12-21');
    expect(west.today).toBe('2026-12-20');
    expect(visibleRange(west).start).toBe('2026-12-14');
  });

  it('step(+1) in rolling mode keeps day when it is already visible and open in the new page', () => {
    const s = initPicker({
      mode: 'rolling',
      weeksPerPage: 1,
      nowMs: sampleNow,
      tz: 'Asia/Ho_Chi_Minh',
      day: null,
    });
    const open = new Set(['2026-12-21', '2026-12-23']);
    const moved = step(s, 1, '2026-12-23', open);
    expect(moved.state.page).toBe(1);
    expect(moved.day).toBe('2026-12-23');
  });

  it('step(+1) in rolling mode auto-selects the first open day of the new page when old day leaves view', () => {
    const s = initPicker({
      mode: 'rolling',
      weeksPerPage: 2,
      nowMs: sampleNow,
      tz: 'Asia/Ho_Chi_Minh',
      day: '2026-12-19',
    });
    const open = new Set(['2026-12-19', '2026-12-30', '2027-01-02']);
    const moved = step(s, 1, '2026-12-19', open);
    expect(moved.state.page).toBe(1);
    expect(visibleRange(moved.state)).toEqual({ start: '2026-12-28', end: '2027-01-10' });
    expect(moved.day).toBe('2026-12-30');
  });

  it('isVisible checks inclusive rolling-page and month bounds accurately', () => {
    const s = initPicker({
      mode: 'rolling',
      weeksPerPage: 2,
      nowMs: sampleNow,
      tz: 'Asia/Ho_Chi_Minh',
      day: '2026-12-19',
    });
    expect(isVisible(s, '2026-12-14')).toBe(true);
    expect(isVisible(s, '2026-12-27')).toBe(true);
    expect(isVisible(s, '2026-12-28')).toBe(false);
    expect(isVisible(s, '2026-12-13')).toBe(false);

    const monthState = withMode(s, 'month', '2026-12-19');
    expect(isVisible(monthState, '2026-12-31')).toBe(true);
    expect(isVisible(monthState, '2027-01-01')).toBe(false);
  });

  it('step(+1) in rolling mode returns day = null when the new page has no open days', () => {
    const s = initPicker({
      mode: 'rolling',
      weeksPerPage: 2,
      nowMs: sampleNow,
      tz: 'Asia/Ho_Chi_Minh',
      day: '2026-12-19',
    });
    const open = new Set(['2026-12-19', '2027-01-12']);
    const moved = step(s, 1, '2026-12-19', open);
    expect(moved.state.page).toBe(1);
    expect(moved.day).toBeNull();
  });

  it('canStep disables backward at page 0 and forward at the final page', () => {
    const first = initPicker({
      mode: 'rolling',
      weeksPerPage: 2,
      nowMs: sampleNow,
      tz: 'Asia/Ho_Chi_Minh',
      day: '2026-12-19',
    });
    expect(canStep(first, -1)).toBe(false);
    expect(canStep(first, 1)).toBe(true);
    expect(step(first, -1, '2026-12-19', new Set(['2026-12-19']))).toEqual({
      state: first,
      day: '2026-12-19',
    });

    const last = syncToDay(first, '2027-01-15');
    expect(last.page).toBe(2);
    expect(canStep(last, -1)).toBe(true);
    expect(canStep(last, 1)).toBe(false);
  });

  it('syncToDay jumps to page 2 for a deep-linked date on the third rolling page', () => {
    const s = initPicker({
      mode: 'rolling',
      weeksPerPage: 2,
      nowMs: sampleNow,
      tz: 'Asia/Ho_Chi_Minh',
      day: '2026-12-19',
    });
    const synced = syncToDay(s, '2027-01-12');
    expect(synced.page).toBe(2);
    expect(synced.month).toBe('2027-01');
  });

  it('syncToDay(null) resets to page 0 and the first horizon month', () => {
    const s = initPicker({
      mode: 'rolling',
      weeksPerPage: 2,
      nowMs: sampleNow,
      tz: 'Asia/Ho_Chi_Minh',
      day: '2027-01-12',
    });
    expect(s.page).toBe(2);
    const reset = syncToDay(s, null);
    expect(reset.page).toBe(0);
    expect(reset.month).toBe('2026-12');
  });

  it('withMode switches to month mode centered on the active day’s month (and back to rolling)', () => {
    const s = initPicker({
      mode: 'rolling',
      weeksPerPage: 2,
      nowMs: sampleNow,
      tz: 'Asia/Ho_Chi_Minh',
      day: '2026-12-19',
    });
    const desktop = withMode(s, 'month', '2027-01-05');
    expect(desktop.mode).toBe('month');
    expect(desktop.month).toBe('2027-01');
    const backToMobile = withMode(desktop, 'rolling', '2027-01-05');
    expect(backToMobile.mode).toBe('rolling');
    expect(backToMobile.page).toBe(1);
    const compact = withWeeksPerPage(backToMobile, 1, '2027-01-05');
    expect(compact.weeksPerPage).toBe(1);
    expect(isVisible(compact, '2027-01-05')).toBe(true);
  });

  it('withZone recomputes today, lastDate, and containing page when guest date shifts', () => {
    const earlyUtc = at('2026-12-18T02:00:00Z');
    const s = initPicker({
      mode: 'rolling',
      weeksPerPage: 2,
      nowMs: earlyUtc,
      tz: 'Asia/Ho_Chi_Minh',
      day: '2026-12-19',
    });
    expect(s.today).toBe('2026-12-18');
    expect(s.lastDate).toBe('2027-01-17');

    const la = withZone(s, earlyUtc, 'America/Los_Angeles', '2027-01-12');
    expect(la.today).toBe('2026-12-17');
    expect(la.lastDate).toBe('2027-01-16');
    expect(isVisible(la, '2027-01-12')).toBe(true);
    expect(la.page).toBe(2);
  });

  it('nextOpenAfter finds the first open date in a later page and returns null past the last open day', () => {
    const s = initPicker({
      mode: 'rolling',
      weeksPerPage: 2,
      nowMs: sampleNow,
      tz: 'Asia/Ho_Chi_Minh',
      day: '2026-12-19',
    });
    const open = new Set(['2026-12-19', '2027-01-12', '2027-01-15']);
    expect(nextOpenAfter('2027-01-10', s, open)).toBe('2027-01-12');
    expect(nextOpenAfter('2027-01-15', s, open)).toBeNull();
    expect(firstOpenIn('2026-12-28', '2027-01-10', open)).toBeNull();
  });

  it('step in month mode (desktop) changes month while preserving day and blocking steps past horizon', () => {
    const desktop = initPicker({
      mode: 'month',
      weeksPerPage: 2,
      nowMs: sampleNow,
      tz: 'Asia/Ho_Chi_Minh',
      day: '2026-12-19',
    });
    expect(desktop.month).toBe('2026-12');
    expect(canStep(desktop, -1)).toBe(false);
    expect(canStep(desktop, 1)).toBe(true);

    const open = new Set(['2026-12-19', '2027-01-04']);
    const next = step(desktop, 1, '2026-12-19', open);
    expect(next.state.month).toBe('2027-01');
    expect(next.day).toBe('2026-12-19');
    expect(canStep(next.state, 1)).toBe(false);

    const back = step(next.state, -1, '2026-12-19', open);
    expect(back.state.month).toBe('2026-12');
    expect(back.day).toBe('2026-12-19');
  });
});
