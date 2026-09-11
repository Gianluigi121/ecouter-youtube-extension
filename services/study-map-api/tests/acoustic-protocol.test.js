import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import test from 'node:test';

import {
  AcousticProtocolError,
  acousticMapIdFor,
  applyPatchToAcousticMap,
  assertCurrentSession,
  bilingualAlignmentMapIdFor,
  createAsrMapPatch,
  parseAudioChunkRequest,
  validateCreateSessionRequest,
  validateMapPatch,
} from '../src/acoustic-protocol.js';

globalThis.crypto ||= webcrypto;

const HASH = 'a'.repeat(64);

function sessionRequest() {
  return {
    protocolVersion: 1,
    clientSessionId: 'client-session-0001',
    activationRunId: 'activation-run-0001',
    identity: {
      provider: 'youtube',
      videoId: 'YLXE3rdYM8E',
      audioTrackId: 'original:fr',
      durationSeconds: 601.4,
      audioFingerprint: HASH,
      fingerprintVersion: 'acoustic-features-v1',
    },
    versions: {
      pipelineVersion: 'acoustic-v1',
      asrVersion: 'deepgram-nova-3',
      alignerVersion: 'qwen3-forced-aligner-0.6b',
    },
    sourceLanguageHint: 'fr',
    initialEpochId: 0,
  };
}

function pcmBase64(seconds = 3) {
  return Buffer.alloc(seconds * 16000 * 2).toString('base64');
}

test('fingerprinted AcousticMap identity is canonical and version-sensitive', async () => {
  const value = await validateCreateSessionRequest(sessionRequest());
  const reorderedId = await acousticMapIdFor({
    audioFingerprint: HASH,
    durationSeconds: 601.4,
    durationBucket: 600,
    fingerprintVersion: 'acoustic-features-v1',
    audioTrackId: 'original:fr',
    videoId: 'YLXE3rdYM8E',
    provider: 'youtube',
  }, {
    alignerVersion: 'qwen3-forced-aligner-0.6b',
    asrVersion: 'deepgram-nova-3',
    pipelineVersion: 'acoustic-v1',
  });
  assert.equal(value.acousticMapId, reorderedId);
  assert.notEqual(value.acousticMapId, await acousticMapIdFor({
    ...value.identity,
    durationSeconds: 600,
  }, value.versions), 'exact duration is identity-bound even inside the same five-second bucket');
  const identity98 = { ...value.identity, durationSeconds: 98, durationBucket: 100 };
  const identity102 = { ...value.identity, durationSeconds: 102, durationBucket: 100 };
  assert.notEqual(
    await acousticMapIdFor(identity98, value.versions),
    await acousticMapIdFor(identity102, value.versions),
    '98s and 102s media cannot share a complete map through their common 100s bucket',
  );
  assert.notEqual(value.acousticMapId, await acousticMapIdFor(value.identity, {
    ...value.versions,
    pipelineVersion: 'acoustic-v2',
  }));
  assert.match(value.idempotencyKey, /^[a-f0-9]{64}$/u);
  const otherLanguage = await validateCreateSessionRequest({
    ...sessionRequest(),
    sourceLanguageHint: 'de',
  });
  const otherEpoch = await validateCreateSessionRequest({
    ...sessionRequest(),
    initialEpochId: 1,
  });
  assert.notEqual(value.idempotencyKey, otherLanguage.idempotencyKey);
  assert.notEqual(value.idempotencyKey, otherEpoch.idempotencyKey);
});

test('session creation rejects a caller duration bucket that differs from exact duration', async () => {
  const request = sessionRequest();
  request.identity.durationSeconds = 1;
  request.identity.durationBucket = 600;
  await assert.rejects(
    validateCreateSessionRequest(request),
    (error) => error instanceof AcousticProtocolError
      && error.code === 'invalid_request'
      && error.details.expectedDurationBucket === 5,
  );
});

