// Pure unit tests for busy-rules.ts — date tokens, 1-line parser, RRULE builders,
// DST-safe occurrence expansion, formatting, and Telegram callback_data ≤ 64 UTF-8 bytes budget.
import { describe, expect, it } from 'vitest';
import { HOST_TIME_ZONE, OPEN_END_MIN, OPEN_START_MIN } from '../src/data/meet';
import {
  addCalendarDays,
  buildBusyRecurrence,
  buildCustomWeeklyRecurrence,
  buildDayTimeline,
  BUSY_DEFAULT_TITLE,
  BUSY_TITLE_MAX,
  cleanBusyTitle,
  clipAndMergeDayBusy,
  computeBlockableFreeGaps,
  expandBusyOccurrences,
  formatBusyDuration,
  formatBusyMinutes,
  formatBusySummaryLine,
  formatDayBusyRanges,
  formatDayTimeline,
  hasIntervalOverlap,
  isoWeekdayOf,
  isRangeFullyCovered,
  nextBusyStartMinAfter,
  overlappingIntervals,
  parseBusyCommand,
  resolveDateToken,
  subtractIntervals,
  zoneTimeToMs,
} from '../src/worker/lib/busy-rules';
import {
  busyCustomDaysMessage,
  busyDatePickerMessage,
  busyDurationPickerMessage,
  busyListMessage,
  busyRemoveConfirmMessage,
  busyRepeatMenuMessage,
  busyRetryPromptMessage,
  busyReviewMessage,
  busySavedMessage,
  busyStartPickerMessage,
} from '../src/worker/lib/telegram';
import { formatInZone, hostTimeToMs } from '../src/worker/lib/time';

const MIN = 60_000;
const HOUR = 60 * MIN;
// Fri 8 Jan 2027, 12:00 host time
const NOW = hostTimeToMs('2027-01-08', 12 * 60);
const TODAY = '2027-01-08';
const HORIZON = '2027-02-07';

describe('date token & calendar helpers (BR1–BR4)', () => {
  it('BR1 resolveDateToken supports today, tomorrow, tmr (case-insensitive) and real YYYY-MM-DD', () => {
    expect(resolveDateToken('today', TODAY)).toBe('2027-01-08');
    expect(resolveDateToken('TODAY', TODAY)).toBe('2027-01-08');
    expect(resolveDateToken('tomorrow', TODAY)).toBe('2027-01-09');
    expect(resolveDateToken('Tmr', TODAY)).toBe('2027-01-09');
    expect(resolveDateToken('2027-01-20', TODAY)).toBe('2027-01-20');
    expect(resolveDateToken('2027-02-30', TODAY)).toBeNull();
    expect(resolveDateToken('nextweek', TODAY)).toBeNull();
    expect(resolveDateToken('today', 'bad-date')).toBeNull();
  });

  it('BR2 addCalendarDays handles month ends, year rollover and leap years cleanly', () => {
    expect(addCalendarDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addCalendarDays('2027-01-01', -1)).toBe('2026-12-31');
    expect(addCalendarDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addCalendarDays('2028-02-28', 2)).toBe('2028-03-01');
    expect(addCalendarDays('2027-02-28', 1)).toBe('2027-03-01');
    expect(() => addCalendarDays('2027-02-30', 1)).toThrow(RangeError);
  });

  it('BR3 isoWeekdayOf returns Mon=1 .. Sun=7 accurately', () => {
    expect(isoWeekdayOf('2027-01-04')).toBe(1); // Mon
    expect(isoWeekdayOf('2027-01-05')).toBe(2); // Tue
    expect(isoWeekdayOf('2027-01-08')).toBe(5); // Fri
    expect(isoWeekdayOf('2027-01-09')).toBe(6); // Sat
    expect(isoWeekdayOf('2027-01-10')).toBe(7); // Sun
  });

  it('BR4 cleanBusyTitle strips control chars, collapses whitespace, defaults to Busy, enforces 120-char max', () => {
    expect(cleanBusyTitle(undefined)).toEqual({ ok: true, title: BUSY_DEFAULT_TITLE });
    expect(cleanBusyTitle('   \u0007\n\t  ')).toEqual({ ok: true, title: BUSY_DEFAULT_TITLE });
    expect(cleanBusyTitle('  Họp\u200B  team\nproduct  ')).toEqual({ ok: true, title: 'Họp team product' });
    expect(cleanBusyTitle('a'.repeat(BUSY_TITLE_MAX))).toEqual({ ok: true, title: 'a'.repeat(BUSY_TITLE_MAX) });
    expect(cleanBusyTitle('a'.repeat(BUSY_TITLE_MAX + 1))).toMatchObject({ ok: false });
  });
});

