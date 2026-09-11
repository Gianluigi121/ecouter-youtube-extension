const test = require('node:test');
const assert = require('node:assert/strict');

const acousticCore = require('../packages/acoustic-core');
const studyCore = require('../packages/study-core');
const fixture = require('./acoustic-authorized-dictation.fixture.json');

function buildSourceWords() {
  return fixture.segment.words.map((word, index) => ({
    id: `w${index}`,
    text: word.word,
    start: word.start,
    end: word.end,
    confidence: word.timingSource === 'audio-asr-exact' ? 0.98 : 0.94,
    provenance: [word.timingSource, fixture.derivedFrom.wordAlignment],
    stable: true,
    sentenceId: 'sentence-0',
  }));
}

function buildTargetTokens() {
  return fixture.segment.englishPhrases
    .slice()
    .sort((left, right) => left.targetWordIndex - right.targetWordIndex)
    .map((phrase) => ({
      id: `t${phrase.targetWordIndex}`,
      text: phrase.phrase,
      sentenceId: 'sentence-0',
    }));
}

function buildFixtureLinks(sourceWords) {
  const grouped = new Map();
  fixture.segment.englishPhrases.forEach((phrase) => {
    const source = sourceWords
      .slice(phrase.sourceWordStart, phrase.sourceWordEnd)
      .map((word) => word.id);
    const key = source.join('|');
    if (!grouped.has(key)) grouped.set(key, { source, target: [] });
    grouped.get(key).target.push(`t${phrase.targetWordIndex}`);
  });
  return [...grouped.values()].map((link, index) => ({
    id: `fixture-link-${index}`,
    ...link,
    confidence: 0.95,
  }));
}

test('authorized dictation fixture builds authentic acoustic and bilingual maps end to end', () => {
  const sourceWords = buildSourceWords();
  const originalIntervals = fixture.segment.words.map(({ start, end }) => [start, end]);

  const alignment = acousticCore.validateWordAlignment(sourceWords, {
    expectedTokenCount: fixture.segment.words.length,
  });
  assert.equal(alignment.valid, true, alignment.errors.join(' '));
  assert.equal(alignment.status, 'verified');

  const paragraphResult = acousticCore.buildSentenceCompleteParagraphs(sourceWords, {
    language: fixture.sourceLanguage,
  });
  assert.equal(paragraphResult.mutableTail.length, 0);
  assert.equal(paragraphResult.paragraphs.length, 1);
  assert.equal(paragraphResult.paragraphs[0].complete, true);
  assert.equal(paragraphResult.paragraphs[0].wordStart, 0);
  assert.equal(paragraphResult.paragraphs[0].wordEnd, sourceWords.length);
  assert.equal(paragraphResult.paragraphs[0].text, fixture.segment.french);
  assert.match(paragraphResult.paragraphs[0].text, /[.!?]”?$/u);

  const acousticMap = acousticCore.buildAcousticMap({
    identity: fixture.identity,
    sourceLanguage: fixture.sourceLanguage,
    languageConfidence: 0.99,
    status: 'verified',
    revision: 1,
    complete: true,
    versions: {
      asrVersion: 'faster-whisper-base',
      alignerVersion: fixture.derivedFrom.alignmentAlgorithm,
    },
    words: sourceWords,
  });
  const acousticValidation = acousticCore.validateAcousticMap(acousticMap);
  assert.equal(acousticValidation.valid, true, acousticValidation.errors.join(' '));
  assert.equal(acousticMap.status, 'verified');
  assert.deepEqual(
    acousticMap.words.map(({ start, end }) => [start, end]),
    originalIntervals,
    'the canonical map must retain the measured local-audio intervals exactly',
  );
  assert.ok(acousticMap.paragraphs.every((paragraph) => paragraph.complete));

  const targetTokens = buildTargetTokens();
  const links = buildFixtureLinks(acousticMap.words);
  assert.deepEqual(
    links.find((link) => link.source.join('|') === 'w1').target,
    ['t1', 't2'],
    'the checked-in semantic mapping must retain its one-to-many source link',
  );

  const bilingualMap = acousticCore.buildBilingualAlignmentMap({
    acousticMap,
    targetLanguage: fixture.targetLanguage,
    translationModelVersion: 'authorized-library-translation-v1',
    alignmentModelVersion: fixture.derivedFrom.englishMapping,
    revision: 1,
    complete: true,
    targetTokens,
    links,
  });
  const bilingualValidation = acousticCore.validateBilingualAlignmentMap(bilingualMap, { acousticMap });
  assert.equal(bilingualValidation.valid, true, bilingualValidation.errors.join(' '));
  assert.deepEqual(
    bilingualMap.links.map((link) => link.id),
    links.map((link) => link.id),
    'target timing projection must not replace the auditable semantic span links',
  );
  assert.deepEqual(
    bilingualMap.links.find((link) => link.source.join('|') === 'w1').target,
    ['t1', 't2'],
  );

  fixture.segment.englishPhrases.forEach((phrase) => {
    const linkedSource = acousticMap.words.slice(phrase.sourceWordStart, phrase.sourceWordEnd);
    const projected = bilingualMap.targetTokens[phrase.targetWordIndex];
    assert.equal(projected.timing, 'linked');
    assert.deepEqual(projected.sourceIds, linkedSource.map((word) => word.id));
  });
  links.forEach((link) => {
    const linkedSource = link.source.map((sourceId) => (
      acousticMap.words.find((word) => word.id === sourceId)
    ));
    const projectedTargets = link.target.map((targetId) => (
      bilingualMap.targetTokens.find((word) => word.id === targetId)
    ));
    const sourceStart = Math.min(...linkedSource.map((word) => word.start));
    const sourceEnd = Math.max(...linkedSource.map((word) => word.end));
    assert.equal(projectedTargets[0].start, sourceStart);
    assert.equal(projectedTargets.at(-1).end, sourceEnd);
    projectedTargets.slice(1).forEach((word, index) => {
      assert.equal(projectedTargets[index].end, word.start);
    });
  });

  acousticMap.words.forEach((word, index) => {
    const midpoint = (word.start + word.end) / 2;
    assert.deepEqual(studyCore.findActiveIndices(acousticMap.words, midpoint), [index]);
  });
  bilingualMap.targetTokens.forEach((word) => {
    const midpoint = (word.start + word.end) / 2;
    assert.equal(
      studyCore.findActiveIndices(bilingualMap.targetTokens, midpoint).length,
      1,
      `target playback at ${midpoint} must activate exactly one word`,
    );
  });
});