test('JSON linear16 chunks validate duration and media clock', async () => {
  const request = new Request('https://api.test/v1/acoustic/sessions/id/chunks', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      protocolVersion: 1,
      context: {
        activationRunId: 'activation-run-0001',
        videoId: 'YLXE3rdYM8E',
        audioTrackId: 'original:fr',
        epochId: 2,
      },
      sequence: 4,
      encoding: 'linear16',
      sampleRate: 16000,
      channels: 1,
      clock: {
        sampleStart: 192000,
        mediaTimeStart: 20,
        mediaTimeEnd: 23.75,
        playbackRate: 1.25,
      },
      sourceLanguageHint: 'fr',
      audioBase64: pcmBase64(3),
    }),
  });
  const chunk = await parseAudioChunkRequest(request);
  assert.equal(chunk.durationSeconds, 3);
  assert.equal(chunk.context.epochId, 2);
  assert.equal(chunk.clock.playbackRate, 1.25);
  assert.equal(chunk.audio.byteLength, 96000);
});

test('the flat offscreen payload accepts a finalized six-second PCM window', async () => {
  const request = new Request('https://api.test/v1/acoustic/sessions/id/chunks', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      protocolVersion: 1,
      activationRunId: 'activation-run-0001',
      videoId: 'YLXE3rdYM8E',
      audioTrackId: 'original:fr',
      epochId: 3,
      sequence: 9,
      sampleStart: 128000,
      sampleEnd: 224000,
      mediaTimeStart: 42,
      mediaTimeEnd: 48,
      playbackRate: 1,
      sampleRate: 16000,
      channels: 1,
      encoding: 'linear16',
      durationSeconds: 6,
      audioBase64: pcmBase64(6),
    }),
  });
  const chunk = await parseAudioChunkRequest(request);
  assert.equal(chunk.durationSeconds, 6);
  assert.equal(chunk.clock.sampleEnd, 224000);
  assert.equal(chunk.context.epochId, 3);
});

test('a genuine final or explicit epoch boundary may upload 0.5 seconds but ordinary short chunks are rejected', async () => {
  const value = {
    protocolVersion: 1,
    activationRunId: 'activation-run-0001',
    videoId: 'YLXE3rdYM8E',
    audioTrackId: 'original:fr',
    epochId: 0,
    sequence: 1,
    encoding: 'linear16',
    sampleRate: 16000,
    channels: 1,
    sampleStart: 64000,
    sampleEnd: 72000,
    mediaTimeStart: 4,
    mediaTimeEnd: 4.5,
    playbackRate: 1,
    durationSeconds: 0.5,
    finalizeMap: true,
    audioBase64: Buffer.alloc(16000).toString('base64'),
  };
  let parsed = await parseAudioChunkRequest(new Request('https://api.test/chunk', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(value),
  }));
  assert.equal(parsed.durationSeconds, 0.5);
  assert.equal(parsed.finalizeMap, true);

  parsed = await parseAudioChunkRequest(new Request('https://api.test/chunk', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ...value,
      finalizeMap: false,
      boundaryReason: 'epoch-boundary',
    }),
  }));
  assert.equal(parsed.finalizeMap, false);
  assert.equal(parsed.boundaryReason, 'epoch-boundary');

  await assert.rejects(
    parseAudioChunkRequest(new Request('https://api.test/chunk', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...value, finalizeMap: false, boundaryReason: undefined }),
    })),
    (error) => error instanceof AcousticProtocolError && error.code === 'invalid_audio',
  );
});

test('chunks crossing a media-clock discontinuity are rejected', async () => {
  const request = new Request('https://api.test/chunks', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      protocolVersion: 1,
      context: {
        activationRunId: 'activation-run-0001',
        videoId: 'YLXE3rdYM8E',
        audioTrackId: 'original:fr',
        epochId: 0,
      },
      sequence: 0,
      encoding: 'linear16',
      sampleRate: 16000,
      channels: 1,
      clock: { sampleStart: 0, mediaTimeStart: 2, mediaTimeEnd: 12, playbackRate: 1 },
      audioBase64: pcmBase64(3),
    }),
  });
  await assert.rejects(() => parseAudioChunkRequest(request), (error) => (
    error instanceof AcousticProtocolError && error.code === 'invalid_clock' && error.status === 409
  ));
});

