-- Host pre-call Telegram brief tracking and optional extra guest emails.
ALTER TABLE bookings ADD COLUMN host_reminded_at INTEGER;
ALTER TABLE bookings ADD COLUMN extra_guests_json TEXT; -- NULL or JSON array of up to 2 extra guest emails
