const test = require('node:test');
const assert = require('node:assert/strict');

const acousticCore = require('../packages/acoustic-core');
const { AcousticTranscriptReducer } = require('../packages/acoustic-client');

function session(overrides = {}) {
  return {
    sessionId: 'session-current',
    videoId: 'video-current',
    audioTrackId: 'youtube:active',
    epochId: 2,
    ...overrides,
  };
}

function reducerWithCaptions() {
  const reducer = new AcousticTranscriptReducer({ acousticCore, sourceLanguage: 'fr' });
  reducer.startSession(session());
  reducer.setCaptions([{
    start: 10,
    end: 12,
    source: 'Bonjour tout le monde.',
    target: 'Hello everyone.',
    words: [
      { word: 'Bonjour', start: 10, end: 10.5 },
      { word: 'tout', start: 10.5, end: 11 },
      { word: 'le', start: 11, end: 11.4 },
      { word: 'monde.', start: 11.4, end: 12 },
    ],
  }], 'fr');
  return reducer;
}

test('rejects delayed audio from another video, session, or clock epoch', () => {
  const reducer = reducerWithCaptions();
  const base = {
    ...session(),
    sequence: 1,
    text: 'Bonjour tout le monde.',
    startTime: 10.1,
    endTime: 12.1,
  };

  assert.equal(reducer.ingest({ ...base, videoId: 'old-video' }).accepted, false);
  assert.equal(reducer.ingest({ ...base, sessionId: 'old-session' }).accepted, false);
  assert.equal(reducer.ingest({ ...base, epochId: 1 }).accepted, false);
  assert.equal(reducer.snapshot().audioWordCount, 0);
});

test('uses matching audio evidence to update individual caption word intervals', () => {
  const reducer = reducerWithCaptions();
  const result = reducer.ingest({
    ...session(),
    sequence: 1,
    quality: 'verified',
    sourceLanguage: 'fr',
    languageConfidence: 0.99,
    words: [
      { text: 'Bonjour', start: 10.2, end: 10.55, confidence: 0.97, provenance: ['deepgram', 'qwen-aligner'] },
      { text: 'tout', start: 10.63, end: 10.82, confidence: 0.96, provenance: ['deepgram', 'qwen-aligner'] },
      { text: 'le', start: 10.84, end: 10.93, confidence: 0.95, provenance: ['deepgram', 'qwen-aligner'] },
      { text: 'monde.', start: 11.01, end: 11.48, confidence: 0.97, provenance: ['deepgram', 'qwen-aligner'] },
    ],
  });

  assert.equal(result.accepted, true);
  assert.equal(result.reconciliation.matched, 4);
  const [segment] = reducer.renderableSegments();
  assert.deepEqual(
    segment.words.map((word) => [word.start, word.end]),
    [[10.2, 10.55], [10.63, 10.82], [10.84, 10.93], [11.01, 11.48]],
  );
  assert.ok(segment.words.every((word) => word.timingSource === 'audio-forced-alignment'));
  assert.equal(reducer.snapshot().status, 'verified');
});

test('does not let a lower-quality retry overwrite verified timing', () => {
  const reducer = reducerWithCaptions();
  const verified = {
    ...session(),
    sequence: 1,
    quality: 'verified',
    words: [
      { text: 'Bonjour', start: 10.2, end: 10.5, confidence: 0.9, provenance: ['qwen-aligner'] },
    ],
  };
  assert.equal(reducer.ingest(verified).accepted, true);
  assert.equal(reducer.ingest({
    ...verified,
    sequence: 2,
    quality: 'estimated',
    words: [{ text: 'Bonjour', start: 9, end: 9.4, confidence: 1, provenance: ['asr'] }],
  }).accepted, true);
  assert.equal(reducer.renderableSegments()[0].words[0].start, 10.2);
});

