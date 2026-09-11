import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import test from 'node:test';

import {
  handleFetch,
  handleQueue,
  purgeExpiredPrivateTranslations,
} from '../src/index.js';
import {
  baseMapIdFor,
  baseObjectKey,
  captionFingerprintFor,
  privateTranslationObjectKeys,
  translationJobIdFor,
  translationMapIdFor,
  translationObjectKey,
} from '../src/lib.js';

globalThis.crypto ||= webcrypto;

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

class MemoryPrivateD1Statement {
  constructor(database, sql, values = []) {
    this.database = database;
    this.sql = sql;
    this.values = values;
  }

  bind(...values) {
    return new MemoryPrivateD1Statement(this.database, this.sql, values);
  }

  async first() {
    if (/FROM translation_jobs WHERE id = \?1/u.test(this.sql)) {
      return clone(this.database.jobs.get(this.values[0])) || null;
    }
    return null;
  }

  async all() {
    if (/SELECT id FROM translation_jobs\s+WHERE access_scope = 'principal_private'/su.test(this.sql)) {
      const [now, limit] = this.values;
      return {
        results: [...this.database.jobs.values()]
          .filter((job) => job.accessScope === 'principal_private' && job.expiresAt <= now)
          .sort((left, right) => left.expiresAt - right.expiresAt || left.id.localeCompare(right.id))
          .slice(0, limit)
          .map(({ id }) => ({ id })),
      };
    }
    if (/FROM private_translation_purge_tombstones/u.test(this.sql)) {
      return {
        results: [...this.database.tombstones.values()]
          .slice(0, this.values[0])
          .map((value) => clone(value)),
      };
    }
    return { results: [] };
  }

