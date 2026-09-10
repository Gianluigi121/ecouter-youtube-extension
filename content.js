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

  const DEFAULT_SETTINGS = {
    showEnglish: true,
    followAudio: true,
    focusMode: false,
    miniPlayer: false,
  };

  const SETTINGS_SCHEMA_VERSION = 3;
  const CAPTION_DATA_REQUEST = 'ecouter:get-caption-data';
  const TRANSCRIPT_CACHE_KEY = 'ecouterTranscriptCacheV4';
  const TRANSCRIPT_CACHE_LIMIT = 24;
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

  class EcouterController {
    constructor() {
      this.active = false;
      this.settings = { ...DEFAULT_SETTINGS };
      this.segments = [];
      this.rows = [];
      this.activeIndex = -1;
      this.activeFrenchIndex = -1;
      this.activeEnglishIndex = -1;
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
      this.browsingTranscript = false;
      try {
        this.translator?.destroy?.();
      } catch {
        // The on-device translator may already have been released by Chrome.
      }
      this.translator = null;
      this.captionMetadata = null;
      this.paragraphSource = '';
    }

    async loadSettings() {
      try {
        const stored = await chrome.storage.local.get(['ecouterSettings', 'ecouterSettingsSchema']);
        this.settings = { ...DEFAULT_SETTINGS, ...(stored.ecouterSettings || {}) };
        if (stored.ecouterSettingsSchema !== SETTINGS_SCHEMA_VERSION) {
          this.settings.miniPlayer = false;
          this.settings.focusMode = false;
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
          <div class="topbar-actions">
            <button type="button" class="quiet-button" data-action="refresh">Refresh transcript</button>
            <button type="button" class="quiet-button" data-action="import">Paste SRT/VTT</button>
            <button type="button" class="quiet-button" data-action="capture-english" title="Capture an English track selected in YouTube">Capture English</button>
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
            <button type="button" class="setting-toggle" data-setting="showEnglish" aria-pressed="true"><span>English</span><i></i></button>
            <button type="button" class="setting-toggle" data-setting="followAudio" aria-pressed="true"><span>Follow audio</span><i></i></button>
            <button type="button" class="setting-toggle" data-setting="focusMode" aria-pressed="false"><span>Focus page</span><i></i></button>
            <button type="button" class="setting-toggle" data-setting="miniPlayer" aria-pressed="true"><span>Mini player</span><i></i></button>
          </div>
        </section>

        <div class="column-headings">
          <span class="time-heading">Time</span>
          <span>Français</span>
          <span class="english-column">English translation</span>
        </div>

        <section class="transcript" aria-label="Synchronized bilingual transcript">
          <div class="empty-state" data-empty>
            <div class="empty-mark">FR / EN</div>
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
                <h3 id="ecouter-import-title">Paste a timestamped French transcript</h3>
              </div>
              <button type="button" class="icon-button" data-action="cancel-import" aria-label="Close import dialog">×</button>
            </div>
            <p>Paste SRT, WebVTT, or copied transcript text containing timestamps. It stays in this tab and is not uploaded.</p>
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
      on('[data-action="confirm-import"]', 'click', () => this.confirmImport());
      on('[data-action="capture-english"]', 'click', () => this.captureEnglishFromPage());
      on('[data-action="translate"]', 'click', () => void this.translateAll());
      on('[data-action="return-current"]', 'click', () => this.returnToCurrentLine());
      on('[data-setting]', 'click', (event) => {
        const setting = event.currentTarget.dataset.setting;
        if (!(setting in DEFAULT_SETTINGS)) return;
        this.settings[setting] = !this.settings[setting];
        this.saveSettings();
        this.applySettings();
      });

      this.refs.modal.addEventListener('click', (event) => {
        if (event.target === this.refs.modal) this.closeImport();
      }, { signal });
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
      document.documentElement.classList.toggle('ecouter-focus-mode', this.settings.focusMode);
      this.shadow.querySelectorAll('[data-setting]').forEach((button) => {
        const enabled = Boolean(this.settings[button.dataset.setting]);
        button.setAttribute('aria-pressed', String(enabled));
        button.classList.toggle('is-on', enabled);
      });
      if (!this.settings.followAudio) this.setBrowsingTranscript(false);
      if (!this.settings.miniPlayer) this.setMiniPlayer(false);
      else if (this.playerPastViewport && !document.fullscreenElement) this.setMiniPlayer(true);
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

    async readCachedTranscript() {
      if (!this.currentVideoId) return [];
      try {
        const stored = await chrome.storage.local.get(TRANSCRIPT_CACHE_KEY);
        const entry = stored[TRANSCRIPT_CACHE_KEY]?.[this.currentVideoId];
        if (!entry?.segments?.length) return [];
        this.captionMetadata = entry.metadata || null;
        this.paragraphSource = entry.paragraphSource || 'local-cache';
        return core.normalizeSegments(entry.segments, this.video?.duration);
      } catch (error) {
        console.warn('Écouter could not read its local transcript cache.', error);
        return [];
      }
    }

    async cacheTranscript(segments) {
      if (!this.currentVideoId || !segments.length) return;
      try {
        const stored = await chrome.storage.local.get(TRANSCRIPT_CACHE_KEY);
        const cache = stored[TRANSCRIPT_CACHE_KEY] || {};
        cache[this.currentVideoId] = {
          updatedAt: Date.now(),
          metadata: this.captionMetadata || {
            videoId: this.currentVideoId,
            title: this.refs.title?.textContent || '',
            channelId: '',
            channelName: '',
          },
          paragraphSource: this.paragraphSource,
          segments,
        };
        const trimmed = Object.fromEntries(
          Object.entries(cache)
            .sort(([, left], [, right]) => (right.updatedAt || 0) - (left.updatedAt || 0))
            .slice(0, TRANSCRIPT_CACHE_LIMIT),
        );
        await chrome.storage.local.set({ [TRANSCRIPT_CACHE_KEY]: trimmed });
      } catch (error) {
        console.warn('Écouter could not save this transcript locally.', error);
      }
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
      return map?.videos?.[this.currentVideoId] || null;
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

      const frenchTrack = this.chooseCaptionTrack(metadata.tracks, 'fr');
      this.setStatus('Loading timestamped French cues from YouTube…', 'working');
      let french = core.parseYoutubeTranscriptResponse(metadata.transcript);
      if (!french.length && frenchTrack) {
        try {
          french = await this.fetchCaptionTrack(frenchTrack);
        } catch (error) {
          const transcriptReason = metadata.transcript
            ? 'the transcript response contained no readable cue rows'
            : metadata.transcriptError || 'the transcript endpoint was unavailable';
          throw new Error(`${transcriptReason}; ${error.message}`);
        }
      }
      if (!french.length) return [];

      let english = [];
      const englishTrack = this.chooseCaptionTrack(metadata.tracks, 'en');
      try {
        if (englishTrack) english = await this.fetchCaptionTrack(englishTrack);
        else if (frenchTrack?.isTranslatable) english = await this.fetchCaptionTrack(frenchTrack, 'en');
      } catch (error) {
        console.warn('Écouter loaded French cues but not the optional English track.', error);
      }

      return english.length ? core.alignTranslationSegments(french, english) : french;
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
      let segments = preferCache ? await this.readCachedTranscript() : [];
      let source = segments.length ? 'cache' : '';
      if (!this.active || run !== this.translationRun) return;

      if (!segments.length) {
        try {
          segments = await this.loadCaptionsFromPlayer();
          if (segments.length) source = 'player';
        } catch (error) {
          console.debug('Écouter is switching to YouTube’s visible transcript.', error);
        }
      }
      if (!this.active || run !== this.translationRun) return;

      if (!segments.length) segments = this.extractTranscriptFromPage();
      if (!segments.length) {
        const opened = await this.openTranscriptPanel();
        if (!this.active || run !== this.translationRun) return;
        if (opened) {
          await delay(350);
          segments = this.extractTranscriptFromPage();
        }
      }
      if (!segments.length) {
        this.segments = [];
        this.renderRows();
        this.setStatus('No transcript is available for this video. You can paste an SRT/VTT file instead.', 'waiting');
        return;
      }
      if (source !== 'cache') {
        const timingMap = await this.readSupportedTimingMap();
        if (!this.active || run !== this.translationRun) return;
        const mapped = timingMap ? core.applyParagraphTimingMap(segments, timingMap) : [];
        if (mapped.length) {
          segments = mapped;
          this.paragraphSource = 'leo-timing-map';
        } else {
          segments = core.groupSegmentsIntoParagraphs(segments);
          this.paragraphSource = timingMap ? 'local-fallback-word-count-changed' : 'local-fallback';
        }
      }
      this.segments = segments;
      this.renderRows();
      if (source !== 'cache') void this.cacheTranscript(segments);
      const channel = this.captionMetadata?.channelName ? ` from ${this.captionMetadata.channelName}` : '';
      const bilingual = segments.some((segment) => segment.english);
      const method = this.paragraphSource === 'leo-timing-map'
        ? ' using the local Leo timing map'
        : this.paragraphSource === 'local-cache'
          ? ' from the local cache'
          : ' locally';
      this.setStatus(`${segments.length} ${bilingual ? 'bilingual' : 'French'} paragraphs built${channel}${method}.`, 'ready');
    }

    captureEnglishFromPage() {
      if (!this.segments.length) {
        this.setStatus('Load the French transcript before capturing an English track.', 'error');
        return;
      }
      const englishRows = this.extractTranscriptFromPage();
      if (!englishRows.length) {
        this.setStatus('No English transcript rows are currently visible in YouTube.', 'error');
        return;
      }

      const previousEnglish = this.segments.map((segment) => segment.english);
      const previousEnglishWords = this.segments.map((segment) => segment.englishWords);
      const aligned = core.alignTranslationSegments(this.segments, englishRows);
      let matched = 0;
      let unchanged = 0;
      this.segments.forEach((segment, index) => {
        const translation = aligned[index]?.english || '';
        if (!translation) return;
        if (translation.toLocaleLowerCase('fr') === segment.french.toLocaleLowerCase('fr')) unchanged += 1;
        segment.english = translation;
        segment.englishWords = englishRows.filter((candidate) => (
          candidate.start < segment.end - 0.001 && candidate.end > segment.start + 0.001
        )).flatMap((candidate) => core.buildWordCues(candidate.french, candidate.start, candidate.end));
        this.refreshEnglishRow(index);
        matched += 1;
      });

      if (!matched) {
        this.setStatus('The visible English rows did not match the French timestamps.', 'error');
      } else if (unchanged / matched > 0.7) {
        this.segments.forEach((segment, index) => {
          segment.english = previousEnglish[index];
          segment.englishWords = previousEnglishWords[index];
        });
        this.segments.forEach((_, index) => this.refreshEnglishRow(index));
        this.setStatus('The transcript still appears to be French. Select an English track in YouTube, then capture again.', 'error');
      } else {
        this.setStatus(`${matched} English rows captured and aligned locally by timestamp.`, 'ready');
        this.refs.translate.textContent = 'English ready';
        void this.cacheTranscript(this.segments);
      }
    }

    renderRows() {
      if (!this.refs.rows) return;
      this.refs.rows.replaceChildren();
      this.rows = [];
      this.activeIndex = -1;
      this.activeFrenchIndex = -1;
      this.activeEnglishIndex = -1;
      this.refs.empty.hidden = this.segments.length > 0;
      this.refs.translate.disabled = this.segments.length === 0;
      this.refs.translate.textContent = this.segments.some((segment) => segment.english)
        ? 'English ready'
        : 'Translate to English';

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
        french.className = 'french-cell';
        french.lang = 'fr';
        const frenchWords = Array.isArray(segment.words) && segment.words.length
          ? segment.words
          : core.buildWordCues(segment.french, segment.start, segment.end);
        const frenchElements = this.appendWordButtons(french, frenchWords);

        const english = document.createElement('p');
        english.className = 'english-cell english-column';
        english.lang = 'en';
        const englishWords = this.englishWordCues(segment);
        const englishElements = this.fillEnglishCell(english, segment, englishWords);

        row.append(time, french, english);
        fragment.append(row);
        this.rows.push({ row, segment, french, english, frenchWords, frenchElements, englishWords, englishElements });
      });
      this.refs.rows.append(fragment);
      this.segments.forEach((_, index) => this.refreshEnglishRow(index));
      this.updatePlayback();
    }

    appendWordButtons(container, cues) {
      return cues.map((cue) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'word';
        button.textContent = cue.word;
        button.title = `Play from ${this.formatTime(cue.start)}`;
        button.addEventListener('click', () => this.seek(cue.start), { signal: this.abort.signal });
        container.append(button, ' ');
        return button;
      });
    }

    englishWordCues(segment) {
      return Array.isArray(segment.englishWords) && segment.englishWords.length
        ? segment.englishWords
        : core.buildWordCues(segment.english, segment.start, segment.end);
    }

    fillEnglishCell(container, segment, cues = this.englishWordCues(segment)) {
      if (!segment.english) {
        const placeholder = document.createElement('span');
        placeholder.className = 'translation-placeholder';
        placeholder.textContent = 'English translation will appear here.';
        container.append(placeholder);
        return [];
      }
      return this.appendWordButtons(container, cues);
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
      const nextIndex = core.findActiveIndex(this.segments, time);
      if (nextIndex !== this.activeIndex) {
        const previous = this.rows[this.activeIndex];
        previous?.row.classList.remove('is-active');
        this.clearActiveWord(previous, 'frenchElements', this.activeFrenchIndex);
        this.clearActiveWord(previous, 'englishElements', this.activeEnglishIndex);
        this.activeIndex = nextIndex;
        this.activeFrenchIndex = -1;
        this.activeEnglishIndex = -1;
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

    async translateAll() {
      if (!this.segments.length) return;
      const TranslatorApi = globalThis.Translator;
      if (!TranslatorApi) {
        this.setStatus('On-device translation is unavailable. Select English in YouTube’s transcript menu, then choose Capture English.', 'error');
        return;
      }

      const run = ++this.translationRun;
      this.refs.translate.disabled = true;
      this.refs.translate.textContent = 'Preparing translation…';

      try {
        if (!this.translator) {
          const availability = await TranslatorApi.availability({ sourceLanguage: 'fr', targetLanguage: 'en' });
          if (availability === 'unavailable' || availability === 'no') {
            throw new Error('French to English translation is unavailable in this Chrome installation.');
          }
          this.setStatus('Preparing Chrome’s on-device French–English language pack…', 'working');
          const translator = await TranslatorApi.create({
            sourceLanguage: 'fr',
            targetLanguage: 'en',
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
          if (!segment.english) {
            segment.english = String(await this.translator.translate(segment.french)).trim();
            segment.englishWords = [];
            this.refreshEnglishRow(index);
          }
          const percent = Math.round(((index + 1) / this.segments.length) * 100);
          this.refs.translate.textContent = `Translating… ${percent}%`;
          this.setStatus(`Translating locally… ${index + 1} of ${this.segments.length} paragraphs`, 'working');
        }

        this.setStatus(`${this.segments.length} bilingual paragraphs ready. Translation stayed on this device.`, 'ready');
        this.refs.translate.textContent = 'English ready';
        void this.cacheTranscript(this.segments);
      } catch (error) {
        console.error('Écouter translation failed.', error);
        this.setStatus(error?.message || 'The on-device translation could not be completed.', 'error');
        this.refs.translate.textContent = 'Try translation again';
      } finally {
        if (this.active && run === this.translationRun) this.refs.translate.disabled = false;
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

    confirmImport() {
      const cues = core.parseCaptionFile(this.refs.importText.value, this.video?.duration);
      if (!cues.length) {
        this.refs.importError.textContent = 'No valid timestamps and French caption rows were found.';
        return;
      }
      const segments = core.groupSegmentsIntoParagraphs(cues);
      this.translationRun += 1;
      this.segments = segments;
      this.renderRows();
      this.closeImport();
      this.setStatus(`${segments.length} imported French paragraphs built locally. Choose Translate to add English.`, 'ready');
      void this.cacheTranscript(this.segments);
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
