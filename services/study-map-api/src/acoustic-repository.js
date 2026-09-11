import { AcousticProtocolError, hasContiguousMediaCoverage } from './acoustic-protocol.js';

function sessionFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    idempotencyKey: row.idempotencyKey,
    clientSessionId: row.clientSessionId,
    activationRunId: row.activationRunId,
    principalHash: row.principalHash || null,
    accessScope: row.accessScope || 'shared_public',
    acousticMapId: row.acousticMapId,
    provider: row.provider,
    videoId: row.videoId,
    audioTrackId: row.audioTrackId,
    durationBucket: Number(row.durationBucket),
    mediaDurationSeconds: Number(row.mediaDurationSeconds),
    audioFingerprint: row.audioFingerprint,
    fingerprintVersion: row.fingerprintVersion,
    pipelineVersion: row.pipelineVersion,
    asrVersion: row.asrVersion,
    alignerVersion: row.alignerVersion,
    sourceLanguageHint: row.sourceLanguageHint,
    targetLanguage: row.targetLanguage || null,
    translationModelVersion: row.translationModelVersion || null,
    crossLingualAlignerVersion: row.crossLingualAlignerVersion || null,
    bilingualAlignmentMapId: row.bilingualAlignmentMapId || null,
    status: row.status,
    mode: row.mode,
    currentEpochId: Number(row.currentEpochId),
    lastChunkSequence: Number(row.lastChunkSequence),
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
    expiresAt: Number(row.expiresAt),
  };
}

function sessionSelect(where) {
  return `
    SELECT
      id,
      idempotency_key AS idempotencyKey,
      client_session_id AS clientSessionId,
      activation_run_id AS activationRunId,
      principal_hash AS principalHash,
      access_scope AS accessScope,
      acoustic_map_id AS acousticMapId,
      provider,
      video_id AS videoId,
      audio_track_id AS audioTrackId,
      duration_bucket AS durationBucket,
      duration_seconds AS mediaDurationSeconds,
      audio_fingerprint AS audioFingerprint,
      fingerprint_version AS fingerprintVersion,
      pipeline_version AS pipelineVersion,
      asr_version AS asrVersion,
      aligner_version AS alignerVersion,
      source_language_hint AS sourceLanguageHint,
      target_language AS targetLanguage,
      translation_model_version AS translationModelVersion,
      cross_lingual_aligner_version AS crossLingualAlignerVersion,
      bilingual_alignment_map_id AS bilingualAlignmentMapId,
      status,
      mode,
      current_epoch_id AS currentEpochId,
      last_chunk_sequence AS lastChunkSequence,
      created_at AS createdAt,
      updated_at AS updatedAt,
      expires_at AS expiresAt
    FROM acoustic_sessions
    WHERE ${where}
  `;
}

function mapJobFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    provider: row.provider,
    videoId: row.videoId,
    audioTrackId: row.audioTrackId,
    durationBucket: Number(row.durationBucket),
    mediaDurationSeconds: Number(row.mediaDurationSeconds),
    accessScope: row.accessScope || 'shared_public',
    principalHash: row.principalHash || null,
    audioFingerprint: row.audioFingerprint,
    fingerprintVersion: row.fingerprintVersion,
    pipelineVersion: row.pipelineVersion,
    asrVersion: row.asrVersion,
    alignerVersion: row.alignerVersion,
    status: row.status,
    ownerSessionId: row.ownerSessionId,
    leaseUntil: Number(row.leaseUntil || 0),
    latestRevision: Number(row.latestRevision || 0),
    objectRevision: Number(row.objectRevision || 0),
    error: row.error || undefined,
  };
}

function mapJobSelect(where) {
  return `
    SELECT id, provider, video_id AS videoId, audio_track_id AS audioTrackId,
      duration_bucket AS durationBucket, duration_seconds AS mediaDurationSeconds,
      access_scope AS accessScope,
      principal_hash AS principalHash, audio_fingerprint AS audioFingerprint,
      fingerprint_version AS fingerprintVersion, pipeline_version AS pipelineVersion,
      asr_version AS asrVersion, aligner_version AS alignerVersion,
      status, owner_session_id AS ownerSessionId,
      lease_until AS leaseUntil, latest_revision AS latestRevision,
      object_revision AS objectRevision, error
    FROM acoustic_map_jobs
    WHERE ${where}
  `;
}

function windowJobFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    acousticMapId: row.acousticMapId,
    status: row.status,
    ownerSessionId: row.ownerSessionId,
    ownerEpochId: Number(row.ownerEpochId),
    ownerChunkSequence: Number(row.ownerChunkSequence),
    audioFingerprint: row.audioFingerprint,
    leaseUntil: Number(row.leaseUntil || 0),
    patchRevision: row.patchRevision === null ? null : Number(row.patchRevision),
    error: row.error || undefined,
  };
}

