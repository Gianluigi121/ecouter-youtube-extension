const YOUTUBE_VIDEO_URL = /^https:\/\/(?:www\.)?youtube\.com\/watch(?:\?|$)/;
const CAPTION_DATA_REQUEST = 'ecouter:get-caption-data';
const EXTENSION_STATE_REQUEST = 'ecouter:set-action-state';
const STUDY_API_REQUEST = 'ecouter:study-api';
const STUDY_API_PERMISSION_REQUEST = 'ecouter:request-study-api-permission';
const AUDIO_CAPTURE_START = 'ecouter:audio-capture-start';
const AUDIO_CAPTURE_STOP = 'ecouter:audio-capture-stop';
const AUDIO_CAPTURE_STOP_REQUEST = 'ecouter:audio-capture-stop-request';
const AUDIO_CAPTURE_STATUS_REQUEST = 'ecouter:audio-capture-status-request';
const AUDIO_CAPTURE_STATE = 'ecouter:audio-capture-state';
const AUDIO_CAPTURE_ENDED = 'ecouter:audio-capture-ended';
const AUDIO_CLOCK_OBSERVATION = 'ecouter:audio-clock-observation';
const AUDIO_CLOCK_STATE = 'ecouter:audio-clock-state';
const AUDIO_LANGUAGE_CONTEXT = 'ecouter:audio-language-context';
const AUDIO_IDENTITY_UPDATE = 'ecouter:audio-identity-update';
const AUDIO_TRANSPORT_CONFIGURE = 'ecouter:audio-transport-configure';
const AUDIO_TRANSPORT_STATE = 'ecouter:audio-transport-state';
const AUDIO_CHUNK_READY = 'ecouter:audio-chunk-ready';
const AUDIO_CHUNK_STATE = 'ecouter:audio-chunk-state';
const AUDIO_MAP_PATCH = 'ecouter:audio-map-patch';
const AUDIO_LOCAL_TRANSCRIPT = 'ecouter:audio-local-transcript';
const AUDIO_LOCAL_TRANSCRIPTION_STATE = 'ecouter:audio-local-transcription-state';
const CLOUD_CONSENT_UPDATED = 'ecouter:cloud-consent-updated';
const AUDIO_CAPTURE_STORAGE_KEY = 'ecouterAudioCaptureSessionsV1';
const CLOUD_AUDIO_CONSENT_KEY = 'ecouterCloudAudioConsentV1';
const OFFSCREEN_DOCUMENT_PATH = 'offscreen/offscreen.html';
const DEFAULT_AUDIO_TRACK_ID = 'youtube:active';
const AUDIO_UPLOAD_TRANSIENT_RETRIES = 2;
// A shared Worker lease is 15 seconds. Even if a gateway advertises a very
// short Retry-After value, keep polling beyond that lease so a reclaimed job
// can publish its conditional result before the client degrades.
const AUDIO_UPLOAD_PROCESSING_RETRIES = 18;
const AUDIO_UPLOAD_PROCESSING_MIN_DELAY_MS = 1000;
const MAX_PENDING_AUDIO_UPLOADS = 6;
const MAX_PENDING_AUDIO_BASE64_BYTES = 1_500_000;
const ACTION_ICONS = {
  inactive: {
    16: 'icons/icon-inactive-16.png',
    32: 'icons/icon-inactive-32.png',
    48: 'icons/icon-inactive-48.png',
    128: 'icons/icon-inactive-128.png',
  },
  active: {
    16: 'icons/icon-active-16.png',
    32: 'icons/icon-active-32.png',
    48: 'icons/icon-active-48.png',
    128: 'icons/icon-active-128.png',
  },
};

try {
  importScripts('config.js');
} catch (error) {
  console.warn('Écouter could not load its optional online configuration.', error);
}

const audioCapturesByTab = new Map();
// An offscreen start/identity swap announces its active state before the
// request promise resolves. Keep the exact expected envelope so that state can
// be accepted without allowing an older offscreen task to resurrect a session.
const pendingAudioCapturesByTab = new Map();
const studyModeActiveTabs = new Set();
// Transport credentials are short-lived runtime values. They are deliberately
// never written to chrome.storage or shipped in config.js.
const audioTransportsBySession = new Map();
const studyApiGrantsByTab = new Map();
const studyApiGrantRequestsByTab = new Map();
let creatingOffscreenDocument = null;
let closingOffscreenDocument = null;
const audioCaptureRegistryReady = chrome.storage.session
  .get(AUDIO_CAPTURE_STORAGE_KEY)
  .then((stored) => {
    const entries = stored[AUDIO_CAPTURE_STORAGE_KEY] || {};
    Object.entries(entries).forEach(([tabId, value]) => {
      const numericTabId = Number(tabId);
      if (Number.isInteger(numericTabId) && value?.sessionId) {
        audioCapturesByTab.set(numericTabId, value);
      }
    });
  })
  .catch(() => undefined);

function youtubeVideoId(url) {
  try {
    const parsed = new URL(url);
    if (!/(?:^|\.)youtube\.com$/u.test(parsed.hostname)) return '';
    return parsed.pathname === '/watch' ? parsed.searchParams.get('v') || '' : '';
  } catch {
    return '';
  }
}

function newAudioSession(tab) {
  const videoId = youtubeVideoId(tab.url);
  const sessionId = crypto.randomUUID();
  return {
    sessionId,
    tabId: tab.id,
    videoId,
    // A per-activation unresolved ID cannot collide original and dubbed maps.
    // Content replaces it with a stable selected-track identity when known.
    audioTrackId: `${DEFAULT_AUDIO_TRACK_ID}:unresolved:${sessionId}`,
    epochId: 0,
    sourceLanguageHint: 'und',
    targetLanguage: normalizeAudioLanguage(globalThis.EcouterConfig?.audioTargetLanguage, 'en') || 'en',
    startedAt: Date.now(),
  };
}

function audioFeatureConfig() {
  const config = globalThis.EcouterConfig || {};
  const cloudGatewayUrl = String(config.audioGatewayUrl || config.studyMapApiBaseUrl || '');
  let validCloudGateway = false;
  try {
    const url = new URL(cloudGatewayUrl);
    validCloudGateway = url.protocol === 'https:'
      || (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname));
  } catch {
    validCloudGateway = false;
  }
  const uploadFlag = config.audioUploadEnabled === true
    || (config.audioUploadEnabled === undefined && config.audioVerificationEnabled === true);
  return {
    cloudUploadEnabled: uploadFlag && validCloudGateway,
    cloudGatewayUrl: validCloudGateway ? cloudGatewayUrl : '',
    localTranscriptionEnabled: config.localAudioTranscriptionEnabled === true,
    chunkDurationMs: Math.max(3000, Math.min(4000, Number(config.audioChunkDurationMs) || 4000)),
    chunkOverlapMs: Math.max(0, Math.min(1000, Number(config.audioChunkOverlapMs) || 1000)),
  };
}

async function persistAudioCaptureRegistry() {
  const value = Object.fromEntries(
    [...audioCapturesByTab.entries()].map(([tabId, capture]) => [String(tabId), capture]),
  );
  await chrome.storage.session.set({ [AUDIO_CAPTURE_STORAGE_KEY]: value });
}

async function offscreenDocumentExists() {
  const documentUrl = chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH);
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [documentUrl],
  });
  return contexts.length > 0;
}

async function ensureOffscreenDocument() {
  if (closingOffscreenDocument) await closingOffscreenDocument;
  if (await offscreenDocumentExists()) return;
  if (!creatingOffscreenDocument) {
    creatingOffscreenDocument = chrome.offscreen.createDocument({
      url: OFFSCREEN_DOCUMENT_PATH,
      reasons: ['USER_MEDIA'],
      justification: 'Capture the explicitly activated YouTube tab audio for synchronized study.',
    }).finally(() => {
      creatingOffscreenDocument = null;
    });
  }
  await creatingOffscreenDocument;
}

async function closeUnusedOffscreenDocument() {
  if (audioCapturesByTab.size || pendingAudioCapturesByTab.size || creatingOffscreenDocument) return;
  if (closingOffscreenDocument) return closingOffscreenDocument;
  if (await offscreenDocumentExists()) {
    closingOffscreenDocument = chrome.offscreen.closeDocument()
      .catch(() => undefined)
      .finally(() => {
        closingOffscreenDocument = null;
      });
    await closingOffscreenDocument;
  }
}

function sendAudioStateToTab(tabId, state) {
  if (!Number.isInteger(tabId)) return;
  const delivery = chrome.tabs.sendMessage(tabId, state);
  delivery?.catch?.(() => undefined);
}

function captureMatches(request, capture) {
  return Boolean(capture)
    && (!request.sessionId || request.sessionId === capture.sessionId)
    && (!request.videoId || request.videoId === capture.videoId)
    && (!request.audioTrackId || request.audioTrackId === capture.audioTrackId);
}

function captureEnvelopeMatches(request, capture) {
  return Boolean(capture)
    && request.sessionId === capture.sessionId
    && request.videoId === capture.videoId
    && request.audioTrackId === capture.audioTrackId
    && Number.isInteger(Number(request.epochId));
}

