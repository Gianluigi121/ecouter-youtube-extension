CREATE TABLE IF NOT EXISTS translation_jobs (
  id TEXT PRIMARY KEY,
  base_map_id TEXT NOT NULL,
  target_language TEXT NOT NULL,
  model_version TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'ready', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS translation_jobs_status_updated
  ON translation_jobs(status, updated_at);
