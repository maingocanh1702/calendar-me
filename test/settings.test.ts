// The owner's notice setting in D1 (DD-31; L12 build task 1 and its invariants): getNoticeHours gives the stored value
// when it is 1, 6, 12 or 24 and 24 otherwise (no row, a bad value, a D1 error, no table yet); setNoticeHours stores
// only those four values, as one row that a second call updates.
import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getNoticeHours, setNoticeHours } from '../src/worker/lib/settings';

const NOW = Date.parse('2027-01-04T05:00:00Z');

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.prepare('DELETE FROM settings').run();
});

afterEach(() => vi.restoreAllMocks());

const store = (value: string, key = 'notice_hours') =>
  env.DB.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)').bind(key, value, NOW).run();
const rows = async () => (await env.DB.prepare('SELECT key, value, updated_at FROM settings ORDER BY key').all()).results;

describe('getNoticeHours', () => {
  it('an empty table gives 24', async () => {
    expect(await getNoticeHours(env.DB)).toBe(24);
  });

  it.each([1, 6, 12, 24])('a stored %i gives %i', async (hours) => {
    await store(String(hours));
    expect(await getNoticeHours(env.DB)).toBe(hours);
  });

  it.each(['7', 'abc', '', '0', '-1', '6.5', '48', '6h', 'null'])('a stored %j gives 24', async (value) => {
    await store(value);
    expect(await getNoticeHours(env.DB)).toBe(24);
  });

  it('another key does not count', async () => {
    await store('6', 'notice');
    expect(await getNoticeHours(env.DB)).toBe(24);
  });

  it('a D1 error gives 24 and logs the error class only', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failing = {
      prepare() {
        throw new TypeError('D1_ERROR: the database said something private');
      },
    } as unknown as D1Database;
    expect(await getNoticeHours(failing)).toBe(24);
    expect(error.mock.calls).toEqual([['settings: notice read failed (TypeError)']]);
  });

  it('no settings table yet (migration 0002 not applied) gives 24', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await env.DB.prepare('ALTER TABLE settings RENAME TO settings_away').run();
    try {
      expect(await getNoticeHours(env.DB)).toBe(24);
    } finally {
      await env.DB.prepare('ALTER TABLE settings_away RENAME TO settings').run();
    }
    const logged = error.mock.calls.flat().map(String).join('\n');
    expect(logged).toMatch(/^settings: notice read failed \(\w+\)$/);
    expect(logged).not.toContain('no such table');
  });
});

describe('setNoticeHours', () => {
  it('stores one row, and a second call updates it in place (value and updated_at)', async () => {
    await setNoticeHours(env.DB, 6, NOW);
    expect(await rows()).toEqual([{ key: 'notice_hours', value: '6', updated_at: NOW }]);
    await setNoticeHours(env.DB, 12, NOW + 1000);
    expect(await rows()).toEqual([{ key: 'notice_hours', value: '12', updated_at: NOW + 1000 }]);
    expect(await getNoticeHours(env.DB)).toBe(12);
  });

  it.each([1, 6, 12, 24])('%i round-trips through getNoticeHours', async (hours) => {
    await setNoticeHours(env.DB, hours, NOW);
    expect(await getNoticeHours(env.DB)).toBe(hours);
  });

  it.each([0, 7, -1, 2, 48, 6.5, NaN, Infinity])('refuses %d: throws and writes nothing', async (hours) => {
    await setNoticeHours(env.DB, 6, NOW);
    await expect(setNoticeHours(env.DB, hours, NOW + 1)).rejects.toThrow(RangeError);
    expect(await rows()).toEqual([{ key: 'notice_hours', value: '6', updated_at: NOW }]);
  });

  it('refuses the string "6": the check runs at run time, not only in the type', async () => {
    await expect(setNoticeHours(env.DB, '6' as unknown as number, NOW)).rejects.toThrow(RangeError);
    expect(await rows()).toEqual([]);
  });
});
