export const ACOUSTIC_PROTOCOL_VERSION = 1;
export const ACOUSTIC_MAP_SCHEMA_VERSION = 1;
export const BILINGUAL_ALIGNMENT_SCHEMA_VERSION = 1;
export const ACOUSTIC_SESSION_TTL_SECONDS = 4 * 60 * 60;
export const ACOUSTIC_MAP_LEASE_SECONDS = 15;
export const MIN_AUDIO_CHUNK_SECONDS = 3;
export const MIN_FINAL_AUDIO_CHUNK_SECONDS = 0.5;
export const MAX_AUDIO_CHUNK_SECONDS = 6;
export const MAX_AUDIO_CHUNK_BYTES = 256 * 1024;
export const MAX_PATCH_WORDS = 2_000;
export const MAX_MAP_WORDS = 100_000;
export const MAX_TARGET_TOKENS = 150_000;
export const MAX_COVERAGE_GAP_SECONDS = 0.5;
export const COVERAGE_EDGE_TOLERANCE_SECONDS = 1;
export const SENTENCE_BOUNDARY_STABILITY_SECONDS = 0.75;

const SAFE_IDENTIFIER = /^[\p{L}\p{N}][\p{L}\p{N}._:@/+ -]*$/u;
const LANGUAGE_TAG = /^(?:und|[a-z]{2,3}(?:-[a-z0-9]{2,8})*)$/iu;
const TERMINAL_PUNCTUATION = /[.!?。！？…]["'»”’)]*$/u;

export class AcousticProtocolError extends Error {
  constructor(code, message, status = 400, details) {
    super(message);
    this.name = 'AcousticProtocolError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

function fail(code, message, status = 400, details) {
  throw new AcousticProtocolError(code, message, status, details);
}

function plainObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail('invalid_request', `${label} must be an object.`);
  }
  return value;
}

function finiteNumber(value, label, { min = -Infinity, max = Infinity } = {}) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || number > max) {
    fail('invalid_request', `${label} must be a finite number between ${min} and ${max}.`);
  }
  return number;
}

function integer(value, label, { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = {}) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    fail('invalid_request', `${label} must be an integer between ${min} and ${max}.`);
  }
  return number;
}

function boundedString(value, label, { min = 1, max = 160, pattern = SAFE_IDENTIFIER } = {}) {
  const text = String(value ?? '').normalize('NFC').trim();
  if (text.length < min || text.length > max || (pattern && !pattern.test(text))) {
    fail('invalid_request', `${label} is invalid.`);
  }
  return text;
}

export function normalizeLanguageTag(value, label = 'language') {
  const tag = String(value || 'und').trim().replaceAll('_', '-').toLowerCase();
  if (tag.length > 40 || !LANGUAGE_TAG.test(tag)) fail('invalid_request', `${label} is invalid.`);
  return tag;
}

export function isSha256(value) {
  return /^[a-f0-9]{64}$/u.test(String(value || ''));
}

function requireSha256(value, label) {
  const hash = String(value || '').toLowerCase();
  if (!isSha256(hash)) fail('invalid_request', `${label} must be a lowercase SHA-256 hex digest.`);
  return hash;
}

export function isSessionId(value) {
  return /^[a-f0-9]{8}-[a-f0-9-]{27,56}$/iu.test(String(value || ''));
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
  }
  return value;
}

export function stableStringify(value) {
  return JSON.stringify(stableValue(value));
}

