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
  const config = globalThis.EcouterConfig || {};

  const LANGUAGE_OPTIONS = [
    'ar', 'bg', 'bn', 'cs', 'da', 'de', 'el', 'en', 'es', 'fi', 'fr', 'he', 'hi',
    'hr', 'hu', 'id', 'it', 'ja', 'kn', 'ko', 'lt', 'mr', 'nl', 'no', 'pl', 'pt',
    'ro', 'ru', 'sk', 'sl', 'sv', 'ta', 'te', 'th', 'tr', 'uk', 'vi', 'zh', 'zh-Hant',
  ];

  const DEFAULT_SETTINGS = {
    showEnglish: true,
    followAudio: true,
    focusMode: false,
    miniPlayer: false,
    sourceLanguage: 'auto',
    targetLanguage: 'en',
    onlineMaps: false,
    dictationMode: false,
    loopParagraph: false,
  };

  const SETTINGS_SCHEMA_VERSION = 4;
  const CAPTION_DATA_REQUEST = 'ecouter:get-caption-data';
  const STUDY_API_REQUEST = 'ecouter:study-api';
  const STUDY_API_PERMISSION_REQUEST = 'ecouter:request-study-api-permission';
  const TRANSLATION_MAP_CACHE_KEY = 'ecouterTranslationMapsV1';
  const DICTATION_PROGRESS_KEY = 'ecouterDictationProgressV1';
  const TRANSLATION_CACHE_LIMIT = 64;
  const CHANNEL_TIMING_MAP_PATH = 'channel-maps/leo.json';
  let channelTimingMapPromise = null;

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
      this.activeFrenchIndex = -1;
      this.activeEnglishIndex = -1;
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
      this.translationRun = 0;
      this.captionMetadata = null;
      this.paragraphSource = '';
      this.currentStudy = null;
      this.sourceLanguage = 'und';
      this.targetLanguage = 'en';
      this.sourceTrack = null;
      this.pipeline = new pipelineModule.StudyPipeline({
        localRepository: createLocalTranslationRepository(),
        remoteRepository: createRemoteTranslationRepository(),
      });
    }

    async toggle() {
      if (this.active) this.deactivate();
      else await this.activate();
    }

    async activate() {
      if (this.active) return;
      this.active = true;
      this.abort = new AbortController();
      this.currentVideoId = core.extractVideoId(location.href);

      if (!this.currentVideoId) {
        this.active = false;
        return;
      }

      await this.loadSettings();
      if (!this.active) return;

      this.installPageStyles();
      await this.mountInterface();
      if (!this.active || !this.host) return;

      this.bindInterface();
      this.applySettings();
      this.connectVideo();
      this.observePlayer();
      this.bindPageEvents();
      this.updateVideoHeading();
      void this.loadTranscriptFromPage({ preferCache: true });
      this.maintenanceTimer = window.setInterval(() => this.maintain(), 1000);
    }

    deactivate() {
      if (!this.active) return;
      this.active = false;
      this.translationRun += 1;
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
      this.loopIndex = -1;
      this.browsingTranscript = false;
      try {
        this.translator?.destroy?.();
      } catch {
        // The on-device translator may already have been released by Chrome.
      }
      this.translator = null;
      this.captionMetadata = null;
      this.paragraphSource = '';
      this.currentStudy = null;
      this.sourceTrack = null;
    }

    async loadSettings() {
      try {
        const stored = await chrome.storage.local.get(['ecouterSettings', 'ecouterSettingsSchema']);
        this.settings = { ...DEFAULT_SETTINGS, ...(stored.ecouterSettings || {}) };
        if (stored.ecouterSettingsSchema !== SETTINGS_SCHEMA_VERSION) {
          this.settings.miniPlayer = false;
          this.settings.focusMode = false;
          this.settings.onlineMaps = false;
          this.settings.dictationMode = false;
          this.settings.loopParagraph = false;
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
        const response = await fetch(chrome.runtime.getURL('content.css'));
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
          <div class="topbar-actions">
            <button type="button" class="quiet-button" data-action="refresh">Refresh transcript</button>
            <button type="button" class="quiet-button" data-action="import">Paste SRT/VTT</button>
            <button type="button" class="quiet-button" data-action="capture-english" title="Capture the target-language track selected in YouTube">Capture target</button>
            <button type="button" class="translate-button" data-action="translate">Translate to English</button>
            <button type="button" class="icon-button" data-action="close" aria-label="Close Écouter study mode">×</button>
          </div>
        </header>

        <section class="study-heading">
          <div>
            <span class="eyebrow">INTERACTIVE TRANSCRIPT</span>
            <h2 data-video-title>Current YouTube video</h2>
            <p data-status role="status" aria-live="polite">Looking for the transcript…</p>
          </div>
          <div class="setting-list" aria-label="Study mode settings">
            <button type="button" class="setting-toggle" data-setting="showEnglish" aria-pressed="true"><span data-target-toggle>Translation</span><i></i></button>
            <button type="button" class="setting-toggle" data-setting="followAudio" aria-pressed="true"><span>Follow audio</span><i></i></button>
            <button type="button" class="setting-toggle" data-setting="focusMode" aria-pressed="false"><span>Focus page</span><i></i></button>
            <button type="button" class="setting-toggle" data-setting="miniPlayer" aria-pressed="true"><span>Mini player</span><i></i></button>
            <button type="button" class="setting-toggle" data-setting="dictationMode" aria-pressed="false"><span>Dictation</span><i></i></button>
            <button type="button" class="setting-toggle" data-setting="loopParagraph" aria-pressed="false"><span>Repeat line</span><i></i></button>
            <button type="button" class="setting-toggle" data-setting="onlineMaps" data-online-setting aria-pressed="false"><span>Online maps</span><i></i></button>
          </div>
        </section>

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
            <p>Paste SRT, WebVTT, or copied transcript text containing timestamps. It stays local unless you have explicitly enabled online maps and request cloud translation.</p>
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
      };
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
      this.sourceTrack = null;
      this.sourceLanguage = this.settings.sourceLanguage === 'auto'
        ? 'und'
        : core.normalizeLanguageTag(this.settings.sourceLanguage);
      this.targetLanguage = core.normalizeLanguageTag(this.settings.targetLanguage || 'en');
      this.translator?.destroy?.();
      this.translator = null;
      this.updateLanguageInterface();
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
        if (document.fullscreenElement) this.setMiniPlayer(false);
      }, { signal });
    }

    installPageStyles() {
      document.querySelector('style[data-ecouter-page-style]')?.remove();
      this.pageStyle = document.createElement('style');
      this.pageStyle.dataset.ecouterPageStyle = 'true';
      this.pageStyle.textContent = `
        #ecouter-extension-root { display: block !important; width: 100% !important; margin: 28px 0 34px !important; contain: layout style; }
        html.ecouter-focus-mode ytd-watch-flexy #comments,
        html.ecouter-focus-mode ytd-watch-flexy #related { display: none !important; }
        html.ecouter-focus-mode ytd-watch-flexy #primary { width: 100% !important; max-width: none !important; margin: 0 auto !important; }
        html.ecouter-focus-mode ytd-watch-flexy #primary-inner { max-width: 1280px !important; margin: 0 auto !important; }
        [data-ecouter-mini-player="true"] {
          position: fixed !important;
          right: 18px !important;
          bottom: 18px !important;
          left: auto !important;
          top: auto !important;
          z-index: 2147483645 !important;
          width: min(390px, calc(100vw - 36px)) !important;
          min-width: 0 !important;
          max-width: 390px !important;
          height: auto !important;
          min-height: 0 !important;
          max-height: 220px !important;
          aspect-ratio: 16 / 9 !important;
          margin: 0 !important;
          padding: 0 !important;
          overflow: hidden !important;
          border: 1px solid rgba(151, 174, 207, .9) !important;
          border-radius: 12px !important;
          background: #081120 !important;
          box-shadow: 0 24px 68px rgba(4, 13, 30, .38) !important;
        }
        [data-ecouter-mini-player="true"] #player-container-inner,
        [data-ecouter-mini-player="true"] #player-container,
        [data-ecouter-mini-player="true"] #movie_player,
        [data-ecouter-mini-player="true"] ytd-player {
          width: 100% !important;
          min-width: 0 !important;
          max-width: 100% !important;
          height: 100% !important;
          min-height: 0 !important;
          max-height: 100% !important;
        }
        [data-ecouter-mini-player="true"] video.html5-main-video {
          width: 100% !important;
          min-width: 0 !important;
          max-width: 100% !important;
          height: 100% !important;
          min-height: 0 !important;
          max-height: 100% !important;
          object-fit: contain !important;
        }
        #ecouter-mini-close {
          position: fixed !important;
          right: 25px !important;
          bottom: 208px !important;
          z-index: 2147483647 !important;
          display: grid !important;
          width: 30px !important;
          height: 30px !important;
          place-items: center !important;
          padding: 0 !important;
          border: 1px solid rgba(255,255,255,.5) !important;
          border-radius: 50% !important;
          background: rgba(5,16,35,.88) !important;
          color: white !important;
          font: 22px/1 system-ui !important;
          cursor: pointer !important;
          box-shadow: 0 4px 16px rgba(0,0,0,.24) !important;
        }
        @media (max-width: 720px) {
          #ecouter-extension-root { margin-top: 18px !important; }
          [data-ecouter-mini-player="true"] { right: 10px !important; bottom: 10px !important; width: min(310px, calc(100vw - 20px)) !important; max-width: 310px !important; max-height: 175px !important; }
          #ecouter-mini-close { right: 16px !important; bottom: 164px !important; }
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
      const onlineSetting = this.shadow.querySelector('[data-online-setting]');
      if (onlineSetting) onlineSetting.hidden = !config.studyMapApiBaseUrl;
      if (this.refs.sourceLanguage) this.refs.sourceLanguage.value = this.settings.sourceLanguage || 'auto';
      if (this.refs.targetLanguage) this.refs.targetLanguage.value = this.settings.targetLanguage || 'en';
      this.updateLanguageInterface();
      if (!this.settings.followAudio) this.setBrowsingTranscript(false);
      if (!this.settings.miniPlayer) this.setMiniPlayer(false);
      else if (this.playerPastViewport && !document.fullscreenElement) this.setMiniPlayer(true);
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

    async readSupportedTimingMap() {
      if (!this.currentVideoId) return null;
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
      const videoMap = map?.videos?.[this.currentVideoId];
      return videoMap ? { ...videoMap, schemaVersion: map.schemaVersion } : null;
    }

    async requestCaptionMetadata() {
      try {
        const response = await chrome.runtime.sendMessage({ type: CAPTION_DATA_REQUEST });
        if (!response?.ok || response.data?.videoId !== this.currentVideoId) return null;
        return response.data;
      } catch (error) {
        console.warn('Écouter could not read caption tracks from the YouTube player.', error);
        return null;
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
      return tracks.find((track) => track.vssId && track.vssId === metadata.selectedVssId)
        || (metadata.selectedLanguage ? this.chooseCaptionTrack(tracks, metadata.selectedLanguage) : null)
        || (metadata.defaultAudioLanguage ? this.chooseCaptionTrack(tracks, metadata.defaultAudioLanguage) : null)
        || tracks.find((track) => track.isDefault)
        || tracks[0]
        || null;
    }

    async detectSourceLanguage(segments) {
      const configured = this.settings.sourceLanguage || 'auto';
      if (configured !== 'auto') return core.normalizeLanguageTag(configured);
      const fromTrack = this.sourceTrack?.languageCode || this.captionMetadata?.selectedLanguage;
      if (fromTrack) return core.normalizeLanguageTag(fromTrack);
      const DetectorApi = globalThis.LanguageDetector;
      if (!DetectorApi || !segments.length) return 'und';
      try {
        const availability = await DetectorApi.availability();
        if (!['available', 'readily'].includes(availability)) return 'und';
        const detector = await DetectorApi.create();
        const sample = segments.slice(0, 12).map((segment) => segment.source).join(' ').slice(0, 4000);
        const result = await detector.detect(sample);
        detector.destroy?.();
        return core.normalizeLanguageTag(result?.[0]?.detectedLanguage || 'und');
      } catch {
        return 'und';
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
      return core.parseJson3Captions(JSON.parse(body));
    }

    async loadCaptionsFromPlayer() {
      const metadata = await this.requestCaptionMetadata();
      if (!metadata) return [];
      this.captionMetadata = metadata;

      const sourceTrack = this.chooseSourceTrack(metadata);
      this.sourceTrack = sourceTrack;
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
      if (!source.length) source = core.parseYoutubeTranscriptResponse(metadata.transcript);
      if (!source.length && sourceTrack) {
        const transcriptReason = metadata.transcript
          ? 'the transcript response contained no readable cue rows'
          : metadata.transcriptError || 'the transcript endpoint was unavailable';
        throw new Error(transcriptReason);
      }
      if (!source.length) return [];

      this.sourceLanguage = await this.detectSourceLanguage(source);
      this.updateLanguageInterface();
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

      return target.length ? core.alignTranslationSegments(source, target) : source;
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
      document.documentElement.classList.remove('ecouter-focus-mode');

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
      return this.waitForTranscriptSegments();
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
      const run = ++this.translationRun;
      this.setStatus('Finding this video’s transcript…', 'working');
      let cues = [];

      try {
        cues = await this.loadCaptionsFromPlayer();
      } catch (error) {
        console.debug('Écouter is switching to YouTube’s visible transcript.', error);
      }
      if (!this.active || run !== this.translationRun) return;

      if (!cues.length) cues = this.extractTranscriptFromPage();
      if (!cues.length) {
        const opened = await this.openTranscriptPanel();
        if (!this.active || run !== this.translationRun) return;
        if (opened) {
          await delay(350);
          cues = this.extractTranscriptFromPage();
        }
      }
      if (!cues.length) {
        this.segments = [];
        this.currentStudy = null;
        this.renderRows();
        this.setStatus('No transcript is available for this video. You can paste an SRT/VTT file instead.', 'waiting');
        return;
      }
      if (this.sourceLanguage === 'und') {
        this.sourceLanguage = await this.detectSourceLanguage(cues);
      }
      this.targetLanguage = core.normalizeLanguageTag(this.settings.targetLanguage || 'en');
      this.updateLanguageInterface();
      const timingMap = await this.readSupportedTimingMap();
      if (!this.active || run !== this.translationRun) return;
      const study = await this.pipeline.prepare({
        provider: 'youtube',
        mediaId: this.currentVideoId,
        trackId: this.sourceTrack?.vssId || this.sourceTrack?.languageCode || this.sourceLanguage,
        title: this.captionMetadata?.title || this.refs.title?.textContent || '',
        sourceLanguage: this.sourceLanguage,
        targetLanguage: this.targetLanguage,
        cues,
        timingMap,
        allowRemote: Boolean(this.settings.onlineMaps && config.studyMapApiBaseUrl),
        translationSource: cues.some((cue) => cue.target) ? 'youtube-caption-track' : '',
      });
      if (!this.active || run !== this.translationRun) return;
      this.currentStudy = study;
      this.paragraphSource = study.paragraphSource;
      this.segments = study.paragraphs;
      this.renderRows();
      const channel = this.captionMetadata?.channelName ? ` from ${this.captionMetadata.channelName}` : '';
      const bilingual = this.segments.some((segment) => segment.target);
      const method = this.paragraphSource === 'bundled-timing-map'
        ? ' using the compatible bundled timing map'
        : study.translationSource === 'online-cache'
          ? ' with a reusable online translation map'
          : study.translationSource === 'local-cache'
            ? ' with a fingerprinted local translation map'
            : ' with the reusable local pipeline';
      this.setStatus(`${this.segments.length} ${bilingual ? 'bilingual' : languageLabel(this.sourceLanguage)} paragraphs built${channel}${method}.`, 'ready');
      if (!bilingual) void this.fillMissingTranslation();
    }

    async captureEnglishFromPage() {
      const targetName = languageLabel(this.targetLanguage);
      if (!this.segments.length) {
        this.setStatus(`Load the source transcript before capturing a ${targetName} track.`, 'error');
        return;
      }
      const targetRows = this.extractTranscriptFromPage();
      if (!targetRows.length) {
        this.setStatus(`No ${targetName} transcript rows are currently visible in YouTube.`, 'error');
        return;
      }

      const previousTarget = this.segments.map((segment) => segment.target);
      const previousTargetWords = this.segments.map((segment) => segment.targetWords);
      const aligned = core.alignTranslationSegments(this.segments, targetRows);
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
        this.refs.translate.textContent = `${targetName} ready`;
        if (this.currentStudy) {
          this.currentStudy = await this.pipeline.saveTranslations(
            this.currentStudy,
            this.segments.map((segment) => segment.target),
            'youtube-visible-track',
          );
        }
      }
    }

    renderRows() {
      if (!this.refs.rows) return;
      this.refs.rows.replaceChildren();
      this.rows = [];
      this.activeIndex = -1;
      this.activeFrenchIndex = -1;
      this.activeEnglishIndex = -1;
      this.loopIndex = -1;
      this.refs.empty.hidden = this.segments.length > 0;
      this.refs.translate.disabled = this.segments.length === 0;
      const targetName = languageLabel(this.targetLanguage);
      this.refs.translate.textContent = this.segments.some((segment) => segment.target)
        ? `${targetName} ready`
        : `Translate to ${targetName}`;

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
      this.updatePlayback();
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
        : core.buildWordCues(segment.target, segment.start, segment.end, this.targetLanguage);
    }

    fillEnglishCell(container, segment, cues = this.englishWordCues(segment)) {
      if (!segment.target) {
        const placeholder = document.createElement('span');
        placeholder.className = 'translation-placeholder';
        placeholder.textContent = `${languageLabel(this.targetLanguage)} translation will appear here.`;
        container.append(placeholder);
        return [];
      }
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
      if (!this.video || !this.segments.length) return;
      const time = this.video.currentTime;
      const loopSegment = this.segments[this.loopIndex];
      if (this.settings.loopParagraph && loopSegment && time >= loopSegment.end - 0.03) {
        this.video.currentTime = loopSegment.start;
        return;
      }
      const nextIndex = core.findActiveIndex(this.segments, time);
      if (nextIndex !== this.activeIndex) {
        const previous = this.rows[this.activeIndex];
        previous?.row.classList.remove('is-active');
        this.clearActiveWord(previous, 'frenchElements', this.activeFrenchIndex);
        this.clearActiveWord(previous, 'englishElements', this.activeEnglishIndex);
        this.activeIndex = nextIndex;
        this.activeFrenchIndex = -1;
        this.activeEnglishIndex = -1;
        if (this.settings.loopParagraph && nextIndex >= 0) this.loopIndex = nextIndex;
        const current = this.rows[nextIndex];
        current?.row.classList.add('is-active');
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
      if (!model) return;
      this.activeFrenchIndex = this.updateActiveWord(model, 'frenchWords', 'frenchElements', this.activeFrenchIndex, time);
      this.activeEnglishIndex = this.updateActiveWord(model, 'englishWords', 'englishElements', this.activeEnglishIndex, time);
    }

    updateActiveWord(model, cueKey, elementKey, previousIndex, time) {
      const nextIndex = model[cueKey].findIndex((cue) => time >= cue.start && time < cue.end);
      if (nextIndex === previousIndex) return previousIndex;
      this.clearActiveWord(model, elementKey, previousIndex);
      model[elementKey][nextIndex]?.classList.add('is-current');
      return nextIndex;
    }

    clearActiveWord(model, elementKey, index) {
      model?.[elementKey]?.[index]?.classList.remove('is-current');
    }

    seek(time) {
      if (!this.video || !Number.isFinite(time)) return;
      if (this.settings.loopParagraph) this.loopIndex = core.findActiveIndex(this.segments, time);
      this.video.currentTime = Math.max(0, Math.min(time, this.video.duration || time));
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
      if (!completedLocally && this.settings.onlineMaps && config.studyMapApiBaseUrl) {
        await this.requestRemoteTranslation();
      }
    }

    async requestRemoteTranslation() {
      if (!this.currentStudy || !this.settings.onlineMaps || !config.studyMapApiBaseUrl) return false;
      this.setStatus(`Checking the online map service for ${languageLabel(this.targetLanguage)}…`, 'working');
      try {
        const response = await this.pipeline.requestRemoteTranslation(this.currentStudy);
        if (!response?.study) {
          this.setStatus('The translation job is queued. The local transcript remains ready while it finishes.', 'waiting');
          return false;
        }
        this.currentStudy = response.study;
        this.segments = response.study.paragraphs;
        this.renderRows();
        this.setStatus(`${this.segments.length} bilingual paragraphs loaded from the reusable online pipeline.`, 'ready');
        return true;
      } catch (error) {
        console.warn('Écouter online translation failed; local study mode remains available.', error);
        this.setStatus(`Online translation is unavailable: ${error?.message || 'unknown error'}`, 'error');
        return false;
      }
    }

    async translateAll({ automatic = false } = {}) {
      if (!this.segments.length) return false;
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
        if (!automatic && this.settings.onlineMaps) return this.requestRemoteTranslation();
        if (!automatic) this.setStatus(`On-device translation is unavailable. Select ${targetName} in YouTube’s transcript menu, then choose Capture ${targetName}.`, 'error');
        return false;
      }

      const run = ++this.translationRun;
      this.refs.translate.disabled = true;
      this.refs.translate.textContent = 'Preparing translation…';

      try {
        if (!this.translator) {
          const availability = await TranslatorApi.availability({
            sourceLanguage: this.sourceLanguage,
            targetLanguage: this.targetLanguage,
          });
          if (availability === 'unavailable' || availability === 'no') {
            if (automatic) return false;
            throw new Error(`${sourceName} to ${targetName} translation is unavailable in this Chrome installation.`);
          }
          if (automatic && !['available', 'readily'].includes(availability)) return false;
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
          if (!this.active || run !== this.translationRun) {
            translator.destroy?.();
            return;
          }
          this.translator = translator;
        }

        for (let index = 0; index < this.segments.length; index += 1) {
          if (!this.active || run !== this.translationRun) return;
          const segment = this.segments[index];
          if (!segment.target) {
            segment.target = String(await this.translator.translate(segment.source)).trim();
            segment.english = segment.target;
            segment.targetWords = [];
            segment.englishWords = segment.targetWords;
            this.refreshEnglishRow(index);
          }
          const percent = Math.round(((index + 1) / this.segments.length) * 100);
          this.refs.translate.textContent = `Translating… ${percent}%`;
          this.setStatus(`Translating locally… ${index + 1} of ${this.segments.length} paragraphs`, 'working');
        }

        if (this.currentStudy) {
          this.currentStudy = await this.pipeline.saveTranslations(
            this.currentStudy,
            this.segments.map((segment) => segment.target),
            'chrome-on-device',
          );
          this.segments = this.currentStudy.paragraphs;
          this.renderRows();
        }
        this.setStatus(`${this.segments.length} bilingual paragraphs ready. Translation stayed on this device.`, 'ready');
        this.refs.translate.textContent = `${targetName} ready`;
        return true;
      } catch (error) {
        console.error('Écouter translation failed.', error);
        if (!automatic) {
          this.setStatus(error?.message || 'The on-device translation could not be completed.', 'error');
          this.refs.translate.textContent = 'Try translation again';
        }
        return false;
      } finally {
        if (this.active && run === this.translationRun) {
          this.refs.translate.disabled = false;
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
      const cues = core.parseCaptionFile(this.refs.importText.value, this.video?.duration);
      if (!cues.length) {
        this.refs.importError.textContent = 'No valid timestamps and caption rows were found.';
        return;
      }
      this.translationRun += 1;
      this.sourceTrack = null;
      this.sourceLanguage = await this.detectSourceLanguage(cues);
      this.targetLanguage = core.normalizeLanguageTag(this.settings.targetLanguage || 'en');
      this.currentStudy = await this.pipeline.prepare({
        provider: 'local-import',
        mediaId: this.currentVideoId,
        trackId: 'manual',
        title: this.refs.title?.textContent || '',
        sourceLanguage: this.sourceLanguage,
        targetLanguage: this.targetLanguage,
        cues,
        allowRemote: Boolean(this.settings.onlineMaps && config.studyMapApiBaseUrl),
      });
      this.segments = this.currentStudy.paragraphs;
      this.paragraphSource = this.currentStudy.paragraphSource;
      this.renderRows();
      this.closeImport();
      this.updateLanguageInterface();
      this.setStatus(`${this.segments.length} imported ${languageLabel(this.sourceLanguage)} paragraphs built locally. Choose Translate to add ${languageLabel(this.targetLanguage)}.`, 'ready');
      if (!this.segments.some((segment) => segment.target)) void this.fillMissingTranslation();
    }

    observePlayer() {
      this.stopPlayerObserver();
      const container = document.querySelector('ytd-watch-flexy #player-container-outer')
        || document.querySelector('ytd-watch-flexy #player');
      if (!container?.parentElement) return;
      this.playerContainer = container;
      this.playerSentinel = document.createElement('span');
      this.playerSentinel.setAttribute('aria-hidden', 'true');
      this.playerSentinel.style.cssText = 'display:block;width:1px;height:1px;pointer-events:none;';
      container.parentElement.insertBefore(this.playerSentinel, container);
      this.playerObserver = new IntersectionObserver(([entry]) => {
        this.playerPastViewport = !entry.isIntersecting && entry.boundingClientRect.bottom < 0;
        const shouldMinimize = this.playerPastViewport
          && this.settings.miniPlayer
          && !document.fullscreenElement
          && this.active;
        this.setMiniPlayer(shouldMinimize);
      }, { threshold: 0 });
      this.playerObserver.observe(this.playerSentinel);
    }

    stopPlayerObserver() {
      this.playerObserver?.disconnect();
      this.playerObserver = null;
      this.playerSentinel?.remove();
      this.playerSentinel = null;
      this.playerPastViewport = false;
    }

    setMiniPlayer(enabled) {
      if (!this.playerContainer) return;
      if (enabled) {
        this.playerContainer.dataset.ecouterMiniPlayer = 'true';
        if (!this.miniClose) {
          this.miniClose = document.createElement('button');
          this.miniClose.id = 'ecouter-mini-close';
          this.miniClose.type = 'button';
          this.miniClose.textContent = '×';
          this.miniClose.setAttribute('aria-label', 'Close mini player');
          this.miniClose.addEventListener('click', () => {
            this.settings.miniPlayer = false;
            this.saveSettings();
            this.applySettings();
          }, { signal: this.abort?.signal });
          document.body.append(this.miniClose);
        }
      } else {
        delete this.playerContainer.dataset.ecouterMiniPlayer;
        this.miniClose?.remove();
        this.miniClose = null;
      }
    }

    async handleNavigation() {
      await delay(350);
      if (!this.active) return;
      const videoId = core.extractVideoId(location.href);
      if (!videoId) {
        this.deactivate();
        return;
      }
      if (videoId === this.currentVideoId) return;
      this.currentVideoId = videoId;
      this.captionMetadata = null;
      this.paragraphSource = '';
      this.currentStudy = null;
      this.sourceTrack = null;
      this.sourceLanguage = this.settings.sourceLanguage === 'auto'
        ? 'und'
        : core.normalizeLanguageTag(this.settings.sourceLanguage);
      this.targetLanguage = core.normalizeLanguageTag(this.settings.targetLanguage || 'en');
      this.translationRun += 1;
      this.segments = [];
      this.renderRows();
      this.setMiniPlayer(false);
      this.stopPlayerObserver();
      this.disconnectVideo();
      this.updateVideoHeading();
      await delay(650);
      if (!this.active) return;
      await this.ensureMounted();
      this.connectVideo();
      this.observePlayer();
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
      const pageVideo = document.querySelector('video.html5-main-video') || document.querySelector('video');
      if (pageVideo && pageVideo !== this.video) this.connectVideo();
      if (!this.playerContainer?.isConnected) {
        this.setMiniPlayer(false);
        this.observePlayer();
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
