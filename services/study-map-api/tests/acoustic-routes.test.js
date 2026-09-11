import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import test from 'node:test';

import { VersionedAcousticMapStore } from '../src/acoustic-map-store.js';
import { AcousticProtocolError, hasContiguousMediaCoverage } from '../src/acoustic-protocol.js';
import { createAcousticProviderRegistry } from '../src/acoustic-providers.js';
import { handleFetch } from '../src/index.js';
import { baseMapIdFor, captionFingerprintFor, translationMapIdFor } from '../src/lib.js';

globalThis.crypto ||= webcrypto;

const AUDIO_FINGERPRINT = 'b'.repeat(64);

class MemoryBucket {
  constructor() {
    this.values = new Map();
    this.versions = new Map();
  }

  async get(key) {
    if (!this.values.has(key)) return null;
    const text = this.values.get(key);
    return { json: async () => JSON.parse(text), etag: String(this.versions.get(key)) };
  }

  async put(key, value, options = {}) {
    const currentEtag = this.values.has(key) ? String(this.versions.get(key)) : null;
    if (options.onlyIf?.etagDoesNotMatch === '*' && currentEtag !== null) return null;
    if (options.onlyIf?.etagMatches && options.onlyIf.etagMatches !== currentEtag) return null;
    this.values.set(key, typeof value === 'string' ? value : new TextDecoder().decode(value));
    const etag = (this.versions.get(key) || 0) + 1;
    this.versions.set(key, etag);
    return { etag: String(etag) };
  }
}

class MemoryRepository {
  constructor() {
    this.sessions = new Map();
    this.sessionKeys = new Map();
    this.jobs = new Map();
    this.windowJobs = new Map();
    this.chunks = new Map();
    this.patches = new Map();
  }

  key(sessionId, epochId, sequence) {
    return `${sessionId}:${epochId}:${sequence}`;
  }

  clone(value) {
    return value ? structuredClone(value) : null;
  }

  async findSessionByIdempotencyKey(key) {
    return this.clone(this.sessions.get(this.sessionKeys.get(key)));
  }

  async getSession(id) {
    return this.clone(this.sessions.get(id));
  }

  async releaseStaleSessionIdempotencyKey(id, idempotencyKey, now) {
    const session = this.sessions.get(id);
    if (!session || session.idempotencyKey !== idempotencyKey
      || (session.status === 'open' && session.expiresAt > now)) return false;
    this.sessionKeys.delete(idempotencyKey);
    session.idempotencyKey = `${idempotencyKey}:retired:${id}`;
    if (session.status === 'open') session.status = 'expired';
    session.updatedAt = now;
    return true;
  }

  async insertSession(value) {
    if (this.sessionKeys.has(value.idempotencyKey)) return false;
    this.sessions.set(value.id, {
      ...value,
      status: 'open',
      mode: 'pending',
      currentEpochId: value.initialEpochId,
      lastChunkSequence: -1,
      createdAt: value.now,
      updatedAt: value.now,
    });
    this.sessionKeys.set(value.idempotencyKey, value.id);
    return true;
  }

  async setSessionMode(id, mode, now) {
    const session = this.sessions.get(id);
    session.mode = mode;
    session.updatedAt = now;
    return this.clone(session);
  }

  async getMapJob(id) {
    return this.clone(this.jobs.get(id));
  }

  async getWindowJob(id) {
    return this.clone(this.windowJobs.get(id));
  }

  async claimWindow({ session, context: requestContext, sequence, windowKey, fingerprint, clock, leaseToken, now, leaseUntil }) {
    const current = this.sessions.get(session.id);
    const mapJob = this.jobs.get(session.acousticMapId);
    if (!current || current.status !== 'open' || current.currentEpochId !== requestContext.epochId
      || current.lastChunkSequence !== sequence - 1 || mapJob?.status === 'ready') {
      return { role: 'processing', job: null };
    }
    let job = this.windowJobs.get(windowKey);
    if (job?.status === 'ready') {
      return {
        role: job.audioFingerprint === fingerprint ? 'ready' : 'conflict',
        job: this.clone(job),
      };
    }
    if (job?.status === 'processing' && job.leaseUntil >= now) {
      return { role: 'processing', job: this.clone(job) };
    }
    job = {
      id: windowKey,
      acousticMapId: session.acousticMapId,
      mediaTimeStart: clock.mediaTimeStart,
      mediaTimeEnd: clock.mediaTimeEnd,
      status: 'processing',
      ownerSessionId: session.id,
      ownerEpochId: requestContext.epochId,
      ownerChunkSequence: sequence,
      audioFingerprint: fingerprint,
      leaseToken,
      leaseUntil,
      patchRevision: null,
      updatedAt: now,
    };
    this.windowJobs.set(windowKey, job);
    return { role: 'owner', job: this.clone(job) };
  }

  async consumeReadyWindow({ session, context: requestContext, sequence, windowKey, fingerprint, now, expiresAt }) {
    const current = this.sessions.get(session.id);
    const window = this.windowJobs.get(windowKey);
    if (!current || current.status !== 'open' || current.currentEpochId !== requestContext.epochId
      || current.lastChunkSequence !== sequence - 1 || window?.status !== 'ready'
      || window.audioFingerprint !== fingerprint) return false;
    const key = this.key(session.id, requestContext.epochId, sequence);
    if (this.chunks.has(key)) {
      const existing = this.chunks.get(key);
      if (existing.status !== 'failed' || existing.windowKey !== windowKey
        || existing.fingerprint !== fingerprint) return existing.status === 'ready';
      Object.assign(existing, {
        status: 'ready',
        leaseToken: window.leaseToken,
        leaseUntil: now,
        patchRevision: window.patchRevision,
        error: undefined,
        updatedAt: now,
      });
      current.lastChunkSequence = sequence;
      current.updatedAt = now;
      current.expiresAt = expiresAt;
      return true;
    }
    this.chunks.set(key, {
      sessionId: session.id,
      epochId: requestContext.epochId,
      sequence,
      windowKey,
      fingerprint,
      status: 'ready',
      leaseToken: window.leaseToken,
      leaseUntil: now,
      patchRevision: window.patchRevision,
      updatedAt: now,
    });
    current.lastChunkSequence = sequence;
    current.updatedAt = now;
    current.expiresAt = expiresAt;
    return true;
  }

  async claimMapJob(session, _leaseToken, now, leaseUntil) {
    let job = this.jobs.get(session.acousticMapId);
    if (!job || job.leaseUntil < now) {
      job = {
        id: session.acousticMapId,
        provider: session.provider,
        videoId: session.videoId,
        audioTrackId: session.audioTrackId,
        durationBucket: session.durationBucket,
        mediaDurationSeconds: session.mediaDurationSeconds,
        accessScope: session.accessScope,
        principalHash: session.principalHash,
        audioFingerprint: session.audioFingerprint,
        fingerprintVersion: session.fingerprintVersion,
        pipelineVersion: session.pipelineVersion,
        asrVersion: session.asrVersion,
        alignerVersion: session.alignerVersion,
        status: 'building',
        ownerSessionId: session.id,
        leaseUntil,
        latestRevision: job?.latestRevision || 0,
        objectRevision: job?.objectRevision || 0,
      };
      this.jobs.set(job.id, job);
      return { role: 'owner', job: this.clone(job) };
    }
    if (job.status === 'ready') return { role: 'ready', job: this.clone(job) };
    return { role: job.ownerSessionId === session.id ? 'owner' : 'follower', job: this.clone(job) };
  }