test('builds sentence-complete paragraphs when captions are absent', () => {
  const reducer = new AcousticTranscriptReducer({ acousticCore, sourceLanguage: 'fr' });
  reducer.startSession(session());
  const result = reducer.ingest({
    ...session(),
    sequence: 1,
    quality: 'estimated',
    sourceLanguage: 'fr',
    words: [
      { text: 'Bonjour', start: 0, end: 0.4, confidence: 0.9, provenance: ['asr'] },
      { text: 'à', start: 0.45, end: 0.55, confidence: 0.9, provenance: ['asr'] },
      { text: 'tous.', start: 0.56, end: 1, confidence: 0.9, provenance: ['asr'] },
      { text: 'Aujourd’hui', start: 1.2, end: 1.7, confidence: 0.9, provenance: ['asr'] },
      { text: 'nous', start: 1.72, end: 1.9, confidence: 0.9, provenance: ['asr'] },
      { text: 'marchons', start: 1.92, end: 2.3, confidence: 0.9, provenance: ['asr'] },
    ],
  });
  assert.equal(result.accepted, true);
  const segments = reducer.renderableSegments();
  assert.equal(segments.length, 1);
  assert.equal(segments[0].source, 'Bonjour à tous.');
  assert.equal(segments[0].complete, true);

  const completed = reducer.ingest({
    ...session(),
    sequence: 2,
    quality: 'estimated',
    sourceLanguage: 'fr',
    mediaTimeEnd: 4,
    words: [
      { text: 'Aujourd’hui', start: 1.2, end: 1.7, confidence: 0.9, provenance: ['asr'] },
      { text: 'nous', start: 1.72, end: 1.9, confidence: 0.9, provenance: ['asr'] },
      { text: 'marchons', start: 1.92, end: 2.3, confidence: 0.9, provenance: ['asr'] },
      { text: 'ensemble.', start: 2.32, end: 2.8, confidence: 0.9, provenance: ['asr'] },
    ],
  });
  assert.equal(completed.accepted, true);
  assert.deepEqual(
    reducer.renderableSegments().map((segment) => segment.source),
    ['Bonjour à tous. Aujourd’hui nous marchons ensemble.'],
  );
});

test('does not commit punctuation invented at an overlapping chunk cutoff', () => {
  const reducer = new AcousticTranscriptReducer({ acousticCore, sourceLanguage: 'fr' });
  reducer.startSession(session());
  reducer.ingest({
    ...session(),
    sequence: 1,
    mediaTimeEnd: 4,
    words: [
      { text: 'Il', start: 3, end: 3.15 },
      { text: 'parle', start: 3.18, end: 3.5 },
      { text: 'encore.', start: 3.55, end: 3.9 },
    ],
  });
  assert.deepEqual(reducer.renderableSegments(), []);

  reducer.ingest({
    ...session(),
    sequence: 2,
    mediaTimeEnd: 7,
    words: [
      { text: 'encore', start: 3.56, end: 3.91 },
      { text: 'et', start: 4, end: 4.15 },
      { text: 'continue', start: 4.18, end: 4.7 },
      { text: 'maintenant.', start: 5.2, end: 5.8 },
    ],
  });

  assert.deepEqual(
    reducer.renderableSegments().map((segment) => segment.source),
    ['Il parle encore et continue maintenant.'],
  );
});

test('renders an unpunctuated captionless utterance at a trusted media end', () => {
  const reducer = new AcousticTranscriptReducer({ acousticCore, sourceLanguage: 'fr' });
  reducer.startSession(session());
  reducer.ingest({
    ...session(),
    sequence: 1,
    finalizeMap: true,
    complete: true,
    words: [
      { text: 'bonjour', start: 0, end: 0.4 },
      { text: 'tout', start: 0.45, end: 0.65 },
      { text: 'le', start: 0.67, end: 0.75 },
      { text: 'monde', start: 0.77, end: 1.2 },
    ],
  });

  assert.equal(reducer.renderableSegments()[0].source, 'bonjour tout le monde');
});

test('deduplicates overlapping chunks and rejects replayed sequences', () => {
  const reducer = new AcousticTranscriptReducer({ acousticCore, sourceLanguage: 'fr' });
  reducer.startSession(session());
  const first = {
    ...session(),
    sequence: 4,
    quality: 'estimated',
    words: [{ text: 'bonjour', start: 3, end: 3.4, confidence: 0.7, provenance: ['asr-a'] }],
  };
  assert.equal(reducer.ingest(first).accepted, true);
  assert.equal(reducer.ingest(first).reason, 'stale-chunk');
  assert.equal(reducer.ingest({
    ...first,
    sequence: 5,
    words: [{ text: 'Bonjour', start: 3.03, end: 3.43, confidence: 0.9, provenance: ['asr-b'] }],
  }).accepted, true);
  assert.equal(reducer.snapshot().audioWordCount, 1);
});

test('uses shared revision rather than another viewer chunk sequence as ordering authority', () => {
  const reducer = new AcousticTranscriptReducer({ acousticCore, sourceLanguage: 'fr' });
  reducer.startSession(session());
  assert.equal(reducer.ingest({
    ...session(),
    sequence: 19,
    revision: 1,
    words: [{ id: 'first', text: 'Bonjour', start: 0, end: 0.4 }],
  }).accepted, true);
  const nextViewerPatch = reducer.ingest({
    ...session(),
    sequence: 0,
    revision: 2,
    words: [{ id: 'second', text: 'encore.', start: 0.5, end: 1 }],
  });
  assert.equal(nextViewerPatch.accepted, true);
  assert.equal(reducer.ingest({
    ...session(),
    sequence: 99,
    revision: 1,
    words: [{ id: 'stale', text: 'Ancien', start: 2, end: 2.4 }],
  }).reason, 'stale-revision');
  assert.equal(reducer.snapshot().lastPatchRevision, 2);
});

