CREATE TABLE audit_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  staff_id   INTEGER,
  action     TEXT NOT NULL,
  entity     TEXT,
  entity_id  TEXT,
  detail     TEXT,
  ip         TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE claim_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  claim_id   INTEGER NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  status     TEXT NOT NULL,
  note       TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE claims (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  ref            TEXT NOT NULL UNIQUE,
  token_hash     TEXT NOT NULL UNIQUE,
  token_enc      TEXT,
  destination_id INTEGER REFERENCES destinations(id),
  family_name    TEXT,
  phone          TEXT,
  city           TEXT,
  locale         TEXT NOT NULL DEFAULT 'en',
  status         TEXT NOT NULL DEFAULT 'reserved',
  gift_path      TEXT,
  gift_note      TEXT,
  created_at     TEXT NOT NULL,
  expires_at     TEXT,
  claimed_at     TEXT,
  updated_at     TEXT NOT NULL,
  created_by     INTEGER REFERENCES staff(id)
, email TEXT, email_optout INTEGER NOT NULL DEFAULT 0, optout_token TEXT, tracking_number TEXT, tracking_carrier TEXT, tracking_url TEXT, tracking_status TEXT, tracking_note TEXT, gift_preference TEXT);

CREATE TABLE destination_translations (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  destination_id INTEGER NOT NULL REFERENCES destinations(id) ON DELETE CASCADE,
  locale         TEXT NOT NULL,
  name           TEXT NOT NULL,
  blurb          TEXT NOT NULL DEFAULT '',
  cities         TEXT NOT NULL DEFAULT '',
  UNIQUE (destination_id, locale)
);

CREATE TABLE destinations (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  country_code TEXT NOT NULL UNIQUE,
  flag         TEXT NOT NULL DEFAULT '',
  eligible     INTEGER NOT NULL DEFAULT 1,
  sort_order   INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE emails (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  claim_id   INTEGER,
  to_email   TEXT NOT NULL,
  subject    TEXT NOT NULL,
  body       TEXT,
  provider   TEXT,
  status     TEXT NOT NULL DEFAULT 'queued',
  error      TEXT,
  segment    TEXT,
  staff_id   INTEGER,
  created_at TEXT NOT NULL,
  sent_at    TEXT
);

CREATE TABLE login_attempts (
  id  INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL,
  ts  INTEGER NOT NULL
);

CREATE TABLE sessions (
  id         TEXT PRIMARY KEY,
  staff_id   INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  csrf       TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  ip         TEXT,
  ua         TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE staff (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  salt          TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'support',
  last_login    TEXT,
  created_at    TEXT NOT NULL
);

CREATE TABLE support_messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT,
  email      TEXT,
  message    TEXT NOT NULL,
  locale     TEXT,
  created_at TEXT NOT NULL
, channel TEXT NOT NULL DEFAULT 'web', handle TEXT, direction TEXT NOT NULL DEFAULT 'in', staff_id INTEGER, status TEXT NOT NULL DEFAULT 'new');

CREATE TABLE translations (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  locale TEXT NOT NULL,
  key    TEXT NOT NULL,
  value  TEXT NOT NULL,
  UNIQUE (locale, key)
);

CREATE TABLE visits (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  visitor_id   TEXT,
  ip           TEXT,
  country_code TEXT,
  country_name TEXT,
  flag         TEXT,
  city         TEXT,
  region       TEXT,
  timezone     TEXT,
  path         TEXT,
  referrer     TEXT,
  user_agent   TEXT,
  locale       TEXT,
  created_at   TEXT NOT NULL
);

CREATE INDEX idx_claims_status ON claims(status);

CREATE INDEX idx_emails_claim ON emails(claim_id);

CREATE INDEX idx_emails_created ON emails(created_at);

CREATE INDEX idx_login_attempts ON login_attempts(key, ts);

CREATE INDEX idx_visits_created ON visits(created_at);

CREATE INDEX idx_visits_visitor ON visits(visitor_id);
