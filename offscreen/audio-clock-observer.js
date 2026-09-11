(function installEcouterAudioClockObserver() {
  'use strict';

  const CONTROLLER_KEY = '__ecouterAudioClockObserverV1';
  const CAPTURE_STATE = 'ecouter:audio-capture-state';
  const CAPTURE_STATUS_REQUEST = 'ecouter:audio-capture-status-request';
  const CLOCK_OBSERVATION = 'ecouter:audio-clock-observation';
  const CLOCK_STATE = 'ecouter:audio-clock-state';
  const STOP_REQUEST = 'ecouter:audio-capture-stop-request';
  const configuredInterval = Number(globalThis.EcouterConfig?.audioClockSampleIntervalMs);
  const CLOCK_SAMPLE_INTERVAL_MS = Number.isFinite(configuredInterval)
    ? Math.max(80, Math.min(250, configuredInterval))
    : 125;
  const VIDEO_EVENTS = [
    'play',
    'pause',
    'seeking',
    'seeked',
    'ratechange',
    'waiting',
    'stalled',
    'playing',
    'emptied',
    'durationchange',
    'ended',
  ];

  function currentVideoId() {
    try {
      return new URL(location.href).searchParams.get('v') || '';
    } catch {
      return '';
    }
  }

  function monotonicWallClockMs() {
    return performance.timeOrigin + performance.now();
  }

  class AudioClockObserver {
    constructor() {
      this.session = null;
      this.video = null;
      this.videoAbort = null;
      this.interval = 0;
      this.currentEpochId = 0;
      this.adShowing = false;
      chrome.runtime.onMessage.addListener((message) => this.onRuntimeMessage(message));
      document.addEventListener('yt-navigate-start', () => this.onNavigationStart(), true);
      this.requestStatus();
    }

    refresh() {
      if (!this.session) {
        this.requestStatus();
        return;
      }
      if (currentVideoId() !== this.session.videoId) {
        this.onNavigationStart();
        return;
      }
      this.connectVideo();
    }

    requestStatus() {
      const request = chrome.runtime.sendMessage({ type: CAPTURE_STATUS_REQUEST });
      request?.then?.((response) => {
        if (response?.state?.active) this.activate(response.state);
      }).catch?.(() => undefined);
    }

    onRuntimeMessage(message) {
      if (message?.type === CAPTURE_STATE) {
        if (message.active) this.activate(message);
        else if (!message.sessionId || message.sessionId === this.session?.sessionId) this.deactivate();
      }
      if (message?.type === CLOCK_STATE && message.sessionId === this.session?.sessionId) {
        this.currentEpochId = Number(message.epochId) || 0;
      }
      return false;
    }

    activate(message) {
      if (!message.sessionId || message.videoId !== currentVideoId()) return;
      this.deactivate();
      this.session = {
        sessionId: String(message.sessionId),
        videoId: String(message.videoId),
        audioTrackId: String(message.audioTrackId || 'youtube:active'),
      };
      this.connectVideo();
      this.adShowing = Boolean(document.querySelector('#movie_player.ad-showing'));
      this.interval = window.setInterval(() => {
        if (!this.video?.isConnected) this.connectVideo();
        const nextAdShowing = Boolean(document.querySelector('#movie_player.ad-showing'));
        if (nextAdShowing !== this.adShowing) {
          this.adShowing = nextAdShowing;
          this.sendObservation('ad-transition', true);
        }
        this.sendObservation('sample', false);
      }, CLOCK_SAMPLE_INTERVAL_MS);
      this.sendObservation('activation', true);
    }

    deactivate() {
      this.videoAbort?.abort();
      this.videoAbort = null;
      this.video = null;
      window.clearInterval(this.interval);
      this.interval = 0;
      this.session = null;
      this.currentEpochId = 0;
      this.adShowing = false;
    }

    connectVideo() {
      const video = document.querySelector('video.html5-main-video')
        || document.querySelector('video');
      if (!video || video === this.video) return;
      this.videoAbort?.abort();
      this.videoAbort = new AbortController();
      this.video = video;
      VIDEO_EVENTS.forEach((eventName) => {
        video.addEventListener(eventName, () => this.sendObservation(eventName, true), {
          signal: this.videoAbort.signal,
        });
      });
      this.sendObservation('video-connected', true);
    }

    sendObservation(event, discontinuity) {
      if (!this.session || !this.video) return;
      if (currentVideoId() !== this.session.videoId) {
        this.onNavigationStart();
        return;
      }
      const message = chrome.runtime.sendMessage({
        type: CLOCK_OBSERVATION,
        ...this.session,
        epochId: this.currentEpochId,
        observation: {
          wallClockMs: monotonicWallClockMs(),
          videoTime: Number(this.video.currentTime) || 0,
          duration: Number.isFinite(this.video.duration) ? this.video.duration : null,
          playbackRate: Number(this.video.playbackRate) || 1,
          paused: Boolean(this.video.paused),
          seeking: Boolean(this.video.seeking),
          adShowing: this.adShowing,
          readyState: Number(this.video.readyState) || 0,
          event,
          discontinuity: Boolean(discontinuity),
        },
      });
      message?.catch?.(() => undefined);
    }

    onNavigationStart() {
      if (!this.session) return;
      const message = chrome.runtime.sendMessage({
        type: STOP_REQUEST,
        ...this.session,
        reason: 'navigation',
      });
      message?.catch?.(() => undefined);
      this.deactivate();
    }
  }

  const existing = globalThis[CONTROLLER_KEY];
  if (existing) {
    existing.refresh();
    return;
  }
  globalThis[CONTROLLER_KEY] = new AudioClockObserver();
})();
