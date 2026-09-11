CREATE TABLE IF NOT EXISTS acoustic_map_jobs (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  video_id TEXT NOT NULL,
  audio_track_id TEXT NOT NULL,
  duration_bucket INTEGER NOT NULL,
  duration_seconds REAL NOT NULL,
  access_scope TEXT NOT NULL CHECK (access_scope IN ('shared_public', 'principal_private')),
  principal_hash TEXT,
  audio_fingerprint TEXT NOT NULL,
  fingerprint_version TEXT NOT NULL,
  pipeline_version TEXT NOT NULL,
  asr_version TEXT NOT NULL,
  aligner_version TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('building', 'partial', 'ready', 'failed')),
  owner_session_id TEXT,
  lease_token TEXT,
  lease_until INTEGER,
  latest_revision INTEGER NOT NULL DEFAULT 0,
  object_revision INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS acoustic_map_jobs_status_lease
  ON acoustic_map_jobs(status, lease_until);

CREATE TABLE IF NOT EXISTS acoustic_sessions (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  client_session_id TEXT NOT NULL,
  activation_run_id TEXT NOT NULL,
  principal_hash TEXT,
  access_scope TEXT NOT NULL CHECK (access_scope IN ('shared_public', 'principal_private')),
  acoustic_map_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  video_id TEXT NOT NULL,
  audio_track_id TEXT NOT NULL,
  duration_bucket INTEGER NOT NULL,
  duration_seconds REAL NOT NULL,
  audio_fingerprint TEXT NOT NULL,
  fingerprint_version TEXT NOT NULL,
  pipeline_version TEXT NOT NULL,
  asr_version TEXT NOT NULL,
  aligner_version TEXT NOT NULL,
  source_language_hint TEXT NOT NULL,
  target_language TEXT,
  translation_model_version TEXT,
  cross_lingual_aligner_version TEXT,
  bilingual_alignment_map_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('open', 'closed', 'expired')),
  mode TEXT NOT NULL CHECK (mode IN ('pending', 'owner', 'follower', 'cache_hit', 'degraded')),
  current_epoch_id INTEGER NOT NULL DEFAULT 0,
  last_chunk_sequence INTEGER NOT NULL DEFAULT -1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS acoustic_sessions_map_status
  ON acoustic_sessions(acoustic_map_id, status, expires_at);

CREATE INDEX IF NOT EXISTS acoustic_sessions_bilingual_map
  ON acoustic_sessions(bilingual_alignment_map_id, status, expires_at);

CREATE TABLE IF NOT EXISTS acoustic_window_jobs (
  id TEXT PRIMARY KEY,
  acoustic_map_id TEXT NOT NULL,
  media_time_start REAL NOT NULL,
  media_time_end REAL NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('processing', 'ready', 'failed')),
  owner_session_id TEXT,
  owner_epoch_id INTEGER,
  owner_chunk_sequence INTEGER,
  audio_fingerprint TEXT NOT NULL,
  lease_token TEXT,
  lease_until INTEGER,
  patch_revision INTEGER,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (acoustic_map_id) REFERENCES acoustic_map_jobs(id) ON DELETE CASCADE,
  FOREIGN KEY (owner_session_id) REFERENCES acoustic_sessions(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS acoustic_window_jobs_map_status_lease
  ON acoustic_window_jobs(acoustic_map_id, status, lease_until);

CREATE TABLE IF NOT EXISTS acoustic_chunks (
  session_id TEXT NOT NULL,
  epoch_id INTEGER NOT NULL,
  sequence INTEGER NOT NULL,
  window_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('processing', 'ready', 'failed')),
  lease_token TEXT NOT NULL,
  lease_until INTEGER NOT NULL,
  patch_revision INTEGER,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, epoch_id, sequence),
  FOREIGN KEY (session_id) REFERENCES acoustic_sessions(id) ON DELETE CASCADE,
  FOREIGN KEY (window_key) REFERENCES acoustic_window_jobs(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS acoustic_chunks_status_lease
  ON acoustic_chunks(status, lease_until);

CREATE TABLE IF NOT EXISTS acoustic_map_patches (
  acoustic_map_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  producer_session_id TEXT,
  epoch_id INTEGER NOT NULL,
  chunk_sequence INTEGER NOT NULL,
  patch_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (acoustic_map_id, revision),
  UNIQUE (producer_session_id, epoch_id, chunk_sequence),
  FOREIGN KEY (acoustic_map_id) REFERENCES acoustic_map_jobs(id) ON DELETE CASCADE,
  FOREIGN KEY (producer_session_id) REFERENCES acoustic_sessions(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS acoustic_map_patches_session_revision
  ON acoustic_map_patches(producer_session_id, revision);