  async advanceEpoch(id, context, nextEpochId, now, expiresAt) {
    const session = this.sessions.get(id);
    if (!session || session.currentEpochId !== context.epochId || nextEpochId !== context.epochId + 1) return null;
    session.currentEpochId = nextEpochId;
    session.lastChunkSequence = -1;
    session.updatedAt = now;
    session.expiresAt = expiresAt;
    return this.clone(session);
  }

  async closeSession(id, context, now) {
    const session = this.sessions.get(id);
    if (!session || session.currentEpochId !== context.epochId || session.status !== 'open') return false;
    session.status = 'closed';
    session.updatedAt = now;
    session.expiresAt = now;
    return true;
  }

  async getChunk(sessionId, epochId, sequence) {
    return this.clone(this.chunks.get(this.key(sessionId, epochId, sequence)));
  }

  async claimChunk({ session, context, sequence, windowKey, fingerprint, leaseToken, now, leaseUntil }) {
    const current = this.sessions.get(session.id);
    const window = this.windowJobs.get(windowKey);
    if (!current || current.currentEpochId !== context.epochId || current.lastChunkSequence !== sequence - 1
      || window?.ownerSessionId !== session.id || window.leaseToken !== leaseToken
      || window.status !== 'processing') return false;
    const key = this.key(session.id, context.epochId, sequence);
    if (this.chunks.has(key)) return false;
    this.chunks.set(key, {
      sessionId: session.id,
      epochId: context.epochId,
      sequence,
      windowKey,
      fingerprint,
      status: 'processing',
      leaseToken,
      leaseUntil,
      patchRevision: null,
      updatedAt: now,
    });
    return true;
  }

  async reclaimChunk({ session, context, sequence, windowKey, fingerprint, leaseToken, now, leaseUntil }) {
    const value = this.chunks.get(this.key(session.id, context.epochId, sequence));
    const window = this.windowJobs.get(windowKey);
    if (!value || value.fingerprint !== fingerprint || (value.status === 'processing' && value.leaseUntil >= now)
      || window?.ownerSessionId !== session.id || window.leaseToken !== leaseToken) return false;
    Object.assign(value, { status: 'processing', windowKey, leaseToken, leaseUntil, updatedAt: now });
    return true;
  }

  async completeChunk({ session, chunk, windowKey, leaseToken, patch, now, leaseUntil }) {
    const value = this.chunks.get(this.key(session.id, chunk.context.epochId, chunk.sequence));
    const current = this.sessions.get(session.id);
    const job = this.jobs.get(session.acousticMapId);
    const window = this.windowJobs.get(windowKey);
    if (!value || value.leaseToken !== leaseToken || value.status !== 'processing'
      || current.currentEpochId !== chunk.context.epochId || current.lastChunkSequence !== chunk.sequence - 1
      || window?.ownerSessionId !== session.id || window.leaseToken !== leaseToken
      || window.status !== 'processing') {
      throw new AcousticProtocolError('stale_session', 'test completion became stale', 409);
    }
    job.latestRevision += 1;
    job.status = 'partial';
    job.leaseUntil = leaseUntil;
    value.status = 'ready';
    value.patchRevision = job.latestRevision;
    value.updatedAt = now;
    current.lastChunkSequence = chunk.sequence;
    window.status = 'ready';
    window.patchRevision = job.latestRevision;
    window.updatedAt = now;
    this.patches.set(`${session.acousticMapId}:${job.latestRevision}`, {
      revision: job.latestRevision,
      patch: this.clone(patch),
      sessionId: session.id,
      epochId: chunk.context.epochId,
      sequence: chunk.sequence,
    });
    return job.latestRevision;
  }

  async failChunk({ sessionId, epochId, sequence, windowKey, leaseToken, error, now }) {
    const value = this.chunks.get(this.key(sessionId, epochId, sequence));
    if (value?.leaseToken === leaseToken) Object.assign(value, { status: 'failed', error, updatedAt: now });
    const window = this.windowJobs.get(windowKey);
    if (window?.leaseToken === leaseToken) Object.assign(window, { status: 'failed', error, updatedAt: now });
  }

  async getPatchForChunk(sessionId, epochId, sequence) {
    const chunk = this.chunks.get(this.key(sessionId, epochId, sequence));
    if (!chunk?.patchRevision) return null;
    const session = this.sessions.get(sessionId);
    return this.clone(this.patches.get(`${session.acousticMapId}:${chunk.patchRevision}`));
  }

  async listPatches(mapId, afterRevision, limit) {
    return [...this.patches.values()]
      .filter((value) => value.revision > afterRevision && value.patch.acousticMapId === mapId)
      .sort((left, right) => left.revision - right.revision)
      .slice(0, limit)
      .map((value) => this.clone(value));
  }

  async listPatchesThrough(mapId, throughRevision) {
    return [...this.patches.values()]
      .filter((value) => value.revision <= throughRevision && value.patch.acousticMapId === mapId)
      .sort((left, right) => left.revision - right.revision)
      .map((value) => this.clone(value));
  }

  async hasContiguousCoverage({ mapId, currentWindowKey, leaseToken, durationSeconds }) {
    const windows = [...this.windowJobs.values()]
      .filter((window) => window.acousticMapId === mapId
        && (window.status === 'ready'
          || (window.id === currentWindowKey
            && window.status === 'processing'
            && window.leaseToken === leaseToken)));
    return hasContiguousMediaCoverage(windows, durationSeconds);
  }

  async markMapObjectRevision(mapId, revision, complete) {
    const job = this.jobs.get(mapId);
    if (!job || job.latestRevision !== revision) return false;
    job.objectRevision = Math.max(job.objectRevision, revision);
    job.status = complete ? 'ready' : 'partial';
    return true;
  }
}

function fakeProviders() {
  const unavailable = (kind) => ({ kind, available: false, reason: 'not_configured' });
  const registry = {
    asr: {
      capability: () => ({ kind: 'chunk_asr', provider: 'mock-asr', available: true, timingAuthority: 'estimated' }),
      transcribeChunk: async () => ({
        providerVersion: 'mock-asr:test-v1',
        transcript: 'Bonjour.',
        language: 'fr',
        languageConfidence: 0.96,
        words: [{ text: 'Bonjour.', start: 0.1, end: 0.55, confidence: 0.92 }],
      }),
    },
    aligner: { capability: () => unavailable('forced_aligner'), alignChunk: async () => null },
    capabilities() {
      return {
        transport: { current: 'bounded_http_chunks', minChunkSeconds: 3, maxChunkSeconds: 6, websocketUpgradePlanned: true },
        asr: this.asr.capability(),
        forcedAligner: this.aligner.capability(),
        transcriptReconciler: unavailable('transcript_reconciler'),
        acousticTranslation: unavailable('acoustic_translation'),
        crossLingualAligner: unavailable('cross_lingual_aligner'),
      };
    },
  };
  return registry;
}

