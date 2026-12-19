import { describe, expect, it } from 'vitest';
import { computeSlots, SlotsInputError } from '../src/worker/lib/slots';
import { formatInZone } from '../src/worker/lib/time';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

// Test oracle (default host zone is UTC), independent of time.ts and slots.ts.
const H = (d: string, t: string) => Date.parse(`${d}T${t}:00Z`);
const hostIso = (ms: number) => new Date(ms).toISOString();
const hostDate = (ms: number) => hostIso(ms).slice(0, 10);
const NOW0 = H('2027-01-01', '00:00');

type Input = Parameters<typeof computeSlots>[0];
type Slot = ReturnType<typeof computeSlots>[number];

/** Host times 'HH:mm' every 30 min from `from` to `to`, both included. */
const every30 = (from: string, to: string) => {
  const times: string[] = [];
  for (let ms = H('2027-01-01', from); ms <= H('2027-01-01', to); ms += 30 * MIN) times.push(hostIso(ms).slice(11, 16));
  return times;
};
const FULL_DAY_30 = every30('09:00', '16:30');

/** "Day list": host start times per host date. */
const byDay = (slots: Slot[]) => {
  const days: Record<string, string[]> = {};
  for (const s of slots) (days[hostDate(s.start)] ??= []).push(hostIso(s.start).slice(11, 16));
  return days;
};

/** S2 (inv 1): host start on :00/:30, not before 09:00; host end by 17:00. */
const expectS2 = (slots: Slot[]) => {
  for (const s of slots) {
    expect(hostIso(s.start).slice(14)).toMatch(/^(00|30):00\.000Z$/);
    expect(s.start).toBeGreaterThanOrEqual(H(hostDate(s.start), '09:00'));
    expect(s.end).toBeLessThanOrEqual(H(hostDate(s.start), '17:00'));
  }
};

/** computeSlots with NOW0, a one-day range and empty busy, pending and caps unless given; S2 on every result. */
const run = (input: Partial<Input> & Pick<Input, 'type' | 'rangeStartDate'>) => {
  const slots = computeSlots({
    nowMs: NOW0,
    rangeEndDate: input.rangeStartDate,
    busy: [],
    pending: [],
    bookedPerHostDay: {},
    ...input,
  });
  expectS2(slots);
  return slots;
};

const on = (d: string, from: string, to: string) => ({ start: H(d, from), end: H(d, to) });

