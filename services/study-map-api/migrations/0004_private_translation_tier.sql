ALTER TABLE translation_jobs ADD COLUMN translation_map_id TEXT;
ALTER TABLE translation_jobs ADD COLUMN access_scope TEXT NOT NULL DEFAULT 'shared_public';
ALTER TABLE translation_jobs ADD COLUMN principal_hash TEXT;
ALTER TABLE translation_jobs ADD COLUMN provider TEXT;
ALTER TABLE translation_jobs ADD COLUMN media_id TEXT;
ALTER TABLE translation_jobs ADD COLUMN expires_at INTEGER;
ALTER TABLE translation_jobs ADD COLUMN lease_token TEXT;
ALTER TABLE translation_jobs ADD COLUMN lease_until INTEGER;

UPDATE translation_jobs
SET translation_map_id = id
WHERE translation_map_id IS NULL;

CREATE INDEX IF NOT EXISTS translation_jobs_private_expiry
  ON translation_jobs(access_scope, expires_at);

CREATE TABLE IF NOT EXISTS private_translation_purge_tombstones (
  job_id TEXT PRIMARY KEY,
  object_keys_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_error TEXT
);

CREATE INDEX IF NOT EXISTS private_translation_purge_tombstones_updated
  ON private_translation_purge_tombstones(updated_at);