function windowJobSelect(where) {
  return `
    SELECT id, acoustic_map_id AS acousticMapId, status,
      owner_session_id AS ownerSessionId, owner_epoch_id AS ownerEpochId,
      owner_chunk_sequence AS ownerChunkSequence,
      audio_fingerprint AS audioFingerprint, lease_until AS leaseUntil,
      patch_revision AS patchRevision, error
    FROM acoustic_window_jobs
    WHERE ${where}
  `;
}

function chunkFromRow(row) {
  if (!row) return null;
  return {
    sessionId: row.sessionId,
    epochId: Number(row.epochId),
    sequence: Number(row.sequence),
    windowKey: row.windowKey,
    fingerprint: row.fingerprint,
    status: row.status,
    patchRevision: row.patchRevision === null ? null : Number(row.patchRevision),
    leaseUntil: Number(row.leaseUntil || 0),
    error: row.error || undefined,
  };
}

export class D1AcousticRepository {
  constructor(db) {
    if (!db) throw new TypeError('D1AcousticRepository requires a D1 binding.');
    this.db = db;
  }

  async findSessionByIdempotencyKey(key) {
    return sessionFromRow(await this.db.prepare(sessionSelect('idempotency_key = ?1')).bind(key).first());
  }

  async getSession(id) {
    return sessionFromRow(await this.db.prepare(sessionSelect('id = ?1')).bind(id).first());
  }

  async releaseStaleSessionIdempotencyKey(id, idempotencyKey, now) {
    const result = await this.db.prepare(`
      UPDATE acoustic_sessions
      SET idempotency_key = idempotency_key || ':retired:' || id,
        status = CASE WHEN status = 'open' THEN 'expired' ELSE status END,
        updated_at = ?3
      WHERE id = ?1 AND idempotency_key = ?2
        AND (status != 'open' OR expires_at <= ?3)
    `).bind(id, idempotencyKey, now).run();
    return Number(result.meta?.changes || 0) === 1;
  }

  async insertSession(value) {
    const result = await this.db.prepare(`
      INSERT INTO acoustic_sessions (
        id, idempotency_key, client_session_id, activation_run_id, acoustic_map_id,
        principal_hash, access_scope, provider, video_id, audio_track_id, duration_bucket, audio_fingerprint,
        fingerprint_version, pipeline_version, asr_version, aligner_version,
        source_language_hint, target_language, translation_model_version,
        cross_lingual_aligner_version, bilingual_alignment_map_id, duration_seconds,
        status, mode, current_epoch_id, last_chunk_sequence, created_at, updated_at, expires_at
      ) SELECT
        ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15,
        ?16, ?17, ?18, ?19, ?20, ?21, ?22, 'open', 'pending', ?23, -1, ?24, ?24, ?25
      WHERE NOT EXISTS (
        SELECT 1 FROM private_map_purge_tombstones WHERE acoustic_map_id = ?5
      )
      ON CONFLICT(idempotency_key) DO NOTHING
    `).bind(
      value.id,
      value.idempotencyKey,
      value.clientSessionId,
      value.activationRunId,
      value.acousticMapId,
      value.principalHash,
      value.accessScope,
      value.provider,
      value.videoId,
      value.audioTrackId,
      value.durationBucket,
      value.audioFingerprint,
      value.fingerprintVersion,
      value.pipelineVersion,
      value.asrVersion,
      value.alignerVersion,
      value.sourceLanguageHint,
      value.targetLanguage,
      value.translationModelVersion,
      value.crossLingualAlignerVersion,
      value.bilingualAlignmentMapId,
      value.mediaDurationSeconds,
      value.initialEpochId,
      value.now,
      value.expiresAt,
    ).run();
    return Number(result.meta?.changes || 0) === 1;
  }

  async setSessionMode(id, mode, now) {
    await this.db.prepare(
      'UPDATE acoustic_sessions SET mode = ?2, updated_at = ?3 WHERE id = ?1 AND status = \'open\'',
    ).bind(id, mode, now).run();
    return this.getSession(id);
  }

  async getMapJob(id) {
    return mapJobFromRow(await this.db.prepare(mapJobSelect('id = ?1')).bind(id).first());
  }

  async getWindowJob(id) {
    return windowJobFromRow(await this.db.prepare(windowJobSelect('id = ?1')).bind(id).first());
  }