test('finds the matching transcript words even when caption timestamps are far off', () => {
  const reducer = new AcousticTranscriptReducer({ acousticCore, sourceLanguage: 'fr' });
  reducer.startSession(session());
  reducer.setCaptions([{
    start: 40,
    end: 43,
    source: 'Une introduction sans rapport.',
    words: [
      { word: 'Une', start: 40, end: 40.5 },
      { word: 'introduction', start: 40.5, end: 41.5 },
      { word: 'sans', start: 41.5, end: 42 },
      { word: 'rapport.', start: 42, end: 43 },
    ],
  }, {
    start: 70,
    end: 74,
    source: 'Bonjour tout le monde.',
    words: [
      { word: 'Bonjour', start: 70, end: 71 },
      { word: 'tout', start: 71, end: 72 },
      { word: 'le', start: 72, end: 73 },
      { word: 'monde.', start: 73, end: 74 },
    ],
  }], 'fr');

  const result = reducer.ingest({
    ...session(),
    sequence: 1,
    quality: 'verified',
    words: [
      { text: 'Bonjour', start: 12, end: 12.4, confidence: 0.98, provenance: ['qwen-aligner'] },
      { text: 'tout', start: 12.45, end: 12.7, confidence: 0.98, provenance: ['qwen-aligner'] },
      { text: 'le', start: 12.72, end: 12.82, confidence: 0.98, provenance: ['qwen-aligner'] },
      { text: 'monde.', start: 12.84, end: 13.3, confidence: 0.98, provenance: ['qwen-aligner'] },
    ],
  });

  assert.equal(result.reconciliation.matched, 4);
  const segments = reducer.renderableSegments();
  assert.equal(segments[0].words[0].start, 40);
  assert.equal(segments[1].words[0].start, 12);
});

test('replaces a wrong-language caption track with the spoken-audio source', () => {
  const reducer = new AcousticTranscriptReducer({ acousticCore, sourceLanguage: 'en' });
  reducer.startSession(session());
  reducer.setCaptions([{
    start: 0,
    end: 3,
    source: 'Hello everyone and welcome back.',
    target: '',
    words: [
      { word: 'Hello', start: 0, end: 0.4 },
      { word: 'everyone', start: 0.4, end: 0.9 },
      { word: 'and', start: 0.9, end: 1.1 },
      { word: 'welcome', start: 1.1, end: 1.7 },
      { word: 'back.', start: 1.7, end: 2.1 },
    ],
  }], 'en');

  const result = reducer.ingest({
    ...session(),
    sequence: 1,
    quality: 'estimated',
    sourceLanguage: 'fr',
    languageConfidence: 0.96,
    mediaTimeEnd: 3,
    words: [
      { text: 'Bonjour', start: 0.1, end: 0.5, confidence: 0.95, provenance: ['deepgram'] },
      { text: 'à', start: 0.52, end: 0.64, confidence: 0.9, provenance: ['deepgram'] },
      { text: 'tous', start: 0.66, end: 0.95, confidence: 0.94, provenance: ['deepgram'] },
      { text: 'et', start: 1, end: 1.12, confidence: 0.96, provenance: ['deepgram'] },
      { text: 'bienvenue.', start: 1.15, end: 1.8, confidence: 0.96, provenance: ['deepgram'] },
    ],
  });

  assert.equal(result.reconciliation.captionRejected, true);
  assert.equal(result.snapshot.captionBaselineActive, false);
  assert.equal(result.snapshot.sourceLanguage, 'fr');
  assert.equal(reducer.renderableSegments()[0].source, 'Bonjour à tous et bienvenue.');
});

