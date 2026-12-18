import { describe, expect, it } from 'vitest';
import { formatInZone, hostTimeToMs } from '../src/worker/lib/time';

// Test oracle (default host zone is UTC), independent of time.ts.
const H = (d: string, t: string) => Date.parse(`${d}T${t}:00Z`);

const expectFormats = (cases: Array<[tz: string, utc: string, wall: string]>) => {
  for (const [tz, utc, wall] of cases) expect(formatInZone(Date.parse(utc), tz), `${tz} ${utc}`).toBe(wall);
};

describe('formatInZone (L2 inv 8; strings measured in notes/L2/measurements.md row 9)', () => {
  it('T1 New York, Paris and Sydney around their 2027 DST changes', () => {
    expectFormats([
      ['America/New_York', '2027-03-14T06:59Z', '2027-03-14 01:59'],
      ['America/New_York', '2027-03-14T07:00Z', '2027-03-14 03:00'],
      ['America/New_York', '2027-03-14T02:00Z', '2027-03-13 21:00'],
      ['America/New_York', '2027-03-14T09:00Z', '2027-03-14 05:00'],
      ['America/New_York', '2027-03-14T05:00Z', '2027-03-14 00:00'],
      ['Europe/Paris', '2027-03-28T00:59Z', '2027-03-28 01:59'],
      ['Europe/Paris', '2027-03-28T01:00Z', '2027-03-28 03:00'],
      ['Europe/Paris', '2027-03-27T02:00Z', '2027-03-27 03:00'],
      ['Europe/Paris', '2027-03-28T02:00Z', '2027-03-28 04:00'],
      ['Australia/Sydney', '2027-04-03T15:59Z', '2027-04-04 02:59'],
      ['Australia/Sydney', '2027-04-03T16:00Z', '2027-04-04 02:00'],
      ['Australia/Sydney', '2027-04-03T02:00Z', '2027-04-03 13:00'],
      ['Australia/Sydney', '2027-04-04T02:00Z', '2027-04-04 12:00'],
    ]);
  });

  it('T2 Asia/Ho_Chi_Minh is UTC+7 on each of those dates; midnight is 00, never 24', () => {
    expectFormats([
      ['Asia/Ho_Chi_Minh', '2027-03-14T02:00Z', '2027-03-14 09:00'],
      ['Asia/Ho_Chi_Minh', '2027-03-28T01:00Z', '2027-03-28 08:00'],
      ['Asia/Ho_Chi_Minh', '2027-04-03T16:00Z', '2027-04-03 23:00'],
      ['Asia/Ho_Chi_Minh', '2027-07-01T10:00Z', '2027-07-01 17:00'],
      ['Asia/Ho_Chi_Minh', '2027-03-13T17:00Z', '2027-03-14 00:00'],
    ]);
  });
});

describe('hostTimeToMs (host wall time to UTC)', () => {
  it('T3 gives H(d, t) and round-trips through formatInZone in the host zone', () => {
    for (const [d, t, minuteOfDay] of [
      ['2027-03-14', '09:00', 9 * 60],
      ['2027-03-28', '16:30', 16 * 60 + 30],
      ['2027-12-31', '23:30', 23 * 60 + 30],
    ] as const) {
      const ms = hostTimeToMs(d, minuteOfDay);
      expect(ms, `${d} ${t}`).toBe(H(d, t));
      expect(formatInZone(ms, 'UTC')).toBe(`${d} ${t}`);
    }
  });

  it('T4 handles fixed-offset and DST time zones across spring-forward and fall-back transitions', () => {
    const cases: Array<[tz: string, date: string, minuteOfDay: number, expectedUtc: string, expectedWall: string]> = [
      // Asia/Ho_Chi_Minh (fixed UTC+7)
      ['Asia/Ho_Chi_Minh', '2027-03-14', 9 * 60, '2027-03-14T02:00:00Z', '2027-03-14 09:00'],
      // America/New_York spring forward 2027-03-14 (02:00 EST -> 03:00 EDT)
      ['America/New_York', '2027-03-14', 0, '2027-03-14T05:00:00Z', '2027-03-14 00:00'],
      ['America/New_York', '2027-03-14', 9 * 60, '2027-03-14T13:00:00Z', '2027-03-14 09:00'],
      ['America/New_York', '2027-03-14', 24 * 60, '2027-03-15T04:00:00Z', '2027-03-15 00:00'],
      // America/New_York fall back 2027-11-07 (02:00 EDT -> 01:00 EST)
      ['America/New_York', '2027-11-07', 0, '2027-11-07T04:00:00Z', '2027-11-07 00:00'],
      ['America/New_York', '2027-11-07', 3 * 60, '2027-11-07T08:00:00Z', '2027-11-07 03:00'],
      ['America/New_York', '2027-11-07', 9 * 60, '2027-11-07T14:00:00Z', '2027-11-07 09:00'],
      // Europe/Paris spring forward 2027-03-28 (02:00 CET -> 03:00 CEST)
      ['Europe/Paris', '2027-03-28', 9 * 60, '2027-03-28T07:00:00Z', '2027-03-28 09:00'],
      // Australia/Sydney fall back 2027-04-04 (03:00 AEDT -> 02:00 AEST)
      ['Australia/Sydney', '2027-04-04', 9 * 60, '2027-04-03T23:00:00Z', '2027-04-04 09:00'],
    ];
    for (const [tz, date, min, expectedUtc, expectedWall] of cases) {
      const ms = hostTimeToMs(date, min, tz);
      expect(ms, `${tz} ${date} +${min}m`).toBe(Date.parse(expectedUtc));
      expect(formatInZone(ms, tz), `${tz} ${date} +${min}m wall`).toBe(expectedWall);
    }
  });
});