  async claimWindow({ session, context, sequence, windowKey, fingerprint, clock, leaseToken, now, leaseUntil }) {
    const inserted = await this.db.prepare(`
      INSERT INTO acoustic_window_jobs (
        id, acoustic_map_id, media_time_start, media_time_end, status,
        owner_session_id, owner_epoch_id, owner_chunk_sequence,
        audio_fingerprint, lease_token, lease_until, created_at, updated_at
      )
      SELECT ?1, s.acoustic_map_id, ?8, ?9, 'processing', s.id, ?6, ?7,
        ?10, ?11, ?12, ?13, ?13
      FROM acoustic_sessions s
      JOIN acoustic_map_jobs m ON m.id = s.acoustic_map_id
      WHERE s.id = ?2 AND s.status = 'open'
        AND s.activation_run_id = ?3 AND s.video_id = ?4 AND s.audio_track_id = ?5
        AND s.current_epoch_id = ?6 AND s.last_chunk_sequence = ?7 - 1
        AND m.status != 'ready'
      ON CONFLICT(id) DO NOTHING
    `).bind(
      windowKey,
      session.id,
      context.activationRunId,
      context.videoId,
      context.audioTrackId,
      context.epochId,
      sequence,
      clock.mediaTimeStart,
      clock.mediaTimeEnd,
      fingerprint,
      leaseToken,
      leaseUntil,
      now,
    ).run();
    if (Number(inserted.meta?.changes || 0) === 1) {
      return { role: 'owner', job: await this.getWindowJob(windowKey) };
    }

    let current = await this.getWindowJob(windowKey);
    if (current?.status === 'ready') {
      return { role: current.audioFingerprint === fingerprint ? 'ready' : 'conflict', job: current };
    }
    if (current?.status === 'processing' && current.leaseUntil >= now) {
      return { role: 'processing', job: current };
    }
    const reclaimed = await this.db.prepare(`
      UPDATE acoustic_window_jobs
      SET status = 'processing', owner_session_id = ?2, owner_epoch_id = ?6,
        owner_chunk_sequence = ?7, audio_fingerprint = ?8,
        lease_token = ?9, lease_until = ?10, patch_revision = NULL,
        error = NULL, updated_at = ?11
      WHERE id = ?1 AND (status = 'failed' OR lease_until < ?11)
        AND EXISTS (
          SELECT 1 FROM acoustic_sessions s
          JOIN acoustic_map_jobs m ON m.id = s.acoustic_map_id
          WHERE s.id = ?2 AND s.status = 'open' AND s.acoustic_map_id = acoustic_window_jobs.acoustic_map_id
            AND s.activation_run_id = ?3 AND s.video_id = ?4 AND s.audio_track_id = ?5
            AND s.current_epoch_id = ?6 AND s.last_chunk_sequence = ?7 - 1
            AND m.status != 'ready'
        )
    `).bind(
      windowKey,
      session.id,
      context.activationRunId,
      context.videoId,
      context.audioTrackId,
      context.epochId,
      sequence,
      fingerprint,
      leaseToken,
      leaseUntil,
      now,
    ).run();
    if (Number(reclaimed.meta?.changes || 0) === 1) {
      return { role: 'owner', job: await this.getWindowJob(windowKey) };
    }
    current = await this.getWindowJob(windowKey);
    return {
      role: current?.status === 'ready'
        ? (current.audioFingerprint === fingerprint ? 'ready' : 'conflict')
        : 'processing',
      job: current,
    };
  }

  async consumeReadyWindow({ session, context, sequence, windowKey, fingerprint, now, expiresAt }) {
    const results = await this.db.batch([
      this.db.prepare(`
        INSERT INTO acoustic_chunks (
          session_id, epoch_id, sequence, window_key, fingerprint, status,
          lease_token, lease_until, patch_revision, created_at, updated_at
        )
        SELECT s.id, ?5, ?6, w.id, ?8, 'ready', w.lease_token,
          ?9, w.patch_revision, ?9, ?9
        FROM acoustic_sessions s
        JOIN acoustic_window_jobs w ON w.id = ?7
        WHERE s.id = ?1 AND s.status = 'open'
          AND s.activation_run_id = ?2 AND s.video_id = ?3 AND s.audio_track_id = ?4
          AND s.current_epoch_id = ?5 AND s.last_chunk_sequence = ?6 - 1
          AND w.acoustic_map_id = s.acoustic_map_id AND w.status = 'ready'
          AND w.audio_fingerprint = ?8
          AND w.patch_revision IS NOT NULL
        ON CONFLICT(session_id, epoch_id, sequence) DO UPDATE SET
          status = 'ready', lease_token = excluded.lease_token,
          lease_until = excluded.lease_until, patch_revision = excluded.patch_revision,
          error = NULL, updated_at = excluded.updated_at
        WHERE acoustic_chunks.status = 'failed'
          AND acoustic_chunks.window_key = excluded.window_key
          AND acoustic_chunks.fingerprint = excluded.fingerprint
      `).bind(
        session.id,
        context.activationRunId,
        context.videoId,
        context.audioTrackId,
        context.epochId,
        sequence,
        windowKey,
        fingerprint,
        now,
      ),
      this.db.prepare(`
        UPDATE acoustic_sessions
        SET last_chunk_sequence = ?6, updated_at = ?9, expires_at = ?10
        WHERE id = ?1 AND status = 'open'
          AND activation_run_id = ?2 AND video_id = ?3 AND audio_track_id = ?4
          AND current_epoch_id = ?5 AND last_chunk_sequence = ?6 - 1
          AND EXISTS (
            SELECT 1 FROM acoustic_chunks c
            WHERE c.session_id = ?1 AND c.epoch_id = ?5 AND c.sequence = ?6
              AND c.window_key = ?7 AND c.fingerprint = ?8 AND c.status = 'ready'
          )
      `).bind(
        session.id,
        context.activationRunId,
        context.videoId,
        context.audioTrackId,
        context.epochId,
        sequence,
        windowKey,
        fingerprint,
        now,
        expiresAt,
      ),
    ]);
    return Number(results[0]?.meta?.changes || 0) === 1
      && Number(results[1]?.meta?.changes || 0) === 1;
  }