function bilingualProviders() {
  const registry = fakeProviders();
  registry.translationProvider = {
    capability: () => ({
      kind: 'acoustic_translation',
      provider: 'mock-translation',
      model: 'translation-test-v1',
      available: true,
    }),
    translate: async () => ({
      providerVersion: 'mock-translation:translation-test-v1',
      targetTokens: [{ text: 'Hello.' }],
    }),
  };
  registry.crossLingualAligner = {
    capability: () => ({
      kind: 'cross_lingual_aligner',
      provider: 'mock-cross-lingual',
      model: 'alignment-test-v1',
      available: true,
    }),
    align: async ({ sourceWords, targetTokens }) => ({
      providerVersion: 'mock-cross-lingual:alignment-test-v1',
      links: [{ source: sourceWords.map((word) => word.id), target: [targetTokens[0].id], confidence: 0.99 }],
    }),
  };
  registry.capabilities = function capabilities() {
    const unavailable = (kind) => ({ kind, available: false, reason: 'not_configured' });
    return {
      transport: { current: 'bounded_http_chunks', minChunkSeconds: 3, maxChunkSeconds: 6, websocketUpgradePlanned: true },
      asr: this.asr.capability(),
      forcedAligner: this.aligner.capability(),
      transcriptReconciler: unavailable('transcript_reconciler'),
      acousticTranslation: this.translationProvider.capability(),
      crossLingualAligner: this.crossLingualAligner.capability(),
    };
  };
  return registry;
}

function verifiedBilingualProviders() {
  const registry = bilingualProviders();
  registry.aligner = {
    capability: () => ({
      kind: 'forced_aligner',
      provider: 'mock-aligner',
      model: 'test-v1',
      available: true,
      timingAuthority: 'verified',
    }),
    alignChunk: async ({ asr }) => ({
      providerVersion: 'mock-aligner:test-v1',
      words: asr.words.map((word) => ({ ...word })),
    }),
  };
  return registry;
}

function overlapProviders() {
  const registry = bilingualProviders();
  registry.asr.transcribeChunk = async ({ chunk }) => ({
    providerVersion: 'mock-asr:test-v1',
    transcript: 'Bonjour',
    language: 'fr',
    languageConfidence: 0.96,
    words: [chunk.sequence === 0
      ? { text: 'Bonjour.', start: 2.4, end: 2.8, confidence: 0.8 }
      : { text: 'bonjour.', start: 0.4, end: 0.8, confidence: 0.95 }],
  });
  return registry;
}

function failingBilingualProviders() {
  const registry = bilingualProviders();
  registry.translationProvider.translate = async () => {
    throw new Error('test-only translation outage');
  };
  return registry;
}

function committedBoundaryProviders(translationCalls) {
  const registry = verifiedBilingualProviders();
  const wordsBySequence = [
    [
      { text: 'Bonjour.', start: 0.2, end: 0.7, confidence: 0.95 },
      { text: 'reste', start: 2.4, end: 2.7, confidence: 0.9 },
    ],
    [
      { text: 'reste', start: 0.4, end: 0.7, confidence: 0.96 },
      { text: 'ici.', start: 1.1, end: 1.5, confidence: 0.94 },
    ],
    [
      { text: 'Après', start: 0.4, end: 0.8, confidence: 0.93 },
      { text: 'fin.', start: 1.3, end: 1.8, confidence: 0.97 },
    ],
  ];
  registry.asr.transcribeChunk = async ({ chunk }) => ({
    providerVersion: 'mock-asr:test-v1',
    transcript: wordsBySequence[chunk.sequence].map((word) => word.text).join(' '),
    language: 'fr',
    languageConfidence: 0.98,
    final: true,
    words: wordsBySequence[chunk.sequence],
  });
  registry.aligner.alignChunk = async ({ asr }) => ({
    providerVersion: 'mock-aligner:test-v1',
    words: asr.words.map((word) => ({ ...word, text: word.text.replace(/[.?!]$/u, '') })),
  });
  registry.translationProvider.translate = async ({ sourceWords }) => {
    translationCalls.push(sourceWords.map((word) => word.text));
    return {
      providerVersion: 'mock-translation:translation-test-v1',
      targetTokens: sourceWords.map((word) => ({ text: `EN:${word.text}` })),
    };
  };
  registry.crossLingualAligner.align = async ({ sourceWords, targetTokens }) => ({
    providerVersion: 'mock-cross-lingual:alignment-test-v1',
    links: sourceWords.map((word, index) => ({
      source: [word.id],
      target: [targetTokens[index].id],
      confidence: 0.99,
    })),
  });
  return registry;
}

function createBody() {
  return {
    protocolVersion: 1,
    clientSessionId: 'client-session-route-test',
    activationRunId: 'activation-route-test',
    identity: {
      provider: 'youtube',
      videoId: 'YLXE3rdYM8E',
      audioTrackId: 'original:fr',
      durationSeconds: 600,
      audioFingerprint: AUDIO_FINGERPRINT,
      fingerprintVersion: 'youtube-track-duration-v1',
    },
    versions: {
      pipelineVersion: 'acoustic-v1',
      asrVersion: 'mock-asr-v1',
      alignerVersion: 'mock-aligner:test-v1',
    },
    sourceLanguageHint: 'fr',
    bilingual: { targetLanguage: 'en' },
    initialEpochId: 0,
  };
}

function context(session, epochId = 0) {
  return {
    activationRunId: session.activationRunId,
    videoId: session.identity.videoId,
    audioTrackId: session.identity.audioTrackId,
    epochId,
  };
}

function chunkRequest(session, epochId = 0, sequence = 0) {
  return new Request(`https://api.test/v1/acoustic/sessions/${session.id}/chunks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      protocolVersion: 1,
      activationRunId: session.activationRunId,
      videoId: session.identity.videoId,
      audioTrackId: session.identity.audioTrackId,
      epochId,
      sequence,
      encoding: 'linear16',
      sampleRate: 16000,
      channels: 1,
      sampleStart: sequence * 48000,
      sampleEnd: (sequence + 1) * 48000,
      mediaTimeStart: 10 + sequence * 3,
      mediaTimeEnd: 13 + sequence * 3,
      playbackRate: 1,
      durationSeconds: 3,
      sourceLanguageHint: 'fr',
      sentenceComplete: true,
      finalizeMap: false,
      audioBase64: Buffer.alloc(96000).toString('base64'),
    }),
  });
}

function overlapChunkRequest(session, sequence) {
  const mediaTimeStart = sequence === 0 ? 10 : 12;
  const sampleStart = sequence === 0 ? 0 : 32000;
  return new Request(`https://api.test/v1/acoustic/sessions/${session.id}/chunks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      protocolVersion: 1,
      activationRunId: session.activationRunId,
      videoId: session.identity.videoId,
      audioTrackId: session.identity.audioTrackId,
      epochId: 0,
      sequence,
      encoding: 'linear16',
      sampleRate: 16000,
      channels: 1,
      sampleStart,
      sampleEnd: sampleStart + 48000,
      mediaTimeStart,
      mediaTimeEnd: mediaTimeStart + 3,
      playbackRate: 1,
      durationSeconds: 3,
      sourceLanguageHint: 'fr',
      sentenceComplete: true,
      audioBase64: Buffer.alloc(96000).toString('base64'),
    }),
  });
}

