const test = require('node:test');
const assert = require('node:assert/strict');

test('validates and strips online generation payloads', async () => {
  const { validateGenerationRequest } = await import('../services/study-map-api/src/lib.js');
  const id = 'a'.repeat(64);
  const fingerprint = 'b'.repeat(64);
  const job = validateGenerationRequest({
    translationMapId: id,
    targetLanguage: 'en',
    translationModelVersion: 'provider-v1',
    baseMap: {
      id,
      fingerprint,
      provider: 'youtube',
      mediaId: 'video-1',
      sourceLanguage: 'fr',
      paragraphs: [{ start: 0, end: 2, words: [[0, 1], [1, 2]] }],
    },
    paragraphs: [{ source: 'Bonjour à tous.', start: 0, end: 2 }],
  });

  assert.equal(job.baseMap.paragraphs[0].source, undefined);
  assert.equal(job.paragraphs[0].source, 'Bonjour à tous.');
  assert.equal(job.paragraphs[0].paragraphId, `${id}:0`);
});

test('rejects a transcript whose paragraph count does not match its timing map', async () => {
  const { validateGenerationRequest } = await import('../services/study-map-api/src/lib.js');
  const id = 'c'.repeat(64);
  assert.throws(() => validateGenerationRequest({
    translationMapId: id,
    targetLanguage: 'en',
    baseMap: {
      id,
      fingerprint: 'd'.repeat(64),
      paragraphs: [{ start: 0, end: 1, words: [[0, 1]] }],
    },
    paragraphs: [],
  }), /must match/u);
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
  const mapId = 'e'.repeat(64);
  let queued = null;
  let storedBase = null;
  const env = {
    STUDY_MAPS: {
      async get() { return null; },
      async put(key, value) { storedBase = { key, value: JSON.parse(value) }; },
    },
    DB: {
      prepare() {
        return {
          bind() {
            return {
              async first() { return null; },
              async run() { return { success: true }; },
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
    body: JSON.stringify({
      translationMapId: mapId,
      targetLanguage: 'en',
      baseMap: {
        id: mapId,
        fingerprint: 'f'.repeat(64),
        provider: 'youtube',
        mediaId: 'video-3',
        sourceLanguage: 'fr',
        paragraphs: [{ start: 0, end: 2, words: [[0, 1], [1, 2]] }],
      },
      paragraphs: [{ source: 'Bonjour le monde.' }],
    }),
  }), env);

  assert.equal(response.status, 202);
  assert.equal(storedBase.key, `base/${mapId}.json`);
  assert.equal(queued.baseMap.paragraphs, undefined);
  assert.equal(queued.paragraphs[0].source, 'Bonjour le monde.');
});
