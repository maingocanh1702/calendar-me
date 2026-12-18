import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';

// applyD1Migrations is idempotent: it records applied files in d1_migrations.
beforeEach(() => applyD1Migrations(env.DB, env.TEST_MIGRATIONS));

// [name, declared type] in table order; ids and unix-ms times are INTEGER (spec §5.2).
const COLUMNS = [
  ['id', 'INTEGER'], ['public_id', 'TEXT'], ['type', 'INTEGER'], ['start_utc', 'INTEGER'], ['end_utc', 'INTEGER'],
  ['guest_name', 'TEXT'], ['guest_email', 'TEXT'], ['guest_tz', 'TEXT'], ['language', 'TEXT'], ['topic', 'TEXT'],
  ['link', 'TEXT'], ['status', 'TEXT'], ['cancel_token_hash', 'TEXT'], ['decline_note', 'TEXT'],
  ['gcal_event_id', 'TEXT'], ['meet_url', 'TEXT'], ['tg_message_id', 'INTEGER'], ['ip_hash', 'TEXT'],
  ['created_at', 'INTEGER'], ['expires_at', 'INTEGER'], ['decided_at', 'INTEGER'],
];
const NULLABLE = ['link', 'decline_note', 'gcal_event_id', 'meet_url', 'tg_message_id', 'decided_at'];
const STATUSES = ['pending', 'confirmed', 'declined', 'expired', 'cancelled'];

// Inserts one valid bookings row, with `overrides` applied.
function insertBooking(overrides: Record<string, unknown> = {}) {
  const row: Record<string, unknown> = {
    public_id: crypto.randomUUID(), type: 30, start_utc: 1_800_000_000_000, end_utc: 1_800_001_800_000,
    guest_name: 'Guest', guest_email: 'guest@example.com', guest_tz: 'Europe/Paris', language: 'en',
    topic: 'A conversation about books', status: 'pending', cancel_token_hash: 'hash', ip_hash: 'ip',
    created_at: 1_799_000_000_000, expires_at: 1_799_086_400_000, ...overrides,
  };
  const keys = Object.keys(row);
  return env.DB.prepare(`INSERT INTO bookings (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
    .bind(...Object.values(row))
    .run();
}

describe('migrations (spec §5.2)', () => {
  it('M1 every migration applies on a fresh D1', async () => {
    expect(env.TEST_MIGRATIONS.length).toBeGreaterThan(0);
    const { results } = await env.DB.prepare('SELECT name FROM d1_migrations').all<{ name: string }>();
    expect(results.map((r) => r.name)).toEqual(env.TEST_MIGRATIONS.map((m) => m.name));
  });

  it('M2 bookings has exactly the spec columns and types; only the optional ones are nullable', async () => {
    const { results } = await env.DB.prepare('SELECT name, type, "notnull", pk FROM pragma_table_info(?)')
      .bind('bookings')
      .all<{ name: string; type: string; notnull: number; pk: number }>();
    expect(results.map((c) => [c.name, c.type])).toEqual(COLUMNS);
    expect(results.filter((c) => !c.notnull && !c.pk).map((c) => c.name)).toEqual(NULLABLE);
    await expect(insertBooking({ guest_email: null })).rejects.toThrow(/NOT NULL/);
  });

  it.each(STATUSES)('M3 status %s is accepted', async (status) => {
    expect((await insertBooking({ status })).success).toBe(true);
  });

  // Behaviour alone cannot prove "no sixth value", so read the CHECK list from the stored schema.
  it('M3 status CHECK allows exactly the spec states', async () => {
    const table = await env.DB.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bookings'")
      .first<{ sql: string }>();
    const list = table?.sql.match(/CHECK\s*\(\s*status\s+IN\s*\(([^)]*)\)/i)?.[1] ?? '';
    expect(list.split(',').map((v) => v.trim().replace(/^'|'$/g, ''))).toEqual(STATUSES);
  });

  it('M3 any non-empty language code is accepted', async () => {
    expect((await insertBooking({ language: 'vi' })).success).toBe(true);
    expect((await insertBooking({ language: 'ja' })).success).toBe(true);
  });

  it.each([{ status: 'bogus' }, { language: '' }, { language: '   ' }])('M3 CHECK rejects %j', async (bad) => {
    await expect(insertBooking(bad)).rejects.toThrow(/CHECK/);
  });

  it('M4 public_id is unique', async () => {
    await insertBooking({ public_id: 'same-id' });
    await expect(insertBooking({ public_id: 'same-id' })).rejects.toThrow(/UNIQUE/);
  });

  it('M5 indexes cover the spec column lists', async () => {
    const { results: indexes } = await env.DB.prepare("SELECT name FROM pragma_index_list('bookings') WHERE origin = 'c'")
      .all<{ name: string }>();
    const columnLists = await Promise.all(indexes.map(async ({ name }) => {
      const { results } = await env.DB.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno').bind(name).all<{ name: string }>();
      return results.map((c) => c.name).join(',');
    }));
    expect(columnLists).toEqual(expect.arrayContaining(['status,start_utc', 'guest_email,status', 'ip_hash,created_at', 'tg_message_id']));
  });

  it('M6 dev_outbox(id, kind, payload, created_at) accepts a row', async () => {
    await env.DB.prepare('INSERT INTO dev_outbox (kind, payload, created_at) VALUES (?, ?, ?)')
      .bind('mail', '{"to":"guest@example.com"}', 1_800_000_000_000)
      .run();
    const row = await env.DB.prepare('SELECT id, kind, payload, created_at FROM dev_outbox WHERE kind = ?').bind('mail').first();
    expect(row).toMatchObject({ kind: 'mail', payload: '{"to":"guest@example.com"}', created_at: 1_800_000_000_000 });
    expect(typeof row?.id).toBe('number');
  });

  // Migration 0002 (DD-31): the owner's settings, one row per key.
  it('M7 settings is exactly (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)', async () => {
    const { results } = await env.DB.prepare('SELECT name, type, "notnull", pk FROM pragma_table_info(?)')
      .bind('settings')
      .all<{ name: string; type: string; notnull: number; pk: number }>();
    expect(results.map((c) => [c.name, c.type, c.notnull, c.pk])).toEqual([
      ['key', 'TEXT', 0, 1],
      ['value', 'TEXT', 1, 0],
      ['updated_at', 'INTEGER', 1, 0],
    ]);
    await env.DB.prepare('DELETE FROM settings').run();
    const put = (key: string, value: string | null, at: number | null) =>
      env.DB.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)').bind(key, value, at).run();
    expect((await put('notice_hours', '6', 1_800_000_000_000)).success).toBe(true);
    await expect(put('notice_hours', '12', 1_800_000_000_001)).rejects.toThrow(/UNIQUE/);
    await expect(put('other', null, 1)).rejects.toThrow(/NOT NULL/);
    await expect(put('other', 'x', null)).rejects.toThrow(/NOT NULL/);
    await env.DB.prepare('DELETE FROM settings').run();
  });

  it('M8 the schema holds exactly the tables bookings, dev_outbox and settings', async () => {
    const { results } = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name <> 'd1_migrations' ORDER BY name",
    ).all<{ name: string }>();
    expect(results.map((r) => r.name)).toEqual(['bookings', 'dev_outbox', 'settings']);
  });
});