function captureEpochRelation(request, capture) {
  const requestEpochId = Number(request?.epochId);
  const captureEpochId = Number(capture?.epochId);
  if (!Number.isSafeInteger(requestEpochId) || !Number.isSafeInteger(captureEpochId)) {
    return 'invalid';
  }
  if (requestEpochId < captureEpochId) return 'stale';
  if (requestEpochId > captureEpochId) return 'advance';
  return 'current';
}

function expectedCaptureForOffscreenState(request) {
  if (!Number.isInteger(request?.tabId)) return null;
  const candidates = [
    audioCapturesByTab.get(request.tabId),
    pendingAudioCapturesByTab.get(request.tabId),
  ];
  return candidates.find((capture) => (
    captureEnvelopeMatches(request, capture)
    && captureEpochRelation(request, capture) === 'current'
  )) || null;
}

function gatewayOriginPattern() {
  const gateway = audioFeatureConfig().cloudGatewayUrl;
  if (!gateway) return '';
  try {
    return `${new URL(gateway).origin}/*`;
  } catch {
    return '';
  }
}

async function onlineAudioConsentForAction() {
  const origin = gatewayOriginPattern();
  if (!origin) return false;
  const stored = await chrome.storage.local.get(CLOUD_AUDIO_CONSENT_KEY).catch(() => ({}));
  if (stored[CLOUD_AUDIO_CONSENT_KEY] !== true) return false;
  return chrome.permissions.contains({ origins: [origin] }).catch(() => false);
}

function endpointMatchesConfiguredGateway(value) {
  const configuredValue = audioFeatureConfig().cloudGatewayUrl;
  try {
    const endpoint = new URL(value);
    const configured = new URL(configuredValue);
    const secure = endpoint.protocol === 'https:';
    const localDevelopment = endpoint.protocol === 'http:'
      && ['localhost', '127.0.0.1'].includes(endpoint.hostname);
    return (secure || localDevelopment) && endpoint.origin === configured.origin;
  } catch {
    return false;
  }
}

function forgetAudioTransport(sessionId, { preserveClose = false } = {}) {
  if (!sessionId) return;
  const transport = audioTransportsBySession.get(sessionId);
  if (transport) transport.disabled = true;
  transport?.abortController?.abort();
  if (!preserveClose) transport?.closeAbortController?.abort();
  audioTransportsBySession.delete(sessionId);
}

function isCurrentAudioCapture(capture) {
  return audioCapturesByTab.get(capture?.tabId)?.sessionId === capture?.sessionId
    && !capture?.stopping;
}

function hasResolvedAudioContext(capture) {
  // `und` deliberately reaches the gateway so multilingual ASR can detect the
  // source language. The per-activation unresolved track ID is collision-safe;
  // a later stable original/dub identity causes a strict session replacement.
  return Boolean(capture?.videoId)
    && Boolean(capture?.audioTrackId)
    && Boolean(normalizeAudioLanguage(capture.targetLanguage, ''));
}

async function fetchForAudioTransport(transport, url, options, timeoutMs = 20000) {
  if (transport.disabled) throw new Error('The audio transport is no longer active.');
  await ensureTransportAuthorization(transport);
  const controller = new AbortController();
  transport.abortController = controller;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = { ...(options.headers || {}) };
    if (transport.authorization) headers.authorization = transport.authorization;
    return await fetch(url, { ...options, headers, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    if (transport.abortController === controller) transport.abortController = null;
  }
}

async function closeRemoteAudioSession(capture) {
  const transport = audioTransportsBySession.get(capture?.sessionId);
  if (transport?.mode !== 'automatic-http' || !transport.serverSessionId
    || !Number.isInteger(transport.serverEpochId)) return false;
  if (transport.closePromise) return transport.closePromise;
  const controller = new AbortController();
  transport.closeAbortController = controller;
  const timeout = setTimeout(() => controller.abort(), 2500);
  transport.closePromise = (async () => {
    try {
      await ensureTransportAuthorization(transport);
      const headers = { 'content-type': 'application/json' };
      if (transport.authorization) headers.authorization = transport.authorization;
      const response = await fetch(
        `${transport.baseUrl}/v1/acoustic/sessions/${encodeURIComponent(transport.serverSessionId)}/close`,
        {
          method: 'POST',
          credentials: 'omit',
          headers,
          body: JSON.stringify({
            protocolVersion: 1,
            context: {
              activationRunId: capture.sessionId,
              videoId: capture.videoId,
              audioTrackId: capture.audioTrackId,
              epochId: transport.serverEpochId,
            },
          }),
          signal: controller.signal,
        },
      );
      return response.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timeout);
      if (transport.closeAbortController === controller) transport.closeAbortController = null;
    }
  })();
  return transport.closePromise;
}

async function startAudioCapture(tab, streamIdPromise, cloudPermissionPromise = Promise.resolve(false)) {
  await audioCaptureRegistryReady;
  const session = newAudioSession(tab);
  if (!session.videoId) throw new Error('A YouTube video ID is required for audio capture.');

  const previousCaptures = [...audioCapturesByTab.values()];
  for (const previous of previousCaptures) {
    await stopAudioCapture(previous.tabId, 'superseded', previous.sessionId);
  }

  pendingAudioCapturesByTab.set(tab.id, session);
  try {
    const [streamId, cloudPermissionGranted] = await Promise.all([
      streamIdPromise,
      cloudPermissionPromise,
    ]);
    if (pendingAudioCapturesByTab.get(tab.id)?.sessionId !== session.sessionId) {
      throw new Error('Audio capture activation was cancelled.');
    }
    await ensureOffscreenDocument();
    const features = audioFeatureConfig();
    // Consent can be revoked while the privileged capture promise is
    // resolving. Re-check both the stored choice and the exact origin grant
    // immediately before handing cloud capability to the offscreen document.
    const cloudPermissionStillGranted = cloudPermissionGranted
      && await onlineAudioConsentForAction();
    features.cloudUploadEnabled = features.cloudUploadEnabled && cloudPermissionStillGranted;
    const response = await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: AUDIO_CAPTURE_START,
      ...session,
      streamId,
      features,
    });
    if (!response?.ok) throw new Error(response?.error || 'The offscreen audio capture could not start.');
    if (pendingAudioCapturesByTab.get(tab.id)?.sessionId !== session.sessionId) {
      throw new Error('Audio capture activation was cancelled.');
    }
    const currentTab = await chrome.tabs.get(tab.id);
    if (youtubeVideoId(currentTab.url) !== session.videoId) {
      throw new Error('The tab navigated before audio capture finished starting.');
    }
    const state = {
      ...session,
      epochId: Number(response.state?.epochId) || 0,
      cloudUploadEnabled: response.state?.cloudUploadEnabled === true,
    };
    audioCapturesByTab.set(tab.id, state);
    await persistAudioCaptureRegistry();
    sendAudioStateToTab(tab.id, response.state || {
      type: AUDIO_CAPTURE_STATE,
      active: true,
      reason: 'activated',
      ...state,
    });
    return { ok: true, state };
  } catch (error) {
    forgetAudioTransport(session.sessionId);
    const registered = audioCapturesByTab.get(tab.id);
    if (registered?.sessionId === session.sessionId) {
      audioCapturesByTab.delete(tab.id);
      await persistAudioCaptureRegistry();
    }
    if (await offscreenDocumentExists()) {
      try {
        await chrome.runtime.sendMessage({
          target: 'offscreen',
          type: AUDIO_CAPTURE_STOP,
          ...session,
          reason: 'activation-failed',
        });
      } catch {
        // A partially initialized offscreen document may not accept messages.
      }
    }
    await closeUnusedOffscreenDocument();
    throw error;
  } finally {
    if (pendingAudioCapturesByTab.get(tab.id)?.sessionId === session.sessionId) {
      pendingAudioCapturesByTab.delete(tab.id);
      await closeUnusedOffscreenDocument();
    }
  }
}

async function stopAudioCapture(tabId, reason = 'deactivated', expectedSessionId = '') {
  await audioCaptureRegistryReady;
  const capture = audioCapturesByTab.get(tabId);
  const pending = pendingAudioCapturesByTab.get(tabId);
  const candidates = [capture, pending].filter(Boolean);
  if (expectedSessionId && !candidates.some((candidate) => candidate.sessionId === expectedSessionId)) {
    return { ok: false, stale: true };
  }
  if (capture?.stopping) return { ok: true, stopped: false, pending: true };
  candidates.forEach((candidate) => { candidate.stopping = true; });
  if (pending) pendingAudioCapturesByTab.delete(tabId);
  if (candidates.length && await offscreenDocumentExists()) {
    for (const candidate of candidates) {
      try {
        await chrome.runtime.sendMessage({
          target: 'offscreen',
          type: AUDIO_CAPTURE_STOP,
          ...candidate,
          reason,
          notifyEnded: false,
        });
      } catch {
        // One candidate may have been replaced while the stop was in flight.
      }
    }
  }
  for (const candidate of candidates) {
    await closeRemoteAudioSession(candidate);
    forgetAudioTransport(candidate.sessionId);
  }
  const current = audioCapturesByTab.get(tabId);
  if (current && candidates.some((candidate) => candidate.sessionId === current.sessionId)) {
    audioCapturesByTab.delete(tabId);
    await persistAudioCaptureRegistry();
    sendAudioStateToTab(tabId, {
      type: AUDIO_CAPTURE_STATE,
      active: false,
      reason,
      ...current,
    });
  }
  await closeUnusedOffscreenDocument();
  return { ok: true, stopped: candidates.length > 0 };
}