  async claimMapJob(session, leaseToken, now, leaseUntil) {
    const inserted = await this.db.prepare(`
      INSERT INTO acoustic_map_jobs (
        id, provider, video_id, audio_track_id, duration_bucket, duration_seconds, access_scope,
        principal_hash, audio_fingerprint,
        fingerprint_version, pipeline_version, asr_version, aligner_version,
        status, owner_session_id, lease_token, lease_until,
        latest_revision, object_revision, created_at, updated_at
      ) VALUES (
        ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13,
        'building', ?14, ?15, ?16, 0, 0, ?17, ?17
      ) ON CONFLICT(id) DO NOTHING
    `).bind(
      session.acousticMapId,
      session.provider,
      session.videoId,
      session.audioTrackId,
      session.durationBucket,
      session.mediaDurationSeconds,
      session.accessScope,
      session.principalHash,
      session.audioFingerprint,
      session.fingerprintVersion,
      session.pipelineVersion,
      session.asrVersion,
      session.alignerVersion,
      session.id,
      leaseToken,
      leaseUntil,
      now,
    ).run();
    if (Number(inserted.meta?.changes || 0) === 1) return { role: 'owner', job: await this.getMapJob(session.acousticMapId) };

    const current = await this.getMapJob(session.acousticMapId);
    if (current?.status === 'ready') return { role: 'ready', job: current };
    const claimed = await this.db.prepare(`
      UPDATE acoustic_map_jobs
      SET owner_session_id = ?2, lease_token = ?3, lease_until = ?4,
        status = CASE WHEN status = 'failed' THEN 'building' ELSE status END,
        error = NULL, updated_at = ?5
      WHERE id = ?1 AND status != 'ready'
        AND (owner_session_id = ?2 OR owner_session_id IS NULL OR lease_until < ?5)
    `).bind(session.acousticMapId, session.id, leaseToken, leaseUntil, now).run();
    if (Number(claimed.meta?.changes || 0) === 1) return { role: 'owner', job: await this.getMapJob(session.acousticMapId) };
    return { role: 'follower', job: await this.getMapJob(session.acousticMapId) };
  }

  async advanceEpoch(sessionId, context, nextEpochId, now, expiresAt) {
    const result = await this.db.prepare(`
      UPDATE acoustic_sessions
      SET current_epoch_id = ?6, last_chunk_sequence = -1, updated_at = ?7, expires_at = ?8
      WHERE id = ?1 AND status = 'open'
        AND activation_run_id = ?2 AND video_id = ?3 AND audio_track_id = ?4
        AND current_epoch_id = ?5 AND ?6 = ?5 + 1
    `).bind(
      sessionId,
      context.activationRunId,
      context.videoId,
      context.audioTrackId,
      context.epochId,
      nextEpochId,
      now,
      expiresAt,
    ).run();
    return Number(result.meta?.changes || 0) === 1 ? this.getSession(sessionId) : null;
  }

  async closeSession(sessionId, context, now) {
    const result = await this.db.prepare(`
      UPDATE acoustic_sessions
      SET status = 'closed', updated_at = ?6, expires_at = ?6
      WHERE id = ?1 AND status = 'open'
        AND activation_run_id = ?2 AND video_id = ?3 AND audio_track_id = ?4
        AND current_epoch_id = ?5
    `).bind(
      sessionId,
      context.activationRunId,
      context.videoId,
      context.audioTrackId,
      context.epochId,
      now,
    ).run();
    return Number(result.meta?.changes || 0) === 1;
  }

  async getChunk(sessionId, epochId, sequence) {
    const row = await this.db.prepare(`
      SELECT session_id AS sessionId, epoch_id AS epochId, sequence,
        window_key AS windowKey, fingerprint, status, patch_revision AS patchRevision,
        lease_until AS leaseUntil, error
      FROM acoustic_chunks
      WHERE session_id = ?1 AND epoch_id = ?2 AND sequence = ?3
    `).bind(sessionId, epochId, sequence).first();
    return chunkFromRow(row);
  }

