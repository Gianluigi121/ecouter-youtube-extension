const test = require('node:test');
const assert = require('node:assert/strict');

const { StudyPipeline, createMemoryRepository } = require('../packages/study-pipeline');
const core = require('../core.js');

test('reuses a fingerprinted translation map across pipeline runs', async () => {
  const localRepository = createMemoryRepository();
  const pipeline = new StudyPipeline({ localRepository });
  const request = {
    provider: 'youtube',
    mediaId: 'video-1',
    trackId: '.fr',
    sourceLanguage: 'fr',
    targetLanguage: 'en',
    cues: [
      { start: 0, end: 2, source: 'Bonjour à tous.' },
      { start: 2, end: 4, source: 'Bienvenue ici.' },
    ],
    allowRemote: false,
  };
  const first = await pipeline.prepare(request);
  const translated = await pipeline.saveTranslations(
    first,
    first.paragraphs.map(() => 'Hello and welcome.'),
  );
  const second = await pipeline.prepare(request);

  assert.equal(second.translationMapId, translated.translationMap.id);
  assert.equal(second.translationSource, 'local-cache');
  assert.equal(second.paragraphs[0].target, 'Hello and welcome.');
});

test('uses an online map only after the local cache misses', async () => {
  let remoteLookups = 0;
  const remoteRepository = {
    async getTranslation() {
      remoteLookups += 1;
      return null;
    },
  };
  const pipeline = new StudyPipeline({
    localRepository: createMemoryRepository(),
    remoteRepository,
  });
  await pipeline.prepare({
    provider: 'youtube',
    mediaId: 'video-2',
    sourceLanguage: 'de',
    targetLanguage: 'en',
    cues: [{ start: 0, end: 3, source: 'Guten Morgen zusammen.' }],
  });
  assert.equal(remoteLookups, 1);
});

test('keeps native target-track fragment timing through the translation cache layer', async () => {
  const pipeline = new StudyPipeline({ localRepository: createMemoryRepository() });
  const study = await pipeline.prepare({
    provider: 'youtube',
    mediaId: 'video-3',
    trackId: '.fr',
    sourceLanguage: 'fr',
    targetLanguage: 'en',
    cues: [{
      start: 1,
      end: 4,
      source: 'Bonjour mes amis',
      target: 'Hello my friends',
      words: [
        { word: 'Bonjour', start: 1, end: 2 },
        { word: 'mes', start: 2, end: 4 },
        { word: 'amis', start: 2, end: 4 },
      ],
      targetWords: [
        { word: 'Hello', start: 1, end: 2 },
        { word: 'my', start: 2, end: 4 },
        { word: 'friends', start: 2, end: 4 },
      ],
    }],
    translationSource: 'youtube-caption-track',
  });

  assert.deepEqual(study.paragraphs[0].targetWords, [
    { word: 'Hello', start: 1, end: 2 },
    { word: 'my', start: 2, end: 4 },
    { word: 'friends', start: 2, end: 4 },
  ]);
  assert.equal(core.findActiveIndices(study.paragraphs[0].targetWords, 2.5).length, 1);
});

test('preserves a partial target track without caching blanks as a complete translation', async () => {
  let writes = 0;
  const pipeline = new StudyPipeline({
    localRepository: {
      async getTranslation() { return null; },
      async putTranslation() { writes += 1; },
    },
  });
  const study = await pipeline.prepare({
    provider: 'youtube',
    mediaId: 'partial-target-video',
    trackId: '.fr',
    sourceLanguage: 'fr',
    targetLanguage: 'en',
    allowRemote: false,
    translationSource: 'youtube-caption-track',
    cues: [
      { start: 0, end: 2, source: 'Bonjour tout le monde.', target: 'Hello everyone.' },
      { start: 2, end: 4, source: 'Cette phrase reste à traduire.' },
    ],
    paragraphOptions: { targetWords: 2, maxWords: 5, hardMaxWords: 12 },
  });

  assert.equal(study.translationMap, null);
  assert.equal(study.translationSource, 'youtube-caption-track');
  assert.equal(study.paragraphs.some((paragraph) => paragraph.target), true);
  assert.equal(study.paragraphs.some((paragraph) => !paragraph.target), true);
  assert.equal(writes, 0);
});

test('rebuilds cached translations on variable-rate source word anchors', async () => {
  const pipeline = new StudyPipeline({ localRepository: createMemoryRepository() });
  const first = await pipeline.prepare({
    provider: 'youtube',
    mediaId: 'variable-rate-video',
    trackId: 'a.fr',
    sourceLanguage: 'fr',
    targetLanguage: 'en',
    cues: [{
      start: 0,
      end: 3,
      source: 'Il parle très vite.',
      words: [
        { word: 'Il', start: 0, end: 0.2 },
        { word: 'parle', start: 0.25, end: 0.7 },
        { word: 'très', start: 2.2, end: 2.55 },
        { word: 'vite.', start: 2.58, end: 3 },
      ],
    }],
  });
  const saved = await pipeline.saveTranslations(first, ['He speaks very quickly.']);
  const targetWords = saved.paragraphs[0].targetWords;

  assert.deepEqual(targetWords.map(({ start, end }) => [start, end]), [
    [0, 0.2],
    [0.25, 0.7],
    [2.2, 2.55],
    [2.58, 3],
  ]);
  assert.equal(core.findActiveIndices(targetWords, 1.4).length, 0);
});

test('sends canonical cues and accepts only the exact layout-bound remote map', async () => {
  let generationPayload = null;
  const remoteRepository = {
    async requestTranslation(payload) {
      generationPayload = payload;
      return {
        status: 'ready',
        translationMap: await core.createTranslationMap(
          payload.baseMap.id,
          payload.targetLanguage,
          ['Hello world.'],
          { modelVersion: payload.translationModelVersion },
        ),
      };
    },
  };
  const pipeline = new StudyPipeline({
    localRepository: createMemoryRepository(),
    remoteRepository,
  });
  const study = await pipeline.prepare({
    provider: 'youtube',
    mediaId: 'canonical-video',
    trackId: 'youtube:original:fr',
    sourceLanguage: 'fr',
    targetLanguage: 'en',
    cues: [{ start: 0.0004, end: 2.0004, source: '  Bonjour   monde. ' }],
    allowRemote: false,
  });
  const response = await pipeline.requestRemoteTranslation(study);

  assert.deepEqual(generationPayload.canonicalCues, [
    { start: 0, end: 2, source: 'Bonjour monde.' },
  ]);
  assert.equal(response.study.paragraphs[0].target, 'Hello world.');
});

test('rejects a cached translation map whose paragraph identity does not match', async () => {
  const remoteRepository = {
    async getTranslation(identity) {
      return {
        schemaVersion: 1,
        modelVersion: 'translator-api-v1',
        id: identity.translationMapId,
        baseMapId: identity.baseMapId,
        targetLanguage: 'en',
        paragraphs: [{ paragraphId: 'forged-layout:0', text: 'Poisoned.' }],
      };
    },
  };
  const pipeline = new StudyPipeline({
    localRepository: createMemoryRepository(),
    remoteRepository,
  });
  const study = await pipeline.prepare({
    provider: 'youtube',
    mediaId: 'poison-test',
    trackId: '.fr',
    sourceLanguage: 'fr',
    targetLanguage: 'en',
    cues: [{ start: 0, end: 2, source: 'Bonjour.' }],
  });

  assert.equal(study.translationMap, null);
  assert.equal(study.paragraphs[0].target, '');
});
