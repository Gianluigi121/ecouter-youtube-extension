const test = require('node:test');
const assert = require('node:assert/strict');

const core = require('../core');
const acousticCore = require('../packages/acoustic-core');
const { AcousticTranscriptReducer } = require('../packages/acoustic-client');

function median(values) {
  const sorted = values.slice().sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

function buildVariableRateFixture() {
  const vocabulary = [
    'bonjour', 'aujourd’hui', 'nous', 'allons', 'découvrir', 'un', 'petit', 'village',
    'français', 'avec', 'ses', 'maisons', 'anciennes', 'et', 'ses', 'jardins', 'calmes',
  ];
  const words = [];
  let cursor = 0.4;
  for (let index = 0; index < 72; index += 1) {
    const base = vocabulary[index % vocabulary.length];
    const sentenceEnd = index % 12 === 11;
    const text = sentenceEnd ? `${base}.` : base;
    const duration = 0.11 + ((index * 37) % 31) / 100;
    if (index % 9 === 0) cursor += 0.28;
    if (index % 12 === 0 && index) cursor += 0.62;
    words.push({
      id: `truth-${index}`,
      text,
      word: text,
      start: cursor,
      end: cursor + duration,
      confidence: 0.97,
      provenance: ['deepgram:nova-3', 'qwen-aligner:0.6b'],
    });
    cursor += duration + 0.045 + ((index * 13) % 7) / 100;
  }
  const captionWords = words.map((word, index) => {
    const drift = 1.15 + word.start * 0.035 + Math.sin(index / 4) * 0.21;
    return {
      word: word.text,
      start: word.start + drift,
      end: word.end + drift,
    };
  });
  return { words, captionWords };
}

test('stress: audio evidence corrects nonlinear drift without multi-word highlighting', () => {
  const fixture = buildVariableRateFixture();
  const session = {
    sessionId: 'stress-session',
    videoId: 'random-french-vlog',
    audioTrackId: 'youtube:active',
    epochId: 5,
  };
  const reducer = new AcousticTranscriptReducer({ acousticCore, sourceLanguage: 'fr' });
  reducer.startSession(session);
  reducer.setCaptions([{
    start: fixture.captionWords[0].start,
    end: fixture.captionWords.at(-1).end,
    source: fixture.captionWords.map((word) => word.word).join(' '),
    target: '',
    words: fixture.captionWords,
  }], 'fr');

  let sequence = 0;
  for (let offset = 0; offset < fixture.words.length; offset += 15) {
    const words = fixture.words.slice(offset, offset + 15);
    const result = reducer.ingest({
      ...session,
      sequence,
      revision: sequence + 1,
      quality: 'verified',
      sourceLanguage: 'fr',
      languageConfidence: 0.99,
      words,
    });
    assert.equal(result.accepted, true);
    assert.ok(result.reconciliation.matched >= words.length - 1);
    sequence += 1;
  }

  const [rendered] = reducer.renderableSegments();
  const beforeErrors = fixture.captionWords.map((word, index) => (
    Math.abs(word.start - fixture.words[index].start)
  ));
  const afterErrors = rendered.words.map((word, index) => (
    Math.abs(word.start - fixture.words[index].start)
  ));
  assert.ok(median(beforeErrors) > 1);
  assert.ok(median(afterErrors) < 0.03);
  assert.equal(reducer.snapshot().status, 'verified');

  for (let time = 0; time <= fixture.words.at(-1).end; time += 0.025) {
    assert.ok(core.findActiveIndices(rendered.words, time).length <= 1, `multiple source words at ${time}`);
  }
});

test('stress: complete sentences form paragraphs and target links stay word-granular', () => {
  const { words } = buildVariableRateFixture();
  const paragraphResult = acousticCore.buildSentenceCompleteParagraphs(words, {
    language: 'fr',
    targetWords: 24,
    minimumWords: 12,
    maximumWords: 36,
    targetDuration: 12,
    maximumDuration: 24,
  });
  assert.equal(paragraphResult.mutableTail.length, 0);
  assert.ok(paragraphResult.paragraphs.length >= 2);
  assert.ok(paragraphResult.paragraphs.every((paragraph) => paragraph.complete));
  assert.ok(paragraphResult.paragraphs.every((paragraph) => /\.$/u.test(paragraph.text)));

  const target = words.map((word, index) => ({ id: `target-${index}`, text: `word-${index}` }));
  const links = words.map((word, index) => ({
    id: `link-${index}`,
    source: [word.id],
    target: [`target-${index}`],
    confidence: 0.95,
  }));
  const projected = acousticCore.projectTargetIntervals(words, target, links);
  assert.equal(projected.length, words.length);
  projected.forEach((word, index) => {
    assert.deepEqual([word.start, word.end], [words[index].start, words[index].end]);
  });
  for (let time = 0; time <= words.at(-1).end; time += 0.025) {
    assert.ok(core.findActiveIndices(projected, time).length <= 1, `multiple target words at ${time}`);
  }
});

test('stress: ten thousand video rotations never accept the previous transcript patch', () => {
  const reducer = new AcousticTranscriptReducer({ acousticCore, sourceLanguage: 'fr' });
  let previous = null;
  for (let index = 0; index < 10_000; index += 1) {
    const current = {
      sessionId: `session-${index}`,
      videoId: `video-${index}`,
      audioTrackId: `track-${index}`,
      epochId: 0,
    };
    reducer.startSession(current);
    if (previous) {
      const stale = reducer.ingest({
        ...previous,
        sequence: index,
        revision: index,
        words: [{ id: `stale-${index}`, text: 'Ancien.', start: 0, end: 0.4 }],
      });
      assert.equal(stale.accepted, false, `rotation ${index} accepted a stale patch`);
      assert.equal(reducer.snapshot().audioWordCount, 0);
    }
    previous = current;
  }
});