describe('computeSlots (spec §3, L2 invariants)', () => {
  it('S1 open every day Mon–Sun (DD-23), 09:00–17:00 host time, 30/60-min slots', () => {
    // 2027-01-02 is a Saturday, 2027-01-03 a Sunday.
    const week = ['2027-01-02', '2027-01-03', '2027-01-04', '2027-01-05', '2027-01-06', '2027-01-07', '2027-01-08'];
    const range = { rangeStartDate: '2027-01-02', rangeEndDate: '2027-01-08' } as const;
    const slots30 = run({ ...range, type: 30 });
    expect(slots30).toHaveLength(112);
    expect(byDay(slots30)).toEqual(Object.fromEntries(week.map((d) => [d, FULL_DAY_30])));
    for (const s of slots30) expect(s.end - s.start).toBe(30 * MIN);
    const slots60 = run({ ...range, type: 60 });
    expect(slots60).toHaveLength(7 * 15);
    expect(byDay(slots60)).toEqual(Object.fromEntries(week.map((d) => [d, every30('09:00', '16:00')])));
    for (const s of slots60) expect(s.end - s.start).toBe(60 * MIN);
  });

  it('S3 notice: start ≥ now + 24 h, equality included', () => {
    const input = { type: 30, rangeStartDate: '2027-01-04', rangeEndDate: '2027-01-05' } as const;
    const now = H('2027-01-04', '10:00');
    expect(byDay(run({ ...input, nowMs: now }))).toEqual({ '2027-01-05': every30('10:00', '16:30') });
    expect(byDay(run({ ...input, nowMs: now + 1 }))).toEqual({ '2027-01-05': every30('10:30', '16:30') });
  });

  it.each([1, 6, 12, 24])('S3 notice set by the owner (DD-31), %i h: a start at now + N h is offered, 1 min later now it is not', (hours) => {
    const start = H('2027-01-05', '14:00');
    const input = { type: 30, rangeStartDate: '2027-01-05', minNoticeMs: hours * HOUR } as const;
    expect(byDay(run({ ...input, nowMs: start - hours * HOUR }))).toEqual({ '2027-01-05': every30('14:00', '16:30') });
    expect(byDay(run({ ...input, nowMs: start - hours * HOUR + MIN }))).toEqual({ '2027-01-05': every30('14:30', '16:30') });
  });

  it('S3 without minNoticeMs the notice is 24 h', () => {
    const now = H('2027-01-04', '10:00');
    const input = { type: 30, rangeStartDate: '2027-01-04', rangeEndDate: '2027-01-05', nowMs: now } as const;
    expect(run(input)).toEqual(run({ ...input, minNoticeMs: 24 * HOUR }));
    expect(byDay(run(input))).toEqual({ '2027-01-05': every30('10:00', '16:30') });
  });

  it('S4 horizon: start ≤ now + 30 days, equality included, only the start is checked', () => {
    const input = { nowMs: H('2027-01-01', '10:00'), rangeStartDate: '2027-01-30', rangeEndDate: '2027-01-31' } as const;
    expect(byDay(run({ ...input, type: 30 }))).toEqual({
      '2027-01-30': FULL_DAY_30,
      '2027-01-31': ['09:00', '09:30', '10:00'],
    });
    expect(byDay(run({ ...input, type: 60 }))).toEqual({
      '2027-01-30': every30('09:00', '16:00'),
      '2027-01-31': ['09:00', '09:30', '10:00'],
    });
  });

  it('S4 horizon, now − 1 ms: the 10:00 start is past the horizon', () => {
    const input = { nowMs: H('2027-01-01', '10:00') - 1, rangeStartDate: '2027-01-30', rangeEndDate: '2027-01-31' } as const;
    for (const type of [30, 60] as const) {
      expect(byDay(run({ ...input, type }))['2027-01-31'], `type ${type}`).toEqual(['09:00', '09:30']);
    }
  });

  it('S5 buffer: 15 min before and after a busy block; pending blocks count the same', () => {
    const block = [on('2027-01-05', '10:00', '11:00')];
    const want30 = ['09:00', '11:30', '12:00', '12:30', '13:00', '13:30', '14:00', '14:30', '15:00', '15:30', '16:00', '16:30'];
    const want60 = every30('11:30', '16:00');
    for (const blocks of [{ busy: block }, { pending: block }]) {
      expect(byDay(run({ type: 30, rangeStartDate: '2027-01-05', ...blocks }))).toEqual({ '2027-01-05': want30 });
      expect(byDay(run({ type: 60, rangeStartDate: '2027-01-05', ...blocks }))).toEqual({ '2027-01-05': want60 });
    }
  });

  it('S6 buffer edges: blocks are half-open, touching the buffered edge is allowed', () => {
    const listWithBusy = (from: string, to: string) =>
      byDay(run({ type: 30, rangeStartDate: '2027-01-05', busy: [on('2027-01-05', from, to)] }))['2027-01-05'];
    expect(listWithBusy('10:15', '11:00')).toEqual(['09:00', '09:30', ...every30('11:30', '16:30')]);
    expect(listWithBusy('08:00', '08:45')).toEqual(FULL_DAY_30);
    expect(listWithBusy('08:00', '08:46')).toEqual(every30('09:30', '16:30'));
    expect(listWithBusy('17:15', '18:00')).toEqual(FULL_DAY_30);
    expect(listWithBusy('17:14', '18:00')).toEqual(every30('09:00', '16:00'));
  });

  it('S7 daily cap: a host day with ≥ 3 calls has no slots', () => {
    const slots = run({
      type: 30,
      rangeStartDate: '2027-01-05',
      rangeEndDate: '2027-01-07',
      bookedPerHostDay: { '2027-01-05': 3, '2027-01-06': 2, '2027-01-07': 4 },
    });
    expect(byDay(slots)).toEqual({ '2027-01-06': FULL_DAY_30 });
  });

  it('S8 unsorted, overlapping and multi-day busy blocks', () => {
    const d = '2027-01-05';
    const messy = run({
      type: 30,
      rangeStartDate: d,
      busy: [on(d, '13:00', '14:00'), on(d, '09:00', '09:20'), on(d, '13:30', '15:00'), on(d, '13:40', '13:50')],
    });
    expect(byDay(messy)).toEqual({ [d]: ['10:00', '10:30', '11:00', '11:30', '12:00', '15:30', '16:00', '16:30'] });
    expect(messy).toEqual(run({ type: 30, rangeStartDate: d, busy: [on(d, '09:00', '09:20'), on(d, '13:00', '15:00')] }));

    const overnight = run({
      type: 30,
      rangeStartDate: '2027-01-05',
      rangeEndDate: '2027-01-06',
      busy: [{ start: H('2027-01-05', '16:00'), end: H('2027-01-06', '10:00') }],
    });
    expect(byDay(overnight)).toEqual({ '2027-01-05': every30('09:00', '15:00'), '2027-01-06': every30('10:30', '16:30') });
  });

  it('S9 output sorted by start, no duplicates, end = start + type', () => {
    for (const type of [30, 60] as const) {
      const slots = run({
        type,
        rangeStartDate: '2027-01-02',
        rangeEndDate: '2027-01-12',
        busy: [
          on('2027-01-08', '13:00', '14:30'),
          on('2027-01-03', '09:10', '10:05'),
          on('2027-01-08', '14:00', '15:00'),
          { start: H('2027-01-05', '16:20'), end: H('2027-01-06', '09:40') },
          on('2027-01-03', '09:00', '09:30'),
        ],
        pending: [on('2027-01-10', '11:00', '12:00'), on('2027-01-04', '15:00', '15:30')],
      });
      expect(slots.length).toBeGreaterThan(100);
      slots.forEach((s, i) => {
        expect(s.end - s.start).toBe(type * MIN);
        if (i > 0) expect(s.start).toBeGreaterThan(slots[i - 1].start);
      });
    }
  });

  it('S10 bad input throws the exported SlotsInputError', () => {
    const call = (input: Partial<Input>) => () =>
      computeSlots({
        type: 30,
        nowMs: NOW0,
        rangeStartDate: '2027-01-05',
        rangeEndDate: '2027-01-05',
        busy: [],
        pending: [],
        bookedPerHostDay: {},
        ...input,
      });
    expect(call({ rangeStartDate: '2027-01-01', rangeEndDate: '2027-02-02' })).toThrow(SlotsInputError); // 32 days
    expect(call({ rangeStartDate: '2027-01-01', rangeEndDate: '2027-02-01' })).not.toThrow(); // 31 days
    expect(call({ rangeStartDate: '2027-01-05', rangeEndDate: '2027-01-04' })).toThrow(SlotsInputError);
    expect(byDay(call({})())).toEqual({ '2027-01-05': FULL_DAY_30 }); // start = end: one valid day
    for (const bad of ['2027-1-05', '2027-02-30', '05/01/2027', '']) {
      expect(call({ rangeStartDate: bad }), `start ${bad}`).toThrow(SlotsInputError);
      expect(call({ rangeEndDate: bad }), `end ${bad}`).toThrow(SlotsInputError);
    }
    // Only the round-trip date check catches this one: V8 reads 2027-02-30 as 2027-03-02.
    expect(call({ rangeStartDate: '2027-02-30', rangeEndDate: '2027-02-30' })).toThrow(SlotsInputError);
    // @ts-expect-error 20 is not a supported call type; the runtime check must reject it too
    expect(call({ type: 20 })).toThrow(SlotsInputError);
    expect(new SlotsInputError('x')).toBeInstanceOf(Error);
    // Fail closed on numbers that cannot be trusted (R5): NaN compares false and would become a free slot.
    expect(call({ nowMs: NaN })).toThrow(SlotsInputError);
    expect(call({ nowMs: Infinity })).toThrow(SlotsInputError);
    expect(call({ busy: [{ start: NaN, end: H('2027-01-05', '11:00') }] })).toThrow(SlotsInputError);
    expect(call({ busy: [{ start: H('2027-01-05', '10:00'), end: NaN }] })).toThrow(SlotsInputError);
    expect(call({ pending: [{ start: H('2027-01-05', '10:00'), end: NaN }] })).toThrow(SlotsInputError);
    expect(call({ pending: [on('2027-01-05', '11:00', '10:00')] })).toThrow(SlotsInputError); // end before start
    expect(call({ bookedPerHostDay: { '2027-01-05': NaN } })).toThrow(SlotsInputError);
    expect(call({ bookedPerHostDay: { '2027-01-05': -Infinity } })).toThrow(SlotsInputError);
    // The notice too (DD-31): NaN or -Infinity would open every start, a negative value starts before now.
    for (const minNoticeMs of [NaN, Infinity, -Infinity, -1]) expect(call({ minNoticeMs }), `notice ${minNoticeMs}`).toThrow(SlotsInputError);
    expect(byDay(call({ minNoticeMs: 0, nowMs: H('2027-01-05', '12:00') })())).toEqual({ '2027-01-05': every30('12:00', '16:30') });
    // A zero-length block is accepted and still gets the buffer (R2): 11:30 and 12:00 drop out.
    expect(byDay(call({ busy: [on('2027-01-05', '12:00', '12:00')] })())).toEqual({
      '2027-01-05': [...every30('09:00', '11:00'), ...every30('12:30', '16:30')],
    });
  });

  it('S11 guests in New York, Paris and Sydney see the right local times in their DST-change weeks', () => {
    const slots = run({ type: 30, nowMs: H('2027-03-10', '00:00'), rangeStartDate: '2027-03-13', rangeEndDate: '2027-04-04' });
    const starts = new Set(slots.map((s) => s.start));
    for (const [d, t, tz, wall] of [
      ['2027-03-13', '16:00', 'America/New_York', '2027-03-13 11:00'],
      ['2027-03-14', '16:00', 'America/New_York', '2027-03-14 12:00'],
      ['2027-03-27', '09:00', 'Europe/Paris', '2027-03-27 10:00'],
      ['2027-03-28', '09:00', 'Europe/Paris', '2027-03-28 11:00'],
      ['2027-04-03', '09:00', 'Australia/Sydney', '2027-04-03 20:00'],
      ['2027-04-04', '09:00', 'Australia/Sydney', '2027-04-04 19:00'],
    ] as const) {
      expect(starts.has(H(d, t)), `${d} ${t} returned`).toBe(true);
      expect(formatInZone(H(d, t), tz), `${d} ${t} in ${tz}`).toBe(wall);
    }
  });
});