describe('parseBusyCommand (BR5–BR17)', () => {
  it('BR5 parses "list" case-insensitively', () => {
    expect(parseBusyCommand('list', NOW, HORIZON)).toEqual({ ok: true, kind: 'list' });
    expect(parseBusyCommand('  LIST ', NOW, HORIZON)).toEqual({ ok: true, kind: 'list' });
  });

  it('BR6 parses implicit today with HH:MM-HH:MM, single-digit hour, arbitrary minutes, and optional title', () => {
    const r1 = parseBusyCommand('14:00-16:00 Họp team sản phẩm', NOW, HORIZON);
    expect(r1).toEqual({
      ok: true,
      kind: 'block',
      block: {
        hostDate: TODAY,
        startMin: 14 * 60,
        endMin: 16 * 60,
        startUtc: hostTimeToMs(TODAY, 14 * 60),
        endUtc: hostTimeToMs(TODAY, 16 * 60),
        title: 'Họp team sản phẩm',
        recurrenceRule: null,
        recurrenceLabel: null,
        recurrenceEndUtc: hostTimeToMs(TODAY, 16 * 60),
        autoAdvanced: false,
      },
    });

    const r2 = parseBusyCommand('14:15-15:45', NOW, HORIZON);
    expect(r2).toMatchObject({
      ok: true,
      kind: 'block',
      block: { startMin: 14 * 60 + 15, endMin: 15 * 60 + 45, title: 'Busy' },
    });

    const r3 = parseBusyCommand('20:00-24:00 Late work', NOW, HORIZON);
    expect(r3).toMatchObject({
      ok: true,
      kind: 'block',
      block: { startMin: 20 * 60, endMin: 24 * 60, title: 'Late work' },
    });
  });

  it('BR7 parses explicit today, tomorrow, tmr, YYYY-MM-DD and keyword "all"', () => {
    const rToday = parseBusyCommand('today all Deep work', NOW, HORIZON);
    expect(rToday).toMatchObject({
      ok: true,
      kind: 'block',
      block: { hostDate: TODAY, startMin: OPEN_START_MIN, endMin: OPEN_END_MIN, title: 'Deep work' },
    });

    const rTmr = parseBusyCommand('tmr 9:30-11:00 Dentist', NOW, HORIZON);
    expect(rTmr).toMatchObject({
      ok: true,
      kind: 'block',
      block: { hostDate: '2027-01-09', startMin: 9 * 60 + 30, endMin: 11 * 60, title: 'Dentist' },
    });

    const rDate = parseBusyCommand('2027-01-20 all', NOW, HORIZON);
    expect(rDate).toMatchObject({
      ok: true,
      kind: 'block',
      block: { hostDate: '2027-01-20', startMin: OPEN_START_MIN, endMin: OPEN_END_MIN, title: 'Busy' },
    });
  });

  it('BR8 rejects single-day blocks in the past, past horizon, reversed times, or invalid times', () => {
    expect(parseBusyCommand('09:00-11:00 Past', NOW, HORIZON)).toMatchObject({ ok: false });
    expect(parseBusyCommand('10:00-12:00 Exactly now', NOW, HORIZON)).toMatchObject({ ok: false });
    expect(parseBusyCommand('2027-01-07 14:00-16:00 Yesterday', NOW, HORIZON)).toMatchObject({ ok: false });
    expect(parseBusyCommand('2027-02-08 14:00-16:00 Past horizon', NOW, HORIZON)).toMatchObject({ ok: false });
    expect(parseBusyCommand('16:00-14:00 Reversed', NOW, HORIZON)).toMatchObject({ ok: false });
    expect(parseBusyCommand('14:00-14:00 Zero', NOW, HORIZON)).toMatchObject({ ok: false });
    expect(parseBusyCommand('24:00-24:30 Bad', NOW, HORIZON)).toMatchObject({ ok: false });
    expect(parseBusyCommand('14:00-24:30 Bad end', NOW, HORIZON)).toMatchObject({ ok: false });
    expect(parseBusyCommand('2027-02-30 14:00-15:00 Fake date', NOW, HORIZON)).toMatchObject({ ok: false });
  });

  it('BR9 parses consecutive date ranges YYYY-MM-DD..YYYY-MM-DD into FREQ=DAILY;COUNT=N', () => {
    const r = parseBusyCommand('2027-01-10..2027-01-15 09:00-11:00 Retreat', NOW, HORIZON);
    expect(r).toEqual({
      ok: true,
      kind: 'block',
      block: {
        hostDate: '2027-01-10',
        startMin: 9 * 60,
        endMin: 11 * 60,
        startUtc: hostTimeToMs('2027-01-10', 9 * 60),
        endUtc: hostTimeToMs('2027-01-10', 11 * 60),
        title: 'Retreat',
        recurrenceRule: 'FREQ=DAILY;COUNT=6',
        recurrenceLabel: 'Daily · 6 days',
        recurrenceEndUtc: hostTimeToMs('2027-01-15', 11 * 60),
        autoAdvanced: false,
      },
    });
  });

  it('BR10 validates date range bounds (min 2 days, max 60 days, start within horizon, not past)', () => {
    expect(parseBusyCommand('2027-01-10..2027-01-10 09:00-10:00 One day', NOW, HORIZON)).toMatchObject({ ok: false });
    expect(parseBusyCommand('2027-01-15..2027-01-10 09:00-10:00 Reversed', NOW, HORIZON)).toMatchObject({ ok: false });
    expect(parseBusyCommand('2027-01-10..2027-03-11 09:00-10:00 61 days', NOW, HORIZON)).toMatchObject({ ok: false });
    expect(parseBusyCommand('2027-01-10..2027-03-10 09:00-10:00 60 days', NOW, HORIZON)).toMatchObject({
      ok: true,
      kind: 'block',
      block: { recurrenceRule: 'FREQ=DAILY;COUNT=60' },
    });
    expect(parseBusyCommand('2027-01-08..2027-01-10 09:00-11:00 Past start', NOW, HORIZON)).toMatchObject({ ok: false });
  });

  it('BR11 parses daily with x<N>, x<N>d, x<N>w, until YYYY-MM-DD, and ongoing', () => {
    const rCount = parseBusyCommand('daily 14:00-15:00 x5d Writing', NOW, HORIZON);
    expect(rCount).toMatchObject({
      ok: true,
      kind: 'block',
      block: {
        hostDate: TODAY,
        recurrenceRule: 'FREQ=DAILY;COUNT=5',
        recurrenceEndUtc: hostTimeToMs('2027-01-12', 15 * 60),
        title: 'Writing',
        autoAdvanced: false,
      },
    });

    const rNoSuffix = parseBusyCommand('daily 14:00-15:00 x3 Reading', NOW, HORIZON);
    expect(rNoSuffix).toMatchObject({
      ok: true,
      kind: 'block',
      block: { recurrenceRule: 'FREQ=DAILY;COUNT=3', title: 'Reading' },
    });

    const rUntil = parseBusyCommand('daily 14:00-15:00 until 2027-01-20 Sprint', NOW, HORIZON);
    expect(rUntil).toMatchObject({
      ok: true,
      kind: 'block',
      block: {
        hostDate: TODAY,
        recurrenceRule: expect.stringMatching(/^FREQ=DAILY;UNTIL=\d{8}T\d{6}Z$/),
        recurrenceEndUtc: hostTimeToMs('2027-01-20', 15 * 60),
        title: 'Sprint',
      },
    });

    const rOngoing = parseBusyCommand('daily 14:00-15:00 Focus block', NOW, HORIZON);
    expect(rOngoing).toMatchObject({
      ok: true,
      kind: 'block',
      block: { recurrenceRule: 'FREQ=DAILY', recurrenceEndUtc: null, title: 'Focus block' },
    });
  });

  it('BR12 auto-advances recurring start date when today time already passed (Fri 12:00 + weekdays 09:00-09:30 -> next Mon)', () => {
    const r = parseBusyCommand('weekdays 09:00-09:30 Standup', NOW, HORIZON);
    expect(r).toEqual({
      ok: true,
      kind: 'block',
      block: {
        hostDate: '2027-01-11', // Monday!
        startMin: 9 * 60,
        endMin: 9 * 60 + 30,
        startUtc: hostTimeToMs('2027-01-11', 9 * 60),
        endUtc: hostTimeToMs('2027-01-11', 9 * 60 + 30),
        title: 'Standup',
        recurrenceRule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR',
        recurrenceLabel: 'Weekdays · ongoing',
        recurrenceEndUtc: null,
        autoAdvanced: true,
      },
    });

    // Weekly on Fri when 09:00-10:00 passed -> next Fri 2027-01-15
    const rWeekly = parseBusyCommand('weekly 09:00-10:00 x4w Review', NOW, HORIZON);
    expect(rWeekly).toMatchObject({
      ok: true,
      kind: 'block',
      block: {
        hostDate: '2027-01-15',
        recurrenceRule: expect.stringMatching(/^FREQ=WEEKLY;BYDAY=FR;UNTIL=/),
        recurrenceEndUtc: hostTimeToMs('2027-02-05', 10 * 60),
        autoAdvanced: true,
        title: 'Review',
      },
    });
  });

  it('BR13 auto-advances weekdays run on Sunday morning to Monday', () => {
    const sundayMorning = hostTimeToMs('2027-01-10', 8 * 60);
    const r = parseBusyCommand('weekdays 09:00-10:00 Focus', sundayMorning, '2027-02-09');
    expect(r).toMatchObject({
      ok: true,
      kind: 'block',
      block: { hostDate: '2027-01-11', autoAdvanced: true },
    });
  });

  it('BR14 parses custom weekday list mon,wed,fri (dedupes & sorts Mon->Sun, case-insensitive)', () => {
    const r = parseBusyCommand('FRI,mo,wed,fri 14:00-15:00 x4w Gym', NOW, HORIZON);
    expect(r).toMatchObject({
      ok: true,
      kind: 'block',
      block: {
        hostDate: '2027-01-08', // Fri 14:00 hasn't passed at 12:00
        recurrenceRule: expect.stringMatching(/^FREQ=WEEKLY;BYDAY=MO,WE,FR;UNTIL=/),
        recurrenceLabel: 'Weekly (Mon, Wed, Fri) · 4 weeks',
        title: 'Gym',
        autoAdvanced: false,
      },
    });
  });

  it('BR15 rejects invalid repeat counts, out-of-range until dates, inherited Object keys as weekdays, and title > 120 chars', () => {
    expect(parseBusyCommand('daily 14:00-15:00 x1d Too few', NOW, HORIZON)).toMatchObject({ ok: false });
    expect(parseBusyCommand('daily 14:00-15:00 x61d Too many', NOW, HORIZON)).toMatchObject({ ok: false });
    expect(parseBusyCommand('weekdays 14:00-15:00 x27w Too many', NOW, HORIZON)).toMatchObject({ ok: false });
    expect(parseBusyCommand('weekdays 14:00-15:00 x5d Wrong unit', NOW, HORIZON)).toMatchObject({ ok: false });
    expect(parseBusyCommand('daily 14:00-15:00 until 2027-01-07 Past', NOW, HORIZON)).toMatchObject({ ok: false });
    expect(parseBusyCommand('daily 14:00-15:00 until 2027-09-01 Too far', NOW, HORIZON)).toMatchObject({ ok: false });
    expect(parseBusyCommand('daily 14:00-15:00 until', NOW, HORIZON)).toMatchObject({ ok: false });
    expect(parseBusyCommand('constructor all', NOW, HORIZON)).toMatchObject({ ok: false });
    expect(parseBusyCommand('__proto__ 14:00-15:00', NOW, HORIZON)).toMatchObject({ ok: false });
    expect(parseBusyCommand('toString,valueOf 14:00-15:00', NOW, HORIZON)).toMatchObject({ ok: false });
    expect(parseBusyCommand(`14:00-15:00 ${'x'.repeat(121)}`, NOW, HORIZON)).toMatchObject({ ok: false });
  });

  it('BR16 does not confuse titles starting with X- (like "X-ray appointment") with x<N> repeat count', () => {
    const r = parseBusyCommand('daily 14:00-15:00 X-ray check', NOW, HORIZON);
    expect(r).toMatchObject({
      ok: true,
      kind: 'block',
      block: { recurrenceRule: 'FREQ=DAILY', recurrenceEndUtc: null, title: 'X-ray check' },
    });
  });

  it('BR17 keeps ongoing today slot when now is mid-block (endMin > now)', () => {
    const midSlot = hostTimeToMs('2027-01-08', 9 * 60 + 15);
    const r = parseBusyCommand('weekdays 09:00-09:30 Standup', midSlot, HORIZON);
    expect(r).toMatchObject({
      ok: true,
      kind: 'block',
      block: { hostDate: '2027-01-08', autoAdvanced: false },
    });
  });
});