function chunkRequestAt(session, mediaTimeStart, audioByte = 0) {
  return new Request(`https://api.test/v1/acoustic/sessions/${session.id}/chunks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      protocolVersion: 1,
      activationRunId: session.activationRunId,
      videoId: session.identity.videoId,
      audioTrackId: session.identity.audioTrackId,
      epochId: 0,
      sequence: 0,
      encoding: 'linear16',
      sampleRate: 16000,
      channels: 1,
      sampleStart: 0,
      sampleEnd: 48000,
      mediaTimeStart,
      mediaTimeEnd: mediaTimeStart + 3,
      playbackRate: 1,
      durationSeconds: 3,
      sourceLanguageHint: 'fr',
      audioBase64: Buffer.alloc(96000, audioByte).toString('base64'),
    }),
  });
}

function coverageChunkRequest(session, { sequence, mediaTimeStart, finalizeMap = false }) {
  return new Request(`https://api.test/v1/acoustic/sessions/${session.id}/chunks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      protocolVersion: 1,
      activationRunId: session.activationRunId,
      videoId: session.identity.videoId,
      audioTrackId: session.identity.audioTrackId,
      epochId: 0,
      sequence,
      encoding: 'linear16',
      sampleRate: 16000,
      channels: 1,
      sampleStart: sequence * 48000,
      sampleEnd: (sequence + 1) * 48000,
      mediaTimeStart,
      mediaTimeEnd: mediaTimeStart + 3,
      playbackRate: 1,
      durationSeconds: 3,
      sourceLanguageHint: 'fr',
      sentenceComplete: false,
      finalizeMap,
      audioBase64: Buffer.alloc(96000).toString('base64'),
    }),
  });
}