async function handleAudioCaptureEnded(message) {
  await audioCaptureRegistryReady;
  const capture = audioCapturesByTab.get(message.tabId);
  if (!captureMatches(message, capture)) return;
  if (capture.stopping) return;
  capture.stopping = true;
  await closeRemoteAudioSession(capture);
  forgetAudioTransport(capture.sessionId);
  audioCapturesByTab.delete(message.tabId);
  await persistAudioCaptureRegistry();
  sendAudioStateToTab(message.tabId, {
    type: AUDIO_CAPTURE_STATE,
    active: false,
    reason: message.reason || 'capture-ended',
    ...capture,
  });
  await closeUnusedOffscreenDocument();
}

async function forwardClockObservation(request, sender) {
  await audioCaptureRegistryReady;
  const tabId = sender.tab?.id;
  const capture = audioCapturesByTab.get(tabId);
  if (!Number.isInteger(tabId) || !captureMatches(request, capture)) {
    return { ok: false, stale: true, error: 'The clock observation is not attached to the active capture.' };
  }
  const durationSeconds = Number(request.observation?.duration);
  if (Number.isFinite(durationSeconds) && durationSeconds >= 1) {
    capture.durationSeconds = Math.min(durationSeconds, 24 * 60 * 60);
  }
  capture.lastClockEvent = String(request.observation?.event || 'sample');
  capture.lastClockSeeking = request.observation?.seeking === true;
  return chrome.runtime.sendMessage({
    target: 'offscreen',
    type: AUDIO_CLOCK_OBSERVATION,
    ...capture,
    observation: request.observation || {},
  });
}

function normalizeAudioLanguage(value, fallback = 'und') {
  const tag = String(value || fallback).trim().replaceAll('_', '-').toLowerCase();
  return /^(?:und|[a-z]{2,3}(?:-[a-z0-9]{2,8})*)$/u.test(tag) ? tag : '';
}

function normalizeSelectedAudioTrackId(request, capture) {
  let value = String(request.selectedAudioTrackId || request.detectedAudioTrackId || '').trim();
  if (!value && ['original', 'dub'].includes(request.audioTrackKind)) {
    const language = normalizeAudioLanguage(
      request.audioTrackLanguage || request.sourceLanguageHint,
      'und',
    );
    if (language) value = `youtube:${request.audioTrackKind}:${language}`;
  }
  if (!value) return capture.audioTrackId;
  value = value.normalize('NFC').slice(0, 240);
  return /^[\p{L}\p{N}][\p{L}\p{N}._:@/+ -]*$/u.test(value) ? value : '';
}

async function updateAudioLanguageContext(request, sender) {
  await audioCaptureRegistryReady;
  const tabId = sender.tab?.id;
  const capture = audioCapturesByTab.get(tabId);
  if (!Number.isInteger(tabId) || !captureEnvelopeMatches(request, capture)
    || Number(request.epochId) !== Number(capture.epochId)) {
    return { ok: false, stale: true, error: 'The language context is not attached to the active capture.' };
  }
  const sourceLanguageHint = normalizeAudioLanguage(
    request.sourceLanguageHint,
    capture.sourceLanguageHint || 'und',
  );
  const targetLanguage = normalizeAudioLanguage(
    request.targetLanguage,
    capture.targetLanguage || 'en',
  );
  const selectedAudioTrackId = normalizeSelectedAudioTrackId(request, capture);
  if (!sourceLanguageHint || !targetLanguage || targetLanguage === 'und' || !selectedAudioTrackId) {
    return { ok: false, error: 'The audio language or selected-track context is invalid.' };
  }
  const trackChanged = selectedAudioTrackId !== capture.audioTrackId;
  const languageChanged = sourceLanguageHint !== capture.sourceLanguageHint
    || targetLanguage !== capture.targetLanguage;
  if (!trackChanged && !languageChanged) {
    return {
      ok: true,
      state: { type: AUDIO_CAPTURE_STATE, active: true, ...capture },
      changed: false,
    };
  }

  // Freeze the old identity before any network wait. YouTube may already be
  // playing the replacement dub/original track, so another PCM chunk must not
  // upload under the previous map while its close request is in flight.
  capture.stopping = true;
  const closePromise = Promise.resolve(closeRemoteAudioSession(capture)).catch(() => false);
  forgetAudioTransport(capture.sessionId, { preserveClose: true });
  const nextSession = {
    ...capture,
    sessionId: crypto.randomUUID(),
    audioTrackId: selectedAudioTrackId,
    epochId: 0,
    sourceLanguageHint,
    targetLanguage,
    startedAt: Date.now(),
  };
  delete nextSession.stopping;
  pendingAudioCapturesByTab.set(tabId, nextSession);
  let response;
  try {
    response = await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: AUDIO_IDENTITY_UPDATE,
      ...capture,
      nextSession,
    });
    if (!response?.ok) {
      capture.stopping = false;
      return { ok: false, error: response?.error || 'The selected audio-track identity could not update.' };
    }
    if (pendingAudioCapturesByTab.get(tabId)?.sessionId !== nextSession.sessionId) {
      return { ok: false, stale: true, error: 'The audio identity update was cancelled.' };
    }
  } catch (error) {
    capture.stopping = false;
    throw error;
  } finally {
    if (pendingAudioCapturesByTab.get(tabId)?.sessionId === nextSession.sessionId) {
      pendingAudioCapturesByTab.delete(tabId);
    }
  }
  audioCapturesByTab.set(tabId, nextSession);
  await persistAudioCaptureRegistry();
  const nextState = response.state || {
    type: AUDIO_CAPTURE_STATE,
    active: true,
    reason: trackChanged ? 'audio-track-change' : 'audio-language-change',
    ...nextSession,
  };
  sendAudioStateToTab(tabId, nextState);
  void closePromise;
  return { ok: true, state: nextState, changed: true, restarted: true };
}

async function configureAudioTransport(request) {
  await audioCaptureRegistryReady;
  const capture = audioCapturesByTab.get(Number(request.tabId));
  if (!captureEnvelopeMatches(request, capture)
    || Number(request.epochId) !== Number(capture.epochId)) {
    return { ok: false, stale: true, error: 'The transport request is not attached to the active capture.' };
  }
  if (request.enabled === false) {
    forgetAudioTransport(capture.sessionId);
    sendAudioStateToTab(capture.tabId, {
      type: AUDIO_TRANSPORT_STATE,
      ...capture,
      state: 'local-only',
    });
    return { ok: true, state: 'local-only' };
  }
  if (!audioFeatureConfig().cloudUploadEnabled || capture.cloudUploadEnabled !== true) {
    return { ok: false, error: 'Cloud audio upload is disabled in this extension build.' };
  }
  const uploadUrl = String(request.uploadUrl || request.chunkUrl || '');
  if (!endpointMatchesConfiguredGateway(uploadUrl)) {
    return { ok: false, error: 'The audio upload endpoint does not match the configured gateway.' };
  }
  const authorization = request.authorization
    ? String(request.authorization)
    : request.bearerToken
      ? `Bearer ${String(request.bearerToken)}`
      : '';
  if (authorization.length > 4096 || /[\r\n]/u.test(authorization)) {
    return { ok: false, error: 'The short-lived audio authorization value is invalid.' };
  }
  const requestedExpiry = Number(request.expiresAt);
  const expiresAt = Number.isFinite(requestedExpiry)
    ? Math.min(requestedExpiry, Date.now() + 4 * 60 * 60 * 1000)
    : Date.now() + 15 * 60 * 1000;
  if (expiresAt <= Date.now()) {
    return { ok: false, error: 'The short-lived audio session has already expired.' };
  }
  audioTransportsBySession.set(capture.sessionId, {
    mode: 'http',
    uploadUrl,
    authorization,
    expiresAt,
    serverSessionId: String(request.serverSessionId || ''),
    sourceLanguageHint: String(request.sourceLanguageHint || 'und'),
    acceptingUploads: true,
    pendingUploads: 0,
    pendingBytes: 0,
    queue: Promise.resolve(),
  });
  sendAudioStateToTab(capture.tabId, {
    type: AUDIO_TRANSPORT_STATE,
    ...capture,
    state: 'ready',
    mode: 'http',
    serverSessionId: String(request.serverSessionId || ''),
  });
  return { ok: true, state: 'ready', mode: 'http' };
}