  async run() {
    const sql = this.sql;
    const values = this.values;
    const now = Math.floor(Date.now() / 1000);
    if (/INSERT INTO provider_usage/u.test(sql)) return { meta: { changes: 1 } };
    if (/INSERT INTO translation_jobs/u.test(sql)) {
      const [
        id,
        translationMapId,
        baseMapId,
        targetLanguage,
        modelVersion,
        accessScope,
        principalHash,
        provider,
        mediaId,
        expiresAt,
      ] = values;
      if (accessScope === 'principal_private' && this.database.tombstones.has(id)) {
        return { meta: { changes: 0 } };
      }
      const existing = this.database.jobs.get(id);
      if (existing && !['failed', 'ready'].includes(existing.status)
        && !(existing.expiresAt !== null && existing.expiresAt <= now)) {
        return { meta: { changes: 0 } };
      }
      this.database.jobs.set(id, {
        id,
        translationMapId,
        baseMapId,
        targetLanguage,
        modelVersion,
        accessScope,
        principalHash,
        provider,
        mediaId,
        expiresAt,
        status: 'failed',
        attempts: existing?.attempts || 0,
        error: 'staging_payload',
        updatedAt: now,
      });
      return { meta: { changes: 1 } };
    }
    if (/SET status = 'queued', error = NULL/u.test(sql)) {
      const [id, accessScope, principalHash, expiresAt] = values;
      const row = this.database.jobs.get(id);
      if (!row || row.status !== 'failed' || row.error !== 'staging_payload'
        || row.accessScope !== accessScope
        || (accessScope === 'principal_private'
          && (row.principalHash !== principalHash || row.expiresAt !== expiresAt))) {
        return { meta: { changes: 0 } };
      }
      row.status = 'queued';
      row.error = null;
      row.updatedAt = now;
      return { meta: { changes: 1 } };
    }
    if (/SET error = NULL/u.test(sql)) {
      const row = this.database.jobs.get(values[0]);
      if (!row || row.status !== 'queued') return { meta: { changes: 0 } };
      row.error = null;
      row.updatedAt = now;
      return { meta: { changes: 1 } };
    }
    if (/SET status = 'running'/u.test(sql)) {
      const row = this.database.jobs.get(values[0]);
      if (!row || (row.accessScope === 'principal_private' && row.expiresAt <= now)
        || (row.status !== 'queued' && row.status !== 'running')) {
        return { meta: { changes: 0 } };
      }
      row.status = 'running';
      row.attempts += 1;
      row.updatedAt = now;
      return { meta: { changes: 1 } };
    }
    if (/SET status = 'ready'/u.test(sql)) {
      const row = this.database.jobs.get(values[0]);
      if (!row || (row.accessScope === 'principal_private' && row.expiresAt <= now)) {
        return { meta: { changes: 0 } };
      }
      row.status = 'ready';
      row.error = null;
      row.updatedAt = now;
      return { meta: { changes: 1 } };
    }
    if (/SET error = 'queue_dispatch_failed'/u.test(sql)) {
      const row = this.database.jobs.get(values[0]);
      if (!row || row.status !== 'queued') return { meta: { changes: 0 } };
      row.error = 'queue_dispatch_failed';
      return { meta: { changes: 1 } };
    }
    if (/SET status = 'failed', error = 'base_storage_failed'/u.test(sql)) {
      const row = this.database.jobs.get(values[0]);
      if (!row || row.status !== 'failed') return { meta: { changes: 0 } };
      row.error = 'base_storage_failed';
      return { meta: { changes: 1 } };
    }
    if (/SET status = \?2, error = \?3/u.test(sql)) {
      const row = this.database.jobs.get(values[0]);
      if (!row) return { meta: { changes: 0 } };
      row.status = values[1];
      row.error = values[2];
      row.updatedAt = now;
      return { meta: { changes: 1 } };
    }
    if (/INSERT INTO private_translation_purge_tombstones/u.test(sql)) {
      const [id, objectKeysJson, updatedAt, cutoff] = values;
      const row = this.database.jobs.get(id);
      if (!row || row.accessScope !== 'principal_private' || row.expiresAt > cutoff) {
        return { meta: { changes: 0 } };
      }
      this.database.tombstones.set(id, {
        jobId: id,
        objectKeysJson,
        updatedAt,
        lastError: null,
      });
      return { meta: { changes: 1 } };
    }
    if (/DELETE FROM translation_jobs/u.test(sql)) {
      const [id, cutoff] = values;
      const row = this.database.jobs.get(id);
      if (!row || row.accessScope !== 'principal_private' || row.expiresAt > cutoff
        || !this.database.tombstones.has(id)) {
        return { meta: { changes: 0 } };
      }
      this.database.jobs.delete(id);
      return { meta: { changes: 1 } };
    }
    if (/DELETE FROM private_translation_purge_tombstones/u.test(sql)) {
      return { meta: { changes: this.database.tombstones.delete(values[0]) ? 1 : 0 } };
    }
    if (/UPDATE private_translation_purge_tombstones/u.test(sql)) {
      const row = this.database.tombstones.get(values[0]);
      if (!row) return { meta: { changes: 0 } };
      row.lastError = values[1];
      row.updatedAt = values[2];
      return { meta: { changes: 1 } };
    }
    throw new Error(`Unhandled test SQL: ${sql}`);
  }
}

class MemoryPrivateD1 {
  constructor() {
    this.jobs = new Map();
    this.tombstones = new Map();
  }

  prepare(sql) {
    return new MemoryPrivateD1Statement(this, sql);
  }

  async batch(statements) {
    const results = [];
    for (const statement of statements) results.push(await statement.run());
    return results;
  }
}

class MemoryPrivateBucket {
  constructor() {
    this.values = new Map();
    this.failDeletes = 0;
  }

  async get(key) {
    const value = this.values.get(key);
    return value === undefined ? null : { json: async () => clone(value) };
  }

  async put(key, serialized) {
    this.values.set(key, JSON.parse(serialized));
  }

  async delete(keys) {
    if (this.failDeletes > 0) {
      this.failDeletes -= 1;
      throw new Error('temporary R2 failure');
    }
    for (const key of Array.isArray(keys) ? keys : [keys]) this.values.delete(key);
  }
}

