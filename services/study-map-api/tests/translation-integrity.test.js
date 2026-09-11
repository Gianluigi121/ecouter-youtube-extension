import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import test from 'node:test';

import { handleFetch, handleQueue } from '../src/index.js';
import {
  baseMapIdFor,
  captionFingerprintFor,
  translationMapIdFor,
  validateGenerationRequest,
} from '../src/lib.js';

globalThis.crypto ||= webcrypto;

async function validGenerationPayload() {
  const canonicalCues = [{ start: 0, end: 2, source: 'Bonjour le monde.' }];
  const fingerprint = await captionFingerprintFor(canonicalCues);
  const baseMap = {
    schemaVersion: 2,
    mappingVersion: 'paragraph-v6',
    id: '',
    fingerprint,
    provider: 'youtube',
    mediaId: 'video-1',
    trackId: '.fr',
    sourceLanguage: 'fr',
    cueCount: 1,
    tokenCount: 3,
    paragraphs: [{
      start: 0,
      end: 2,
      words: [[0, 0.6], [0.6, 1.1], [1.1, 2]],
    }],
  };
  baseMap.id = await baseMapIdFor(baseMap, fingerprint);
  const translationMapId = await translationMapIdFor(baseMap.id, 'en', 'provider-v1');
  return {
    canonicalCues,
    baseMap,
    translationMapId,
    targetLanguage: 'en',
    translationModelVersion: 'provider-v1',
    media: { provider: 'youtube', mediaId: 'video-1', title: 'Test' },
    paragraphs: [{ paragraphId: `${baseMap.id}:0`, source: 'Bonjour le monde.' }],
  };
}

function generationEnv({
  objects = new Map(),
  job = null,
  publicMediaAllowlist = 'youtube:video-1',
  queueError = null,
} = {}) {
  const storedObjects = new Map(objects);
  const state = { gets: [], puts: [], queued: [], runs: 0, sql: [], storedObjects };
  return {
    state,
    env: {
      TRANSLATION_MODEL_VERSION: 'provider-v1',
      AUTH_REQUIRED: 'false',
      PUBLIC_MEDIA_ALLOWLIST: publicMediaAllowlist,
      STUDY_MAPS: {
        async get(key) {
          state.gets.push(key);
          const object = storedObjects.get(key);
          return object === undefined ? null : { json: async () => structuredClone(object) };
        },
        async put(key, value) {
          const parsed = JSON.parse(value);
          state.puts.push({ key, value: parsed });
          storedObjects.set(key, parsed);
        },
      },
      DB: {
        prepare(sql) {
          state.sql.push(sql);
          return {
            bind() {
              return {
                async first() { return job ? structuredClone(job) : null; },
                async run() { state.runs += 1; return { meta: { changes: 1 } }; },
              };
            },
          };
        },
      },
      TRANSLATION_JOBS: {
        async send(value) {
          state.queued.push(structuredClone(value));
          if (queueError) throw queueError;
        },
      },
    },
  };
}

test('generation recomputes caption, BaseMap, and TranslationMap identities', async () => {
  const valid = await validGenerationPayload();
  const job = await validateGenerationRequest(valid, { expectedModelVersion: 'provider-v1' });
  assert.equal(job.baseMap.id, valid.baseMap.id);
  assert.equal(job.translationMapId, valid.translationMapId);

  const forgedFingerprint = structuredClone(valid);
  forgedFingerprint.baseMap.fingerprint = 'a'.repeat(64);
  await assert.rejects(
    validateGenerationRequest(forgedFingerprint),
    /fingerprint does not match/u,
  );

  const forgedBaseId = structuredClone(valid);
  forgedBaseId.baseMap.id = 'b'.repeat(64);
  forgedBaseId.paragraphs[0].paragraphId = `${forgedBaseId.baseMap.id}:0`;
  await assert.rejects(validateGenerationRequest(forgedBaseId), /BaseMap id does not match/u);

  const forgedTranslationId = structuredClone(valid);
  forgedTranslationId.translationMapId = 'c'.repeat(64);
  await assert.rejects(validateGenerationRequest(forgedTranslationId), /TranslationMap id does not match/u);

  const forgedSource = structuredClone(valid);
  forgedSource.paragraphs[0].source = 'Inject different source text.';
  await assert.rejects(validateGenerationRequest(forgedSource), /does not match canonicalCues/u);

  const forgedLayout = structuredClone(valid);
  forgedLayout.baseMap.paragraphs[0].words[0] = [0, 1.8];
  await assert.rejects(validateGenerationRequest(forgedLayout), /BaseMap id does not match/u);
});