function chunkMetadata(message) {
  return {
    sequence: Number(message.sequence),
    sampleStart: Number(message.sampleStart),
    sampleEnd: Number(message.sampleEnd),
    mediaTimeStart: Number(message.mediaTimeStart),
    mediaTimeEnd: Number(message.mediaTimeEnd),
    playbackRate: Number(message.playbackRate),
    durationSeconds: Number(message.durationSeconds),
    sampleRate: Number(message.sampleRate),
    channels: Number(message.channels),
    encoding: String(message.encoding || ''),
    finalized: message.finalized === true,
    sentenceComplete: message.sentenceComplete === true,
    finalizeMap: message.finalizeMap === true,
    contentDurationSeconds: Number(message.contentDurationSeconds),
    reason: String(message.reason || ''),
  };
}

function validateAudioChunk(message, capture) {
  if (!captureEnvelopeMatches(message, capture)) {
    throw new Error('The audio chunk belongs to a stale capture session.');
  }
  if (captureEpochRelation(message, capture) !== 'current') {
    throw new Error('The audio chunk belongs to a stale capture clock epoch.');
  }
  const metadata = chunkMetadata(message);
  if (!Number.isSafeInteger(metadata.sequence) || metadata.sequence < 0
    || !Number.isSafeInteger(metadata.sampleStart) || metadata.sampleStart < 0
    || !Number.isSafeInteger(metadata.sampleEnd) || metadata.sampleEnd <= metadata.sampleStart
    || metadata.sampleRate !== 16000 || metadata.channels !== 1
    || metadata.encoding !== 'linear16'
    || metadata.durationSeconds < 0.49 || metadata.durationSeconds > 6.01
    || !Number.isFinite(metadata.mediaTimeStart) || metadata.mediaTimeStart < 0
    || !Number.isFinite(metadata.mediaTimeEnd) || metadata.mediaTimeEnd <= metadata.mediaTimeStart
    || !Number.isFinite(metadata.playbackRate) || metadata.playbackRate < 0.25
    || metadata.playbackRate > 4 || !metadata.finalized) {
    throw new Error('The offscreen document produced an invalid audio chunk.');
  }
  if (metadata.finalizeMap) {
    const terminalReason = ['window-complete', 'natural-media-ended'].includes(metadata.reason);
    const reachesContentEnd = Number.isFinite(metadata.contentDurationSeconds)
      && metadata.contentDurationSeconds >= 1
      && metadata.mediaTimeEnd >= metadata.contentDurationSeconds - 0.15
      && metadata.mediaTimeEnd <= metadata.contentDurationSeconds + 0.5;
    if (!metadata.sentenceComplete || !terminalReason || !reachesContentEnd) {
      throw new Error('Only a natural end-of-media chunk can finalize an acoustic map.');
    }
  } else if (metadata.sentenceComplete) {
    throw new Error('A terminal sentence marker must also finalize its acoustic map.');
  }
  const audioBase64 = String(message.audioBase64 || '');
  if (!audioBase64 || audioBase64.length > 350000
    || !/^[A-Za-z0-9+/]*={0,2}$/u.test(audioBase64)) {
    throw new Error('The offscreen audio payload is invalid or too large.');
  }
  const expectedBytes = (metadata.sampleEnd - metadata.sampleStart) * 2;
  const encodedBytes = Math.floor(audioBase64.length * 3 / 4)
    - (audioBase64.endsWith('==') ? 2 : audioBase64.endsWith('=') ? 1 : 0);
  if (encodedBytes !== expectedBytes) {
    throw new Error('The offscreen audio payload does not match its sample bounds.');
  }
  return { metadata, audioBase64 };
}

function sendChunkState(capture, message, state, detail = {}) {
  const payload = {
    type: AUDIO_CHUNK_STATE,
    ...capture,
    epochId: Number(message.epochId),
    ...chunkMetadata(message),
    state,
    ...detail,
  };
  sendAudioStateToTab(capture.tabId, payload);
  return payload;
}

function gatewayErrorMessage(payload, status, fallback) {
  if (typeof payload?.message === 'string' && payload.message) return payload.message;
  if (typeof payload?.error?.message === 'string' && payload.error.message) return payload.error.message;
  if (typeof payload?.error === 'string' && payload.error) return payload.error;
  return fallback || `Audio gateway returned ${status}.`;
}

async function stableAudioIdentityFingerprint(capture, durationSeconds) {
  const durationBucket = Math.max(5, Math.round(Number(durationSeconds) / 5) * 5);
  const stableLocator = JSON.stringify({
    provider: 'youtube',
    videoId: capture.videoId,
    audioTrackId: capture.audioTrackId,
    durationBucket,
  });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(stableLocator));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function acousticVersionConfig() {
  const config = globalThis.EcouterConfig || {};
  const versions = {
    pipelineVersion: String(config.audioPipelineVersion || 'acoustic-v1'),
  };
  // Provider/model versions are server-owned security and cache pins. A custom
  // deployment may send an explicit advisory expectation, but the packaged
  // extension never invents a provider version that can drift from the server.
  if (config.audioAsrVersion) versions.asrVersion = String(config.audioAsrVersion);
  if (config.audioAlignerVersion) versions.alignerVersion = String(config.audioAlignerVersion);
  return versions;
}

function stripGatewayEnvelope(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const {
    type,
    target,
    tabId,
    sessionId,
    videoId,
    audioTrackId,
    epochId,
    activationRunId,
    serverSessionId,
    context,
    ...evidence
  } = value;
  return evidence;
}

function relayGatewayEvidence(capture, message, transport, payload) {
  if (!isCurrentAudioCapture(capture) || transport.disabled) return;
  const patch = payload?.patch || payload?.mapPatch || payload?.data?.patch || null;
  const acousticMap = payload?.acousticMap || payload?.data?.acousticMap || null;
  const bilingualAlignment = payload?.bilingualAlignment
    || payload?.bilingualAlignmentMap
    || payload?.data?.bilingualAlignment
    || payload?.data?.bilingualAlignmentMap
    || null;
  if (!patch && !acousticMap && !bilingualAlignment) return;
  const acousticMapId = patch?.acousticMapId
    || acousticMap?.id
    || bilingualAlignment?.acousticMapId
    || payload?.acousticMapId
    || payload?.data?.acousticMapId
    || '';
  const evidence = {
    ...stripGatewayEnvelope(patch || acousticMap),
    ...(acousticMapId ? { acousticMapId: String(acousticMapId) } : {}),
    ...(bilingualAlignment ? { bilingualAlignment } : {}),
  };
  // The local capture ID remains the UI authority. A gateway-issued ID is
  // carried separately so server responses cannot bypass stale-session guards.
  sendAudioStateToTab(capture.tabId, {
    type: AUDIO_MAP_PATCH,
    ...capture,
    epochId: Number(message.epochId),
    serverSessionId: transport.serverSessionId,
    source: patch ? 'acoustic-gateway-patch' : 'acoustic-gateway-cache',
    patch: evidence,
  });
}

async function createAutomaticAudioTransport(capture, message, transport, validated) {
  if (transport.serverSessionId) return;
  if (transport.disabled || !isCurrentAudioCapture(capture)) {
    throw new Error('The audio capture ended before its server session started.');
  }
  const durationSeconds = Number.isFinite(Number(capture.durationSeconds))
    ? Number(capture.durationSeconds)
    : Math.max(1, validated.metadata.mediaTimeEnd, validated.metadata.durationSeconds);
  const audioFingerprint = transport.audioFingerprint
    || await stableAudioIdentityFingerprint(capture, durationSeconds);
  transport.audioFingerprint = audioFingerprint;
  const response = await fetchForAudioTransport(transport, `${transport.baseUrl}/v1/acoustic/sessions`, {
    method: 'POST',
    credentials: 'omit',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      protocolVersion: 1,
      clientSessionId: capture.sessionId,
      activationRunId: capture.sessionId,
      identity: {
        provider: 'youtube',
        videoId: capture.videoId,
        audioTrackId: capture.audioTrackId,
        durationSeconds,
        audioFingerprint,
        // v1 uses a stable logical locator so one authenticated learner can
        // resume the same short-lived private map across playback positions.
        // Each uploaded chunk is separately content-hashed and validated.
        fingerprintVersion: 'youtube-track-duration-v1',
      },
      versions: acousticVersionConfig(),
      sourceLanguageHint: transport.sourceLanguageHint,
      bilingual: { targetLanguage: capture.targetLanguage || 'en' },
      initialEpochId: Number(message.epochId),
    }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.session?.id) {
    throw new Error(gatewayErrorMessage(payload, response.status, 'The acoustic session could not start.'));
  }
  transport.serverSessionId = String(payload.session.id);
  transport.serverEpochId = Number(payload.session.currentEpochId ?? message.epochId);
  transport.patchRevision = Number(payload.patchCursor || payload.acousticMap?.revision) || 0;
  transport.cacheHit = payload.status === 'ready' && Boolean(payload.acousticMap);
  transport.uploadUrl = `${transport.baseUrl}/v1/acoustic/sessions/${encodeURIComponent(transport.serverSessionId)}/chunks`;
  const expiresAtSeconds = Number(payload.session.expiresAt);
  if (Number.isFinite(expiresAtSeconds)) transport.expiresAt = expiresAtSeconds * 1000;
  if (transport.disabled || !isCurrentAudioCapture(capture)) {
    throw new Error('The audio capture ended before its server session became active.');
  }
  sendAudioStateToTab(capture.tabId, {
    type: AUDIO_TRANSPORT_STATE,
    ...capture,
    epochId: Number(message.epochId),
    state: payload.status === 'ready' ? 'cache-hit' : 'open',
    mode: 'bounded-http',
    serverSessionId: transport.serverSessionId,
  });
  relayGatewayEvidence(capture, message, transport, payload);
}

