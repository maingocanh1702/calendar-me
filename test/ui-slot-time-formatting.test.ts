// L8 READINESS I3–I5: guest-zone labels match the API's UTC values, the month grid, month navigation and the
// time zone list. Expected strings are the designs' (02–06); UTC instants are as GET /api/slots sends them.
import { describe, expect, it } from 'vitest';
import { HOST_TIME_ZONE } from '../src/data/meet';
import { MAX_RANGE_DAYS } from '../src/worker/lib/slots';
import {
  COMMON_ZONES,
  addMonth,
  byGuestDate,
  clock12,
  gmtLabel,
  guestDate,
  horizonMonths,
  isZone,
  longDate,
  monthGrid,
  monthTitle,
  parseSlots,
  pickZone,
  range12,
  shortDate,
  slotSummary,
  slotsQuery,
  hostClock,
  zoneOptions,
} from '../src/client/slot-time-formatting';

const DAY_MS = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');
/** 60-minute slots in the API's shape, read through parseSlots. */
const slots = (...starts: string[]) =>
  parseSlots({ slots: starts.map((start) => ({ start, end: iso(Date.parse(start) + 60 * 60_000) })) }) ?? [];
/** [guest date, guest time, host time] of a UTC instant. */
const seen = (utc: string, tz: string) => {
  const ms = Date.parse(utc);
  return [guestDate(ms, tz), clock12(ms, tz), hostClock(ms)];
};

describe('guest-zone times (I3)', () => {
  it('2026-12-22T03:00:00Z is Tue Dec 22 2:00 PM in Sydney, Mon Dec 21 10:00 PM in New York, 3:00 UTC', () => {
    expect(seen('2026-12-22T03:00:00Z', 'Australia/Sydney')).toEqual(['2026-12-22', '2:00 PM', '3:00']);
    expect(seen('2026-12-22T03:00:00Z', 'America/New_York')).toEqual(['2026-12-21', '10:00 PM', '3:00']);
    expect([shortDate('2026-12-22'), longDate('2026-12-22'), longDate('2026-12-21')]).toEqual([
      'Tue, Dec 22',
      'Tuesday, December 22',
      'Monday, December 21',
    ]);
  });

  it('Sydney around its DST start (Sun 2026-10-04): 1:00 PM on Saturday, 2:00 PM on Monday', () => {
    expect(seen('2026-10-03T03:00:00Z', 'Australia/Sydney')).toEqual(['2026-10-03', '1:00 PM', '3:00']);
    expect(seen('2026-10-05T03:00:00Z', 'Australia/Sydney')).toEqual(['2026-10-05', '2:00 PM', '3:00']);
  });

  it('New York around its DST start (Sun 2027-03-14): 9:00 PM on Thursday, 10:00 PM on Sunday', () => {
    expect(seen('2027-03-12T02:00:00Z', 'America/New_York')).toEqual(['2027-03-11', '9:00 PM', '2:00']);
    expect(seen('2027-03-15T02:00:00Z', 'America/New_York')).toEqual(['2027-03-14', '10:00 PM', '2:00']);
  });

  it('lists each slot under its guest date, not its host date', () => {
    const list = slots('2026-12-22T02:00:00Z', '2026-12-22T03:00:00Z', '2026-12-22T09:00:00Z'); // host Dec 22, all three
    const starts = (days: Map<string, typeof list>) => [...days].map(([date, s]) => [date, s.map((x) => x.start)]);
    expect(starts(byGuestDate(list, 'America/New_York'))).toEqual([
      ['2026-12-21', ['2026-12-22T02:00:00Z', '2026-12-22T03:00:00Z']],
      ['2026-12-22', ['2026-12-22T09:00:00Z']],
    ]);
    expect(starts(byGuestDate(list, 'Australia/Sydney'))).toEqual([['2026-12-22', list.map((s) => s.start)]]);
  });

  it('ranges keep one period when they can, both when it changes', () => {
    const at = (utc: string) => Date.parse(utc);
    expect(range12(at('2026-12-22T03:00:00Z'), at('2026-12-22T04:00:00Z'), 'Australia/Sydney')).toBe('2:00–3:00 PM');
    expect(range12(at('2026-12-22T11:30:00Z'), at('2026-12-22T12:30:00Z'), HOST_TIME_ZONE)).toBe('11:30 AM–12:30 PM');
    expect(range12(at('2026-12-22T16:30:00Z'), at('2026-12-22T17:30:00Z'), 'Europe/London')).toBe('4:30–5:30 PM');
  });

  it('summary lines per screen', () => {
    const [slot] = slots('2026-12-22T03:00:00Z');
    expect(slotSummary(slot, 'Australia/Sydney', 'Deep dive')).toEqual({
      when: 'Tue, Dec 22 · 2:00–3:00 PM',
      hostTime: '3:00–4:00 AM UTC',
      mobileTitle: 'Deep dive · Tue, Dec 22',
      mobileTimes: '2:00–3:00 PM Sydney · 3:00 AM UTC',
      bar: 'Tue, Dec 22 · 2:00 PM Sydney time',
    });
    expect(slotSummary(slot, 'America/Argentina/Buenos_Aires', 'Quick chat').bar).toBe('Tue, Dec 22 · 12:00 AM Buenos Aires time');
  });

  it('keeps the API strings unchanged and refuses an answer without a slot list', () => {
    expect(parseSlots({ slots: [{ start: '2026-12-22T03:00:00Z', end: '2026-12-22T04:00:00Z' }] })).toEqual([
      {
        start: '2026-12-22T03:00:00Z',
        end: '2026-12-22T04:00:00Z',
        startMs: Date.parse('2026-12-22T03:00:00Z'),
        endMs: Date.parse('2026-12-22T04:00:00Z'),
      },
    ]);
    expect(parseSlots({ slots: [{ start: 'soon', end: 'later' }, 5, null, { start: '2026-12-22T04:00:00Z' }] })).toEqual([]);
    for (const bad of [null, 'x', {}, { slots: 'x' }]) expect(parseSlots(bad)).toBeNull();
  });
});

