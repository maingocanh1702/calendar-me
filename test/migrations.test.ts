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
  ['reschedule_count', 'INTEGER'], ['rescheduled_at', 'INTEGER'],
  ['host_reminded_at', 'INTEGER'], ['extra_guests_json', 'TEXT'],
  ['invite_link_id', 'INTEGER'], ['expiry_reminded_at', 'INTEGER'],
];
const NULLABLE = [
  'link', 'decline_note', 'gcal_event_id', 'meet_url', 'tg_message_id', 'decided_at', 'rescheduled_at',
  'host_reminded_at', 'extra_guests_json', 'invite_link_id', 'expiry_reminded_at',
];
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

  it('M8 the schema holds exactly the expected tables', async () => {
    const { results } = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name <> 'd1_migrations' ORDER BY name",
    ).all<{ name: string }>();
    expect(results.map((r) => r.name)).toEqual([
      'bookings',
      'busy_blocks',
      'busy_command_dedup',
      'busy_drafts',
      'busy_picker_ops',
      'confirmed_booking_locks',
      'date_overrides',
      'dev_outbox',
      'host_cancel_drafts',
      'invite_links',
      'link_picker_uses',
      'settings',
    ]);
  });

  it('M9 date_overrides has exact columns, PK, NOT NULL and mode CHECK (off, custom)', async () => {
    const { results } = await env.DB.prepare('SELECT name, type, "notnull", pk FROM pragma_table_info(?)')
      .bind('date_overrides')
      .all<{ name: string; type: string; notnull: number; pk: number }>();
    expect(results.map((c) => [c.name, c.type, c.notnull, c.pk])).toEqual([
      ['host_date', 'TEXT', 0, 1],
      ['mode', 'TEXT', 1, 0],
      ['windows_json', 'TEXT', 0, 0],
      ['updated_at', 'INTEGER', 1, 0],
    ]);
    await env.DB.prepare('DELETE FROM date_overrides').run();
    const put = (date: string, mode: string | null, windows: string | null, at: number | null) =>
      env.DB.prepare('INSERT INTO date_overrides (host_date, mode, windows_json, updated_at) VALUES (?, ?, ?, ?)')
        .bind(date, mode, windows, at)
        .run();
    expect((await put('2027-01-10', 'off', null, 1_800_000_000_000)).success).toBe(true);
    expect((await put('2027-01-11', 'custom', '[[600,720],[840,960]]', 1_800_000_000_000)).success).toBe(true);
    await expect(put('2027-01-10', 'off', null, 1_800_000_000_001)).rejects.toThrow(/UNIQUE/);
    await expect(put('2027-01-12', 'bogus', null, 1)).rejects.toThrow(/CHECK/);
    await expect(put('2027-01-12', null, null, 1)).rejects.toThrow(/NOT NULL/);
    await expect(put('2027-01-12', 'off', null, null)).rejects.toThrow(/NOT NULL/);
    await env.DB.prepare('DELETE FROM date_overrides').run();
  });

  it('M10 bookings reschedule columns default to reschedule_count=0, rescheduled_at=NULL', async () => {
    const publicId = `m10-${crypto.randomUUID()}`;
    await insertBooking({ public_id: publicId });
    const row = await env.DB.prepare('SELECT reschedule_count, rescheduled_at FROM bookings WHERE public_id = ?')
      .bind(publicId)
      .first<{ reschedule_count: number; rescheduled_at: number | null }>();
    expect(row).toEqual({ reschedule_count: 0, rescheduled_at: null });
    await expect(insertBooking({ reschedule_count: null })).rejects.toThrow(/NOT NULL/);
  });

  it('M11 bookings pre-call brief and extra guest columns default to NULL and accept values', async () => {
    const publicId = `m11-${crypto.randomUUID()}`;
    await insertBooking({ public_id: publicId });
    const defaults = await env.DB.prepare('SELECT host_reminded_at, extra_guests_json FROM bookings WHERE public_id = ?')
      .bind(publicId)
      .first<{ host_reminded_at: number | null; extra_guests_json: string | null }>();
    expect(defaults).toEqual({ host_reminded_at: null, extra_guests_json: null });

    const withValuesId = `m11-val-${crypto.randomUUID()}`;
    await insertBooking({
      public_id: withValuesId,
      host_reminded_at: 1_800_000_000_000,
      extra_guests_json: '["co1@example.com","co2@example.com"]',
    });
    const stored = await env.DB.prepare('SELECT host_reminded_at, extra_guests_json FROM bookings WHERE public_id = ?')
      .bind(withValuesId)
      .first<{ host_reminded_at: number | null; extra_guests_json: string | null }>();
    expect(stored).toEqual({
      host_reminded_at: 1_800_000_000_000,
      extra_guests_json: '["co1@example.com","co2@example.com"]',
    });
  });

  it('M12 invite_links has exact columns, constraints, and bookings.invite_link_id defaults to NULL', async () => {
    const { results } = await env.DB.prepare('SELECT name, type, "notnull", pk FROM pragma_table_info(?)')
      .bind('invite_links')
      .all<{ name: string; type: string; notnull: number; pk: number }>();
    expect(results.map((c) => [c.name, c.type, c.notnull, c.pk])).toEqual([
      ['id', 'INTEGER', 0, 1],
      ['code', 'TEXT', 1, 0],
      ['type', 'INTEGER', 1, 0],
      ['label', 'TEXT', 1, 0],
      ['auto_approve', 'INTEGER', 1, 0],
      ['ignore_notice', 'INTEGER', 1, 0],
      ['custom_windows_json', 'TEXT', 0, 0],
      ['max_uses', 'INTEGER', 1, 0],
      ['uses_count', 'INTEGER', 1, 0],
      ['expires_at', 'INTEGER', 1, 0],
      ['created_at', 'INTEGER', 1, 0],
      ['revoked_at', 'INTEGER', 0, 0],
    ]);

    await env.DB.batch([env.DB.prepare('DELETE FROM bookings'), env.DB.prepare('DELETE FROM invite_links')]);
    const put = (overrides: Record<string, unknown> = {}) => {
      const row = {
        code: `code-${crypto.randomUUID()}`,
        type: 30,
        label: 'Quick chat',
        auto_approve: 0,
        ignore_notice: 0,
        custom_windows_json: null,
        max_uses: 1,
        uses_count: 0,
        expires_at: 1_801_209_600_000,
        created_at: 1_800_000_000_000,
        revoked_at: null,
        ...overrides,
      };
      const keys = Object.keys(row);
      return env.DB.prepare(`INSERT INTO invite_links (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')}) RETURNING id`)
        .bind(...Object.values(row))
        .first<{ id: number }>();
    };

    for (const mins of [15, 30, 45, 60]) {
      const inserted = await put({ type: mins });
      expect(typeof inserted?.id).toBe('number');
    }
    const vip = await put({ code: 'unique-code', type: 60, label: 'VIP chat', auto_approve: 1, ignore_notice: 1 });
    await expect(put({ code: 'unique-code' })).rejects.toThrow(/UNIQUE/);
    await expect(put({ type: 20 })).rejects.toThrow(/CHECK/);
    await expect(put({ auto_approve: 2 })).rejects.toThrow(/CHECK/);
    await expect(put({ ignore_notice: -1 })).rejects.toThrow(/CHECK/);
    await expect(put({ max_uses: 0 })).rejects.toThrow(/CHECK/);
    await expect(put({ uses_count: -1 })).rejects.toThrow(/CHECK/);

    const defaultId = `m12-def-${crypto.randomUUID()}`;
    await insertBooking({ public_id: defaultId });
    const defRow = await env.DB.prepare('SELECT invite_link_id FROM bookings WHERE public_id = ?').bind(defaultId).first();
    expect(defRow).toEqual({ invite_link_id: null });

    const linkedId = `m12-link-${crypto.randomUUID()}`;
    await insertBooking({ public_id: linkedId, invite_link_id: vip!.id });
    const linkedRow = await env.DB.prepare('SELECT invite_link_id FROM bookings WHERE public_id = ?').bind(linkedId).first();
    expect(linkedRow).toEqual({ invite_link_id: vip!.id });
  });

  // Migration 0007: busy_blocks and busy_drafts tables, CHECK constraints, UNIQUE & indexes.
  it('M13 busy_blocks and busy_drafts have exact columns, CHECKs, UNIQUE constraints, and indexes', async () => {
    const { results: blockCols } = await env.DB.prepare('SELECT name, type, "notnull", pk FROM pragma_table_info(?)')
      .bind('busy_blocks')
      .all<{ name: string; type: string; notnull: number; pk: number }>();
    expect(blockCols.map((c) => [c.name, c.type, c.notnull, c.pk])).toEqual([
      ['id', 'INTEGER', 0, 1],
      ['public_id', 'TEXT', 1, 0],
      ['status', 'TEXT', 1, 0],
      ['start_utc', 'INTEGER', 1, 0],
      ['end_utc', 'INTEGER', 1, 0],
      ['title', 'TEXT', 1, 0],
      ['recurrence_rule', 'TEXT', 0, 0],
      ['recurrence_label', 'TEXT', 0, 0],
      ['recurrence_end_utc', 'INTEGER', 0, 0],
      ['gcal_event_id', 'TEXT', 1, 0],
      ['tg_message_id', 'INTEGER', 0, 0],
      ['dedup_key', 'TEXT', 0, 0],
      ['created_at', 'INTEGER', 1, 0],
      ['claimed_at', 'INTEGER', 0, 0],
      ['removed_at', 'INTEGER', 0, 0],
    ]);

    const { results: draftCols } = await env.DB.prepare('SELECT name, type, "notnull", pk FROM pragma_table_info(?)')
      .bind('busy_drafts')
      .all<{ name: string; type: string; notnull: number; pk: number }>();
    expect(draftCols.map((c) => [c.name, c.type, c.notnull, c.pk])).toEqual([
      ['tg_message_id', 'INTEGER', 0, 1],
      ['op_id', 'TEXT', 1, 0],
      ['step', 'TEXT', 1, 0],
      ['revision', 'INTEGER', 1, 0],
      ['claimed_at', 'INTEGER', 0, 0],
      ['last_callback_id', 'TEXT', 0, 0],
      ['op_public_id', 'TEXT', 1, 0],
      ['host_date', 'TEXT', 1, 0],
      ['start_min', 'INTEGER', 1, 0],
      ['end_min', 'INTEGER', 1, 0],
      ['start_utc', 'INTEGER', 1, 0],
      ['end_utc', 'INTEGER', 1, 0],
      ['recurrence_rule', 'TEXT', 0, 0],
      ['recurrence_end_utc', 'INTEGER', 0, 0],
      ['recurrence_label', 'TEXT', 0, 0],
      ['custom_days_mask', 'INTEGER', 1, 0],
      ['custom_weeks', 'INTEGER', 1, 0],
      ['created_at', 'INTEGER', 1, 0],
      ['expires_at', 'INTEGER', 1, 0],
    ]);

    const { results: opCols } = await env.DB.prepare('SELECT name, type, "notnull", pk FROM pragma_table_info(?)')
      .bind('busy_picker_ops')
      .all<{ name: string; type: string; notnull: number; pk: number }>();
    expect(opCols.map((c) => [c.name, c.type, c.notnull, c.pk])).toEqual([
      ['op_id', 'TEXT', 0, 1],
      ['tg_message_id', 'INTEGER', 0, 0],
      ['status', 'TEXT', 1, 0],
      ['next_revision', 'INTEGER', 1, 0],
      ['created_at', 'INTEGER', 1, 0],
      ['expires_at', 'INTEGER', 1, 0],
      ['closed_at', 'INTEGER', 0, 0],
    ]);

    const { results: dedupCols } = await env.DB.prepare('SELECT name, type, "notnull", pk FROM pragma_table_info(?)')
      .bind('busy_command_dedup')
      .all<{ name: string; type: string; notnull: number; pk: number }>();
    expect(dedupCols.map((c) => [c.name, c.type, c.notnull, c.pk])).toEqual([
      ['dedup_key', 'TEXT', 0, 1],
      ['public_id', 'TEXT', 1, 0],
      ['created_at', 'INTEGER', 1, 0],
    ]);

    const { results: blockIdx } = await env.DB.prepare("SELECT name FROM pragma_index_list('busy_blocks') WHERE origin = 'c'")
      .all<{ name: string }>();
    expect(blockIdx.map((i) => i.name)).toEqual(expect.arrayContaining(['idx_busy_blocks_active_end', 'idx_busy_blocks_gcal']));

    const { results: draftIdx } = await env.DB.prepare("SELECT name FROM pragma_index_list('busy_drafts') WHERE origin = 'c'")
      .all<{ name: string }>();
    expect(draftIdx.map((i) => i.name)).toEqual(expect.arrayContaining(['idx_busy_drafts_expires']));

    await env.DB.batch([env.DB.prepare('DELETE FROM busy_blocks'), env.DB.prepare('DELETE FROM busy_drafts')]);

    const putBlock = (overrides: Record<string, unknown> = {}) => {
      const row = {
        public_id: `b-${crypto.randomUUID()}`,
        status: 'active',
        start_utc: 1_800_000_000_000,
        end_utc: 1_800_003_600_000,
        title: 'Focus work',
        recurrence_rule: null,
        recurrence_label: null,
        recurrence_end_utc: 1_800_003_600_000,
        gcal_event_id: `gcal-${crypto.randomUUID()}`,
        tg_message_id: null,
        dedup_key: null,
        created_at: 1_799_900_000_000,
        claimed_at: null,
        removed_at: null,
        ...overrides,
      };
      const keys = Object.keys(row);
      return env.DB.prepare(`INSERT INTO busy_blocks (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
        .bind(...Object.values(row))
        .run();
    };

    // One-off, ongoing (recurrence_end_utc NULL), cancelling/cancelled states, and multiple NULL dedup_key rows succeed
    expect((await putBlock({ public_id: 'busy-1', gcal_event_id: 'gcal-uniq-1', dedup_key: 'cmd:101' })).success).toBe(true);
    expect((await putBlock({ status: 'cancelling', dedup_key: null })).success).toBe(true);
    expect((await putBlock({ status: 'cancelled', removed_at: 1_800_000_000_000, dedup_key: null })).success).toBe(true);
    expect((await putBlock({ recurrence_rule: 'FREQ=DAILY', recurrence_end_utc: null, dedup_key: null })).success).toBe(true);
    expect((await putBlock({ dedup_key: null })).success).toBe(true);

    // UNIQUE constraints on public_id, gcal_event_id, and dedup_key
    await expect(putBlock({ public_id: 'busy-1' })).rejects.toThrow(/UNIQUE/);
    await expect(putBlock({ gcal_event_id: 'gcal-uniq-1' })).rejects.toThrow(/UNIQUE/);
    await expect(putBlock({ dedup_key: 'cmd:101' })).rejects.toThrow(/UNIQUE/);

    // CHECK constraints on busy_blocks
    await expect(putBlock({ status: 'bogus' })).rejects.toThrow(/CHECK/);
    await expect(putBlock({ end_utc: 1_800_000_000_000 })).rejects.toThrow(/CHECK/);
    await expect(putBlock({ recurrence_end_utc: 1_800_000_000_001 })).rejects.toThrow(/CHECK/);

    const putDraft = (overrides: Record<string, unknown> = {}) => {
      const row = {
        tg_message_id: Math.floor(Math.random() * 1_000_000) + 1000,
        step: 'review',
        revision: 1,
        last_callback_id: null,
        op_public_id: `op-${crypto.randomUUID()}`,
        host_date: '2027-01-10',
        start_min: 600,
        end_min: 720,
        start_utc: 1_800_000_000_000,
        end_utc: 1_800_007_200_000,
        recurrence_rule: null,
        recurrence_end_utc: 1_800_007_200_000,
        recurrence_label: null,
        custom_days_mask: 0,
        custom_weeks: 4,
        created_at: 1_799_900_000_000,
        expires_at: 1_799_901_800_000,
        ...overrides,
      };
      const keys = Object.keys(row);
      return env.DB.prepare(`INSERT INTO busy_drafts (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
        .bind(...Object.values(row))
        .run();
    };

    expect((await putDraft({ tg_message_id: 500, custom_days_mask: 127, custom_weeks: 0 })).success).toBe(true);
    await expect(putDraft({ tg_message_id: 500 })).rejects.toThrow(/UNIQUE/);
    await expect(putDraft({ step: 'bogus' })).rejects.toThrow(/CHECK/);
    await expect(putDraft({ revision: 0 })).rejects.toThrow(/CHECK/);
    await expect(putDraft({ end_utc: 1_800_000_000_000 })).rejects.toThrow(/CHECK/);
    await expect(putDraft({ start_min: 720, end_min: 720 })).rejects.toThrow(/CHECK/);
    await expect(putDraft({ start_min: -1 })).rejects.toThrow(/CHECK/);
    await expect(putDraft({ end_min: 1441 })).rejects.toThrow(/CHECK/);
    await expect(putDraft({ custom_days_mask: 128 })).rejects.toThrow(/CHECK/);
    await expect(putDraft({ custom_weeks: -1 })).rejects.toThrow(/CHECK/);
  });

  // Migration 0008: host_cancel_drafts (leased, revision-bound), link_picker_uses and confirmed_booking_locks tables.
  it('M14 host_cancel_drafts and link_picker_uses have exact columns, PK, NOT NULL, CHECKs and indexes', async () => {
    const { results: cols } = await env.DB.prepare('SELECT name, type, "notnull", pk FROM pragma_table_info(?)')
      .bind('host_cancel_drafts')
      .all<{ name: string; type: string; notnull: number; pk: number }>();
    expect(cols.map((c) => [c.name, c.type, c.notnull, c.pk])).toEqual([
      ['tg_message_id', 'INTEGER', 0, 1],
      ['booking_public_id', 'TEXT', 1, 0],
      ['expected_reschedule_count', 'INTEGER', 1, 0],
      ['source_view', 'TEXT', 1, 0],
      ['claimed_at', 'INTEGER', 0, 0],
      ['created_at', 'INTEGER', 1, 0],
      ['expires_at', 'INTEGER', 1, 0],
    ]);

    const { results: idx } = await env.DB.prepare("SELECT name FROM pragma_index_list('host_cancel_drafts') WHERE origin = 'c'")
      .all<{ name: string }>();
    expect(idx.map((i) => i.name)).toEqual(expect.arrayContaining(['idx_host_cancel_drafts_expires']));

    await env.DB.batch([env.DB.prepare('DELETE FROM host_cancel_drafts'), env.DB.prepare('DELETE FROM link_picker_uses')]);
    const put = (overrides: Record<string, unknown> = {}) => {
      const row = {
        tg_message_id: 9001,
        booking_public_id: 'pub-1',
        expected_reschedule_count: 0,
        source_view: 'upcoming',
        claimed_at: null,
        created_at: 1_800_000_000_000,
        expires_at: 1_800_000_900_000,
        ...overrides,
      };
      const keys = Object.keys(row);
      return env.DB.prepare(`INSERT INTO host_cancel_drafts (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
        .bind(...Object.values(row))
        .run();
    };

    expect((await put({ tg_message_id: 9001, source_view: 'upcoming' })).success).toBe(true);
    expect((await put({ tg_message_id: 9002, source_view: 'card', expected_reschedule_count: 2, claimed_at: 1_800_000_000_001 })).success).toBe(true);
    await expect(put({ tg_message_id: 9001 })).rejects.toThrow(/UNIQUE/);
    await expect(put({ tg_message_id: 9003, source_view: 'bogus' })).rejects.toThrow(/CHECK/);
    await expect(put({ tg_message_id: 9007, expected_reschedule_count: -1 })).rejects.toThrow(/CHECK/);
    await expect(put({ tg_message_id: 9004, booking_public_id: null })).rejects.toThrow(/NOT NULL/);
    await expect(put({ tg_message_id: 9005, created_at: null })).rejects.toThrow(/NOT NULL/);
    await expect(put({ tg_message_id: 9006, expires_at: null })).rejects.toThrow(/NOT NULL/);

    const { results: lpCols } = await env.DB.prepare('SELECT name, type, "notnull", pk FROM pragma_table_info(?)')
      .bind('link_picker_uses')
      .all<{ name: string; type: string; notnull: number; pk: number }>();
    expect(lpCols.map((c) => [c.name, c.type, c.notnull, c.pk])).toEqual([
      ['tg_message_id', 'INTEGER', 0, 1],
      ['invite_code', 'TEXT', 1, 0],
      ['created_at', 'INTEGER', 1, 0],
    ]);

    const { results: lpIdx } = await env.DB.prepare("SELECT name FROM pragma_index_list('link_picker_uses') WHERE origin = 'c'")
      .all<{ name: string }>();
    expect(lpIdx.map((i) => i.name)).toEqual(expect.arrayContaining(['idx_link_picker_uses_created']));

    const putLp = (tgMessageId: number, inviteCode: string | null, createdAt: number | null) =>
      env.DB.prepare('INSERT INTO link_picker_uses (tg_message_id, invite_code, created_at) VALUES (?, ?, ?)')
        .bind(tgMessageId, inviteCode, createdAt)
        .run();
    expect((await putLp(710, 'code-1', 1_800_000_000_000)).success).toBe(true);
    await expect(putLp(710, 'code-2', 1_800_000_000_001)).rejects.toThrow(/UNIQUE/);
    await expect(putLp(711, null, 1_800_000_000_000)).rejects.toThrow(/NOT NULL/);
    await expect(putLp(712, 'code-3', null)).rejects.toThrow(/NOT NULL/);

    const { results: cblCols } = await env.DB.prepare('SELECT name, type, "notnull", pk FROM pragma_table_info(?)')
      .bind('confirmed_booking_locks')
      .all<{ name: string; type: string; notnull: number; pk: number }>();
    expect(cblCols.map((c) => [c.name, c.type, c.notnull, c.pk])).toEqual([
      ['booking_id', 'INTEGER', 0, 1],
      ['owner', 'TEXT', 1, 0],
      ['claimed_at', 'INTEGER', 1, 0],
    ]);

    const { results: cblIdx } = await env.DB.prepare("SELECT name FROM pragma_index_list('confirmed_booking_locks') WHERE origin = 'c'")
      .all<{ name: string }>();
    expect(cblIdx.map((i) => i.name)).toEqual(expect.arrayContaining(['idx_confirmed_booking_locks_claimed']));

    const putLock = (bookingId: number, owner: string | null, claimedAt: number | null) =>
      env.DB.prepare('INSERT INTO confirmed_booking_locks (booking_id, owner, claimed_at) VALUES (?, ?, ?)')
        .bind(bookingId, owner, claimedAt)
        .run();
    expect((await putLock(101, 'reschedule', 1_800_000_000_000)).success).toBe(true);
    expect((await putLock(102, 'host_cancel', 1_800_000_000_000)).success).toBe(true);
    await expect(putLock(101, 'host_cancel', 1_800_000_000_001)).rejects.toThrow(/UNIQUE/);
    await expect(putLock(103, 'bogus', 1_800_000_000_000)).rejects.toThrow(/CHECK/);
    await expect(putLock(104, null, 1_800_000_000_000)).rejects.toThrow(/NOT NULL/);
    await expect(putLock(105, 'reschedule', null)).rejects.toThrow(/NOT NULL/);

    await env.DB.batch([
      env.DB.prepare('DELETE FROM host_cancel_drafts'),
      env.DB.prepare('DELETE FROM link_picker_uses'),
      env.DB.prepare('DELETE FROM confirmed_booking_locks'),
    ]);
  });

  // Migration 0009: bookings.expiry_reminded_at defaults to NULL and idx_bookings_expiry_remind exists.
  it('M15 bookings.expiry_reminded_at defaults to NULL, accepts integer timestamps, and is indexed', async () => {
    const defId = `m15-def-${crypto.randomUUID()}`;
    await insertBooking({ public_id: defId });
    const defRow = await env.DB.prepare('SELECT expiry_reminded_at FROM bookings WHERE public_id = ?')
      .bind(defId)
      .first<{ expiry_reminded_at: number | null }>();
    expect(defRow).toEqual({ expiry_reminded_at: null });

    const setId = `m15-set-${crypto.randomUUID()}`;
    await insertBooking({ public_id: setId, expiry_reminded_at: 1_800_000_000_000 });
    const setRow = await env.DB.prepare('SELECT expiry_reminded_at FROM bookings WHERE public_id = ?')
      .bind(setId)
      .first<{ expiry_reminded_at: number | null }>();
    expect(setRow).toEqual({ expiry_reminded_at: 1_800_000_000_000 });

    const { results: idx } = await env.DB.prepare("SELECT name FROM pragma_index_list('bookings') WHERE origin = 'c'")
      .all<{ name: string }>();
    expect(idx.map((i) => i.name)).toEqual(expect.arrayContaining(['idx_bookings_expiry_remind']));
  });
});