async function advanceAutomaticTransportEpoch(capture, message, transport) {
  if (transport.mode !== 'automatic-http' || !transport.serverSessionId) return;
  const requestedEpochId = Number(message.epochId);
  if (requestedEpochId < transport.serverEpochId) {
    throw new Error('The finalized audio chunk belongs to an obsolete server clock epoch.');
  }
  while (transport.serverEpochId < requestedEpochId) {
    if (transport.disabled || !isCurrentAudioCapture(capture)) {
      throw new Error('The audio capture ended before its server clock could advance.');
    }
    const currentEpochId = transport.serverEpochId;
    const response = await fetchForAudioTransport(
      transport,
      `${transport.baseUrl}/v1/acoustic/sessions/${encodeURIComponent(transport.serverSessionId)}/epochs`,
      {
        method: 'POST',
        credentials: 'omit',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          protocolVersion: 1,
          context: {
            activationRunId: capture.sessionId,
            videoId: capture.videoId,
            audioTrackId: capture.audioTrackId,
            epochId: currentEpochId,
          },
          nextEpochId: currentEpochId + 1,
        }),
      },
    );
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(gatewayErrorMessage(payload, response.status, 'The server clock epoch could not advance.'));
    }
    transport.serverEpochId = currentEpochId + 1;
  }
}

function automaticAudioTransport(capture) {
  const features = audioFeatureConfig();
  if (!features.cloudUploadEnabled || capture.cloudUploadEnabled !== true) return null;
  const baseUrl = features.cloudGatewayUrl.replace(/\/+$/u, '');
  if (!baseUrl) return null;
  const transport = {
    mode: 'automatic-http',
    tabId: capture.tabId,
    videoId: capture.videoId,
    baseUrl,
    uploadUrl: '',
    authorization: '',
    grantExpiresAt: 0,
    expiresAt: Date.now() + 4 * 60 * 60 * 1000,
    serverSessionId: '',
    serverEpochId: null,
    sourceLanguageHint: capture.sourceLanguageHint || 'und',
    audioFingerprint: '',
    patchRevision: 0,
    disabled: false,
    acceptingUploads: true,
    pendingUploads: 0,
    pendingBytes: 0,
    queue: Promise.resolve(),
  };
  audioTransportsBySession.set(capture.sessionId, transport);
  return transport;
}

function isRetryableAudioStatus(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

function audioRetryDelayMs(response, attempt, fallbackMs = 250) {
  const retryAfter = response?.headers?.get?.('retry-after');
  const seconds = Number(retryAfter);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.max(100, Math.min(1500, Math.round(seconds * 1000)));
  }
  return Math.max(100, Math.min(1500, fallbackMs * (2 ** Math.max(0, attempt))));
}

async function waitForAudioRetry(capture, transport, delayMs) {
  await new Promise((resolve) => setTimeout(resolve, delayMs));
  if (transport.disabled || !isCurrentAudioCapture(capture)) {
    throw new Error('The audio capture ended while an upload retry was pending.');
  }
}

async function pollAutomaticTransportPatches(capture, message, transport) {
  if (transport.mode !== 'automatic-http' || !transport.serverSessionId) return null;
  const url = new URL(
    `${transport.baseUrl}/v1/acoustic/sessions/${encodeURIComponent(transport.serverSessionId)}/patches`,
  );
  url.searchParams.set('afterRevision', String(Math.max(0, Number(transport.patchRevision) || 0)));
  url.searchParams.set('limit', '50');
  const sessionContext = {
    activationRunId: capture.sessionId,
    videoId: capture.videoId,
    audioTrackId: capture.audioTrackId,
    epochId: Number(message.epochId),
  };
  const response = await fetchForAudioTransport(transport, url.href, {
    method: 'GET',
    credentials: 'omit',
    headers: {
      'x-ecouter-session-context': JSON.stringify(sessionContext),
    },
  }, 5000);
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(gatewayErrorMessage(payload, response.status, 'The acoustic patch poll failed.'));
  }
  const patches = (Array.isArray(payload.patches) ? payload.patches : [])
    .filter((patch) => Number.isInteger(Number(patch?.revision)) && Number(patch.revision) > 0)
    .sort((left, right) => Number(left.revision) - Number(right.revision));
  let cursor = Math.max(0, Number(transport.patchRevision) || 0);
  let relayed = 0;
  for (const patch of patches) {
    const revision = Number(patch.revision);
    if (revision <= cursor) continue;
    // Never skip an unseen global revision. The next poll starts from the same
    // cursor and can fill the gap; latestRevision is informational only.
    if (revision !== cursor + 1) break;
    relayGatewayEvidence(capture, message, transport, {
      patch,
      acousticMapId: payload.acousticMapId,
      bilingualAlignment: payload.bilingualAlignment,
    });
    cursor = revision;
    relayed += 1;
  }
  if (!patches.length) relayGatewayEvidence(capture, message, transport, payload);
  transport.patchRevision = cursor;
  payload.relayedPatchCount = relayed;
  return payload;
}

async function uploadAudioChunk(capture, message, transport, validated) {
  if (transport.disabled || !isCurrentAudioCapture(capture)) {
    throw new Error('The audio capture ended before this chunk could upload.');
  }
  if (Date.now() >= transport.expiresAt) {
    forgetAudioTransport(capture.sessionId);
    throw new Error('The short-lived audio upload session expired.');
  }
  sendChunkState(capture, message, 'uploading', {
    serverSessionId: transport.serverSessionId,
  });
  const headers = { 'content-type': 'application/json' };
  if (transport.authorization) headers.authorization = transport.authorization;
  const requestOptions = {
      method: 'POST',
      credentials: 'omit',
      headers,
      body: JSON.stringify({
        protocolVersion: 1,
        context: {
          activationRunId: capture.sessionId,
          videoId: capture.videoId,
          audioTrackId: capture.audioTrackId,
          epochId: Number(message.epochId),
        },
        sequence: validated.metadata.sequence,
        encoding: 'linear16',
        sampleRate: 16000,
        channels: 1,
        sourceLanguageHint: transport.sourceLanguageHint,
        sentenceComplete: validated.metadata.sentenceComplete,
        finalizeMap: validated.metadata.finalizeMap,
        boundaryReason: ['window-complete', 'natural-media-ended'].includes(validated.metadata.reason)
          ? undefined
          : 'epoch-boundary',
        clock: {
          sampleStart: validated.metadata.sampleStart,
          mediaTimeStart: validated.metadata.mediaTimeStart,
          mediaTimeEnd: validated.metadata.mediaTimeEnd,
          playbackRate: validated.metadata.playbackRate,
        },
        audioBase64: validated.audioBase64,
      }),
    };
  let transientAttempt = 0;
  let processingAttempt = 0;
  while (true) {
    let response;
    try {
      response = await fetchForAudioTransport(transport, transport.uploadUrl, requestOptions);
    } catch (error) {
      if (transientAttempt >= AUDIO_UPLOAD_TRANSIENT_RETRIES
        || transport.disabled || !isCurrentAudioCapture(capture)) throw error;
      const delayMs = audioRetryDelayMs(null, transientAttempt);
      transientAttempt += 1;
      sendChunkState(capture, message, 'retrying', {
        serverSessionId: transport.serverSessionId,
        attempt: transientAttempt,
        reason: 'network',
      });
      await waitForAudioRetry(capture, transport, delayMs);
      continue;
    }
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (isRetryableAudioStatus(response.status)
        && transientAttempt < AUDIO_UPLOAD_TRANSIENT_RETRIES) {
        const delayMs = audioRetryDelayMs(response, transientAttempt);
        transientAttempt += 1;
        sendChunkState(capture, message, 'retrying', {
          serverSessionId: transport.serverSessionId,
          statusCode: response.status,
          attempt: transientAttempt,
          reason: 'transient-http',
        });
        await waitForAudioRetry(capture, transport, delayMs);
        continue;
      }
      throw new Error(gatewayErrorMessage(payload, response.status, `Audio gateway returned ${response.status}.`));
    }
    const processing = response.status === 202
      || payload.status === 'processing'
      || payload.status === 'following';
    if (processing && transport.mode === 'automatic-http') {
      relayGatewayEvidence(capture, message, transport, payload);
      sendChunkState(capture, message, 'processing', {
        serverSessionId: transport.serverSessionId,
        statusCode: response.status,
        attempt: processingAttempt + 1,
      });
      if (processingAttempt >= AUDIO_UPLOAD_PROCESSING_RETRIES) {
        throw new Error('The acoustic gateway did not finish the leased audio window in time.');
      }
      try {
        await pollAutomaticTransportPatches(capture, message, transport);
      } catch (error) {
        if (transport.disabled || !isCurrentAudioCapture(capture)) throw error;
        // The same idempotent chunk POST below remains the sequencing authority;
        // a transient auxiliary poll failure must not skip that sequence.
      }
      const delayMs = Math.max(
        AUDIO_UPLOAD_PROCESSING_MIN_DELAY_MS,
        audioRetryDelayMs(response, processingAttempt, 750),
      );
      processingAttempt += 1;
      await waitForAudioRetry(capture, transport, delayMs);
      continue;
    }
    if (processing) {
      sendChunkState(capture, message, 'processing', {
        serverSessionId: transport.serverSessionId,
        statusCode: response.status,
      });
      relayGatewayEvidence(capture, message, transport, payload);
      return { ok: true, state: 'processing', data: payload };
    }
    if (transport.mode === 'automatic-http') {
      const responseRevision = Number(payload.patch?.revision) || 0;
      try {
        await pollAutomaticTransportPatches(capture, message, transport);
      } catch (error) {
        // The POST is idempotent and already succeeded. If its patch is the
        // exact next map revision it is safe to deliver directly; otherwise
        // retain the cursor so a later poll can recover every missing patch.
        if (responseRevision !== (Number(transport.patchRevision) || 0) + 1) {
          console.debug('Écouter will retry the map patch poll on the next audio window.', error);
        }
      }
      if (responseRevision === (Number(transport.patchRevision) || 0) + 1) {
        relayGatewayEvidence(capture, message, transport, payload);
        transport.patchRevision = responseRevision;
      } else if (!responseRevision && !payload.acousticMap?.revision) {
        relayGatewayEvidence(capture, message, transport, payload);
      }
    } else {
      relayGatewayEvidence(capture, message, transport, payload);
    }
    sendChunkState(capture, message, 'uploaded', {
      serverSessionId: transport.serverSessionId,
      statusCode: response.status,
    });
    return { ok: true, state: 'uploaded', data: payload };
  }
}