test('adopts complete bilingual span evidence without replacing a partially covered paragraph', () => {
  const reducer = reducerWithCaptions();
  const first = reducer.ingest({
    ...session(),
    sequence: 1,
    revision: 1,
    quality: 'verified',
    sourceLanguage: 'fr',
    words: [
      { id: 'w0', text: 'Bonjour', start: 10.2, end: 10.55, provenance: ['qwen-aligner'] },
      { id: 'w1', text: 'tout', start: 10.63, end: 10.82, provenance: ['qwen-aligner'] },
    ],
    bilingualAlignment: {
      revision: 1,
      targetLanguage: 'en',
      targetTokens: [{ id: 't0', text: 'Hello' }, { id: 't1', text: 'everyone' }],
      links: [
        { source: ['w0'], target: ['t0'], confidence: 0.98 },
        { source: ['w1'], target: ['t1'], confidence: 0.91 },
      ],
    },
  });
  assert.equal(first.bilingualChanged, true);
  assert.equal(reducer.renderableSegments()[0].target, 'Hello everyone.');

  const second = reducer.ingest({
    ...session(),
    sequence: 2,
    revision: 2,
    mediaTimeEnd: 4.8,
    quality: 'verified',
    sourceLanguage: 'fr',
    words: [
      { id: 'w2', text: 'le', start: 10.84, end: 10.93, provenance: ['qwen-aligner'] },
      { id: 'w3', text: 'monde.', start: 11.01, end: 11.48, provenance: ['qwen-aligner'] },
    ],
    bilingualAlignment: {
      revision: 2,
      targetLanguage: 'en',
      targetTokens: [
        { id: 't0', text: 'Hello' },
        { id: 't1', text: 'to' },
        { id: 't2', text: 'everyone.' },
      ],
      links: [
        { source: ['w0'], target: ['t0'], confidence: 0.98 },
        { source: ['w1', 'w2', 'w3'], target: ['t1', 't2'], confidence: 0.93 },
      ],
    },
  });
  assert.equal(second.bilingualChanged, true);
  const [segment] = reducer.renderableSegments();
  assert.equal(segment.target, 'Hello to everyone.');
  assert.equal(segment.bilingualCoverage, 1);
  assert.equal(segment.targetTimingAuthority, 'semantic-alignment');
  assert.deepEqual(segment.targetWords.map((word) => word.word), ['Hello', 'to', 'everyone.']);
  for (let time = segment.start; time <= segment.end; time += 0.01) {
    const active = segment.targetWords.filter((word) => time >= word.start && time < word.end);
    assert.ok(active.length <= 1, `multiple target words at ${time}`);
  }
});

test('preserves a complete translation when a newer bilingual snapshot covers only part of it', () => {
  const reducer = reducerWithCaptions();
  reducer.updateCaptionTranslations([{
    source: 'Bonjour tout le monde.',
    target: 'Existing complete sentence.',
    words: reducer.captionSegments[0].words,
    targetWords: [{ word: 'Existing complete sentence.', start: 10, end: 12 }],
  }]);
  const result = reducer.ingest({
    ...session(),
    sequence: 1,
    revision: 1,
    complete: true,
    words: [
      { id: 'w0', text: 'Bonjour', start: 10, end: 10.4 },
      { id: 'w1', text: 'tout', start: 10.4, end: 10.8 },
      { id: 'w2', text: 'le', start: 10.8, end: 11.1 },
    ],
    bilingualAlignment: {
      revision: 1,
      targetLanguage: 'en',
      targetTokens: [{ id: 't0', text: 'Incomplete' }],
      links: [{ source: ['w0', 'w1', 'w2'], target: ['t0'] }],
    },
  });
  assert.equal(result.bilingualChanged, true);
  assert.equal(reducer.renderableSegments()[0].target, 'Existing complete sentence.');
});

test('treats bilingual maps as monotonic identity-bound snapshots', () => {
  const reducer = reducerWithCaptions();
  reducer.setTargetLanguage('en');
  const base = {
    ...session(),
    bilingualAlignment: {
      acousticMapId: 'acoustic-a',
      bilingualAlignmentMapId: 'bilingual-a',
      revision: 5,
      targetLanguage: 'en',
      targetTokens: [{ id: 'fresh', text: 'Fresh' }],
      links: [{ source: ['caption:0:0'], target: ['fresh'] }],
    },
  };
  assert.equal(reducer.ingest(base).bilingualChanged, true);
  assert.equal(reducer.ingest({
    ...base,
    bilingualAlignment: {
      ...base.bilingualAlignment,
      revision: 0,
      targetTokens: [{ id: 'stale', text: 'Stale' }],
      links: [{ source: ['caption:0:0'], target: ['stale'] }],
    },
  }).bilingualChanged, false);
  assert.equal(reducer.ingest({
    ...base,
    bilingualAlignment: {
      ...base.bilingualAlignment,
      acousticMapId: 'acoustic-other',
      bilingualAlignmentMapId: 'bilingual-other',
      revision: 6,
      targetTokens: [{ id: 'foreign', text: 'Foreign' }],
      links: [{ source: ['caption:0:0'], target: ['foreign'] }],
    },
  }).accepted, true);
  const snapshot = reducer.snapshot();
  assert.equal(snapshot.bilingualRevision, 5);
  assert.equal(snapshot.bilingualMapId, 'bilingual-a');
  assert.deepEqual(reducer.targetTokens.map((token) => token.text), ['Fresh']);
});

