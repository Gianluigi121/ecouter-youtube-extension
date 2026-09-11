const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const acoustic = require('../packages/acoustic-core');
const studyCore = require('../packages/study-core');

function timedWords(labels, options = {}) {
  const start = Number(options.start || 0);
  const step = Number(options.step || 0.5);
  const provenance = options.provenance || ['qwen3-aligner'];
  return labels.map((text, index) => ({
    id: `${options.prefix || 'w'}${index}`,
    text,
    start: start + index * step,
    end: start + (index + 1) * step - 0.02,
    confidence: options.confidence ?? 0.96,
    provenance,
    stable: options.stable !== false,
  }));
}

test('loads as the same dependency-free module in Node and a browser global', () => {
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'packages', 'acoustic-core', 'index.js'),
    'utf8',
  );
  const context = { Intl, URL, console };
  context.globalThis = context;
  vm.runInNewContext(source, context);

  assert.equal(typeof acoustic.buildAcousticMap, 'function');
  assert.equal(typeof context.EcouterAcousticCore.buildAcousticMap, 'function');
  assert.equal(context.EcouterAcousticCore.ACOUSTIC_PIPELINE_VERSION, 'acoustic-v1');
});

test('rejects stale playback messages across video, track, session, and epoch identity', () => {
  const session = acoustic.createPlaybackSession({
    sessionId: 'session-7',
    videoId: 'video-a',
    audioTrackId: 'original:fr',
    epochId: 12,
  });
  assert.equal(acoustic.isSessionMessageCurrent(session, {
    sessionId: 'session-7',
    videoId: 'video-a',
    audioTrackId: 'original:fr',
    epochId: 12,
  }), true);
  assert.equal(acoustic.isSessionMessageCurrent(session, {
    sessionId: 'session-7',
    videoId: 'video-b',
    audioTrackId: 'original:fr',
    epochId: 12,
  }), false);
  assert.equal(acoustic.isSessionMessageCurrent(session, {
    sessionId: 'session-7',
    videoId: 'video-a',
    audioTrackId: 'dub:en',
    epochId: 12,
  }), false);
  assert.equal(acoustic.isSessionMessageCurrent(session, {
    sessionId: 'session-7',
    videoId: 'video-a',
    audioTrackId: 'original:fr',
    epochId: 11,
  }), false);
  assert.equal(acoustic.isSessionMessageCurrent(session, {
    sessionId: 'session-7',
    videoId: 'video-a',
    audioTrackId: 'original:fr',
  }), false);
});

test('robust media epochs map PCM samples at every supported playback rate', () => {
  for (const rate of [0.5, 1, 1.25, 1.5, 2]) {
    const observations = Array.from({ length: 7 }, (_, index) => ({
      sample: index * 16000,
      videoTime: 20 + index * rate + (index === 3 ? 1.8 : 0),
      playbackRate: rate,
      epochId: `rate-${rate}`,
    }));
    const epoch = acoustic.fitMediaClockEpoch(observations, {
      sampleRate: 16000,
      expectedSlope: rate,
    });
    assert.equal(epoch.valid, true, `rate ${rate}: ${epoch.errors.join(' ')}`);
    assert.ok(Math.abs(epoch.slope - rate) < 0.001);
    assert.ok(Math.abs(acoustic.mapSampleToMediaTime(epoch, 8 * 16000) - (20 + 8 * rate)) < 0.001);
    assert.ok(epoch.outlierIndices.includes(3));
  }
});

test('starts new media epochs on rate changes and seek discontinuities', () => {
  const observations = [
    { sample: 0, videoTime: 0, playbackRate: 1, epochId: 0 },
    { sample: 16000, videoTime: 1, playbackRate: 1, epochId: 0 },
    { sample: 32000, videoTime: 2, playbackRate: 1.5, event: 'ratechange', epochId: 1 },
    { sample: 48000, videoTime: 3.5, playbackRate: 1.5, epochId: 1 },
    { sample: 64000, videoTime: 40, playbackRate: 1.5, event: 'seeked', epochId: 2 },
    { sample: 80000, videoTime: 41.5, playbackRate: 1.5, epochId: 2 },
  ];
  const epochs = acoustic.buildMediaClockEpochs(observations, { sampleRate: 16000 });

  assert.equal(epochs.length, 3);
  assert.ok(epochs[1].boundaryReasons.includes('ratechange'));
  assert.ok(epochs[2].boundaryReasons.includes('seeked'));
  assert.equal(acoustic.mapWindowOffsetToMediaTime(epochs[2], 64000, 0.5), 40.75);
});

