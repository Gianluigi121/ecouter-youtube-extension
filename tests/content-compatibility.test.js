const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const content = fs.readFileSync(path.resolve(__dirname, '..', 'content.js'), 'utf8');

function methodBody(name, nextName) {
  const start = content.indexOf(`    async ${name}(`);
  const end = content.indexOf(`    async ${nextName}(`, start + 1);
  assert.ok(start >= 0, `${name} must exist`);
  assert.ok(end > start, `${nextName} must follow ${name}`);
  return content.slice(start, end);
}

test('keeps only branding and language selection in the visible header', () => {
  const start = content.indexOf('<header class="topbar">');
  const end = content.indexOf('</header>', start);
  const header = content.slice(start, end);

  assert.match(header, /class="brand-block"/);
  assert.match(header, /class="language-controls"/);
  assert.doesNotMatch(header, /topbar-actions|data-action=/);
  assert.equal(content.includes('<section class="study-heading">'), false);
  const sourcePopulate = content.match(
    /LANGUAGE_OPTIONS\.forEach\(\(language\) => addOption\(this\.refs\.sourceLanguage, language, languageLabel\(language\)\)\);/gu,
  ) || [];
  assert.equal(sourcePopulate.length, 1, 'source-language options must not be duplicated');
});

test('shows a compact timing-confidence signal outside the stripped header controls', () => {
  const headerStart = content.indexOf('<header class="topbar">');
  const headerEnd = content.indexOf('</header>', headerStart);
  const header = content.slice(headerStart, headerEnd);

  assert.doesNotMatch(header, /data-verification-status/);
  assert.match(content, /data-verification-status/);
  assert.match(content, /Caption estimate/);
  assert.match(content, /Audio verified/);
});

test('respects the audio track selected by the learner while using caption fallbacks', () => {
  const body = methodBody('loadTranscriptFromPage', 'captureEnglishFromPage');
  const captionRead = body.indexOf('await this.loadCaptionsFromPlayer(videoId)');
  const visibleTranscriptFallback = body.indexOf('await this.readFreshTranscriptFromPage(videoId, run)');

  assert.ok(captionRead >= 0);
  assert.ok(visibleTranscriptFallback > captionRead);
  assert.doesNotMatch(content, /trySelectOriginalAudioTrack|ORIGINAL_TRACK_LABEL_PATTERN/);
});

test('uses YouTube default-audio language when the selected-track object is absent', () => {
  const start = content.indexOf('    chooseCaptionTrack(');
  const end = content.indexOf('    async detectSourceLanguage(', start + 1);
  assert.ok(start >= 0 && end > start);
  const context = {
    core: {
      normalizeLanguageTag(value) {
        const candidate = String(value || 'und').replace(/_/gu, '-');
        return candidate === 'und' ? candidate : Intl.getCanonicalLocales(candidate)[0];
      },
      primaryLanguage(value) { return String(value || 'und').split('-')[0].toLowerCase(); },
      inferLanguageFromText(value) {
        return /\b(?:the|and|everyone|welcome)\b/iu.test(String(value)) ? 'en' : 'fr';
      },
    },
    Intl,
  };
  vm.runInNewContext(
    `class TrackProbe {\n${content.slice(start, end)}\n}\nglobalThis.TrackProbe = TrackProbe;`,
    context,
  );
  const probe = new context.TrackProbe();
  probe.settings = { sourceLanguage: 'auto' };
  const french = { languageCode: 'fr', vssId: '.fr', name: 'French' };
  const english = { languageCode: 'en', vssId: '.en', name: 'English' };
  const selected = probe.chooseSourceTrack({
    selectedAudioTrack: null,
    defaultAudioLanguage: 'fr',
    selectedLanguage: 'en',
    selectedVssId: '.en',
    tracks: [english, french],
  });
  assert.equal(selected.languageCode, 'fr');
  assert.equal(probe.chooseSourceTrack({
    selectedAudioTrack: null,
    defaultAudioLanguage: 'fr',
    selectedLanguage: 'en',
    selectedVssId: '.en',
    tracks: [english],
  }), null, 'an English-only caption must not be treated as the French audio source');
  probe.captionLanguageMismatch = false;
  assert.equal(probe.transcriptMatchesAudibleLanguage([
    { source: 'Hello everyone and welcome to the walk in the mountains.' },
  ], {
    selectedAudioTrack: null,
    defaultAudioLanguage: 'fr',
  }), false);
  assert.equal(probe.captionLanguageMismatch, true);
});

test('waits out YouTube prerolls before reading content-video caption metadata', () => {
  const body = methodBody('loadTranscriptFromPage', 'captureEnglishFromPage');
  const contentWait = body.indexOf('await this.waitForContentPlayback(videoId)');
  const captionRead = body.indexOf('await this.loadCaptionsFromPlayer(videoId)');

  assert.ok(contentWait >= 0);
  assert.ok(captionRead > contentWait);
  assert.match(content, /player\.classList\.contains\('ad-showing'\)/);
});