describe('month grid and navigation (I4)', () => {
  it('December 2026 starts on Tuesday: Monday first, one leading blank, open days = the slots’ guest dates', () => {
    const days = byGuestDate(slots('2026-12-22T03:00:00Z', '2026-12-30T05:00:00Z'), 'America/New_York');
    const cells = monthGrid('2026-12', days);
    expect(cells).toHaveLength(1 + 31);
    expect(cells[0]).toBeNull();
    expect(cells[1]).toEqual({ date: '2026-12-01', day: 1, open: false });
    expect(cells[31]).toEqual({ date: '2026-12-31', day: 31, open: false });
    expect(cells.filter((c) => c?.open).map((c) => c?.date)).toEqual(['2026-12-21', '2026-12-30']);
    expect(monthTitle('2026-12')).toBe('December 2026');
  });

  it('February 2027 starts on Monday (no blank), November 2026 on Sunday (six blanks)', () => {
    expect(monthGrid('2027-02', new Set())[0]).toEqual({ date: '2027-02-01', day: 1, open: false });
    expect(monthGrid('2027-02', new Set())).toHaveLength(28);
    expect(monthGrid('2026-11', new Set()).findIndex((c) => c !== null)).toBe(6);
  });

  it('navigation stays within the months the horizon touches in the guest zone', () => {
    expect(horizonMonths(Date.parse('2026-12-17T06:00:00Z'), 'Australia/Sydney')).toEqual({ first: '2026-12', last: '2027-01' });
    const dec1 = Date.parse('2026-12-01T12:00:00Z'); // + 30 days = Dec 31 12:00 UTC: Sydney 23:00 Dec 31, Kiritimati Jan 1
    expect(horizonMonths(dec1, 'Australia/Sydney')).toEqual({ first: '2026-12', last: '2026-12' });
    expect(horizonMonths(dec1, 'Pacific/Kiritimati')).toEqual({ first: '2026-12', last: '2027-01' });
    expect([addMonth('2026-12', 1), addMonth('2027-01', -1), addMonth('2026-01', -1)]).toEqual(['2027-01', '2026-12', '2025-12']);
  });

  it('asks the API for host dates now … now + horizon, within MAX_RANGE_DAYS', () => {
    const query = new URLSearchParams(slotsQuery(60, Date.parse('2026-12-17T20:00:00Z')));
    expect([query.get('type'), query.get('from'), query.get('to')]).toEqual(['60', '2026-12-17', '2027-01-16']);
    const days = (Date.parse(query.get('to') ?? '') - Date.parse(query.get('from') ?? '')) / DAY_MS;
    expect(days).toBeLessThanOrEqual(MAX_RANGE_DAYS);
  });
});

describe('time zone select (I5)', () => {
  const now = Date.parse('2026-12-17T06:00:00Z');

  it('puts the detected zone first, once, and adds it when it is not listed', () => {
    const listed = zoneOptions('Australia/Sydney', now);
    expect(listed.map((z) => z.id)).toEqual(['Australia/Sydney', ...COMMON_ZONES.filter((z) => z !== 'Australia/Sydney')]);
    expect(listed[0].label).toBe('Australia/Sydney (GMT+11)');
    expect(zoneOptions('America/Bogota', now).map((z) => z.id)).toEqual(['America/Bogota', ...COMMON_ZONES]);
  });

  it('a fixed list across the regions, incl. UTC, that the platform knows', () => {
    expect(COMMON_ZONES.length).toBeGreaterThanOrEqual(15);
    expect(COMMON_ZONES.length).toBeLessThanOrEqual(20);
    expect(new Set(COMMON_ZONES).size).toBe(COMMON_ZONES.length);
    expect(COMMON_ZONES).toContain('UTC');
    for (const region of ['America/', 'Europe/', 'Africa/', 'Asia/', 'Australia/', 'Pacific/']) {
      expect(COMMON_ZONES.some((z) => z.startsWith(region)), region).toBe(true);
    }
    expect(COMMON_ZONES.every(isZone)).toBe(true);
  });

  it('labels offsets as the design does', () => {
    const july = Date.parse('2027-07-01T00:00:00Z');
    expect([
      gmtLabel('Asia/Ho_Chi_Minh', now),
      gmtLabel('Europe/London', now),
      gmtLabel('Asia/Kolkata', now),
      gmtLabel('America/New_York', now),
      gmtLabel('Australia/Sydney', july),
      gmtLabel('America/St_Johns', now),
    ]).toEqual(['GMT+7', 'GMT+0', 'GMT+5:30', 'GMT-5', 'GMT+10', 'GMT-3:30']);
  });

  it('falls back to the host zone when the browser gives no usable zone', () => {
    expect([pickZone('Australia/Sydney'), pickZone('Not/A_Zone'), pickZone(undefined), pickZone('')]).toEqual([
      'Australia/Sydney',
      HOST_TIME_ZONE,
      HOST_TIME_ZONE,
      HOST_TIME_ZONE,
    ]);
  });
});