test('stale activation, track, and epoch context cannot mutate a session', () => {
  const session = {
    status: 'open',
    expiresAt: Math.floor(Date.now() / 1000) + 60,
    activationRunId: 'activation-run-0001',
    videoId: 'YLXE3rdYM8E',
    audioTrackId: 'original:fr',
    currentEpochId: 7,
  };
  assert.doesNotThrow(() => assertCurrentSession(session, {
    activationRunId: session.activationRunId,
    videoId: session.videoId,
    audioTrackId: session.audioTrackId,
    epochId: 7,
  }));
  assert.throws(() => assertCurrentSession(session, {
    activationRunId: session.activationRunId,
    videoId: session.videoId,
    audioTrackId: 'dubbed:en',
    epochId: 7,
  }), (error) => error.code === 'stale_session');
});

test('Deepgram-only patches remain estimated while aligned patches can be verified', async () => {
  const requested = await validateCreateSessionRequest(sessionRequest());
  const session = {
    acousticMapId: requested.acousticMapId,
    sourceLanguageHint: 'fr',
    provider: requested.identity.provider,
    videoId: requested.identity.videoId,
    audioTrackId: requested.identity.audioTrackId,
    durationBucket: requested.identity.durationBucket,
    mediaDurationSeconds: requested.identity.durationSeconds,
    audioFingerprint: requested.identity.audioFingerprint,
    fingerprintVersion: requested.identity.fingerprintVersion,
    pipelineVersion: requested.versions.pipelineVersion,
    asrVersion: requested.versions.asrVersion,
    alignerVersion: requested.versions.alignerVersion,
  };
  const chunk = {
    context: { epochId: 0 },
    sequence: 0,
    durationSeconds: 3,
    clock: { mediaTimeStart: 10, mediaTimeEnd: 13 },
    sentenceComplete: true,
    finalizeMap: false,
  };
  const asr = {
    providerVersion: 'deepgram:nova-3',
    language: 'fr',
    languageConfidence: 0.98,
    transcript: 'Bonjour.',
    words: [{ text: 'Bonjour.', start: 0.1, end: 0.5, confidence: 0.9 }],
  };
  const estimated = createAsrMapPatch({ session, chunk, chunkFingerprint: HASH, asr });
  assert.equal(estimated.quality, 'estimated');
  assert.equal(estimated.words[0].start, 10.1);
  assert.deepEqual(estimated.sourceWindow, { mediaTimeStart: 10, mediaTimeEnd: 13 });
  const derivedSentence = createAsrMapPatch({
    session,
    chunk: { ...chunk, sentenceComplete: false },
    chunkFingerprint: HASH,
    asr: { ...asr, final: true },
  });
  assert.equal(derivedSentence.sentenceComplete, true);
  const cutoffPunctuation = createAsrMapPatch({
    session,
    chunk: { ...chunk, sentenceComplete: true },
    chunkFingerprint: HASH,
    asr: {
      ...asr,
      final: true,
      words: [{ text: 'Bonjour.', start: 2.6, end: 2.9, confidence: 0.9 }],
    },
  });
  assert.equal(cutoffPunctuation.sentenceComplete, false);
  assert.ok(cutoffPunctuation.warnings.includes('sentence_boundary:awaiting_overlap'));
  assert.throws(
    () => validateMapPatch({
      ...estimated,
      sourceWindow: { mediaTimeStart: 11, mediaTimeEnd: 13 },
    }),
    (error) => error instanceof AcousticProtocolError && error.code === 'invalid_patch',
  );
  const prematureFinal = createAsrMapPatch({
    session,
    chunk: { ...chunk, sentenceComplete: false, finalizeMap: true },
    chunkFingerprint: HASH,
    asr: { ...asr, final: true },
  });
  assert.equal(prematureFinal.complete, false);
  assert.ok(prematureFinal.warnings.includes('finalize_map:not_at_media_end'));
  const mediaEnd = createAsrMapPatch({
    session,
    chunk: {
      ...chunk,
      clock: { mediaTimeStart: 598.4, mediaTimeEnd: 601.4 },
      sentenceComplete: false,
      finalizeMap: true,
    },
    chunkFingerprint: HASH,
    asr: { ...asr, final: true },
  });
  assert.equal(mediaEnd.complete, false);
  assert.ok(mediaEnd.warnings.includes('finalize_map:verified_words_required'));
  const verifiedMediaEnd = createAsrMapPatch({
    session,
    chunk: {
      ...chunk,
      clock: { mediaTimeStart: 598.4, mediaTimeEnd: 601.4 },
      sentenceComplete: false,
      finalizeMap: true,
    },
    chunkFingerprint: HASH,
    asr: { ...asr, final: true },
    alignment: {
      providerVersion: session.alignerVersion,
      words: [{ text: 'Bonjour', start: 0.12, end: 0.48 }],
    },
  });
  assert.equal(verifiedMediaEnd.complete, true);
  assert.equal(verifiedMediaEnd.words[0].text, 'Bonjour.', 'ASR punctuation is preserved with aligner timing');
  const aligned = createAsrMapPatch({
    session,
    chunk,
    chunkFingerprint: HASH,
    asr,
    alignment: {
      providerVersion: session.alignerVersion,
      words: [{ text: 'Bonjour.', start: 0.12, end: 0.48 }],
    },
  });
  assert.equal(aligned.quality, 'verified');
  const map = applyPatchToAcousticMap(null, aligned, session, 1);
  assert.equal(map.status, 'verified');
  assert.equal(map.words[0].start, 10.12);
  assert.equal(map.paragraphs[0].complete, true);

  const mismatched = createAsrMapPatch({
    session,
    chunk,
    chunkFingerprint: HASH,
    asr,
    alignment: {
      providerVersion: session.alignerVersion,
      words: [{ text: 'Different.', start: 0.12, end: 0.48 }],
    },
  });
  assert.equal(mismatched.quality, 'estimated');
  assert.equal(mismatched.words[0].text, 'Bonjour.');

  const tenAsrWords = Array.from({ length: 10 }, (_, index) => ({
    text: `mot${index}${index === 9 ? '.' : ''}`,
    start: 0.1 + (index * 0.2),
    end: 0.2 + (index * 0.2),
    confidence: 0.9,
  }));
  const incompleteAlignment = createAsrMapPatch({
    session: { ...session, mediaDurationSeconds: 3 },
    chunk: {
      ...chunk,
      clock: { mediaTimeStart: 0, mediaTimeEnd: 3 },
      finalizeMap: true,
    },
    chunkFingerprint: HASH,
    asr: { ...asr, words: tenAsrWords, transcript: tenAsrWords.map((word) => word.text).join(' ') },
    alignment: {
      providerVersion: session.alignerVersion,
      words: tenAsrWords.slice(0, 9),
    },
  });
  assert.equal(incompleteAlignment.quality, 'estimated');
  assert.equal(incompleteAlignment.words.length, 10, 'no recognized ASR word is dropped');
  assert.equal(incompleteAlignment.complete, false);
});