async function handleAudioChunk(message) {
  await audioCaptureRegistryReady;
  const capture = audioCapturesByTab.get(Number(message.tabId));
  let validated;
  try {
    validated = validateAudioChunk(message, capture);
  } catch (error) {
    if (capture) sendChunkState(capture, message, 'rejected', { error: error.message });
    return { ok: false, stale: !captureEnvelopeMatches(message, capture), error: error.message };
  }
  let transport = audioTransportsBySession.get(capture.sessionId);
  if (transport && capture.cloudUploadEnabled !== true) {
    // Revocation is an immediate authorization boundary. Abort any in-flight
    // request before considering another queued chunk; server TTL cleanup can
    // retire the abandoned remote session without a final network call.
    forgetAudioTransport(capture.sessionId);
    transport = null;
  }
  if (!transport && !hasResolvedAudioContext(capture)) {
    sendChunkState(capture, message, 'ready', {
      localOnly: true,
      waitingForAudioContext: true,
    });
    return { ok: true, state: 'ready', localOnly: true, waitingForAudioContext: true };
  }
  if (!transport) transport = automaticAudioTransport(capture);
  if (transport?.disabled) transport = null;
  if (!transport) {
    sendChunkState(capture, message, 'ready', { localOnly: true });
    return { ok: true, state: 'ready', localOnly: true };
  }
  const pendingBytes = validated.audioBase64.length;
  if (transport.acceptingUploads === false
    || transport.pendingUploads >= MAX_PENDING_AUDIO_UPLOADS
    || transport.pendingBytes + pendingBytes > MAX_PENDING_AUDIO_BASE64_BYTES) {
    transport.acceptingUploads = false;
    if (!transport.backlogStopScheduled) {
      transport.backlogStopScheduled = true;
      sendChunkState(capture, message, 'degraded', {
        serverSessionId: transport.serverSessionId,
        error: 'Online audio verification fell behind; this session will remain local-only.',
      });
      sendAudioStateToTab(capture.tabId, {
        type: AUDIO_TRANSPORT_STATE,
        ...capture,
        epochId: Number(message.epochId),
        state: 'degraded',
        mode: transport.mode === 'automatic-http' ? 'bounded-http' : transport.mode,
        serverSessionId: transport.serverSessionId,
        error: 'Online audio verification fell behind; restart Écouter to try a fresh verified session.',
      });
      void transport.queue.catch(() => undefined).then(async () => {
        await closeRemoteAudioSession(capture);
        transport.disabled = true;
        transport.authorization = '';
      });
    }
    return {
      ok: false,
      degraded: true,
      error: 'The bounded online-audio queue is full; no continuous map will be claimed.',
    };
  }
  transport.pendingUploads += 1;
  transport.pendingBytes += pendingBytes;
  const upload = transport.queue
    .catch(() => undefined)
    .then(async () => {
      if (transport.mode === 'automatic-http') {
        await createAutomaticAudioTransport(capture, message, transport, validated);
        if (transport.cacheHit) {
          sendChunkState(capture, message, 'cache-hit', {
            serverSessionId: transport.serverSessionId,
          });
          return { ok: true, state: 'cache-hit' };
        }
        await advanceAutomaticTransportEpoch(capture, message, transport);
      }
      if (transport.disabled || !isCurrentAudioCapture(capture)) {
        throw new Error('The audio capture ended before this chunk could upload.');
      }
      return uploadAudioChunk(capture, message, transport, validated);
    });
  transport.queue = upload;
  try {
    return await upload;
  } catch (error) {
    transport.disabled = true;
    const errorMessage = error?.message || 'Audio upload failed.';
    sendChunkState(capture, message, 'error', {
      serverSessionId: transport.serverSessionId,
      error: errorMessage,
    });
    sendAudioStateToTab(capture.tabId, {
      type: AUDIO_TRANSPORT_STATE,
      ...capture,
      epochId: Number(message.epochId),
      state: 'error',
      mode: transport.mode === 'automatic-http' ? 'bounded-http' : transport.mode,
      serverSessionId: transport.serverSessionId,
      error: errorMessage,
    });
    return { ok: false, error: errorMessage };
  } finally {
    transport.pendingUploads = Math.max(0, transport.pendingUploads - 1);
    transport.pendingBytes = Math.max(0, transport.pendingBytes - pendingBytes);
  }
}