describe('buildBusyRecurrence & buildCustomWeeklyRecurrence (BR18–BR21)', () => {
  it('BR18 builds once, d3, d5, d7 presets accurately', () => {
    const once = buildBusyRecurrence('once', '2027-01-12', 14 * 60, 16 * 60);
    expect(once).toEqual({
      hostDate: '2027-01-12',
      startUtc: hostTimeToMs('2027-01-12', 14 * 60),
      endUtc: hostTimeToMs('2027-01-12', 16 * 60),
      rule: null,
      label: null,
      endUtcSeries: hostTimeToMs('2027-01-12', 16 * 60),
      adjustedDate: false,
    });

    const d5 = buildBusyRecurrence('d5', '2027-01-12', 14 * 60, 16 * 60);
    expect(d5.rule).toBe('FREQ=DAILY;COUNT=5');
    expect(d5.endUtcSeries).toBe(hostTimeToMs('2027-01-16', 16 * 60));
    expect(d5.adjustedDate).toBe(false);
  });

  it('BR19 shifts Saturday/Sunday to next Monday for wd4 and wd0 presets', () => {
    const sat = buildBusyRecurrence('wd4', '2027-01-09', 9 * 60, 10 * 60);
    expect(sat.hostDate).toBe('2027-01-11'); // Monday
    expect(sat.adjustedDate).toBe(true);
    expect(sat.rule).toMatch(/^FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;UNTIL=/);
    expect(sat.endUtcSeries).toBe(hostTimeToMs('2027-02-05', 10 * 60)); // Fri of week 4

    const sun = buildBusyRecurrence('wd0', '2027-01-10', 9 * 60, 10 * 60);
    expect(sun.hostDate).toBe('2027-01-11');
    expect(sun.adjustedDate).toBe(true);
    expect(sun.rule).toBe('FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR');
    expect(sun.endUtcSeries).toBeNull();
  });

  it('BR20 builds wk4 and wk0 for the chosen day weekday', () => {
    const wk4 = buildBusyRecurrence('wk4', '2027-01-12', 10 * 60, 11 * 60); // Tue
    expect(wk4.rule).toMatch(/^FREQ=WEEKLY;BYDAY=TU;UNTIL=/);
    expect(wk4.label).toBe('Weekly (Tue) · 4 weeks');
    expect(wk4.endUtcSeries).toBe(hostTimeToMs('2027-02-02', 11 * 60)); // 4th Tue

    const wk0 = buildBusyRecurrence('wk0', '2027-01-12', 10 * 60, 11 * 60);
    expect(wk0.rule).toBe('FREQ=WEEKLY;BYDAY=TU');
    expect(wk0.endUtcSeries).toBeNull();
  });

  it('BR21 buildCustomWeeklyRecurrence handles arbitrary bitmask, weeks 0/4/8, date adjustment, and rejects invalid input', () => {
    // Tue + Thu (bits 1 and 3 = 10) starting on Mon 2027-01-11 -> adjusts to Tue 2027-01-12
    const mask = (1 << 1) | (1 << 3);
    const built = buildCustomWeeklyRecurrence(mask, 4, '2027-01-11', 15 * 60, 16 * 60);
    expect(built.hostDate).toBe('2027-01-12');
    expect(built.adjustedDate).toBe(true);
    expect(built.rule).toMatch(/^FREQ=WEEKLY;BYDAY=TU,TH;UNTIL=/);
    expect(built.label).toBe('Weekly (Tue, Thu) · 4 weeks');
    expect(built.endUtcSeries).toBe(hostTimeToMs('2027-02-04', 16 * 60));

    const ongoing = buildCustomWeeklyRecurrence(mask, 0, '2027-01-12', 15 * 60, 16 * 60);
    expect(ongoing.rule).toBe('FREQ=WEEKLY;BYDAY=TU,TH');
    expect(ongoing.endUtcSeries).toBeNull();
    expect(ongoing.adjustedDate).toBe(false);

    expect(() => buildCustomWeeklyRecurrence(0, 4, '2027-01-12', 600, 660)).toThrow(RangeError);
    expect(() => buildCustomWeeklyRecurrence(128, 4, '2027-01-12', 600, 660)).toThrow(RangeError);
  });
});

