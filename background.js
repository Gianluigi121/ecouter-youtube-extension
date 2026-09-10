const YOUTUBE_VIDEO_URL = /^https:\/\/(?:www\.)?youtube\.com\/watch(?:\?|$)/;
const CAPTION_DATA_REQUEST = 'ecouter:get-caption-data';
const STUDY_API_REQUEST = 'ecouter:study-api';
const STUDY_API_PERMISSION_REQUEST = 'ecouter:request-study-api-permission';

try {
  importScripts('config.js');
} catch (error) {
  console.warn('Écouter could not load its optional online configuration.', error);
}

async function readCaptionData(tabId) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: async () => {
      let playerResponse = null;
      let selectedCaptionTrack = null;
      try {
        const player = document.querySelector('#movie_player');
        playerResponse = player?.getPlayerResponse?.() || null;
        selectedCaptionTrack = player?.getOption?.('captions', 'track') || null;
      } catch {
        // Some YouTube player variants do not expose getPlayerResponse.
      }
      playerResponse ||= window.ytInitialPlayerResponse || null;

      const details = playerResponse?.videoDetails || {};
      const tracks = playerResponse?.captions
        ?.playerCaptionsTracklistRenderer
        ?.captionTracks || [];

      const findTranscriptParams = (roots) => {
        const stack = roots.filter(Boolean);
        const visited = new Set();
        while (stack.length) {
          const value = stack.pop();
          if (!value || typeof value !== 'object' || visited.has(value)) continue;
          visited.add(value);
          const params = value.getTranscriptEndpoint?.params;
          if (typeof params === 'string' && params) return params;
          if (Array.isArray(value)) value.forEach((child) => stack.push(child));
          else Object.values(value).forEach((child) => stack.push(child));
        }
        return '';
      };

      const transcriptRoots = [window.ytInitialData];
      document.querySelectorAll([
        'ytd-video-description-transcript-section-renderer',
        'ytd-engagement-panel-section-list-renderer[target-id*="transcript" i]',
        'ytd-engagement-panel-section-list-renderer[data-target-id*="transcript" i]',
      ].join(', ')).forEach((element) => {
        transcriptRoots.push(element.data, element.__data?.data);
      });

      let transcript = null;
      let transcriptError = '';
      const transcriptParams = findTranscriptParams(transcriptRoots);
      if (transcriptParams) {
        try {
          const context = window.ytcfg?.get?.('INNERTUBE_CONTEXT') || null;
          const apiKey = window.ytcfg?.get?.('INNERTUBE_API_KEY') || '';
          if (!context) throw new Error('YouTube did not expose its transcript request context.');
          const endpoint = new URL('/youtubei/v1/get_transcript', location.origin);
          endpoint.searchParams.set('prettyPrint', 'false');
          if (apiKey) endpoint.searchParams.set('key', apiKey);
          const response = await fetch(endpoint.href, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ context, params: transcriptParams }),
          });
          const body = await response.text();
          if (!response.ok) throw new Error(`YouTube transcript returned ${response.status}.`);
          if (!body.trim()) throw new Error('YouTube returned an empty transcript response.');
          transcript = JSON.parse(body);
        } catch (error) {
          transcriptError = error?.message || 'YouTube transcript request failed.';
        }
      } else {
        transcriptError = 'YouTube did not expose a transcript endpoint for this page.';
      }

      return {
        videoId: details.videoId || new URL(location.href).searchParams.get('v') || '',
        title: details.title || document.title.replace(/\s*-\s*YouTube\s*$/, ''),
        channelId: details.channelId || '',
        channelName: details.author || '',
        defaultAudioLanguage: playerResponse?.microformat?.playerMicroformatRenderer?.defaultAudioLanguage || '',
        selectedLanguage: selectedCaptionTrack?.languageCode || '',
        selectedVssId: selectedCaptionTrack?.vssId || '',
        transcript,
        transcriptError,
        tracks: tracks.map((track) => ({
          baseUrl: track.baseUrl || '',
          languageCode: track.languageCode || '',
          name: track.name?.simpleText
            || track.name?.runs?.map((run) => run.text).join('')
            || track.languageCode
            || 'Captions',
          kind: track.kind || '',
          vssId: track.vssId || '',
          isDefault: Boolean(track.isDefault),
          isTranslatable: Boolean(track.isTranslatable),
        })).filter((track) => track.baseUrl),
      };
    },
  });

  return results[0]?.result || { videoId: '', tracks: [] };
}