export async function sha256Hex(value) {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  if (!globalThis.crypto?.subtle) throw new Error('Web Crypto is unavailable in this runtime.');
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function durationBucket(durationSeconds) {
  const duration = finiteNumber(durationSeconds, 'identity.durationSeconds', { min: 1, max: 24 * 60 * 60 });
  return Math.max(5, Math.round(duration / 5) * 5);
}

export function normalizeAcousticIdentity(value) {
  const identity = plainObject(value, 'identity');
  const durationSeconds = Math.round(finiteNumber(
    identity.durationSeconds ?? identity.durationBucket,
    'identity.durationSeconds',
    { min: 1, max: 24 * 60 * 60 },
  ) * 1000) / 1000;
  return {
    provider: boundedString(identity.provider, 'identity.provider', { max: 40 }),
    videoId: boundedString(identity.videoId, 'identity.videoId', { max: 160 }),
    audioTrackId: boundedString(identity.audioTrackId, 'identity.audioTrackId', { max: 240 }),
    durationSeconds,
    durationBucket: identity.durationBucket === undefined
      ? durationBucket(durationSeconds)
      : integer(identity.durationBucket, 'identity.durationBucket', { min: 1, max: 24 * 60 * 60 }),
    audioFingerprint: requireSha256(identity.audioFingerprint, 'identity.audioFingerprint'),
    fingerprintVersion: boundedString(identity.fingerprintVersion || 'acoustic-features-v1', 'identity.fingerprintVersion', { max: 80 }),
  };
}

export function normalizeAcousticVersions(value) {
  const versions = plainObject(value, 'versions');
  return {
    pipelineVersion: boundedString(versions.pipelineVersion, 'versions.pipelineVersion', { max: 80 }),
    asrVersion: boundedString(versions.asrVersion, 'versions.asrVersion', { max: 80 }),
    alignerVersion: boundedString(versions.alignerVersion, 'versions.alignerVersion', { max: 80 }),
  };
}

export async function acousticMapIdFor(identityValue, versionsValue, accessValue) {
  const identity = normalizeAcousticIdentity(identityValue);
  const versions = normalizeAcousticVersions(versionsValue);
  const access = normalizeAcousticAccess(accessValue);
  return sha256Hex(stableStringify({
    kind: 'AcousticMap',
    schemaVersion: ACOUSTIC_MAP_SCHEMA_VERSION,
    ...identity,
    ...versions,
    ...(access.scope === 'principal_private' ? { access } : {}),
  }));
}

export function normalizeAcousticAccess(value) {
  if (value === undefined || value === null) {
    return { scope: 'shared_public', principalHash: null };
  }
  const access = plainObject(value, 'access');
  const scope = String(access.scope || '');
  if (scope === 'shared_public') return { scope, principalHash: null };
  if (scope !== 'principal_private') fail('invalid_request', 'access.scope is invalid.');
  return {
    scope,
    principalHash: requireSha256(access.principalHash, 'access.principalHash'),
  };
}

export async function bilingualAlignmentMapIdFor(value) {
  const input = plainObject(value, 'bilingual map identity');
  return sha256Hex(stableStringify({
    kind: 'BilingualAlignmentMap',
    schemaVersion: BILINGUAL_ALIGNMENT_SCHEMA_VERSION,
    acousticMapId: requireSha256(input.acousticMapId, 'acousticMapId'),
    targetLanguage: normalizeLanguageTag(input.targetLanguage, 'targetLanguage'),
    translationModelVersion: boundedString(input.translationModelVersion, 'translationModelVersion', { max: 100 }),
    alignmentModelVersion: boundedString(input.alignmentModelVersion, 'alignmentModelVersion', { max: 100 }),
  }));
}

export async function sessionIdempotencyKeyFor(session) {
  return sha256Hex(stableStringify({
    kind: 'AcousticSession',
    acousticMapId: session.acousticMapId,
    mediaDurationSeconds: session.mediaDurationSeconds,
    clientSessionId: session.clientSessionId,
    activationRunId: session.activationRunId,
    principalHash: session.principalHash || null,
    sourceLanguageHint: session.sourceLanguageHint,
    initialEpochId: session.initialEpochId,
    bilingual: session.bilingual ? {
      targetLanguage: session.bilingual.targetLanguage,
      translationModelVersion: session.bilingual.translationModelVersion || null,
      alignmentModelVersion: session.bilingual.alignmentModelVersion || null,
    } : null,
  }));
}

export async function acousticWindowKeyFor(acousticMapId, clock) {
  const mapId = requireSha256(acousticMapId, 'acousticMapId');
  const start = finiteNumber(clock?.mediaTimeStart, 'clock.mediaTimeStart', { min: 0, max: 24 * 60 * 60 });
  const end = finiteNumber(clock?.mediaTimeEnd, 'clock.mediaTimeEnd', { min: 0, max: 24 * 60 * 60 });
  if (end <= start) fail('invalid_clock', 'clock.mediaTimeEnd must follow mediaTimeStart.');
  return sha256Hex(stableStringify({
    kind: 'AcousticWindow',
    version: 1,
    acousticMapId: mapId,
    mediaTimeStartDecisecond: Math.round(start * 10),
    mediaTimeEndDecisecond: Math.round(end * 10),
  }));
}

export async function validateCreateSessionRequest(value, options = {}) {
  const request = plainObject(value, 'request');
  if (Number(request.protocolVersion) !== ACOUSTIC_PROTOCOL_VERSION) {
    fail('unsupported_protocol', `protocolVersion must be ${ACOUSTIC_PROTOCOL_VERSION}.`, 400);
  }
  const identityInput = plainObject(request.identity, 'identity');
  const mediaDurationSeconds = finiteNumber(
    identityInput.durationSeconds,
    'identity.durationSeconds',
    { min: 1, max: 24 * 60 * 60 },
  );
  const identity = normalizeAcousticIdentity(identityInput);
  const expectedDurationBucket = durationBucket(mediaDurationSeconds);
  if (identity.durationBucket !== expectedDurationBucket) {
    fail(
      'invalid_request',
      'identity.durationBucket does not match identity.durationSeconds.',
      400,
      { expectedDurationBucket },
    );
  }
  let versionHints = null;
  if (request.versions !== undefined && request.versions !== null) {
    const hints = plainObject(request.versions, 'versions');
    versionHints = {};
    for (const name of ['pipelineVersion', 'asrVersion', 'alignerVersion']) {
      if (hints[name] !== undefined && hints[name] !== null) {
        versionHints[name] = boundedString(hints[name], `versions.${name}`, { max: 80 });
      }
    }
    if (!Object.keys(versionHints).length) versionHints = null;
  }
  const versions = options.resolvedVersions
    ? normalizeAcousticVersions(options.resolvedVersions)
    : versionHints || fail('invalid_request', 'versions are required when no server resolution is supplied.');
  const acousticMapId = await acousticMapIdFor(identity, versions);
  const session = {
    protocolVersion: ACOUSTIC_PROTOCOL_VERSION,
    clientSessionId: boundedString(request.clientSessionId, 'clientSessionId', { min: 8, max: 128 }),
    activationRunId: boundedString(request.activationRunId, 'activationRunId', { min: 8, max: 128 }),
    identity,
    mediaDurationSeconds: identity.durationSeconds,
    versions,
    versionHintsMatched: versionHints ? Object.entries(versionHints)
      .every(([name, version]) => versions[name] === version) : null,
    acousticMapId,
    sourceLanguageHint: normalizeLanguageTag(request.sourceLanguageHint || 'und', 'sourceLanguageHint'),
    initialEpochId: integer(request.initialEpochId ?? 0, 'initialEpochId', { min: 0, max: 1_000_000 }),
    bilingual: request.bilingual === undefined || request.bilingual === null
      ? null
      : {
        targetLanguage: normalizeLanguageTag(
          plainObject(request.bilingual, 'bilingual').targetLanguage,
          'bilingual.targetLanguage',
        ),
      },
  };
  if (session.bilingual?.targetLanguage === 'und') {
    fail('invalid_request', 'bilingual.targetLanguage must name a target language.');
  }
  session.idempotencyKey = await sessionIdempotencyKeyFor(session);
  return session;
}

export function hasContiguousMediaCoverage(windowsValue, durationSecondsValue) {
  const durationSeconds = finiteNumber(durationSecondsValue, 'durationSeconds', { min: 1, max: 24 * 60 * 60 });
  const windows = Array.isArray(windowsValue) ? windowsValue.map((window, index) => {
    const start = finiteNumber(window?.mediaTimeStart, `windows[${index}].mediaTimeStart`, { min: 0, max: 24 * 60 * 60 });
    const end = finiteNumber(window?.mediaTimeEnd, `windows[${index}].mediaTimeEnd`, { min: 0, max: 24 * 60 * 60 });
    if (end <= start) fail('invalid_clock', `windows[${index}] has a non-positive media interval.`);
    return { start, end };
  }).sort((left, right) => left.start - right.start || left.end - right.end) : [];
  if (!windows.length || windows[0].start > COVERAGE_EDGE_TOLERANCE_SECONDS) return false;
  let coveredThrough = windows[0].end;
  for (let index = 1; index < windows.length; index += 1) {
    const window = windows[index];
    if (window.start > coveredThrough + MAX_COVERAGE_GAP_SECONDS) return false;
    coveredThrough = Math.max(coveredThrough, window.end);
  }
  return coveredThrough >= durationSeconds - COVERAGE_EDGE_TOLERANCE_SECONDS;
}

export function normalizeSessionContext(value) {
  const context = plainObject(value, 'context');
  return {
    activationRunId: boundedString(context.activationRunId, 'context.activationRunId', { min: 8, max: 128 }),
    videoId: boundedString(context.videoId, 'context.videoId', { max: 160 }),
    audioTrackId: boundedString(context.audioTrackId, 'context.audioTrackId', { max: 240 }),
    epochId: integer(context.epochId, 'context.epochId', { min: 0, max: 1_000_000 }),
  };
}

export function assertCurrentSession(session, context, { allowClosed = false } = {}) {
  if (!session) fail('session_not_found', 'The acoustic session does not exist.', 404);
  const now = Math.floor(Date.now() / 1000);
  if (!allowClosed && session.status !== 'open') {
    fail('stale_session', 'The acoustic session is no longer open.', 409);
  }
  if (!allowClosed && Number(session.expiresAt) <= now) {
    fail('stale_session', 'The acoustic session has expired.', 409);
  }
  if (
    session.activationRunId !== context.activationRunId
    || session.videoId !== context.videoId
    || session.audioTrackId !== context.audioTrackId
    || Number(session.currentEpochId) !== context.epochId
  ) {
    fail('stale_session', 'The request belongs to an obsolete playback session or clock epoch.', 409, {
      expectedEpochId: Number(session.currentEpochId),
    });
  }
}

function decodeBase64(value) {
  const encoded = String(value || '').trim();
  if (!encoded || encoded.length > Math.ceil(MAX_AUDIO_CHUNK_BYTES / 3) * 4 + 8
    || !/^[A-Za-z0-9+/]*={0,2}$/u.test(encoded) || encoded.length % 4 !== 0) {
    fail('invalid_audio', 'audioBase64 is not valid bounded base64 audio.');
  }
  try {
    const binary = atob(encoded);
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    if (!bytes.length || bytes.byteLength > MAX_AUDIO_CHUNK_BYTES) {
      fail('invalid_audio', `Audio chunks must be at most ${MAX_AUDIO_CHUNK_BYTES} bytes.`);
    }
    return bytes;
  } catch {
    fail('invalid_audio', 'audioBase64 could not be decoded.');
  }
}

function ascii(bytes, start, length) {
  return String.fromCharCode(...bytes.subarray(start, start + length));
}

export function inspectWav(bytes) {
  if (bytes.byteLength < 44 || ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 4) !== 'WAVE') {
    fail('invalid_audio', 'The WAV payload has an invalid RIFF/WAVE header.');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 12;
  let format;
  let dataBytes;
  while (offset + 8 <= bytes.byteLength) {
    const name = ascii(bytes, offset, 4);
    const length = view.getUint32(offset + 4, true);
    const bodyOffset = offset + 8;
    if (bodyOffset + length > bytes.byteLength) fail('invalid_audio', 'The WAV payload is truncated.');
    if (name === 'fmt ' && length >= 16) {
      format = {
        audioFormat: view.getUint16(bodyOffset, true),
        channels: view.getUint16(bodyOffset + 2, true),
        sampleRate: view.getUint32(bodyOffset + 4, true),
        bitsPerSample: view.getUint16(bodyOffset + 14, true),
      };
    } else if (name === 'data') {
      dataBytes = length;
    }
    offset = bodyOffset + length + (length % 2);
  }
  if (!format || dataBytes === undefined || format.audioFormat !== 1 || format.bitsPerSample !== 16) {
    fail('invalid_audio', 'WAV chunks must contain 16-bit PCM audio.');
  }
  return {
    ...format,
    durationSeconds: dataBytes / (format.sampleRate * format.channels * 2),
  };
}

function normalizeChunkMetadata(value, bytes, contentType) {
  const input = plainObject(value, 'audio chunk');
  if (Number(input.protocolVersion) !== ACOUSTIC_PROTOCOL_VERSION) {
    fail('unsupported_protocol', `protocolVersion must be ${ACOUSTIC_PROTOCOL_VERSION}.`);
  }
  const context = normalizeSessionContext(input.context);
  const sequence = integer(input.sequence, 'sequence', { min: 0, max: 1_000_000 });
  const encoding = String(input.encoding || (contentType.includes('wav') ? 'wav' : 'linear16')).toLowerCase();
  if (!['linear16', 'wav'].includes(encoding)) fail('invalid_audio', 'encoding must be linear16 or wav.');
  const boundaryReason = input.boundaryReason === undefined || input.boundaryReason === null || input.boundaryReason === ''
    ? null
    : String(input.boundaryReason);
  if (boundaryReason !== null && boundaryReason !== 'epoch-boundary') {
    fail('invalid_request', 'boundaryReason must be epoch-boundary when supplied.');
  }
  if (boundaryReason && input.finalizeMap) {
    fail('invalid_request', 'An epoch-boundary chunk cannot finalize the map.');
  }

  let sampleRate = integer(input.sampleRate ?? 16000, 'sampleRate', { min: 8000, max: 48000 });
  let channels = integer(input.channels ?? 1, 'channels', { min: 1, max: 2 });
  let durationSeconds;
  if (encoding === 'wav') {
    const wav = inspectWav(bytes);
    sampleRate = wav.sampleRate;
    channels = wav.channels;
    durationSeconds = wav.durationSeconds;
  } else {
    if (bytes.byteLength % (channels * 2) !== 0) fail('invalid_audio', 'The linear16 payload contains a partial sample.');
    durationSeconds = bytes.byteLength / (sampleRate * channels * 2);
  }
  if (sampleRate !== 16000 || channels !== 1) {
    fail('invalid_audio', 'Audio chunks must be resampled to 16 kHz mono PCM before upload.');
  }
  const minimumDuration = (input.finalizeMap || boundaryReason === 'epoch-boundary')
    ? MIN_FINAL_AUDIO_CHUNK_SECONDS
    : MIN_AUDIO_CHUNK_SECONDS;
  if (durationSeconds < minimumDuration - 0.01 || durationSeconds > MAX_AUDIO_CHUNK_SECONDS + 0.01) {
    fail(
      'invalid_audio',
      `Audio chunks must be ${minimumDuration}–${MAX_AUDIO_CHUNK_SECONDS} seconds long.`,
    );
  }

  const clockValue = plainObject(input.clock, 'clock');
  const clock = {
    sampleStart: integer(clockValue.sampleStart, 'clock.sampleStart', { min: 0 }),
    mediaTimeStart: finiteNumber(clockValue.mediaTimeStart, 'clock.mediaTimeStart', { min: 0, max: 24 * 60 * 60 }),
    mediaTimeEnd: finiteNumber(clockValue.mediaTimeEnd, 'clock.mediaTimeEnd', { min: 0, max: 24 * 60 * 60 }),
    playbackRate: finiteNumber(clockValue.playbackRate, 'clock.playbackRate', { min: 0.25, max: 4 }),
  };
  if (clock.mediaTimeEnd <= clock.mediaTimeStart) fail('invalid_clock', 'clock.mediaTimeEnd must follow mediaTimeStart.');
  const expectedMediaDuration = durationSeconds * clock.playbackRate;
  const actualMediaDuration = clock.mediaTimeEnd - clock.mediaTimeStart;
  if (Math.abs(expectedMediaDuration - actualMediaDuration) > Math.max(0.25, expectedMediaDuration * 0.15)) {
    fail('invalid_clock', 'The audio window crosses a clock discontinuity; start a new epoch.', 409);
  }
  const sampleEnd = clock.sampleStart + Math.round(durationSeconds * sampleRate);
  if (input.sampleEnd !== undefined && integer(input.sampleEnd, 'sampleEnd', { min: 1 }) !== sampleEnd) {
    fail('invalid_audio', 'sampleEnd does not match the decoded audio length.');
  }
  if (input.durationSeconds !== undefined
    && Math.abs(finiteNumber(input.durationSeconds, 'durationSeconds', { min: 0 }) - durationSeconds) > 0.02) {
    fail('invalid_audio', 'durationSeconds does not match the decoded audio length.');
  }
  clock.sampleEnd = sampleEnd;

  return {
    protocolVersion: ACOUSTIC_PROTOCOL_VERSION,
    context,
    sequence,
    encoding,
    sampleRate,
    channels,
    durationSeconds,
    clock,
    audio: bytes,
    sourceLanguageHint: normalizeLanguageTag(input.sourceLanguageHint || 'und', 'sourceLanguageHint'),
    sentenceComplete: Boolean(input.sentenceComplete),
    finalizeMap: Boolean(input.finalizeMap),
    boundaryReason,
  };
}

function metadataFromHeaders(headers) {
  let context;
  try {
    context = JSON.parse(headers.get('x-ecouter-session-context') || 'null');
  } catch {
    fail('invalid_request', 'x-ecouter-session-context must be JSON.');
  }
  return {
    protocolVersion: headers.get('x-ecouter-protocol-version'),
    context,
    sequence: headers.get('x-ecouter-chunk-sequence'),
    encoding: headers.get('x-ecouter-audio-encoding'),
    sampleRate: headers.get('x-ecouter-sample-rate'),
    channels: headers.get('x-ecouter-channels'),
    sourceLanguageHint: headers.get('x-ecouter-language-hint') || 'und',
    sentenceComplete: headers.get('x-ecouter-sentence-complete') === 'true',
    finalizeMap: headers.get('x-ecouter-finalize-map') === 'true',
    boundaryReason: headers.get('x-ecouter-boundary-reason') || null,
    clock: {
      sampleStart: headers.get('x-ecouter-sample-start'),
      mediaTimeStart: headers.get('x-ecouter-media-time-start'),
      mediaTimeEnd: headers.get('x-ecouter-media-time-end'),
      playbackRate: headers.get('x-ecouter-playback-rate'),
    },
  };
}

async function readRequestBytes(request, maxBytes) {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    fail('invalid_audio', `The audio request exceeds ${maxBytes} bytes.`, 413);
  }
  const reader = request.body?.getReader();
  const chunks = [];
  let total = 0;
  if (reader) {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        fail('invalid_audio', `The audio request exceeds ${maxBytes} bytes.`, 413);
      }
      chunks.push(value);
    }
  }
  const output = new Uint8Array(total);
  let offset = 0;
  chunks.forEach((chunk) => {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  });
  return output;
}