async function readCaptionData(tabId, trackOnly = false) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    args: [Boolean(trackOnly)],
    func: async (readTrackOnly) => {
      let playerResponse = null;
      let selectedCaptionTrack = null;
      let selectedAudioTrack = null;
      try {
        const player = document.querySelector('#movie_player');
        playerResponse = player?.getPlayerResponse?.() || null;
        selectedCaptionTrack = player?.getOption?.('captions', 'track') || null;
        const safely = (operation) => {
          try {
            return operation();
          } catch {
            return null;
          }
        };
        const rawCandidates = [
          safely(() => player?.getOption?.('audio_track', 'track')),
          safely(() => player?.getOption?.('audio', 'track')),
          safely(() => player?.getAudioTrack?.()),
        ].filter(Boolean);
        const candidates = rawCandidates.flat().filter(Boolean);
        const candidate = candidates.find((value) => (
          typeof value === 'object'
          && (value.selected === true || value.isSelected === true
            || value.isCurrent === true || value.active === true)
        )) || rawCandidates.find((value) => (
          typeof value === 'object' && !Array.isArray(value)
        )) || null;
        if (candidate) {
          const record = typeof candidate === 'object' ? candidate : { id: candidate };
          const languageCode = String(
            record.languageCode || record.language || record.lang || '',
          ).trim().replaceAll('_', '-').toLowerCase();
          const label = String(
            record.displayName?.simpleText
              || record.displayName
              || record.name?.simpleText
              || record.name
              || record.label
              || '',
          );
          const kind = record.isDubbed || record.dubbed || /\bdub(?:bed)?\b|doubl/iu.test(label)
            ? 'dub'
            : record.isOriginal || /\boriginal\b|originale|originalfassung/iu.test(label)
              ? 'original'
              : 'unknown';
          const rawId = String(record.id || record.audioTrackId || record.trackId || '');
          const safeId = rawId.normalize('NFKC').replace(/[^\p{L}\p{N}._:@+-]+/gu, '-').slice(0, 120);
          const safeLanguage = /^(?:[a-z]{2,3}(?:-[a-z0-9]{2,8})*)$/u.test(languageCode)
            ? languageCode
            : 'und';
          selectedAudioTrack = {
            id: safeId ? `youtube:${kind}:${safeLanguage}:${safeId}` : '',
            languageCode: safeLanguage,
            kind,
          };
        }
      } catch {
        // Some YouTube player variants do not expose getPlayerResponse.
      }
      playerResponse ||= window.ytInitialPlayerResponse || null;

      const details = playerResponse?.videoDetails || {};
      const tracks = playerResponse?.captions
        ?.playerCaptionsTracklistRenderer
        ?.captionTracks || [];

      if (readTrackOnly) {
        return {
          videoId: details.videoId || new URL(location.href).searchParams.get('v') || '',
          defaultAudioLanguage: playerResponse?.microformat?.playerMicroformatRenderer?.defaultAudioLanguage || '',
          selectedAudioTrack,
        };
      }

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
        selectedAudioTrack,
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

function studyApiGrantEndpoint() {
  const baseUrl = studyApiBaseUrl();
  const configuredPath = String(globalThis.EcouterConfig?.studyMapGrantPath || '').trim();
  if (!baseUrl || !configuredPath) return '';
  try {
    const base = new URL(`${baseUrl}/`);
    const endpoint = new URL(configuredPath, base);
    const localDevelopment = endpoint.protocol === 'http:'
      && ['localhost', '127.0.0.1'].includes(endpoint.hostname);
    if ((endpoint.protocol !== 'https:' && !localDevelopment) || endpoint.origin !== base.origin) {
      return '';
    }
    return endpoint.href;
  } catch {
    return '';
  }
}

function clearStudyApiGrant(tabId) {
  const prefix = `${tabId}\0`;
  [...studyApiGrantsByTab.keys()].forEach((key) => {
    if (key.startsWith(prefix)) studyApiGrantsByTab.delete(key);
  });
  [...studyApiGrantRequestsByTab.keys()].forEach((key) => {
    if (key.startsWith(prefix)) studyApiGrantRequestsByTab.delete(key);
  });
}

function grantExpiryMilliseconds(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return Date.now() + 5 * 60 * 1000;
  return numeric < 1e12 ? numeric * 1000 : numeric;
}

async function requestStudyApiGrant(tabId, purpose, videoId) {
  const endpoint = studyApiGrantEndpoint();
  if (!endpoint) return { authorization: '', expiresAt: 0 };
  if (!Number.isInteger(tabId)) {
    throw new Error('A signed-in YouTube tab is required for online processing.');
  }
  const requestedScope = String(purpose || 'study-map').slice(0, 80);
  const requestedPurpose = requestedScope.startsWith('acoustic:') ? 'acoustic' : 'translation';
  const requestedVideoId = String(videoId || '').slice(0, 160);
  const grantKey = `${tabId}\0${requestedScope}\0${requestedVideoId}`;
  const cached = studyApiGrantsByTab.get(grantKey);
  if (cached?.expiresAt > Date.now() + 30000) return cached;
  if (studyApiGrantRequestsByTab.has(grantKey)) return studyApiGrantRequestsByTab.get(grantKey);

  const grantRequest = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      // The configured first-party broker authenticates with its normal secure
      // cookie and returns a short-lived API grant. No account secret or long-
      // lived bearer token is packaged in or persisted by the extension.
      const response = await fetch(endpoint, {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          audience: 'ecouter-study-map-api',
          purpose: requestedPurpose,
          scope: requestedScope,
          videoId: requestedVideoId,
        }),
        signal: controller.signal,
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(payload.error || 'Sign in to Écouter before using online processing.');
      }
      const token = String(payload.accessToken || payload.token || '');
      const authorization = token.startsWith('Bearer ') ? token : `Bearer ${token}`;
      const expiresAt = grantExpiryMilliseconds(payload.expiresAt || payload.expiresAtSeconds);
      const returnedAudience = String(payload.audience || 'ecouter-study-map-api');
      const returnedScopes = Array.isArray(payload.scopes)
        ? payload.scopes.map(String)
        : String(payload.scope || requestedScope).split(/\s+/u).filter(Boolean);
      const returnedPurpose = String(payload.purpose || requestedPurpose);
      if (token.length < 16 || authorization.length > 4096 || /[\r\n]/u.test(authorization)
        || expiresAt <= Date.now() + 5000 || returnedAudience !== 'ecouter-study-map-api'
        || returnedPurpose !== requestedPurpose || !returnedScopes.includes(requestedScope)) {
        throw new Error('The Écouter login broker returned an invalid short-lived grant.');
      }
      const grant = {
        authorization,
        expiresAt,
        purpose: requestedPurpose,
        scope: requestedScope,
        videoId: requestedVideoId,
      };
      studyApiGrantsByTab.set(grantKey, grant);
      return grant;
    } finally {
      clearTimeout(timer);
      studyApiGrantRequestsByTab.delete(grantKey);
    }
  })();
  studyApiGrantRequestsByTab.set(grantKey, grantRequest);
  return grantRequest;
}

async function ensureTransportAuthorization(transport) {
  if (!transport || transport.mode !== 'automatic-http') return;
  if (transport.authorization && transport.grantExpiresAt > Date.now() + 30000) return;
  const grant = await requestStudyApiGrant(
    Number(transport.tabId),
    'acoustic:write',
    transport.videoId,
  );
  transport.authorization = grant.authorization;
  transport.grantExpiresAt = grant.expiresAt;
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
  const stored = await chrome.storage.local.get(CLOUD_AUDIO_CONSENT_KEY).catch(() => ({}));
  if (stored[CLOUD_AUDIO_CONSENT_KEY] !== true) {
    return { ok: false, error: 'Enable online processing from the Écouter extension Options page first.' };
  }
  const granted = await chrome.permissions.contains({ origins: [origin] });
  return granted ? { ok: true } : {
    ok: false,
    error: 'The configured service origin is not granted. Re-save the preference in Écouter Options.',
  };
}

async function callStudyApi(request, sender) {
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
    const videoId = youtubeVideoId(sender?.tab?.url || '')
      || String(request.body?.videoId || request.body?.identity?.videoId || '');
    const grant = ['generate', 'job'].includes(request.action)
      ? await requestStudyApiGrant(
        sender?.tab?.id,
        'translation:generate',
        videoId,
      )
      : { authorization: '' };
    const headers = { 'content-type': 'application/json' };
    if (grant.authorization) headers.authorization = grant.authorization;
    const response = await fetch(`${baseUrl}${route}`, {
      method: request.action === 'job' ? 'GET' : 'POST',
      credentials: 'omit',
      headers,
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

async function setActionState(tabId, active) {
  if (!Number.isInteger(tabId)) return;
  await Promise.all([
    chrome.action.setIcon({
      tabId,
      path: active ? ACTION_ICONS.active : ACTION_ICONS.inactive,
    }),
    chrome.action.setTitle({
      tabId,
      title: active ? 'Close Écouter study mode' : 'Open Écouter study mode',
    }),
  ]);
}

chrome.action.onClicked.addListener(async (tab) => {
  if (!Number.isInteger(tab.id)) return;

  if (!tab.url || !YOUTUBE_VIDEO_URL.test(tab.url)) {
    await stopAudioCapture(tab.id, 'unsupported-page');
    await setActionState(tab.id, false);
    await showBadge(tab.id, 'YT', '#9f2d27');
    return;
  }

  const captureKnownAtClick = audioCapturesByTab.has(tab.id)
    || pendingAudioCapturesByTab.has(tab.id)
    || studyModeActiveTabs.has(tab.id);
  // Create both privileged promises synchronously from the toolbar gesture.
  // The registry/offscreen work can safely await them afterward.
  const earlyStreamId = captureKnownAtClick
    ? null
    : chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
  const cloudPermission = captureKnownAtClick
    ? Promise.resolve(false)
    : onlineAudioConsentForAction();
  await audioCaptureRegistryReady;
  const existingCapture = audioCapturesByTab.get(tab.id);
  const pendingCapture = pendingAudioCapturesByTab.get(tab.id);
  let audioStart = null;
  if (existingCapture || pendingCapture || studyModeActiveTabs.has(tab.id)) {
    await stopAudioCapture(
      tab.id,
      'deactivated',
      existingCapture?.sessionId || pendingCapture?.sessionId || '',
    );
  } else {
    // Start this privileged call directly from the toolbar click. The returned
    // stream ID is consumed by the offscreen document after scripts are ready.
    const streamId = earlyStreamId
      || chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    audioStart = startAudioCapture(tab, streamId, cloudPermission)
      .catch((error) => ({ ok: false, error: error?.message || 'Audio capture failed.' }));
  }

  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: [
        'config.js',
        'core.js',
        'packages/study-pipeline/index.js',
        'packages/acoustic-core/index.js',
        'packages/acoustic-client/index.js',
        'offscreen/audio-clock-observer.js',
        'content.js',
      ],
    });
  } catch (error) {
    console.error('Écouter could not start on this tab.', error);
    if (audioStart) {
      const result = await audioStart;
      if (result.ok) await stopAudioCapture(tab.id, 'activation-failed', result.state.sessionId);
    }
    await setActionState(tab.id, false);
    await showBadge(tab.id, '!', '#9f2d27');
    return;
  }

  if (audioStart) {
    const result = await audioStart;
    if (!result.ok) {
      console.warn('Écouter opened without tab audio capture.', result.error);
      await showBadge(tab.id, 'AUD', '#9f2d27');
    }
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading' || typeof changeInfo.url === 'string') {
    clearStudyApiGrant(tabId);
    void stopAudioCapture(tabId, 'navigation');
  }
  if (changeInfo.status === 'loading'
    || (typeof changeInfo.url === 'string' && !YOUTUBE_VIDEO_URL.test(changeInfo.url))) {
    studyModeActiveTabs.delete(tabId);
    void setActionState(tabId, false);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  clearStudyApiGrant(tabId);
  studyModeActiveTabs.delete(tabId);
  void stopAudioCapture(tabId, 'tab-closed');
});

chrome.tabCapture.onStatusChanged.addListener((info) => {
  if (info.status === 'stopped' || info.status === 'error') {
    void stopAudioCapture(info.tabId, `tab-capture-${info.status}`);
  }
});

function isOffscreenSender(sender) {
  return sender?.url === chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH);
}

