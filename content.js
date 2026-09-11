(function startEcouterStudyMode() {
  'use strict';

  const CONTROLLER_KEY = '__ecouterYoutubeStudyMode';
  const existing = globalThis[CONTROLLER_KEY];
  if (existing) {
    void existing.toggle();
    return;
  }

  const core = globalThis.EcouterCore;
  if (!core) throw new Error('Écouter transcript utilities were not loaded.');
  const pipelineModule = globalThis.EcouterStudyPipeline;
  if (!pipelineModule) throw new Error('Écouter study pipeline was not loaded.');
  const acousticCore = globalThis.EcouterAcousticCore || null;
  const acousticClient = globalThis.EcouterAcousticClient || null;
  const config = globalThis.EcouterConfig || {};

  const LANGUAGE_OPTIONS = [
    'ar', 'bg', 'bn', 'cs', 'da', 'de', 'el', 'en', 'es', 'fi', 'fr', 'he', 'hi',
    'hr', 'hu', 'id', 'it', 'ja', 'kn', 'ko', 'lt', 'mr', 'nl', 'no', 'pl', 'pt',
    'ro', 'ru', 'sk', 'sl', 'sv', 'ta', 'te', 'th', 'tr', 'uk', 'vi', 'zh', 'zh-Hant',
  ];

  const DEFAULT_SETTINGS = {
    showEnglish: true,
    followAudio: true,
    focusMode: true,
    miniPlayer: true,
    sourceLanguage: 'auto',
    targetLanguage: 'en',
    onlineMaps: false,
    dictationMode: false,
    loopParagraph: false,
  };

  const SETTINGS_SCHEMA_VERSION = 7;
  const CAPTION_DATA_REQUEST = 'ecouter:get-caption-data';
  const EXTENSION_STATE_REQUEST = 'ecouter:set-action-state';
  const STUDY_API_REQUEST = 'ecouter:study-api';
  const STUDY_API_PERMISSION_REQUEST = 'ecouter:request-study-api-permission';
  const AUDIO_CAPTURE_STATE = 'ecouter:audio-capture-state';
  const AUDIO_CAPTURE_STOP_REQUEST = 'ecouter:audio-capture-stop-request';
  const AUDIO_CAPTURE_STATUS_REQUEST = 'ecouter:audio-capture-status-request';
  const AUDIO_CLOCK_STATE = 'ecouter:audio-clock-state';
  const AUDIO_LOCAL_TRANSCRIPT = 'ecouter:audio-local-transcript';
  const AUDIO_LOCAL_TRANSCRIPTION_STATE = 'ecouter:audio-local-transcription-state';
  const AUDIO_MAP_PATCH = 'ecouter:audio-map-patch';
  const AUDIO_TRANSPORT_STATE = 'ecouter:audio-transport-state';
  const AUDIO_LANGUAGE_CONTEXT = 'ecouter:audio-language-context';
  const TRANSLATION_MAP_CACHE_KEY = 'ecouterTranslationMapsV1';
  const DICTATION_PROGRESS_KEY = 'ecouterDictationProgressV1';
  const LEGACY_TIMING_OFFSETS_KEY = 'ecouterTimingOffsetsV2';
  const TRANSLATION_CACHE_LIMIT = 64;
  const CONTENT_PLAYBACK_WAIT_MS = 30000;
  const CHANNEL_TIMING_MAP_PATH = 'channel-maps/leo.json';
  const SUPPORTED_LESSON_INDEX_PATH = 'supported-lessons/index.json';
  let channelTimingMapPromise = null;
  let supportedLessonIndexPromise = null;
  const supportedLessonPromises = new Map();

  const TRANSCRIPT_SEGMENT_SELECTOR = [
    'ytd-transcript-segment-renderer',
    'transcript-segment-view-model',
    '.transcript-segment-view-model',
  ].join(', ');

  const TRANSCRIPT_PANEL_SELECTOR = [
    'ytd-engagement-panel-section-list-renderer[target-id*="transcript" i]',
    'ytd-engagement-panel-section-list-renderer[data-target-id*="transcript" i]',
  ].join(', ');

  const TRANSCRIPT_TIMESTAMP_SELECTOR = [
    '.ytwTranscriptSegmentViewModelTimestamp',
    '.segment-timestamp',
    '[class*="segment-timestamp"]',
  ].join(', ');

  const TRANSCRIPT_TEXT_SELECTOR = [
    '.yt-core-attributed-string[role="text"]',
    '.ytAttributedStringHost[role="text"]',
    'span[role="text"]',
    '.segment-text',
    'yt-formatted-string.segment-text',
    '[class*="segment-text"]',
    '.yt-core-attributed-string',
    '.ytAttributedStringHost',
  ].join(', ');

  const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

  function languageLabel(language) {
    const code = core.normalizeLanguageTag(language);
    try {
      return new Intl.DisplayNames([navigator.language || 'en'], { type: 'language' }).of(code) || code;
    } catch {
      return code;
    }
  }

  function createLocalTranslationRepository() {
    return {
      async getTranslation(id) {
        const stored = await chrome.storage.local.get(TRANSLATION_MAP_CACHE_KEY);
        return stored[TRANSLATION_MAP_CACHE_KEY]?.[id]?.map || null;
      },
      async putTranslation(map) {
        if (!map?.id) return;
        const stored = await chrome.storage.local.get(TRANSLATION_MAP_CACHE_KEY);
        const cache = stored[TRANSLATION_MAP_CACHE_KEY] || {};
        cache[map.id] = { updatedAt: Date.now(), map };
        const trimmed = Object.fromEntries(
          Object.entries(cache)
            .sort(([, left], [, right]) => (right.updatedAt || 0) - (left.updatedAt || 0))
            .slice(0, TRANSLATION_CACHE_LIMIT),
        );
        await chrome.storage.local.set({ [TRANSLATION_MAP_CACHE_KEY]: trimmed });
      },
    };
  }

  function createRemoteTranslationRepository() {
    const request = async (action, body = null, jobId = '') => {
      const response = await chrome.runtime.sendMessage({
        type: STUDY_API_REQUEST,
        action,
        body,
        jobId,
        timeout: action === 'lookup'
          ? Number(config.onlineLookupTimeoutMs) || 2500
          : Number(config.onlineGenerationTimeoutMs) || 20000,
      });
      if (!response?.ok && response?.statusCode !== 404) {
        throw new Error(response?.error || 'The online StudyMap service is unavailable.');
      }
      return response?.data || null;
    };
    return {
      async getTranslation(identity) {
        const result = await request('lookup', identity);
        return result?.translationMap || null;
      },
      async requestTranslation(payload) {
        let result = await request('generate', payload);
        if (result?.translationMap) return result;
        const jobId = result?.jobId;
        if (!jobId) return result;
        const deadline = Date.now() + (Number(config.onlineGenerationTimeoutMs) || 20000);
        while (Date.now() < deadline) {
          await delay(1200);
          result = await request('job', null, jobId);
          if (result?.status === 'ready' && result.translationMap) return result;
          if (result?.status === 'failed') throw new Error(result.error || 'Online translation failed.');
        }
        return { status: 'queued', jobId };
      },
    };
  }

  class EcouterController {
    constructor() {
      this.active = false;
      this.settings = { ...DEFAULT_SETTINGS };
      this.segments = [];
      this.rows = [];
      this.activeIndex = -1;
      this.activeFrenchIndex = [];
      this.activeEnglishIndex = [];
      this.loopIndex = -1;
      this.browsingTranscript = false;
      this.currentVideoId = '';
      this.host = null;
      this.shadow = null;
      this.refs = {};
      this.video = null;
      this.videoAbort = null;
      this.abort = null;
      this.frame = 0;
      this.maintenanceTimer = 0;
      this.playerObserver = null;
      this.playerSentinel = null;
      this.playerContainer = null;
      this.playerPastViewport = false;
      this.miniClose = null;
      this.pageStyle = null;
      this.translator = null;
      this.translatorPair = '';
      this.translationRun = 0;
      this.navigationRun = 0;
      this.captionMetadata = null;
      this.paragraphSource = '';
      this.currentStudy = null;
      this.supportedLesson = null;
      this.sourceLanguage = 'und';
      this.targetLanguage = 'en';
      this.sourceTrack = null;
      this.timingOffset = 0;
      this.verificationState = 'estimated';
      this.audioSession = null;
      this.audioTranslationTimer = 0;
      this.lastAcousticSignature = '';
      this.acousticRenderRun = 0;
      this.lastAudioLanguageContextSignature = '';
      this.audioTrackContext = null;
      this.captionLanguageMismatch = false;
      this.audioTrackPollPending = false;
      this.nextAudioTrackPollAt = 0;
      this.lastSessionProgressSignature = '';
      // The optional-service origin permission is granted only from the
      // disclosure-rich Options page. A fresh activation snapshots that
      // choice for this capture; a configured URL alone is never consent.
      this.onlineServiceAuthorized = false;
      this.staleTranscriptSignatures = new Set();
      this.acousticReducer = acousticCore && acousticClient?.AcousticTranscriptReducer
        ? new acousticClient.AcousticTranscriptReducer({ acousticCore })
        : null;
      this.pipeline = new pipelineModule.StudyPipeline({
        localRepository: createLocalTranslationRepository(),
        remoteRepository: createRemoteTranslationRepository(),
      });
      chrome.runtime.onMessage.addListener((message) => this.handleAudioMessage(message));
    }

    async toggle() {
      if (this.active) this.deactivate();
      else await this.activate();
    }

    async activate() {
      if (this.active) return;
      this.active = true;
      this.abort = new AbortController();
      const previousVideoId = this.currentVideoId;
      const nextVideoId = core.extractVideoId(location.href);
      if (nextVideoId === previousVideoId) this.staleTranscriptSignatures.clear();
      this.currentVideoId = nextVideoId;

      if (!this.currentVideoId) {
        this.active = false;
        this.notifyExtensionState(false);
        return;
      }

      await this.loadSettings();
      await this.loadTimingOffset();
      if (!this.active) return;
      this.sourceLanguage = this.settings.sourceLanguage === 'auto'
        ? 'und'
        : core.normalizeLanguageTag(this.settings.sourceLanguage);
      this.targetLanguage = core.normalizeLanguageTag(this.settings.targetLanguage || 'en');
      this.releaseTranslator();

      this.installPageStyles();
      await this.mountInterface();
      if (!this.active || !this.host) return;

      this.bindInterface();
      this.applySettings();
      this.connectVideo();
      this.observePlayer();
      this.bindPageEvents();
      this.updateVideoHeading();
      this.notifyExtensionState(true);
      void this.requestAudioCaptureState();
      void this.loadTranscriptFromPage({ preferCache: true });
      this.maintenanceTimer = window.setInterval(() => this.maintain(), 1000);
    }

    deactivate() {
      if (!this.active) {
        this.notifyExtensionState(false);
        return;
      }
      this.active = false;
      this.notifyExtensionState(false);
      const visibleSignature = this.transcriptSignature(this.extractTranscriptFromPage());
      const renderedSignature = this.transcriptSignature(this.segments);
      this.staleTranscriptSignatures = new Set([
        ...this.staleTranscriptSignatures,
        visibleSignature,
        renderedSignature,
      ].filter(Boolean));
      window.clearTimeout(this.audioTranslationTimer);
      this.audioTranslationTimer = 0;
      this.translationRun += 1;
      this.navigationRun += 1;
      this.abort?.abort();
      this.abort = null;
      this.disconnectVideo();
      window.clearInterval(this.maintenanceTimer);
      this.maintenanceTimer = 0;
      this.stopPlayerObserver();
      this.setMiniPlayer(false);
      this.playerContainer = null;
      this.playerPastViewport = false;
      document.documentElement.classList.remove('ecouter-focus-mode');
      this.pageStyle?.remove();
      this.pageStyle = null;
      this.host?.remove();
      this.host = null;
      this.shadow = null;
      this.refs = {};
      this.rows = [];
      this.segments = [];
      this.activeIndex = -1;
      this.activeFrenchIndex = [];
      this.activeEnglishIndex = [];
      this.loopIndex = -1;
      this.browsingTranscript = false;
      this.releaseTranslator();
      this.captionMetadata = null;
      this.paragraphSource = '';
      this.currentStudy = null;
      this.supportedLesson = null;
      this.sourceTrack = null;
      this.audioSession = null;
      this.lastAcousticSignature = '';
      this.acousticRenderRun += 1;
      this.lastAudioLanguageContextSignature = '';
      this.audioTrackContext = null;
      this.audioTrackPollPending = false;
      this.nextAudioTrackPollAt = 0;
      this.onlineServiceAuthorized = false;
      this.acousticReducer?.reset();
    }

    notifyExtensionState(active) {
      const message = chrome.runtime.sendMessage({
        type: EXTENSION_STATE_REQUEST,
        active: Boolean(active),
        videoId: this.currentVideoId,
      });
      message?.catch?.(() => undefined);
    }

    releaseTranslator() {
      try {
        this.translator?.destroy?.();
      } catch {
        // Chrome may already have reclaimed the previous language-pair model.
      }
      this.translator = null;
      this.translatorPair = '';
    }

    currentTranslatorPair() {
      return `${core.normalizeLanguageTag(this.sourceLanguage)}>${core.normalizeLanguageTag(this.targetLanguage)}`;
    }

    canUseOnlineService() {
      return Boolean(config.studyMapApiBaseUrl && this.onlineServiceAuthorized);
    }

    async requestAudioCaptureState() {
      if (!this.active || !config.audioVerificationEnabled || !this.acousticReducer) return;
      try {
        const response = await chrome.runtime.sendMessage({ type: AUDIO_CAPTURE_STATUS_REQUEST });
        const state = response?.state || response?.data || response;
        if (state?.type === AUDIO_CAPTURE_STATE) this.handleAudioCaptureState(state);
      } catch (error) {
        console.debug('Écouter audio verification is not available in this Chrome session.', error);
        if (this.segments.length) this.setVerificationState('unavailable');
      }
    }

    async stopAudioForSupportedLesson(sessionId = '') {
      try {
        await chrome.runtime.sendMessage({
          type: AUDIO_CAPTURE_STOP_REQUEST,
          reason: 'supported-offline-lesson',
          sessionId: String(sessionId || ''),
        });
      } catch (error) {
        console.debug('Écouter could not stop redundant audio capture for the supported lesson.', error);
      }
    }

    handleAudioMessage(message) {
      if (!this.active || !message || typeof message !== 'object') return false;
      if (message.type === AUDIO_CAPTURE_STATE) {
        this.handleAudioCaptureState(message);
        return false;
      }
      if (!this.audioSession || message.sessionId !== this.audioSession.sessionId
        || message.videoId !== this.currentVideoId
        || (message.audioTrackId && message.audioTrackId !== this.audioSession.audioTrackId)) return false;
      if (message.type === AUDIO_CLOCK_STATE) {
        this.acousticReducer?.setEpoch(message.epochId ?? message.state?.currentEpochId);
        return false;
      }
      if (message.type === AUDIO_LOCAL_TRANSCRIPT || message.type === AUDIO_MAP_PATCH) {
        void this.applyAcousticEvidence(message.patch
          ? { ...message, ...message.patch }
          : message.mapPatch
            ? { ...message, ...message.mapPatch }
            : message);
        return false;
      }
      if (message.type === AUDIO_LOCAL_TRANSCRIPTION_STATE
        || message.type === 'ecouter:audio-local-transcript-state') {
        if (['unavailable', 'error'].includes(message.state)
          && !config.studyMapApiBaseUrl && this.segments.length) {
          this.setVerificationState('unavailable', 'Audio transcription is unavailable, so caption timing remains active.');
        }
        return false;
      }
      if (message.type === AUDIO_TRANSPORT_STATE && ['error', 'degraded'].includes(message.state)
        && !config.localAudioTranscriptionEnabled && this.segments.length) {
        this.setVerificationState('unavailable', message.error
          || 'The audio-verification service is unavailable; caption timing remains active.');
      }
      return false;
    }

    handleAudioCaptureState(message) {
      if (!this.active) return;
      if (!message.active) {
        this.onlineServiceAuthorized = false;
        const pageVideoId = core.extractVideoId(location.href);
        if (message.reason === 'navigation' && pageVideoId
          && message.videoId && pageVideoId !== message.videoId) {
          // A new video is a new consent/session boundary. Closing the old UI
          // also prevents the next toolbar click from toggling a stale active
          // controller off immediately after capture starts.
          this.deactivate();
          return;
        }
        if (!message.sessionId || message.sessionId === this.audioSession?.sessionId) {
          this.audioSession = null;
          this.acousticReducer?.reset();
          if (this.supportedLesson) {
            this.setVerificationState(
              'reviewed',
              'This exact video uses packaged, reviewed lesson data from the local website library.',
            );
            return;
          }
          this.setVerificationState(
            this.segments.length ? 'unavailable' : 'estimated',
            this.segments.length
              ? 'Audio verification stopped; the visible transcript still follows its caption anchors.'
              : 'Activate Écouter again to listen for a transcript.',
          );
        }
        return;
      }
      if (!message.sessionId || message.videoId !== this.currentVideoId) return;
      if (this.supportedLesson) {
        this.audioSession = null;
        this.acousticReducer?.reset();
        this.setVerificationState(
          'reviewed',
          'This exact video uses packaged, reviewed lesson data from the local website library.',
        );
        void this.stopAudioForSupportedLesson(message.sessionId);
        return;
      }
      this.onlineServiceAuthorized = Boolean(message.cloudUploadEnabled && config.studyMapApiBaseUrl);
      const next = {
        sessionId: String(message.sessionId),
        videoId: String(message.videoId),
        audioTrackId: String(message.audioTrackId || 'youtube:active'),
        epochId: Number(message.epochId) || 0,
      };
      if (next.sessionId !== this.audioSession?.sessionId) {
        this.audioSession = next;
        this.lastAudioLanguageContextSignature = '';
        this.acousticReducer?.startSession(next);
        this.syncAcousticCaptionBaseline();
      } else {
        this.audioSession = next;
        this.acousticReducer?.setEpoch(next.epochId);
      }
      this.setVerificationState('listening', 'Écouter is checking the playing audio against the transcript.');
      void this.sendAudioLanguageContext();
      if (this.onlineServiceAuthorized && this.segments.some((segment) => !segment.target)) {
        void this.fillMissingTranslation();
      }
    }

    selectedAudioTrackContext() {
      const selected = this.captionMetadata?.selectedAudioTrack || {};
      const stableId = String(
        selected.id || selected.trackId || selected.audioTrackId || this.audioTrackContext?.id || '',
      ).trim();
      const kind = selected.kind
        || (selected.isOriginal === true ? 'original' : '')
        || (selected.isDub === true ? 'dub' : '')
        || this.audioTrackContext?.kind
        || '';
      const language = core.normalizeLanguageTag(
        selected.languageCode
          || selected.language
          || this.audioTrackContext?.language
          || this.captionMetadata?.defaultAudioLanguage
          || this.sourceLanguage
          || 'und',
      );
      return {
        stableId,
        kind: ['original', 'dub'].includes(kind) ? kind : '',
        language,
      };
    }

    async sendAudioLanguageContext() {
      if (!this.active || !this.audioSession) return;
      const session = { ...this.audioSession };
      const track = this.selectedAudioTrackContext();
      const sourceLanguageHint = core.normalizeLanguageTag(this.sourceLanguage || 'und');
      const targetLanguage = core.normalizeLanguageTag(this.targetLanguage || 'en');
      this.acousticReducer?.setTargetLanguage(targetLanguage);
      const signature = JSON.stringify([
        session.sessionId,
        session.epochId,
        sourceLanguageHint,
        targetLanguage,
        track.stableId,
        track.kind,
        track.language,
      ]);
      if (signature === this.lastAudioLanguageContextSignature) return;
      this.lastAudioLanguageContextSignature = signature;
      try {
        const response = await chrome.runtime.sendMessage({
          type: AUDIO_LANGUAGE_CONTEXT,
          sessionId: session.sessionId,
          videoId: session.videoId,
          audioTrackId: session.audioTrackId,
          epochId: session.epochId,
          sourceLanguageHint,
          targetLanguage,
          selectedAudioTrackId: track.stableId,
          audioTrackKind: track.kind,
          audioTrackLanguage: track.language,
        });
        if (!response?.ok && !response?.stale) {
          this.lastAudioLanguageContextSignature = '';
          console.debug('Écouter could not update the audio language context.', response?.error);
        }
      } catch (error) {
        this.lastAudioLanguageContextSignature = '';
        console.debug('Écouter could not update the audio language context.', error);
      }
    }

    syncAcousticCaptionBaseline() {
      if (this.supportedLesson || !this.acousticReducer || !this.audioSession || !this.segments.length) return;
      this.acousticReducer.setTargetLanguage(this.targetLanguage);
      this.acousticReducer.setCaptions(this.segments, this.sourceLanguage);
      void this.sendAudioLanguageContext();
    }

    acousticRenderSignature(segments) {
      return (segments || []).map((segment) => [
        segment.id,
        segment.source,
        segment.target,
        segment.bilingualRevision,
        Number(segment.start).toFixed(3),
        Number(segment.end).toFixed(3),
        (segment.words || []).map((word) => `${Number(word.start).toFixed(3)}:${Number(word.end).toFixed(3)}`).join(','),
        (segment.targetWords || []).map((word) => [
          word.id,
          word.word || word.text,
          Number(word.start).toFixed(3),
          Number(word.end).toFixed(3),
        ].join(':')).join(','),
      ].join('|')).join('\n');
    }

    async applyAcousticEvidence(message) {
      if (this.supportedLesson || !this.acousticReducer || !this.audioSession || !this.active) return;
      this.acousticReducer.setTargetLanguage(this.targetLanguage);
      this.acousticReducer.updateCaptionTranslations(this.segments);
      const videoId = this.currentVideoId;
      const input = {
        ...message,
        sessionId: message.sessionId || message.context?.clientSessionId || this.audioSession.sessionId,
        videoId: message.videoId || message.context?.videoId || this.audioSession.videoId,
        audioTrackId: message.audioTrackId || message.context?.audioTrackId || this.audioSession.audioTrackId,
        epochId: message.epochId ?? message.context?.epochId ?? this.audioSession.epochId,
      };
      if ((!input.sourceLanguage || input.sourceLanguage === 'und') && (input.text || input.transcript)) {
        const inferredLanguage = core.inferLanguageFromText(input.text || input.transcript);
        input.sourceLanguage = inferredLanguage || 'und';
        if (inferredLanguage && !Number(input.languageConfidence)) input.languageConfidence = 0.72;
      }
      const result = this.acousticReducer.ingest(input);
      if (!result.accepted || !this.isVideoCurrent(videoId)) return;
      const snapshot = result.snapshot;
      if (snapshot.sourceLanguage && snapshot.sourceLanguage !== 'und') {
        const detectedSourceLanguage = core.normalizeLanguageTag(snapshot.sourceLanguage);
        const sourceLanguageChanged = detectedSourceLanguage !== this.sourceLanguage;
        if (sourceLanguageChanged) {
          // A translator is tied to the exact source/target pair it was
          // created for. Wrong-language captions must not leave an old model
          // translating the replacement audio transcript.
          this.translationRun += 1;
          this.releaseTranslator();
          this.lastAudioLanguageContextSignature = '';
        }
        this.sourceLanguage = detectedSourceLanguage;
        this.acousticReducer.sourceLanguage = this.sourceLanguage;
        this.updateLanguageInterface();
        if (sourceLanguageChanged) void this.sendAudioLanguageContext();
      }
      this.setVerificationState(
        snapshot.status,
        snapshot.status === 'verified'
          ? `${snapshot.verifiedWordCount} word intervals were validated by audio forced alignment.`
          : snapshot.captionRejected
            ? 'The available caption language did not match the speech, so the audio transcript is now authoritative.'
            : `${snapshot.audioWordCount} audio-derived words are being reconciled; unverified caption timing remains visible.`,
      );
      if (!result.wordCount && !result.bilingualChanged) return;
      if (snapshot.captionBaselineActive && result.wordCount
        && !result.reconciliation?.matched && !result.bilingualChanged) return;

      const nextSegments = this.acousticReducer.renderableSegments().map((segment) => {
        const words = Array.isArray(segment.words) ? segment.words : [];
        const start = words[0]?.start ?? segment.start;
        const end = words.at(-1)?.end ?? segment.end;
        const targetWords = Array.isArray(segment.targetWords) && segment.targetWords.length
          ? segment.targetWords
          : segment.target
            ? core.buildAnchoredWordCues(segment.target, words, start, end, this.targetLanguage)
            : [];
        return {
          ...segment,
          start,
          end,
          targetWords,
          englishWords: targetWords,
          targetTimingAuthority: segment.bilingualRevision && segment.bilingualCoverage >= 1
            ? 'semantic-alignment'
            : segment.target
              ? 'estimated-token-warp'
              : '',
        };
      });
      if (!nextSegments.length || !this.isVideoCurrent(videoId)) return;
      const signature = this.acousticRenderSignature(nextSegments);
      if (signature === this.lastAcousticSignature) return;
      this.lastAcousticSignature = signature;
      const renderRun = ++this.acousticRenderRun;
      this.paragraphSource = snapshot.captionBaselineActive
        ? 'audio-reconciled-captions'
        : 'audio-transcription';
      const normalizedSegments = core.normalizeSegments(nextSegments, this.video?.duration);
      let preparedStudy = null;
      try {
        preparedStudy = await this.pipeline.prepare({
          provider: 'youtube',
          mediaId: videoId,
          trackId: this.audioSession.audioTrackId,
          title: this.captionMetadata?.title || this.refs.title?.textContent || '',
          sourceLanguage: this.sourceLanguage,
          targetLanguage: this.targetLanguage,
          cues: normalizedSegments,
          allowRemote: false,
          translationSource: normalizedSegments.every((segment) => segment.target)
            ? 'acoustic-bilingual-map'
            : '',
        });
      } catch (error) {
        console.debug('Écouter could not fingerprint the current audio-derived paragraphs.', error);
      }
      if (!this.isVideoCurrent(videoId) || renderRun !== this.acousticRenderRun) return;
      this.currentStudy = preparedStudy;
      this.segments = preparedStudy?.paragraphs || normalizedSegments;
      this.renderRows();
      this.setStatus(
        snapshot.captionBaselineActive
          ? `${result.reconciliation.matched} caption words in the latest window matched to the playing audio.`
          : snapshot.captionRejected
            ? `Ignored the mismatched YouTube caption track; ${this.segments.length} audio-derived ${languageLabel(this.sourceLanguage)} paragraph${this.segments.length === 1 ? '' : 's'} ready.`
            : `${this.segments.length} audio-derived ${languageLabel(this.sourceLanguage)} paragraph${this.segments.length === 1 ? '' : 's'} ready.`,
        snapshot.status === 'verified' ? 'ready' : 'working',
      );
      if (!this.segments.every((segment) => segment.target)) this.scheduleAcousticTranslation();
    }

    scheduleAcousticTranslation() {
      window.clearTimeout(this.audioTranslationTimer);
      this.audioTranslationTimer = window.setTimeout(() => {
        this.audioTranslationTimer = 0;
        if (this.active && this.segments.length) void this.fillMissingTranslation();
      }, 900);
    }

    async loadSettings() {
      try {
        const stored = await chrome.storage.local.get(['ecouterSettings', 'ecouterSettingsSchema']);
        const storedSchema = Number(stored.ecouterSettingsSchema) || 0;
        this.settings = { ...DEFAULT_SETTINGS, ...(stored.ecouterSettings || {}) };
        if (storedSchema !== SETTINGS_SCHEMA_VERSION) {
          if (storedSchema < 5) {
            this.settings.showEnglish = true;
            this.settings.followAudio = true;
            this.settings.onlineMaps = false;
            this.settings.dictationMode = false;
            this.settings.loopParagraph = false;
          }
          if (storedSchema < 6) this.settings.focusMode = true;
          if (storedSchema < 7) this.settings.miniPlayer = true;
          await chrome.storage.local.set({
            ecouterSettings: this.settings,
            ecouterSettingsSchema: SETTINGS_SCHEMA_VERSION,
          });
        }
      } catch {
        this.settings = { ...DEFAULT_SETTINGS };
      }
    }

    saveSettings() {
      void chrome.storage.local.set({
        ecouterSettings: this.settings,
        ecouterSettingsSchema: SETTINGS_SCHEMA_VERSION,
      });
    }

    async loadTimingOffset() {
      // Manual global offsets belonged to the removed debug controls and can
      // corrupt piecewise/audio-verified timing invisibly after an upgrade.
      // Always ignore and best-effort delete that legacy cache.
      this.timingOffset = 0;
      try {
        await chrome.storage.local.remove?.(LEGACY_TIMING_OFFSETS_KEY);
      } catch {
        // Storage cleanup is optional; the value is never read or applied.
      }
    }

    isVideoCurrent(videoId) {
      return core.isCurrentMediaLoad({
        active: this.active,
        requestedVideoId: videoId,
        currentVideoId: this.currentVideoId,
        locationUrl: location.href,
      });
    }

    isLoadCurrent(videoId, run) {
      return core.isCurrentMediaLoad({
        active: this.active,
        requestedVideoId: videoId,
        currentVideoId: this.currentVideoId,
        locationUrl: location.href,
        requestedRun: run,
        currentRun: this.translationRun,
      });
    }

    transcriptSignature(segments) {
      return (segments || [])
        .map((segment) => String(segment.source || segment.french || segment.text || '').trim())
        .filter(Boolean)
        .join(' ')
        .normalize('NFC')
        .replace(/\s+/gu, ' ')
        .trim();
    }

    async readFreshTranscriptFromPage(videoId, run, attempts = 4) {
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        if (!this.isLoadCurrent(videoId, run)) return [];
        const segments = this.extractTranscriptFromPage();
        const signature = this.transcriptSignature(segments);
        if (segments.length && !this.staleTranscriptSignatures.has(signature)) {
          return segments;
        }
        if (attempt + 1 < attempts) await delay(400);
      }
      return [];
    }

    async findMountPoint() {
      for (let attempt = 0; attempt < 24; attempt += 1) {
        const primary = document.querySelector('ytd-watch-flexy #primary-inner')
          || document.querySelector('ytd-watch-flexy #primary');
        if (primary) return primary;
        await delay(200);
      }
      return document.querySelector('ytd-watch-flexy') || document.body;
    }

    async mountInterface() {
      const mountPoint = await this.findMountPoint();
      if (!this.active || !mountPoint) return;

      const previousHost = document.getElementById('ecouter-extension-root');
      previousHost?.remove();

      this.host = document.createElement('section');
      this.host.id = 'ecouter-extension-root';
      this.host.setAttribute('aria-label', 'Écouter YouTube study mode');
      this.shadow = this.host.attachShadow({ mode: 'open' });

      const style = document.createElement('style');
      try {
        const response = await fetch(chrome.runtime.getURL('content.css'), { cache: 'no-store' });
        if (!response.ok) throw new Error(`Stylesheet request failed with ${response.status}.`);
        style.textContent = await response.text();
      } catch (error) {
        console.error('Écouter could not load its packaged stylesheet.', error);
        style.textContent = ':host{display:block;margin:24px 0;font:16px system-ui}.ecouter-app{padding:24px;background:white;border:1px solid #ccd6e4}';
      }

      const app = document.createElement('div');
      app.className = 'ecouter-app';
      app.innerHTML = `
        <header class="topbar">
          <div class="brand-block">
            <strong class="brand">Écouter<em>!</em></strong>
            <span>YouTube study mode</span>
          </div>
          <div class="language-controls" aria-label="Study languages">
            <label><span>From</span><select data-source-language aria-label="Transcript language"></select></label>
            <b aria-hidden="true">→</b>
            <label><span>To</span><select data-target-language aria-label="Translation language"></select></label>
          </div>
          <span class="screen-reader-status" data-status role="status" aria-live="polite">Looking for the transcript…</span>
        </header>

        <div class="study-strip">
          <div class="session-overview">
            <span class="session-mark" aria-hidden="true">▶</span>
            <span class="session-copy">
              <small>Listening session</small>
              <strong data-session-progress-title>One line at a time</strong>
              <span data-session-progress-detail>Preparing your transcript…</span>
            </span>
          </div>
          <div class="session-meter">
            <div class="session-meter-meta">
              <span data-session-progress-count>0%</span>
              <small class="verification-chip" data-verification-status data-state="estimated">Caption estimate</small>
            </div>
            <div class="session-meter-track" data-session-progress role="progressbar" aria-label="Listening progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
              <span data-session-progress-bar></span>
            </div>
          </div>
          <div class="study-actions">
            <button type="button" class="focus-toggle" data-setting="focusMode" aria-pressed="true">
              <span class="focus-toggle-mark" aria-hidden="true"></span>
              <span class="focus-toggle-copy">
                <strong data-focus-label>Focus mode</strong>
                <small data-focus-detail>YouTube panels hidden</small>
              </span>
            </button>
            <button type="button" class="focus-toggle mini-player-toggle" data-setting="miniPlayer" aria-pressed="true">
              <span class="focus-toggle-mark" aria-hidden="true"></span>
              <span class="focus-toggle-copy">
                <strong>Mini player</strong>
                <small data-mini-player-detail>Appears while reading</small>
              </span>
            </button>
          </div>
        </div>

        <div class="column-headings">
          <span class="time-heading">Time</span>
          <span data-source-heading>Source</span>
          <span class="english-column" data-target-heading>Translation</span>
        </div>

        <section class="transcript" aria-label="Synchronized bilingual transcript">
          <div class="empty-state" data-empty>
            <div class="empty-mark" data-language-mark>→ EN</div>
            <h3>Preparing this video’s transcript</h3>
            <p>Écouter opens YouTube’s transcript automatically when the video provides one. If it is unavailable, you can paste an SRT/VTT file instead.</p>
            <div class="empty-actions">
              <button type="button" data-action="empty-refresh">Try transcript again</button>
              <button type="button" class="secondary" data-action="empty-import">Paste SRT/VTT instead</button>
            </div>
          </div>
          <div class="transcript-rows" data-rows></div>
        </section>

        <button type="button" class="return-current" data-action="return-current" hidden>Back to current line</button>

        <div class="modal-backdrop" data-modal hidden>
          <section class="import-modal" role="dialog" aria-modal="true" aria-labelledby="ecouter-import-title">
            <div class="modal-heading">
              <div>
                <span class="eyebrow">LOCAL IMPORT</span>
                <h3 id="ecouter-import-title">Paste a timestamped transcript</h3>
              </div>
              <button type="button" class="icon-button" data-action="cancel-import" aria-label="Close import dialog">×</button>
            </div>
            <p>Paste SRT, WebVTT, or copied transcript text containing timestamps. It stays local unless you approved the configured online service when activating Écouter.</p>
            <textarea data-import-text spellcheck="false" placeholder="00:00:01.000 --> 00:00:04.000&#10;Bonjour et bienvenue…"></textarea>
            <p class="import-error" data-import-error role="alert"></p>
            <div class="modal-actions">
              <button type="button" class="quiet-button" data-action="cancel-import">Cancel</button>
              <button type="button" class="translate-button" data-action="confirm-import">Use transcript</button>
            </div>
          </section>
        </div>
      `;

      this.shadow.append(style, app);
      const below = mountPoint.querySelector(':scope > #below') || mountPoint.querySelector('#below');
      mountPoint.insertBefore(this.host, below || null);
      this.collectRefs();
      this.populateLanguageControls();
      this.updateLanguageInterface();
    }

    collectRefs() {
      const find = (selector) => this.shadow?.querySelector(selector) || null;
      this.refs = {
        app: find('.ecouter-app'),
        title: find('[data-video-title]'),
        status: find('[data-status]'),
        empty: find('[data-empty]'),
        rows: find('[data-rows]'),
        translate: find('[data-action="translate"]'),
        captureTarget: find('[data-action="capture-english"]'),
        sourceLanguage: find('[data-source-language]'),
        targetLanguage: find('[data-target-language]'),
        sourceHeading: find('[data-source-heading]'),
        targetHeading: find('[data-target-heading]'),
        targetToggle: find('[data-target-toggle]'),
        languageMark: find('[data-language-mark]'),
        returnCurrent: find('[data-action="return-current"]'),
        modal: find('[data-modal]'),
        importText: find('[data-import-text]'),
        importError: find('[data-import-error]'),
        verificationStatus: find('[data-verification-status]'),
        sessionProgress: find('[data-session-progress]'),
        sessionProgressBar: find('[data-session-progress-bar]'),
        sessionProgressTitle: find('[data-session-progress-title]'),
        sessionProgressDetail: find('[data-session-progress-detail]'),
        sessionProgressCount: find('[data-session-progress-count]'),
        focusToggle: find('[data-setting="focusMode"]'),
        focusLabel: find('[data-focus-label]'),
        focusDetail: find('[data-focus-detail]'),
        miniPlayerToggle: find('[data-setting="miniPlayer"]'),
        miniPlayerDetail: find('[data-mini-player-detail]'),
      };
    }

    setVerificationState(state, detail = '') {
      const supported = new Set(['estimated', 'listening', 'provisional', 'verified', 'reviewed', 'unavailable']);
      this.verificationState = supported.has(state) ? state : 'estimated';
      if (!this.refs.verificationStatus) return;
      const labels = {
        estimated: 'Caption estimate',
        listening: 'Listening',
        provisional: 'Checking audio',
        verified: 'Audio verified',
        reviewed: 'Reviewed offline',
        unavailable: 'Caption only',
      };
      this.refs.verificationStatus.dataset.state = this.verificationState;
      this.refs.verificationStatus.textContent = labels[this.verificationState];
      this.refs.verificationStatus.title = detail || {
        estimated: 'Word timing is estimated from the available caption cues.',
        listening: 'Écouter is comparing the playing audio with the transcript.',
        provisional: 'A provisional audio transcript is being aligned.',
        verified: 'These word intervals were checked against the playing audio.',
        reviewed: 'This exact video uses packaged paragraph, source-word, and bilingual mapping data from the reviewed lesson library.',
        unavailable: 'Audio verification is unavailable; caption timing remains active.',
      }[this.verificationState];
    }

    bindInterface() {
      const signal = this.abort.signal;
      const on = (selector, event, handler) => {
        this.shadow.querySelectorAll(selector).forEach((element) => {
          element.addEventListener(event, handler, { signal });
        });
      };

      on('[data-action="close"]', 'click', () => this.deactivate());
      on('[data-action="refresh"], [data-action="empty-refresh"]', 'click', () => void this.loadTranscriptFromPage());
      on('[data-action="import"], [data-action="empty-import"]', 'click', () => this.openImport());
      on('[data-action="cancel-import"]', 'click', () => this.closeImport());
      on('[data-action="confirm-import"]', 'click', () => void this.confirmImport());
      on('[data-action="capture-english"]', 'click', () => void this.captureEnglishFromPage());
      on('[data-action="translate"]', 'click', () => void this.translateAll());
      on('[data-action="return-current"]', 'click', () => this.returnToCurrentLine());
      on('[data-setting]', 'click', (event) => {
        const setting = event.currentTarget.dataset.setting;
        if (!(setting in DEFAULT_SETTINGS)) return;
        void this.toggleSetting(setting);
      });
      on('[data-source-language]', 'change', (event) => {
        this.settings.sourceLanguage = event.currentTarget.value;
        this.saveSettings();
        void this.reloadForLanguageChange();
      });
      on('[data-target-language]', 'change', (event) => {
        this.settings.targetLanguage = event.currentTarget.value;
        this.saveSettings();
        void this.reloadForLanguageChange();
      });

      this.refs.modal.addEventListener('click', (event) => {
        if (event.target === this.refs.modal) this.closeImport();
      }, { signal });
    }

    populateLanguageControls() {
      if (!this.refs.sourceLanguage || !this.refs.targetLanguage) return;
      const addOption = (select, value, label) => {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = label;
        select.append(option);
      };
      this.refs.sourceLanguage.replaceChildren();
      addOption(this.refs.sourceLanguage, 'auto', 'Auto-detect');
      LANGUAGE_OPTIONS.forEach((language) => addOption(this.refs.sourceLanguage, language, languageLabel(language)));
      this.refs.targetLanguage.replaceChildren();
      LANGUAGE_OPTIONS.forEach((language) => addOption(this.refs.targetLanguage, language, languageLabel(language)));
      this.refs.sourceLanguage.value = this.settings.sourceLanguage || 'auto';
      this.refs.targetLanguage.value = this.settings.targetLanguage || 'en';
    }

    async toggleSetting(setting) {
      const next = !this.settings[setting];
      if (setting === 'onlineMaps' && next) {
        if (!config.studyMapApiBaseUrl) {
          this.setStatus('Online maps are not configured in this development build; local mapping is still active.', 'waiting');
          return;
        }
        const permission = await chrome.runtime.sendMessage({ type: STUDY_API_PERMISSION_REQUEST });
        if (!permission?.ok) {
          this.setStatus(permission?.error || 'Online-map access was not enabled.', 'error');
          return;
        }
      }
      this.settings[setting] = next;
      if (setting === 'loopParagraph' && !next) this.loopIndex = -1;
      if (setting === 'loopParagraph' && next) this.loopIndex = this.activeIndex;
      this.saveSettings();
      this.applySettings();
      if (setting === 'onlineMaps' && next && this.segments.length) {
        void this.loadTranscriptFromPage();
      }
    }

    async reloadForLanguageChange() {
      this.translationRun += 1;
      this.currentStudy = null;
      this.supportedLesson = null;
      this.sourceTrack = null;
      this.sourceLanguage = this.settings.sourceLanguage === 'auto'
        ? 'und'
        : core.normalizeLanguageTag(this.settings.sourceLanguage);
      this.targetLanguage = core.normalizeLanguageTag(this.settings.targetLanguage || 'en');
      this.releaseTranslator();
      this.updateLanguageInterface();
      this.lastAudioLanguageContextSignature = '';
      void this.sendAudioLanguageContext();
      await this.loadTranscriptFromPage();
    }

    bindPageEvents() {
      const signal = this.abort.signal;
      const pauseFollowing = () => {
        if (this.activeIndex >= 0 && this.settings.followAudio) this.setBrowsingTranscript(true);
      };
      window.addEventListener('wheel', pauseFollowing, { passive: true, capture: true, signal });
      window.addEventListener('touchstart', pauseFollowing, { passive: true, capture: true, signal });
      window.addEventListener('keydown', (event) => {
        const target = event.target;
        if (target?.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target?.tagName || '')) return;
        if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(event.key)) pauseFollowing();
      }, { signal });
      window.addEventListener('yt-navigate-finish', () => void this.handleNavigation(), { signal });
      document.addEventListener('fullscreenchange', () => {
        this.setMiniPlayer(this.shouldShowMiniPlayer());
      }, { signal });
    }

    installPageStyles() {
      document.querySelector('style[data-ecouter-page-style]')?.remove();
      this.pageStyle = document.createElement('style');
      this.pageStyle.dataset.ecouterPageStyle = 'true';
      this.pageStyle.textContent = `
        #ecouter-extension-root { display: block !important; width: 100% !important; margin: 28px 0 34px !important; contain: layout style; }
        html.ecouter-focus-mode ytd-watch-flexy #comments,
        html.ecouter-focus-mode ytd-watch-flexy #related,
        html.ecouter-focus-mode ytd-watch-flexy #secondary,
        html.ecouter-focus-mode ytd-engagement-panel-section-list-renderer[target-id*="transcript" i],
        html.ecouter-focus-mode ytd-engagement-panel-section-list-renderer[data-target-id*="transcript" i] { display: none !important; }
        html.ecouter-focus-mode ytd-watch-flexy #columns { width: 100% !important; justify-content: center !important; }
        html.ecouter-focus-mode ytd-watch-flexy #primary { flex: 1 1 100% !important; width: 100% !important; min-width: 0 !important; max-width: none !important; margin: 0 auto !important; }
        html.ecouter-focus-mode ytd-watch-flexy #primary-inner { width: 100% !important; max-width: 1180px !important; margin: 0 auto !important; }
        [data-ecouter-mini-player="true"] {
          position: fixed !important;
          right: 18px !important;
          bottom: 18px !important;
          left: auto !important;
          top: auto !important;
          z-index: 2147483645 !important;
          width: min(336px, calc(100vw - 36px)) !important;
          min-width: 0 !important;
          max-width: 336px !important;
          height: 189px !important;
          min-height: 0 !important;
          max-height: 189px !important;
          aspect-ratio: 16 / 9 !important;
          isolation: isolate !important;
          margin: 0 !important;
          padding: 0 !important;
          overflow: hidden !important;
          border: 1px solid rgba(255, 255, 255, .26) !important;
          border-radius: 14px !important;
          background: #081120 !important;
          box-shadow: 0 18px 50px rgba(4, 13, 30, .34) !important;
        }
        [data-ecouter-mini-player="true"] ytd-player,
        [data-ecouter-mini-player="true"] ytd-player > #container,
        [data-ecouter-mini-player="true"] #movie_player,
        [data-ecouter-mini-player="true"] .html5-video-container {
          position: absolute !important;
          inset: 0 !important;
          display: block !important;
          width: 100% !important;
          min-width: 0 !important;
          max-width: none !important;
          height: 100% !important;
          min-height: 0 !important;
          max-height: none !important;
        }
        [data-ecouter-mini-player="true"] video.html5-main-video {
          position: absolute !important;
          inset: 0 !important;
          display: block !important;
          visibility: visible !important;
          width: 100% !important;
          min-width: 0 !important;
          max-width: 100% !important;
          height: 100% !important;
          min-height: 0 !important;
          max-height: 100% !important;
          margin: auto !important;
          opacity: 1 !important;
          transform: none !important;
          object-fit: contain !important;
        }
        #ecouter-mini-close {
          position: absolute !important;
          top: 7px !important;
          right: 7px !important;
          bottom: auto !important;
          left: auto !important;
          z-index: 2147483647 !important;
          display: grid !important;
          width: 36px !important;
          height: 36px !important;
          place-items: center !important;
          padding: 0 !important;
          border: 1px solid rgba(255,255,255,.5) !important;
          border-radius: 50% !important;
          background: rgba(5,16,35,.88) !important;
          color: white !important;
          font: 24px/1 system-ui !important;
          cursor: pointer !important;
          box-shadow: 0 4px 16px rgba(0,0,0,.24) !important;
        }
        #ecouter-mini-close:hover { background: rgba(5,16,35,.98) !important; }
        #ecouter-mini-close:focus-visible { outline: 3px solid #8ab4ff !important; outline-offset: 2px !important; }
        @media (max-width: 720px) {
          #ecouter-extension-root { margin-top: 18px !important; }
          [data-ecouter-mini-player="true"] { right: 10px !important; bottom: 10px !important; width: min(288px, calc(100vw - 20px)) !important; max-width: 288px !important; height: 162px !important; max-height: 162px !important; }
        }
      `;
      document.documentElement.append(this.pageStyle);
    }

    applySettings() {
      if (!this.refs.app) return;
      this.refs.app.classList.toggle('hide-english', !this.settings.showEnglish);
      this.refs.app.classList.toggle('dictation-mode', Boolean(this.settings.dictationMode));
      document.documentElement.classList.toggle('ecouter-focus-mode', this.settings.focusMode);
      this.shadow.querySelectorAll('[data-setting]').forEach((button) => {
        const enabled = Boolean(this.settings[button.dataset.setting]);
        button.setAttribute('aria-pressed', String(enabled));
        button.classList.toggle('is-on', enabled);
      });
      const focusEnabled = Boolean(this.settings.focusMode);
      if (this.refs.focusToggle) {
        this.refs.focusToggle.setAttribute(
          'aria-label',
          focusEnabled ? 'Show YouTube side panels' : 'Hide YouTube side panels',
        );
        this.refs.focusToggle.title = focusEnabled
          ? 'Show YouTube transcript, recommendations, and comments'
          : 'Hide YouTube side panels and comments while studying';
      }
      if (this.refs.focusLabel) {
        this.refs.focusLabel.textContent = focusEnabled ? 'Focus mode' : 'YouTube panels';
      }
      if (this.refs.focusDetail) {
        this.refs.focusDetail.textContent = focusEnabled
          ? 'YouTube panels hidden'
          : 'Transcript and suggestions visible';
      }
      const miniPlayerEnabled = Boolean(this.settings.miniPlayer);
      if (this.refs.miniPlayerToggle) {
        this.refs.miniPlayerToggle.setAttribute(
          'aria-label',
          miniPlayerEnabled ? 'Disable mini video player' : 'Enable mini video player',
        );
        this.refs.miniPlayerToggle.title = miniPlayerEnabled
          ? 'Keep a small video in the lower-right corner while reading'
          : 'Keep the video in its normal position';
      }
      if (this.refs.miniPlayerDetail) {
        this.refs.miniPlayerDetail.textContent = miniPlayerEnabled
          ? 'Appears while reading'
          : 'Stays with the page';
      }
      const onlineSetting = this.shadow.querySelector('[data-online-setting]');
      if (onlineSetting) onlineSetting.hidden = !config.studyMapApiBaseUrl;
      if (this.refs.sourceLanguage) this.refs.sourceLanguage.value = this.settings.sourceLanguage || 'auto';
      if (this.refs.targetLanguage) this.refs.targetLanguage.value = this.settings.targetLanguage || 'en';
      this.updateLanguageInterface();
      this.setVerificationState(this.verificationState);
      if (!this.settings.followAudio) this.setBrowsingTranscript(false);
      if (!this.settings.miniPlayer) this.setMiniPlayer(false);
      else if (this.playerPastViewport) this.setMiniPlayer(this.shouldShowMiniPlayer());
    }

    updateLanguageInterface() {
      const source = this.sourceLanguage !== 'und'
        ? this.sourceLanguage
        : this.settings.sourceLanguage !== 'auto'
          ? this.settings.sourceLanguage
          : 'und';
      const target = this.settings.targetLanguage || 'en';
      const sourceName = source === 'und' ? 'Source' : languageLabel(source);
      const targetName = languageLabel(target);
      if (this.refs.sourceHeading) this.refs.sourceHeading.textContent = sourceName;
      if (this.refs.targetHeading) this.refs.targetHeading.textContent = `${targetName} translation`;
      if (this.refs.targetToggle) this.refs.targetToggle.textContent = targetName;
      if (this.refs.languageMark) {
        const sourceCode = source === 'und' ? 'AUTO' : core.primaryLanguage(source).toUpperCase();
        this.refs.languageMark.textContent = `${sourceCode} / ${core.primaryLanguage(target).toUpperCase()}`;
      }
      if (this.refs.translate && !this.refs.translate.disabled) {
        this.refs.translate.textContent = this.segments.some((segment) => segment.target || segment.english)
          ? `${targetName} ready`
          : `Translate to ${targetName}`;
      }
      if (this.refs.captureTarget) this.refs.captureTarget.textContent = `Capture ${targetName}`;
    }

    connectVideo() {
      const nextVideo = document.querySelector('video.html5-main-video') || document.querySelector('video');
      if (!nextVideo || nextVideo === this.video) return;
      this.disconnectVideo();
      this.video = nextVideo;
      this.videoAbort = new AbortController();
      const signal = this.videoAbort.signal;
      const update = () => this.updatePlayback();
      this.video.addEventListener('timeupdate', update, { signal });
      this.video.addEventListener('seeking', update, { signal });
      this.video.addEventListener('loadedmetadata', update, { signal });
      this.video.addEventListener('durationchange', update, { signal });
      this.video.addEventListener('play', () => this.startFrameLoop(), { signal });
      this.video.addEventListener('pause', () => this.stopFrameLoop(), { signal });
      if (!this.video.paused) this.startFrameLoop();
      this.updatePlayback();
    }

    disconnectVideo() {
      this.videoAbort?.abort();
      this.videoAbort = null;
      this.stopFrameLoop();
      this.video = null;
    }

    startFrameLoop() {
      this.stopFrameLoop();
      const tick = () => {
        if (!this.active || !this.video || this.video.paused) return;
        this.updatePlayback();
        this.frame = window.requestAnimationFrame(tick);
      };
      this.frame = window.requestAnimationFrame(tick);
    }

    stopFrameLoop() {
      window.cancelAnimationFrame(this.frame);
      this.frame = 0;
    }

    async readSupportedLesson(videoId = this.currentVideoId) {
      if (!videoId) return null;
      const requestedSource = this.settings.sourceLanguage || 'auto';
      const requestedTarget = core.normalizeLanguageTag(this.settings.targetLanguage || 'en');
      if ((requestedSource !== 'auto' && core.primaryLanguage(requestedSource) !== 'fr')
        || core.primaryLanguage(requestedTarget) !== 'en') return null;

      if (!supportedLessonIndexPromise) {
        supportedLessonIndexPromise = fetch(chrome.runtime.getURL(SUPPORTED_LESSON_INDEX_PATH), { cache: 'no-store' })
          .then(async (response) => {
            if (!response.ok) throw new Error(`Supported lesson index request failed with ${response.status}.`);
            const index = await response.json();
            if (index?.schemaVersion !== 1 || !index.lessons || typeof index.lessons !== 'object') {
              throw new Error('The supported lesson index is invalid.');
            }
            return index;
          })
          .catch((error) => {
            supportedLessonIndexPromise = null;
            console.warn('Écouter could not load the packaged supported lesson index.', error);
            return null;
          });
      }
      const index = await supportedLessonIndexPromise;
      if (!index || !this.isVideoCurrent(videoId)) return null;
      const entry = index.lessons[videoId];
      if (!entry) return null;
      const assetPath = String(entry.path || '');
      if (!/^supported-lessons\/[\p{L}\p{N}._/-]+\.json$/u.test(assetPath) || assetPath.includes('..')) {
        console.warn('Écouter rejected an unsafe supported lesson path.');
        return null;
      }

      if (!supportedLessonPromises.has(videoId)) {
        const promise = fetch(chrome.runtime.getURL(assetPath), { cache: 'no-store' })
          .then(async (response) => {
            if (!response.ok) throw new Error(`Supported lesson request failed with ${response.status}.`);
            const text = await response.text();
            const digest = await core.sha256(text);
            if (!entry.sha256 || digest !== entry.sha256) {
              throw new Error('The supported lesson checksum does not match its index.');
            }
            return core.hydrateSupportedLesson(JSON.parse(text), {
              videoId,
              channelId: String(entry.channelId || ''),
              durationSeconds: this.video?.duration,
              durationToleranceSeconds: 2,
              sourceLanguage: 'fr',
              targetLanguage: 'en',
              assetHash: digest,
            });
          })
          .catch((error) => {
            supportedLessonPromises.delete(videoId);
            console.warn(`Écouter rejected the packaged lesson for ${videoId}.`, error);
            return null;
          });
        supportedLessonPromises.set(videoId, promise);
      }
      const lesson = await supportedLessonPromises.get(videoId);
      return this.isVideoCurrent(videoId) ? lesson : null;
    }

    adoptSupportedLesson(lesson) {
      const videoId = this.currentVideoId;
      this.supportedLesson = lesson;
      this.sourceLanguage = lesson.sourceLanguage;
      this.targetLanguage = lesson.targetLanguage;
      this.sourceTrack = null;
      this.paragraphSource = 'supported-offline-lesson';
      this.segments = lesson.segments;
      this.currentStudy = {
        request: {
          provider: 'youtube',
          mediaId: videoId,
          sourceLanguage: lesson.sourceLanguage,
          targetLanguage: lesson.targetLanguage,
        },
        baseMap: { id: `supported:${lesson.assetHash || lesson.datasetVersion}:${videoId}` },
        paragraphs: this.segments,
        paragraphSource: this.paragraphSource,
        translationSource: this.paragraphSource,
      };
      const capturedSessionId = this.audioSession?.sessionId || '';
      this.audioSession = null;
      this.onlineServiceAuthorized = false;
      this.lastAcousticSignature = '';
      this.lastAudioLanguageContextSignature = '';
      this.acousticReducer?.reset();
      this.updateLanguageInterface();
      this.staleTranscriptSignatures.clear();
      this.renderRows();
      this.setVerificationState(
        'reviewed',
        'This exact video uses its packaged, reviewed paragraph and bilingual word map.',
      );
      this.setStatus(
        `${this.segments.length} bilingual paragraphs loaded from the reviewed ${lesson.channelName || 'local website'} lesson library.`,
        'ready',
      );
      void this.stopAudioForSupportedLesson(capturedSessionId);
    }

    async readSupportedTimingMap(videoId = this.currentVideoId) {
      if (!videoId) return null;
      if (!channelTimingMapPromise) {
        channelTimingMapPromise = fetch(chrome.runtime.getURL(CHANNEL_TIMING_MAP_PATH))
          .then((response) => {
            if (!response.ok) throw new Error(`Timing map request failed with ${response.status}.`);
            return response.json();
          })
          .catch((error) => {
            channelTimingMapPromise = null;
            console.warn('Écouter could not load the packaged channel timing map.', error);
            return null;
          });
      }
      const map = await channelTimingMapPromise;
      if (!this.isVideoCurrent(videoId)) return null;
      const videoMap = map?.videos?.[videoId];
      return videoMap ? { ...videoMap, schemaVersion: map.schemaVersion } : null;
    }

    async requestCaptionMetadata(videoId = this.currentVideoId, { trackOnly = false } = {}) {
      try {
        const response = await chrome.runtime.sendMessage({
          type: CAPTION_DATA_REQUEST,
          trackOnly: Boolean(trackOnly),
        });
        if (!response?.ok || response.data?.videoId !== videoId || !this.isVideoCurrent(videoId)) return null;
        return response.data;
      } catch (error) {
        console.warn('Écouter could not read caption tracks from the YouTube player.', error);
        return null;
      }
    }

    async pollSelectedAudioTrack() {
      if (!this.active || !this.audioSession || this.audioTrackPollPending) return;
      const videoId = this.currentVideoId;
      this.audioTrackPollPending = true;
      try {
        const metadata = await this.requestCaptionMetadata(videoId, { trackOnly: true });
        if (!metadata || !this.isVideoCurrent(videoId)) return;
        const selected = metadata.selectedAudioTrack;
        const stableId = String(selected?.id || '').trim();
        if (!stableId) return;
        const previousTrackId = this.selectedAudioTrackContext().stableId;
        this.audioTrackContext = {
          id: stableId,
          kind: selected.kind || '',
          language: core.normalizeLanguageTag(selected.languageCode || 'und'),
        };
        this.captionMetadata = {
          ...(this.captionMetadata || {}),
          defaultAudioLanguage: metadata.defaultAudioLanguage
            || this.captionMetadata?.defaultAudioLanguage
            || '',
          selectedAudioTrack: selected,
        };
        if (!previousTrackId) {
          this.lastAudioLanguageContextSignature = '';
          await this.sendAudioLanguageContext();
          return;
        }
        if (stableId === previousTrackId) return;

        // A YouTube audio-track change is a new map identity even though the
        // watch URL did not change. Hide the old transcript immediately and
        // drive the background's existing identity-restart handshake.
        const visibleSignature = this.transcriptSignature(this.extractTranscriptFromPage());
        const renderedSignature = this.transcriptSignature(this.segments);
        this.staleTranscriptSignatures = new Set([
          ...this.staleTranscriptSignatures,
          visibleSignature,
          renderedSignature,
        ].filter(Boolean));
        this.translationRun += 1;
        this.acousticRenderRun += 1;
        this.sourceTrack = null;
        this.currentStudy = null;
        this.supportedLesson = null;
        this.segments = [];
        this.lastAcousticSignature = '';
        this.sourceLanguage = this.settings.sourceLanguage === 'auto'
          ? 'und'
          : core.normalizeLanguageTag(this.settings.sourceLanguage);
        this.releaseTranslator();
        this.renderRows();
        this.setStatus('The YouTube audio track changed. Building a separate synchronized map…', 'working');
        this.lastAudioLanguageContextSignature = '';
        await this.sendAudioLanguageContext();
        if (this.isVideoCurrent(videoId)) void this.loadTranscriptFromPage({ preferCache: true });
      } finally {
        this.audioTrackPollPending = false;
      }
    }

    chooseCaptionTrack(tracks, language) {
      const prefix = language.toLocaleLowerCase('en');
      return [...tracks]
        .filter((track) => {
          const code = String(track.languageCode || '').toLocaleLowerCase('en');
          const vssId = String(track.vssId || '').toLocaleLowerCase('en');
          return code === prefix || code.startsWith(`${prefix}-`) || vssId.includes(`.${prefix}`);
        })
        .sort((left, right) => Number(left.kind === 'asr') - Number(right.kind === 'asr'))[0] || null;
    }

    chooseSourceTrack(metadata) {
      const tracks = metadata?.tracks || [];
      const requested = this.settings.sourceLanguage || 'auto';
      if (requested !== 'auto') return this.chooseCaptionTrack(tracks, requested);
      const selectedAudioLanguage = this.audibleLanguageHint(metadata);
      if (selectedAudioLanguage !== 'und') {
        // The audible track is the source authority. Never render an English
        // selected/only caption as French merely because YouTube exposed it
        // first; wait for audio ASR when no matching caption exists.
        return this.chooseCaptionTrack(tracks, selectedAudioLanguage);
      }
      return tracks.find((track) => track.vssId && track.vssId === metadata.selectedVssId)
        || (metadata.selectedLanguage ? this.chooseCaptionTrack(tracks, metadata.selectedLanguage) : null)
        || (metadata.defaultAudioLanguage ? this.chooseCaptionTrack(tracks, metadata.defaultAudioLanguage) : null)
        || tracks.find((track) => track.isDefault)
        || tracks[0]
        || null;
    }

    audibleLanguageHint(metadata = this.captionMetadata) {
      return core.normalizeLanguageTag(
        metadata?.selectedAudioTrack?.languageCode || metadata?.defaultAudioLanguage || 'und',
      );
    }

    transcriptMatchesAudibleLanguage(segments, metadata = this.captionMetadata) {
      if (this.settings.sourceLanguage !== 'auto') return true;
      const audibleLanguage = this.audibleLanguageHint(metadata);
      if (audibleLanguage === 'und') return true;
      const sample = (segments || [])
        .slice(0, 18)
        .map((segment) => segment.source || segment.french || segment.text || '')
        .join(' ')
        .slice(0, 6000);
      const inferred = core.inferLanguageFromText(sample);
      if (!inferred || core.primaryLanguage(inferred) === core.primaryLanguage(audibleLanguage)) return true;
      this.captionLanguageMismatch = true;
      return false;
    }

    async detectSourceLanguage(segments) {
      const configured = this.settings.sourceLanguage || 'auto';
      if (configured !== 'auto') return core.normalizeLanguageTag(configured);
      const sample = segments.slice(0, 18).map((segment) => segment.source).join(' ').slice(0, 6000);
      const inferred = core.inferLanguageFromText(sample);
      if (inferred) return core.normalizeLanguageTag(inferred);
      const fromTrack = this.sourceTrack?.languageCode || this.captionMetadata?.selectedLanguage;
      const metadataLanguage = fromTrack ? core.normalizeLanguageTag(fromTrack) : 'und';
      const DetectorApi = globalThis.LanguageDetector;
      if (!DetectorApi || !sample) return metadataLanguage;
      try {
        const availability = await DetectorApi.availability();
        if (!['available', 'readily'].includes(availability)) return metadataLanguage;
        const detector = await DetectorApi.create();
        const result = await detector.detect(sample);
        detector.destroy?.();
        const detected = result?.[0];
        return Number(detected?.confidence) >= 0.45
          ? core.normalizeLanguageTag(detected.detectedLanguage || metadataLanguage)
          : metadataLanguage;
      } catch {
        return metadataLanguage;
      }
    }

    async fetchCaptionTrack(track, targetLanguage = '') {
      const url = new URL(track.baseUrl);
      url.searchParams.set('fmt', 'json3');
      if (targetLanguage) url.searchParams.set('tlang', targetLanguage);
      const response = await fetch(url.href, { credentials: 'include', cache: 'no-store' });
      if (!response.ok) throw new Error(`YouTube captions returned ${response.status}.`);
      const body = await response.text();
      if (!body.trim()) throw new Error('YouTube returned an empty caption track.');
      return core.parseJson3Captions(JSON.parse(body), targetLanguage || track.languageCode || 'und');
    }

    async loadCaptionsFromPlayer(videoId = this.currentVideoId) {
      const metadata = await this.requestCaptionMetadata(videoId);
      if (!metadata) return [];
      if (!this.isVideoCurrent(videoId)) return [];
      this.captionMetadata = metadata;
      this.lastAudioLanguageContextSignature = '';
      void this.sendAudioLanguageContext();

      const sourceTrack = this.chooseSourceTrack(metadata);
      this.sourceTrack = sourceTrack;
      const selectedAudioLanguage = this.audibleLanguageHint(metadata);
      const selectedCaptionLanguage = core.normalizeLanguageTag(metadata.selectedLanguage || 'und');
      this.captionLanguageMismatch = this.settings.sourceLanguage === 'auto'
        && selectedAudioLanguage !== 'und'
        && selectedCaptionLanguage !== 'und'
        && core.primaryLanguage(selectedAudioLanguage) !== core.primaryLanguage(selectedCaptionLanguage)
        && !sourceTrack;
      this.targetLanguage = core.normalizeLanguageTag(this.settings.targetLanguage || 'en');
      const sourceLabel = this.settings.sourceLanguage === 'auto'
        ? sourceTrack?.name || 'source-language'
        : languageLabel(this.settings.sourceLanguage);
      this.setStatus(`Loading timestamped ${sourceLabel} cues from YouTube…`, 'working');
      let source = [];
      if (sourceTrack) {
        try {
          source = await this.fetchCaptionTrack(sourceTrack);
        } catch (error) {
          console.debug('Écouter is falling back from the caption track to YouTube’s transcript response.', error);
        }
      }
      const transcriptMatchesAudibleSource = selectedAudioLanguage === 'und'
        || (selectedCaptionLanguage !== 'und'
          && core.primaryLanguage(selectedAudioLanguage) === core.primaryLanguage(selectedCaptionLanguage));
      if (!source.length && transcriptMatchesAudibleSource) {
        source = core.parseYoutubeTranscriptResponse(metadata.transcript);
      }
      if (!this.isVideoCurrent(videoId)) return [];
      if (!source.length && sourceTrack) {
        const transcriptReason = metadata.transcript
          ? 'the transcript response contained no readable cue rows'
          : metadata.transcriptError || 'the transcript endpoint was unavailable';
        throw new Error(transcriptReason);
      }
      if (!source.length) return [];

      this.sourceLanguage = await this.detectSourceLanguage(source);
      if (!this.isVideoCurrent(videoId)) return [];
      this.updateLanguageInterface();
      this.lastAudioLanguageContextSignature = '';
      void this.sendAudioLanguageContext();
      let target = [];
      const targetTrack = this.chooseCaptionTrack(metadata.tracks, this.targetLanguage);
      try {
        if (targetTrack && targetTrack !== sourceTrack) target = await this.fetchCaptionTrack(targetTrack);
        else if (sourceTrack && core.primaryLanguage(this.sourceLanguage) !== core.primaryLanguage(this.targetLanguage)) {
          // YouTube often serves translated tracks even when isTranslatable is
          // absent from a newer player response, so the request is worth trying.
          target = await this.fetchCaptionTrack(sourceTrack, this.targetLanguage);
        }
      } catch (error) {
        console.warn('Écouter loaded source cues but not the optional target-language track.', error);
      }

      if (!this.isVideoCurrent(videoId)) return [];

      return target.length ? core.alignTranslationSegments(source, target, this.targetLanguage) : source;
    }

    async waitForContentPlayback(videoId = this.currentVideoId, timeoutMilliseconds = CONTENT_PLAYBACK_WAIT_MS) {
      const deadline = Date.now() + timeoutMilliseconds;
      let contentStableSince = 0;
      while (Date.now() < deadline) {
        if (!this.isVideoCurrent(videoId)) return false;
        const player = document.querySelector('#movie_player');
        if (player && !player.classList.contains('ad-showing')) {
          if (!contentStableSince) contentStableSince = Date.now();
          if (Date.now() - contentStableSince >= 500) return true;
        } else {
          contentStableSince = 0;
        }
        await delay(250);
      }
      return this.isVideoCurrent(videoId);
    }

    findTranscriptRoot() {
      const panels = [...document.querySelectorAll(TRANSCRIPT_PANEL_SELECTOR)];
      const hasSegments = (panel) => Boolean(panel.querySelector(TRANSCRIPT_SEGMENT_SELECTOR));
      return panels.find((panel) => (
        panel.getAttribute('visibility') === 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED'
        && hasSegments(panel)
      )) || panels.find((panel) => panel.offsetParent && hasSegments(panel))
        || panels.find(hasSegments)
        || document;
    }

    findVisibleElement(selectors) {
      for (const selector of selectors) {
        const element = [...document.querySelectorAll(selector)]
          .find((candidate) => candidate.offsetParent !== null);
        if (element) return element;
      }
      return null;
    }

    waitForTranscriptSegments(timeoutMilliseconds = 8000) {
      const hasReadableRows = () => this.extractTranscriptFromPage().length > 0;
      if (hasReadableRows()) return Promise.resolve(true);
      return new Promise((resolve) => {
        let settled = false;
        const finish = (found) => {
          if (settled) return;
          settled = true;
          observer.disconnect();
          window.clearTimeout(timer);
          resolve(found);
        };
        const observer = new MutationObserver(() => {
          if (hasReadableRows()) finish(true);
        });
        const timer = window.setTimeout(() => finish(false), timeoutMilliseconds);
        observer.observe(document.body, { childList: true, subtree: true });
      });
    }

    async openTranscriptPanel() {
      if (this.extractTranscriptFromPage().length) return true;

      // The transcript lives beside the player. Keep it available while the
      // fallback opens, even when an older saved Focus-page setting was on.
      const restoreFocusMode = Boolean(this.settings.focusMode);
      document.documentElement.classList.remove('ecouter-focus-mode');
      try {
        const expandedPanel = [...document.querySelectorAll(TRANSCRIPT_PANEL_SELECTOR)]
          .find((panel) => panel.getAttribute('visibility') === 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED');
        if (expandedPanel && await this.waitForTranscriptSegments(3500)) return true;

        const transcriptButtonSelectors = [
          'ytd-video-description-transcript-section-renderer button',
          'button[aria-label="Show transcript" i]',
          'ytd-button-renderer button[aria-label*="transcript" i]',
        ];
        let transcriptButton = null;
        for (let attempt = 0; attempt < 15 && !transcriptButton; attempt += 1) {
          transcriptButton = this.findVisibleElement(transcriptButtonSelectors);
          if (transcriptButton) break;
          const expandButton = this.findVisibleElement([
            '#description-inline-expander #expand',
            'ytd-text-inline-expander #expand',
            'tp-yt-paper-button#expand',
          ]);
          if (expandButton) {
            expandButton.click();
            await delay(450);
            transcriptButton = this.findVisibleElement(transcriptButtonSelectors);
          }
          if (!transcriptButton) await delay(550);
        }

        if (!transcriptButton) return false;
        transcriptButton.click();
        const found = await this.waitForTranscriptSegments();
        return found;
      } finally {
        if (restoreFocusMode && this.active) {
          document.documentElement.classList.add('ecouter-focus-mode');
        }
      }
    }

    extractTranscriptFromPage() {
      const root = this.findTranscriptRoot();
      const candidateSet = new Set([
        ...root.querySelectorAll(TRANSCRIPT_SEGMENT_SELECTOR),
      ]);
      const candidateTimestamps = new Map();
      if (!candidateSet.size) {
        root.querySelectorAll(TRANSCRIPT_TIMESTAMP_SELECTOR).forEach((timestamp) => {
          const row = timestamp.closest(`${TRANSCRIPT_SEGMENT_SELECTOR}, button, [class*="transcript-segment"]`);
          if (row) {
            candidateSet.add(row);
            candidateTimestamps.set(row, timestamp.textContent?.trim() || '');
          }
        });
      }

      // YouTube is gradually replacing its legacy transcript components. For
      // newer variants, find exact timestamp leaves inside the expanded
      // transcript panel and walk only far enough to reach the matching row.
      if (!candidateSet.size) {
        const panels = document.querySelectorAll(TRANSCRIPT_PANEL_SELECTOR);
        panels.forEach((panel) => {
          if (getComputedStyle(panel).display === 'none') return;
          panel.querySelectorAll('button, [role="button"], span, div').forEach((node) => {
            const timestampText = core.extractTimestamp(node.textContent?.trim() || '');
            if (node.children.length || !timestampText) return;
            let row = node.closest('[class*="segment" i], [class*="cue" i], button');
            if (!row || (row.textContent || '').trim() === timestampText) row = node.parentElement;
            let steps = 0;
            while (row && row !== panel && steps < 5) {
              const rowText = (row.innerText || row.textContent || '').trim();
              const captionText = rowText.replace(timestampText, '').trim();
              if (captionText) break;
              row = row.parentElement;
              steps += 1;
            }
            if (row && row !== panel) {
              candidateSet.add(row);
              candidateTimestamps.set(row, timestampText);
            }
          });
        });
      }

      const rawSegments = [];
      candidateSet.forEach((element) => {
        const timestampElement = element.querySelector(TRANSCRIPT_TIMESTAMP_SELECTOR);
        const textElement = [...element.querySelectorAll(TRANSCRIPT_TEXT_SELECTOR)]
          .find((candidate) => !timestampElement?.contains(candidate));
        const lines = (element.innerText || element.textContent || '')
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean);
        const timestampText = core.extractTimestamp(candidateTimestamps.get(element) || '')
          || core.extractTimestamp(timestampElement?.textContent?.trim() || '')
          || lines.map((line) => core.extractTimestamp(line)).find(Boolean)
          || core.extractTimestamp(element.textContent || '');
        const start = core.parseTimestamp(timestampText);
        if (!Number.isFinite(start)) return;

        let french = textElement?.textContent?.trim() || '';
        if (!french) {
          french = lines.filter((line) => line !== timestampText).join(' ');
          if (!french) {
            french = (element.innerText || element.textContent || '').replace(timestampText, '').trim();
          }
        }
        if (french.startsWith(timestampText)) french = french.slice(timestampText.length).trim();
        french = french.replace(
          /^(?:\s*\d+\s*(?:hours?|minutes?|seconds?|heures?|secondes?|時間|分|秒)\s*[,;:]?\s*)+/i,
          '',
        ).trim();
        if (french) rawSegments.push({ start, french });
      });

      return core.normalizeSegments(rawSegments, this.video?.duration);
    }

    async loadTranscriptFromPage({ preferCache = false } = {}) {
      if (!this.active) return;
      const videoId = this.currentVideoId;
      const run = ++this.translationRun;
      this.captionLanguageMismatch = false;
      this.setStatus('Finding this video’s transcript…', 'working');
      let cues = [];
      await this.waitForContentPlayback(videoId);
      if (!this.isLoadCurrent(videoId, run)) return;

      const supportedLesson = await this.readSupportedLesson(videoId);
      if (!this.isLoadCurrent(videoId, run)) return;
      if (supportedLesson) {
        this.adoptSupportedLesson(supportedLesson);
        return;
      }
      this.supportedLesson = null;

      try {
        cues = await this.loadCaptionsFromPlayer(videoId);
      } catch (error) {
        console.debug('Écouter is switching to YouTube’s visible transcript.', error);
      }
      if (!this.isLoadCurrent(videoId, run)) return;

      if (!cues.length && !this.captionLanguageMismatch) {
        cues = await this.readFreshTranscriptFromPage(videoId, run);
      }
      if (!cues.length && !this.captionLanguageMismatch) {
        const opened = await this.openTranscriptPanel();
        if (!this.isLoadCurrent(videoId, run)) return;
        if (opened) {
          await delay(350);
          cues = await this.readFreshTranscriptFromPage(videoId, run);
        }
      }
      if (cues.length && !this.transcriptMatchesAudibleLanguage(cues)) cues = [];
      if (!this.isLoadCurrent(videoId, run)) return;
      if (!cues.length) {
        this.segments = [];
        this.currentStudy = null;
        this.renderRows();
        if (this.audioSession) {
          const audibleLanguage = core.normalizeLanguageTag(
            this.captionMetadata?.selectedAudioTrack?.languageCode
              || this.captionMetadata?.defaultAudioLanguage
              || 'und',
          );
          const visibleCaptionLanguage = core.normalizeLanguageTag(
            this.captionMetadata?.selectedLanguage || 'und',
          );
          this.setVerificationState('listening', 'No caption track was usable, so Écouter is transcribing the playing audio.');
          this.setStatus(this.captionLanguageMismatch
            ? `The visible ${languageLabel(visibleCaptionLanguage)} captions do not match the audible ${languageLabel(audibleLanguage)} track. Listening to audio instead…`
            : 'No usable YouTube captions were found. Listening to the video audio for a transcript…', 'working');
        } else {
          this.setStatus('No transcript is available for this video. You can paste an SRT/VTT file instead.', 'waiting');
        }
        return;
      }
      if (this.sourceLanguage === 'und') {
        this.sourceLanguage = await this.detectSourceLanguage(cues);
      }
      this.targetLanguage = core.normalizeLanguageTag(this.settings.targetLanguage || 'en');
      this.updateLanguageInterface();
      const timingMap = await this.readSupportedTimingMap(videoId);
      if (!this.isLoadCurrent(videoId, run)) return;
      const study = await this.pipeline.prepare({
        provider: 'youtube',
        mediaId: videoId,
        trackId: this.sourceTrack?.vssId || this.sourceTrack?.languageCode || this.sourceLanguage,
        title: this.captionMetadata?.title || this.refs.title?.textContent || '',
        sourceLanguage: this.sourceLanguage,
        targetLanguage: this.targetLanguage,
        cues,
        timingMap,
        allowRemote: this.canUseOnlineService(),
        translationSource: cues.some((cue) => cue.target) ? 'youtube-caption-track' : '',
      });
      if (!this.isLoadCurrent(videoId, run) || study.request.mediaId !== videoId) return;
      this.currentStudy = study;
      this.paragraphSource = study.paragraphSource;
      this.segments = study.paragraphs;
      this.syncAcousticCaptionBaseline();
      this.setVerificationState(
        this.paragraphSource === 'bundled-timing-map' ? 'verified' : 'estimated',
        this.paragraphSource === 'bundled-timing-map'
          ? 'This video uses a reviewed, precomputed timing map.'
          : 'YouTube caption anchors are active while audio verification runs.',
      );
      this.staleTranscriptSignatures.clear();
      this.renderRows();
      const channel = this.captionMetadata?.channelName ? ` from ${this.captionMetadata.channelName}` : '';
      const translatedCount = this.segments.filter((segment) => segment.target).length;
      const bilingual = translatedCount === this.segments.length;
      const method = this.paragraphSource === 'bundled-timing-map'
        ? ' using the compatible bundled timing map'
        : study.translationSource === 'online-cache'
          ? ' with a reusable online translation map'
          : study.translationSource === 'local-cache'
            ? ' with a fingerprinted local translation map'
            : ' with the reusable local pipeline';
      this.setStatus(`${this.segments.length} ${bilingual ? 'bilingual' : languageLabel(this.sourceLanguage)} paragraphs built${channel}${method}${bilingual || !translatedCount ? '' : `; ${translatedCount} translated so far`}.`, 'ready');
      if (!bilingual) void this.fillMissingTranslation();
    }

    async captureEnglishFromPage() {
      const targetName = languageLabel(this.targetLanguage);
      if (!this.segments.length) {
        this.setStatus(`Load the source transcript before capturing a ${targetName} track.`, 'error');
        return;
      }
      const videoId = this.currentVideoId;
      const run = ++this.translationRun;
      const targetRows = this.extractTranscriptFromPage();
      if (!targetRows.length) {
        this.setStatus(`No ${targetName} transcript rows are currently visible in YouTube.`, 'error');
        return;
      }

      const previousTarget = this.segments.map((segment) => segment.target);
      const previousTargetWords = this.segments.map((segment) => segment.targetWords);
      const aligned = core.alignTranslationSegments(this.segments, targetRows, this.targetLanguage);
      let matched = 0;
      let unchanged = 0;
      this.segments.forEach((segment, index) => {
        const translation = aligned[index]?.target || '';
        if (!translation) return;
        if (translation.toLocaleLowerCase(this.sourceLanguage) === segment.source.toLocaleLowerCase(this.sourceLanguage)) unchanged += 1;
        segment.target = translation;
        segment.english = translation;
        segment.targetWords = targetRows.filter((candidate) => (
          candidate.start < segment.end - 0.001 && candidate.end > segment.start + 0.001
        )).flatMap((candidate) => core.buildWordCues(
          candidate.source,
          candidate.start,
          candidate.end,
          this.targetLanguage,
        ));
        segment.englishWords = segment.targetWords;
        segment.targetTimingAuthority = 'estimated-timestamp-alignment';
        this.refreshEnglishRow(index);
        matched += 1;
      });

      if (!matched) {
        this.setStatus(`The visible ${targetName} rows did not match the source timestamps.`, 'error');
      } else if (unchanged / matched > 0.7) {
        this.segments.forEach((segment, index) => {
          segment.target = previousTarget[index];
          segment.english = previousTarget[index];
          segment.targetWords = previousTargetWords[index];
          segment.englishWords = previousTargetWords[index];
        });
        this.segments.forEach((_, index) => this.refreshEnglishRow(index));
        this.setStatus(`The transcript still appears to be ${languageLabel(this.sourceLanguage)}. Select a ${targetName} track in YouTube, then capture again.`, 'error');
      } else {
        this.setStatus(`${matched} ${targetName} rows captured and aligned locally by timestamp.`, 'ready');
        if (this.refs.translate) this.refs.translate.textContent = `${targetName} ready`;
        if (this.currentStudy) {
          const requestedStudy = this.currentStudy;
          const savedStudy = await this.pipeline.saveTranslations(
            requestedStudy,
            this.segments.map((segment) => segment.target),
            'youtube-visible-track',
          );
          if (!this.isLoadCurrent(videoId, run) || this.currentStudy !== requestedStudy) return;
          this.currentStudy = savedStudy;
        }
      }
    }

    renderRows() {
      if (!this.refs.rows) return;
      this.refs.rows.replaceChildren();
      this.rows = [];
      this.activeIndex = -1;
      this.activeFrenchIndex = [];
      this.activeEnglishIndex = [];
      this.loopIndex = -1;
      this.refs.empty.hidden = this.segments.length > 0;
      this.lastSessionProgressSignature = '';
      const targetName = languageLabel(this.targetLanguage);
      if (this.refs.translate) {
        this.refs.translate.disabled = this.segments.length === 0;
        this.refs.translate.textContent = this.segments.some((segment) => segment.target)
          ? `${targetName} ready`
          : `Translate to ${targetName}`;
      }

      const fragment = document.createDocumentFragment();
      this.segments.forEach((segment, index) => {
        const row = document.createElement('article');
        row.className = 'transcript-row is-upcoming';
        row.dataset.index = String(index);

        const time = document.createElement('button');
        time.type = 'button';
        time.className = 'row-time';
        time.textContent = this.formatTime(segment.start);
        time.setAttribute('aria-label', `Play paragraph ${index + 1} from ${this.formatTime(segment.start)}`);
        time.addEventListener('click', () => this.seek(segment.start), { signal: this.abort.signal });

        const french = document.createElement('p');
        french.className = 'french-cell source-cell';
        french.lang = this.sourceLanguage;
        const frenchWords = Array.isArray(segment.words) && segment.words.length
          ? segment.words
          : core.buildWordCues(segment.source, segment.start, segment.end, this.sourceLanguage);
        const frenchElements = this.appendWordButtons(french, frenchWords, this.sourceLanguage);

        const dictation = this.createDictationCell(segment, index, row);

        const english = document.createElement('p');
        english.className = 'english-cell english-column';
        english.lang = this.targetLanguage;
        const englishWords = this.englishWordCues(segment);
        const englishElements = this.fillEnglishCell(english, segment, englishWords);

        row.append(time, french, dictation, english);
        fragment.append(row);
        this.rows.push({ row, segment, french, english, frenchWords, frenchElements, englishWords, englishElements });
      });
      this.refs.rows.append(fragment);
      this.segments.forEach((_, index) => this.refreshEnglishRow(index));
      this.updateSessionProgress();
      this.updatePlayback();
    }

    updateSessionProgress(time = this.video?.currentTime || 0) {
      const total = this.segments.length;
      let title = 'One line at a time';
      let detail = 'Preparing your transcript…';
      let percent = 0;

      if (total) {
        const firstStart = Number(this.segments[0]?.start) || 0;
        const finalEnd = Number(this.segments[total - 1]?.end) || firstStart;
        const duration = Math.max(0, finalEnd - firstStart);
        const normalizedTime = Math.max(firstStart, Math.min(Number(time) || 0, finalEnd));
        percent = duration > 0
          ? Math.round(((normalizedTime - firstStart) / duration) * 100)
          : 0;

        if (normalizedTime >= finalEnd && finalEnd > firstStart) {
          title = 'Listening complete';
          detail = 'Nice work — replay a line to lock it in.';
          percent = 100;
        } else if (this.activeIndex >= 0) {
          title = `Passage ${this.activeIndex + 1} of ${total}`;
          detail = `${percent}% complete · ${this.formatTime(Math.max(0, finalEnd - normalizedTime))} left`;
        } else {
          title = 'Ready for a focused listen';
          detail = `${total} passage${total === 1 ? '' : 's'} · ${this.formatTime(duration)}`;
        }
      }

      const signature = `${title}|${detail}|${percent}`;
      if (signature === this.lastSessionProgressSignature) return;
      this.lastSessionProgressSignature = signature;
      if (this.refs.sessionProgressTitle) this.refs.sessionProgressTitle.textContent = title;
      if (this.refs.sessionProgressDetail) this.refs.sessionProgressDetail.textContent = detail;
      if (this.refs.sessionProgressCount) this.refs.sessionProgressCount.textContent = `${percent}%`;
      if (this.refs.sessionProgress) {
        this.refs.sessionProgress.setAttribute('aria-valuenow', String(percent));
        this.refs.sessionProgress.setAttribute('aria-valuetext', `${title}, ${percent} percent. ${detail}`);
      }
      if (this.refs.sessionProgressBar) this.refs.sessionProgressBar.style.width = `${percent}%`;
    }

    createDictationCell(segment, index, row) {
      const container = document.createElement('div');
      container.className = 'dictation-cell';
      const input = document.createElement('textarea');
      input.rows = 3;
      input.lang = this.sourceLanguage;
      input.placeholder = `Type what you hear in ${languageLabel(this.sourceLanguage)}…`;
      input.setAttribute('aria-label', `Dictation answer for paragraph ${index + 1}`);
      const actions = document.createElement('div');
      actions.className = 'dictation-actions';
      const check = document.createElement('button');
      check.type = 'button';
      check.textContent = 'Check';
      const reveal = document.createElement('button');
      reveal.type = 'button';
      reveal.textContent = 'Reveal';
      const result = document.createElement('span');
      result.className = 'dictation-result';
      result.setAttribute('role', 'status');
      check.addEventListener('click', () => void this.checkDictation(segment, index, input, result), {
        signal: this.abort.signal,
      });
      reveal.addEventListener('click', () => {
        const showing = row.classList.toggle('show-answer');
        reveal.textContent = showing ? 'Hide answer' : 'Reveal';
      }, { signal: this.abort.signal });
      input.addEventListener('keydown', (event) => {
        if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
          event.preventDefault();
          void this.checkDictation(segment, index, input, result);
        }
      }, { signal: this.abort.signal });
      actions.append(check, reveal, result);
      container.append(input, actions);
      return container;
    }

    async checkDictation(segment, index, input, result) {
      const score = core.scoreDictation(segment.source, input.value, this.sourceLanguage);
      result.textContent = `${score.accuracy}%`;
      result.dataset.tone = score.accuracy >= 90 ? 'great' : score.accuracy >= 65 ? 'close' : 'retry';
      if (!this.currentStudy?.baseMap?.id) return;
      try {
        const stored = await chrome.storage.local.get(DICTATION_PROGRESS_KEY);
        const progress = stored[DICTATION_PROGRESS_KEY] || {};
        const key = `${this.currentStudy.baseMap.id}:${index}`;
        const previous = progress[key] || { attempts: 0, bestAccuracy: 0 };
        progress[key] = {
          attempts: previous.attempts + 1,
          bestAccuracy: Math.max(previous.bestAccuracy, score.accuracy),
          updatedAt: Date.now(),
        };
        const trimmed = Object.fromEntries(
          Object.entries(progress)
            .sort(([, left], [, right]) => (right.updatedAt || 0) - (left.updatedAt || 0))
            .slice(0, 400),
        );
        await chrome.storage.local.set({ [DICTATION_PROGRESS_KEY]: trimmed });
      } catch (error) {
        console.warn('Écouter could not save dictation progress.', error);
      }
    }

    appendWordButtons(container, cues, language = 'und') {
      return cues.map((cue) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'word';
        button.textContent = cue.word;
        button.title = `Play from ${this.formatTime(cue.start)}`;
        button.addEventListener('click', () => this.seek(cue.start), { signal: this.abort.signal });
        container.append(button);
        if (!['zh', 'ja', 'th'].includes(core.primaryLanguage(language))) container.append(' ');
        return button;
      });
    }

    englishWordCues(segment) {
      return Array.isArray(segment.targetWords) && segment.targetWords.length
        ? segment.targetWords
        : core.buildAnchoredWordCues(
          segment.target,
          segment.words,
          segment.start,
          segment.end,
          this.targetLanguage,
        );
    }

    fillEnglishCell(container, segment, cues = this.englishWordCues(segment)) {
      if (!segment.target) {
        const placeholder = document.createElement('span');
        placeholder.className = 'translation-placeholder';
        placeholder.textContent = `${languageLabel(this.targetLanguage)} translation will appear here.`;
        container.append(placeholder);
        return [];
      }
      const semantic = segment.targetTimingAuthority === 'semantic-alignment';
      container.dataset.timingAuthority = semantic ? 'semantic' : 'estimated';
      container.title = semantic
        ? 'Target words follow explicit semantic links to source-word audio intervals.'
        : 'Target-word timing is an estimated visual projection until semantic alignment is available.';
      return this.appendWordButtons(container, cues, this.targetLanguage);
    }

    refreshEnglishRow(index) {
      const segment = this.segments[index];
      const model = this.rows[index];
      if (!segment || !model) return;
      model.english.replaceChildren();
      model.englishWords = this.englishWordCues(segment);
      model.englishElements = this.fillEnglishCell(model.english, segment, model.englishWords);
    }

    updatePlayback() {
      if (!this.video || !this.segments.length) {
        this.updateSessionProgress();
        return;
      }
      const time = Math.max(0, this.video.currentTime);
      const loopSegment = this.segments[this.loopIndex];
      if (this.settings.loopParagraph && loopSegment && time >= loopSegment.end - 0.03) {
        this.video.currentTime = Math.max(0, loopSegment.start);
        return;
      }
      const nextIndex = core.findActiveIndex(this.segments, time);
      if (nextIndex !== this.activeIndex) {
        const previous = this.rows[this.activeIndex];
        previous?.row.classList.remove('is-active');
        previous?.row.removeAttribute('aria-current');
        this.clearActiveWords(previous, 'frenchElements', this.activeFrenchIndex);
        this.clearActiveWords(previous, 'englishElements', this.activeEnglishIndex);
        this.activeIndex = nextIndex;
        this.activeFrenchIndex = [];
        this.activeEnglishIndex = [];
        if (this.settings.loopParagraph && nextIndex >= 0) this.loopIndex = nextIndex;
        const current = this.rows[nextIndex];
        current?.row.classList.add('is-active');
        current?.row.setAttribute('aria-current', 'true');
        this.rows.forEach((model, index) => {
          model.row.classList.toggle('is-complete', index < nextIndex || (nextIndex < 0 && model.segment.end <= time));
          model.row.classList.toggle('is-upcoming', index !== nextIndex && model.segment.end > time);
        });
        if (current && this.settings.followAudio && !this.browsingTranscript && !this.video.paused) {
          current.row.scrollIntoView({
            behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
            block: 'center',
          });
        }
      }

      const model = this.rows[this.activeIndex];
      this.updateSessionProgress(time);
      if (!model) return;
      this.activeFrenchIndex = this.updateActiveWords(model, 'frenchWords', 'frenchElements', this.activeFrenchIndex, time);
      this.activeEnglishIndex = this.updateActiveWords(model, 'englishWords', 'englishElements', this.activeEnglishIndex, time);
    }

    updateActiveWords(model, cueKey, elementKey, previousIndices, time) {
      const nextIndices = core.findActiveIndices(model[cueKey], time);
      if (
        nextIndices.length === previousIndices.length
        && nextIndices.every((index, position) => index === previousIndices[position])
      ) return previousIndices;
      this.clearActiveWords(model, elementKey, previousIndices);
      nextIndices.forEach((index) => model[elementKey][index]?.classList.add('is-current'));
      return nextIndices;
    }

    clearActiveWords(model, elementKey, indices) {
      const active = Array.isArray(indices) ? indices : [indices];
      active.forEach((index) => model?.[elementKey]?.[index]?.classList.remove('is-current'));
    }

    seek(time) {
      if (!this.video || !Number.isFinite(time)) return;
      if (this.settings.loopParagraph) this.loopIndex = core.findActiveIndex(this.segments, time);
      const videoTime = Math.max(0, time);
      this.video.currentTime = Math.max(0, Math.min(videoTime, this.video.duration || videoTime));
      this.setBrowsingTranscript(false);
      const playResult = this.video.play();
      if (playResult?.catch) playResult.catch(() => undefined);
      this.updatePlayback();
    }

    setBrowsingTranscript(value) {
      this.browsingTranscript = value;
      if (this.refs.returnCurrent) {
        this.refs.returnCurrent.hidden = !value || !this.settings.followAudio || this.activeIndex < 0;
      }
    }

    returnToCurrentLine() {
      this.setBrowsingTranscript(false);
      this.rows[this.activeIndex]?.row.scrollIntoView({
        behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
        block: 'center',
      });
    }

    async fillMissingTranslation() {
      const completedLocally = await this.translateAll({ automatic: true });
      if (!completedLocally && this.canUseOnlineService()) {
        await this.requestRemoteTranslation();
      }
    }

    async requestRemoteTranslation() {
      if (!this.currentStudy || !this.canUseOnlineService()) return false;
      const videoId = this.currentVideoId;
      const requestedStudy = this.currentStudy;
      this.setStatus(`Checking the online map service for ${languageLabel(this.targetLanguage)}…`, 'working');
      try {
        const response = await this.pipeline.requestRemoteTranslation(requestedStudy);
        if (!this.isVideoCurrent(videoId) || this.currentStudy !== requestedStudy) return false;
        if (!response?.study) {
          this.setStatus('The translation job is queued. The local transcript remains ready while it finishes.', 'waiting');
          return false;
        }
        this.currentStudy = response.study;
        this.segments = response.study.paragraphs;
        this.acousticReducer?.updateCaptionTranslations(this.segments);
        this.renderRows();
        this.setStatus(`${this.segments.length} bilingual paragraphs loaded from the reusable online pipeline.`, 'ready');
        return true;
      } catch (error) {
        if (!this.isVideoCurrent(videoId) || this.currentStudy !== requestedStudy) return false;
        console.warn('Écouter online translation failed; local study mode remains available.', error);
        this.setStatus(`Online translation is unavailable: ${error?.message || 'unknown error'}`, 'error');
        return false;
      }
    }

    async translateAll({ automatic = false } = {}) {
      if (!this.segments.length) return false;
      const videoId = this.currentVideoId;
      const sourceName = languageLabel(this.sourceLanguage);
      const targetName = languageLabel(this.targetLanguage);
      if (this.sourceLanguage === 'und') {
        if (!automatic) this.setStatus('Choose the transcript language before translating.', 'error');
        return false;
      }
      if (core.primaryLanguage(this.sourceLanguage) === core.primaryLanguage(this.targetLanguage)) {
        if (!automatic) this.setStatus('Choose a target language different from the transcript language.', 'error');
        return false;
      }
      const TranslatorApi = globalThis.Translator;
      if (!TranslatorApi) {
        if (!automatic && this.canUseOnlineService()) return this.requestRemoteTranslation();
        if (!automatic) this.setStatus(`On-device translation is unavailable. Select ${targetName} in YouTube’s transcript menu, then choose Capture ${targetName}.`, 'error');
        return false;
      }

      const run = ++this.translationRun;
      if (this.refs.translate) {
        this.refs.translate.disabled = true;
        this.refs.translate.textContent = 'Preparing translation…';
      }

      try {
        const translatorPair = this.currentTranslatorPair();
        if (this.translator && this.translatorPair !== translatorPair) {
          this.releaseTranslator();
        }
        if (!this.translator) {
          const availability = await TranslatorApi.availability({
            sourceLanguage: this.sourceLanguage,
            targetLanguage: this.targetLanguage,
          });
          if (availability === 'unavailable' || availability === 'no') {
            if (automatic) return false;
            throw new Error(`${sourceName} to ${targetName} translation is unavailable in this Chrome installation.`);
          }
          this.setStatus(`Preparing Chrome’s on-device ${sourceName}–${targetName} language pack…`, 'working');
          const translator = await TranslatorApi.create({
            sourceLanguage: this.sourceLanguage,
            targetLanguage: this.targetLanguage,
            monitor: (monitor) => {
              monitor.addEventListener('downloadprogress', (event) => {
                const percent = Math.round(Number(event.loaded || 0) * 100);
                this.setStatus(`Downloading the on-device translation model… ${percent}%`, 'working');
              });
            },
          });
          if (!this.isLoadCurrent(videoId, run)) {
            translator.destroy?.();
            return;
          }
          this.translator = translator;
          this.translatorPair = translatorPair;
        }

        for (let index = 0; index < this.segments.length; index += 1) {
          if (!this.isLoadCurrent(videoId, run)) return;
          const segment = this.segments[index];
          if (!segment.target) {
            const translatedText = String(await this.translator.translate(segment.source)).trim();
            if (!this.isLoadCurrent(videoId, run)) return;
            segment.target = translatedText;
            segment.english = segment.target;
            segment.targetWords = core.buildAnchoredWordCues(
              translatedText,
              segment.words,
              segment.start,
              segment.end,
              this.targetLanguage,
            );
            segment.englishWords = segment.targetWords;
            segment.targetTimingAuthority = 'estimated-token-warp';
            this.acousticReducer?.updateCaptionTranslations(this.segments);
            this.refreshEnglishRow(index);
          }
          const percent = Math.round(((index + 1) / this.segments.length) * 100);
          if (this.refs.translate) this.refs.translate.textContent = `Translating… ${percent}%`;
          this.setStatus(`Translating locally… ${index + 1} of ${this.segments.length} paragraphs`, 'working');
        }

        if (this.currentStudy) {
          const requestedStudy = this.currentStudy;
          const savedStudy = await this.pipeline.saveTranslations(
            requestedStudy,
            this.segments.map((segment) => segment.target),
            'chrome-on-device',
          );
          if (!this.isLoadCurrent(videoId, run) || this.currentStudy !== requestedStudy) return;
          this.currentStudy = savedStudy;
          this.segments = this.currentStudy.paragraphs;
          this.acousticReducer?.updateCaptionTranslations(this.segments);
          this.renderRows();
        }
        this.setStatus(`${this.segments.length} bilingual paragraphs ready on this device. Target-word timing is estimated until semantic alignment is available.`, 'ready');
        if (this.refs.translate) this.refs.translate.textContent = `${targetName} ready`;
        return true;
      } catch (error) {
        if (!this.isLoadCurrent(videoId, run)) return false;
        console.error('Écouter translation failed.', error);
        if (!automatic) {
          this.setStatus(error?.message || 'The on-device translation could not be completed.', 'error');
          if (this.refs.translate) this.refs.translate.textContent = 'Try translation again';
        }
        return false;
      } finally {
        if (this.isLoadCurrent(videoId, run)) {
          if (this.refs.translate) this.refs.translate.disabled = false;
          this.updateLanguageInterface();
        }
      }
    }

    openImport() {
      this.refs.importError.textContent = '';
      this.refs.modal.hidden = false;
      window.setTimeout(() => this.refs.importText.focus(), 0);
    }

    closeImport() {
      this.refs.modal.hidden = true;
      this.refs.importError.textContent = '';
    }

    async confirmImport() {
      const videoId = this.currentVideoId;
      const run = ++this.translationRun;
      const cues = core.parseCaptionFile(this.refs.importText.value, this.video?.duration);
      if (!cues.length) {
        this.refs.importError.textContent = 'No valid timestamps and caption rows were found.';
        return;
      }
      this.sourceTrack = null;
      this.sourceLanguage = await this.detectSourceLanguage(cues);
      if (!this.isLoadCurrent(videoId, run)) return;
      this.targetLanguage = core.normalizeLanguageTag(this.settings.targetLanguage || 'en');
      const study = await this.pipeline.prepare({
        provider: 'local-import',
        mediaId: videoId,
        trackId: 'manual',
        title: this.refs.title?.textContent || '',
        sourceLanguage: this.sourceLanguage,
        targetLanguage: this.targetLanguage,
        cues,
        allowRemote: this.canUseOnlineService(),
      });
      if (!this.isLoadCurrent(videoId, run) || study.request.mediaId !== videoId) return;
      this.currentStudy = study;
      this.segments = this.currentStudy.paragraphs;
      this.paragraphSource = this.currentStudy.paragraphSource;
      this.syncAcousticCaptionBaseline();
      this.renderRows();
      this.closeImport();
      this.updateLanguageInterface();
      this.setStatus(`${this.segments.length} imported ${languageLabel(this.sourceLanguage)} paragraphs built locally. Choose Translate to add ${languageLabel(this.targetLanguage)}.`, 'ready');
      if (!this.segments.some((segment) => segment.target)) void this.fillMissingTranslation();
    }

    observePlayer() {
      this.stopPlayerObserver();
      const video = this.video?.isConnected
        ? this.video
        : document.querySelector('video.html5-main-video') || document.querySelector('video');
      if (!video) return;
      const surface = video.closest('#player-container')
        || video.closest('#movie_player')
        || video.closest('.html5-video-player')
        || video.closest('ytd-player');
      if (!surface?.contains(video)) return;
      const anchor = surface.closest('#player-container-outer')
        || surface.closest('#player-full-bleed-container')
        || surface.closest('#full-bleed-container')
        || surface.closest('#player')
        || surface.closest('ytd-player')
        || surface.parentElement;
      if (!anchor?.parentElement) return;
      this.playerContainer = surface;
      this.playerSentinel = document.createElement('span');
      this.playerSentinel.setAttribute('aria-hidden', 'true');
      this.playerSentinel.dataset.ecouterPlayerBottom = 'true';
      this.playerSentinel.style.cssText = 'display:block;width:1px;height:1px;pointer-events:none;';
      // Observe the natural player's bottom edge. A marker before the player
      // disappears as soon as its top scrolls away and activates mini mode
      // while most of the video is still visible.
      anchor.parentElement.insertBefore(this.playerSentinel, anchor.nextSibling);
      this.playerObserver = new IntersectionObserver(([entry]) => {
        this.playerPastViewport = !entry.isIntersecting && entry.boundingClientRect.bottom <= 0;
        this.setMiniPlayer(this.shouldShowMiniPlayer());
      }, { threshold: 0 });
      this.playerObserver.observe(this.playerSentinel);
    }

    shouldShowMiniPlayer() {
      const youtubeMiniPlayerActive = this.video
        ?.closest('#movie_player')
        ?.classList.contains('ytp-player-minimized');
      return this.playerPastViewport
        && this.settings.miniPlayer
        && !document.fullscreenElement
        && !youtubeMiniPlayerActive
        && this.active;
    }

    stopPlayerObserver() {
      this.playerObserver?.disconnect();
      this.playerObserver = null;
      this.playerSentinel?.remove();
      this.playerSentinel = null;
      this.playerPastViewport = false;
    }

    setMiniPlayer(enabled) {
      const shouldEnable = Boolean(enabled && this.playerContainer);
      const wasEnabled = this.playerContainer?.dataset.ecouterMiniPlayer === 'true';
      this.refs.app?.classList.toggle('mini-player-active', shouldEnable);
      if (!this.playerContainer) {
        if (!shouldEnable) {
          this.miniClose?.remove();
          this.miniClose = null;
        }
        return;
      }
      if (shouldEnable) {
        this.playerContainer.dataset.ecouterMiniPlayer = 'true';
        if (!this.miniClose) {
          this.miniClose = document.createElement('button');
          this.miniClose.id = 'ecouter-mini-close';
          this.miniClose.type = 'button';
          this.miniClose.textContent = '×';
          this.miniClose.setAttribute('aria-label', 'Turn off mini player');
          this.miniClose.title = 'Turn off mini player';
          this.miniClose.addEventListener('click', (event) => {
            event.stopPropagation();
            const focusTarget = this.refs.miniPlayerToggle;
            this.settings.miniPlayer = false;
            this.saveSettings();
            this.applySettings();
            queueMicrotask(() => focusTarget?.focus({ preventScroll: true }));
          }, { signal: this.abort?.signal });
          this.playerContainer.append(this.miniClose);
        }
      } else {
        delete this.playerContainer.dataset.ecouterMiniPlayer;
        this.miniClose?.remove();
        this.miniClose = null;
      }
      if (wasEnabled !== shouldEnable) {
        window.requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
      }
    }

    async handleNavigation() {
      if (!this.active) return;
      const videoId = core.extractVideoId(location.href);
      if (!videoId) {
        this.deactivate();
        return;
      }
      if (videoId === this.currentVideoId) return;

      const navigationRun = ++this.navigationRun;
      const visibleSignature = this.transcriptSignature(this.extractTranscriptFromPage());
      const renderedSignature = this.transcriptSignature(this.segments);
      this.staleTranscriptSignatures = new Set(
        [visibleSignature, renderedSignature].filter(Boolean),
      );
      this.translationRun += 1;
      this.currentVideoId = videoId;
      this.timingOffset = 0;
      this.captionMetadata = null;
      this.paragraphSource = '';
      this.currentStudy = null;
      this.supportedLesson = null;
      this.sourceTrack = null;
      this.audioSession = null;
      this.lastAcousticSignature = '';
      this.lastAudioLanguageContextSignature = '';
      this.audioTrackContext = null;
      this.onlineServiceAuthorized = false;
      this.acousticRenderRun += 1;
      this.audioTrackPollPending = false;
      this.nextAudioTrackPollAt = 0;
      this.acousticReducer?.reset();
      this.setVerificationState('estimated');
      this.sourceLanguage = this.settings.sourceLanguage === 'auto'
        ? 'und'
        : core.normalizeLanguageTag(this.settings.sourceLanguage);
      this.targetLanguage = core.normalizeLanguageTag(this.settings.targetLanguage || 'en');
      this.releaseTranslator();
      this.segments = [];
      this.renderRows();
      this.setStatus('Waiting for the current video’s caption tracks…', 'working');
      this.setMiniPlayer(false);
      this.stopPlayerObserver();
      this.disconnectVideo();
      this.updateVideoHeading();
      await this.loadTimingOffset(videoId);
      if (!this.isVideoCurrent(videoId) || navigationRun !== this.navigationRun) return;
      await delay(650);
      if (!this.isVideoCurrent(videoId) || navigationRun !== this.navigationRun) return;
      await this.ensureMounted();
      if (!this.isVideoCurrent(videoId) || navigationRun !== this.navigationRun) return;
      this.updateVideoHeading();
      this.connectVideo();
      this.observePlayer();
      void this.requestAudioCaptureState();
      void this.loadTranscriptFromPage({ preferCache: true });
    }

    async ensureMounted() {
      if (this.host?.isConnected) return;
      await this.mountInterface();
      if (!this.active || !this.host) return;
      this.bindInterface();
      this.applySettings();
      this.updateVideoHeading();
      this.renderRows();
    }

    maintain() {
      if (!this.active) return;
      const videoId = core.extractVideoId(location.href);
      if (!videoId) {
        this.deactivate();
        return;
      }
      if (videoId !== this.currentVideoId) {
        void this.handleNavigation();
        return;
      }
      if (!this.host?.isConnected) void this.ensureMounted();
      if (this.audioSession && Date.now() >= this.nextAudioTrackPollAt) {
        this.nextAudioTrackPollAt = Date.now() + 2000;
        void this.pollSelectedAudioTrack();
      }
      const pageVideo = document.querySelector('video.html5-main-video') || document.querySelector('video');
      if (pageVideo && pageVideo !== this.video) this.connectVideo();
      if (
        !this.playerContainer?.isConnected
        || !this.playerContainer.contains(this.video)
        || !this.playerSentinel?.isConnected
      ) {
        this.setMiniPlayer(false);
        this.observePlayer();
      } else {
        this.setMiniPlayer(this.shouldShowMiniPlayer());
      }
    }

    updateVideoHeading() {
      if (!this.refs.title) return;
      const title = document.querySelector('ytd-watch-metadata h1 yt-formatted-string')?.textContent?.trim()
        || document.querySelector('h1.ytd-watch-metadata')?.textContent?.trim()
        || document.title.replace(/\s*-\s*YouTube\s*$/, '')
        || 'Current YouTube video';
      this.refs.title.textContent = title;
    }

    setStatus(message, tone = '') {
      if (!this.refs.status) return;
      this.refs.status.textContent = message;
      this.refs.status.dataset.tone = tone;
    }

    formatTime(seconds) {
      if (!Number.isFinite(seconds)) return '0:00';
      const whole = Math.max(0, Math.floor(seconds));
      const hours = Math.floor(whole / 3600);
      const minutes = Math.floor((whole % 3600) / 60);
      const remainder = String(whole % 60).padStart(2, '0');
      return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${remainder}` : `${minutes}:${remainder}`;
    }
  }

  const controller = new EcouterController();
  globalThis[CONTROLLER_KEY] = controller;
  void controller.activate();
})();