export async function parseAudioChunkRequest(request) {
  const contentType = String(request.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('application/json')) {
    const maximumJsonBytes = Math.floor(MAX_AUDIO_CHUNK_BYTES * 1.45 + 8192);
    const bytes = await readRequestBytes(request, maximumJsonBytes);
    const text = new TextDecoder().decode(bytes);
    let value;
    try {
      value = JSON.parse(text);
    } catch {
      fail('invalid_request', 'The request body is not valid JSON.');
    }
    const normalizedValue = {
      ...value,
      context: value.context || {
        activationRunId: value.activationRunId,
        videoId: value.videoId,
        audioTrackId: value.audioTrackId,
        epochId: value.epochId,
      },
      clock: value.clock || {
        sampleStart: value.sampleStart,
        mediaTimeStart: value.mediaTimeStart,
        mediaTimeEnd: value.mediaTimeEnd,
        playbackRate: value.playbackRate,
      },
    };
    const audioBytes = decodeBase64(normalizedValue.audioBase64);
    return normalizeChunkMetadata(
      normalizedValue,
      audioBytes,
      normalizedValue.encoding === 'wav' ? 'audio/wav' : 'application/octet-stream',
    );
  }
  if (!contentType.includes('audio/wav') && !contentType.includes('audio/l16') && !contentType.includes('application/octet-stream')) {
    fail('unsupported_media_type', 'Use application/json, audio/wav, audio/L16, or application/octet-stream.', 415);
  }
  const bytes = await readRequestBytes(request, MAX_AUDIO_CHUNK_BYTES);
  if (!bytes.length || bytes.byteLength > MAX_AUDIO_CHUNK_BYTES) {
    fail('invalid_audio', `Audio chunks must contain at most ${MAX_AUDIO_CHUNK_BYTES} bytes.`, 413);
  }
  return normalizeChunkMetadata(metadataFromHeaders(request.headers), bytes, contentType);
}