function sevenSecondChunkRequest(session, sequence) {
  const mediaTimeStart = sequence * 2;
  const sampleStart = sequence * 32000;
  return new Request(`https://api.test/v1/acoustic/sessions/${session.id}/chunks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      protocolVersion: 1,
      activationRunId: session.activationRunId,
      videoId: session.identity.videoId,
      audioTrackId: session.identity.audioTrackId,
      epochId: 0,
      sequence,
      encoding: 'linear16',
      sampleRate: 16000,
      channels: 1,
      sampleStart,
      sampleEnd: sampleStart + 48000,
      mediaTimeStart,
      mediaTimeEnd: mediaTimeStart + 3,
      playbackRate: 1,
      durationSeconds: 3,
      sourceLanguageHint: 'fr',
      finalizeMap: sequence === 2,
      audioBase64: Buffer.alloc(96000, sequence).toString('base64'),
    }),
  });
}

test('capabilities degrade explicitly without provider credentials', async () => {
  const response = await handleFetch(new Request('https://api.test/v1/acoustic/capabilities'), {});
  let body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.capabilities.asr.available, false);
  assert.equal(body.capabilities.forcedAligner.available, false);
  assert.equal(body.capabilities.transport.current, 'bounded_http_chunks');
});

test('ALLOWED_ORIGIN rejects other browser origins but permits server requests without Origin', async () => {
  let response = await handleFetch(new Request('https://api.test/v1/acoustic/capabilities', {
    headers: { origin: 'chrome-extension://wrong-extension' },
  }), { ALLOWED_ORIGIN: 'chrome-extension://expected-extension' });
  assert.equal(response.status, 403);
  assert.equal(response.headers.get('access-control-allow-origin'), null);

  response = await handleFetch(new Request('https://api.test/v1/acoustic/capabilities'), {
    ALLOWED_ORIGIN: 'chrome-extension://expected-extension',
  });
  assert.equal(response.status, 200);
});

test('unauthenticated non-allowlisted acoustic sessions are denied before storage', async () => {
  const requestBody = createBody();
  const response = await handleFetch(new Request('https://api.test/v1/acoustic/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(requestBody),
  }), {}, {
    repository: new MemoryRepository(),
    mapStore: new VersionedAcousticMapStore(new MemoryBucket()),
    providers: fakeProviders(),
    publicMediaAllowed: () => false,
    sharedAcousticMediaAllowed: () => false,
  });
  const body = await response.json();
  assert.equal(response.status, 403);
  assert.equal(body.error, 'media_not_allowlisted');
});

test('server acoustic provider versions resolve caller cache hints without trusting them', async () => {
  const repository = new MemoryRepository();
  const dependencies = {
    repository,
    mapStore: new VersionedAcousticMapStore(new MemoryBucket()),
    providers: fakeProviders(),
    enforceServerVersions: true,
    serverVersions: {
      pipelineVersion: 'acoustic-v2',
      asrVersion: 'deepgram:nova-3-2026-09',
      alignerVersion: 'qwen-aligner:0.7b-v2',
    },
  };
  const requestBody = createBody();
  requestBody.versions = { pipelineVersion: 'acoustic-v1' };
  const response = await handleFetch(new Request('https://api.test/v1/acoustic/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(requestBody),
  }), {}, dependencies);
  const body = await response.json();
  assert.equal(response.status, 201);
  assert.deepEqual(body.session.versions, dependencies.serverVersions);
  assert.deepEqual(body.versionNegotiation, {
    hintsMatched: false,
    resolvedVersions: dependencies.serverVersions,
  });
  assert.equal(repository.sessions.size, 1);
});

test('duration identity and exact session end are enforced before ASR or cache mutation', async () => {
  const repository = new MemoryRepository();
  const bucket = new MemoryBucket();
  const providers = fakeProviders();
  let asrCalls = 0;
  const transcribe = providers.asr.transcribeChunk;
  providers.asr.transcribeChunk = async (input) => {
    asrCalls += 1;
    return transcribe(input);
  };
  const dependencies = {
    repository,
    mapStore: new VersionedAcousticMapStore(bucket),
    providers,
  };
  const forged = createBody();
  forged.identity.durationSeconds = 1;
  forged.identity.durationBucket = 600;
  let response = await handleFetch(new Request('https://api.test/v1/acoustic/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(forged),
  }), {}, dependencies);
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, 'invalid_request');
  assert.equal(repository.sessions.size, 0);

  const short = createBody();
  short.clientSessionId = 'client-session-one-second';
  short.activationRunId = 'activation-one-second';
  short.identity.durationSeconds = 1;
  short.identity.audioFingerprint = '9'.repeat(64);
  response = await handleFetch(new Request('https://api.test/v1/acoustic/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(short),
  }), {}, dependencies);
  assert.equal(response.status, 201);
  const session = (await response.json()).session;
  response = await handleFetch(chunkRequest(session), {}, dependencies);
  const body = await response.json();
  assert.equal(response.status, 409);
  assert.equal(body.error, 'invalid_clock');
  assert.equal(asrCalls, 0);
  assert.equal(repository.windowJobs.size, 0);
  assert.equal(repository.chunks.size, 0);
  assert.equal(repository.patches.size, 0);
  assert.equal(bucket.values.size, 0);
});

test('control and audio routes fast-fail oversized Content-Length before reading bodies', async () => {
  const dependencies = {
    repository: new MemoryRepository(),
    mapStore: new VersionedAcousticMapStore(new MemoryBucket()),
    providers: fakeProviders(),
  };
  const response = await handleFetch(new Request('https://api.test/v1/acoustic/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': '1000000' },
    body: '{}',
  }), {}, dependencies);
  const body = await response.json();
  assert.equal(response.status, 413);
  assert.equal(body.error, 'request_too_large');
  assert.equal(dependencies.repository.sessions.size, 0);
});

test('direct acoustic and bilingual ids cannot bypass a revoked media allowlist', async () => {
  const acousticMapId = '7'.repeat(64);
  const bilingualAlignmentMapId = '8'.repeat(64);
  const mapStore = {
    async getAcousticMap() {
      return {
        id: acousticMapId,
        complete: true,
        identity: { provider: 'youtube', videoId: 'private-video' },
      };
    },
    async getBilingualAlignmentMap() {
      return { id: bilingualAlignmentMapId, acousticMapId, complete: true };
    },
  };
  const dependencies = { mapStore, publicMediaAllowed: () => false };
  let response = await handleFetch(new Request('https://api.test/v1/acoustic-maps/lookup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ acousticMapId }),
  }), {}, dependencies);
  let body = await response.json();
  assert.equal(response.status, 404);
  assert.equal(body.status, 'missing');
  assert.equal(body.acousticMap, undefined);

  response = await handleFetch(new Request('https://api.test/v1/bilingual-alignment-maps/lookup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ bilingualAlignmentMapId }),
  }), {}, dependencies);
  body = await response.json();
  assert.equal(response.status, 404);
  assert.equal(body.status, 'missing');
  assert.equal(body.bilingualAlignmentMap, undefined);
});

test('authenticated non-allowlisted client audio is isolated to a principal-private map identity', async () => {
  const repository = new MemoryRepository();
  const mapStore = new VersionedAcousticMapStore(new MemoryBucket());
  const ownerHash = '1'.repeat(64);
  const otherHash = '2'.repeat(64);
  const baseDependencies = {
    repository,
    mapStore,
    providers: fakeProviders(),
    publicMediaAllowed: () => false,
  };
  const ownerDependencies = {
    ...baseDependencies,
    accessGrant: {
      subjectHash: ownerHash,
      bypass: false,
      purpose: 'acoustic',
      media: { provider: 'youtube', videoId: 'YLXE3rdYM8E' },
    },
  };
  const otherDependencies = {
    ...baseDependencies,
    accessGrant: {
      subjectHash: otherHash,
      bypass: false,
      purpose: 'acoustic',
      media: { provider: 'youtube', videoId: 'YLXE3rdYM8E' },
    },
  };
  const ownerRequest = createBody();
  ownerRequest.clientSessionId = 'client-private-owner-session';
  ownerRequest.activationRunId = 'activation-private-owner';
  let response = await handleFetch(new Request('https://api.test/v1/acoustic/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(ownerRequest),
  }), {}, ownerDependencies);
  let body = await response.json();
  assert.equal(response.status, 201);
  const ownerSession = body.session;
  assert.equal(ownerSession.cachePolicy.scope, 'principal_private');
  assert.equal(ownerSession.identity.fingerprintVersion, 'principal-private-v1');

  const otherRequest = createBody();
  otherRequest.clientSessionId = 'client-private-other-session';
  otherRequest.activationRunId = 'activation-private-other';
  response = await handleFetch(new Request('https://api.test/v1/acoustic/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(otherRequest),
  }), {}, otherDependencies);
  body = await response.json();
  assert.equal(response.status, 201);
  assert.notEqual(body.session.acousticMapId, ownerSession.acousticMapId);

  response = await handleFetch(chunkRequest(ownerSession), {}, ownerDependencies);
  assert.equal(response.status, 200);
  response = await handleFetch(new Request('https://api.test/v1/acoustic-maps/lookup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      acousticMapId: ownerSession.acousticMapId,
      identity: ownerRequest.identity,
      versions: ownerRequest.versions,
    }),
  }), {}, ownerDependencies);
  body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.acousticMap.id, ownerSession.acousticMapId);

  response = await handleFetch(new Request('https://api.test/v1/acoustic-maps/lookup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ acousticMapId: ownerSession.acousticMapId }),
  }), {}, otherDependencies);
  body = await response.json();
  assert.equal(response.status, 404);
  assert.equal(body.status, 'missing');
  assert.equal(body.acousticMap, undefined);

  const deniedShape = { ...body, acousticMapId: '<normalized>' };
  response = await handleFetch(new Request('https://api.test/v1/acoustic-maps/lookup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ acousticMapId: 'f'.repeat(64) }),
  }), {}, otherDependencies);
  body = await response.json();
  assert.equal(response.status, 404);
  assert.deepEqual({ ...body, acousticMapId: '<normalized>' }, deniedShape,
    'cross-principal denial is indistinguishable from a missing map');
});

test('session/chunk/patch routes preserve context and make chunk retries idempotent', async () => {
  const repository = new MemoryRepository();
  const bucket = new MemoryBucket();
  const mapStore = new VersionedAcousticMapStore(bucket);
  const providers = fakeProviders();
  const dependencies = { repository, mapStore, providers };
  const create = () => handleFetch(new Request('https://api.test/v1/acoustic/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(createBody()),
  }), {}, dependencies);

  let response = await create();
  assert.equal(response.status, 201);
  let body = await response.json();
  const session = body.session;
  assert.equal(session.mode, 'owner');
  assert.equal(body.bilingualAlignment.status, 'unavailable');

  response = await create();
  body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.reused, true);
  assert.equal(body.session.id, session.id);

  response = await handleFetch(chunkRequest(session), {}, dependencies);
  body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.status, 'provisional');
  assert.equal(body.timingStatus, 'estimated');
  assert.equal(body.context.sessionId, session.id);
  assert.equal(body.context.videoId, 'YLXE3rdYM8E');
  assert.equal(body.context.audioTrackId, 'original:fr');
  assert.equal(body.context.epochId, 0);
  assert.equal(body.detectedSourceLanguage.language, 'fr');
  assert.equal(body.patch.words[0].start, 10.1);
  assert.equal(body.patch.words[0].end, 10.55);
  assert.deepEqual(body.patch.sourceWindow, { mediaTimeStart: 10, mediaTimeEnd: 13 });
  assert.equal(body.patch.complete, false);
  assert.equal(body.acousticMap.complete, false);
  assert.equal(body.bilingualAlignment.status, 'unavailable');
  assert.deepEqual(body.bilingualAlignment.links, []);

  response = await handleFetch(chunkRequest(session), {}, dependencies);
  body = await response.json();
  assert.equal(body.idempotent, true);
  assert.equal(body.patch.revision, 1);

  response = await handleFetch(new Request(
    `https://api.test/v1/acoustic/sessions/${session.id}/patches?afterRevision=0`,
    { headers: { 'x-ecouter-session-context': JSON.stringify(context(session)) } },
  ), {}, dependencies);
  body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.patches.length, 1);
  assert.equal(body.context.activationRunId, session.activationRunId);
  assert.equal(body.patches[0].revision, 1);
  assert.deepEqual(body.patches[0].sourceWindow, { mediaTimeStart: 10, mediaTimeEnd: 13 });
});

test('closed or expired idempotent sessions are retired instead of being resurrected', async () => {
  const repository = new MemoryRepository();
  const dependencies = {
    repository,
    mapStore: new VersionedAcousticMapStore(new MemoryBucket()),
    providers: fakeProviders(),
  };
  const createRequest = () => new Request('https://api.test/v1/acoustic/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(createBody()),
  });
  let response = await handleFetch(createRequest(), {}, dependencies);
  const first = (await response.json()).session;
  response = await handleFetch(new Request(`https://api.test/v1/acoustic/sessions/${first.id}/close`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ protocolVersion: 1, context: context(first) }),
  }), {}, dependencies);
  assert.equal(response.status, 200);

  response = await handleFetch(createRequest(), {}, dependencies);
  let body = await response.json();
  assert.equal(response.status, 201);
  assert.equal(body.reused, false);
  assert.notEqual(body.session.id, first.id);
  const second = body.session;
  repository.sessions.get(second.id).expiresAt = 0;

  response = await handleFetch(createRequest(), {}, dependencies);
  body = await response.json();
  assert.equal(response.status, 201);
  assert.equal(body.reused, false);
  assert.notEqual(body.session.id, second.id);
});

