const test = require('node:test');
const assert = require('node:assert/strict');

const core = require('../core.js');

test('parses transcript timestamps', () => {
  assert.equal(core.parseTimestamp('01:23'), 83);
  assert.equal(core.parseTimestamp('1:02:03.500'), 3723.5);
  assert.equal(core.parseTimestamp('00:01,250'), 1.25);
  assert.ok(Number.isNaN(core.parseTimestamp('tomorrow')));
});

test('extracts a timestamp when YouTube appends accessibility text', () => {
  assert.equal(core.extractTimestamp('0:1212 seconds'), '0:12');
  assert.equal(core.extractTimestamp('0:12 12 seconds sans apprendre'), '0:12');
  assert.equal(core.extractTimestamp('Play at 1:02:03'), '1:02:03');
});

test('extracts only YouTube watch video ids', () => {
  assert.equal(core.extractVideoId('https://www.youtube.com/watch?v=abc_123-x'), 'abc_123-x');
  assert.equal(core.extractVideoId('https://www.youtube.com/'), '');
  assert.equal(core.extractVideoId('https://example.com/watch?v=abc'), '');
});

test('infers the transcript language from its words instead of a mismatched track label', () => {
  assert.equal(core.inferLanguageFromText(
    "Bonjour tout le monde. Aujourd'hui, je ne suis pas à Paris, je suis dans la nature. Je suis au centre de la France, pas très loin du village de ma mère.",
  ), 'fr');
  assert.equal(core.inferLanguageFromText(
    'Hello everyone. Today I am not in Paris. I am here in the countryside and this is the place where we are going to walk.',
  ), 'en');
  assert.equal(core.inferLanguageFromText('Bonjour Paris'), '');
});

test('parses SRT and VTT-style caption blocks', () => {
  const captions = core.parseCaptionFile(`WEBVTT

00:00:01.000 --> 00:00:03.500
Bonjour tout le monde.

2
00:00:04,000 --> 00:00:06,250
Comment allez-vous ?`);

  assert.equal(captions.length, 2);
  assert.equal(captions[0].start, 1);
  assert.equal(captions[0].end, 3.5);
  assert.equal(captions[1].french, 'Comment allez-vous ?');
});

test('parses a copied timestamped transcript', () => {
  const captions = core.parseCaptionFile(`0:01
Bonjour tout le monde.
0:04
Comment allez-vous ?`, 10);

  assert.deepEqual(captions.map(({ start, end }) => [start, end]), [[1, 4], [4, 10]]);
});

test('sequences same-second visible transcript rows within the next distinct timestamp', () => {
  const captions = core.normalizeSegments([
    { start: 62, source: 'Bonjour.' },
    { start: 62, source: 'Comment allez-vous ?' },
    { start: 64, source: 'Très bien.' },
  ], 2000);

  assert.deepEqual(captions.slice(0, 2).map(({ start, end }) => [start, end]), [
    [62, 62.5],
    [62.5, 64],
  ]);
  assert.equal(captions[2].end, 2000);
});

test('parses YouTube JSON3 caption cues', () => {
  const captions = core.parseJson3Captions({
    events: [
      { tStartMs: 12000, dDurationMs: 4000, segs: [{ utf8: 'sans apprendre ' }, { utf8: 'de listes de mots.' }] },
      { tStartMs: 16000, dDurationMs: 5000, segs: [{ utf8: 'simplement en m’écoutant parler' }] },
      { tStartMs: 21000, dDurationMs: 5000 },
    ],
  });

  assert.equal(captions.length, 2);
  assert.equal(captions[0].start, 12);
  assert.equal(captions[0].end, 16);
  assert.equal(captions[0].french, 'sans apprendre de listes de mots.');
  assert.equal(captions[0].words[0].start, 12);
  assert.equal(captions[0].words.at(-1).end, 16);
  assert.ok(captions[0].words.every((word, index, words) => (
    index === 0 || words[index - 1].end <= word.start
  )));
  assert.equal(core.findActiveIndices(captions[0].words, 14).length, 1);
});

