// Timezone & clock tests: IANA alias normalization, DST-safe isSameOffsetAsHost,
// 12h/24h clock formatting across Step 1 / Step 2 / /done / /cancel, searchable timezone picker filtering,
// URL query prefill & localStorage guest autofill, and plain-text safety.
import { describe, expect, it } from 'vitest';
import { HOST_TIME_ZONE } from '../src/data/meet';
import {
  buildSavedGuest,
  cancelView,
  doneView,
  mergePrefill,
  MIN_FILL_MS,
  minFillRemainingMs,
  parseBookQuery,
  parseDoneSummary,
  parseSavedGuest,
  planPrefillApplication,
} from '../src/client/booking-form-rules';
import { resolveTimeSelection } from '../src/client/book-time-step';
import {
  ZONE_ALIASES,
  allZoneIds,
  cachedFormatter,
  canonicalZone,
  clock,
  clock24,
  defaultClockFormat,
  detectClockFormat,
  gmtLabel,
  isIsoDate,
  isSameOffsetAsHost,
  isZone,
  parseClockFormat,
  parseSlots,
  pickZone,
  slotSummary,
  timeRange,
  whenLine,
  zoneOptions,
} from '../src/client/slot-time-formatting';
import { buildZoneEntries, filterZoneEntries } from '../src/client/tz-picker';

const at = (utc: string) => Date.parse(utc);
const slotAt = (start: string, minutes = 60) => {
  const startMs = at(start);
  const endMs = startMs + minutes * 60_000;
  const end = new Date(endMs).toISOString().replace('.000Z', 'Z');
  return parseSlots({ slots: [{ start, end }] })![0];
};

