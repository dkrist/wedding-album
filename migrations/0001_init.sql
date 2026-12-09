CREATE TABLE IF NOT EXISTS guests (
  token       TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  email       TEXT,
  phone       TEXT,
  contact_by  TEXT,
  notes       TEXT,
  sent_at     TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS photos (
  id           TEXT PRIMARY KEY,
  guest_token  TEXT NOT NULL REFERENCES guests(token),
  r2_key       TEXT NOT NULL,
  content_type TEXT NOT NULL,
  bytes        INTEGER,
  width        INTEGER,
  height       INTEGER,
  taken_at     TEXT,
  caption      TEXT,
  status       TEXT NOT NULL DEFAULT 'pending',  -- pending | approved | rejected
  uploaded_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_photos_status ON photos(status, uploaded_at);
CREATE INDEX IF NOT EXISTS idx_photos_guest  ON photos(guest_token);