test('clips rolling auto-caption windows to the next spoken cue', () => {
  const captions = core.parseJson3Captions({
    events: [
      {
        tStartMs: 0,
        dDurationMs: 5200,
        segs: [{ utf8: "S'il y a bien un endroit qui fait rêver" }],
      },
      {
        tStartMs: 1400,
        dDurationMs: 4800,
        segs: [{ utf8: "les Français, c'est Sydney." }],
      },
      {
        tStartMs: 3100,
        dDurationMs: 1900,
        segs: [{ utf8: "Soleil toute l'année." }],
      },
    ],
  }, 'fr');

  assert.deepEqual(captions.map(({ start, end }) => [start, end]), [
    [0, 1.4],
    [1.4, 3.1],
    [3.1, 5],
  ]);
  assert.equal(captions[0].words.at(-1).end, 1.4);
  assert.equal(captions[1].words[0].start, 1.4);
  for (let time = 0; time < 5; time += 0.025) {
    const active = captions.flatMap((caption) => core.findActiveIndices(caption.words, time));
    assert.ok(active.length <= 1, `multiple rolling-caption words at ${time}`);
  }
});

test('does not mistake a lone zero offset for progressive word timing', () => {
  const captions = core.parseJson3Captions({
    events: [
      {
        tStartMs: 1000,
        dDurationMs: 5000,
        segs: [{ utf8: 'Bonjour tout le monde.', tOffsetMs: 0 }],
      },
      {
        tStartMs: 2600,
        dDurationMs: 1600,
        segs: [{ utf8: 'Bienvenue à Sydney.' }],
      },
    ],
  }, 'fr');

  assert.equal(captions[0].end, 2.6);
  assert.equal(captions[0].words.at(-1).end, 2.6);
});

test('uses YouTube JSON3 fragment offsets as anchors for one-word timing', () => {
  const [caption] = core.parseJson3Captions({
    events: [{
      tStartMs: 1000,
      dDurationMs: 3000,
      segs: [
        { utf8: 'Bonjour ', tOffsetMs: 0 },
        { utf8: 'mes amis', tOffsetMs: 1000 },
      ],
    }],
  }, 'fr');

  assert.deepEqual(caption.words.map(({ word }) => word), ['Bonjour', 'mes', 'amis']);
  assert.deepEqual(caption.words[0], { word: 'Bonjour', start: 1, end: 2 });
  assert.equal(caption.words[1].start, 2);
  assert.equal(caption.words[2].end, 4);
  assert.ok(caption.words[1].end <= caption.words[2].start);
  assert.deepEqual(core.findActiveIndices(caption.words, 2.5), [1]);
  assert.deepEqual(core.findActiveIndices(caption.words, 3.5), [2]);
});

test('never activates more than one token across a sampled JSON3 cue', () => {
  const [caption] = core.parseJson3Captions({
    events: [{
      tStartMs: 500,
      dDurationMs: 5000,
      segs: [
        { utf8: '[musique] Ah oui ! ', tOffsetMs: 0 },
        { utf8: 'Il fait une chaleur monstre.', tOffsetMs: 2200 },
      ],
    }],
  }, 'fr');

  for (let time = caption.start; time < caption.end; time += 0.025) {
    assert.ok(core.findActiveIndices(caption.words, time).length <= 1, `multiple words at ${time}`);
  }
});

