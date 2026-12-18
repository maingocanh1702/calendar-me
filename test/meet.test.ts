import { describe, expect, it } from 'vitest';
import * as rules from '../src/data/meet';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

// Default booking rules pinned against src/config.ts.
describe('booking rules (src/config.ts)', () => {
  it('C3a host zone and open hours', () => {
    expect(rules.HOST_TIME_ZONE).toBe('UTC');
    expect(rules.HOST_TIME_ZONE_LABEL).toBe('UTC');
    expect(rules.OPEN_ISO_WEEKDAYS).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(rules.OPEN_START_MIN).toBe(9 * 60);
    expect(rules.OPEN_END_MIN).toBe(17 * 60);
  });

  it('C3a call types', () => {
    expect(rules.CALL_TYPES.map(({ minutes, name }) => ({ minutes, name }))).toEqual([
      { minutes: 30, name: 'Quick chat' },
      { minutes: 60, name: 'Deep dive' },
    ]);
  });

  it('call language helpers work for single and multi-language configs', () => {
    expect(rules.CALL_LANGUAGES).toEqual([{ code: 'en', name: 'English' }]);
    expect(rules.DEFAULT_LANGUAGE).toBe('en');
    expect(rules.isCallLanguage('en')).toBe(true);
    expect(rules.isCallLanguage('fr')).toBe(false);
    expect(rules.languageName('en')).toBe('English');
    expect(rules.languageName('unknown')).toBe('unknown');
    expect(rules.languageChoiceMessage()).toBe('Language must be English.');

    const bilingual = [
      { code: 'en', name: 'English' },
      { code: 'vi', name: 'Vietnamese', nativeLabel: 'Tiếng Việt' },
    ];
    expect(rules.isCallLanguage('vi', bilingual)).toBe(true);
    expect(rules.languageName('vi', bilingual)).toBe('Vietnamese');
    expect(rules.languageChoiceMessage(bilingual)).toBe('Choose English or Vietnamese.');

    const trilingual = [...bilingual, { code: 'ja', name: 'Japanese' }];
    expect(rules.languageChoiceMessage(trilingual)).toBe('Choose English, Vietnamese or Japanese.');
  });

  it('C3a slot and booking limits', () => {
    expect(rules.START_STEP_MIN).toBe(30);
    expect(rules.MIN_NOTICE_MS).toBe(24 * HOUR_MS);
    expect(rules.HORIZON_MS).toBe(30 * 24 * HOUR_MS);
    expect(rules.BUFFER_MS).toBe(15 * MINUTE_MS);
    expect(rules.DAILY_CAP_CALLS).toBe(3);
    expect(rules.PENDING_TTL_MS).toBe(24 * HOUR_MS);
    expect(rules.PENDING_EXPIRE_BEFORE_START_MS).toBe(12 * HOUR_MS);
    expect(rules.PER_EMAIL_ACTIVE_CAP).toBe(2);
  });

  // DD-31 amends DD-08 for the minimum notice and the pending expiry only.
  it('C3a minimum notice choices: 1, 6, 12 or 24 hours, default 24 = MIN_NOTICE_MS', () => {
    expect(rules.NOTICE_HOURS_CHOICES).toEqual([1, 6, 12, 24]);
    expect(rules.DEFAULT_NOTICE_HOURS).toBe(24);
    expect(rules.MIN_NOTICE_MS).toBe(rules.DEFAULT_NOTICE_HOURS * HOUR_MS);
  });

  it('C3a isNoticeHours accepts the four numbers only', () => {
    for (const hours of [1, 6, 12, 24]) expect(rules.isNoticeHours(hours), String(hours)).toBe(true);
    for (const value of [0, 2, 7, 48, -1, 6.5, NaN, Infinity, '6', '24', null, undefined, [6]]) {
      expect(rules.isNoticeHours(value), String(value)).toBe(false);
    }
  });

  it.each([
    [24, 12 * HOUR_MS],
    [12, 6 * HOUR_MS],
    [6, 3 * HOUR_MS],
    [1, 30 * MINUTE_MS],
  ])('C3a a pending request with notice %i h expires %d ms before the start: min(12 h, notice ÷ 2)', (hours, ms) => {
    expect(rules.expireBeforeStartMs(hours)).toBe(ms);
  });

  it('C3a expireBeforeStartMs never exceeds 12 h (the cap binds only above 24 h)', () => {
    expect(rules.expireBeforeStartMs(48)).toBe(12 * HOUR_MS);
    expect(rules.expireBeforeStartMs(24)).toBe(rules.PENDING_EXPIRE_BEFORE_START_MS);
  });
});
