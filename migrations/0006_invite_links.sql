-- Single-use and VIP invite links created via Telegram `/link`.
CREATE TABLE invite_links (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,                    -- 16-byte base64url random token
  type INTEGER NOT NULL CHECK (type IN (15, 30, 45, 60)),
  label TEXT NOT NULL,                          -- e.g. 'Quick chat', 'VIP chat'
  auto_approve INTEGER NOT NULL DEFAULT 0 CHECK (auto_approve IN (0, 1)),
  ignore_notice INTEGER NOT NULL DEFAULT 0 CHECK (ignore_notice IN (0, 1)),
  custom_windows_json TEXT,                     -- optional override windows for this invite
  max_uses INTEGER NOT NULL DEFAULT 1 CHECK (max_uses >= 1),
  uses_count INTEGER NOT NULL DEFAULT 0 CHECK (uses_count >= 0),
  expires_at INTEGER NOT NULL,                  -- default: created_at + 14 days
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);

CREATE INDEX invite_links_active ON invite_links (revoked_at, expires_at);

ALTER TABLE bookings ADD COLUMN invite_link_id INTEGER REFERENCES invite_links(id);
CREATE INDEX bookings_invite_link ON bookings (invite_link_id);