async function privateGenerationPayload() {
  const canonicalCues = [{ start: 0, end: 2, source: 'Bonjour le monde.' }];
  const fingerprint = await captionFingerprintFor(canonicalCues);
  const baseMap = {
    schemaVersion: 2,
    mappingVersion: 'paragraph-v6',
    id: '',
    fingerprint,
    provider: 'youtube',
    mediaId: 'private-video-1',
    trackId: '.fr',
    sourceLanguage: 'fr',
    cueCount: 1,
    tokenCount: 3,
    paragraphs: [{ start: 0, end: 2, words: [[0, 0.6], [0.6, 1.1], [1.1, 2]] }],
  };
  baseMap.id = await baseMapIdFor(baseMap, fingerprint);
  const translationMapId = await translationMapIdFor(baseMap.id, 'en', 'provider-v1');
  return {
    canonicalCues,
    baseMap,
    translationMapId,
    targetLanguage: 'en',
    translationModelVersion: 'provider-v1',
    paragraphs: [{ paragraphId: `${baseMap.id}:0`, source: 'Bonjour le monde.' }],
  };
}

function base64Url(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

async function translationToken(secret, { subject, videoId = 'private-video-1' }) {
  const now = Math.floor(Date.now() / 1000);
  const encodedHeader = base64Url({ alg: 'HS256', typ: 'JWT' });
  const encodedPayload = base64Url({
    sub: subject,
    aud: 'ecouter-study-map-api',
    iat: now - 1,
    exp: now + 600,
    scope: 'translation:generate',
    purpose: 'translation',
    media: { provider: 'youtube', videoId },
  });
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`),
  );
  return `${encodedHeader}.${encodedPayload}.${Buffer.from(signature).toString('base64url')}`;
}

function privateEnvironment() {
  const database = new MemoryPrivateD1();
  const bucket = new MemoryPrivateBucket();
  const queued = [];
  const secret = 'private-translation-test-secret-at-least-32-bytes';
  return {
    database,
    bucket,
    queued,
    secret,
    env: {
      ACCESS_TOKEN_HMAC_SECRET: secret,
      AUTH_TOKEN_AUDIENCE: 'ecouter-study-map-api',
      AUTH_MAX_TOKEN_TTL_SECONDS: '900',
      REQUIRE_PROVIDER_RATE_LIMITER: 'true',
      PROVIDER_RATE_LIMITER: { async limit() { return { success: true }; } },
      PROVIDER_DAILY_REQUEST_LIMIT: '100',
      PRIVATE_TRANSLATION_TTL_SECONDS: '3600',
      PUBLIC_MEDIA_ALLOWLIST: '',
      TRANSLATION_MODEL_VERSION: 'provider-v1',
      TRANSLATION_PROVIDER: 'custom',
      TRANSLATION_API_URL: 'https://translation.test/v1',
      DB: database,
      STUDY_MAPS: bucket,
      TRANSLATION_JOBS: { async send(value) { queued.push(clone(value)); } },
    },
  };
}

function jsonRequest(url, body, token) {
  return new Request(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

test('authenticated private generation stays principal-scoped through queue, lookup, and job polling', async () => {
  const payload = await privateGenerationPayload();
  const harness = privateEnvironment();
  const ownerToken = await translationToken(harness.secret, { subject: 'owner' });
  const otherToken = await translationToken(harness.secret, { subject: 'other' });
  const wrongMediaToken = await translationToken(harness.secret, { subject: 'owner', videoId: 'other-video' });
  const generated = await handleFetch(jsonRequest(
    'https://api.test/v1/study-maps/generate',
    payload,
    ownerToken,
  ), harness.env);
  const generatedBody = await generated.json();
  assert.equal(generated.status, 202);
  assert.match(generatedBody.jobId, /^[a-f0-9]{64}$/u);
  assert.notEqual(generatedBody.jobId, payload.translationMapId);
  assert.equal(harness.queued.length, 1);
  assert.equal(harness.queued[0].jobId, generatedBody.jobId);
  assert.equal(harness.queued[0].accessScope, 'principal_private');
  const privateKeys = privateTranslationObjectKeys(generatedBody.jobId);
  assert.equal(harness.bucket.values.has(privateKeys.base), true);
  assert.equal(harness.bucket.values.has(baseObjectKey(payload.baseMap.id)), false);
  assert.equal(harness.bucket.values.has(translationObjectKey(payload.translationMapId)), false);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    modelVersion: 'provider-v1',
    translations: [{ translatedText: 'Hello world.' }],
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  let acknowledged = false;
  try {
    await handleQueue({
      messages: [{
        body: harness.queued[0],
        attempts: 1,
        ack() { acknowledged = true; },
        retry() { assert.fail('the canonical private job should not retry'); },
      }],
    }, harness.env);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(acknowledged, true);
  assert.equal(harness.database.jobs.get(generatedBody.jobId).status, 'ready');
  assert.equal(harness.bucket.values.has(privateKeys.translation), true);

  const ownerStatus = await handleFetch(new Request(
    `https://api.test/v1/jobs/${generatedBody.jobId}`,
    { headers: { authorization: `Bearer ${ownerToken}` } },
  ), harness.env);
  assert.equal(ownerStatus.status, 200);
  assert.equal((await ownerStatus.json()).translationMap.id, payload.translationMapId);

  const lookupBody = {
    baseMapId: payload.baseMap.id,
    translationMapId: payload.translationMapId,
    targetLanguage: 'en',
    translationModelVersion: 'provider-v1',
  };
  const ownerLookup = await handleFetch(jsonRequest(
    'https://api.test/v1/study-maps/lookup',
    lookupBody,
    ownerToken,
  ), harness.env);
  assert.equal(ownerLookup.status, 200);
  assert.equal((await ownerLookup.json()).translationMap.id, payload.translationMapId);

  for (const token of [otherToken, wrongMediaToken]) {
    const deniedStatus = await handleFetch(new Request(
      `https://api.test/v1/jobs/${generatedBody.jobId}`,
      { headers: { authorization: `Bearer ${token}` } },
    ), harness.env);
    assert.equal(deniedStatus.status, 404);
    assert.deepEqual(await deniedStatus.json(), { status: 'missing' });
    const deniedLookup = await handleFetch(jsonRequest(
      'https://api.test/v1/study-maps/lookup',
      lookupBody,
      token,
    ), harness.env);
    assert.equal(deniedLookup.status, 404);
    assert.deepEqual(await deniedLookup.json(), { status: 'missing' });
  }

  const anonymousLookup = await handleFetch(jsonRequest(
    'https://api.test/v1/study-maps/lookup',
    lookupBody,
  ), harness.env);
  assert.equal(anonymousLookup.status, 404);
  assert.deepEqual(await anonymousLookup.json(), { status: 'missing' });
});

