-- Booking requests and their state. Times are unix ms UTC.
CREATE TABLE bookings (
  id INTEGER PRIMARY KEY,
  public_id TEXT NOT NULL UNIQUE,              -- random, >= 128 bits, url-safe
  type INTEGER NOT NULL,
  start_utc INTEGER NOT NULL,
  end_utc INTEGER NOT NULL,
  guest_name TEXT NOT NULL,
  guest_email TEXT NOT NULL,
  guest_tz TEXT NOT NULL,
  language TEXT NOT NULL CHECK (length(trim(language)) > 0),
  topic TEXT NOT NULL,
  link TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'declined', 'expired', 'cancelled')),
  cancel_token_hash TEXT NOT NULL,             -- SHA-256 of the cancel token (the token itself is only in the email link)
  decline_note TEXT,
  gcal_event_id TEXT,
  meet_url TEXT,
  tg_message_id INTEGER,
  ip_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  decided_at INTEGER
);

CREATE INDEX bookings_status_start ON bookings (status, start_utc);
CREATE INDEX bookings_email_status ON bookings (guest_email, status);
CREATE INDEX bookings_ip_created ON bookings (ip_hash, created_at);
CREATE INDEX bookings_tg_message ON bookings (tg_message_id);

-- DEV_MODE only: the fake Google, Telegram, and mail adapters write here instead of making outbound calls.
CREATE TABLE dev_outbox (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