test('only contiguous start-to-end coverage completes a map and fills requested bilingual cache hits', async () => {
  const repository = new MemoryRepository();
  const mapStore = new VersionedAcousticMapStore(new MemoryBucket());
  const providers = verifiedBilingualProviders();
  const dependencies = { repository, mapStore, providers };

  const terminalOnlyRequest = createBody();
  terminalOnlyRequest.clientSessionId = 'client-session-terminal-only';
  terminalOnlyRequest.activationRunId = 'activation-terminal-only';
  terminalOnlyRequest.identity.durationSeconds = 6;
  terminalOnlyRequest.identity.audioFingerprint = 'd'.repeat(64);
  delete terminalOnlyRequest.bilingual;
  let response = await handleFetch(new Request('https://api.test/v1/acoustic/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(terminalOnlyRequest),
  }), {}, dependencies);
  const terminalOnlySession = (await response.json()).session;
  response = await handleFetch(coverageChunkRequest(terminalOnlySession, {
    sequence: 0,
    mediaTimeStart: 3,
    finalizeMap: true,
  }), {}, dependencies);
  let body = await response.json();
  assert.equal(body.patch.complete, false);
  assert.equal(body.acousticMap.complete, false);
  assert.ok(body.patch.warnings.includes('finalize_map:incomplete_media_coverage'));

  const sourceOnlyRequest = createBody();
  sourceOnlyRequest.clientSessionId = 'client-session-source-only';
  sourceOnlyRequest.activationRunId = 'activation-source-only';
  sourceOnlyRequest.identity.durationSeconds = 6;
  sourceOnlyRequest.identity.audioFingerprint = 'e'.repeat(64);
  delete sourceOnlyRequest.bilingual;
  response = await handleFetch(new Request('https://api.test/v1/acoustic/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(sourceOnlyRequest),
  }), {}, dependencies);
  const sourceSession = (await response.json()).session;

  response = await handleFetch(coverageChunkRequest(sourceSession, {
    sequence: 0,
    mediaTimeStart: 0,
  }), {}, dependencies);
  body = await response.json();
  assert.equal(body.patch.complete, false);
  response = await handleFetch(coverageChunkRequest(sourceSession, {
    sequence: 1,
    mediaTimeStart: 3,
    finalizeMap: true,
  }), {}, dependencies);
  body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.patch.sentenceComplete, true);
  assert.equal(body.patch.complete, true);
  assert.equal(body.acousticMap.complete, true);

  const bilingualRequest = createBody();
  bilingualRequest.clientSessionId = 'client-session-cache-bilingual';
  bilingualRequest.activationRunId = 'activation-cache-bilingual';
  bilingualRequest.identity.durationSeconds = 6;
  bilingualRequest.identity.audioFingerprint = 'e'.repeat(64);
  response = await handleFetch(new Request('https://api.test/v1/acoustic/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(bilingualRequest),
  }), {}, dependencies);
  body = await response.json();
  assert.equal(response.status, 201);
  assert.equal(body.status, 'ready');
  assert.equal(body.session.mode, 'cache_hit');
  assert.equal(body.acousticMap.complete, true);
  assert.equal(body.bilingualAlignment.status, 'ready');
  assert.equal(body.bilingualAlignment.complete, true);
  assert.equal(body.bilingualAlignment.acousticMapId, body.session.acousticMapId);
  assert.equal(
    body.bilingualAlignment.bilingualAlignmentMapId,
    body.session.bilingual.bilingualAlignmentMapId,
  );
  assert.deepEqual(body.bilingualAlignment.targetTokens, [
    { id: 'r2:b0:t0', text: 'Hello.' },
  ]);
  assert.deepEqual(body.bilingualAlignment.links[0].target, ['r2:b0:t0']);
});

test('epoch advancement makes late chunk responses stale', async () => {
  const repository = new MemoryRepository();
  const dependencies = {
    repository,
    mapStore: new VersionedAcousticMapStore(new MemoryBucket()),
    providers: fakeProviders(),
  };
  let response = await handleFetch(new Request('https://api.test/v1/acoustic/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(createBody()),
  }), {}, dependencies);
  const session = (await response.json()).session;
  response = await handleFetch(new Request(`https://api.test/v1/acoustic/sessions/${session.id}/epochs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ protocolVersion: 1, context: context(session, 0), nextEpochId: 1 }),
  }), {}, dependencies);
  assert.equal(response.status, 200);
  let body = await response.json();
  assert.equal(body.idempotent, false);

  response = await handleFetch(new Request(`https://api.test/v1/acoustic/sessions/${session.id}/epochs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ protocolVersion: 1, context: context(session, 0), nextEpochId: 1 }),
  }), {}, dependencies);
  body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.idempotent, true);
  assert.equal(body.context.epochId, 1);

  response = await handleFetch(chunkRequest(session, 0, 0), {}, dependencies);
  body = await response.json();
  assert.equal(response.status, 409);
  assert.equal(body.error, 'stale_session');
  assert.equal(body.details.expectedEpochId, 1);
});

test('provider completion after an epoch change is rejected before patch storage', async () => {
  const repository = new MemoryRepository();
  const bucket = new MemoryBucket();
  const providers = fakeProviders();
  const originalTranscribe = providers.asr.transcribeChunk;
  let session;
  providers.asr.transcribeChunk = async (input) => {
    await repository.advanceEpoch(
      session.id,
      context(session, 0),
      1,
      Math.floor(Date.now() / 1000),
      Math.floor(Date.now() / 1000) + 600,
    );
    return originalTranscribe(input);
  };
  const dependencies = {
    repository,
    mapStore: new VersionedAcousticMapStore(bucket),
    providers,
  };
  let response = await handleFetch(new Request('https://api.test/v1/acoustic/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(createBody()),
  }), {}, dependencies);
  session = (await response.json()).session;
  response = await handleFetch(chunkRequest(session), {}, dependencies);
  const body = await response.json();
  assert.equal(response.status, 409);
  assert.equal(body.error, 'stale_session');
  assert.equal(repository.patches.size, 0);
  assert.equal(bucket.values.size, 0);
});

test('existing translation lookup route remains intact', async () => {
  const bucket = new MemoryBucket();
  const fingerprint = await captionFingerprintFor([{ start: 0, end: 1, source: 'Bonjour.' }]);
  const baseMap = {
    schemaVersion: 2,
    mappingVersion: 'paragraph-v6',
    id: '',
    fingerprint,
    provider: 'youtube',
    mediaId: 'legacy-route-video',
    trackId: '.fr',
    sourceLanguage: 'fr',
    cueCount: 1,
    tokenCount: 1,
    paragraphs: [{ start: 0, end: 1, words: [[0, 1]] }],
  };
  baseMap.id = await baseMapIdFor(baseMap, fingerprint);
  const baseMapId = baseMap.id;
  const id = await translationMapIdFor(baseMapId, 'en', 'provider-v1');
  await bucket.put(`base/${baseMapId}.json`, JSON.stringify(baseMap));
  await bucket.put(`translations/${id}.json`, JSON.stringify({
    schemaVersion: 1,
    modelVersion: 'provider-v1',
    id,
    baseMapId,
    targetLanguage: 'en',
    paragraphs: [{ paragraphId: `${baseMapId}:0`, text: 'Hello.' }],
  }));
  const response = await handleFetch(new Request('https://api.test/v1/study-maps/lookup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ translationMapId: id, baseMapId, targetLanguage: 'en' }),
  }), { STUDY_MAPS: bucket, PUBLIC_MEDIA_ALLOWLIST: 'youtube:legacy-route-video' });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.status, 'ready');
  assert.equal(body.translationMap.id, id);
});