test('private translation purge keeps a durable tombstone across R2 failure', async () => {
  const payload = await privateGenerationPayload();
  const harness = privateEnvironment();
  const principalHash = 'a'.repeat(64);
  const jobId = await translationJobIdFor(payload.translationMapId, principalHash);
  const objectKeys = privateTranslationObjectKeys(jobId);
  harness.database.jobs.set(jobId, {
    id: jobId,
    translationMapId: payload.translationMapId,
    baseMapId: payload.baseMap.id,
    targetLanguage: 'en',
    modelVersion: 'provider-v1',
    accessScope: 'principal_private',
    principalHash,
    provider: 'youtube',
    mediaId: 'private-video-1',
    expiresAt: 999,
    status: 'ready',
    updatedAt: 1,
  });
  harness.bucket.values.set(objectKeys.base, payload.baseMap);
  harness.bucket.values.set(objectKeys.request, { jobId, paragraphs: payload.paragraphs });
  harness.bucket.values.set(objectKeys.translation, { id: payload.translationMapId });
  harness.bucket.failDeletes = 1;

  let result = await purgeExpiredPrivateTranslations(harness.env, 1_000);
  assert.deepEqual(result, {
    privateTranslationsPurged: 0,
    privateTranslationObjectsDeleted: 0,
  });
  assert.equal(harness.database.jobs.has(jobId), false, 'the expired D1 job is removed after tombstoning');
  assert.equal(harness.database.tombstones.has(jobId), true, 'the retry tombstone survives R2 failure');
  assert.equal(harness.bucket.values.has(objectKeys.translation), true);

  result = await purgeExpiredPrivateTranslations(harness.env, 1_001);
  assert.deepEqual(result, {
    privateTranslationsPurged: 1,
    privateTranslationObjectsDeleted: 3,
  });
  assert.equal(harness.database.tombstones.has(jobId), false);
  assert.equal(harness.bucket.values.has(objectKeys.base), false);
  assert.equal(harness.bucket.values.has(objectKeys.request), false);
  assert.equal(harness.bucket.values.has(objectKeys.translation), false);
});