test('auto-detection inspects transcript text before trusting YouTube language metadata', () => {
  const body = methodBody('detectSourceLanguage', 'fetchCaptionTrack');
  const textInference = body.indexOf('core.inferLanguageFromText(sample)');
  const metadataFallback = body.indexOf('this.sourceTrack?.languageCode');

  assert.ok(textInference >= 0);
  assert.ok(metadataFallback > textInference);
  assert.match(body, /detected\?\.confidence/);
});

test('sends strict source, target, and selected-audio context to the acoustic session', () => {
  const start = content.indexOf('    async sendAudioLanguageContext(');
  const end = content.indexOf('    syncAcousticCaptionBaseline(', start + 1);
  assert.ok(start >= 0 && end > start);
  const body = content.slice(start, end);

  assert.match(content, /ecouter:audio-language-context/);
  assert.match(body, /sessionId/);
  assert.match(body, /videoId/);
  assert.match(body, /audioTrackId/);
  assert.match(body, /epochId/);
  assert.match(body, /sourceLanguageHint/);
  assert.match(body, /targetLanguage/);
  assert.match(body, /selectedAudioTrackId/);
  assert.match(body, /audioTrackKind/);
});

test('keeps server-projected bilingual intervals and gates every online fallback on session consent', () => {
  const acousticStart = content.indexOf('    async applyAcousticEvidence(');
  const acousticEnd = content.indexOf('    scheduleAcousticTranslation(', acousticStart + 1);
  const acousticBody = content.slice(acousticStart, acousticEnd);
  const fillStart = content.indexOf('    async fillMissingTranslation(');
  const fillEnd = content.indexOf('    async requestRemoteTranslation(', fillStart + 1);
  const fillBody = content.slice(fillStart, fillEnd);

  assert.match(acousticBody, /Array\.isArray\(segment\.targetWords\) && segment\.targetWords\.length/);
  assert.match(acousticBody, /targetTimingAuthority/);
  assert.match(content, /Target-word timing is an estimated visual projection/);
  assert.match(content, /metadata\?\.selectedAudioTrack\?\.languageCode/);
  assert.match(content, /return this\.chooseCaptionTrack\(tracks, selectedAudioLanguage\)/);
  assert.match(content, /captionLanguageMismatch/);
  assert.match(content, /transcriptMatchesAudibleSource/);
  assert.match(content, /!cues\.length && !this\.captionLanguageMismatch/);
  assert.match(content, /LEGACY_TIMING_OFFSETS_KEY/);
  assert.doesNotMatch(content, /video\.currentTime \+ this\.timingOffset|time - this\.timingOffset/);
  assert.match(acousticBody, /!result\.wordCount && !result\.bilingualChanged/);
  assert.match(acousticBody, /updateCaptionTranslations\(this\.segments\)/);
  assert.match(content, /segment\.bilingualRevision/);
  assert.match(content, /segment\.target/);
  assert.match(fillBody, /!completedLocally && this\.canUseOnlineService\(\)/);
  assert.doesNotMatch(fillBody, /settings\.onlineMaps/);
  assert.match(content, /this\.onlineServiceAuthorized = Boolean\(message\.cloudUploadEnabled/);
  assert.match(content, /allowRemote: this\.canUseOnlineService\(\)/);
  assert.match(content, /if \(!this\.currentStudy \|\| !this\.canUseOnlineService\(\)\) return false/);
});

test('recreates the on-device translator when audio corrects the source language', () => {
  const acousticStart = content.indexOf('    async applyAcousticEvidence(');
  const acousticEnd = content.indexOf('    scheduleAcousticTranslation(', acousticStart + 1);
  const acousticBody = content.slice(acousticStart, acousticEnd);
  const translateStart = content.indexOf('    async translateAll(');
  const translateBody = content.slice(translateStart);

  assert.match(content, /this\.translatorPair = ''/);
  assert.match(content, /currentTranslatorPair\(\)/);
  assert.match(acousticBody, /sourceLanguageChanged/);
  assert.match(acousticBody, /this\.translationRun \+= 1/);
  assert.match(acousticBody, /this\.releaseTranslator\(\)/);
  assert.match(acousticBody, /this\.lastAudioLanguageContextSignature = ''/);
  assert.match(acousticBody, /this\.sendAudioLanguageContext\(\)/);
  assert.match(translateBody, /this\.translatorPair !== translatorPair/);
  assert.match(translateBody, /this\.translatorPair = translatorPair/);
});

test('fingerprints committed audio paragraphs so cloud translation can fill captionless English', () => {
  const acousticStart = content.indexOf('    async applyAcousticEvidence(');
  const acousticEnd = content.indexOf('    scheduleAcousticTranslation(', acousticStart + 1);
  const body = content.slice(acousticStart, acousticEnd);

  assert.match(body, /this\.pipeline\.prepare\(\{/);
  assert.match(body, /provider: 'youtube'/);
  assert.match(body, /trackId: this\.audioSession\.audioTrackId/);
  assert.match(body, /cues: normalizedSegments/);
  assert.match(body, /allowRemote: false/);
  assert.match(body, /this\.currentStudy = preparedStudy/);
});
