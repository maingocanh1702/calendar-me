// Pure UTC rolling-week date helper tests for slot-time-formatting.ts.
import { describe, expect, it } from 'vitest';
import {
  addDays,
  monthMarker,
  pageOf,
  rangeLabel,
  rangeTitle,
  rollingGrid,
  rollingPages,
  weekStart,
} from '../src/client/slot-time-formatting';

describe('rolling-week date helpers', () => {
  it('addDays adds days within the same month', () => {
    expect(addDays('2026-12-18', 1)).toBe('2026-12-19');
  });

  it('addDays crosses year boundary cleanly', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });

  it('addDays handles leap-year February 29', () => {
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
  });

  it('addDays supports negative offsets across year boundary', () => {
    expect(addDays('2027-01-01', -1)).toBe('2026-12-31');
  });

  it('weekStart returns Monday for a Friday', () => {
    expect(weekStart('2026-12-18')).toBe('2026-12-14');
  });

  it('weekStart returns the same date for a Monday', () => {
    expect(weekStart('2026-12-14')).toBe('2026-12-14');
  });

  it('weekStart returns the preceding Monday for a Sunday', () => {
    expect(weekStart('2026-12-20')).toBe('2026-12-14');
  });

  it('rollingPages builds 2-week pages covering a 30-day horizon across year end', () => {
    expect(rollingPages('2026-12-18', '2027-01-17', 2)).toEqual(['2026-12-14', '2026-12-28', '2027-01-11']);
  });

  it('rollingPages builds 1-week pages spaced 7 days apart', () => {
    const pages = rollingPages('2026-12-18', '2027-01-17', 1);
    expect(pages).toHaveLength(5);
    expect(pages).toEqual(['2026-12-14', '2026-12-21', '2026-12-28', '2027-01-04', '2027-01-11']);
  });

  it('rollingPages stops cleanly when horizon ends on a Sunday (no trailing empty page)', () => {
    const pages2w = rollingPages('2026-12-18', '2027-01-17', 2);
    const pages1w = rollingPages('2026-12-18', '2027-01-17', 1);
    expect(pages2w[pages2w.length - 1]).toBe('2027-01-11');
    expect(pages1w[pages1w.length - 1]).toBe('2027-01-11');
  });

  it('rollingGrid returns 7 × weeks non-null cells across year boundary', () => {
    const cells = rollingGrid('2026-12-28', 2, new Set());
    expect(cells).toHaveLength(14);
    expect(cells.every((c) => c !== null)).toBe(true);
    expect(cells[0]).toEqual({ date: '2026-12-28', day: 28, open: false });
    expect(cells[4]).toEqual({ date: '2027-01-01', day: 1, open: false });
    expect(cells[13]).toEqual({ date: '2027-01-10', day: 10, open: false });
  });

  it('rollingGrid marks only dates present in open as open: true', () => {
    const cells = rollingGrid('2026-12-28', 2, new Set(['2027-01-02']));
    expect(cells.filter((c) => c.open).map((c) => c.date)).toEqual(['2027-01-02']);
    expect(cells.find((c) => c.date === '2027-01-02')).toEqual({ date: '2027-01-02', day: 2, open: true });
  });

  it('rangeTitle formats a same-month range compactly', () => {
    expect(rangeTitle('2026-12-14', '2026-12-27')).toBe('Dec 14 – 27');
  });

  it('rangeTitle includes both month abbreviations across month/year boundary', () => {
    expect(rangeTitle('2026-12-28', '2027-01-10')).toBe('Dec 28 – Jan 10');
  });

  it('rangeLabel formats full screen-reader labels for same month, cross-month, and cross-year ranges', () => {
    expect(rangeLabel('2026-12-14', '2026-12-27')).toBe('December 14 to 27, 2026');
    expect(rangeLabel('2027-01-25', '2027-02-07')).toBe('January 25 to February 7, 2027');
    expect(rangeLabel('2026-12-28', '2027-01-10')).toBe('December 28, 2026 to January 10, 2027');
  });

  it('pageOf finds the containing page for a mid-page date', () => {
    const pages = rollingPages('2026-12-18', '2027-01-17', 2);
    expect(pageOf('2027-01-02', pages)).toBe(1);
  });

  it('pageOf clamps dates before the first page to 0 and after the last page to pages.length - 1', () => {
    const pages = rollingPages('2026-12-18', '2027-01-17', 2);
    expect(pageOf('2026-12-01', pages)).toBe(0);
    expect(pageOf('2027-03-01', pages)).toBe(2);
  });

  it('monthMarker returns uppercase 3-letter month only for day 1 of a month', () => {
    expect(monthMarker('2027-01-01')).toBe('JAN');
    expect(monthMarker('2027-01-02')).toBeNull();
  });
});
