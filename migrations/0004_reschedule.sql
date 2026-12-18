-- Direct reschedule tracking.
-- Manage tokens use deterministic HMAC-SHA256 stored in existing `cancel_token_hash`.
ALTER TABLE bookings ADD COLUMN reschedule_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE bookings ADD COLUMN rescheduled_at INTEGER;
