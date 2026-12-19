-- Phase 8 (DD-47): Track at-most-once Telegram expiry reminder on pending bookings.
-- Morning digest preferences and daily dedup key live in the existing `settings` table.
ALTER TABLE bookings ADD COLUMN expiry_reminded_at INTEGER;

CREATE INDEX idx_bookings_expiry_remind
  ON bookings (status, expiry_reminded_at, expires_at);
