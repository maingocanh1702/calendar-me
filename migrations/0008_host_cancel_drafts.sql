-- Phase 7 (DD-46): Ephemeral leased confirmation prompts so replying to a Host Cancel confirmation
-- cancels that exact confirmed booking & revision with an optional personal note (never on stray replies),
-- and link_picker_uses ensures replayed `/link` picker callbacks never mint duplicate invite links.
CREATE TABLE host_cancel_drafts (
  tg_message_id INTEGER PRIMARY KEY,
  booking_public_id TEXT NOT NULL,
  expected_reschedule_count INTEGER NOT NULL DEFAULT 0 CHECK (expected_reschedule_count >= 0),
  source_view TEXT NOT NULL CHECK (source_view IN ('card', 'upcoming')),
  claimed_at INTEGER,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX idx_host_cancel_drafts_expires ON host_cancel_drafts (expires_at);

CREATE TABLE link_picker_uses (
  tg_message_id INTEGER PRIMARY KEY,
  invite_code TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX idx_link_picker_uses_created ON link_picker_uses (created_at);

CREATE TABLE confirmed_booking_locks (
  booking_id INTEGER PRIMARY KEY,
  owner TEXT NOT NULL CHECK (owner IN ('reschedule', 'host_cancel')),
  claimed_at INTEGER NOT NULL
);

CREATE INDEX idx_confirmed_booking_locks_claimed ON confirmed_booking_locks (claimed_at);
