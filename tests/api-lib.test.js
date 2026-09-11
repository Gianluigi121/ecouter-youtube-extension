const test = require('node:test');
const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');

globalThis.crypto ||= webcrypto;

async function validGenerationPayload(mediaId = 'video-1') {
  const {
    baseMapIdFor,
    captionFingerprintFor,
    translationMapIdFor,
  } = await import('../services/study-map-api/src/lib.js');
  const canonicalCues = [{ start: 0, end: 2, source: 'Bonjour à tous.' }];
  const fingerprint = await captionFingerprintFor(canonicalCues);
  const baseMap = {
    schemaVersion: 2,
    mappingVersion: 'paragraph-v6',
    id: '',
    fingerprint,
    provider: 'youtube',
    mediaId,
    trackId: '.fr',
    sourceLanguage: 'fr',
    cueCount: 1,
    tokenCount: 3,
    paragraphs: [{ start: 0, end: 2, words: [[0, 0.7], [0.7, 1.2], [1.2, 2]] }],
  };
  baseMap.id = await baseMapIdFor(baseMap, fingerprint);
  const translationMapId = await translationMapIdFor(baseMap.id, 'en', 'provider-v1');
  return {
    canonicalCues,
    translationMapId,
    targetLanguage: 'en',
    translationModelVersion: 'provider-v1',
    baseMap,
    paragraphs: [{ paragraphId: `${baseMap.id}:0`, source: 'Bonjour à tous.' }],
  };
}

test('validates and strips online generation payloads', async () => {
  const { validateGenerationRequest } = await import('../services/study-map-api/src/lib.js');
  const payload = await validGenerationPayload();
  const job = await validateGenerationRequest(payload);

  assert.equal(job.baseMap.paragraphs[0].source, undefined);
  assert.equal(job.paragraphs[0].source, 'Bonjour à tous.');
  assert.equal(job.paragraphs[0].paragraphId, `${payload.baseMap.id}:0`);
});

test('rejects a transcript whose paragraph count does not match its timing map', async () => {
  const { validateGenerationRequest } = await import('../services/study-map-api/src/lib.js');
  const payload = await validGenerationPayload();
  payload.paragraphs = [];
  await assert.rejects(validateGenerationRequest(payload), /must match/u);
});

test('serves health and preflight responses without storage bindings', async () => {
  const { handleFetch } = await import('../services/study-map-api/src/index.js');
  const health = await handleFetch(new Request('https://example.test/health'), {});
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, service: 'ecouter-study-map-api' });

  const preflight = await handleFetch(new Request('https://example.test/v1/study-maps/lookup', {
    method: 'OPTIONS',
  }), {});
  assert.equal(preflight.status, 204);
  assert.equal(await preflight.text(), '');
});

test('deduplicates generation through a compact queue job', async () => {
  const { handleFetch } = await import('../services/study-map-api/src/index.js');
  const payload = await validGenerationPayload('video-3');
  let queued = null;
  const storedObjects = new Map();
  const env = {
    AUTH_REQUIRED: 'false',
    PUBLIC_MEDIA_ALLOWLIST: 'youtube:video-3',
    TRANSLATION_MODEL_VERSION: 'provider-v1',
    STUDY_MAPS: {
      async get() { return null; },
      async put(key, value) { storedObjects.set(key, JSON.parse(value)); },
      async delete() {},
    },
    DB: {
      prepare() {
        return {
          bind() {
            return {
              async first() { return null; },
              async run() { return { success: true, meta: { changes: 1 } }; },
            };
          },
        };
      },
    },
    TRANSLATION_JOBS: {
      async send(value) { queued = value; },
    },
  };
  const response = await handleFetch(new Request('https://example.test/v1/study-maps/generate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }), env);

  assert.equal(response.status, 202);
  assert.deepEqual(storedObjects.get(`base/${payload.baseMap.id}.json`), payload.baseMap);
  assert.equal(storedObjects.get(`translation-jobs/${payload.translationMapId}/request.json`).paragraphs[0].source, 'Bonjour à tous.');
  assert.deepEqual(queued, {
    jobId: payload.translationMapId,
    accessScope: 'shared_public',
  });
});