test('parses legacy and current YouTube transcript responses', () => {
  const captions = core.parseYoutubeTranscriptResponse({
    actions: [{
      updateEngagementPanelAction: {
        content: {
          initialSegments: [
            {
              transcriptSegmentRenderer: {
                startMs: '12000',
                endMs: '16000',
                snippet: { runs: [{ text: 'sans apprendre de listes de mots.' }] },
              },
            },
            {
              transcriptSegmentViewModel: {
                segment: {
                  startTimeMilliseconds: '16000',
                  endTimeMilliseconds: '21000',
                  snippet: { content: 'simplement en m’écoutant parler' },
                },
              },
            },
          ],
        },
      },
    }],
  });

  assert.equal(captions.length, 2);
  assert.deepEqual(captions.map(({ start, end }) => [start, end]), [[12, 16], [16, 21]]);
  assert.equal(captions[1].french, 'simplement en m’écoutant parler');
});

test('clips overlapping transcript-response rows when word offsets are unavailable', () => {
  const captions = core.parseYoutubeTranscriptResponse({
    actions: [{
      updateEngagementPanelAction: {
        content: {
          initialSegments: [
            {
              transcriptSegmentRenderer: {
                startMs: '0',
                endMs: '5000',
                snippet: { runs: [{ text: "S'il y a bien un endroit qui fait rêver" }] },
              },
            },
            {
              transcriptSegmentRenderer: {
                startMs: '1400',
                endMs: '4000',
                snippet: { runs: [{ text: "les Français, c'est Sydney." }] },
              },
            },
          ],
        },
      },
    }],
  });

  assert.equal(captions[0].end, 1.4);
  assert.equal(captions[1].start, 1.4);
});

test('aligns translated cues to overlapping French cues', () => {
  const french = core.normalizeSegments([
    { start: 12, end: 16, french: 'sans apprendre de listes de mots.' },
    { start: 16, end: 21, french: 'simplement en m’écoutant parler' },
  ]);
  const english = core.normalizeSegments([
    { start: 12, end: 16, french: 'without memorizing vocabulary lists.' },
    { start: 16, end: 21, french: 'simply by listening to me speak' },
  ]);
  const aligned = core.alignTranslationSegments(french, english);

  assert.equal(aligned[0].english, 'without memorizing vocabulary lists.');
  assert.equal(aligned[1].english, 'simply by listening to me speak');
});

test('creates continuous proportional word cues', () => {
  const cues = core.buildWordCues('Bonjour à tous', 2, 5);
  assert.equal(cues.length, 3);
  assert.equal(cues[0].start, 2);
  assert.equal(cues.at(-1).end, 5);
  assert.ok(cues[0].end <= cues[1].start);
});

test('legacy cue-level timing still selects only one active word', () => {
  const cues = core.buildPhraseCues('Bonjour à tous', 2, 5, 'fr');
  assert.deepEqual(cues.map(({ start, end }) => [start, end]), [
    [2, 5],
    [2, 5],
    [2, 5],
  ]);
  assert.deepEqual(core.findActiveIndices(cues, 3), [1]);
});

test('rejects a completed load after YouTube navigates to another video', () => {
  const firstUrl = 'https://www.youtube.com/watch?v=first-video';
  const secondUrl = 'https://www.youtube.com/watch?v=second-video';
  assert.equal(core.isCurrentMediaLoad({
    active: true,
    requestedVideoId: 'first-video',
    currentVideoId: 'first-video',
    locationUrl: firstUrl,
    requestedRun: 3,
    currentRun: 3,
  }), true);
  assert.equal(core.isCurrentMediaLoad({
    active: true,
    requestedVideoId: 'first-video',
    currentVideoId: 'second-video',
    locationUrl: secondUrl,
    requestedRun: 3,
    currentRun: 4,
  }), false);
  assert.equal(core.isCurrentMediaLoad({
    active: true,
    requestedVideoId: 'second-video',
    currentVideoId: 'second-video',
    locationUrl: secondUrl,
    requestedRun: 3,
    currentRun: 4,
  }), false);
});