// S12: seeded property test against a brute-force reference.
/** The tester re-runs S12 with other seeds by changing this one value. */
const S12_SEED = 20270101;
const S12_CASES = 1000;

/** mulberry32: tiny seeded PRNG returning floats in [0, 1). */
const mulberry32 = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const addDays = (d: string, n: number) => new Date(Date.parse(d) + n * DAY).toISOString().slice(0, 10);

/** Brute force over the host grid with the spec §3 values; `seen` counts why each candidate was kept or dropped. */
const reference = (input: Input, seen: Record<string, number>) => {
  const blocks = [...input.busy, ...input.pending];
  const slots: Slot[] = [];
  for (let d = input.rangeStartDate; d <= input.rangeEndDate; d = addDays(d, 1)) {
    for (let start = H(d, '09:00'); start + input.type * MIN <= H(d, '17:00'); start += 30 * MIN) {
      const end = start + input.type * MIN;
      const why =
        (input.bookedPerHostDay[d] ?? 0) >= 3 ? 'cap'
        : start < input.nowMs + 24 * HOUR ? 'notice'
        : start > input.nowMs + 30 * DAY ? 'horizon'
        : blocks.some((b) => start < b.end + 15 * MIN && end > b.start - 15 * MIN) ? 'buffer'
        : 'free';
      seen[why]++;
      if (why === 'free') slots.push({ start, end });
    }
  }
  return slots;
};