describe('IANA alias normalization & deduplication', () => {
  const now = at('2026-12-18T04:00:00Z');

  it.each([
    ['Asia/Saigon', 'Asia/Ho_Chi_Minh'],
    ['Asia/Calcutta', 'Asia/Kolkata'],
    ['Asia/Katmandu', 'Asia/Kathmandu'],
    ['Europe/Kiev', 'Europe/Kyiv'],
    ['America/Buenos_Aires', 'America/Argentina/Buenos_Aires'],
    ['Asia/Rangoon', 'Asia/Yangon'],
    ['America/Indianapolis', 'America/Indiana/Indianapolis'],
    ['America/Godthab', 'America/Nuuk'],
    ['Atlantic/Faeroe', 'Atlantic/Faroe'],
    ['Pacific/Truk', 'Pacific/Chuuk'],
    ['Pacific/Ponape', 'Pacific/Pohnpei'],
    ['US/Eastern', 'America/New_York'],
    ['Australia/Canberra', 'Australia/Sydney'],
  ])('normalizes legacy alias %s → %s in pickZone()', (alias, expected) => {
    expect(pickZone(alias)).toBe(expected);
    expect(canonicalZone(alias)).toBe(expected);
  });

  it('normalizes mixed/lowercase IANA names and aliases (e.g. asia/saigon, asia/ho_chi_minh)', () => {
    expect(pickZone('asia/saigon')).toBe('Asia/Ho_Chi_Minh');
    expect(pickZone('ASIA/HO_CHI_MINH')).toBe('Asia/Ho_Chi_Minh');
    expect(pickZone('europe/kiev')).toBe('Europe/Kyiv');
    expect(parseBookQuery('?tz=asia/saigon').tz).toBe('Asia/Ho_Chi_Minh');
    expect(parseBookQuery('?tz=america/new_york').tz).toBe('America/New_York');
  });

  it('rejects invalid zones and prototype property names safely', () => {
    expect(pickZone('__proto__')).toBe(HOST_TIME_ZONE);
    expect(pickZone('toString')).toBe(HOST_TIME_ZONE);
    expect(pickZone('constructor')).toBe(HOST_TIME_ZONE);
    expect(pickZone('   ')).toBe(HOST_TIME_ZONE);
    expect(pickZone('Not/A_Zone')).toBe(HOST_TIME_ZONE);
    expect(pickZone(null)).toBe(HOST_TIME_ZONE);
  });

  it('every ZONE_ALIASES entry maps to a different, valid IANA zone', () => {
    for (const [alias, canonical] of Object.entries(ZONE_ALIASES)) {
      expect(canonical, alias).not.toBe(alias);
      expect(isZone(canonical), `${alias} -> ${canonical}`).toBe(true);
    }
  });

  it('zoneOptions(Asia/Saigon) deduplicates Vietnam and never emits Asia/Saigon', () => {
    const opts = zoneOptions('Asia/Saigon', now);
    const ids = opts.map((o) => o.id);
    expect(ids[0]).toBe('Asia/Ho_Chi_Minh');
    expect(ids).not.toContain('Asia/Saigon');
    expect(ids.filter((id) => id === 'Asia/Ho_Chi_Minh')).toHaveLength(1);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('allZoneIds normalizes runtime supportedValuesOf and eliminates duplicate aliases', () => {
    const mockSupported = [
      'Asia/Saigon',
      'Asia/Ho_Chi_Minh',
      'Asia/Calcutta',
      'Asia/Kolkata',
      'Europe/Kiev',
      'Europe/Kyiv',
      'America/Buenos_Aires',
      'America/Argentina/Buenos_Aires',
      'Europe/Berlin',
    ];
    const ids = allZoneIds('Asia/Saigon', mockSupported);
    expect(ids[0]).toBe('Asia/Ho_Chi_Minh');
    expect(ids).not.toContain('Asia/Saigon');
    expect(ids).not.toContain('Asia/Calcutta');
    expect(ids).not.toContain('Europe/Kiev');
    expect(ids).not.toContain('America/Buenos_Aires');
    expect(ids).toContain('Asia/Kolkata');
    expect(ids).toContain('Europe/Kyiv');
    expect(ids).toContain('America/Argentina/Buenos_Aires');
    expect(ids).toContain('Europe/Berlin');
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('isSameOffsetAsHost & DST transition accuracy', () => {
  const slotDec = slotAt('2026-12-22T03:00:00Z'); // 03:00–04:00 UTC (host default)

  it('returns true for UTC and other UTC+0 zones in December, false for all other offsets', () => {
    const ms = slotDec.startMs;
    expect(isSameOffsetAsHost(ms, 'UTC')).toBe(true);
    expect(isSameOffsetAsHost(ms, 'Europe/London')).toBe(true);
    expect(isSameOffsetAsHost(ms, 'Atlantic/Reykjavik')).toBe(true);
    expect(isSameOffsetAsHost(ms, 'Africa/Abidjan')).toBe(true);

    expect(isSameOffsetAsHost(ms, 'Asia/Ho_Chi_Minh')).toBe(false);
    expect(isSameOffsetAsHost(ms, 'Asia/Saigon')).toBe(false);
    expect(isSameOffsetAsHost(ms, 'Asia/Singapore')).toBe(false);
    expect(isSameOffsetAsHost(ms, 'Asia/Tokyo')).toBe(false);
    expect(isSameOffsetAsHost(ms, 'Australia/Sydney')).toBe(false);
    expect(isSameOffsetAsHost(ms, 'America/New_York')).toBe(false);
    expect(isSameOffsetAsHost(ms, 'Europe/Paris')).toBe(false);
  });

  it('computes offset at the specific slot instant across DST transitions (London, New York, Sydney)', () => {
    // London observes BST (UTC+1) in summer and GMT (UTC+0) in winter.
    expect(gmtLabel('Europe/London', at('2026-12-22T03:00:00Z'))).toBe('GMT+0');
    expect(gmtLabel('Europe/London', at('2026-07-15T03:00:00Z'))).toBe('GMT+1');
    expect(isSameOffsetAsHost(at('2026-12-22T03:00:00Z'), 'Europe/London')).toBe(true);
    expect(isSameOffsetAsHost(at('2026-07-15T03:00:00Z'), 'Europe/London')).toBe(false);

    // New York springs forward on Sun 2027-03-14: GMT-5 before, GMT-4 after.
    expect(gmtLabel('America/New_York', at('2027-03-12T03:00:00Z'))).toBe('GMT-5');
    expect(gmtLabel('America/New_York', at('2027-03-15T03:00:00Z'))).toBe('GMT-4');
    expect(isSameOffsetAsHost(at('2027-03-12T03:00:00Z'), 'America/New_York')).toBe(false);
    expect(isSameOffsetAsHost(at('2027-03-15T03:00:00Z'), 'America/New_York')).toBe(false);

    // Sydney springs forward on Sun 2026-10-04: GMT+10 before, GMT+11 after.
    expect(gmtLabel('Australia/Sydney', at('2026-10-03T03:00:00Z'))).toBe('GMT+10');
    expect(gmtLabel('Australia/Sydney', at('2026-10-05T03:00:00Z'))).toBe('GMT+11');
    expect(isSameOffsetAsHost(at('2026-10-03T03:00:00Z'), 'Australia/Sydney')).toBe(false);
    expect(isSameOffsetAsHost(at('2026-10-05T03:00:00Z'), 'Australia/Sydney')).toBe(false);
  });

  it('hides host secondary lines in slotSummary when guest offset equals host offset', () => {
    expect(slotSummary(slotDec, 'Europe/London', 'Deep dive', '12h')).toEqual({
      when: 'Tue, Dec 22 · 3:00–4:00 AM',
      hostTime: '',
      mobileTitle: 'Deep dive · Tue, Dec 22',
      mobileTimes: '3:00–4:00 AM London',
      bar: 'Tue, Dec 22 · 3:00 AM London time',
    });
    expect(slotSummary(slotDec, 'Africa/Abidjan', 'Quick chat', '24h')).toEqual({
      when: 'Tue, Dec 22 · 03:00–04:00',
      hostTime: '',
      mobileTitle: 'Quick chat · Tue, Dec 22',
      mobileTimes: '03:00–04:00 Abidjan',
      bar: 'Tue, Dec 22 · 03:00 Abidjan time',
    });
  });

  it('keeps host secondary lines in slotSummary when guest offset differs and canonicalizes legacy aliases', () => {
    // Legacy Asia/Saigon displays canonical "Ho Chi Minh" instead of "Saigon".
    expect(slotSummary(slotDec, 'Asia/Saigon', 'Quick chat', '12h')).toEqual({
      when: 'Tue, Dec 22 · 10:00–11:00 AM',
      hostTime: '3:00–4:00 AM UTC',
      mobileTitle: 'Quick chat · Tue, Dec 22',
      mobileTimes: '10:00–11:00 AM Ho Chi Minh · 3:00 AM UTC',
      bar: 'Tue, Dec 22 · 10:00 AM Ho Chi Minh time',
    });
    expect(slotSummary(slotDec, 'Australia/Sydney', 'Deep dive', '24h')).toEqual({
      when: 'Tue, Dec 22 · 14:00–15:00',
      hostTime: '03:00–04:00 UTC',
      mobileTitle: 'Deep dive · Tue, Dec 22',
      mobileTimes: '14:00–15:00 Sydney · 03:00 UTC',
      bar: 'Tue, Dec 22 · 14:00 Sydney time',
    });
  });
});

describe('12h / 24h clock formatting across all views', () => {
  it('formats 12h and 24h instants accurately including midnight, morning, noon, evening', () => {
    expect(clock(at('2026-12-22T09:30:00Z'), HOST_TIME_ZONE, '12h')).toBe('9:30 AM');
    expect(clock(at('2026-12-22T09:30:00Z'), HOST_TIME_ZONE, '24h')).toBe('09:30');
    expect(clock(at('2026-12-22T12:00:00Z'), HOST_TIME_ZONE, '12h')).toBe('12:00 PM');
    expect(clock(at('2026-12-22T12:00:00Z'), HOST_TIME_ZONE, '24h')).toBe('12:00');
    expect(clock(at('2026-12-22T14:30:00Z'), HOST_TIME_ZONE, '12h')).toBe('2:30 PM');
    expect(clock(at('2026-12-22T14:30:00Z'), HOST_TIME_ZONE, '24h')).toBe('14:30');
    expect(clock24(at('2026-12-22T00:00:00Z'), 'Europe/London')).toBe('00:00');
    expect(clock(at('2026-12-22T00:00:00Z'), 'Europe/London', '12h')).toBe('12:00 AM');
  });

  it('formats timeRange and whenLine in both 12h and 24h', () => {
    const start = at('2026-12-22T11:30:00Z');
    const end = at('2026-12-22T12:30:00Z');
    expect(timeRange(start, end, HOST_TIME_ZONE, '12h')).toBe('11:30 AM–12:30 PM');
    expect(timeRange(start, end, HOST_TIME_ZONE, '24h')).toBe('11:30–12:30');
    expect(whenLine(start, end, HOST_TIME_ZONE, '24h')).toBe('Tue, Dec 22 · 11:30–12:30');
    // Crossing midnight in UTC
    expect(timeRange(at('2026-12-22T23:30:00Z'), at('2026-12-23T00:30:00Z'), 'Europe/London', '24h')).toBe('23:30–00:30');
    expect(timeRange(at('2026-12-22T23:30:00Z'), at('2026-12-23T00:30:00Z'), 'Europe/London', '12h')).toBe('11:30 PM–12:30 AM');
  });

  it('parses and infers default clock preferences safely (real Intl hourCycle detection)', () => {
    expect(parseClockFormat('12h')).toBe('12h');
    expect(parseClockFormat('24h')).toBe('24h');
    expect(parseClockFormat('other')).toBeNull();
    expect(parseClockFormat(null)).toBeNull();
    expect(defaultClockFormat('h23')).toBe('24h');
    expect(defaultClockFormat('h24')).toBe('24h');
    expect(defaultClockFormat('h12')).toBe('12h');
    expect(defaultClockFormat('h11')).toBe('12h');
    expect(defaultClockFormat(undefined)).toBe('12h');
    expect(detectClockFormat('de-DE')).toBe('24h');
    expect(detectClockFormat('vi-VN')).toBe('24h');
    expect(detectClockFormat('en-US')).toBe('12h');
  });

  it('caches Intl.DateTimeFormat per valid zone (including canonical/alias keys) while rejecting unknown zones', () => {
    const first = cachedFormatter('Asia/Ho_Chi_Minh');
    expect(cachedFormatter('Asia/Ho_Chi_Minh')).toBe(first);
    expect(cachedFormatter('Asia/Saigon')).toBe(first);
    expect(cachedFormatter('asia/ho_chi_minh')).toBe(first);
    const sydney = cachedFormatter('Australia/Sydney');
    expect(cachedFormatter('Australia/Sydney')).toBe(sydney);
    expect(sydney).not.toBe(first);
    expect(() => cachedFormatter('Not/A_Zone')).toThrow(RangeError);
    expect(() => cachedFormatter('Not/A_Zone')).toThrow(RangeError);
  });

  it('computes remaining wait time so fast prefilled submits satisfy MIN_FILL_MS', () => {
    expect(MIN_FILL_MS).toBe(2000);
    expect(minFillRemainingMs(0)).toBe(2000);
    expect(minFillRemainingMs(-50)).toBe(2000);
    expect(minFillRemainingMs(Number.NaN)).toBe(2000);
    expect(minFillRemainingMs(450.2)).toBe(1550);
    expect(minFillRemainingMs(1999.1)).toBe(1);
    expect(minFillRemainingMs(2000)).toBe(0);
    expect(minFillRemainingMs(3500)).toBe(0);
  });

  it('/done and /cancel respect 24h clock format and canonicalize legacy zones', () => {
    const raw = JSON.stringify({
      name: 'Linh',
      email: 'linh@example.com',
      type: 60,
      start: '2026-12-22T07:00:00Z',
      end: '2026-12-22T08:00:00Z',
      tz: 'Asia/Saigon',
    });
    const parsed = parseDoneSummary(raw);
    expect(parsed?.tz).toBe('Asia/Ho_Chi_Minh');
    expect(doneView(parsed, '24h')).toMatchObject({
      when: 'Tue, Dec 22 · 14:00–15:00',
      zone: 'Asia/Ho_Chi_Minh',
    });

    const cancelAns = {
      status: 200,
      data: { status: 'pending', type: 60, start: '2026-12-22T07:00:00Z', end: '2026-12-22T08:00:00Z' },
    };
    expect(cancelView(cancelAns, 'Asia/Saigon', '24h')).toEqual({
      kind: 'asking',
      call: 'Deep dive · 60 min',
      when: 'Tue, Dec 22 · 14:00–15:00 Ho Chi Minh',
    });
  });
});

describe('searchable timezone picker filtering (tz-picker.ts)', () => {
  const now = at('2026-12-18T04:00:00Z');
  const entries = buildZoneEntries('Asia/Saigon', now, [
    'Asia/Saigon',
    'Asia/Ho_Chi_Minh',
    'Asia/Calcutta',
    'Europe/Kiev',
    'America/New_York',
    'Australia/Sydney',
    'Europe/London',
    'Asia/Tokyo',
  ]);

  it('finds Ho Chi Minh when searching "saigon" or "vietnam"', () => {
    expect(filterZoneEntries(entries, 'saigon')[0]?.id).toBe('Asia/Ho_Chi_Minh');
    expect(filterZoneEntries(entries, 'vietnam')[0]?.id).toBe('Asia/Ho_Chi_Minh');
  });

  it('finds canonical zones via legacy aliases (calcutta → Kolkata, kiev → Kyiv)', () => {
    expect(filterZoneEntries(entries, 'calcutta')[0]?.id).toBe('Asia/Kolkata');
    expect(filterZoneEntries(entries, 'kiev')[0]?.id).toBe('Europe/Kyiv');
  });

  it('supports multi-word city, offset, and empty/no-match queries', () => {
    expect(filterZoneEntries(entries, 'new york')[0]?.id).toBe('America/New_York');
    expect(filterZoneEntries(entries, 'gmt+11').some((e) => e.id === 'Australia/Sydney')).toBe(true);
    expect(filterZoneEntries(entries, '   ').length).toBe(entries.length);
    expect(filterZoneEntries(entries, 'atlantis-nonexistent')).toEqual([]);
  });
});

describe('URL query prefill & localStorage guest autofill', () => {
  it('validates ISO dates strictly (rejects rolled calendar dates)', () => {
    expect(isIsoDate('2026-12-25')).toBe(true);
    expect(isIsoDate('2028-02-29')).toBe(true); // leap year
    expect(isIsoDate('2026-02-29')).toBe(false);
    expect(isIsoDate('2026-02-30')).toBe(false);
    expect(isIsoDate('2026-13-01')).toBe(false);
    expect(isIsoDate('2026-1-5')).toBe(false);
    expect(isIsoDate('')).toBe(false);
  });

  it('parses valid date, canonicalized tz, slot, and prefill fields from URL search', () => {
    const q = parseBookQuery(
      '?date=2026-12-25&tz=Asia/Saigon&slot=2026-12-25T03:00:00Z&name=Sam+Patel&email=sam@example.com&lang=EN&topic=Building+AI+tools&link=https://sam.dev',
    );
    expect(q).toEqual({
      date: '2026-12-25',
      tz: 'Asia/Ho_Chi_Minh',
      slot: '2026-12-25T03:00:00Z',
      prefill: {
        name: 'Sam Patel',
        email: 'sam@example.com',
        language: 'en',
        topic: 'Building AI tools',
        link: 'https://sam.dev',
      },
    });
  });

  it('ignores invalid date/tz/lang/slot and enforces max lengths on text fields', () => {
    const q = parseBookQuery(
      `?date=2026-02-30&tz=Mars/Base&slot=soon&lang=fr&name=${'A'.repeat(90)}&email=${'b'.repeat(300)}&topic=${'c'.repeat(1200)}&link=${'d'.repeat(400)}`,
    );
    expect(q.date).toBeNull();
    expect(q.tz).toBeNull();
    expect(q.slot).toBeNull();
    expect(q.prefill.language).toBeUndefined();
    expect(q.prefill.name).toHaveLength(60);
    expect(q.prefill.email).toHaveLength(254);
    expect(q.prefill.topic).toHaveLength(1000);
    expect(q.prefill.link).toHaveLength(300);
  });

  it('keeps HTML-like prefill inputs as plain text without stripping valid characters or evaluating markup', () => {
    const q = parseBookQuery('?name=%3Cscript%3Ealert(1)%3C%2Fscript%3E&topic=%3Cimg+src%3Dx+onerror%3Dalert(1)%3E');
    expect(q.prefill.name).toBe('<script>alert(1)</script>');
    expect(q.prefill.topic).toBe('<img src=x onerror=alert(1)>');
  });

  it('never stores or restores topic in saved guest records', () => {
    const built = buildSavedGuest({ name: '  Minh  ', email: ' minh@example.com ', language: 'en', link: ' https://minh.dev ' });
    expect(built).toEqual({ name: 'Minh', email: 'minh@example.com', language: 'en', link: 'https://minh.dev' });
    expect('topic' in built).toBe(false);

    const parsed = parseSavedGuest(JSON.stringify({ ...built, topic: 'Should never be read' }));
    expect(parsed).toEqual(built);
    expect(parseSavedGuest('not json')).toBeNull();
    expect(parseSavedGuest('[]')).toBeNull();
    expect(parseSavedGuest('{}')).toBeNull();
  });

  it('merges URL prefill over saved guest storage; URL always wins and topic never comes from storage', () => {
    const saved = { name: 'Saved Name', email: 'saved@example.com', language: 'es', link: 'https://saved.dev' };

    // URL overrides name and language; email and link come from storage -> usedStorage = true
    const partial = mergePrefill({ name: 'URL Name', language: 'en', topic: 'URL Topic' }, saved);
    expect(partial).toEqual({
      values: {
        name: 'URL Name',
        email: 'saved@example.com',
        language: 'en',
        link: 'https://saved.dev',
        topic: 'URL Topic',
      },
      usedStorage: true,
      storageFields: ['email', 'link'],
    });

    // URL overrides all stored fields -> usedStorage = false
    const fullOverride = mergePrefill(
      { name: 'URL Name', email: 'url@example.com', language: 'en', link: 'https://url.dev' },
      saved,
    );
    expect(fullOverride.usedStorage).toBe(false);
    expect(fullOverride.storageFields).toEqual([]);
    expect(fullOverride.values).toEqual({
      name: 'URL Name',
      email: 'url@example.com',
      language: 'en',
      link: 'https://url.dev',
    });

    // URL overrides all identity fields while saved only has default language 'en' -> usedStorage = false
    const savedDefaultLang = { name: 'Saved Name', email: 'saved@example.com', language: 'en', link: 'https://saved.dev' };
    expect(
      mergePrefill({ name: 'URL Name', email: 'url@example.com', link: 'https://url.dev' }, savedDefaultLang),
    ).toEqual({
      values: { name: 'URL Name', email: 'url@example.com', link: 'https://url.dev' },
      usedStorage: false,
      storageFields: [],
    });

    // Nothing stored -> usedStorage = false
    expect(mergePrefill({ name: 'Only URL' }, null)).toEqual({
      values: { name: 'Only URL' },
      usedStorage: false,
      storageFields: [],
    });
  });

  it('planPrefillApplication never overwrites browser-restored form inputs and tracks only applied storage fields', () => {
    const merged = mergePrefill(
      { topic: 'URL Topic' },
      { name: 'Previous Guest', email: 'prev@example.com', language: 'es', link: 'https://prev.dev' },
    );

    // Browser already restored guest's typed name, email, topic, and picked 'es' -> only empty link gets filled.
    const restored = planPrefillApplication(merged, {
      name: 'Current Guest',
      email: 'current@example.com',
      language: 'es',
      topic: 'Typed topic',
      link: '',
    });
    expect(restored).toEqual({
      write: { link: 'https://prev.dev' },
      appliedStorageFields: ['link'],
    });

    // All inputs already populated -> nothing written, no autofill banner.
    const allPopulated = planPrefillApplication(merged, {
      name: 'Current Guest',
      email: 'current@example.com',
      language: 'es',
      topic: 'Typed topic',
      link: 'https://current.dev',
    });
    expect(allPopulated).toEqual({ write: {}, appliedStorageFields: [] });
  });

  it('resolveTimeSelection preserves ?date and ?slot when timezone changes while slots are still loading', () => {
    const targetSlot = slotAt('2026-12-25T03:00:00Z');
    const otherSlot = slotAt('2026-12-24T02:00:00Z');
    // Step 1: user changes timezone before GET /api/slots resolves (isLoading = true, slots = []).
    const duringLoad = resolveTimeSelection(
      [],
      'America/New_York',
      { day: null, picked: null, pendingDate: '2026-12-24', pendingSlot: targetSlot.start },
      true,
    );
    expect(duringLoad.pendingDate).toBe('2026-12-24');
    expect(duringLoad.pendingSlot).toBe(targetSlot.start);

    // Step 2: slots arrive -> the preserved ?slot is picked and resolved in the new timezone!
    const afterLoad = resolveTimeSelection([otherSlot, targetSlot], 'America/New_York', duringLoad, false);
    expect(afterLoad.picked?.start).toBe(targetSlot.start);
    expect(afterLoad.day).toBe('2026-12-24'); // 2026-12-25T03:00:00Z is Dec 24 10:00 PM in New York
    expect(afterLoad.pendingDate).toBeNull();
    expect(afterLoad.pendingSlot).toBeNull();
  });
});
