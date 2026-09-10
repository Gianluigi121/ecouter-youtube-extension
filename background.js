const YOUTUBE_VIDEO_URL = /^https:\/\/(?:www\.)?youtube\.com\/watch(?:\?|$)/;
const CAPTION_DATA_REQUEST = 'ecouter:get-caption-data';

async function readCaptionData(tabId) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: async () => {
      let playerResponse = null;
      try {
        playerResponse = document.querySelector('#movie_player')?.getPlayerResponse?.() || null;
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
          isTranslatable: Boolean(track.isTranslatable),
        })).filter((track) => track.baseUrl),
      };
    },
  });

  return results[0]?.result || { videoId: '', tracks: [] };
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
      files: ['core.js', 'content.js'],
    });
  } catch (error) {
    console.error('Écouter could not start on this tab.', error);
    await showBadge(tab.id, '!', '#9f2d27');
  }
});

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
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