test('weighted global reconciliation treats captions as hints and preserves ASR time', () => {
  const result = acoustic.reconcileCaptionAndAsr(
    ['Bonjour', 'l’été', 'monde', 'fantôme'],
    [
      { text: 'bonjour', start: 1, end: 1.4, confidence: 0.99, provenance: ['deepgram'] },
      { text: "l'ete", start: 1.45, end: 1.8, confidence: 0.88, provenance: ['deepgram'] },
      { text: 'monde', start: 1.85, end: 2.2, confidence: 0.96, provenance: ['deepgram'] },
    ],
    { language: 'fr' },
  );

  assert.equal(result.text, 'Bonjour l’été monde');
  assert.equal(result.tokens[1].start, 1.45);
  assert.deepEqual(result.tokens[1].provenance, ['caption', 'deepgram']);
  assert.equal(result.metrics.droppedCaptionCount, 1);
  assert.ok(result.confidence > 0.75);

  const wrongCaption = acoustic.reconcileCaptionAndAsr(
    ['This', 'caption', 'is', 'wrong'],
    timedWords(['bonjour', 'le', 'monde'], { provenance: ['deepgram'] }),
    { language: 'fr' },
  );
  assert.equal(wrongCaption.text, 'bonjour le monde');
  assert.ok(wrongCaption.tokens.every((token) => token.acousticSupport));
});

test('commits only unchanged or aged ASR prefixes', () => {
  const previous = timedWords(['nous', 'allons', 'partir'], { provenance: ['deepgram'] });
  const current = timedWords(['nous', 'allons', 'rester'], { provenance: ['deepgram'] });
  const result = acoustic.computeStablePrefix(previous, current, {
    language: 'fr',
    currentTime: 1.1,
    revisionHorizon: 0.3,
  });

  assert.equal(result.unchangedLength, 2);
  assert.equal(result.stableLength, 2);
  assert.deepEqual(result.stablePrefix.map(({ text }) => text), ['nous', 'allons']);
  assert.deepEqual(result.mutableTail.map(({ text }) => text), ['rester']);
});

test('merges overlapping streaming windows without duplicate boundary words', () => {
  const existing = timedWords(['bonjour', 'tout', 'le', 'monde'], {
    step: 0.7,
    provenance: ['deepgram-window-1'],
  });
  const incoming = timedWords(['le', 'monde', 'encore', 'ici'], {
    start: 1.4,
    step: 0.7,
    prefix: 'n',
    provenance: ['deepgram-window-2'],
    confidence: 0.98,
  });
  const result = acoustic.mergeOverlappingTokenWindows(existing, incoming, { language: 'fr' });

  assert.equal(result.merged, true);
  assert.ok(result.agreement >= 0.5);
  assert.deepEqual(result.tokens.map(({ text }) => text), [
    'bonjour', 'tout', 'le', 'monde', 'encore', 'ici',
  ]);
});

test('alignment validation distinguishes verified, estimated, and rejected timing', () => {
  const verifiedWords = timedWords(['Bonjour', 'mes', 'amis.']);
  const verified = acoustic.validateWordAlignment(verifiedWords, {
    expectedTokenCount: 3,
    voicedIntervals: [[0, 1.48]],
  });
  assert.equal(verified.valid, true);
  assert.equal(verified.status, 'verified');
  assert.ok(verified.confidence > 0.9);

  const estimated = acoustic.validateWordAlignment(
    timedWords(['Bonjour', 'mes', 'amis.'], { provenance: ['deepgram'] }),
  );
  assert.equal(estimated.valid, true);
  assert.equal(estimated.status, 'estimated');

  const rejected = acoustic.validateWordAlignment([
    { id: 'w0', text: 'un', start: 1, end: 1.4, confidence: 0.9, provenance: ['qwen3-aligner'] },
    { id: 'w1', text: 'deux', start: 0.5, end: 0.9, confidence: 0.9, provenance: ['qwen3-aligner'] },
  ]);
  assert.equal(rejected.valid, false);
  assert.equal(rejected.status, 'rejected');
  assert.match(rejected.errors.join(' '), /non-monotonic/i);
});

test('paragraph dynamic programming commits complete sentences and holds the unfinished tail', () => {
  const labels = [];
  for (let sentence = 0; sentence < 4; sentence += 1) {
    labels.push('Voici', 'une', 'petite', 'phrase', 'numéro', `${sentence + 1}.`);
  }
  labels.push('Cette', 'phrase', 'continue');
  const words = timedWords(labels, { step: 0.45 });
  const result = acoustic.buildSentenceCompleteParagraphs(words, {
    language: 'fr',
    targetWords: 12,
    minimumWords: 6,
    maximumWords: 18,
    targetDuration: 5.4,
    minimumDuration: 2,
    maximumDuration: 9,
  });

  assert.equal(result.committedWords.length, 24);
  assert.equal(result.mutableTail.length, 3);
  assert.equal(result.paragraphs.length, 2);
  assert.ok(result.paragraphs.every((paragraph) => paragraph.complete));
  assert.ok(result.paragraphs.every((paragraph) => /\.$/u.test(paragraph.text)));
  assert.deepEqual(result.paragraphs.map((paragraph) => paragraph.wordEnd - paragraph.wordStart), [12, 12]);
});