async function handleExtensionState(request, sender) {
  const tabId = sender.tab?.id;
  if (!Number.isInteger(tabId)) {
    return { ok: false, error: 'No YouTube tab was attached to this state update.' };
  }
  await audioCaptureRegistryReady;
  const capture = audioCapturesByTab.get(tabId);
  if (!request.active) {
    clearStudyApiGrant(tabId);
    studyModeActiveTabs.delete(tabId);
    await Promise.all([
      setActionState(tabId, false),
      stopAudioCapture(tabId, 'deactivated', capture?.sessionId || ''),
    ]);
  } else {
    studyModeActiveTabs.add(tabId);
    if (capture && request.videoId && request.videoId !== capture.videoId) {
      await stopAudioCapture(tabId, 'navigation', capture.sessionId);
    }
    await setActionState(tabId, true);
  }
  const current = audioCapturesByTab.get(tabId);
  return {
    ok: true,
    audioCaptureActive: Boolean(current),
    sessionId: current?.sessionId || '',
  };
}

async function handleCloudConsentUpdate(request, sender) {
  if (sender?.url !== chrome.runtime.getURL('options.html')) {
    return { ok: false, error: 'Only the Écouter options page can change online consent.' };
  }
  if (request.enabled === true) {
    return { ok: true, enabled: true, appliesOnNextActivation: true };
  }
  await audioCaptureRegistryReady;
  const pendingCaptures = [...pendingAudioCapturesByTab.values()];
  pendingCaptures.forEach((capture) => {
    capture.stopping = true;
    if (pendingAudioCapturesByTab.get(capture.tabId)?.sessionId === capture.sessionId) {
      pendingAudioCapturesByTab.delete(capture.tabId);
    }
    forgetAudioTransport(capture.sessionId);
  });
  const captures = [...audioCapturesByTab.values()];
  captures.forEach((capture) => {
    capture.cloudUploadEnabled = false;
    clearStudyApiGrant(capture.tabId);
    // Abort synchronously. Do not wait up to 2.5 seconds for a remote close
    // while already queued audio is still capable of using the transport.
    forgetAudioTransport(capture.sessionId);
    sendAudioStateToTab(capture.tabId, {
      type: AUDIO_CAPTURE_STATE,
      active: true,
      reason: 'online-consent-revoked',
      ...capture,
      cloudUploadEnabled: false,
    });
  });
  await persistAudioCaptureRegistry();
  return { ok: true, enabled: false };
}

async function handleOffscreenMessage(request, sender) {
  if (!isOffscreenSender(sender)) return { ok: false, error: 'Untrusted audio message sender.' };
  if (request.type === AUDIO_CAPTURE_ENDED) {
    await handleAudioCaptureEnded(request);
    return { ok: true };
  }
  await audioCaptureRegistryReady;
  if (request.type === AUDIO_CAPTURE_STATE && request.active && Number.isInteger(request.tabId)) {
    const expected = expectedCaptureForOffscreenState(request);
    if (!expected || expected.stopping) return { ok: false, stale: true };
    const state = {
      sessionId: String(request.sessionId || ''),
      tabId: request.tabId,
      videoId: String(request.videoId || ''),
      audioTrackId: String(request.audioTrackId || DEFAULT_AUDIO_TRACK_ID),
      epochId: Number(request.epochId) || 0,
      cloudUploadEnabled: request.cloudUploadEnabled === true,
      sourceLanguageHint: normalizeAudioLanguage(request.sourceLanguageHint, 'und') || 'und',
      targetLanguage: normalizeAudioLanguage(request.targetLanguage, 'en') || 'en',
      durationSeconds: Number.isFinite(Number(expected.durationSeconds))
        ? Number(expected.durationSeconds)
        : undefined,
      startedAt: Number(expected.startedAt) || Date.now(),
    };
    if (state.sessionId && state.videoId) {
      audioCapturesByTab.set(state.tabId, state);
      await persistAudioCaptureRegistry();
      const { target, ...message } = request;
      sendAudioStateToTab(state.tabId, message);
    }
    return { ok: true };
  }

  const capture = audioCapturesByTab.get(request.tabId);
  if (!captureMatches(request, capture)) return { ok: false, stale: true };
  const epochRelation = captureEpochRelation(request, capture);
  if (epochRelation === 'invalid' || epochRelation === 'stale') {
    return { ok: false, stale: true };
  }
  if (request.type === AUDIO_CHUNK_READY) return handleAudioChunk(request);
  if (request.type === AUDIO_CLOCK_STATE) {
    const nextEpochId = Number(request.epochId);
    if (epochRelation === 'advance') {
      capture.epochId = nextEpochId;
      await persistAudioCaptureRegistry();
    }
  } else if (epochRelation !== 'current') {
    // Only a clock-state message may advance the epoch. Transcript and
    // transport events must belong to the registry epoch already accepted.
    return { ok: false, stale: true };
  }
  if ([
    AUDIO_CLOCK_STATE,
    AUDIO_TRANSPORT_STATE,
    AUDIO_LOCAL_TRANSCRIPT,
    AUDIO_LOCAL_TRANSCRIPTION_STATE,
  ].includes(request.type)) {
    const { target, ...message } = request;
    sendAudioStateToTab(request.tabId, message);
    return { ok: true };
  }
  return { ok: false, error: 'Unknown offscreen audio message.' };
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request?.target === 'offscreen') return false;
  if (request?.target === 'background') {
    handleOffscreenMessage(request, sender)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error?.message || 'Audio event handling failed.' }));
    return true;
  }
  if (request?.type === CLOUD_CONSENT_UPDATED) {
    handleCloudConsentUpdate(request, sender)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error?.message || 'Online consent could not update.' }));
    return true;
  }
  if (request?.type === EXTENSION_STATE_REQUEST) {
    handleExtensionState(request, sender)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error?.message || 'The toolbar icon could not be updated.' }));
    return true;
  }
  if (request?.type === AUDIO_CAPTURE_STOP_REQUEST) {
    const tabId = sender.tab?.id;
    if (!Number.isInteger(tabId)) {
      sendResponse({ ok: false, error: 'No tab was attached to the audio stop request.' });
      return false;
    }
    stopAudioCapture(tabId, request.reason || 'deactivated', request.sessionId || '')
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error?.message || 'Audio capture could not stop.' }));
    return true;
  }
  if (request?.type === AUDIO_CAPTURE_STATUS_REQUEST) {
    const tabId = sender.tab?.id ?? Number(request.tabId);
    audioCaptureRegistryReady.then(() => {
      const capture = audioCapturesByTab.get(tabId);
      sendResponse({
        ok: true,
        state: capture
          ? { type: AUDIO_CAPTURE_STATE, active: true, ...capture }
          : { type: AUDIO_CAPTURE_STATE, active: false },
      });
    }).catch((error) => sendResponse({ ok: false, error: error?.message || 'Capture status failed.' }));
    return true;
  }
  if (request?.type === AUDIO_CLOCK_OBSERVATION) {
    forwardClockObservation(request, sender)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error?.message || 'Clock observation failed.' }));
    return true;
  }
  if (request?.type === AUDIO_LANGUAGE_CONTEXT) {
    updateAudioLanguageContext(request, sender)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error?.message || 'Audio language context failed.' }));
    return true;
  }
  if (request?.type === AUDIO_TRANSPORT_CONFIGURE) {
    configureAudioTransport({ ...request, tabId: sender.tab?.id ?? request.tabId })
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error?.message || 'Audio transport failed.' }));
    return true;
  }
  if (request?.type === STUDY_API_PERMISSION_REQUEST) {
    requestStudyApiPermission()
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error?.message || 'Permission request failed.' }));
    return true;
  }
  if (request?.type === STUDY_API_REQUEST) {
    callStudyApi(request, sender)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error?.message || 'StudyMap request failed.' }));
    return true;
  }
  if (request?.type !== CAPTION_DATA_REQUEST) return false;
  if (!Number.isInteger(sender.tab?.id)) {
    sendResponse({ ok: false, error: 'No YouTube tab was attached to this request.' });
    return false;
  }

  readCaptionData(sender.tab.id, request.trackOnly === true)
    .then((data) => sendResponse({ ok: true, data }))
    .catch((error) => sendResponse({
      ok: false,
      error: error?.message || 'YouTube caption metadata could not be read.',
    }));
  return true;
});