  async claimChunk({ session, context, sequence, windowKey, fingerprint, leaseToken, now, leaseUntil }) {
    const result = await this.db.prepare(`
      INSERT INTO acoustic_chunks (
        session_id, epoch_id, sequence, window_key, fingerprint, status, lease_token,
        lease_until, created_at, updated_at
      )
      SELECT s.id, ?5, ?6, ?7, ?8, 'processing', ?9, ?10, ?11, ?11
      FROM acoustic_sessions s
      JOIN acoustic_window_jobs w ON w.id = ?7 AND w.acoustic_map_id = s.acoustic_map_id
      WHERE s.id = ?1 AND s.status = 'open'
        AND s.activation_run_id = ?2 AND s.video_id = ?3 AND s.audio_track_id = ?4
        AND s.current_epoch_id = ?5 AND s.last_chunk_sequence = ?6 - 1
        AND w.status = 'processing' AND w.owner_session_id = s.id
        AND w.owner_epoch_id = ?5 AND w.owner_chunk_sequence = ?6
        AND w.lease_token = ?9 AND w.lease_until >= ?11
      ON CONFLICT(session_id, epoch_id, sequence) DO NOTHING
    `).bind(
      session.id,
      context.activationRunId,
      context.videoId,
      context.audioTrackId,
      context.epochId,
      sequence,
      windowKey,
      fingerprint,
      leaseToken,
      leaseUntil,
      now,
    ).run();
    return Number(result.meta?.changes || 0) === 1;
  }

  async reclaimChunk({ session, context, sequence, windowKey, fingerprint, leaseToken, now, leaseUntil }) {
    const result = await this.db.prepare(`
      UPDATE acoustic_chunks
      SET status = 'processing', window_key = ?6, lease_token = ?7, lease_until = ?8,
        error = NULL, updated_at = ?9
      WHERE session_id = ?1 AND epoch_id = ?2 AND sequence = ?3 AND fingerprint = ?4
        AND (status = 'failed' OR (status = 'processing' AND lease_until < ?9))
        AND EXISTS (
          SELECT 1 FROM acoustic_sessions s
          JOIN acoustic_window_jobs w ON w.id = ?6 AND w.acoustic_map_id = s.acoustic_map_id
          WHERE s.id = ?1 AND s.current_epoch_id = ?2 AND s.last_chunk_sequence = ?3 - 1
            AND s.activation_run_id = ?5 AND s.status = 'open'
            AND w.status = 'processing' AND w.owner_session_id = s.id
            AND w.owner_epoch_id = ?2 AND w.owner_chunk_sequence = ?3
            AND w.lease_token = ?7 AND w.lease_until >= ?9
        )
    `).bind(
      session.id,
      context.epochId,
      sequence,
      fingerprint,
      context.activationRunId,
      windowKey,
      leaseToken,
      leaseUntil,
      now,
    ).run();
    return Number(result.meta?.changes || 0) === 1;
  }