describe('computeSlots property (L2 inv 1–4 and 7)', () => {
  it(`S12 ${S12_CASES} seeded random inputs equal the brute-force reference`, () => {
    const rand = mulberry32(S12_SEED);
    const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
    const STEP = 5 * MIN; // 5-min grid so equality edges (notice, horizon, buffer) come up often
    const PER_DAY = DAY / STEP;
    // Up to `max` blocks of 5 min–5 h, unsorted and overlapping, from one day before the range to one day after.
    const randomBlocks = (rangeStartMs: number, days: number, max: number) =>
      Array.from({ length: int(0, max) }, () => {
        const start = rangeStartMs + int(-PER_DAY, (days + 1) * PER_DAY) * STEP;
        return { start, end: start + int(1, 60) * STEP };
      });
    const seen = { cap: 0, notice: 0, horizon: 0, buffer: 0, free: 0 };

    for (let c = 0; c < S12_CASES; c++) {
      const nowMs = NOW0 + int(0, 365 * PER_DAY - 1) * STEP; // anywhere in 2027
      const rangeStartDate = addDays(hostDate(nowMs), int(-2, 31));
      const days = int(0, 31);
      const bookedPerHostDay: Record<string, number> = {};
      for (let i = 0; i <= days; i++) {
        const booked = int(0, 5); // 0–4 calls, or 5 = no entry for that day
        if (booked < 5) bookedPerHostDay[addDays(rangeStartDate, i)] = booked;
      }
      const input: Input = {
        type: rand() < 0.5 ? 30 : 60,
        nowMs,
        rangeStartDate,
        rangeEndDate: addDays(rangeStartDate, days),
        busy: randomBlocks(H(rangeStartDate, '00:00'), days, 20),
        pending: randomBlocks(H(rangeStartDate, '00:00'), days, 5),
        bookedPerHostDay,
      };
      expect(computeSlots(input), `seed ${S12_SEED} case ${c}`).toEqual(reference(input, seen));
    }
    // The random inputs must reach every rule, or the property says nothing.
    for (const [why, count] of Object.entries(seen)) expect(count, `candidates dropped or kept by ${why}`).toBeGreaterThan(0);
  }, 15_000);
});
