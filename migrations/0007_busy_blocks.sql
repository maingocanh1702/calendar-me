-- Phase 6 (DD-45): Host busy time blocks synced 2-way with Google Calendar `primary`,
-- plus ephemeral Telegram picker drafts with lifecycle/revision tracking and atomic concurrency guards.
CREATE TABLE busy_blocks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  public_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('creating', 'cancelling', 'cancelled', 'active', 'removing', 'removed')),
  start_utc INTEGER NOT NULL,
  end_utc INTEGER NOT NULL,
  title TEXT NOT NULL,
  recurrence_rule TEXT,
  recurrence_label TEXT,
  recurrence_end_utc INTEGER,
  gcal_event_id TEXT NOT NULL UNIQUE,
  tg_message_id INTEGER,
  dedup_key TEXT UNIQUE,
  created_at INTEGER NOT NULL,
  claimed_at INTEGER,
  removed_at INTEGER,
  CHECK (end_utc > start_utc),
  CHECK (recurrence_end_utc IS NULL OR recurrence_end_utc >= end_utc)
);

CREATE INDEX idx_busy_blocks_active_end ON busy_blocks (status, removed_at, recurrence_end_utc);
CREATE INDEX idx_busy_blocks_gcal ON busy_blocks (gcal_event_id);

CREATE TABLE busy_command_dedup (
  dedup_key TEXT PRIMARY KEY,
  public_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX idx_busy_command_dedup_created ON busy_command_dedup (created_at);

CREATE TABLE busy_picker_ops (
  op_id TEXT PRIMARY KEY,
  tg_message_id INTEGER,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'saved', 'cancelled', 'expired')),
  next_revision INTEGER NOT NULL DEFAULT 1 CHECK (next_revision >= 1),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  closed_at INTEGER
);

CREATE INDEX idx_busy_picker_ops_expires ON busy_picker_ops (status, expires_at);

CREATE TABLE busy_drafts (
  tg_message_id INTEGER PRIMARY KEY,
  op_id TEXT NOT NULL DEFAULT '',
  step TEXT NOT NULL DEFAULT 'review' CHECK (step IN ('date', 'start', 'duration', 'review', 'repeat', 'custom', 'saving', 'cancelling', 'saved', 'cancelled')),
  revision INTEGER NOT NULL DEFAULT 1,
  claimed_at INTEGER,
  last_callback_id TEXT,
  op_public_id TEXT NOT NULL,
  host_date TEXT NOT NULL,
  start_min INTEGER NOT NULL,
  end_min INTEGER NOT NULL,
  start_utc INTEGER NOT NULL,
  end_utc INTEGER NOT NULL,
  recurrence_rule TEXT,
  recurrence_end_utc INTEGER,
  recurrence_label TEXT,
  custom_days_mask INTEGER NOT NULL DEFAULT 0,
  custom_weeks INTEGER NOT NULL DEFAULT 4,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  CHECK (end_utc > start_utc),
  CHECK (start_min >= 0 AND start_min < 1440 AND end_min > start_min AND end_min <= 1440),
  CHECK (custom_days_mask >= 0 AND custom_days_mask <= 127),
  CHECK (custom_weeks >= 0),
  CHECK (revision >= 1)
);

CREATE INDEX idx_busy_drafts_expires ON busy_drafts (expires_at);