  async completeChunk({ session, chunk, windowKey, leaseToken, patch, now, leaseUntil }) {
    const previousSequence = chunk.sequence - 1;
    const patchJson = JSON.stringify(patch);
    const results = await this.db.batch([
      this.db.prepare(`
        UPDATE acoustic_map_jobs
        SET latest_revision = latest_revision + 1, status = 'partial',
          lease_token = ?8, lease_until = ?6, error = NULL, updated_at = ?7
        WHERE id = ?1 AND status != 'ready'
          AND EXISTS (
            SELECT 1 FROM acoustic_sessions s
            JOIN acoustic_chunks c ON c.session_id = s.id
              AND c.epoch_id = ?3 AND c.sequence = ?4
            JOIN acoustic_window_jobs w ON w.id = ?9 AND w.acoustic_map_id = s.acoustic_map_id
            WHERE s.id = ?2 AND s.status = 'open' AND s.current_epoch_id = ?3
              AND s.last_chunk_sequence = ?5 AND c.status = 'processing'
              AND c.window_key = ?9 AND c.lease_token = ?8
              AND w.status = 'processing' AND w.owner_session_id = ?2
              AND w.owner_epoch_id = ?3 AND w.owner_chunk_sequence = ?4
              AND w.lease_token = ?8
          )
      `).bind(
        session.acousticMapId,
        session.id,
        chunk.context.epochId,
        chunk.sequence,
        previousSequence,
        leaseUntil,
        now,
        leaseToken,
        windowKey,
      ),
      this.db.prepare(`
        INSERT INTO acoustic_map_patches (
          acoustic_map_id, revision, producer_session_id, epoch_id,
          chunk_sequence, patch_json, created_at
        )
        SELECT m.id, m.latest_revision, ?2, ?3, ?4, ?5, ?6
        FROM acoustic_map_jobs m
        JOIN acoustic_chunks c ON c.session_id = ?2 AND c.epoch_id = ?3 AND c.sequence = ?4
        WHERE m.id = ?1 AND m.lease_until >= ?6 AND m.lease_token = ?7
          AND c.window_key = ?8 AND c.status = 'processing' AND c.lease_token = ?7
        ON CONFLICT(acoustic_map_id, revision) DO NOTHING
      `).bind(
        session.acousticMapId,
        session.id,
        chunk.context.epochId,
        chunk.sequence,
        patchJson,
        now,
        leaseToken,
        windowKey,
      ),
      this.db.prepare(`
        UPDATE acoustic_chunks
        SET status = 'ready', patch_revision = (
          SELECT latest_revision FROM acoustic_map_jobs WHERE id = ?1
        ), error = NULL, updated_at = ?6
        WHERE session_id = ?2 AND epoch_id = ?3 AND sequence = ?4
          AND status = 'processing' AND lease_token = ?5
          AND EXISTS (
            SELECT 1 FROM acoustic_map_jobs m
            JOIN acoustic_map_patches p ON p.acoustic_map_id = m.id
              AND p.producer_session_id = ?2 AND p.epoch_id = ?3 AND p.chunk_sequence = ?4
            WHERE m.id = ?1 AND m.lease_token = ?5 AND m.updated_at = ?6
          )
      `).bind(session.acousticMapId, session.id, chunk.context.epochId, chunk.sequence, leaseToken, now),
      this.db.prepare(`
        UPDATE acoustic_sessions
        SET last_chunk_sequence = ?4, updated_at = ?6, expires_at = ?7
        WHERE id = ?2 AND current_epoch_id = ?3 AND last_chunk_sequence = ?5
          AND status = 'open' AND EXISTS (
            SELECT 1 FROM acoustic_chunks c
            WHERE c.session_id = ?2 AND c.epoch_id = ?3 AND c.sequence = ?4
              AND c.status = 'ready'
          )
      `).bind(session.acousticMapId, session.id, chunk.context.epochId, chunk.sequence, previousSequence, now, now + 4 * 60 * 60),
      this.db.prepare(`
        UPDATE acoustic_window_jobs
        SET status = 'ready', patch_revision = (
          SELECT patch_revision FROM acoustic_chunks
          WHERE session_id = ?2 AND epoch_id = ?3 AND sequence = ?4
        ), error = NULL, updated_at = ?6
        WHERE id = ?1 AND status = 'processing' AND owner_session_id = ?2
          AND owner_epoch_id = ?3 AND owner_chunk_sequence = ?4
          AND lease_token = ?5
          AND EXISTS (
            SELECT 1 FROM acoustic_chunks c
            WHERE c.session_id = ?2 AND c.epoch_id = ?3 AND c.sequence = ?4
              AND c.window_key = ?1 AND c.status = 'ready' AND c.lease_token = ?5
          )
      `).bind(windowKey, session.id, chunk.context.epochId, chunk.sequence, leaseToken, now),
      this.db.prepare('SELECT latest_revision AS revision FROM acoustic_map_jobs WHERE id = ?1').bind(session.acousticMapId),
    ]);
    if (Number(results[0]?.meta?.changes || 0) !== 1
      || Number(results[1]?.meta?.changes || 0) !== 1
      || Number(results[2]?.meta?.changes || 0) !== 1
      || Number(results[3]?.meta?.changes || 0) !== 1
      || Number(results[4]?.meta?.changes || 0) !== 1) {
      throw new AcousticProtocolError('stale_session', 'The chunk completed after its session or epoch became stale.', 409);
    }
    const revision = Number(results[5]?.results?.[0]?.revision);
    if (!Number.isSafeInteger(revision) || revision < 1) {
      throw new AcousticProtocolError('storage_failure', 'The patch revision was not allocated.', 500);
    }
    return revision;
  }

  async failChunk({ sessionId, epochId, sequence, windowKey, leaseToken, error, now }) {
    const message = String(error || '').slice(0, 500);
    await this.db.batch([
      this.db.prepare(`
        UPDATE acoustic_chunks SET status = 'failed', error = ?5, updated_at = ?6
        WHERE session_id = ?1 AND epoch_id = ?2 AND sequence = ?3
          AND status = 'processing' AND lease_token = ?4
      `).bind(sessionId, epochId, sequence, leaseToken, message, now),
      this.db.prepare(`
        UPDATE acoustic_window_jobs SET status = 'failed', error = ?6, updated_at = ?7
        WHERE id = ?1 AND owner_session_id = ?2 AND owner_epoch_id = ?3
          AND owner_chunk_sequence = ?4 AND status = 'processing' AND lease_token = ?5
      `).bind(windowKey, sessionId, epochId, sequence, leaseToken, message, now),
    ]);
  }

  async getPatchByRevision(mapId, revision) {
    const row = await this.db.prepare(`
      SELECT revision, patch_json AS patchJson FROM acoustic_map_patches
      WHERE acoustic_map_id = ?1 AND revision = ?2
    `).bind(mapId, revision).first();
    if (!row) return null;
    return { revision: Number(row.revision), patch: JSON.parse(row.patchJson) };
  }