function studyApiBaseUrl() {
  return String(globalThis.EcouterConfig?.studyMapApiBaseUrl || '').replace(/\/+$/u, '');
}

function studyApiOriginPattern() {
  const baseUrl = studyApiBaseUrl();
  if (!baseUrl) return '';
  try {
    return `${new URL(baseUrl).origin}/*`;
  } catch {
    return '';
  }
}

async function requestStudyApiPermission() {
  const origin = studyApiOriginPattern();
  if (!origin) return { ok: false, error: 'The online StudyMap service is not configured in this build.' };
  const alreadyGranted = await chrome.permissions.contains({ origins: [origin] });
  const granted = alreadyGranted || await chrome.permissions.request({ origins: [origin] });
  return granted
    ? { ok: true }
    : { ok: false, error: 'Chrome did not grant access to the configured StudyMap service.' };
}

async function callStudyApi(request) {
  const baseUrl = studyApiBaseUrl();
  if (!baseUrl) throw new Error('The online StudyMap service is not configured in this build.');
  const routes = {
    lookup: '/v1/study-maps/lookup',
    generate: '/v1/study-maps/generate',
  };
  const route = request.action === 'job'
    ? `/v1/jobs/${encodeURIComponent(request.jobId || '')}`
    : routes[request.action];
  if (!route) throw new Error('Unknown StudyMap API action.');
  const controller = new AbortController();
  const timeout = Number(request.timeout) || 10000;
  const timer = setTimeout(() => controller.abort(), Math.min(30000, Math.max(1000, timeout)));
  try {
    const response = await fetch(`${baseUrl}${route}`, {
      method: request.action === 'job' ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json' },
      body: request.action === 'job' ? undefined : JSON.stringify(request.body || {}),
      signal: controller.signal,
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok && response.status !== 404) {
      throw new Error(payload.error || `StudyMap API returned ${response.status}.`);
    }
    return { ok: response.ok, statusCode: response.status, data: payload };
  } finally {
    clearTimeout(timer);
  }
}

async function showBadge(tabId, text, color) {
  await chrome.action.setBadgeBackgroundColor({ tabId, color });
  await chrome.action.setBadgeText({ tabId, text });
  setTimeout(() => {
    void chrome.action.setBadgeText({ tabId, text: '' });
  }, 2200);
}

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab.id) return;

  if (!tab.url || !YOUTUBE_VIDEO_URL.test(tab.url)) {
    await showBadge(tab.id, 'YT', '#9f2d27');
    return;
  }

  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['config.js', 'core.js', 'packages/study-pipeline/index.js', 'content.js'],
    });
  } catch (error) {
    console.error('Écouter could not start on this tab.', error);
    await showBadge(tab.id, '!', '#9f2d27');
  }
});

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request?.type === STUDY_API_PERMISSION_REQUEST) {
    requestStudyApiPermission()
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error?.message || 'Permission request failed.' }));
    return true;
  }
  if (request?.type === STUDY_API_REQUEST) {
    callStudyApi(request)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error?.message || 'StudyMap request failed.' }));
    return true;
  }
  if (request?.type !== CAPTION_DATA_REQUEST) return false;
  if (!sender.tab?.id) {
    sendResponse({ ok: false, error: 'No YouTube tab was attached to this request.' });
    return false;
  }

  readCaptionData(sender.tab.id)
    .then((data) => sendResponse({ ok: true, data }))
    .catch((error) => sendResponse({
      ok: false,
      error: error?.message || 'YouTube caption metadata could not be read.',
    }));
  return true;
});