test('keeps a long sentence intact instead of ending a paragraph at a clause pause', () => {
  const labels = Array.from({ length: 58 }, (_, index) => (
    index === 27 ? 'important,' : index === 57 ? 'fin.' : `mot${index + 1}`
  ));
  const words = timedWords(labels, { step: 0.2 });
  // Make the comma look attractive to a pause-based splitter.
  words.slice(28).forEach((word) => {
    word.start += 0.9;
    word.end += 0.9;
  });
  const result = acoustic.buildSentenceCompleteParagraphs(words, {
    language: 'fr',
    targetWords: 24,
    hardMaxWords: 38,
  });

  assert.equal(result.paragraphs.length, 1);
  assert.equal(result.paragraphs[0].wordEnd, 58);
  assert.equal(result.paragraphs[0].boundaryType, 'sentence');
  assert.match(result.paragraphs[0].text, /fin\.$/u);
});

test('commits an unpunctuated final utterance only at a trusted media end', () => {
  const words = timedWords(['bonjour', 'et', 'bienvenue']);
  const pending = acoustic.buildSentenceCompleteParagraphs(words, { language: 'fr' });
  const finished = acoustic.buildSentenceCompleteParagraphs(words, { language: 'fr', final: true });

  assert.equal(pending.paragraphs.length, 0);
  assert.equal(finished.paragraphs.length, 1);
  assert.equal(finished.paragraphs[0].text, 'bonjour et bienvenue');
  assert.equal(finished.paragraphs[0].boundaryType, 'media-end');
});

test('accepts an explicit acoustic utterance end without inventing punctuation', () => {
  const words = timedWords(['je', 'suis', 'prêt']);
  words.at(-1).sentenceEnd = true;
  const result = acoustic.buildSentenceCompleteParagraphs(words, { language: 'fr' });

  assert.equal(result.paragraphs.length, 1);
  assert.equal(result.paragraphs[0].text, 'je suis prêt');
  assert.equal(result.paragraphs[0].boundaryType, 'sentence');
});

test('semantic score alignment creates many-to-many links', () => {
  const source = timedWords(['Bonjour', 'chers', 'amis'], { prefix: 'w' });
  const target = ['Hello', 'dear', 'friends'].map((text, index) => ({ id: `t${index}`, text }));
  const scores = [
    [0.93, 0.03, 0.01],
    [0.02, 0.84, 0.02],
    [0.01, 0.8, 0.82],
  ];
  const links = acoustic.buildSpanLinksFromScores(source, target, scores, {
    relativeThreshold: 0.95,
  });

  assert.deepEqual(links[0].source, ['w0']);
  assert.deepEqual(links[0].target, ['t0']);
  assert.ok(links.some((link) => link.source.length > 1));

  const duplicateScores = [
    [0.92, 0.02, 0.01],
    [0.89, 0.03, 0.01],
  ];
  const duplicateTargets = [{ id: 'x0', text: 'Good' }, { id: 'x1', text: 'morning' }];
  const manyTargetLink = acoustic.buildSpanLinksFromScores(source, duplicateTargets, duplicateScores);
  assert.ok(manyTargetLink.some((link) => link.target.length === 2));
});