test('times generated translations one word at a time', () => {
  const [paragraph] = core.groupSegmentsIntoParagraphs([
    { start: 10, end: 14, source: 'Il fait très chaud.' },
  ], { sourceLanguage: 'fr' });
  const translated = core.applyTranslationMap([paragraph], {
    targetLanguage: 'en',
    paragraphs: [{ text: 'It is very hot.' }],
  }, 'en')[0];

  assert.deepEqual(translated.targetWords.map(({ word }) => word), ['It', 'is', 'very', 'hot.']);
  assert.equal(translated.targetWords[0].start, 10);
  assert.equal(translated.targetWords.at(-1).end, 14);
  assert.ok(translated.targetWords.every((word, index, words) => (
    index === 0 || words[index - 1].end <= word.start
  )));
  assert.equal(core.findActiveIndices(translated.targetWords, 12).length, 1);
});

test('warps generated translation timing around real source-word anchors', () => {
  const sourceWords = [
    { word: 'Il', start: 0, end: 0.18 },
    { word: 'parle', start: 0.25, end: 0.68 },
    { word: 'puis', start: 1.7, end: 2.1 },
    { word: 'vite', start: 2.12, end: 2.36 },
  ];
  const targetWords = core.buildAnchoredWordCues(
    'He speaks then quickly',
    sourceWords,
    0,
    2.36,
    'en',
  );

  assert.deepEqual(targetWords.map(({ word }) => word), ['He', 'speaks', 'then', 'quickly']);
  assert.deepEqual(targetWords.map(({ start, end }) => [start, end]), [
    [0, 0.18],
    [0.25, 0.68],
    [1.7, 2.1],
    [2.12, 2.36],
  ]);
  assert.equal(core.findActiveIndices(targetWords, 1.2).length, 0, 'pause must not highlight a word');
});

test('stress-tests one-word highlighting across variable-rate caption anchors', () => {
  for (let sourceCount = 2; sourceCount <= 40; sourceCount += 1) {
    let clock = 0;
    const anchors = Array.from({ length: sourceCount }, (_, index) => {
      clock += index % 5 === 0 ? 0.42 : 0.03;
      const start = clock;
      clock += 0.08 + ((index * 37) % 11) / 20;
      return { word: `mot${index}`, start, end: clock };
    });
    for (const targetCount of [1, 3, 7, 19, 47]) {
      const text = Array.from({ length: targetCount }, (_, index) => `word${index}`).join(' ');
      const cues = core.buildAnchoredWordCues(text, anchors, anchors[0].start, anchors.at(-1).end, 'en');
      assert.equal(cues.length, targetCount);
      assert.ok(cues.every((cue, index) => index === 0 || cues[index - 1].end <= cue.start));
      for (let time = anchors[0].start; time < anchors.at(-1).end; time += 0.013) {
        assert.ok(core.findActiveIndices(cues, time).length <= 1, `multiple target words at ${time}`);
      }
    }
  }
});

test('builds readable paragraphs while preserving cue-level word timing', () => {
  const cues = Array.from({ length: 12 }, (_, index) => ({
    start: index * 3,
    end: index * 3 + 3,
    french: `Une petite phrase numéro ${index + 1}${index % 4 === 3 ? '.' : ','}`,
    english: `A short phrase number ${index + 1}${index % 4 === 3 ? '.' : ','}`,
  }));
  const paragraphs = core.groupSegmentsIntoParagraphs(cues, { targetWords: 18, maxWords: 28 });

  assert.ok(paragraphs.length > 1);
  assert.ok(paragraphs.length < cues.length);
  assert.equal(paragraphs[0].start, 0);
  assert.equal(paragraphs[0].words[0].start, 0);
  assert.ok(paragraphs[0].words.at(-1).end <= paragraphs[0].end);
  assert.ok(paragraphs[0].englishWords.length > 0);
  assert.ok(paragraphs.every((paragraph) => paragraph.sourceCueCount > 1));
});

