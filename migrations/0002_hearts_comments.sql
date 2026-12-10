CREATE TABLE IF NOT EXISTS hearts (
  photo_id    TEXT NOT NULL REFERENCES photos(id),
  guest_token TEXT NOT NULL REFERENCES guests(token),
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (photo_id, guest_token)
);

CREATE TABLE IF NOT EXISTS comments (
  id          TEXT PRIMARY KEY,
  photo_id    TEXT NOT NULL REFERENCES photos(id),
  guest_token TEXT NOT NULL REFERENCES guests(token),
  body        TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'visible',  -- visible | hidden
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_comments_photo ON comments(photo_id, created_at);
CREATE INDEX IF NOT EXISTS idx_hearts_photo   ON hearts(photo_id);

-- Site settings editable from /admin (couple names, invite message, cover photo version)
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT
);