  async getPatchForChunk(sessionId, epochId, sequence) {
    const row = await this.db.prepare(`
      SELECT p.revision, p.patch_json AS patchJson
      FROM acoustic_chunks c
      JOIN acoustic_map_patches p ON p.acoustic_map_id = (
        SELECT acoustic_map_id FROM acoustic_sessions WHERE id = c.session_id
      ) AND p.revision = c.patch_revision
      WHERE c.session_id = ?1 AND c.epoch_id = ?2 AND c.sequence = ?3
        AND c.status = 'ready'
    `).bind(sessionId, epochId, sequence).first();
    if (!row) return null;
    return { revision: Number(row.revision), patch: JSON.parse(row.patchJson) };
  }

  async listPatches(mapId, afterRevision, limit) {
    const result = await this.db.prepare(`
      SELECT revision, patch_json AS patchJson
      FROM acoustic_map_patches
      WHERE acoustic_map_id = ?1 AND revision > ?2
      ORDER BY revision ASC LIMIT ?3
    `).bind(mapId, afterRevision, limit).all();
    return (result.results || []).map((row) => ({
      revision: Number(row.revision),
      patch: JSON.parse(row.patchJson),
    }));
  }

  async listPatchesThrough(mapId, throughRevision) {
    const result = await this.db.prepare(`
      SELECT revision, patch_json AS patchJson
      FROM acoustic_map_patches
      WHERE acoustic_map_id = ?1 AND revision <= ?2
      ORDER BY revision ASC
    `).bind(mapId, throughRevision).all();
    return (result.results || []).map((row) => ({
      revision: Number(row.revision),
      patch: JSON.parse(row.patchJson),
    }));
  }

  async hasContiguousCoverage({ mapId, currentWindowKey, leaseToken, durationSeconds }) {
    const result = await this.db.prepare(`
      SELECT media_time_start AS mediaTimeStart, media_time_end AS mediaTimeEnd
      FROM acoustic_window_jobs
      WHERE acoustic_map_id = ?1
        AND (status = 'ready' OR (id = ?2 AND status = 'processing' AND lease_token = ?3))
      ORDER BY media_time_start ASC, media_time_end ASC
    `).bind(mapId, currentWindowKey, leaseToken).all();
    return hasContiguousMediaCoverage(result.results || [], durationSeconds);
  }

  async markMapObjectRevision(mapId, revision, complete, now) {
    const result = await this.db.prepare(`
      UPDATE acoustic_map_jobs
      SET object_revision = MAX(object_revision, ?2),
        status = CASE WHEN ?3 = 1 THEN 'ready' ELSE 'partial' END,
        updated_at = ?4
      WHERE id = ?1 AND latest_revision = ?2
    `).bind(mapId, revision, complete ? 1 : 0, now).run();
    return Number(result.meta?.changes || 0) === 1;
  }

  async listMapJobsNeedingSnapshot(limit = 100) {
    const boundedLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const result = await this.db.prepare(`${mapJobSelect('latest_revision > object_revision')} ORDER BY updated_at ASC LIMIT ?1`)
      .bind(boundedLimit).all();
    return (result.results || []).map(mapJobFromRow);
  }

  async listExpiredPrivateMapBundles(now, { graceSeconds = 10 * 60, limit = 50 } = {}) {
    const cutoff = now - graceSeconds;
    const boundedLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const result = await this.db.prepare(`
      SELECT m.id AS acousticMapId,
        GROUP_CONCAT(DISTINCT s.bilingual_alignment_map_id) AS bilingualMapIds
      FROM acoustic_map_jobs m
      LEFT JOIN acoustic_sessions s ON s.acoustic_map_id = m.id
      WHERE m.access_scope = 'principal_private'
        AND NOT EXISTS (
          SELECT 1 FROM acoustic_sessions live
          WHERE live.acoustic_map_id = m.id AND live.expires_at > ?1
        )
        AND (m.updated_at <= ?1 OR s.id IS NOT NULL)
      GROUP BY m.id
      ORDER BY m.updated_at ASC, m.id ASC
      LIMIT ?2
    `).bind(cutoff, boundedLimit).all();
    return (result.results || []).map((row) => ({
      acousticMapId: row.acousticMapId,
      bilingualMapIds: String(row.bilingualMapIds || '').split(',').filter(Boolean),
      cutoff,
    }));
  }