function normalizeConfidence(value, label = 'confidence') {
  return finiteNumber(value, label, { min: 0, max: 1 });
}

function normalizeWord(value, index, { requireProvenance = true } = {}) {
  const word = plainObject(value, `words[${index}]`);
  const start = finiteNumber(word.start, `words[${index}].start`, { min: 0, max: 24 * 60 * 60 });
  const end = finiteNumber(word.end, `words[${index}].end`, { min: 0, max: 24 * 60 * 60 });
  if (end <= start) fail('invalid_map', `words[${index}] has a non-positive interval.`);
  const provenance = Array.isArray(word.provenance)
    ? word.provenance.map((item, provenanceIndex) => boundedString(item, `words[${index}].provenance[${provenanceIndex}]`, { max: 80 }))
    : [];
  if (requireProvenance && !provenance.length) fail('invalid_map', `words[${index}] must declare provenance.`);
  if (provenance.length > 8) fail('invalid_map', `words[${index}] has too many provenance values.`);
  return {
    id: boundedString(word.id, `words[${index}].id`, { max: 100 }),
    text: boundedString(word.text, `words[${index}].text`, { max: 300, pattern: null }),
    start,
    end,
    confidence: normalizeConfidence(word.confidence, `words[${index}].confidence`),
    provenance,
  };
}

