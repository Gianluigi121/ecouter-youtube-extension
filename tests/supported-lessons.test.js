const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const core = require('../core.js');
const extensionRoot = path.resolve(__dirname, '..');
const videoId = 'QwWgrYHv53A';
const indexPath = path.join(extensionRoot, 'supported-lessons', 'index.json');
const assetPath = path.join(extensionRoot, 'supported-lessons', 'leo', `${videoId}.json`);
const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
const assetText = fs.readFileSync(assetPath, 'utf8');
const payload = JSON.parse(assetText);
const entry = index.lessons[videoId];
const expectedChannelCounts = {
  leo: { videos: 44, paragraphs: 884, sourceWords: 41580, targetWords: 38433 },
  adeline: { videos: 57, paragraphs: 1779, sourceWords: 88689, targetWords: 82387 },
  gaspard: { videos: 46, paragraphs: 2288, sourceWords: 98695, targetWords: 90257 },
  yourbestfrench: { videos: 42, paragraphs: 1424, sourceWords: 89662, targetWords: 83191 },
};

function hydrate(overrides = {}, expectedOverrides = {}) {
  return core.hydrateSupportedLesson({ ...payload, ...overrides }, {
    videoId,
    channelId: entry.channelId,
    durationSeconds: 740,
    durationToleranceSeconds: 2,
    sourceLanguage: 'fr',
    targetLanguage: 'en',
    assetHash: entry.sha256,
    ...expectedOverrides,
  });
}

test('packages the reviewed Leo example behind a checksum and exact identity', () => {
  assert.equal(index.schemaVersion, 1);
  assert.equal(entry.path, `supported-lessons/leo/${videoId}.json`);
  assert.equal(crypto.createHash('sha256').update(assetText).digest('hex'), entry.sha256);
  assert.equal(payload.videoId, videoId);
  assert.equal(payload.channelId, 'UCuZ4Np7Sg_Tu6Geq71JaeeA');
});

test('packages and validates every computed website lesson across all four channels', async () => {
  assert.equal(Object.keys(index.lessons).length, 189);
  assert.deepEqual(
    Object.fromEntries(Object.entries(index.channels).map(([slug, channel]) => [slug, channel.counts])),
    expectedChannelCounts,
  );
  const totals = { videos: 0, paragraphs: 0, sourceWords: 0, targetWords: 0 };
  for (const [supportedVideoId, supportedEntry] of Object.entries(index.lessons)) {
    const supportedAssetPath = path.join(extensionRoot, supportedEntry.path);
    const supportedText = fs.readFileSync(supportedAssetPath, 'utf8');
    const digest = crypto.createHash('sha256').update(supportedText).digest('hex');
    assert.equal(digest, supportedEntry.sha256, `${supportedVideoId} checksum`);
    const lesson = core.hydrateSupportedLesson(JSON.parse(supportedText), {
      videoId: supportedVideoId,
      channelId: supportedEntry.channelId,
      durationSeconds: supportedEntry.durationSeconds,
      durationToleranceSeconds: 2,
      sourceLanguage: 'fr',
      targetLanguage: 'en',
      assetHash: digest,
    });
    assert.equal(lesson.counts.paragraphs, supportedEntry.counts.paragraphs);
    totals.videos += 1;
    totals.paragraphs += lesson.counts.paragraphs;
    totals.sourceWords += lesson.counts.sourceWords;
    totals.targetWords += lesson.counts.targetWords;
  }
  assert.deepEqual(totals, {
    videos: 189,
    paragraphs: 6375,
    sourceWords: 318626,
    targetWords: 294268,
  });
});

test('the supported index contains exactly the locally computed video IDs', (context) => {
  const localRoot = path.resolve(extensionRoot, '..', 'public', 'data', 'youtube');
  if (!fs.existsSync(localRoot)) {
    context.skip('the standalone extension checkout does not include the website lesson library');
    return;
  }
  Object.keys(expectedChannelCounts).forEach((slug) => {
    const computedIds = fs.readdirSync(path.join(localRoot, slug))
      .filter((file) => file.endsWith('.json'))
      .map((file) => path.basename(file, '.json'))
      .sort();
    const supportedIds = Object.entries(index.lessons)
      .filter(([, supportedEntry]) => supportedEntry.channelSlug === slug)
      .map(([supportedVideoId]) => supportedVideoId)
      .sort();
    assert.deepEqual(supportedIds, computedIds, `${slug} must include computed videos only`);
  });
});