describe('expandBusyOccurrences (BR22–BR28)', () => {
  it('BR22 expands one-off block with exact half-open [fromMs, toMs) overlap semantics', () => {
    const block = {
      start_utc: hostTimeToMs('2027-01-12', 14 * 60),
      end_utc: hostTimeToMs('2027-01-12', 16 * 60),
      recurrence_rule: null,
      recurrence_end_utc: hostTimeToMs('2027-01-12', 16 * 60),
    };
    expect(expandBusyOccurrences(block, block.start_utc - HOUR, block.start_utc)).toEqual([]);
    expect(expandBusyOccurrences(block, block.end_utc, block.end_utc + HOUR)).toEqual([]);
    expect(expandBusyOccurrences(block, block.start_utc + MIN, block.end_utc - MIN)).toEqual([
      { start: block.start_utc, end: block.end_utc },
    ]);
  });

  it('BR23 expands FREQ=DAILY;COUNT=N accurately across year boundary', () => {
    const built = buildBusyRecurrence('d5', '2026-12-30', 10 * 60, 11 * 60);
    const occs = expandBusyOccurrences(
      { start_utc: built.startUtc, end_utc: built.endUtc, recurrence_rule: built.rule, recurrence_end_utc: built.endUtcSeries },
      hostTimeToMs('2026-12-29', 0),
      hostTimeToMs('2027-01-10', 0),
    );
    expect(occs.map((o) => formatInZone(o.start, HOST_TIME_ZONE))).toEqual([
      '2026-12-30 10:00',
      '2026-12-31 10:00',
      '2027-01-01 10:00',
      '2027-01-02 10:00',
      '2027-01-03 10:00',
    ]);
  });

  it('BR24 expands FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;UNTIL=... to exact 20 weekdays for wd4', () => {
    const built = buildBusyRecurrence('wd4', '2027-01-11', 9 * 60, 9 * 60 + 30);
    const occs = expandBusyOccurrences(
      { start_utc: built.startUtc, end_utc: built.endUtc, recurrence_rule: built.rule, recurrence_end_utc: built.endUtcSeries },
      hostTimeToMs('2027-01-01', 0),
      hostTimeToMs('2027-03-01', 0),
    );
    expect(occs).toHaveLength(20);
    expect(formatInZone(occs[0].start, HOST_TIME_ZONE)).toBe('2027-01-11 09:00');
    expect(formatInZone(occs[19].start, HOST_TIME_ZONE)).toBe('2027-02-05 09:00');
    for (const o of occs) {
      const dow = isoWeekdayOf(formatInZone(o.start, HOST_TIME_ZONE).slice(0, 10));
      expect(dow).toBeLessThanOrEqual(5);
    }
  });

  it('BR25 expands ongoing weekly series efficiently 3 years in the future', () => {
    const built = buildCustomWeeklyRecurrence((1 << 0) | (1 << 2) | (1 << 4), 0, '2027-01-04', 14 * 60, 15 * 60);
    const occs = expandBusyOccurrences(
      { start_utc: built.startUtc, end_utc: built.endUtc, recurrence_rule: built.rule, recurrence_end_utc: null },
      hostTimeToMs('2030-01-07', 0), // Mon 7 Jan 2030
      hostTimeToMs('2030-01-14', 0), // next Mon exclusive
    );
    expect(occs.map((o) => formatInZone(o.start, HOST_TIME_ZONE))).toEqual([
      '2030-01-07 14:00', // Mon
      '2030-01-09 14:00', // Wed
      '2030-01-11 14:00', // Fri
    ]);
  });

  it('BR26 stays DST-safe across US spring-forward (2027-03-14) and fall-back (2027-11-07) in America/New_York', () => {
    const ny = 'America/New_York';
    // Spring-forward: Fri Mar 12 -> Mon Mar 15 2027 at 09:00–10:00 NY
    const springStart = zoneTimeToMs('2027-03-12', 9 * 60, ny);
    const springBlock = {
      start_utc: springStart,
      end_utc: springStart + HOUR,
      recurrence_rule: 'FREQ=DAILY;COUNT=4',
      recurrence_end_utc: null,
    };
    const springOccs = expandBusyOccurrences(
      springBlock,
      zoneTimeToMs('2027-03-12', 0, ny),
      zoneTimeToMs('2027-03-17', 0, ny),
      ny,
    );
    // Wall clock stays 09:00 local every day while UTC shifts 14:00Z -> 13:00Z on Mar 14!
    expect(springOccs.map((o) => formatInZone(o.start, ny))).toEqual([
      '2027-03-12 09:00',
      '2027-03-13 09:00',
      '2027-03-14 09:00',
      '2027-03-15 09:00',
    ]);
    expect(springOccs.map((o) => new Date(o.start).toISOString())).toEqual([
      '2027-03-12T14:00:00.000Z',
      '2027-03-13T14:00:00.000Z',
      '2027-03-14T13:00:00.000Z',
      '2027-03-15T13:00:00.000Z',
    ]);

    // Fall-back: Sat Nov 6 -> Mon Nov 8 2027 at 09:00–10:00 NY (UTC shifts 13:00Z -> 14:00Z on Nov 7)
    const fallStart = zoneTimeToMs('2027-11-06', 9 * 60, ny);
    const fallOccs = expandBusyOccurrences(
      { start_utc: fallStart, end_utc: fallStart + HOUR, recurrence_rule: 'FREQ=DAILY;COUNT=3', recurrence_end_utc: null },
      zoneTimeToMs('2027-11-06', 0, ny),
      zoneTimeToMs('2027-11-10', 0, ny),
      ny,
    );
    expect(fallOccs.map((o) => formatInZone(o.start, ny))).toEqual([
      '2027-11-06 09:00',
      '2027-11-07 09:00',
      '2027-11-08 09:00',
    ]);
    expect(fallOccs.map((o) => new Date(o.start).toISOString())).toEqual([
      '2027-11-06T13:00:00.000Z',
      '2027-11-07T14:00:00.000Z',
      '2027-11-08T14:00:00.000Z',
    ]);
  });

  it('BR27 expands FREQ=WEEKLY with COUNT and handles invalid/empty windows safely', () => {
    const start = hostTimeToMs('2027-01-04', 10 * 60); // Mon
    const occs = expandBusyOccurrences(
      { start_utc: start, end_utc: start + HOUR, recurrence_rule: 'FREQ=WEEKLY;BYDAY=MO,WE;COUNT=3', recurrence_end_utc: null },
      hostTimeToMs('2027-01-01', 0),
      hostTimeToMs('2027-02-01', 0),
    );
    expect(occs.map((o) => formatInZone(o.start, HOST_TIME_ZONE))).toEqual([
      '2027-01-04 10:00',
      '2027-01-06 10:00',
      '2027-01-11 10:00',
    ]);
    expect(expandBusyOccurrences({ start_utc: start, end_utc: start + HOUR }, start, start)).toEqual([]);
  });

  it('BR28 formats duration, minutes, summary line, and verifies every /busy callback_data stays ≤ 64 UTF-8 bytes', () => {
    expect(formatBusyMinutes(0)).toBe('00:00');
    expect(formatBusyMinutes(1440)).toBe('24:00');
    expect(formatBusyDuration(0, 30 * MIN)).toBe('30m');
    expect(formatBusyDuration(0, 60 * MIN)).toBe('1h');
    expect(formatBusyDuration(0, 90 * MIN)).toBe('1h 30m');
    expect(formatBusyDuration(0, 480 * MIN)).toBe('8h');

    const start = hostTimeToMs('2027-01-12', 14 * 60);
    expect(formatBusySummaryLine({ start_utc: start, end_utc: start + 2 * HOUR, title: 'Focus work', recurrence_label: null })).toBe(
      'Tue 12 Jan · 14:00–16:00 — Focus work',
    );
    expect(
      formatBusySummaryLine({
        start_utc: hostTimeToMs('2027-01-12', 22 * 60),
        end_utc: hostTimeToMs('2027-01-12', 24 * 60),
        title: 'Late block',
        recurrence_label: null,
      }),
    ).toBe('Tue 12 Jan · 22:00–24:00 — Late block');
    expect(
      formatBusySummaryLine({
        start_utc: start,
        end_utc: start + HOUR,
        title: 'Standup',
        recurrence_label: 'Weekdays · ongoing',
      }),
    ).toBe('Tue 12 Jan · 14:00–15:00 (Weekdays · ongoing) — Standup');

    const enc = new TextEncoder();
    const maxPublicId = 'a'.repeat(22); // 16-byte base64url public_id
    const maxOpId = 'o'.repeat(16);
    const sampleDraft = {
      tg_message_id: 500,
      op_id: maxOpId,
      step: 'review' as const,
      revision: 9999,
      claimed_at: null,
      last_callback_id: null,
      op_public_id: maxPublicId,
      host_date: '2027-12-31',
      start_min: 14 * 60,
      end_min: 16 * 60,
      start_utc: hostTimeToMs('2027-12-31', 14 * 60),
      end_utc: hostTimeToMs('2027-12-31', 16 * 60),
      recurrence_rule: 'FREQ=WEEKLY;BYDAY=MO,WE,FR',
      recurrence_end_utc: null,
      recurrence_label: 'Weekly (Mon, Wed, Fri) · ongoing',
      custom_days_mask: 21,
      custom_weeks: 0,
      created_at: NOW,
      expires_at: NOW + 1_800_000,
    };
    const sampleBlock = {
      id: 1,
      public_id: maxPublicId,
      status: 'active' as const,
      start_utc: sampleDraft.start_utc,
      end_utc: sampleDraft.end_utc,
      title: 'T'.repeat(120),
      recurrence_rule: sampleDraft.recurrence_rule,
      recurrence_label: sampleDraft.recurrence_label,
      recurrence_end_utc: null,
      gcal_event_id: 'mb' + 'a'.repeat(32),
      tg_message_id: 500,
      dedup_key: 'cmd:999',
      created_at: NOW,
      claimed_at: null,
      removed_at: null,
    };
    const manyActive = Array.from({ length: 15 }, (_, i) => ({
      ...sampleBlock,
      id: i + 1,
      public_id: `${maxPublicId.slice(0, 19)}_${i}`,
    }));
    const manyPending = Array.from({ length: 8 }, (_, i) => ({
      ...sampleBlock,
      id: 100 + i,
      status: 'creating' as const,
      public_id: `${maxPublicId.slice(0, 19)}p${i}`,
    }));
    const busyOnDec31 = {
      intervals: [
        { start: hostTimeToMs('2027-12-31', 9 * 60), end: hostTimeToMs('2027-12-31', 10 * 60) },
        { start: hostTimeToMs('2027-12-31', 15 * 60 + 45), end: hostTimeToMs('2027-12-31', 16 * 60 + 30) },
      ],
    };
    const generatedMessages = [
      busyDatePickerMessage('2027-12-01', 2, 12, maxOpId),
      busyStartPickerMessage('2027-12-31', NOW, maxOpId, busyOnDec31, false),
      busyStartPickerMessage('2027-12-31', NOW, maxOpId, busyOnDec31, true),
      busyDurationPickerMessage('2027-12-31', 14 * 60, NOW, maxOpId, busyOnDec31),
      busyReviewMessage(sampleDraft, []),
      busyRepeatMenuMessage(sampleDraft),
      busyCustomDaysMessage(sampleDraft),
      busySavedMessage(sampleBlock, []),
      busyRemoveConfirmMessage(sampleBlock, false),
      busyRemoveConfirmMessage(sampleBlock, true),
      busyRetryPromptMessage(sampleBlock),
      busyListMessage(manyActive, manyPending, 0, 0),
    ];
    let checked = 0;
    for (const msg of generatedMessages) {
      for (const row of msg.reply_markup.inline_keyboard) {
        for (const btn of row) {
          if ('callback_data' in btn && typeof btn.callback_data === 'string') {
            checked += 1;
            expect(enc.encode(btn.callback_data).byteLength, btn.callback_data).toBeLessThanOrEqual(64);
          }
        }
      }
    }
    expect(checked).toBeGreaterThanOrEqual(40);
  });

  it('BR28 busyDurationPickerMessage offers 30-min steps up to 5h, deduplicates Until 17:00, and clips at 24:00', () => {
    const op = 'opdur01';
    const from9 = busyDurationPickerMessage('2027-01-12', 9 * 60, NOW, op);
    expect(from9.reply_markup.inline_keyboard).toEqual([
      [
        { text: '30m (→ 09:30)', callback_data: `b:e:2027-01-12:540:570:${op}` },
        { text: '1h (→ 10:00)', callback_data: `b:e:2027-01-12:540:600:${op}` },
      ],
      [
        { text: '1.5h (→ 10:30)', callback_data: `b:e:2027-01-12:540:630:${op}` },
        { text: '2h (→ 11:00)', callback_data: `b:e:2027-01-12:540:660:${op}` },
      ],
      [
        { text: '2.5h (→ 11:30)', callback_data: `b:e:2027-01-12:540:690:${op}` },
        { text: '3h (→ 12:00)', callback_data: `b:e:2027-01-12:540:720:${op}` },
      ],
      [
        { text: '3.5h (→ 12:30)', callback_data: `b:e:2027-01-12:540:750:${op}` },
        { text: '4h (→ 13:00)', callback_data: `b:e:2027-01-12:540:780:${op}` },
      ],
      [
        { text: '4.5h (→ 13:30)', callback_data: `b:e:2027-01-12:540:810:${op}` },
        { text: '5h (→ 14:00)', callback_data: `b:e:2027-01-12:540:840:${op}` },
      ],
      [{ text: 'Until 17:00', callback_data: `b:e:2027-01-12:540:1020:${op}` }],
      [
        { text: '← Start time', callback_data: `b:dt:2027-01-12:${op}` },
        { text: 'Cancel', callback_data: `b:x:${op}` },
      ],
    ]);

    // Starting at 12:00: 5h already lands on 17:00 so "Until 17:00" is not duplicated.
    const from12 = busyDurationPickerMessage('2027-01-12', 12 * 60, NOW, op);
    const labels12 = from12.reply_markup.inline_keyboard.flat().map((b) => b.text);
    expect(labels12).toContain('5h (→ 17:00)');
    expect(labels12).not.toContain('Until 17:00');

    // Starting at 20:00: options past 24:00 (4.5h, 5h) are omitted.
    const from20 = busyDurationPickerMessage('2027-01-12', 20 * 60, NOW, op);
    const labels20 = from20.reply_markup.inline_keyboard.flat().map((b) => b.text);
    expect(labels20).toContain('4h (→ 24:00)');
    expect(labels20).not.toContain('4.5h (→ 24:30)');
    expect(labels20).not.toContain('5h (→ 25:00)');
  });

  it('BR29 clipAndMergeDayBusy, formatDayBusyRanges, and nextBusyStartMinAfter handle multi-day, adjacent, sub-minute, and overnight events', () => {
    const day = '2027-01-12';
    const raw = [
      { start: hostTimeToMs('2027-01-11', 22 * 60), end: hostTimeToMs(day, 9 * 60 + 30) },
      { start: hostTimeToMs(day, 9 * 60 + 30), end: hostTimeToMs(day, 10 * 60 + 30) },
      { start: hostTimeToMs(day, 14 * 60 + 30), end: hostTimeToMs(day, 15 * 60 + 30) },
      { start: hostTimeToMs(day, 14 * 60), end: hostTimeToMs(day, 15 * 60) },
      { start: hostTimeToMs(day, 22 * 60), end: hostTimeToMs('2027-01-13', 2 * 60) },
      { start: hostTimeToMs(day, 12 * 60), end: hostTimeToMs(day, 12 * 60) },
      { start: hostTimeToMs('2027-01-14', 9 * 60), end: hostTimeToMs('2027-01-14', 10 * 60) },
    ];
    const merged = clipAndMergeDayBusy(day, raw);
    expect(merged).toEqual([
      { start: hostTimeToMs(day, 0), end: hostTimeToMs(day, 10 * 60 + 30) },
      { start: hostTimeToMs(day, 14 * 60), end: hostTimeToMs(day, 15 * 60 + 30) },
      { start: hostTimeToMs(day, 22 * 60), end: hostTimeToMs(day, 24 * 60) },
    ]);
    expect(formatDayBusyRanges(day, merged)).toBe('00:00–10:30, 14:00–15:30, 22:00–24:00');
    expect(isRangeFullyCovered(hostTimeToMs(day, 9 * 60), hostTimeToMs(day, 9 * 60 + 30), merged)).toBe(true);
    expect(isRangeFullyCovered(hostTimeToMs(day, 10 * 60 + 30), hostTimeToMs(day, 11 * 60), merged)).toBe(false);
    expect(hasIntervalOverlap(hostTimeToMs(day, 13 * 60), hostTimeToMs(day, 14 * 60 + 30), merged)).toBe(true);
    expect(overlappingIntervals(hostTimeToMs(day, 13 * 60), hostTimeToMs(day, 14 * 60 + 30), merged)).toEqual([
      { start: hostTimeToMs(day, 14 * 60), end: hostTimeToMs(day, 15 * 60 + 30) },
    ]);
    expect(nextBusyStartMinAfter(day, 10 * 60 + 30, merged)).toBe(14 * 60);
    expect(nextBusyStartMinAfter(day, 9 * 60, merged)).toBeNull();

    const allDay = clipAndMergeDayBusy(day, [{ start: hostTimeToMs('2027-01-11', 0), end: hostTimeToMs('2027-01-13', 0) }]);
    expect(formatDayBusyRanges(day, allDay)).toBe('All day (00:00–24:00)');

    const subMin = clipAndMergeDayBusy(day, [
      { start: hostTimeToMs(day, 10 * 60) + 15_000, end: hostTimeToMs(day, 10 * 60) + 45_000 },
    ]);
    expect(formatDayBusyRanges(day, subMin)).toBe('10:00–10:01');
  });

  it('BR30 busyStartPickerMessage hides covered busy slots by default, shows 🔴/🟢 timeline + 1-tap gap shortcuts + 3-col ⛔/🟢 showAll, and fails open', () => {
    const day = '2027-01-12';
    const op = 'opcal01';
    const cal = {
      intervals: [
        { start: hostTimeToMs(day, 8 * 60 + 30), end: hostTimeToMs(day, 12 * 60) },
        { start: hostTimeToMs(day, 13 * 60 + 30), end: hostTimeToMs(day, 16 * 60) },
      ],
      events: [
        { start: hostTimeToMs(day, 8 * 60 + 30), end: hostTimeToMs(day, 10 * 60), summary: 'Weekly sync' },
        { start: hostTimeToMs(day, 10 * 60), end: hostTimeToMs(day, 12 * 60), summary: 'Deep work' },
      ],
    };

    const freeView = busyStartPickerMessage(day, NOW, op, cal, false);
    const freeFlat = freeView.reply_markup.inline_keyboard.flat();
    const freeLabels = freeFlat.map((b) => b.text);
    expect(freeView.text).toContain('🔴 08:30–10:00 · Weekly sync (1h 30m)');
    expect(freeView.text).toContain('🔴 10:00–12:00 · Deep work (2h)');
    expect(freeView.text).toContain('🟢 12:00–13:30 · Free (1h 30m)');
    expect(freeView.text).toContain('🔴 13:30–16:00 · Busy (2h 30m)');
    expect(freeView.text).toContain('🟢 16:00–17:00 · Free (1h)');
    expect(freeLabels).not.toContain('⛔ 09:00');
    expect(freeLabels).not.toContain('🟢 09:00');
    expect(freeLabels).toContain('🟢 12:00');
    expect(freeLabels).toContain('🟢 12:30');
    expect(freeLabels).toContain('🟢 13:00');
    expect(freeLabels).not.toContain('🟢 13:30');
    expect(freeLabels).toContain('🟢 16:00');
    expect(freeFlat).toContainEqual({
      text: '⛔ Block 12:00–13:30 (1h 30m)',
      callback_data: `b:e:${day}:720:810:${op}`,
    });
    expect(freeFlat).toContainEqual({
      text: '⛔ Block 16:00–17:00 (1h)',
      callback_data: `b:e:${day}:960:1020:${op}`,
    });
    expect(freeLabels).toContain('Full day (09:00–17:00)');
    expect(freeFlat).toContainEqual({
      text: 'Show all times (incl. busy)',
      callback_data: `b:dta:${day}:${op}`,
    });

    const allView = busyStartPickerMessage(day, NOW, op, cal, true);
    const allLabels = allView.reply_markup.inline_keyboard.flat().map((b) => b.text);
    expect(allView.text).toContain('Showing all times (⛔ busy · 🟢 free).');
    expect(allLabels).toContain('⛔ 09:00');
    expect(allLabels).toContain('⛔ 11:30');
    expect(allLabels).toContain('🟢 12:00');
    expect(allLabels).toContain('⛔ 13:30');
    expect(allLabels).toContain('🟢 16:00');
    expect(allView.reply_markup.inline_keyboard[0]).toHaveLength(3);
    expect(allView.reply_markup.inline_keyboard.flat()).toContainEqual({
      text: 'Free times only',
      callback_data: `b:dt:${day}:${op}`,
    });

    const fullDayBusy = busyStartPickerMessage(day, NOW, op, {
      intervals: [{ start: hostTimeToMs(day, 9 * 60), end: hostTimeToMs(day, 17 * 60) }],
    });
    const fullBusyLabels = fullDayBusy.reply_markup.inline_keyboard.flat().map((b) => b.text);
    expect(fullDayBusy.text).toContain('All remaining open hours are already busy');
    expect(fullBusyLabels).not.toContain('Full day (09:00–17:00)');
    expect(fullBusyLabels).toContain('Show all times (incl. busy)');

    const unavailable = busyStartPickerMessage(day, NOW, op, { intervals: [], unavailable: true });
    expect(unavailable.text).toContain('Couldn’t load Google Calendar busy times');
    expect(unavailable.reply_markup.inline_keyboard.flat().map((b) => b.text)).toContain('09:00');
  });

  it('BR31 busyDurationPickerMessage renders 🔴/🟢 timeline, marks overlapping durations with ⚠️, and adds Until HH:MM (next busy) shortcut', () => {
    const day = '2027-01-12';
    const op = 'opdur02';
    const cal = {
      intervals: [
        { start: hostTimeToMs(day, 11 * 60 + 45), end: hostTimeToMs(day, 12 * 60 + 30) },
        { start: hostTimeToMs(day, 15 * 60), end: hostTimeToMs(day, 16 * 60) },
      ],
      events: [
        { start: hostTimeToMs(day, 11 * 60 + 45), end: hostTimeToMs(day, 12 * 60 + 30), summary: 'Lunch with Alex' },
      ],
    };
    const msg = busyDurationPickerMessage(day, 10 * 60, NOW, op, cal);
    const flat = msg.reply_markup.inline_keyboard.flat();
    const labels = flat.map((b) => b.text);
    expect(msg.text).toContain('🔴 11:45–12:30 · Lunch with Alex (45m)');
    expect(msg.text).toContain('🔴 15:00–16:00 · Busy (1h)');
    expect(msg.text).toContain('⚠️ = overlaps existing Calendar busy time');
    expect(labels).toContain('30m (→ 10:30)');
    expect(labels).toContain('1.5h (→ 11:30)');
    expect(labels).toContain('2h (→ 12:00) ⚠️');
    expect(labels).toContain('Until 17:00 ⚠️');
    expect(msg.reply_markup.inline_keyboard).toContainEqual([
      { text: 'Until 11:45 (next busy)', callback_data: `b:e:${day}:600:705:${op}` },
    ]);
  });

  it('BR32 buildDayTimeline, formatDayTimeline, subtractIntervals, and computeBlockableFreeGaps keep freeBusy authoritative, preserve emoji boundaries, and handle mid-day gaps', () => {
    const day = '2027-01-12';
    const mergedBusy = clipAndMergeDayBusy(day, [
      { start: hostTimeToMs(day, 9 * 60), end: hostTimeToMs(day, 11 * 60) },
      { start: hostTimeToMs(day, 14 * 60), end: hostTimeToMs(day, 15 * 60) },
    ]);
    const rawEvents = [
      { start: hostTimeToMs(day, 9 * 60), end: hostTimeToMs(day, 10 * 60), summary: `${'A'.repeat(30)}🚀 launch review` },
      { start: hostTimeToMs(day, 9 * 60), end: hostTimeToMs(day, 10 * 60), summary: `${'A'.repeat(30)}🚀 launch review` },
      { start: hostTimeToMs(day, 12 * 60), end: hostTimeToMs(day, 13 * 60), summary: 'Phantom free event' },
    ];
    const timeline = buildDayTimeline(day, mergedBusy, rawEvents);
    expect(timeline.some((e) => e.kind === 'busy' && e.label.includes('Phantom'))).toBe(false);
    const formatted = formatDayTimeline(day, mergedBusy, rawEvents);
    expect(formatted).toContain(`🔴 09:00–10:00 · ${'A'.repeat(30)}🚀… (1h)`);
    expect(formatted.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')).not.toMatch(/[\uD800-\uDFFF]/);
    expect(formatted).toContain('🔴 10:00–11:00 · Busy (1h)');
    expect(formatted).toContain('🟢 11:00–14:00 · Free (3h)');
    expect(formatted).toContain('🔴 14:00–15:00 · Busy (1h)');
    expect(formatted).toContain('🟢 15:00–17:00 · Free (2h)');

    expect(formatDayTimeline(day, [])).toBe('🟢 09:00–17:00 · Free all day (8h)');

    const eveningOnly = clipAndMergeDayBusy(day, [{ start: hostTimeToMs(day, 19 * 60), end: hostTimeToMs(day, 21 * 60) }]);
    expect(computeBlockableFreeGaps(day, eveningOnly, NOW)).toEqual([]);

    const midDayNow = hostTimeToMs(day, 12 * 60 + 10);
    const midGaps = computeBlockableFreeGaps(day, mergedBusy, midDayNow);
    expect(midGaps.map((g) => [g.startMin, g.endMin])).toEqual([
      [12 * 60 + 30, 14 * 60],
      [15 * 60, 17 * 60],
    ]);

    expect(
      subtractIntervals(
        [{ start: 10, end: 50 }],
        [
          { start: 0, end: 15 },
          { start: 25, end: 35 },
          { start: 45, end: 60 },
        ],
      ),
    ).toEqual([
      { start: 15, end: 25 },
      { start: 35, end: 45 },
    ]);
  });
});
