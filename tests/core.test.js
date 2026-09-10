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
