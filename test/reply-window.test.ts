// The words of a reply window (DD-31; L12 build task 4 and its invariants): replyWindowText for the guest email, the
// /done page, the Telegram expiry line and the book page footer; replyMinutes, the window of a bookings row; noticeText
// and noticeTextFromSlots, the notice in words for the Telegram copy and the book page footer.
import { describe, expect, it } from 'vitest';
import { noticeText, noticeTextFromSlots, replyMinutes, replyWindowText } from '../src/data/reply-window';

const MIN = 60_000;
const HOUR = 60 * MIN;
const CREATED = Date.parse('2027-01-04T05:00:00Z');

describe('replyWindowText (whole hours from 60 minutes, else whole minutes, at least 1 minute)', () => {
  it.each([
    [1440, '24 hours'],
    [720, '12 hours'],
    [360, '6 hours'],
    [180, '3 hours'],
    [1439, '23 hours'], // whole hours, rounded down
    [90, '1 hour'],
    [60, '1 hour'],
    [59, '59 minutes'],
    [30, '30 minutes'],
    [2, '2 minutes'],
    [1.9, '1 minute'], // whole minutes, rounded down
    [1, '1 minute'],
    [0.5, '1 minute'],
    [0, '1 minute'],
    [-1, '1 minute'],
    [-1440, '1 minute'],
  ])('%d minutes → "%s"', (minutes, words) => {
    expect(replyWindowText(minutes)).toBe(words);
  });

  it('never says 0 or a negative count', () => {
    for (let minutes = -120; minutes <= 3000; minutes += 1) expect(replyWindowText(minutes)).toMatch(/^[1-9]\d* (minute|minutes|hour|hours)$/);
  });

  it.each([NaN, Infinity, -Infinity])('a number that is not finite (%d) → "1 minute", never "NaN" or "Infinity"', (minutes) => {
    expect(replyWindowText(minutes)).toBe('1 minute');
  });
});

describe('noticeText and noticeTextFromSlots: the notice in words (Telegram copy, book page footer)', () => {
  it.each([
    [1, '1 hour'],
    [6, '6 hours'],
    [12, '12 hours'],
    [24, '24 hours'],
  ] as const)('noticeText(%i) → "%s"', (hours, words) => {
    expect(noticeText(hours)).toBe(words);
  });

  it.each([
    [1, '1 hour'],
    [6, '6 hours'],
    [12, '12 hours'],
    [24, '24 hours'],
  ])('a slots answer with noticeHours %i gives "%s"', (noticeHours, words) => {
    expect(noticeTextFromSlots({ timezone: 'UTC', type: 30, slots: [], noticeHours, generatedAt: 'x' })).toBe(words);
  });

  it.each([
    ['noticeHours 7', { noticeHours: 7 }],
    ['noticeHours 0', { noticeHours: 0 }],
    ['noticeHours 6.5', { noticeHours: 6.5 }],
    ['noticeHours "6" (a string)', { noticeHours: '6' }],
    ['noticeHours null', { noticeHours: null }],
    ['no noticeHours field', { slots: [] }],
    ['null', null],
    ['undefined', undefined],
    ['the number 6', 6],
    ['a string', '{"noticeHours":6}'],
    ['an array', [6]],
  ])('%s gives null: the footer keeps its default', (_label, data) => {
    expect(noticeTextFromSlots(data)).toBeNull();
  });
});

describe('replyMinutes: expires_at − created_at of a row, in whole minutes', () => {
  it.each([
    [24 * HOUR, 1440],
    [12 * HOUR, 720],
    [6 * HOUR, 360],
    [3 * HOUR, 180],
    [30 * MIN, 30],
    [30 * MIN - 1, 29], // rounded down
    [16 * HOUR + 59_999, 960],
  ])('a window of %d ms → %d', (window, minutes) => {
    expect(replyMinutes({ created_at: CREATED, expires_at: CREATED + window })).toBe(minutes);
  });
});