test('unconfigured real registry returns 503 without inventing an ASR patch', async () => {
  const repository = new MemoryRepository();
  const mapStore = new VersionedAcousticMapStore(new MemoryBucket());
  const providers = createAcousticProviderRegistry({});
  const dependencies = { repository, mapStore, providers };
  let response = await handleFetch(new Request('https://api.test/v1/acoustic/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(createBody()),
  }), {}, dependencies);
  const session = (await response.json()).session;
  assert.equal(session.mode, 'degraded');
  response = await handleFetch(chunkRequest(session), {}, dependencies);
  const body = await response.json();
  assert.equal(response.status, 503);
  assert.equal(body.status, 'degraded');
  assert.equal(body.error, 'provider_unavailable');
  assert.equal(body.patch, undefined);
});

test('an opt-in bilingual session stores real target tokens and many-to-many links', async () => {
  const repository = new MemoryRepository();
  const mapStore = new VersionedAcousticMapStore(new MemoryBucket());
  const providers = bilingualProviders();
  const dependencies = { repository, mapStore, providers };
  let response = await handleFetch(new Request('https://api.test/v1/acoustic/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(createBody()),
  }), {}, dependencies);
  let body = await response.json();
  const session = body.session;
  assert.equal(session.bilingual.targetLanguage, 'en');
  assert.match(session.bilingual.bilingualAlignmentMapId, /^[a-f0-9]{64}$/u);
  assert.equal(body.bilingualAlignment.status, 'available');

  response = await handleFetch(chunkRequest(session), {}, dependencies);
  body = await response.json();
  const sourceWordId = body.patch.words[0].id;
  assert.equal(response.status, 200);
  assert.equal(body.bilingualAlignment.status, 'partial');
  assert.equal(body.bilingualAlignment.degraded, false);
  assert.deepEqual(body.bilingualAlignment.targetTokens, [{ id: 'r1:b0:t0', text: 'Hello.' }]);
  assert.deepEqual(body.bilingualAlignment.links[0], {
    source: [sourceWordId],
    target: ['r1:b0:t0'],
    confidence: 0.99,
  });

  const lookup = await handleFetch(new Request('https://api.test/v1/bilingual-alignment-maps/lookup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ bilingualAlignmentMapId: session.bilingual.bilingualAlignmentMapId }),
  }), {}, dependencies);
  const lookupBody = await lookup.json();
  assert.equal(lookup.status, 200);
  assert.equal(lookupBody.bilingualAlignmentMap.revision, 1);
});

test('overlapping HTTP chunks return and store one canonical lexical word', async () => {
  const repository = new MemoryRepository();
  const mapStore = new VersionedAcousticMapStore(new MemoryBucket());
  const dependencies = { repository, mapStore, providers: overlapProviders() };
  let response = await handleFetch(new Request('https://api.test/v1/acoustic/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(createBody()),
  }), {}, dependencies);
  const session = (await response.json()).session;

  response = await handleFetch(overlapChunkRequest(session, 0), {}, dependencies);
  assert.equal(response.status, 200);
  const first = await response.json();
  const canonicalWordId = first.patch.words[0].id;
  response = await handleFetch(overlapChunkRequest(session, 1), {}, dependencies);
  const second = await response.json();
  assert.equal(response.status, 200);
  assert.equal(second.patch.words[0].id, canonicalWordId);
  assert.equal(second.patch.words[0].confidence, 0.95);
  assert.equal(second.bilingualAlignment.targetTokens.length, 1);
  assert.equal(second.bilingualAlignment.links.length, 1);

  response = await handleFetch(new Request('https://api.test/v1/acoustic-maps/lookup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ acousticMapId: session.acousticMapId }),
  }), {}, dependencies);
  const map = (await response.json()).acousticMap;
  assert.equal(map.words.length, 1);
  assert.equal(map.words[0].id, canonicalWordId);
  assert.equal(map.words[0].text, 'bonjour.');

  response = await handleFetch(new Request('https://api.test/v1/bilingual-alignment-maps/lookup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ bilingualAlignmentMapId: session.bilingual.bilingualAlignmentMapId }),
  }), {}, dependencies);
  const bilingualMap = (await response.json()).bilingualAlignmentMap;
  assert.equal(bilingualMap.revision, 2);
  assert.equal(bilingualMap.targetTokens.length, 1);
  assert.equal(bilingualMap.links.length, 1);
});

test('bilingual provider failure degrades safely without discarding the acoustic patch', async () => {
  const repository = new MemoryRepository();
  const mapStore = new VersionedAcousticMapStore(new MemoryBucket());
  const providers = failingBilingualProviders();
  const dependencies = { repository, mapStore, providers };
  let response = await handleFetch(new Request('https://api.test/v1/acoustic/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(createBody()),
  }), {}, dependencies);
  const session = (await response.json()).session;
  response = await handleFetch(chunkRequest(session), {}, dependencies);
  let body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.status, 'provisional');
  assert.equal(body.patch.words[0].text, 'Bonjour.');
  assert.equal(body.bilingualAlignment.status, 'degraded');
  assert.equal(body.bilingualAlignment.degraded, true);
  assert.deepEqual(body.bilingualAlignment.targetTokens, []);
  assert.deepEqual(body.bilingualAlignment.links, []);
  assert.match(body.bilingualAlignment.error, /provider_failure/u);

  providers.translationProvider.translate = bilingualProviders().translationProvider.translate;
  response = await handleFetch(chunkRequest(session), {}, dependencies);
  body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.idempotent, true);
  assert.equal(body.patch.revision, 1, 'the source patch is not recomputed');
  assert.equal(body.bilingualAlignment.status, 'partial');
  assert.equal(body.bilingualAlignment.targetTokens.length, 1);
  assert.equal(body.bilingualAlignment.links.length, 1);
});