test('an early estimated word prevents a later verified terminal patch from making the map ready', async () => {
  const requested = await validateCreateSessionRequest({
    ...sessionRequest(),
    identity: { ...sessionRequest().identity, durationSeconds: 6 },
  });
  const session = {
    acousticMapId: requested.acousticMapId,
    sourceLanguageHint: 'fr',
    provider: requested.identity.provider,
    videoId: requested.identity.videoId,
    audioTrackId: requested.identity.audioTrackId,
    durationBucket: requested.identity.durationBucket,
    mediaDurationSeconds: requested.identity.durationSeconds,
    audioFingerprint: requested.identity.audioFingerprint,
    fingerprintVersion: requested.identity.fingerprintVersion,
    pipelineVersion: requested.versions.pipelineVersion,
    asrVersion: requested.versions.asrVersion,
    alignerVersion: requested.versions.alignerVersion,
  };
  const asr = (text) => ({
    providerVersion: session.asrVersion,
    language: 'fr',
    languageConfidence: 0.95,
    transcript: text,
    final: true,
    words: [{ text, start: 0.2, end: 0.8, confidence: 0.9 }],
  });
  const first = createAsrMapPatch({
    session,
    chunk: {
      context: { epochId: 0 }, sequence: 0, durationSeconds: 3,
      clock: { mediaTimeStart: 0, mediaTimeEnd: 3 }, finalizeMap: false,
    },
    chunkFingerprint: '1'.repeat(64),
    asr: asr('Début'),
  });
  let map = applyPatchToAcousticMap(null, first, session, 1);
  const last = createAsrMapPatch({
    session,
    chunk: {
      context: { epochId: 0 }, sequence: 1, durationSeconds: 3,
      clock: { mediaTimeStart: 3, mediaTimeEnd: 6 }, finalizeMap: true,
    },
    chunkFingerprint: '2'.repeat(64),
    asr: asr('Fin.'),
    alignment: {
      providerVersion: session.alignerVersion,
      words: [{ text: 'Fin', start: 0.22, end: 0.78, confidence: 0.96 }],
    },
  });
  assert.equal(last.complete, true);
  map = applyPatchToAcousticMap(map, last, session, 2);
  assert.equal(map.complete, false);
  assert.equal(map.status, 'estimated');
});