export function validateMapPatch(value) {
  const patch = plainObject(value, 'map patch');
  if (Number(patch.schemaVersion) !== 1 || Number(patch.protocolVersion) !== ACOUSTIC_PROTOCOL_VERSION) {
    fail('invalid_patch', 'The map patch schema or protocol version is unsupported.');
  }
  const quality = String(patch.quality || 'estimated');
  if (!['provisional', 'estimated', 'verified'].includes(quality)) fail('invalid_patch', 'The patch quality is invalid.');
  const words = Array.isArray(patch.words)
    ? patch.words.map((word, index) => normalizeWord(word, index))
    : fail('invalid_patch', 'patch.words must be an array.');
  if (words.length > MAX_PATCH_WORDS) fail('invalid_patch', `A patch may contain at most ${MAX_PATCH_WORDS} words.`);
  for (let index = 1; index < words.length; index += 1) {
    if (words[index].start < words[index - 1].start) fail('invalid_patch', 'Patch word timestamps must be monotonic.');
  }
  const sourceWindowValue = plainObject(patch.sourceWindow, 'patch.sourceWindow');
  const sourceWindow = {
    mediaTimeStart: finiteNumber(
      sourceWindowValue.mediaTimeStart,
      'patch.sourceWindow.mediaTimeStart',
      { min: 0, max: 24 * 60 * 60 },
    ),
    mediaTimeEnd: finiteNumber(
      sourceWindowValue.mediaTimeEnd,
      'patch.sourceWindow.mediaTimeEnd',
      { min: 0, max: 24 * 60 * 60 },
    ),
  };
  if (sourceWindow.mediaTimeEnd <= sourceWindow.mediaTimeStart) {
    fail('invalid_patch', 'The patch source window must have a positive duration.');
  }
  if (words.some((word) => word.start < sourceWindow.mediaTimeStart - 0.05
    || word.end > sourceWindow.mediaTimeEnd + 0.05)) {
    fail('invalid_patch', 'A patch word falls outside its immutable source window.');
  }
  const wordIds = new Set(words.map((word) => word.id));
  let sentenceBoundaryWordIds = Array.isArray(patch.sentenceBoundaryWordIds)
    ? patch.sentenceBoundaryWordIds.map((id, index) => boundedString(
      id,
      `patch.sentenceBoundaryWordIds[${index}]`,
      { max: 100 },
    ))
    : [];
  if (!sentenceBoundaryWordIds.length && patch.sentenceComplete && words.length) {
    // Backwards-compatible hydration for schema-v1 patches written before the
    // boundary-id field was introduced.
    sentenceBoundaryWordIds = [words.at(-1).id];
  }
  sentenceBoundaryWordIds = [...new Set(sentenceBoundaryWordIds)];
  if (sentenceBoundaryWordIds.some((id) => !wordIds.has(id))) {
    fail('invalid_patch', 'A sentence boundary references a word outside this patch.');
  }
  if (!patch.sentenceComplete && sentenceBoundaryWordIds.length) {
    fail('invalid_patch', 'sentenceComplete must be true when sentence boundaries are declared.');
  }
  return {
    schemaVersion: 1,
    protocolVersion: ACOUSTIC_PROTOCOL_VERSION,
    acousticMapId: requireSha256(patch.acousticMapId, 'patch.acousticMapId'),
    operation: words.length ? 'upsert_words' : 'no_speech',
    epochId: integer(patch.epochId, 'patch.epochId', { min: 0, max: 1_000_000 }),
    chunkSequence: integer(patch.chunkSequence, 'patch.chunkSequence', { min: 0, max: 1_000_000 }),
    chunkFingerprint: requireSha256(patch.chunkFingerprint, 'patch.chunkFingerprint'),
    sourceWindow,
    sourceLanguage: normalizeLanguageTag(patch.sourceLanguage || 'und', 'patch.sourceLanguage'),
    languageConfidence: normalizeConfidence(patch.languageConfidence ?? 0, 'patch.languageConfidence'),
    quality,
    words,
    sentenceComplete: sentenceBoundaryWordIds.length > 0,
    sentenceBoundaryWordIds,
    complete: Boolean(patch.complete),
    providers: {
      asr: boundedString(patch.providers?.asr, 'patch.providers.asr', { max: 100 }),
      aligner: boundedString(patch.providers?.aligner || 'unavailable', 'patch.providers.aligner', { max: 100 }),
    },
    warnings: Array.isArray(patch.warnings)
      ? patch.warnings.slice(0, 10).map((warning, index) => boundedString(warning, `patch.warnings[${index}]`, { max: 200, pattern: null }))
      : [],
  };
}

export function hydrateMapPatch(patch, revision) {
  const normalized = validateMapPatch(patch);
  const currentRevision = integer(revision, 'revision', { min: 1 });
  return {
    ...normalized,
    revision: currentRevision,
    previousRevision: currentRevision - 1,
  };
}