test('three overlapping windows translate every newly committed sentence span, including a mid-window boundary', async () => {
  const repository = new MemoryRepository();
  const mapStore = new VersionedAcousticMapStore(new MemoryBucket());
  const translationCalls = [];
  const dependencies = {
    repository,
    mapStore,
    providers: committedBoundaryProviders(translationCalls),
  };
  const requestBody = createBody();
  requestBody.clientSessionId = 'client-session-seven-second-boundaries';
  requestBody.activationRunId = 'activation-seven-second-boundaries';
  requestBody.identity.durationSeconds = 7;
  requestBody.identity.audioFingerprint = '7'.repeat(64);
  let response = await handleFetch(new Request('https://api.test/v1/acoustic/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(requestBody),
  }), {}, dependencies);
  const session = (await response.json()).session;

  response = await handleFetch(sevenSecondChunkRequest(session, 0), {}, dependencies);
  let body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.patch.sentenceBoundaryWordIds.length, 1);
  assert.equal(body.patch.words.length, 2);
  assert.equal(body.bilingualAlignment.links.length, 1, 'the uncommitted trailing word is held');

  response = await handleFetch(sevenSecondChunkRequest(session, 1), {}, dependencies);
  body = await response.json();
  assert.equal(body.patch.sentenceBoundaryWordIds.length, 1);
  assert.equal(body.bilingualAlignment.links.length, 3);

  response = await handleFetch(sevenSecondChunkRequest(session, 2), {}, dependencies);
  body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.acousticMap.complete, true);
  assert.equal(body.acousticMap.status, 'verified');
  assert.equal(body.bilingualAlignment.complete, true);
  assert.equal(body.bilingualAlignment.links.length, 5);
  assert.equal(body.bilingualAlignment.targetTokens.length, 5);
  assert.deepEqual(translationCalls, [
    ['Bonjour.'],
    ['reste', 'ici.'],
    ['Après', 'fin.'],
  ]);
});

test('an idempotent ready-chunk retry repairs a D1-committed map after an R2 write failure', async () => {
  class FailOnceBucket extends MemoryBucket {
    constructor() {
      super();
      this.failNextPut = true;
    }

    async put(...args) {
      if (this.failNextPut) {
        this.failNextPut = false;
        throw new Error('test-only R2 outage');
      }
      return super.put(...args);
    }
  }
  const repository = new MemoryRepository();
  const bucket = new FailOnceBucket();
  const dependencies = {
    repository,
    mapStore: new VersionedAcousticMapStore(bucket),
    providers: fakeProviders(),
  };
  const requestBody = createBody();
  requestBody.bilingual = null;
  requestBody.clientSessionId = 'client-session-r2-repair';
  requestBody.activationRunId = 'activation-r2-repair';
  let response = await handleFetch(new Request('https://api.test/v1/acoustic/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(requestBody),
  }), {}, dependencies);
  const session = (await response.json()).session;

  response = await handleFetch(chunkRequest(session), {}, dependencies);
  let body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.storage.status, 'degraded');
  assert.equal(repository.jobs.get(session.acousticMapId).latestRevision, 1);
  assert.equal(repository.jobs.get(session.acousticMapId).objectRevision, 0);

  response = await handleFetch(chunkRequest(session), {}, dependencies);
  body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.idempotent, true);
  assert.equal(body.storage.status, 'ready');
  assert.equal(body.acousticMap.revision, 1);
  assert.equal(repository.jobs.get(session.acousticMapId).objectRevision, 1);
});

test('follower sessions contribute disjoint windows and reuse an already-built window', async () => {
  const repository = new MemoryRepository();
  const mapStore = new VersionedAcousticMapStore(new MemoryBucket());
  const providers = fakeProviders();
  let asrCalls = 0;
  const originalTranscribe = providers.asr.transcribeChunk;
  providers.asr.transcribeChunk = async (input) => {
    asrCalls += 1;
    return originalTranscribe(input);
  };
  const dependencies = { repository, mapStore, providers };
  const createSession = async (suffix) => {
    const requestBody = createBody();
    requestBody.clientSessionId = `client-session-${suffix}`;
    requestBody.activationRunId = `activation-run-${suffix}`;
    const response = await handleFetch(new Request('https://api.test/v1/acoustic/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(requestBody),
    }), {}, dependencies);
    return (await response.json()).session;
  };
  const first = await createSession('viewer-0001');
  const second = await createSession('viewer-0002');
  assert.equal(first.mode, 'owner');
  assert.equal(second.mode, 'follower');

  const [firstResponse, secondResponse] = await Promise.all([
    handleFetch(chunkRequestAt(first, 10), {}, dependencies),
    handleFetch(chunkRequestAt(second, 100), {}, dependencies),
  ]);
  assert.equal(firstResponse.status, 200);
  assert.equal(secondResponse.status, 200);
  assert.equal(asrCalls, 2);

  let response = await handleFetch(new Request('https://api.test/v1/acoustic-maps/lookup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ acousticMapId: first.acousticMapId }),
  }), {}, dependencies);
  const map = (await response.json()).acousticMap;
  assert.equal(map.words.length, 2);
  assert.deepEqual(map.words.map((word) => word.start), [10.1, 100.1]);

  const third = await createSession('viewer-0003');
  response = await handleFetch(chunkRequestAt(third, 10), {}, dependencies);
  const reused = await response.json();
  assert.equal(response.status, 200);
  assert.equal(reused.window.shared, true);
  assert.equal(reused.idempotent, true);
  assert.equal(asrCalls, 2);
});

test('ready windows reject different PCM and exact shared results repair failed local rows', async () => {
  const repository = new MemoryRepository();
  const providers = fakeProviders();
  let asrCalls = 0;
  const originalTranscribe = providers.asr.transcribeChunk;
  providers.asr.transcribeChunk = async (input) => {
    asrCalls += 1;
    return originalTranscribe(input);
  };
  const dependencies = {
    repository,
    mapStore: new VersionedAcousticMapStore(new MemoryBucket()),
    providers,
  };
  const createViewer = async (suffix, activeDependencies = dependencies) => {
    const request = createBody();
    request.clientSessionId = `client-window-integrity-${suffix}`;
    request.activationRunId = `activation-window-integrity-${suffix}`;
    const response = await handleFetch(new Request('https://api.test/v1/acoustic/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
    }), {}, activeDependencies);
    return (await response.json()).session;
  };
  const first = await createViewer('one');
  const second = await createViewer('two');
  let response = await handleFetch(chunkRequestAt(first, 10, 0), {}, dependencies);
  assert.equal(response.status, 200);
  response = await handleFetch(chunkRequestAt(second, 10, 1), {}, dependencies);
  let body = await response.json();
  assert.equal(response.status, 409);
  assert.equal(body.error, 'window_fingerprint_conflict');
  assert.equal(asrCalls, 1);

  const recoveringRepository = new MemoryRepository();
  const recoveringProviders = fakeProviders();
  let attempts = 0;
  const successfulTranscribe = recoveringProviders.asr.transcribeChunk;
  recoveringProviders.asr.transcribeChunk = async (input) => {
    attempts += 1;
    if (attempts === 1) throw new Error('test provider failure');
    return successfulTranscribe(input);
  };
  const recoveringDependencies = {
    repository: recoveringRepository,
    mapStore: new VersionedAcousticMapStore(new MemoryBucket()),
    providers: recoveringProviders,
  };
  const failedOwner = await createViewer('recover-one', recoveringDependencies);
  const successfulOwner = await createViewer('recover-two', recoveringDependencies);
  response = await handleFetch(chunkRequestAt(failedOwner, 20), {}, recoveringDependencies);
  assert.ok(response.status >= 500);
  response = await handleFetch(chunkRequestAt(successfulOwner, 20), {}, recoveringDependencies);
  assert.equal(response.status, 200);
  response = await handleFetch(chunkRequestAt(failedOwner, 20), {}, recoveringDependencies);
  body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.idempotent, true);
  assert.equal(body.window.shared, true);
  assert.equal(
    recoveringRepository.chunks.get(recoveringRepository.key(failedOwner.id, 0, 0)).status,
    'ready',
  );
});
