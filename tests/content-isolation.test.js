const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const content = fs.readFileSync(path.resolve(__dirname, '..', 'content.js'), 'utf8');

function methodBody(name, nextName) {
  const start = content.indexOf(`    async ${name}(`);
  const asyncEnd = content.indexOf(`    async ${nextName}(`, start + 1);
  const plainEnd = content.indexOf(`    ${nextName}(`, start + 1);
  const end = [asyncEnd, plainEnd].filter((index) => index > start).sort((a, b) => a - b)[0] ?? -1;
  assert.ok(start >= 0, `${name} must exist`);
  assert.ok(end > start, `${nextName} must follow ${name}`);
  return content.slice(start, end);
}

test('navigation invalidates old loads and clears rows before its first wait', () => {
  const body = methodBody('handleNavigation', 'ensureMounted');
  const invalidate = body.indexOf('this.translationRun += 1');
  const clearRows = body.indexOf('this.segments = []');
  const firstAwait = body.indexOf('await ');

  assert.ok(invalidate >= 0 && invalidate < firstAwait);
  assert.ok(clearRows >= 0 && clearRows < firstAwait);
  assert.match(body, /this\.currentVideoId = videoId/);
});

test('transcript preparation binds results to the initiating video ID', () => {
  const body = methodBody('loadTranscriptFromPage', 'captureEnglishFromPage');

  assert.match(body, /const videoId = this\.currentVideoId/);
  assert.match(body, /mediaId: videoId/);
  assert.match(body, /this\.isLoadCurrent\(videoId, run\)/);
  assert.match(body, /study\.request\.mediaId !== videoId/);
});

test('an exact supported lesson is validated and adopted before any YouTube transcript request', () => {
  const body = methodBody('loadTranscriptFromPage', 'captureEnglishFromPage');
  const supportedRead = body.indexOf('await this.readSupportedLesson(videoId)');
  const captionRead = body.indexOf('await this.loadCaptionsFromPlayer(videoId)');

  assert.ok(supportedRead >= 0 && supportedRead < captionRead);
  assert.match(body, /this\.isLoadCurrent\(videoId, run\)/);
  assert.match(body, /this\.adoptSupportedLesson\(supportedLesson\)/);
});

test('audio results are bound to the active capture session, video, and selected track', () => {
  const start = content.indexOf('    handleAudioMessage(');
  const end = content.indexOf('    handleAudioCaptureState(', start + 1);
  assert.ok(start >= 0 && end > start);
  const body = content.slice(start, end);

  assert.match(body, /message\.sessionId !== this\.audioSession\.sessionId/);
  assert.match(body, /message\.videoId !== this\.currentVideoId/);
  assert.match(body, /message\.audioTrackId !== this\.audioSession\.audioTrackId/);
  assert.match(body, /AUDIO_MAP_PATCH/);
});

test('navigation clears the acoustic session before waiting on the next video', () => {
  const body = methodBody('handleNavigation', 'ensureMounted');
  const clearSession = body.indexOf('this.audioSession = null');
  const resetReducer = body.indexOf('this.acousticReducer?.reset()');
  const firstAwait = body.indexOf('await ');

  assert.ok(clearSession >= 0 && clearSession < firstAwait);
  assert.ok(resetReducer >= 0 && resetReducer < firstAwait);
  assert.ok(body.indexOf('this.supportedLesson = null') < firstAwait);
});

test('reviewed supported lessons cannot be rewritten by asynchronous acoustic evidence', () => {
  const start = content.indexOf('    async applyAcousticEvidence(');
  const end = content.indexOf('    transcriptSignature(', start + 1);
  const body = content.slice(start, end);

  assert.match(body, /if \(this\.supportedLesson \|\|/);
  assert.match(content, /reason: 'supported-offline-lesson'/);
});

test('an inactive SPA navigation cannot reuse the previous video transcript', () => {
  const activateBody = methodBody('activate', 'deactivate');
  const deactivateStart = content.indexOf('    deactivate()');
  const deactivateEnd = content.indexOf('    notifyExtensionState(', deactivateStart + 1);
  const deactivateBody = content.slice(deactivateStart, deactivateEnd);

  assert.match(activateBody, /const previousVideoId = this\.currentVideoId/);
  assert.match(activateBody, /const nextVideoId = core\.extractVideoId\(location\.href\)/);
  assert.match(activateBody, /nextVideoId === previousVideoId/);
  assert.match(deactivateBody, /visibleSignature = this\.transcriptSignature\(this\.extractTranscriptFromPage\(\)\)/);
  assert.match(deactivateBody, /renderedSignature = this\.transcriptSignature\(this\.segments\)/);
  assert.doesNotMatch(deactivateBody, /staleTranscriptSignatures\.clear\(\)/);
  assert.ok(
    deactivateBody.indexOf('visibleSignature') < deactivateBody.indexOf('this.segments = []'),
    'the old transcript signature must be captured before rows are cleared',
  );
});

test('activation resets language-bound state for a newly selected video', () => {
  const body = methodBody('activate', 'deactivate');
  const settings = body.indexOf('await this.loadSettings()');
  const sourceReset = body.indexOf("this.settings.sourceLanguage === 'auto'");
  const targetReset = body.indexOf('this.settings.targetLanguage');
  const translatorReset = body.indexOf('this.releaseTranslator()');

  assert.ok(settings >= 0 && sourceReset > settings);
  assert.ok(targetReset > settings);
  assert.ok(translatorReset > settings);
});

test('an in-page audio-track switch creates a new isolated map identity', () => {
  const body = methodBody('pollSelectedAudioTrack', 'chooseCaptionTrack');

  assert.match(body, /trackOnly: true/);
  assert.match(body, /stableId === previousTrackId/);
  assert.match(body, /this\.staleTranscriptSignatures = new Set/);
  assert.match(body, /this\.segments = \[\]/);
  assert.match(body, /this\.lastAudioLanguageContextSignature = ''/);
  assert.match(body, /await this\.sendAudioLanguageContext\(\)/);
  assert.match(body, /this\.loadTranscriptFromPage/);
  assert.match(content, /Date\.now\(\) \+ 2000/);
});