test('projects many-to-one unions, one-to-many subdivisions, and reordered semantics', () => {
  const source = [
    { id: 'w0', text: 'Bonjour', start: 0, end: 0.8 },
    { id: 'w1', text: 'mes', start: 1, end: 1.3 },
    { id: 'w2', text: 'amis', start: 1.3, end: 2 },
    { id: 'w3', text: 'maintenant', start: 3, end: 4 },
  ];
  const target = ['Hello', 'my', 'dear', 'friends', 'now']
    .map((text, index) => ({ id: `t${index}`, text }));
  const links = [
    { source: ['w0'], target: ['t0'], confidence: 0.98 },
    { source: ['w1', 'w2'], target: ['t2', 't3'], confidence: 0.9 },
    { source: ['w3'], target: ['t4'], confidence: 0.97 },
  ];
  const projected = acoustic.projectTargetIntervals(source, target, links);

  assert.equal(projected[2].start, 1);
  assert.equal(projected[2].end, projected[3].start);
  assert.equal(projected[3].end, 2);
  assert.ok(projected[2].end > projected[2].start);
  assert.ok(projected[3].end > projected[3].start);
  assert.equal(projected[1].timing, 'interpolated');
  assert.ok(projected[1].end > projected[1].start);

  const cardinalities = acoustic.projectTargetIntervals(
    source.slice(0, 3),
    [
      { id: 'one-to-many-a', text: 'Good' },
      { id: 'one-to-many-b', text: 'morning' },
      { id: 'many-to-one', text: 'friends' },
    ],
    [
      { id: 'preserved-one-to-many', source: ['w0'], target: ['one-to-many-a', 'one-to-many-b'] },
      { id: 'preserved-many-to-one', source: ['w1', 'w2'], target: ['many-to-one'] },
    ],
  );
  assert.equal(cardinalities[0].start, 0);
  assert.equal(cardinalities[0].end, cardinalities[1].start);
  assert.equal(cardinalities[1].end, 0.8);
  assert.deepEqual(
    [cardinalities[2].start, cardinalities[2].end, cardinalities[2].sourceIds],
    [1, 2, ['w1', 'w2']],
  );

  const reordered = acoustic.projectTargetIntervals(source.slice(0, 2), target.slice(0, 2), [
    { source: ['w1'], target: ['t0'] },
    { source: ['w0'], target: ['t1'] },
  ]);
  assert.ok(reordered[0].start > reordered[1].start);

  const crossLinks = [
    { id: 'reordered-late', source: ['w2'], target: ['cross-0'], confidence: 0.94 },
    { id: 'cross-left', source: ['w0', 'w1'], target: ['cross-1'], confidence: 0.92 },
    { id: 'cross-right', source: ['w1', 'w2'], target: ['cross-2'], confidence: 0.91 },
  ];
  const originalCrossLinks = JSON.parse(JSON.stringify(crossLinks));
  const crossProjected = acoustic.projectTargetIntervals(
    source.slice(0, 3),
    [
      { id: 'cross-0', text: 'late' },
      { id: 'cross-1', text: 'left phrase' },
      { id: 'cross-2', text: 'right phrase' },
    ],
    crossLinks,
  );
  assert.deepEqual(crossLinks, originalCrossLinks, 'projection must preserve semantic links');
  assert.deepEqual(crossProjected.map((token) => token.sourceIds), [
    ['w2'],
    ['w0', 'w1'],
    ['w1', 'w2'],
  ]);
  assert.ok(crossProjected[0].start > crossProjected[1].start, 'reordered audio semantics remain reordered');
  const byStart = crossProjected.slice().sort((left, right) => left.start - right.start);
  byStart.slice(1).forEach((token, index) => {
    assert.ok(byStart[index].end <= token.start, 'projected target intervals must not overlap');
  });
  for (let time = 0; time < 3; time += 0.01) {
    const rawActive = crossProjected.filter((token) => time >= token.start && time < token.end);
    assert.ok(rawActive.length <= 1, `raw target intervals overlap at ${time}`);
    assert.ok(studyCore.findActiveIndices(crossProjected, time).length <= 1);
  }
});

test('builds and validates AcousticMap and BilingualAlignmentMap v1', () => {
  const sourceWords = timedWords(['Bonjour', 'mes', 'amis.']);
  const acousticMap = acoustic.buildAcousticMap({
    identity: {
      provider: 'youtube',
      videoId: 'video-verified',
      audioTrackId: 'original:fr',
      audioFingerprint: 'sha256:abc123',
    },
    sourceLanguage: 'fr',
    languageConfidence: 0.99,
    status: 'verified',
    revision: 7,
    words: sourceWords,
  });
  const acousticValidation = acoustic.validateAcousticMap(acousticMap);
  assert.equal(acousticValidation.valid, true, acousticValidation.errors.join(' '));
  assert.equal(acousticMap.schemaVersion, 1);
  assert.equal(acousticMap.paragraphs.length, 1);

  const bilingualMap = acoustic.buildBilingualAlignmentMap({
    acousticMap,
    targetLanguage: 'en',
    translationModelVersion: 'deepl-v1',
    targetTokens: [
      { id: 't0', text: 'Hello' },
      { id: 't1', text: 'my' },
      { id: 't2', text: 'friends.' },
    ],
    links: [
      { source: ['w0'], target: ['t0'], confidence: 0.97 },
      { source: ['w1'], target: ['t1'], confidence: 0.91 },
      { source: ['w2'], target: ['t2'], confidence: 0.96 },
    ],
  });
  const bilingualValidation = acoustic.validateBilingualAlignmentMap(bilingualMap, { acousticMap });
  assert.equal(bilingualValidation.valid, true, bilingualValidation.errors.join(' '));
  assert.equal(bilingualMap.schemaVersion, 1);
  assert.equal(bilingualMap.acousticMapId, acousticMap.id);
  assert.equal(bilingualMap.targetTokens[2].timing, 'linked');

  const broken = {
    ...bilingualMap,
    links: [{ id: 'bad', source: ['missing'], target: ['t0'], confidence: 1 }],
  };
  assert.equal(acoustic.validateBilingualAlignmentMap(broken, { acousticMap }).valid, false);
});