test('caption and layout-bound map identities match a fixed extension contract vector', async () => {
  const canonicalCues = [
    { start: 1.23449, end: 2.34551, source: '  Salut&nbsp; à <b>tous</b>  ' },
    { start: 2.5, end: 4.001, source: 'Ça va ?' },
  ];
  const fingerprint = await captionFingerprintFor(canonicalCues);
  assert.equal(fingerprint, 'aac2de2cd24910fa99f64a1133c2bbec54de8e3928b9b025964aeacf87d9a959');
  const baseMapId = await baseMapIdFor({
    mappingVersion: 'paragraph-v6',
    provider: 'youtube',
    mediaId: 'goldenVideo',
    trackId: '.fr',
    sourceLanguage: 'fr_FR',
    cueCount: 2,
    tokenCount: 6,
    paragraphs: [{
      start: 1.23449,
      end: 4.0014,
      words: [[1.23449, 1.7], [1.7, 2.1], [2.1, 2.34551], [2.5, 3], [3, 3.4], [3.4, 4.0014]],
    }],
  }, fingerprint);
  assert.equal(baseMapId, 'ebd24e2cbca86453d85283c28bd199fde308042ce40d88f078d1cd4b2d431760');
  assert.equal(
    await translationMapIdFor(baseMapId, 'EN_us', 'provider-v1'),
    'efce0d025d0393b9891558aa8763cfbe444aa432b348b4913e5cbea2198618f7',
  );
});

test('generation rejects a forged request before storage, D1, or queue mutation', async () => {
  const payload = await validGenerationPayload();
  payload.baseMap.fingerprint = 'd'.repeat(64);
  const { env, state } = generationEnv();
  const response = await handleFetch(new Request('https://api.test/v1/study-maps/generate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }), env);
  assert.equal(response.status, 400);
  assert.equal(state.puts.length, 0);
  assert.equal(state.runs, 0);
  assert.equal(state.queued.length, 0);
});

test('lookup refuses a cached TranslationMap with a poisoned binding', async () => {
  const payload = await validGenerationPayload();
  const poisoned = {
    schemaVersion: 1,
    modelVersion: 'provider-v1',
    id: payload.translationMapId,
    baseMapId: 'e'.repeat(64),
    targetLanguage: 'en',
    paragraphs: [],
  };
  const { env } = generationEnv({ objects: new Map([
    [`base/${payload.baseMap.id}.json`, payload.baseMap],
    [`translations/${payload.translationMapId}.json`, poisoned],
  ]) });
  const response = await handleFetch(new Request('https://api.test/v1/study-maps/lookup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      translationMapId: payload.translationMapId,
      baseMapId: payload.baseMap.id,
      targetLanguage: 'en',
      translationModelVersion: 'provider-v1',
    }),
  }), env);
  const body = await response.json();
  assert.equal(response.status, 502);
  assert.equal(body.status, 'invalid');
  assert.equal(body.translationMap, undefined);
});

test('job status validates the cached map against its D1 job binding', async () => {
  const payload = await validGenerationPayload();
  const poisoned = {
    schemaVersion: 1,
    modelVersion: 'different-model',
    id: payload.translationMapId,
    baseMapId: payload.baseMap.id,
    targetLanguage: 'en',
    paragraphs: [],
  };
  const { env } = generationEnv({
    objects: new Map([
      [`base/${payload.baseMap.id}.json`, payload.baseMap],
      [`translations/${payload.translationMapId}.json`, poisoned],
    ]),
    job: {
      status: 'ready',
      error: null,
      updatedAt: 1,
      baseMapId: payload.baseMap.id,
      targetLanguage: 'en',
      modelVersion: 'provider-v1',
    },
  });
  const response = await handleFetch(
    new Request(`https://api.test/v1/jobs/${payload.translationMapId}`),
    env,
  );
  const body = await response.json();
  assert.equal(response.status, 502);
  assert.equal(body.status, 'invalid');
  assert.equal(body.translationMap, undefined);
});