export function validateAcousticMap(value) {
  const map = plainObject(value, 'AcousticMap');
  if (Number(map.schemaVersion) !== ACOUSTIC_MAP_SCHEMA_VERSION) fail('invalid_map', 'Unsupported AcousticMap schemaVersion.');
  const identity = normalizeAcousticIdentity(map.identity);
  const access = normalizeAcousticAccess(map.access);
  const versions = normalizeAcousticVersions({
    pipelineVersion: map.pipelineVersion,
    asrVersion: map.versions?.asrVersion,
    alignerVersion: map.versions?.alignerVersion,
  });
  const words = Array.isArray(map.words) ? map.words.map((word, index) => normalizeWord(word, index)) : [];
  if (words.length > MAX_MAP_WORDS) fail('invalid_map', `An AcousticMap may contain at most ${MAX_MAP_WORDS} words.`);
  const wordIds = new Set();
  words.forEach((word, index) => {
    if (wordIds.has(word.id)) fail('invalid_map', `Duplicate source word id ${word.id}.`);
    wordIds.add(word.id);
    if (index && word.start < words[index - 1].start) fail('invalid_map', 'Source word timestamps must be monotonic.');
    if (index && word.start < words[index - 1].end - 0.75) fail('invalid_map', 'Source word timestamps overlap implausibly.');
  });
  const paragraphs = Array.isArray(map.paragraphs) ? map.paragraphs.map((paragraph, index) => {
    const item = plainObject(paragraph, `paragraphs[${index}]`);
    const wordStart = integer(item.wordStart, `paragraphs[${index}].wordStart`, { min: 0, max: words.length });
    const wordEnd = integer(item.wordEnd, `paragraphs[${index}].wordEnd`, { min: 0, max: words.length });
    if (wordEnd <= wordStart) fail('invalid_map', `paragraphs[${index}] has an empty word range.`);
    return {
      id: boundedString(item.id, `paragraphs[${index}].id`, { max: 100 }),
      wordStart,
      wordEnd,
      complete: Boolean(item.complete),
    };
  }) : [];
  const status = String(map.status || 'provisional');
  if (!['provisional', 'estimated', 'verified'].includes(status)) fail('invalid_map', 'AcousticMap.status is invalid.');
  if (status === 'verified' && words.some((word) => !word.provenance.includes(versions.alignerVersion))) {
    fail('invalid_map', 'A verified AcousticMap contains a word without aligner provenance.');
  }
  if (map.complete && (status !== 'verified' || !words.length)) {
    fail('invalid_map', 'A complete AcousticMap must contain only forced-aligner-verified words.');
  }
  return {
    schemaVersion: ACOUSTIC_MAP_SCHEMA_VERSION,
    pipelineVersion: versions.pipelineVersion,
    id: requireSha256(map.id, 'AcousticMap.id'),
    identity,
    access,
    versions: { asrVersion: versions.asrVersion, alignerVersion: versions.alignerVersion },
    sourceLanguage: normalizeLanguageTag(map.sourceLanguage || 'und', 'sourceLanguage'),
    languageConfidence: normalizeConfidence(map.languageConfidence ?? 0, 'languageConfidence'),
    status,
    revision: integer(map.revision, 'revision', { min: 1 }),
    complete: Boolean(map.complete),
    words,
    paragraphs,
  };
}

export async function assertAcousticMapIdentity(map) {
  const normalized = validateAcousticMap(map);
  const expected = await acousticMapIdFor(normalized.identity, {
    pipelineVersion: normalized.pipelineVersion,
    ...normalized.versions,
  }, normalized.access);
  if (normalized.id !== expected) fail('identity_mismatch', 'AcousticMap.id does not match its fingerprinted identity.', 409);
  return normalized;
}

export function validateBilingualAlignmentMap(value, acousticMap) {
  const map = plainObject(value, 'BilingualAlignmentMap');
  if (Number(map.schemaVersion) !== BILINGUAL_ALIGNMENT_SCHEMA_VERSION) {
    fail('invalid_map', 'Unsupported BilingualAlignmentMap schemaVersion.');
  }
  const targetTokens = Array.isArray(map.targetTokens) ? map.targetTokens.map((token, index) => ({
    id: boundedString(token?.id, `targetTokens[${index}].id`, { max: 100 }),
    text: boundedString(token?.text, `targetTokens[${index}].text`, { max: 300, pattern: null }),
  })) : fail('invalid_map', 'targetTokens must be an array.');
  if (targetTokens.length > MAX_TARGET_TOKENS) fail('invalid_map', `Too many target tokens.`);
  const targetIds = new Set(targetTokens.map((token) => token.id));
  if (targetIds.size !== targetTokens.length) fail('invalid_map', 'Target token ids must be unique.');
  const sourceIds = acousticMap ? new Set(acousticMap.words.map((word) => word.id)) : null;
  const links = Array.isArray(map.links) ? map.links.map((link, index) => {
    const item = plainObject(link, `links[${index}]`);
    const source = Array.isArray(item.source)
      ? item.source.map((id, itemIndex) => boundedString(id, `links[${index}].source[${itemIndex}]`, { max: 100 }))
      : [];
    const target = Array.isArray(item.target)
      ? item.target.map((id, itemIndex) => boundedString(id, `links[${index}].target[${itemIndex}]`, { max: 100 }))
      : [];
    if (!source.length || !target.length) fail('invalid_map', `links[${index}] must be many-to-many, not empty.`);
    if (sourceIds && source.some((id) => !sourceIds.has(id))) fail('invalid_map', `links[${index}] references an unknown source word.`);
    if (target.some((id) => !targetIds.has(id))) fail('invalid_map', `links[${index}] references an unknown target token.`);
    return { source: [...new Set(source)], target: [...new Set(target)], confidence: normalizeConfidence(item.confidence, `links[${index}].confidence`) };
  }) : fail('invalid_map', 'links must be an array.');
  return {
    schemaVersion: BILINGUAL_ALIGNMENT_SCHEMA_VERSION,
    id: requireSha256(map.id, 'BilingualAlignmentMap.id'),
    acousticMapId: requireSha256(map.acousticMapId, 'BilingualAlignmentMap.acousticMapId'),
    targetLanguage: normalizeLanguageTag(map.targetLanguage, 'targetLanguage'),
    translationModelVersion: boundedString(map.translationModelVersion, 'translationModelVersion', { max: 100 }),
    alignmentModelVersion: boundedString(map.alignmentModelVersion, 'alignmentModelVersion', { max: 100 }),
    revision: integer(map.revision ?? 1, 'revision', { min: 1 }),
    complete: Boolean(map.complete),
    targetTokens,
    links,
  };
}

export async function assertBilingualMapIdentity(map, acousticMap) {
  const normalized = validateBilingualAlignmentMap(map, acousticMap);
  const expected = await bilingualAlignmentMapIdFor(normalized);
  if (normalized.id !== expected) fail('identity_mismatch', 'BilingualAlignmentMap.id does not match its versioned identity.', 409);
  if (acousticMap && normalized.acousticMapId !== acousticMap.id) {
    fail('identity_mismatch', 'BilingualAlignmentMap references the wrong AcousticMap.', 409);
  }
  return normalized;
}

function mediaTime(clock, chunkDuration, offset) {
  const scale = (clock.mediaTimeEnd - clock.mediaTimeStart) / chunkDuration;
  return clock.mediaTimeStart + (offset * scale);
}

function comparableToken(value) {
  return String(value || '')
    .normalize('NFKC')
    .toLocaleLowerCase()
    .replaceAll(/[\p{P}\p{S}\s]+/gu, '');
}