test('BilingualAlignmentMap identity includes both model versions', async () => {
  const first = await bilingualAlignmentMapIdFor({
    acousticMapId: HASH,
    targetLanguage: 'en',
    translationModelVersion: 'deepl-v1',
    alignmentModelVersion: 'simalign-v1',
  });
  const second = await bilingualAlignmentMapIdFor({
    acousticMapId: HASH,
    targetLanguage: 'en',
    translationModelVersion: 'deepl-v1',
    alignmentModelVersion: 'simalign-v2',
  });
  assert.notEqual(first, second);
});

test('overlapping windows reuse a canonical word id and keep the higher-quality timing', async () => {
  const requested = await validateCreateSessionRequest(sessionRequest());
  const session = {
    acousticMapId: requested.acousticMapId,
    provider: requested.identity.provider,
    videoId: requested.identity.videoId,
    audioTrackId: requested.identity.audioTrackId,
    durationBucket: requested.identity.durationBucket,
    audioFingerprint: requested.identity.audioFingerprint,
    fingerprintVersion: requested.identity.fingerprintVersion,
    pipelineVersion: requested.versions.pipelineVersion,
    asrVersion: requested.versions.asrVersion,
    alignerVersion: requested.versions.alignerVersion,
  };
  const first = {
    schemaVersion: 1,
    protocolVersion: 1,
    acousticMapId: requested.acousticMapId,
    epochId: 0,
    chunkSequence: 0,
    chunkFingerprint: '1'.repeat(64),
    sourceWindow: { mediaTimeStart: 10, mediaTimeEnd: 13 },
    sourceLanguage: 'fr',
    languageConfidence: 0.9,
    quality: 'estimated',
    words: [{
      id: 'e0:c0:w0',
      text: 'Bonjour',
      start: 12.4,
      end: 12.8,
      confidence: 0.7,
      provenance: ['asr:test-v1'],
    }],
    sentenceComplete: false,
    complete: false,
    providers: { asr: 'asr:test-v1', aligner: 'unavailable' },
  };
  const firstMap = applyPatchToAcousticMap(null, first, session, 1);
  const overlap = {
    ...first,
    chunkSequence: 1,
    chunkFingerprint: '2'.repeat(64),
    sourceWindow: { mediaTimeStart: 12, mediaTimeEnd: 15 },
    quality: 'verified',
    words: [{
      id: 'e0:c1:w0',
      text: 'bonjour.',
      start: 12.42,
      end: 12.78,
      confidence: 0.96,
      provenance: ['asr:test-v1', requested.versions.alignerVersion],
    }],
    providers: { asr: 'asr:test-v1', aligner: requested.versions.alignerVersion },
  };
  const merged = applyPatchToAcousticMap(firstMap, overlap, session, 2);
  assert.equal(merged.words.length, 1);
  assert.equal(merged.words[0].id, 'e0:c0:w0');
  assert.equal(merged.words[0].start, 12.42);
  assert.equal(merged.words[0].confidence, 0.96);
  assert.equal(merged.status, 'verified');
});