test('keeps a sentence together when a soft paragraph limit lands mid-sentence', () => {
  const paragraphs = core.groupSegmentsIntoParagraphs([
    { start: 0, end: 1, source: 'Cette phrase commence' },
    { start: 1, end: 2, source: 'et continue dans le segment' },
    { start: 2, end: 3, source: 'suivant avant de finir.' },
    { start: 3, end: 4, source: 'Une autre phrase commence ici' },
    { start: 4, end: 5, source: 'et se termine correctement.' },
  ], {
    sourceLanguage: 'fr',
    targetWords: 7,
    maxWords: 9,
    hardMaxWords: 28,
    maxDuration: 20,
  });

  assert.equal(paragraphs.length, 2);
  assert.equal(paragraphs[0].source, 'Cette phrase commence et continue dans le segment suivant avant de finir.');
  assert.equal(paragraphs[1].source, 'Une autre phrase commence ici et se termine correctement.');
  assert.ok(paragraphs.every((paragraph) => /[.!?…][\])}'’”»]*$/u.test(paragraph.source)));
});

test('keeps a sentence together when a hard paragraph limit lands mid-sentence', () => {
  const paragraphs = core.groupSegmentsIntoParagraphs([
    { start: 0, end: 1, source: 'Cette très longue phrase commence ici avec plusieurs mots' },
    { start: 1, end: 2, source: 'et elle continue encore malgré la limite stricte' },
    { start: 2, end: 3, source: 'avant de se terminer correctement.' },
    { start: 3, end: 4, source: 'La phrase suivante est complète.' },
  ], {
    sourceLanguage: 'fr',
    targetWords: 5,
    maxWords: 7,
    hardMaxWords: 9,
    maxDuration: 2,
    hardMaxDuration: 3,
  });

  assert.equal(paragraphs.length, 2);
  assert.equal(
    paragraphs[0].source,
    'Cette très longue phrase commence ici avec plusieurs mots et elle continue encore malgré la limite stricte avant de se terminer correctement.',
  );
  assert.equal(paragraphs[1].source, 'La phrase suivante est complète.');
  assert.ok(paragraphs.every((paragraph) => /[.!?…][\])}'’”»]*$/u.test(paragraph.source)));
});

test('recognizes a sentence boundary embedded inside one YouTube cue', () => {
  const paragraphs = core.groupSegmentsIntoParagraphs([
    {
      start: 0,
      end: 8,
      source: 'La première idée se termine ici. La seconde idée commence dans le même sous-titre',
    },
    { start: 8, end: 10, source: 'et se termine plus tard.' },
  ], {
    sourceLanguage: 'fr',
    targetWords: 5,
    maxWords: 10,
    hardMaxWords: 30,
    maxDuration: 20,
  });

  assert.equal(paragraphs.length, 2);
  assert.equal(paragraphs[0].source, 'La première idée se termine ici.');
  assert.equal(paragraphs[1].source, 'La seconde idée commence dans le même sous-titre et se termine plus tard.');
});

test('does not duplicate target words across an embedded sentence boundary', () => {
  const [segment] = core.normalizeSegments([{
    start: 0,
    end: 6,
    source: 'Première phrase ici. Deuxième phrase ici.',
    target: 'First sentence here. Second sentence here.',
  }]);
  segment.words = core.buildWordCues(segment.source, segment.start, segment.end, 'fr');
  segment.targetWords = core.buildAnchoredWordCues(
    segment.target,
    segment.words,
    segment.start,
    segment.end,
    'en',
  );
  const pieces = core.splitSegmentsAtSentenceBoundaries([segment], {
    sourceLanguage: 'fr',
    targetLanguage: 'en',
  });

  assert.equal(pieces.length, 2);
  assert.equal(pieces.flatMap((piece) => piece.targetWords).length, segment.targetWords.length);
});