  async stagePrivateMapPurge(bundle, now) {
    const bilingualJson = JSON.stringify([...new Set(bundle.bilingualMapIds || [])]);
    const results = await this.db.batch([
      this.db.prepare(`
        INSERT INTO private_map_purge_tombstones (
          acoustic_map_id, bilingual_map_ids_json, created_at, updated_at
        )
        SELECT ?1, ?2, ?3, ?3
        WHERE EXISTS (
          SELECT 1 FROM acoustic_map_jobs m
          WHERE m.id = ?1 AND m.access_scope = 'principal_private'
        ) AND NOT EXISTS (
          SELECT 1 FROM acoustic_sessions live
          WHERE live.acoustic_map_id = ?1 AND live.expires_at > ?4
        )
        ON CONFLICT(acoustic_map_id) DO UPDATE SET
          bilingual_map_ids_json = excluded.bilingual_map_ids_json,
          updated_at = excluded.updated_at
      `).bind(bundle.acousticMapId, bilingualJson, now, bundle.cutoff),
      this.db.prepare(`
        DELETE FROM acoustic_sessions
        WHERE acoustic_map_id = ?1 AND access_scope = 'principal_private'
          AND expires_at <= ?2
          AND EXISTS (
            SELECT 1 FROM private_map_purge_tombstones t WHERE t.acoustic_map_id = ?1
          )
      `).bind(bundle.acousticMapId, bundle.cutoff),
      this.db.prepare(`
        DELETE FROM acoustic_map_jobs
        WHERE id = ?1 AND access_scope = 'principal_private'
          AND NOT EXISTS (SELECT 1 FROM acoustic_sessions s WHERE s.acoustic_map_id = ?1)
          AND EXISTS (
            SELECT 1 FROM private_map_purge_tombstones t WHERE t.acoustic_map_id = ?1
          )
      `).bind(bundle.acousticMapId),
    ]);
    return Number(results[2]?.meta?.changes || 0) === 1;
  }

  async listPrivateMapPurgeTombstones(limit = 100) {
    const boundedLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const result = await this.db.prepare(`
      SELECT acoustic_map_id AS acousticMapId,
        bilingual_map_ids_json AS bilingualMapIdsJson
      FROM private_map_purge_tombstones
      ORDER BY updated_at ASC LIMIT ?1
    `).bind(boundedLimit).all();
    return (result.results || []).map((row) => ({
      acousticMapId: row.acousticMapId,
      bilingualMapIds: JSON.parse(row.bilingualMapIdsJson || '[]'),
    }));
  }

  async completePrivateMapPurge(acousticMapId) {
    const result = await this.db.prepare(
      'DELETE FROM private_map_purge_tombstones WHERE acoustic_map_id = ?1',
    ).bind(acousticMapId).run();
    return Number(result.meta?.changes || 0) === 1;
  }

  async markPrivateMapPurgeFailure(acousticMapId, error, now) {
    await this.db.prepare(`
      UPDATE private_map_purge_tombstones
      SET last_error = ?2, updated_at = ?3 WHERE acoustic_map_id = ?1
    `).bind(acousticMapId, String(error || 'r2_delete_failed').slice(0, 300), now).run();
  }

  async cleanupExpiredSessions(now, { graceSeconds = 10 * 60, limit = 200 } = {}) {
    const cutoff = now - graceSeconds;
    const boundedLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const target = `
      SELECT id FROM acoustic_sessions
      WHERE access_scope != 'principal_private'
        AND status IN ('expired', 'closed') AND expires_at <= ?1
      ORDER BY expires_at ASC, id ASC LIMIT ?2
    `;
    const results = await this.db.batch([
      this.db.prepare(`
        UPDATE acoustic_sessions SET status = 'expired', updated_at = ?1
        WHERE status = 'open' AND expires_at <= ?1
      `).bind(now),
      this.db.prepare(`
        UPDATE acoustic_map_jobs
        SET owner_session_id = NULL, lease_token = NULL, lease_until = NULL, updated_at = ?3
        WHERE owner_session_id IN (${target})
      `).bind(cutoff, boundedLimit, now),
      this.db.prepare(`
        DELETE FROM acoustic_window_jobs
        WHERE status != 'ready' AND owner_session_id IN (${target})
      `).bind(cutoff, boundedLimit),
      this.db.prepare(`
        UPDATE acoustic_window_jobs
        SET owner_session_id = NULL, owner_epoch_id = NULL,
          owner_chunk_sequence = NULL, lease_token = NULL, lease_until = NULL,
          updated_at = ?3
        WHERE status = 'ready' AND owner_session_id IN (${target})
      `).bind(cutoff, boundedLimit, now),
      this.db.prepare(`
        UPDATE acoustic_map_patches SET producer_session_id = NULL
        WHERE producer_session_id IN (${target})
      `).bind(cutoff, boundedLimit),
      this.db.prepare(`
        DELETE FROM acoustic_sessions WHERE id IN (${target})
      `).bind(cutoff, boundedLimit),
      this.db.prepare('DELETE FROM provider_usage WHERE usage_day < ?1')
        .bind(Math.floor(now / 86400) - 7),
    ]);
    return {
      expired: Number(results[0]?.meta?.changes || 0),
      deleted: Number(results[5]?.meta?.changes || 0),
    };
  }
}