test('hydrates every reviewed paragraph and bilingual word cue without reconstruction', () => {
  const lesson = hydrate();
  assert.deepEqual(lesson.counts, {
    paragraphs: 26,
    sourceWords: 1401,
    targetWords: 1328,
  });
  assert.equal(lesson.segments[0].source.startsWith('Bonjour, bienvenue'), true);
  assert.equal(lesson.segments[0].target.startsWith('Hello, welcome'), true);
  assert.equal(lesson.segments.at(-1).source.endsWith('je vais rentrer.'), true);
  assert.equal(lesson.segments.at(-1).target.endsWith("I'm gonna go home."), true);
  assert.ok(lesson.segments.every((segment) => (
    segment.paragraphBoundaryAuthority === 'reviewed-offline'
    && segment.targetTimingAuthority === 'semantic-alignment'
    && core.joinWordTokens(segment.words.map((word) => word.word), 'fr') === segment.source
    && core.joinWordTokens(segment.targetWords.map((word) => word.word), 'en') === segment.target
  )));
});

test('the packaged example preserves the local website lesson exactly when its source is available', (context) => {
  const localSourcePath = path.resolve(
    extensionRoot,
    '..',
    'public',
    'data',
    'youtube',
    'leo',
    `${videoId}.json`,
  );
  if (!fs.existsSync(localSourcePath)) {
    context.skip('the standalone extension checkout does not include the website lesson library');
    return;
  }
  const source = JSON.parse(fs.readFileSync(localSourcePath, 'utf8'));
  assert.equal(payload.segments.length, source.segments.length);
  payload.segments.forEach((segment, segmentIndex) => {
    const original = source.segments[segmentIndex];
    assert.equal(segment.start, original.start);
    assert.equal(segment.end, original.end);
    assert.equal(segment.source, original.french);
    assert.equal(segment.target, original.english);
    assert.deepEqual(segment.words, original.words.map((word) => ([word.word, word.start, word.end])));
    assert.deepEqual(
      segment.targetWords.map(([word, , , sourceTime]) => [word, sourceTime]),
      original.englishPhrases.map((phrase, index) => ([
        original.english.trim().split(/\s+/u)[index],
        original.words[phrase.sourceWordStart].start,
      ])),
    );
  });
});

test('reviewed word timing always selects at most one visible underline', () => {
  const lesson = hydrate();
  lesson.segments.forEach((segment) => {
    segment.words.forEach((word) => {
      const midpoint = word.start + (word.end - word.start) / 2;
      assert.equal(core.findActiveIndices(segment.words, midpoint).length, 1);
    });
    segment.targetWords.forEach((word) => {
      const midpoint = word.start + (word.end - word.start) / 2;
      assert.equal(core.findActiveIndices(segment.targetWords, midpoint).length, 1);
    });
  });
});

test('rejects stale, cross-video, cross-channel, and malformed assets', () => {
  assert.throws(() => hydrate({ videoId: 'different-video' }), /video identity/);
  assert.throws(() => hydrate({ channelId: 'different-channel' }), /channel identity/);
  assert.throws(() => hydrate({}, { durationSeconds: 700, durationToleranceSeconds: 1 }), /duration/);
  assert.throws(() => hydrate({ counts: { ...payload.counts, sourceWords: 1 } }), /counts/);
  const brokenSegments = structuredClone(payload.segments);
  brokenSegments[0].source = 'stale transcript text';
  assert.throws(() => hydrate({ segments: brokenSegments }), /source text and word tokens disagree/);
});

test('the full bilingual example remains tiny enough for extension packaging', () => {
  assert.ok(assetText.length < 120_000, `example asset is ${assetText.length} bytes`);
  assert.ok(assetText.length * 44 < 6_000_000, '44 similarly sized lessons should remain under 6 MB raw');
});

test('the complete four-channel lesson library stays within a modest package budget', () => {
  let rawBytes = fs.statSync(indexPath).size;
  Object.values(index.lessons).forEach((supportedEntry) => {
    rawBytes += fs.statSync(path.join(extensionRoot, supportedEntry.path)).size;
  });
  assert.ok(rawBytes < 25_000_000, `supported library is ${rawBytes} bytes`);
});
