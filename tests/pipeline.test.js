const test = require('node:test');
const assert = require('node:assert/strict');

const { StudyPipeline, createMemoryRepository } = require('../packages/study-pipeline');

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