test('does not turn a long silence into an unfinished paragraph boundary', () => {
  const paragraphs = core.groupSegmentsIntoParagraphs([
    { start: 0, end: 2, source: 'un début sans ponctuation avec plusieurs mots ici' },
    { start: 2, end: 4, source: 'la même idée continue avec encore plusieurs mots' },
    { start: 7, end: 9, source: 'un nouveau sujet commence après la pause' },
  ], {
    sourceLanguage: 'fr',
    targetWords: 12,
    maxWords: 20,
    hardMaxWords: 40,
    hardPause: 2.4,
  });

  assert.equal(paragraphs.length, 1);
  assert.equal(paragraphs[0].start, 0);
  assert.equal(paragraphs[0].end, 9);
  assert.equal(
    paragraphs[0].source,
    'un début sans ponctuation avec plusieurs mots ici la même idée continue avec encore plusieurs mots un nouveau sujet commence après la pause',
  );
});

test('bounds punctuation-free auto-caption paragraphs at explicit estimated cue boundaries', () => {
  const cues = Array.from({ length: 40 }, (_, index) => ({
    start: index * 2,
    end: index * 2 + 1.8,
    source: `mot${index} suite encore`,
  }));
  const paragraphs = core.groupSegmentsIntoParagraphs(cues, {
    sourceLanguage: 'fr',
    targetWords: 12,
    maxWords: 18,
    maxDuration: 20,
  });

  assert.ok(paragraphs.length >= 3);
  assert.ok(paragraphs.every((paragraph) => core.wordTokens(paragraph.source, 'fr').length <= 30));
  assert.ok(paragraphs.every((paragraph) => paragraph.end - paragraph.start <= 31));
  assert.ok(paragraphs.every((paragraph) => (
    paragraph.paragraphBoundaryAuthority === 'estimated-caption-boundary'
  )));
  assert.equal(paragraphs.flatMap((paragraph) => paragraph.words).length, 120);
});

test('bounds one punctuation-free rolling caption cue without losing words', () => {
  const source = Array.from({ length: 120 }, (_, index) => `mot${index + 1}`).join(' ');
  const paragraphs = core.groupSegmentsIntoParagraphs([{
    start: 0,
    end: 80,
    source,
  }], {
    sourceLanguage: 'fr',
    targetWords: 12,
    maxWords: 18,
    maxDuration: 20,
  });

  assert.ok(paragraphs.length >= 6);
  assert.ok(paragraphs.every((paragraph) => core.wordTokens(paragraph.source, 'fr').length <= 30));
  assert.ok(paragraphs.every((paragraph) => paragraph.end - paragraph.start <= 31));
  assert.ok(paragraphs.every((paragraph) => (
    paragraph.paragraphBoundaryAuthority === 'estimated-caption-boundary'
  )));
  assert.equal(paragraphs.flatMap((paragraph) => paragraph.words).length, 120);
  assert.equal(paragraphs.map((paragraph) => paragraph.source).join(' '), source);
});

test('applies a timing-only paragraph map to transcript words', () => {
  const cues = core.normalizeSegments([
    { start: 0, end: 2, french: 'Bonjour à tous' },
    { start: 2, end: 4, french: 'et bienvenue ici.' },
  ]);
  const timingMap = {
    paragraphs: [
      { start: 0, end: 3, words: [[0, 0.6], [0.6, 1], [1, 1.5], [2, 2.4]] },
      { start: 3, end: 4, words: [[2.4, 3.2], [3.2, 4]] },
    ],
  };
  const paragraphs = core.applyParagraphTimingMap(cues, timingMap);

  assert.equal(paragraphs.length, 2);
  assert.equal(paragraphs[0].french, 'Bonjour à tous et');
  assert.equal(paragraphs[1].french, 'bienvenue ici.');
  assert.deepEqual(paragraphs[1].words.map(({ start, end }) => [start, end]), [[2.4, 3.2], [3.2, 4]]);
});