test('a fully canonical generation request stores and queues only recomputed identities', async () => {
  const payload = await validGenerationPayload();
  const { env, state } = generationEnv();
  const response = await handleFetch(new Request('https://api.test/v1/study-maps/generate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }), env);
  assert.equal(response.status, 202);
  assert.equal(state.puts[0].key, `base/${payload.baseMap.id}.json`);
  assert.equal(state.puts[0].value.id, payload.baseMap.id);
  assert.equal(state.puts[1].key, `translation-jobs/${payload.translationMapId}/request.json`);
  assert.equal(state.puts[1].value.translationMapId, payload.translationMapId);
  assert.equal(state.puts[1].value.baseMap.id, payload.baseMap.id);
  assert.deepEqual(state.queued[0], {
    jobId: payload.translationMapId,
    accessScope: 'shared_public',
  });
});

test('shared generation and deterministic reads deny non-allowlisted media without mutation or disclosure', async () => {
  const payload = await validGenerationPayload();
  payload.media = {
    provider: 'youtube',
    mediaId: 'allowlisted-looking-id',
    visibility: 'public',
    namespace: 'public',
  };
  const denied = generationEnv({ publicMediaAllowlist: '' });
  let response = await handleFetch(new Request('https://api.test/v1/study-maps/generate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }), denied.env);
  assert.equal(response.status, 403);
  assert.equal(denied.state.puts.length, 0);
  assert.equal(denied.state.runs, 0);
  assert.equal(denied.state.queued.length, 0);

  const translationMap = {
    schemaVersion: 1,
    modelVersion: 'provider-v1',
    id: payload.translationMapId,
    baseMapId: payload.baseMap.id,
    targetLanguage: 'en',
    paragraphs: [{ paragraphId: `${payload.baseMap.id}:0`, text: 'Hello world.' }],
  };
  const privateCache = generationEnv({
    publicMediaAllowlist: 'youtube:video-10',
    objects: new Map([
      [`base/${payload.baseMap.id}.json`, payload.baseMap],
      [`translations/${payload.translationMapId}.json`, translationMap],
    ]),
  });
  response = await handleFetch(new Request('https://api.test/v1/study-maps/lookup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      baseMapId: payload.baseMap.id,
      translationMapId: payload.translationMapId,
      targetLanguage: 'en',
    }),
  }), privateCache.env);
  const body = await response.json();
  assert.equal(response.status, 404);
  assert.deepEqual(body, { status: 'missing' });
  assert.equal(privateCache.state.gets.includes(`translations/${payload.translationMapId}.json`), false);
});

test('lookup rejects a noncanonical requested TranslationMap id before reading storage', async () => {
  const payload = await validGenerationPayload();
  const { env, state } = generationEnv();
  const response = await handleFetch(new Request('https://api.test/v1/study-maps/lookup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      baseMapId: payload.baseMap.id,
      translationMapId: 'f'.repeat(64),
      targetLanguage: 'en',
    }),
  }), env);
  assert.equal(response.status, 400);
  assert.equal(state.gets.length, 0);
});

test('queue dispatch failure marks the job retryable instead of leaving it queued forever', async () => {
  const payload = await validGenerationPayload();
  const { env, state } = generationEnv({ queueError: new Error('queue unavailable') });
  const response = await handleFetch(new Request('https://api.test/v1/study-maps/generate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }), env);
  const body = await response.json();
  assert.equal(response.status, 503);
  assert.equal(body.error, 'queue_dispatch_failed');
  assert.equal(body.retryable, true);
  assert.ok(state.sql.some((sql) => /SET error = 'queue_dispatch_failed'/su.test(sql)));
});

test('a repeated generation request redispatches a durable queued outbox after send failure', async () => {
  const payload = await validGenerationPayload();
  const existingJob = {
    id: payload.translationMapId,
    translationMapId: payload.translationMapId,
    baseMapId: payload.baseMap.id,
    targetLanguage: 'en',
    modelVersion: 'provider-v1',
    status: 'queued',
    error: 'queue_dispatch_failed',
    updatedAt: Math.floor(Date.now() / 1000),
    accessScope: 'shared_public',
    principalHash: null,
  };
  const { env, state } = generationEnv({
    job: existingJob,
    objects: new Map([[`base/${payload.baseMap.id}.json`, payload.baseMap]]),
  });
  const response = await handleFetch(new Request('https://api.test/v1/study-maps/generate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }), env);

  assert.equal(response.status, 202);
  assert.deepEqual(state.queued, [{
    jobId: payload.translationMapId,
    accessScope: 'shared_public',
  }]);
  assert.ok(state.sql.some((sql) => /SET error = NULL/su.test(sql)));
});

test('queue crash redelivery can reclaim before the configured retry budget is exhausted', async () => {
  const payload = await validGenerationPayload();
  const sql = [];
  let retried = null;
  const env = {
    TRANSLATION_MODEL_VERSION: 'provider-v1',
    PUBLIC_MEDIA_ALLOWLIST: 'youtube:video-1',
    STUDY_MAPS: {
      async get(key) {
        if (key === `base/${payload.baseMap.id}.json`) {
          return { json: async () => structuredClone(payload.baseMap) };
        }
        return null;
      },
    },
    DB: {
      prepare(statement) {
        sql.push(statement);
        return {
          bind() {
            return {
              async first() {
                if (!/FROM translation_jobs WHERE id/u.test(statement)) return null;
                return {
                  id: payload.translationMapId,
                  translationMapId: payload.translationMapId,
                  baseMapId: payload.baseMap.id,
                  targetLanguage: 'en',
                  modelVersion: 'provider-v1',
                  status: 'running',
                  accessScope: 'shared_public',
                };
              },
              async run() { return { meta: { changes: 0 } }; },
            };
          },
        };
      },
    },
  };
  const message = {
    attempts: 2,
    body: {
      baseMap: { id: payload.baseMap.id, sourceLanguage: 'fr' },
      translationMapId: payload.translationMapId,
      targetLanguage: 'en',
      translationModelVersion: 'provider-v1',
      paragraphs: payload.paragraphs,
    },
    retry(options) { retried = options; },
    ack() { assert.fail('a still-leased crash recovery should retry'); },
  };
  await handleQueue({ messages: [message] }, env);
  assert.deepEqual(retried, { delaySeconds: 15 });
  assert.ok(sql.some((statement) => /lease_until < unixepoch\(\)/u.test(statement)));
});
