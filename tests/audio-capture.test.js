const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const extensionRoot = path.resolve(__dirname, '..');
const read = (relativePath) => fs.readFileSync(path.join(extensionRoot, relativePath), 'utf8');
const manifest = JSON.parse(read('manifest.json'));
const background = read('background.js');
const offscreen = read('offscreen/offscreen.js');
const observer = read('offscreen/audio-clock-observer.js');
const worklet = read('offscreen/pcm-worklet.js');

test('declares tab capture and offscreen permissions and packages the audio scripts', () => {
  assert.ok(manifest.permissions.includes('tabCapture'));
  assert.ok(manifest.permissions.includes('offscreen'));
  [
    'offscreen/offscreen.html',
    'offscreen/offscreen.js',
    'offscreen/audio-clock.js',
    'offscreen/audio-clock-observer.js',
    'offscreen/pcm-worklet.js',
  ].forEach((relativePath) => assert.ok(fs.existsSync(path.join(extensionRoot, relativePath))));
  const html = read('offscreen/offscreen.html');
  assert.match(html, /audio-clock\.js/);
  assert.match(html, /offscreen\.js/);
});

test('starts privileged capture from the action and stops it on every lifecycle boundary', () => {
  assert.match(background, /chrome\.action\.onClicked\.addListener/);
  assert.match(background, /chrome\.tabCapture\.getMediaStreamId\(\{ targetTabId: tab\.id \}\)/);
  assert.match(background, /chrome\.offscreen\.createDocument/);
  assert.match(background, /reasons: \['USER_MEDIA'\]/);
  assert.match(background, /onlineAudioConsentForAction\(\)/);
  assert.match(background, /chrome\.tabs\.onUpdated\.addListener/);
  assert.match(background, /chrome\.tabs\.onRemoved\.addListener/);
  assert.match(background, /chrome\.tabCapture\.onStatusChanged\.addListener/);
  assert.match(background, /stopAudioCapture\(tabId, 'navigation'\)/);
  assert.match(background, /stopAudioCapture\(tabId, 'tab-closed'\)/);
  assert.match(background, /stopAudioCapture\(tabId, 'deactivated'/);
  assert.match(observer, /yt-navigate-start/);
  assert.match(observer, /adShowing: this\.adShowing/);
  assert.match(offscreen, /epoch\.adShowing/);
  assert.match(offscreen, /result\.reason === 'ad-transition'/);
  assert.match(offscreen, /capture\.rollingPcm\.clear\(\)/);
  assert.match(observer, /ecouter:audio-capture-stop-request/);
});

test('injects acoustic reducers and the clock observer before content', () => {
  const scripts = [
    'packages/acoustic-core/index.js',
    'packages/acoustic-client/index.js',
    'offscreen/audio-clock-observer.js',
    'content.js',
  ];
  const positions = scripts.map((script) => background.indexOf(`'${script}'`));
  positions.forEach((position, index) => assert.ok(position >= 0, `${scripts[index]} is injected`));
  assert.deepEqual(positions, positions.slice().sort((left, right) => left - right));
});

test('captures audio only, preserves audible loopback, and keeps bounded PCM', () => {
  assert.match(offscreen, /navigator\.mediaDevices\.getUserMedia/);
  assert.match(offscreen, /video: false/);
  assert.match(offscreen, /sourceNode\.connect\(audioContext\.destination\)/);
  assert.match(offscreen, /AudioWorkletNode/);
  assert.match(offscreen, /TARGET_SAMPLE_RATE = 16000/);
  assert.match(offscreen, /FRAME_DURATION_MS = 20/);
  assert.match(offscreen, /ROLLING_BUFFER_SECONDS = 12/);
  assert.match(offscreen, /DEFAULT_CHUNK_SECONDS = 4/);
  assert.match(offscreen, /DEFAULT_OVERLAP_SECONDS = 1/);
  assert.match(offscreen, /MIN_CHUNK_SECONDS = 0\.5/);
  assert.match(worklet, /frameDurationMs = Math\.max\(20, Math\.min\(40/);
});

test('emits finalized HTTP-compatible chunks with identity and clock bounds', () => {
  assert.match(offscreen, /ecouter:audio-chunk-ready/);
  [
    'sessionId',
    'videoId',
    'audioTrackId',
    'epochId',
    'sequence',
    'sampleStart',
    'sampleEnd',
    'mediaTimeStart',
    'mediaTimeEnd',
    'playbackRate',
    'audioBase64',
  ].forEach((field) => assert.ok(offscreen.includes(field), `${field} is present in the chunk contract`));
  assert.match(background, /method: 'POST'/);
  assert.match(background, /credentials: 'omit'/);
  assert.match(background, /protocolVersion: 1/);
  assert.match(background, /encoding: 'linear16'/);
  assert.match(background, /crypto\.subtle\.digest\('SHA-256'/);
  assert.match(background, /\/v1\/acoustic\/sessions`/);
  assert.match(background, /\/v1\/acoustic\/sessions\/\$\{encodeURIComponent\(transport\.serverSessionId\)\}\/chunks/);
  assert.match(background, /audioFingerprint/);
  assert.match(background, /initialEpochId: Number\(message\.epochId\)/);
  assert.match(background, /Provider\/model versions are server-owned/);
  assert.doesNotMatch(background, /gateway-asr-v1|gateway-aligner-v1/);
  assert.match(background, /serverSessionId/);
  assert.match(background, /type: AUDIO_MAP_PATCH[\s\S]*\.\.\.capture[\s\S]*patch/);
  assert.match(background, /bilingual: \{ targetLanguage: capture\.targetLanguage \|\| 'en' \}/);
  assert.match(background, /bilingualAlignment = payload\?\.bilingualAlignment/);
  assert.match(background, /bilingualAlignment \? \{ bilingualAlignment \} : \{\}/);
  assert.match(background, /sentenceComplete: validated\.metadata\.sentenceComplete/);
  assert.match(background, /finalizeMap: validated\.metadata\.finalizeMap/);
  assert.match(background, /boundaryReason:[\s\S]*'epoch-boundary'/);
  assert.match(background, /x-ecouter-session-context/);
  assert.match(background, /AUDIO_UPLOAD_TRANSIENT_RETRIES = 2/);
  assert.match(background, /AUDIO_UPLOAD_PROCESSING_RETRIES = 18/);
  assert.match(background, /AUDIO_UPLOAD_PROCESSING_MIN_DELAY_MS = 1000/);
  assert.match(background, /Math\.max\([\s\S]*AUDIO_UPLOAD_PROCESSING_MIN_DELAY_MS,[\s\S]*audioRetryDelayMs/);
  assert.match(background, /MAX_PENDING_AUDIO_UPLOADS = 6/);
  assert.match(background, /MAX_PENDING_AUDIO_BASE64_BYTES = 1_500_000/);
  assert.match(background, /transport\.pendingUploads >= MAX_PENDING_AUDIO_UPLOADS/);
  assert.match(background, /no continuous map will be claimed/);
});

test('accepts only the registered or explicitly pending offscreen capture state', () => {
  const sourceStart = background.indexOf('function captureEnvelopeMatches');
  const sourceEnd = background.indexOf('\n\nfunction gatewayOriginPattern', sourceStart);
  const context = {
    Map,
    audioCapturesByTab: new Map(),
    pendingAudioCapturesByTab: new Map(),
  };
  vm.runInNewContext(
    `${background.slice(sourceStart, sourceEnd)}\nglobalThis.expected = expectedCaptureForOffscreenState; globalThis.epochRelation = captureEpochRelation;`,
    context,
  );
  const pending = {
    tabId: 3,
    sessionId: 'pending-session',
    videoId: 'video-1',
    audioTrackId: 'youtube:active:unresolved:pending-session',
    epochId: 0,
  };
  context.pendingAudioCapturesByTab.set(3, pending);
  assert.equal(context.expected({ ...pending }), pending);
  assert.equal(context.expected({ ...pending, sessionId: 'stale-session' }), null);
  assert.equal(context.expected({ ...pending, epochId: 1 }), null);
  assert.equal(context.epochRelation({ epochId: 3 }, { epochId: 4 }), 'stale');
  assert.equal(context.epochRelation({ epochId: 4 }, { epochId: 4 }), 'current');
  assert.equal(context.epochRelation({ epochId: 5 }, { epochId: 4 }), 'advance');
  context.pendingAudioCapturesByTab.delete(3);
  assert.equal(context.expected({ ...pending }), null);
  assert.match(background, /if \(!expected \|\| expected\.stopping\) return \{ ok: false, stale: true \}/);
  assert.match(background, /captureEpochRelation\(message, capture\) !== 'current'/);
  assert.match(background, /Only a clock-state message may advance the epoch/);
});

test('gateway relays preserve the local envelope and include bilingual alignment', () => {
  const stripStart = background.indexOf('function stripGatewayEnvelope');
  const relayEnd = background.indexOf('\n\nasync function createAutomaticAudioTransport', stripStart);
  assert.ok(stripStart >= 0 && relayEnd > stripStart);
  const source = background.slice(stripStart, relayEnd);
  const sent = [];
  const context = {
    AUDIO_MAP_PATCH: 'ecouter:audio-map-patch',
    isCurrentAudioCapture: () => true,
    sendAudioStateToTab: (tabId, message) => sent.push({ tabId, message }),
  };
  vm.runInNewContext(`${source}\nglobalThis.relayGatewayEvidence = relayGatewayEvidence;`, context);
  const capture = {
    tabId: 8,
    sessionId: 'local-session',
    videoId: 'local-video',
    audioTrackId: 'local-track',
    epochId: 4,
  };
  context.relayGatewayEvidence(capture, { epochId: 4 }, {
    serverSessionId: 'server-session',
    disabled: false,
  }, {
    patch: {
      type: 'server-controlled-type',
      sessionId: 'server-controlled-session',
      videoId: 'server-controlled-video',
      audioTrackId: 'server-controlled-track',
      epochId: 999,
      revision: 2,
      words: [{ id: 'w1', text: 'bonjour', start: 1, end: 1.4 }],
    },
    bilingualAlignment: {
      status: 'partial',
      targetLanguage: 'en',
      targetTokens: [{ id: 't1', text: 'hello' }],
      links: [{ source: ['w1'], target: ['t1'], confidence: 0.9 }],
    },
  });
  assert.equal(sent.length, 1);
  const relayed = sent[0].message;
  assert.equal(relayed.type, 'ecouter:audio-map-patch');
  assert.equal(relayed.sessionId, capture.sessionId);
  assert.equal(relayed.videoId, capture.videoId);
  assert.equal(relayed.audioTrackId, capture.audioTrackId);
  assert.equal(relayed.epochId, capture.epochId);
  assert.equal(relayed.serverSessionId, 'server-session');
  assert.equal(relayed.patch.sessionId, undefined);
  assert.equal(relayed.patch.epochId, undefined);
  assert.equal(relayed.patch.revision, 2);
  assert.equal(relayed.patch.bilingualAlignment.targetLanguage, 'en');
  assert.equal(relayed.patch.bilingualAlignment.targetTokens[0].text, 'hello');
});

test('gateway cache relays alias a full AcousticMap id as acousticMapId', () => {
  const stripStart = background.indexOf('function stripGatewayEnvelope');
  const relayEnd = background.indexOf('\n\nasync function createAutomaticAudioTransport', stripStart);
  const sent = [];
  const context = {
    AUDIO_MAP_PATCH: 'ecouter:audio-map-patch',
    isCurrentAudioCapture: () => true,
    sendAudioStateToTab: (_tabId, message) => sent.push(message),
  };
  vm.runInNewContext(
    `${background.slice(stripStart, relayEnd)}\nglobalThis.relayGatewayEvidence = relayGatewayEvidence;`,
    context,
  );
  const mapId = 'a'.repeat(64);
  const capture = {
    tabId: 9,
    sessionId: 'local-session',
    videoId: 'local-video',
    audioTrackId: 'local-track',
    epochId: 1,
  };
  context.relayGatewayEvidence(capture, { epochId: 1 }, {
    serverSessionId: 'server-session',
    disabled: false,
  }, {
    acousticMap: { id: mapId, revision: 3, words: [] },
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].patch.id, mapId);
  assert.equal(sent[0].patch.acousticMapId, mapId);
});

test('uses strict language and selected-track context before starting cloud transport', () => {
  assert.match(background, /ecouter:audio-language-context/);
  assert.match(background, /hasResolvedAudioContext\(capture\)/);
  assert.match(background, /waitingForAudioContext: true/);
  assert.match(background, /audioTrackId: selectedAudioTrackId/);
  assert.match(background, /sessionId: crypto\.randomUUID\(\)/);
  assert.match(background, /type: AUDIO_IDENTITY_UPDATE/);
  assert.match(background, /type: AUDIO_CAPTURE_STATE/);
  assert.match(background, /return \{ ok: true, state: nextState, changed: true, restarted: true \}/);
  assert.match(background, /type: AUDIO_TRANSPORT_STATE[\s\S]*state: 'error'/);
  assert.match(background, /selectedAudioTrack/);
  assert.match(background, /getOption\?\.\('audio_track', 'track'\)/);
  assert.match(background, /value\.selected === true \|\| value\.isSelected === true/);
  assert.doesNotMatch(background, /record\.audioIsDefault \|\| record\.isOriginal/);
  const rotateStart = background.indexOf('async function updateAudioLanguageContext');
  const rotateEnd = background.indexOf('\n\nasync function configureAudioTransport', rotateStart);
  const rotateBody = background.slice(rotateStart, rotateEnd);
  assert.ok(rotateBody.indexOf('capture.stopping = true') < rotateBody.indexOf('closeRemoteAudioSession(capture)'));
  assert.match(rotateBody, /forgetAudioTransport\(capture\.sessionId, \{ preserveClose: true \}\)/);
});

test('language context returns and broadcasts the replacement capture identity', async () => {
  const sourceStart = background.indexOf('function normalizeAudioLanguage');
  const sourceEnd = background.indexOf('\n\nasync function configureAudioTransport', sourceStart);
  assert.ok(sourceStart >= 0 && sourceEnd > sourceStart);
  const oldCapture = {
    sessionId: '11111111-1111-4111-8111-111111111111',
    tabId: 7,
    videoId: 'video-1',
    audioTrackId: 'youtube:active:unresolved:11111111-1111-4111-8111-111111111111',
    epochId: 0,
    sourceLanguageHint: 'und',
    targetLanguage: 'en',
    cloudUploadEnabled: true,
  };
  const offscreen = [];
  const sent = [];
  const forgotten = [];
  let resolveRemoteClose;
  const replacementSessionId = '22222222-2222-4222-8222-222222222222';
  const context = {
    AUDIO_CAPTURE_STATE: 'ecouter:audio-capture-state',
    AUDIO_IDENTITY_UPDATE: 'ecouter:audio-identity-update',
    Map,
    Promise,
    audioCaptureRegistryReady: Promise.resolve(),
    audioCapturesByTab: new Map([[7, oldCapture]]),
    pendingAudioCapturesByTab: new Map(),
    captureEnvelopeMatches: (request, capture) => Boolean(capture)
      && request.sessionId === capture.sessionId
      && request.videoId === capture.videoId
      && request.audioTrackId === capture.audioTrackId
      && Number.isInteger(Number(request.epochId)),
    chrome: {
      runtime: {
        sendMessage: async (message) => {
          offscreen.push(message);
          return {
            ok: true,
            state: {
              type: 'ecouter:audio-capture-state',
              active: true,
              reason: 'audio-track-change',
              ...message.nextSession,
            },
          };
        },
      },
    },
    closeRemoteAudioSession: () => new Promise((resolve) => { resolveRemoteClose = resolve; }),
    crypto: { randomUUID: () => replacementSessionId },
    forgetAudioTransport: (sessionId) => forgotten.push(sessionId),
    persistAudioCaptureRegistry: async () => undefined,
    sendAudioStateToTab: (tabId, state) => sent.push({ tabId, state }),
  };
  vm.runInNewContext(
    `${background.slice(sourceStart, sourceEnd)}\nglobalThis.updateAudioLanguageContext = updateAudioLanguageContext;`,
    context,
  );
  const response = await context.updateAudioLanguageContext({
    sessionId: oldCapture.sessionId,
    videoId: oldCapture.videoId,
    audioTrackId: oldCapture.audioTrackId,
    epochId: 0,
    sourceLanguageHint: 'fr',
    targetLanguage: 'en',
    selectedAudioTrackId: 'youtube:original:fr:track-1',
  }, { tab: { id: 7 } });
  assert.equal(response.ok, true);
  assert.equal(response.restarted, true);
  assert.equal(response.state.type, 'ecouter:audio-capture-state');
  assert.equal(response.state.sessionId, replacementSessionId);
  assert.equal(response.state.audioTrackId, 'youtube:original:fr:track-1');
  assert.deepEqual(forgotten, [oldCapture.sessionId]);
  assert.equal(offscreen.length, 1);
  assert.equal(offscreen[0].type, 'ecouter:audio-identity-update');
  assert.equal(offscreen[0].sessionId, oldCapture.sessionId);
  assert.equal(offscreen[0].nextSession.sessionId, replacementSessionId);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].state.sessionId, replacementSessionId);
  assert.equal(oldCapture.stopping, true, 'old identity is frozen while its remote close is pending');
  resolveRemoteClose(true);
});

test('captionless captures can reach multilingual cloud ASR under their unique track identity', () => {
  const sourceStart = background.indexOf('function hasResolvedAudioContext');
  const sourceEnd = background.indexOf('\n\nasync function fetchForAudioTransport', sourceStart);
  const context = { normalizeAudioLanguage: (value) => String(value || '') };
  vm.runInNewContext(
    `${background.slice(sourceStart, sourceEnd)}\nglobalThis.canUpload = hasResolvedAudioContext;`,
    context,
  );
  assert.equal(context.canUpload({
    videoId: 'video-1',
    audioTrackId: 'youtube:active:unresolved:unique-activation',
    sourceLanguageHint: 'und',
    targetLanguage: 'en',
  }), true);
});

test('retries only transient chunk failures and resolves 202 followers without skipping sequence', async () => {
  const sourceStart = background.indexOf('function isRetryableAudioStatus');
  const sourceEnd = background.indexOf('\n\nasync function handleAudioChunk', sourceStart);
  const chunkStates = [];
  const relays = [];
  const requests = [];
  const responses = [
    { status: 202, payload: { status: 'following', acousticMapId: 'map-1' } },
    {
      status: 200,
      payload: {
        latestRevision: 4,
        acousticMapId: 'map-1',
        patches: [
          { revision: 3, words: [] },
          { revision: 1, words: [] },
          { revision: 4, words: [] },
          { revision: 2, words: [] },
        ],
        bilingualAlignment: { status: 'partial' },
      },
    },
    { status: 200, payload: { status: 'provisional', patch: { revision: 5, words: [] } } },
    {
      status: 200,
      payload: {
        latestRevision: 5,
        acousticMapId: 'map-1',
        patches: [{ revision: 5, words: [] }],
      },
    },
  ];
  let current = true;
  const context = {
    AUDIO_UPLOAD_TRANSIENT_RETRIES: 2,
    AUDIO_UPLOAD_PROCESSING_RETRIES: 18,
    AUDIO_UPLOAD_PROCESSING_MIN_DELAY_MS: 1000,
    Date,
    Math,
    Promise,
    URL,
    encodeURIComponent,
    setTimeout: (callback) => { callback(); return 1; },
    isCurrentAudioCapture: () => current,
    forgetAudioTransport() {},
    gatewayErrorMessage: (_payload, status, fallback) => fallback || String(status),
    sendChunkState: (_capture, _message, state, detail) => chunkStates.push({ state, detail }),
    relayGatewayEvidence: (_capture, _message, _transport, payload) => relays.push(payload),
    fetchForAudioTransport: async (_transport, url, options) => {
      requests.push({ url, options });
      const next = responses.shift();
      return {
        ok: next.status >= 200 && next.status < 300,
        status: next.status,
        headers: { get: () => '0' },
        json: async () => next.payload,
      };
    },
  };
  vm.runInNewContext(
    `${background.slice(sourceStart, sourceEnd)}\nglobalThis.upload = uploadAudioChunk;`,
    context,
  );
  const capture = {
    sessionId: 'local-session',
    tabId: 4,
    videoId: 'video-1',
    audioTrackId: 'track-1',
  };
  const message = { epochId: 2 };
  const metadata = {
    sequence: 0,
    sampleStart: 0,
    mediaTimeStart: 0,
    mediaTimeEnd: 4,
    playbackRate: 1,
    sentenceComplete: false,
    finalizeMap: false,
  };
  const transport = {
    mode: 'automatic-http',
    baseUrl: 'https://api.test',
    uploadUrl: 'https://api.test/v1/acoustic/sessions/server-1/chunks',
    serverSessionId: 'server-1',
    serverEpochId: 2,
    sourceLanguageHint: 'und',
    expiresAt: Date.now() + 10000,
    patchRevision: 0,
    disabled: false,
  };
  const result = await context.upload(capture, message, transport, {
    metadata,
    audioBase64: 'AAAA',
  });
  assert.equal(result.state, 'uploaded');
  assert.equal(requests.filter((request) => request.options.method === 'POST').length, 2);
  assert.equal(requests.filter((request) => request.options.method === 'GET').length, 2);
  const pollRequest = requests.find((request) => request.options.method === 'GET');
  assert.deepEqual(
    JSON.parse(pollRequest.options.headers['x-ecouter-session-context']),
    {
      activationRunId: capture.sessionId,
      videoId: capture.videoId,
      audioTrackId: capture.audioTrackId,
      epochId: 2,
    },
  );
  assert.equal(transport.patchRevision, 5);
  assert.ok(chunkStates.some(({ state }) => state === 'processing'));
  assert.ok(chunkStates.some(({ state }) => state === 'uploaded'));
  assert.deepEqual(
    relays.filter((payload) => payload.patch).map((payload) => payload.patch.revision),
    [1, 2, 3, 4, 5],
  );

  const makeResponse = (status) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => '0' },
    json: async () => ({}),
  });
  let attempts = 0;
  context.fetchForAudioTransport = async () => {
    attempts += 1;
    return makeResponse(attempts === 1 ? 503 : 200);
  };
  const retryTransport = { ...transport, mode: 'http', patchRevision: 0, disabled: false };
  await context.upload(capture, message, retryTransport, { metadata, audioBase64: 'AAAA' });
  assert.equal(attempts, 2);

  attempts = 0;
  context.fetchForAudioTransport = async () => { attempts += 1; return makeResponse(400); };
  await assert.rejects(
    context.upload(capture, message, { ...retryTransport, disabled: false }, { metadata, audioBase64: 'AAAA' }),
  );
  assert.equal(attempts, 1);

  const staleResponses = [{ status: 202, payload: { status: 'following' } }, {
    status: 200, payload: { patches: [], latestRevision: 0 },
  }];
  current = true;
  context.fetchForAudioTransport = async () => {
    const next = staleResponses.shift();
    if (!staleResponses.length) current = false;
    return {
      ok: true,
      status: next.status,
      headers: { get: () => '0' },
      json: async () => next.payload,
    };
  };
  await assert.rejects(
    context.upload(
      capture,
      message,
      { ...transport, patchRevision: 0, disabled: false },
      { metadata, audioBase64: 'AAAA' },
    ),
    /ended while an upload retry was pending/,
  );
});

test('keeps cloud upload gated and ephemeral while local capture remains usable', () => {
  assert.match(background, /audioTransportsBySession = new Map\(\)/);
  assert.match(background, /studyApiGrantsByTab = new Map\(\)/);
  assert.match(background, /ecouterCloudAudioConsentV1/);
  assert.match(background, /stored\[CLOUD_AUDIO_CONSENT_KEY\] !== true/);
  assert.match(background, /online-consent-revoked/);
  assert.match(background, /Cloud audio upload is disabled/);
  assert.match(background, /endpoint\.origin === configured\.origin/);
  assert.match(background, /studyMapGrantPath/);
  assert.match(background, /credentials: 'include'/);
  assert.match(background, /ensureTransportAuthorization\(transport\)/);
  assert.match(background, /grantExpiresAt > Date\.now\(\) \+ 30000/);
  assert.match(background, /'acoustic:write'/);
  assert.match(background, /'translation:generate'/);
  assert.doesNotMatch(background, /storage\.(?:local|session)\.set\([^)]*(?:authorization|bearerToken)/s);
  assert.doesNotMatch(`${background}\n${offscreen}`, /sk-[A-Za-z0-9_-]{16,}/);
});

test('revoking online consent cancels pending activation and rechecks the origin grant', () => {
  const start = background.indexOf('async function startAudioCapture(');
  const stop = background.indexOf('\n\nasync function stopAudioCapture(', start + 1);
  const startBody = background.slice(start, stop);
  const revokeStart = background.indexOf('async function handleCloudConsentUpdate(');
  const revokeEnd = background.indexOf('\n\nasync function handleOffscreenMessage(', revokeStart + 1);
  const revokeBody = background.slice(revokeStart, revokeEnd);

  assert.match(startBody, /cloudPermissionGranted\s*&& await onlineAudioConsentForAction\(\)/);
  assert.match(startBody, /features\.cloudUploadEnabled = features\.cloudUploadEnabled && cloudPermissionStillGranted/);
  assert.match(revokeBody, /pendingCaptures = \[\.\.\.pendingAudioCapturesByTab\.values\(\)\]/);
  assert.match(revokeBody, /capture\.stopping = true/);
  assert.match(revokeBody, /pendingAudioCapturesByTab\.delete\(capture\.tabId\)/);
  assert.match(revokeBody, /capture\.cloudUploadEnabled = false;[\s\S]*clearStudyApiGrant\(capture\.tabId\);[\s\S]*forgetAudioTransport\(capture\.sessionId\)/);
  assert.doesNotMatch(revokeBody, /await closeRemoteAudioSession\(capture\)/);
  assert.match(background, /transport && capture\.cloudUploadEnabled !== true[\s\S]*forgetAudioTransport\(capture\.sessionId\)/);
});

test('feature-detects and serializes local audio prompting without silently dropping busy windows', () => {
  assert.match(offscreen, /'LanguageModel' in globalThis/);
  assert.match(offscreen, /availability !== 'available'/);
  assert.match(offscreen, /downloadStarted: false/);
  assert.match(offscreen, /\['en', 'fr', 'de', 'es', 'ja'\]/);
  assert.match(offscreen, /status: 'provisional'/);
  assert.match(offscreen, /timingStatus: 'estimated'/);
  assert.match(offscreen, /wordTimes: null/);
  assert.match(offscreen, /MAX_LOCAL_TRANSCRIPTION_QUEUE = 12/);
  assert.match(offscreen, /local\.queue\.push/);
  assert.match(offscreen, /!local\.available && !local\.initializing/);
  assert.match(offscreen, /while \(local\.queue\.length/);
  assert.doesNotMatch(offscreen, /async function transcribeLocalChunk/);
  assert.match(offscreen, /state: 'backlog'/);
});

test('accepts short finalized epoch-boundary chunks so pause and buffering do not erase speech', () => {
  const metadataStart = background.indexOf('function chunkMetadata(');
  const validatorEnd = background.indexOf('\n\nfunction sendChunkState', metadataStart);
  assert.ok(metadataStart >= 0 && validatorEnd > metadataStart);
  const context = {
    captureEnvelopeMatches: () => true,
    captureEpochRelation: () => 'current',
  };
  vm.runInNewContext(
    `${background.slice(metadataStart, validatorEnd)}\nglobalThis.validate = validateAudioChunk;`,
    context,
  );
  const samples = 8000;
  const message = {
    sequence: 0,
    sampleStart: 0,
    sampleEnd: samples,
    sampleRate: 16000,
    channels: 1,
    encoding: 'linear16',
    durationSeconds: 0.5,
    mediaTimeStart: 2,
    mediaTimeEnd: 2.5,
    playbackRate: 1,
    finalized: true,
    sentenceComplete: false,
    finalizeMap: false,
    reason: 'buffering-transition',
    audioBase64: Buffer.alloc(samples * 2).toString('base64'),
  };
  assert.equal(context.validate(message, {}).metadata.durationSeconds, 0.5);
  assert.throws(
    () => context.validate({
      ...message,
      durationSeconds: 0.48,
      sampleEnd: 7680,
      mediaTimeEnd: 2.48,
      audioBase64: Buffer.alloc(7680 * 2).toString('base64'),
    }, {}),
    /invalid audio chunk/,
  );
});

test('polls only lightweight selected-audio metadata between full caption loads', () => {
  assert.match(background, /async function readCaptionData\(tabId, trackOnly = false\)/);
  assert.match(background, /args: \[Boolean\(trackOnly\)\]/);
  assert.match(background, /if \(readTrackOnly\) \{/);
  assert.match(background, /selectedAudioTrack/);
  assert.match(background, /readCaptionData\(sender\.tab\.id, request\.trackOnly === true\)/);
});

test('teardown stops every track and continues after individual Web Audio cleanup failures', async () => {
  const start = offscreen.indexOf('  async function cleanupCaptureResources(');
  const end = offscreen.indexOf('\n\n  function localJobMatchesCapture(', start);
  assert.ok(start >= 0 && end > start);
  const context = {};
  vm.runInNewContext(
    `${offscreen.slice(start, end)}\nglobalThis.cleanup = cleanupCaptureResources;`,
    context,
  );
  const calls = [];
  await context.cleanup({
    stream: {
      getTracks: () => [
        { stop: () => calls.push('track-a') },
        { stop: () => calls.push('track-b') },
      ],
    },
    workletNode: {
      port: { postMessage: () => { calls.push('worklet-stop'); throw new Error('reclaimed'); } },
      disconnect: () => calls.push('worklet-disconnect'),
    },
    sourceNode: { disconnect: () => { calls.push('source-disconnect'); throw new Error('gone'); } },
    silentGain: { disconnect: () => calls.push('gain-disconnect') },
    audioContext: { close: async () => calls.push('context-close') },
  });

  assert.deepEqual(calls, [
    'track-a',
    'track-b',
    'worklet-stop',
    'source-disconnect',
    'worklet-disconnect',
    'gain-disconnect',
    'context-close',
  ]);
});

test('worklet resampling does not accumulate a render-quantum sample loss', () => {
  let Processor = null;
  const frames = [];
  const context = {
    AudioWorkletProcessor: class {
      constructor() {
        this.port = {
          onmessage: null,
          postMessage: (message) => frames.push(message),
        };
      }
    },
    Float32Array,
    Math,
    currentFrame: 0,
    sampleRate: 48000,
    registerProcessor: (_name, implementation) => { Processor = implementation; },
  };
  vm.runInNewContext(worklet, context);
  const processor = new Processor({
    processorOptions: { targetSampleRate: 16000, frameDurationMs: 20 },
  });
  for (let block = 0; block < 3750; block += 1) {
    const samples = new Float32Array(128).fill(0.25);
    processor.process([[samples]]);
    context.currentFrame += 128;
  }
  const generated = processor.outputSampleCounter + processor.outputOffset;
  assert.ok(generated >= 159998 && generated <= 160000, `generated ${generated} samples`);
  assert.ok(frames.length >= 499);
  frames.forEach((frame, index) => {
    assert.equal(frame.samples.length, 320);
    assert.equal(frame.startSample, index * 320);
    assert.equal(frame.endSample, (index + 1) * 320);
  });
});

test('offscreen capture emits exact four-second windows with one-second overlap', async () => {
  const clockModule = require('../offscreen/audio-clock.js');
  const sent = [];
  let runtimeListener = null;
  let workletNode = null;
  let audioContext = null;

  class FakeAudioNode {
    connect() { return this; }
    disconnect() {}
  }

  class FakeAudioContext {
    constructor() {
      this.currentTime = 0;
      this.destination = {};
      this.audioWorklet = { addModule: async () => undefined };
      audioContext = this;
    }

    createMediaStreamSource() { return new FakeAudioNode(); }
    createGain() {
      const node = new FakeAudioNode();
      node.gain = { value: 1 };
      return node;
    }
    createBuffer() { throw new Error('Local prompting is disabled in this test.'); }
    async resume() {}
    async close() {}
  }

  class FakeAudioWorkletNode extends FakeAudioNode {
    constructor() {
      super();
      this.port = { onmessage: null, postMessage() {} };
      workletNode = this;
    }
  }

  const track = { addEventListener() {}, stop() {} };
  const stream = {
    getAudioTracks: () => [track],
    getTracks: () => [track],
  };
  const context = {
    AbortController,
    AudioContext: FakeAudioContext,
    AudioWorkletNode: FakeAudioWorkletNode,
    DataView,
    EcouterAudioClock: clockModule,
    Float32Array,
    Map,
    Math,
    Promise,
    Uint8Array,
    btoa: (binary) => Buffer.from(binary, 'binary').toString('base64'),
    chrome: {
      runtime: {
        getURL: (value) => value,
        onMessage: { addListener: (listener) => { runtimeListener = listener; } },
        sendMessage: (message) => {
          sent.push(message);
          return Promise.resolve({ ok: true });
        },
      },
    },
    console,
    navigator: { mediaDevices: { getUserMedia: async () => stream } },
    performance: {
      timeOrigin: 1000,
      now: () => (audioContext?.currentTime || 0) * 1000,
    },
    window: { addEventListener() {} },
  };
  vm.runInNewContext(offscreen, context);

  const dispatch = (message) => new Promise((resolve) => {
    assert.equal(runtimeListener(message, {}, resolve), true);
  });
  const identity = {
    sessionId: '11111111-1111-4111-8111-111111111111',
    tabId: 7,
    videoId: 'video-1',
    audioTrackId: 'youtube:original:fr:track-1',
  };
  const start = await dispatch({
    target: 'offscreen',
    type: 'ecouter:audio-capture-start',
    ...identity,
    streamId: 'stream-1',
    sourceLanguageHint: 'fr',
    targetLanguage: 'en',
    features: {
      cloudUploadEnabled: false,
      localTranscriptionEnabled: false,
      chunkDurationMs: 4000,
      chunkOverlapMs: 1000,
    },
  });
  assert.equal(start.ok, true);

  const sendFrame = (startSample) => {
    const endSample = startSample + 320;
    audioContext.currentTime = endSample / 16000;
    workletNode.port.onmessage({
      data: {
        type: 'pcm-frame',
        startSample,
        endSample,
        startContextTime: startSample / 16000,
        endContextTime: endSample / 16000,
        rms: 0.1,
        samples: new Float32Array(320).fill(0.1),
      },
    });
  };

  // Seed one PCM anchor before the first media-clock observation.
  sendFrame(0);
  await dispatch({
    target: 'offscreen',
    type: 'ecouter:audio-clock-observation',
    ...identity,
    observation: {
      wallClockMs: 1020,
      videoTime: 0.02,
      duration: 7.52,
      playbackRate: 1,
      paused: false,
      seeking: false,
      event: 'activation',
      discontinuity: true,
    },
  });
  for (let startSample = 320; startSample < 112320; startSample += 320) sendFrame(startSample);

  const chunks = sent.filter((message) => message.type === 'ecouter:audio-chunk-ready');
  assert.equal(chunks.length, 2);
  assert.deepEqual(chunks.map((chunk) => chunk.sequence), [0, 1]);
  assert.deepEqual(chunks.map((chunk) => chunk.sampleEnd - chunk.sampleStart), [64000, 64000]);
  assert.equal(chunks[0].sampleEnd - chunks[1].sampleStart, 16000);
  assert.ok(Math.abs((chunks[0].mediaTimeEnd - chunks[1].mediaTimeStart) - 1) < 1e-9);
  chunks.forEach((chunk) => {
    assert.equal(chunk.durationSeconds, 4);
    assert.equal(Buffer.from(chunk.audioBase64, 'base64').length, 128000);
    assert.equal(chunk.epochId, 1);
    assert.equal(chunk.sentenceComplete, false);
    assert.equal(chunk.finalizeMap, false);
  });

  // A natural media-ended observation can flush a distinct 3–4 second tail
  // from the rolling buffer. Ordinary/manual boundaries never set these flags.
  for (let startSample = 112320; startSample < 120320; startSample += 320) sendFrame(startSample);
  await dispatch({
    target: 'offscreen',
    type: 'ecouter:audio-clock-observation',
    ...identity,
    epochId: 1,
    observation: {
      wallClockMs: 8520,
      videoTime: 7.52,
      duration: 7.52,
      playbackRate: 1,
      paused: true,
      seeking: false,
      event: 'ended',
      discontinuity: true,
    },
  });
  const terminalChunks = sent.filter((message) => (
    message.type === 'ecouter:audio-chunk-ready' && message.finalizeMap
  ));
  assert.equal(terminalChunks.length, 1);
  assert.equal(terminalChunks[0].reason, 'natural-media-ended');
  assert.equal(terminalChunks[0].sentenceComplete, true);
  assert.equal(terminalChunks[0].contentDurationSeconds, 7.52);
  assert.ok(terminalChunks[0].durationSeconds >= 3 && terminalChunks[0].durationSeconds <= 4);
  assert.ok(terminalChunks[0].mediaTimeEnd >= 7.37);

  const nextIdentity = {
    sessionId: '22222222-2222-4222-8222-222222222222',
    tabId: identity.tabId,
    videoId: identity.videoId,
    audioTrackId: 'youtube:dub:de:track-2',
    sourceLanguageHint: 'de',
    targetLanguage: 'en',
  };
  const identityUpdate = await dispatch({
    target: 'offscreen',
    type: 'ecouter:audio-identity-update',
    ...identity,
    nextSession: nextIdentity,
  });
  assert.equal(identityUpdate.ok, true);
  assert.equal(identityUpdate.state.type, 'ecouter:audio-capture-state');
  assert.equal(identityUpdate.state.sessionId, nextIdentity.sessionId);
  assert.equal(identityUpdate.state.audioTrackId, nextIdentity.audioTrackId);
  assert.equal(identityUpdate.state.epochId, 0);

  // The live graph remains connected, while clock/chunk identity and sequence
  // restart so no old-language or old-track evidence can cross the boundary.
  sendFrame(120320);
  await dispatch({
    target: 'offscreen',
    type: 'ecouter:audio-clock-observation',
    ...nextIdentity,
    epochId: 0,
    observation: {
      wallClockMs: 8540,
      videoTime: 0.02,
      duration: 4.02,
      playbackRate: 1,
      paused: false,
      seeking: false,
      event: 'activation',
      discontinuity: true,
    },
  });
  for (let startSample = 120640; startSample < 184640; startSample += 320) sendFrame(startSample);
  const postUpdateChunks = sent.filter((message) => (
    message.type === 'ecouter:audio-chunk-ready'
      && message.sessionId === nextIdentity.sessionId
  ));
  assert.equal(postUpdateChunks.length, 1);
  assert.equal(postUpdateChunks[0].audioTrackId, nextIdentity.audioTrackId);
  assert.equal(postUpdateChunks[0].sequence, 0);
  assert.equal(postUpdateChunks[0].epochId, 1);
  // A replacement identity may nominate a real end-of-media window. The
  // gateway, not this transient browser session, proves contiguous coverage
  // before it promotes the shared map to complete.
  assert.equal(postUpdateChunks[0].finalizeMap, true);
  assert.equal(postUpdateChunks[0].sentenceComplete, true);
});