function lexicalSimilarity(leftValue, rightValue) {
  const left = comparableToken(leftValue);
  const right = comparableToken(rightValue);
  if (!left || !right) return 0;
  if (left === right) return 1;
  if (left.length < 4 || right.length < 4) return 0;
  const leftPairs = new Map();
  for (let index = 0; index < left.length - 1; index += 1) {
    const pair = left.slice(index, index + 2);
    leftPairs.set(pair, (leftPairs.get(pair) || 0) + 1);
  }
  let matches = 0;
  for (let index = 0; index < right.length - 1; index += 1) {
    const pair = right.slice(index, index + 2);
    const available = leftPairs.get(pair) || 0;
    if (available) {
      matches += 1;
      leftPairs.set(pair, available - 1);
    }
  }
  return (2 * matches) / ((left.length - 1) + (right.length - 1));
}

function temporalOverlapRatio(left, right) {
  const overlap = Math.max(0, Math.min(left.end, right.end) - Math.max(left.start, right.start));
  return overlap / Math.max(0.001, Math.min(left.end - left.start, right.end - right.start));
}

function wordAuthority(word) {
  const aligned = word.provenance.some((source) => source.includes('aligner')) ? 2 : 1;
  return (aligned * 10) + word.confidence;
}

function reconcileOverlappingWords(existingWords, patchWords) {
  const accepted = existingWords.map((word) => ({ ...word, provenance: [...word.provenance] }));
  const reserved = new Set();
  const canonicalPatchWords = [];
  for (const incoming of patchWords) {
    const sameIdIndex = accepted.findIndex((word) => word.id === incoming.id);
    let matchIndex = sameIdIndex;
    if (matchIndex < 0) {
      let bestScore = 0;
      accepted.forEach((candidate, index) => {
        if (reserved.has(index)) return;
        const lexical = lexicalSimilarity(candidate.text, incoming.text);
        const temporal = temporalOverlapRatio(candidate, incoming);
        if (lexical < 0.88 || temporal < 0.45) return;
        const score = (lexical * 0.6) + (temporal * 0.4);
        if (score > bestScore) {
          bestScore = score;
          matchIndex = index;
        }
      });
    }
    if (matchIndex < 0) {
      accepted.push({ ...incoming, provenance: [...incoming.provenance] });
      canonicalPatchWords.push({ ...incoming, provenance: [...incoming.provenance] });
      reserved.add(accepted.length - 1);
      continue;
    }
    reserved.add(matchIndex);
    const current = accepted[matchIndex];
    const winner = wordAuthority(incoming) > wordAuthority(current) ? incoming : current;
    const canonical = {
      ...winner,
      id: current.id,
      provenance: [...new Set([...current.provenance, ...incoming.provenance])],
    };
    accepted[matchIndex] = canonical;
    canonicalPatchWords.push(canonical);
  }
  return { accepted, canonicalPatchWords };
}

export function deduplicatePatchAgainstAcousticMap(existingValue, patchValue) {
  if (!existingValue) return validateMapPatch(patchValue);
  const existing = validateAcousticMap(existingValue);
  const patch = validateMapPatch(patchValue);
  if (existing.id !== patch.acousticMapId) {
    fail('identity_mismatch', 'Cannot reconcile a patch against another AcousticMap.', 409);
  }
  const { canonicalPatchWords } = reconcileOverlappingWords(existing.words, patch.words);
  const canonicalIdByIncomingId = new Map(
    patch.words.map((word, index) => [word.id, canonicalPatchWords[index]?.id || word.id]),
  );
  return {
    ...patch,
    words: canonicalPatchWords,
    sentenceBoundaryWordIds: patch.sentenceBoundaryWordIds
      .map((id) => canonicalIdByIncomingId.get(id) || id),
  };
}

function alignmentAgreesWithAsr(asrWords, alignedWords) {
  if (!asrWords.length || alignedWords.length !== asrWords.length) return false;
  for (let index = 0; index < asrWords.length; index += 1) {
    const asrText = comparableToken(asrWords[index]?.text);
    const alignedText = comparableToken(alignedWords[index]?.text);
    if (!asrText || !alignedText || asrText !== alignedText) return false;
  }
  return true;
}

