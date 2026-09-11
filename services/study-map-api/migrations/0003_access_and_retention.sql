CREATE TABLE IF NOT EXISTS provider_usage (
  subject_hash TEXT NOT NULL,
  usage_day INTEGER NOT NULL,
  request_count INTEGER NOT NULL CHECK (request_count >= 0),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (subject_hash, usage_day)
);

CREATE INDEX IF NOT EXISTS provider_usage_updated
  ON provider_usage(updated_at);

CREATE INDEX IF NOT EXISTS acoustic_sessions_status_expiry
  ON acoustic_sessions(status, expires_at);

CREATE TABLE IF NOT EXISTS private_map_purge_tombstones (
  acoustic_map_id TEXT PRIMARY KEY,
  bilingual_map_ids_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_error TEXT
);

CREATE INDEX IF NOT EXISTS private_map_purge_tombstones_updated
  ON private_map_purge_tombstones(updated_at);
