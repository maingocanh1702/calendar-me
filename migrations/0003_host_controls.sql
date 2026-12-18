-- Date-specific host overrides (day off or custom split time windows in host time).
-- Global settings (notice_hours, bookings_paused, pause_message, daily_cap) live in the existing `settings` table.
CREATE TABLE date_overrides (
  host_date TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('off', 'custom')),
  windows_json TEXT,
  updated_at INTEGER NOT NULL
);