test('rejects a timing map when the YouTube transcript word count changed', () => {
  const paragraphs = core.applyParagraphTimingMap(
    [{ start: 0, end: 2, french: 'Bonjour à tous' }],
    { paragraphs: [{ start: 0, end: 2, words: [[0, 1], [1, 2]] }] },
  );
  assert.deepEqual(paragraphs, []);
});

test('finds the active transcript segment', () => {
  const segments = core.normalizeSegments([
    { start: 1, end: 3, french: 'Un' },
    { start: 3, end: 7, french: 'Deux' },
  ]);
  assert.equal(core.findActiveIndex(segments, 2), 0);
  assert.equal(core.findActiveIndex(segments, 3), 1);
  assert.equal(core.findActiveIndex(segments, 8), -1);
});

test('splits one oversized YouTube cue into readable paragraphs', () => {
  const source = Array.from({ length: 145 }, (_, index) => `mot${index + 1}${index % 24 === 23 ? '.' : ''}`).join(' ');
  const paragraphs = core.groupSegmentsIntoParagraphs([
    { start: 0, end: 92, source },
  ], { sourceLanguage: 'fr', targetWords: 32, maxWords: 48, maxDuration: 30 });

  assert.ok(paragraphs.length >= 3);
  assert.ok(paragraphs.every((paragraph) => core.wordTokens(paragraph.source, 'fr').length <= 48));
  assert.equal(paragraphs.flatMap((paragraph) => paragraph.words).length, 145);
  assert.equal(paragraphs[0].start, 0);
  assert.equal(paragraphs.at(-1).end, 92);
});

test('uses language-aware tokens for text without spaces', () => {
  const tokens = core.wordTokens('今日は東京へ行きます。', 'ja');
  assert.ok(tokens.length > 2);
  assert.equal(tokens.join(''), '今日は東京へ行きます。');
});

test('creates versioned base and translation maps without source text', async () => {
  const cues = [
    { start: 0, end: 2, source: 'Bonjour à tous.' },
    { start: 2, end: 4, source: 'Bienvenue ici.' },
  ];
  const baseMap = await core.createBaseMap(cues, {
    provider: 'youtube',
    mediaId: 'abc123',
    trackId: '.fr',
    sourceLanguage: 'fr',
    targetLanguage: 'en',
  }, { targetWords: 3, maxWords: 8 });
  const serializedBase = JSON.stringify(baseMap);
  assert.equal(baseMap.id.length, 64);
  assert.equal(baseMap.fingerprint.length, 64);
  assert.equal(serializedBase.includes('Bonjour'), false);

  const translationMap = await core.createTranslationMap(
    baseMap.id,
    'en',
    baseMap.paragraphs.map((_, index) => `Translation ${index + 1}`),
  );
  const paragraphs = core.applyParagraphTimingMap(cues, baseMap, { sourceLanguage: 'fr' });
  const translated = core.applyTranslationMap(paragraphs, translationMap, 'en');
  assert.equal(translationMap.id.length, 64);
  assert.equal(translated[0].target, 'Translation 1');
});

test('fingerprints change when timed source captions change', async () => {
  const first = await core.createBaseMap(
    [{ start: 0, end: 2, source: 'Bonjour.' }],
    { provider: 'youtube', mediaId: 'same', sourceLanguage: 'fr' },
  );
  const second = await core.createBaseMap(
    [{ start: 0, end: 2, source: 'Bonsoir.' }],
    { provider: 'youtube', mediaId: 'same', sourceLanguage: 'fr' },
  );
  assert.notEqual(first.id, second.id);
  assert.notEqual(first.fingerprint, second.fingerprint);
});

test('scores normalized dictation answers', () => {
  assert.equal(core.scoreDictation('Bonjour, mes amis !', 'bonjour mes amis', 'fr').accuracy, 100);
  assert.ok(core.scoreDictation('Bonjour mes amis', 'Bonsoir les amis', 'fr').accuracy < 100);
});