test('canonicalizes overlapping source IDs before accepting bilingual links', () => {
  const reducer = new AcousticTranscriptReducer({ acousticCore, sourceLanguage: 'fr' });
  reducer.startSession(session());
  reducer.ingest({
    ...session(),
    sequence: 1,
    revision: 1,
    mediaTimeEnd: 4.8,
    words: [{ id: 'old-id', text: 'Bonjour.', start: 3, end: 3.5 }],
  });
  const result = reducer.ingest({
    ...session(),
    sequence: 2,
    revision: 2,
    mediaTimeEnd: 4.8,
    words: [{ id: 'overlap-id', text: 'Bonjour.', start: 3.02, end: 3.52 }],
    bilingualAlignment: {
      revision: 2,
      targetLanguage: 'en',
      targetTokens: [{ id: 'hello', text: 'Hello.' }],
      links: [{ source: ['overlap-id'], target: ['hello'] }],
    },
  });
  assert.equal(result.bilingualChanged, true);
  assert.equal(reducer.audioWords.length, 1);
  assert.equal(reducer.audioWords[0].id, 'old-id');
  assert.deepEqual(reducer.bilingualLinks[0].source, ['old-id']);
  assert.equal(reducer.renderableSegments()[0].target, 'Hello.');
});

test('retains adjacent unlinked target punctuation in a complete alignment', () => {
  const reducer = new AcousticTranscriptReducer({ acousticCore, sourceLanguage: 'fr' });
  reducer.startSession(session());
  reducer.ingest({
    ...session(),
    sequence: 1,
    revision: 1,
    complete: true,
    words: [{ id: 'bonjour', text: 'Bonjour.', start: 0, end: 0.8 }],
    bilingualAlignment: {
      revision: 1,
      targetLanguage: 'en',
      targetTokens: [{ id: 'hello', text: 'Hello' }, { id: 'period', text: '.' }],
      links: [{ source: ['bonjour'], target: ['hello'] }],
    },
  });
  assert.equal(reducer.renderableSegments()[0].target, 'Hello.');
});

test('never rewinds the active clock epoch', () => {
  const reducer = reducerWithCaptions();
  reducer.setEpoch(5);
  reducer.setEpoch(3);
  assert.equal(reducer.snapshot().currentEpochId, 5);
  assert.equal(reducer.ingest({
    ...session({ epochId: 3 }),
    sequence: 1,
    words: [{ text: 'Bonjour', start: 10, end: 10.5 }],
  }).reason, 'stale-session');
});

test('keeps translations added after the original caption baseline', () => {
  const reducer = reducerWithCaptions();
  reducer.updateCaptionTranslations([{
    ...reducer.captionSegments[0],
    target: 'Updated after loading.',
    english: 'Updated after loading.',
    targetWords: [{ word: 'Updated', start: 10, end: 11 }, { word: 'after loading.', start: 11, end: 12 }],
  }]);
  reducer.ingest({
    ...session(),
    sequence: 1,
    quality: 'verified',
    words: [{ text: 'Bonjour', start: 10.2, end: 10.5 }],
  });
  assert.equal(reducer.renderableSegments()[0].target, 'Updated after loading.');
});

test('keeps a translated audio-only paragraph while later audio arrives', () => {
  const reducer = new AcousticTranscriptReducer({ acousticCore, sourceLanguage: 'fr' });
  reducer.startSession(session());
  reducer.ingest({
    ...session(),
    sequence: 1,
    mediaTimeEnd: 2,
    words: [
      { id: 'a', text: 'Bonjour', start: 0, end: 0.4 },
      { id: 'b', text: 'à', start: 0.42, end: 0.52 },
      { id: 'c', text: 'tous.', start: 0.54, end: 0.9 },
    ],
  });
  const translated = reducer.renderableSegments()[0];
  reducer.updateCaptionTranslations([{
    ...translated,
    target: 'Hello everyone.',
    targetWords: [{ word: 'Hello', start: 0, end: 0.45 }, { word: 'everyone.', start: 0.45, end: 0.9 }],
  }]);
  reducer.ingest({
    ...session(),
    sequence: 2,
    words: [{ id: 'd', text: 'Ensuite', start: 1, end: 1.4 }],
  });
  assert.equal(reducer.renderableSegments()[0].target, 'Hello everyone.');
});
