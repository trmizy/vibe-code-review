-- Tables for the collector on Cloudflare D1 (same text as SCHEMA in src/store-d1.ts).
CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  received_at TEXT NOT NULL,
  day TEXT NOT NULL,
  kind TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  source TEXT NOT NULL,
  casemap TEXT NOT NULL,
  platform TEXT NOT NULL,
  body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS reports_group ON reports (kind, fingerprint, received_at);
CREATE INDEX IF NOT EXISTS reports_day ON reports (day);
CREATE INDEX IF NOT EXISTS reports_source ON reports (source, received_at);
CREATE TABLE IF NOT EXISTS status (
  fingerprint TEXT PRIMARY KEY,
  body TEXT NOT NULL
);