export function createAsrMapPatch({ session, chunk, windowKey, chunkFingerprint, asr, alignment, warning }) {
  const alignedWords = alignment?.words?.length ? alignment.words : null;
  const coverage = alignedWords && asr.words.length
    ? Math.min(1, alignedWords.length / asr.words.length)
    : 0;
  const verified = Boolean(
    alignedWords
    && coverage === 1
    && alignmentAgreesWithAsr(asr.words, alignedWords)
    && alignment.providerVersion === session.alignerVersion
  );
  const sourceWords = verified ? alignedWords : asr.words;
  const wordIdPrefix = windowKey
    ? `w:${requireSha256(windowKey, 'windowKey')}`
    : `e${chunk.context.epochId}:c${chunk.sequence}`;
  const words = sourceWords.map((word, index) => ({
    id: `${wordIdPrefix}:${index}`,
    // The aligner owns timing, but ASR owns lexical display (including terminal
    // punctuation that aligners commonly strip during normalization).
    text: String((verified ? asr.words[index]?.text : word.text) || word.text || '').normalize('NFC').trim(),
    start: mediaTime(chunk.clock, chunk.durationSeconds, Number(word.start)),
    end: mediaTime(chunk.clock, chunk.durationSeconds, Number(word.end)),
    confidence: Number.isFinite(Number(word.confidence))
      ? Number(word.confidence)
      : (Number.isFinite(Number(asr.words[index]?.confidence)) ? Number(asr.words[index].confidence) : 0),
    provenance: verified
      ? [asr.providerVersion, alignment.providerVersion]
      : [asr.providerVersion],
  })).filter((word) => word.text && word.end > word.start);
  const finalAsrResult = asr.final !== false;
  const mediaDurationSeconds = Number(session.mediaDurationSeconds || session.durationSeconds || session.durationBucket);
  const nearMediaEnd = chunk.clock.mediaTimeEnd
    >= Math.max(0, mediaDurationSeconds - COVERAGE_EDGE_TOLERANCE_SECONDS);
  const genuineMediaEnd = Boolean(chunk.finalizeMap && nearMediaEnd);
  const utteranceBoundaries = (asr.utteranceBoundaries || [])
    .map((offset) => mediaTime(chunk.clock, chunk.durationSeconds, Number(offset)))
    .filter(Number.isFinite);
  const sentenceBoundaryWordIds = words.filter((word, index) => {
    const boundaryText = asr.words[index]?.text || word.text;
    if (!TERMINAL_PUNCTUATION.test(boundaryText) || !finalAsrResult) return false;
    const boundaryHasFollowingAudio = word.end
      <= chunk.clock.mediaTimeEnd - SENTENCE_BOUNDARY_STABILITY_SECONDS;
    const utteranceBoundaryConfirmed = utteranceBoundaries.some(
      (boundary) => Math.abs(boundary - word.end) <= 0.5,
    );
    const speechFinalConfirmed = asr.speechFinal === true && index === words.length - 1;
    return boundaryHasFollowingAudio || utteranceBoundaryConfirmed || speechFinalConfirmed || genuineMediaEnd;
  }).map((word) => word.id);
  const sentenceComplete = sentenceBoundaryWordIds.length > 0;
  const complete = Boolean(
    chunk.finalizeMap
    && finalAsrResult
    && nearMediaEnd
    && verified
    && words.length,
  );
  const warnings = [
    warning,
    chunk.finalizeMap && !nearMediaEnd ? 'finalize_map:not_at_media_end' : null,
    chunk.finalizeMap && nearMediaEnd && (!verified || !words.length)
      ? 'finalize_map:verified_words_required'
      : null,
    words.some((word) => TERMINAL_PUNCTUATION.test(word.text)
      && !sentenceBoundaryWordIds.includes(word.id)) ? 'sentence_boundary:awaiting_overlap' : null,
  ].filter(Boolean);
  return validateMapPatch({
    schemaVersion: 1,
    protocolVersion: ACOUSTIC_PROTOCOL_VERSION,
    acousticMapId: session.acousticMapId,
    epochId: chunk.context.epochId,
    chunkSequence: chunk.sequence,
    chunkFingerprint,
    sourceWindow: {
      mediaTimeStart: chunk.clock.mediaTimeStart,
      mediaTimeEnd: chunk.clock.mediaTimeEnd,
    },
    sourceLanguage: asr.language && asr.language !== 'und'
      ? asr.language
      : session.sourceLanguageHint || 'und',
    languageConfidence: asr.languageConfidence ?? 0,
    quality: verified ? 'verified' : 'estimated',
    words,
    sentenceComplete,
    sentenceBoundaryWordIds,
    complete,
    providers: {
      asr: asr.providerVersion,
      aligner: alignment?.providerVersion || 'unavailable',
    },
    warnings,
  });
}

export function applyPatchToAcousticMap(existingValue, patchValue, session, revision) {
  const previous = existingValue ? validateAcousticMap(existingValue) : null;
  const reconciled = previous
    ? deduplicatePatchAgainstAcousticMap(previous, patchValue)
    : validateMapPatch(patchValue);
  const patch = hydrateMapPatch(reconciled, revision);
  if (previous && previous.id !== session.acousticMapId) fail('identity_mismatch', 'Cannot apply a patch to another AcousticMap.', 409);
  if (previous && patch.revision <= previous.revision) return previous;

  const previousBoundaryWordIds = previous?.paragraphs
    .filter((paragraph) => paragraph.complete)
    .map((paragraph) => previous.words[paragraph.wordEnd - 1]?.id)
    .filter(Boolean) || [];
  const byId = new Map((previous?.words || []).map((word) => [word.id, word]));
  patch.words.forEach((word) => byId.set(word.id, word));
  const words = [...byId.values()].sort((left, right) => left.start - right.start || left.end - right.end || left.id.localeCompare(right.id));
  const wordIndex = new Map(words.map((word, index) => [word.id, index]));
  const boundaryIndices = [...new Set([
    ...previousBoundaryWordIds,
    ...patch.sentenceBoundaryWordIds,
  ].map((id) => wordIndex.get(id)).filter(Number.isInteger))].sort((left, right) => left - right);
  const paragraphs = [];
  let paragraphStart = 0;
  for (const boundaryIndex of boundaryIndices) {
    if (boundaryIndex < paragraphStart) continue;
    const boundaryWord = words[boundaryIndex];
    paragraphs.push({
      id: `p:${boundaryWord.id}`,
      wordStart: paragraphStart,
      wordEnd: boundaryIndex + 1,
      complete: true,
    });
    paragraphStart = boundaryIndex + 1;
  }
  const everyWordVerified = words.length > 0
    && words.every((word) => word.provenance.includes(session.alignerVersion));
  return validateAcousticMap({
    schemaVersion: ACOUSTIC_MAP_SCHEMA_VERSION,
    pipelineVersion: session.pipelineVersion,
    id: session.acousticMapId,
    identity: {
      provider: session.provider,
      videoId: session.videoId,
      audioTrackId: session.audioTrackId,
      durationSeconds: session.mediaDurationSeconds,
      durationBucket: session.durationBucket,
      audioFingerprint: session.audioFingerprint,
      fingerprintVersion: session.fingerprintVersion,
    },
    access: {
      scope: session.accessScope || 'shared_public',
      principalHash: session.accessScope === 'principal_private' ? session.principalHash : null,
    },
    versions: {
      asrVersion: session.asrVersion,
      alignerVersion: session.alignerVersion,
    },
    sourceLanguage: patch.sourceLanguage !== 'und' ? patch.sourceLanguage : previous?.sourceLanguage || 'und',
    languageConfidence: Math.max(previous?.languageConfidence || 0, patch.languageConfidence),
    status: everyWordVerified ? 'verified' : (words.length ? 'estimated' : 'provisional'),
    revision: patch.revision,
    complete: Boolean((previous?.complete || patch.complete) && everyWordVerified && words.length),
    words,
    paragraphs,
  });
}

export function acousticMapObjectKey(id, revision = 'latest') {
  const mapId = requireSha256(id, 'AcousticMap id');
  const suffix = revision === 'latest' ? 'latest' : integer(revision, 'revision', { min: 1 });
  return `acoustic/v${ACOUSTIC_MAP_SCHEMA_VERSION}/${mapId}/${suffix}.json`;
}

export function bilingualMapObjectKey(id, revision = 'latest') {
  const mapId = requireSha256(id, 'BilingualAlignmentMap id');
  const suffix = revision === 'latest' ? 'latest' : integer(revision, 'revision', { min: 1 });
  return `bilingual/v${BILINGUAL_ALIGNMENT_SCHEMA_VERSION}/${mapId}/${suffix}.json`;
}
