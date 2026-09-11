import { isPublicMediaAllowed, jsonResponse } from './lib.js';
import { assertGrantForMedia } from './access-control.js';
import {
  ACOUSTIC_MAP_LEASE_SECONDS,
  ACOUSTIC_PROTOCOL_VERSION,
  ACOUSTIC_SESSION_TTL_SECONDS,
  AcousticProtocolError,
  acousticMapIdFor,
  acousticWindowKeyFor,
  applyPatchToAcousticMap,
  assertCurrentSession,
  bilingualAlignmentMapIdFor,
  createAsrMapPatch,
  deduplicatePatchAgainstAcousticMap,
  durationBucket,
  hydrateMapPatch,
  isSessionId,
  isSha256,
  normalizeAcousticIdentity,
  normalizeAcousticVersions,
  normalizeSessionContext,
  parseAudioChunkRequest,
  sessionIdempotencyKeyFor,
  sha256Hex,
  validateCreateSessionRequest,
} from './acoustic-protocol.js';
import { VersionedAcousticMapStore } from './acoustic-map-store.js';
import { D1AcousticRepository } from './acoustic-repository.js';
import {
  AcousticProviderError,
  createAcousticProviderRegistry,
  providerErrorResponse,
} from './acoustic-providers.js';

const MAX_CONTROL_BODY_BYTES = 64 * 1024;
const PATCH_PAGE_LIMIT = 100;
const MAX_BILINGUAL_BATCH_WORDS = 200;
const MAX_BILINGUAL_BATCH_CHARACTERS = 6_000;

function nowSeconds(dependencies) {
  return Math.floor((dependencies.now ? dependencies.now() : Date.now()) / 1000);
}

function randomUuid(dependencies) {
  return dependencies.randomUUID ? dependencies.randomUUID() : globalThis.crypto.randomUUID();
}

async function readJson(request) {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_CONTROL_BODY_BYTES) {
    throw new AcousticProtocolError('request_too_large', 'The control request is too large.', 413);
  }
  const reader = request.body?.getReader();
  const chunks = [];
  let total = 0;
  if (reader) {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_CONTROL_BODY_BYTES) {
        await reader.cancel();
        throw new AcousticProtocolError('request_too_large', 'The control request is too large.', 413);
      }
      chunks.push(value);
    }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  chunks.forEach((chunk) => {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  });
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new AcousticProtocolError('invalid_request', 'The request body is not valid JSON.');
  }
}

function getDependencies(env, overrides = {}) {
  const usesInjectedStorage = Boolean(overrides.repository || overrides.mapStore);
  const providers = overrides.providers || createAcousticProviderRegistry(env, { fetchImpl: overrides.fetchImpl });
  const asrCapability = providers.asr.capability();
  const alignerCapability = providers.aligner.capability();
  const publicMediaAllowed = overrides.publicMediaAllowed
    || (usesInjectedStorage
      ? (() => true)
      : ((provider, videoId) => isPublicMediaAllowed(env, provider, videoId)));
  const sharedAcousticMediaAllowed = overrides.sharedAcousticMediaAllowed
    || (usesInjectedStorage
      ? publicMediaAllowed
      // Ordinary client-captured PCM is not eligible to seed a global cache.
      // A future trusted server ingestion/moderation path can inject a separate
      // attestation policy without weakening this route's production default.
      : (() => false));
  return {
    ...overrides,
    repository: overrides.repository || (env.DB ? new D1AcousticRepository(env.DB) : null),
    mapStore: overrides.mapStore || (env.STUDY_MAPS ? new VersionedAcousticMapStore(env.STUDY_MAPS) : null),
    providers,
    enforceServerVersions: overrides.enforceServerVersions ?? !usesInjectedStorage,
    serverVersions: overrides.serverVersions || {
      pipelineVersion: String(env.ACOUSTIC_PIPELINE_VERSION || 'acoustic-v1'),
      asrVersion: asrCapability.identityVersion
        || `${asrCapability.provider || asrCapability.kind}:${asrCapability.model || 'unavailable'}`,
      alignerVersion: alignerCapability.identityVersion
        || `${alignerCapability.provider || alignerCapability.kind}:${alignerCapability.model || 'unavailable'}`,
    },
    publicMediaAllowed,
    sharedAcousticMediaAllowed,
    allowUnauthenticatedInjected: usesInjectedStorage && !overrides.accessGrant,
  };
}

function grantMatchesMedia(grant, provider, videoId, allowUnauthenticatedInjected = false) {
  return Boolean((!grant && allowUnauthenticatedInjected) || grant?.bypass || (grant?.purpose === 'acoustic'
    && grant.media?.provider === provider
    && grant.media?.videoId === videoId));
}

function assertStoredSessionIsPublic(session, dependencies) {
  if (!session) {
    throw new AcousticProtocolError('not_found', 'The acoustic session was not found.', 404);
  }
  const grantMatches = grantMatchesMedia(
    dependencies.accessGrant,
    session.provider,
    session.videoId,
    dependencies.allowUnauthenticatedInjected,
  );
  const privateOwner = session.accessScope === 'principal_private'
    && grantMatches
    && session.principalHash === dependencies.accessGrant.subjectHash;
  const publicAllowed = session.accessScope !== 'principal_private'
    && grantMatches
    && dependencies.sharedAcousticMediaAllowed(session.provider, session.videoId);
  if (!privateOwner && !publicAllowed) {
    throw new AcousticProtocolError('not_found', 'The acoustic session was not found.', 404);
  }
}

function assertStoredMapIsPublic(map, dependencies) {
  if (!map) return;
  const grantMatches = grantMatchesMedia(
    dependencies.accessGrant,
    map.identity?.provider,
    map.identity?.videoId,
    dependencies.allowUnauthenticatedInjected,
  );
  const privateOwner = map.access?.scope === 'principal_private'
    && grantMatches
    && map.access.principalHash === dependencies.accessGrant.subjectHash;
  const publicAllowed = map.access?.scope !== 'principal_private'
    && grantMatches
    && dependencies.sharedAcousticMediaAllowed(map.identity?.provider, map.identity?.videoId);
  if (!privateOwner && !publicAllowed) {
    throw new AcousticProtocolError('not_found', 'The acoustic map was not found.', 404);
  }
}

function publicSession(session) {
  return {
    id: session.id,
    clientSessionId: session.clientSessionId,
    activationRunId: session.activationRunId,
    acousticMapId: session.acousticMapId,
    cachePolicy: { scope: session.accessScope || 'shared_public' },
    identity: {
      provider: session.provider,
      videoId: session.videoId,
      audioTrackId: session.audioTrackId,
      durationSeconds: session.mediaDurationSeconds,
      durationBucket: session.durationBucket,
      audioFingerprint: session.audioFingerprint,
      fingerprintVersion: session.fingerprintVersion,
    },
    versions: {
      pipelineVersion: session.pipelineVersion,
      asrVersion: session.asrVersion,
      alignerVersion: session.alignerVersion,
    },
    sourceLanguageHint: session.sourceLanguageHint,
    bilingual: session.targetLanguage ? {
      targetLanguage: session.targetLanguage,
      translationModelVersion: session.translationModelVersion,
      alignmentModelVersion: session.crossLingualAlignerVersion,
      bilingualAlignmentMapId: session.bilingualAlignmentMapId,
    } : null,
    status: session.status,
    mode: session.mode,
    currentEpochId: session.currentEpochId,
    latestCompletedChunkSequence: session.lastChunkSequence,
    expiresAt: session.expiresAt,
  };
}

function mapJobAsSession(job) {
  return {
    acousticMapId: job.id,
    provider: job.provider,
    videoId: job.videoId,
    audioTrackId: job.audioTrackId,
    durationBucket: job.durationBucket,
    mediaDurationSeconds: job.mediaDurationSeconds,
    audioFingerprint: job.audioFingerprint,
    fingerprintVersion: job.fingerprintVersion,
    pipelineVersion: job.pipelineVersion,
    asrVersion: job.asrVersion,
    alignerVersion: job.alignerVersion,
    accessScope: job.accessScope,
    principalHash: job.principalHash,
  };
}

function echoedContext(session, context = null) {
  return {
    sessionId: session.id,
    activationRunId: context?.activationRunId || session.activationRunId,
    videoId: context?.videoId || session.videoId,
    audioTrackId: context?.audioTrackId || session.audioTrackId,
    epochId: context?.epochId ?? session.currentEpochId,
  };
}

function bilingualCapability(providers, session, { map, error, status: explicitStatus } = {}) {
  const capabilities = providers.capabilities();
  const configured = Boolean(
    capabilities.acousticTranslation.available && capabilities.crossLingualAligner.available,
  );
  const requested = session === undefined ? true : Boolean(session?.targetLanguage);
  const status = explicitStatus || (map
    ? (map.complete ? 'ready' : 'partial')
    : (error ? 'degraded' : (!requested ? 'not_requested' : (configured ? 'available' : 'unavailable'))));
  return {
    status,
    requested,
    configured,
    degraded: Boolean(error || (requested && !configured)),
    targetLanguage: session?.targetLanguage || map?.targetLanguage,
    bilingualAlignmentMapId: session?.bilingualAlignmentMapId || map?.id,
    acousticMapId: session?.acousticMapId || map?.acousticMapId,
    revision: map?.revision,
    complete: map?.complete,
    targetTokens: map?.targetTokens || [],
    links: map?.links || [],
    translation: capabilities.acousticTranslation,
    spanAlignment: capabilities.crossLingualAligner,
    ...(error ? { error } : {}),
  };
}

async function configureBilingualRequest(requested, providers) {
  if (!requested.bilingual) return null;
  const capabilities = providers.capabilities();
  const translationModelVersion = capabilities.acousticTranslation.available
    ? capabilities.acousticTranslation.model
    : null;
  const alignmentModelVersion = capabilities.crossLingualAligner.available
    ? capabilities.crossLingualAligner.model
    : null;
  const bilingual = {
    targetLanguage: requested.bilingual.targetLanguage,
    translationModelVersion,
    alignmentModelVersion,
    bilingualAlignmentMapId: null,
  };
  if (translationModelVersion && alignmentModelVersion) {
    bilingual.bilingualAlignmentMapId = await bilingualAlignmentMapIdFor({
      acousticMapId: requested.acousticMapId,
      targetLanguage: bilingual.targetLanguage,
      translationModelVersion,
      alignmentModelVersion,
    });
  }
  return bilingual;
}

async function createSession(request, env, dependencies) {
  if (!dependencies.repository || !dependencies.mapStore) {
    throw new AcousticProtocolError('storage_unavailable', 'Acoustic session storage is not configured.', 503);
  }
  const requested = await validateCreateSessionRequest(await readJson(request), {
    resolvedVersions: dependencies.enforceServerVersions ? dependencies.serverVersions : undefined,
  });
  if (dependencies.accessGrant) {
    assertGrantForMedia(dependencies.accessGrant, {
      purpose: 'acoustic',
      provider: requested.identity.provider,
      videoId: requested.identity.videoId,
    });
  }
  const authenticated = Boolean(dependencies.accessGrant);
  const publicAllowed = dependencies.publicMediaAllowed(
    requested.identity.provider,
    requested.identity.videoId,
  );
  const sharedAllowed = dependencies.sharedAcousticMediaAllowed(
    requested.identity.provider,
    requested.identity.videoId,
  );
  if (!authenticated && !sharedAllowed) {
    throw new AcousticProtocolError(
      'media_not_allowlisted',
      'This media is not enabled for shared acoustic map generation.',
      403,
    );
  }
  requested.accessScope = sharedAllowed ? 'shared_public' : 'principal_private';
  requested.principalHash = requested.accessScope === 'principal_private'
    ? dependencies.accessGrant?.subjectHash || null
    : null;
  if (requested.accessScope === 'principal_private') {
    requested.identity = {
      ...requested.identity,
      audioFingerprint: await sha256Hex([
        requested.identity.audioFingerprint,
        requested.identity.fingerprintVersion,
        requested.principalHash,
      ].join('\u0000')),
      fingerprintVersion: 'principal-private-v1',
    };
    requested.acousticMapId = await acousticMapIdFor(
      requested.identity,
      requested.versions,
      { scope: requested.accessScope, principalHash: requested.principalHash },
    );
  }
  requested.bilingual = await configureBilingualRequest(requested, dependencies.providers);
  requested.idempotencyKey = await sessionIdempotencyKeyFor(requested);
  const repository = dependencies.repository;
  const now = nowSeconds(dependencies);
  let session = await repository.findSessionByIdempotencyKey(requested.idempotencyKey);
  if (session && (session.status !== 'open' || session.expiresAt <= now)) {
    if (typeof repository.releaseStaleSessionIdempotencyKey !== 'function') {
      throw new AcousticProtocolError('storage_failure', 'Expired session recycling is not supported.', 500);
    }
    await repository.releaseStaleSessionIdempotencyKey(session.id, requested.idempotencyKey, now);
    session = await repository.findSessionByIdempotencyKey(requested.idempotencyKey);
  }
  let reused = Boolean(session);
  if (!session) {
    const record = {
      ...requested,
      id: randomUuid(dependencies),
      provider: requested.identity.provider,
      videoId: requested.identity.videoId,
      audioTrackId: requested.identity.audioTrackId,
      durationBucket: requested.identity.durationBucket,
      mediaDurationSeconds: requested.mediaDurationSeconds,
      audioFingerprint: requested.identity.audioFingerprint,
      fingerprintVersion: requested.identity.fingerprintVersion,
      pipelineVersion: requested.versions.pipelineVersion,
      asrVersion: requested.versions.asrVersion,
      alignerVersion: requested.versions.alignerVersion,
      targetLanguage: requested.bilingual?.targetLanguage || null,
      translationModelVersion: requested.bilingual?.translationModelVersion || null,
      crossLingualAlignerVersion: requested.bilingual?.alignmentModelVersion || null,
      bilingualAlignmentMapId: requested.bilingual?.bilingualAlignmentMapId || null,
      principalHash: requested.principalHash,
      accessScope: requested.accessScope,
      now,
      expiresAt: now + ACOUSTIC_SESSION_TTL_SECONDS,
    };
    const inserted = await repository.insertSession(record);
    session = inserted
      ? await repository.getSession(record.id)
      : await repository.findSessionByIdempotencyKey(requested.idempotencyKey);
    reused = !inserted;
  }
  if (!session) throw new AcousticProtocolError('storage_failure', 'The acoustic session could not be created.', 500);
  assertStoredSessionIsPublic(session, dependencies);

  const cachedMap = await repairAcousticSnapshot(repository, dependencies.mapStore, session);
  const capabilities = dependencies.providers.capabilities();
  let cachedBilingualMap = session.bilingualAlignmentMapId
    ? await dependencies.mapStore.getBilingualAlignmentMap(session.bilingualAlignmentMapId)
    : null;
  let bilingualAlignment = bilingualCapability(dependencies.providers, session, { map: cachedBilingualMap });
  if (cachedMap?.complete && session.targetLanguage && !cachedBilingualMap?.complete) {
    await dependencies.chargeProviderQuota?.();
    bilingualAlignment = await buildBilingualAlignmentForAcousticMap({
      session,
      acousticMap: cachedMap,
      providers: dependencies.providers,
      mapStore: dependencies.mapStore,
    });
    cachedBilingualMap = session.bilingualAlignmentMapId
      ? await dependencies.mapStore.getBilingualAlignmentMap(session.bilingualAlignmentMapId)
      : null;
    if (cachedBilingualMap && !bilingualAlignment.error) {
      bilingualAlignment = bilingualCapability(dependencies.providers, session, { map: cachedBilingualMap });
    }
  }
  const requestedMapsReady = Boolean(
    cachedMap?.complete && (!session.targetLanguage || cachedBilingualMap?.complete),
  );
  let mapRole = requestedMapsReady ? 'ready' : session.mode;
  if (requestedMapsReady) {
    if (session.mode !== 'cache_hit') {
      session = await repository.setSessionMode(session.id, 'cache_hit', nowSeconds(dependencies));
    }
  } else if (cachedMap?.complete) {
    if (session.mode !== 'degraded') {
      session = await repository.setSessionMode(session.id, 'degraded', nowSeconds(dependencies));
    }
    mapRole = 'degraded';
  } else if (session.mode === 'pending') {
    if (!capabilities.asr.available) {
      session = await repository.setSessionMode(session.id, 'degraded', nowSeconds(dependencies));
      mapRole = 'degraded';
    } else {
      const claimed = await repository.claimMapJob(
        session,
        randomUuid(dependencies),
        nowSeconds(dependencies),
        nowSeconds(dependencies) + ACOUSTIC_MAP_LEASE_SECONDS,
      );
      mapRole = claimed.role;
      session = await repository.setSessionMode(
        session.id,
        claimed.role === 'ready' ? 'cache_hit' : claimed.role,
        nowSeconds(dependencies),
      );
    }
  }

  return jsonResponse({
    protocolVersion: ACOUSTIC_PROTOCOL_VERSION,
    status: requestedMapsReady ? 'ready' : (mapRole === 'degraded' ? 'degraded' : 'open'),
    reused,
    session: publicSession(session),
    versionNegotiation: {
      hintsMatched: requested.versionHintsMatched,
      resolvedVersions: requested.versions,
    },
    context: echoedContext(session),
    acousticMap: cachedMap || undefined,
    patchCursor: cachedMap?.revision || 0,
    capabilities,
    bilingualAlignment,
  }, reused ? 200 : 201);
}

async function advanceSessionEpoch(request, sessionId, dependencies) {
  if (!dependencies.repository) throw new AcousticProtocolError('storage_unavailable', 'Acoustic session storage is not configured.', 503);
  const body = await readJson(request);
  if (Number(body.protocolVersion) !== ACOUSTIC_PROTOCOL_VERSION) {
    throw new AcousticProtocolError('unsupported_protocol', `protocolVersion must be ${ACOUSTIC_PROTOCOL_VERSION}.`);
  }
  const context = normalizeSessionContext(body.context);
  const nextEpochId = Number(body.nextEpochId);
  if (!Number.isSafeInteger(nextEpochId) || nextEpochId !== context.epochId + 1) {
    throw new AcousticProtocolError('invalid_epoch', 'nextEpochId must increment the current epoch by exactly one.');
  }
  const session = await dependencies.repository.getSession(sessionId);
  assertStoredSessionIsPublic(session, dependencies);
  const staticContextMatches = session.activationRunId === context.activationRunId
    && session.videoId === context.videoId
    && session.audioTrackId === context.audioTrackId;
  if (session.status === 'open' && session.expiresAt > nowSeconds(dependencies)
    && staticContextMatches && session.currentEpochId === nextEpochId) {
    return jsonResponse({
      protocolVersion: ACOUSTIC_PROTOCOL_VERSION,
      status: 'open',
      idempotent: true,
      session: publicSession(session),
      context: echoedContext(session),
    });
  }
  assertCurrentSession(session, context);
  const now = nowSeconds(dependencies);
  const updated = await dependencies.repository.advanceEpoch(
    sessionId,
    context,
    nextEpochId,
    now,
    now + ACOUSTIC_SESSION_TTL_SECONDS,
  );
  if (!updated) throw new AcousticProtocolError('stale_session', 'The playback epoch changed before this request committed.', 409);
  return jsonResponse({
    protocolVersion: ACOUSTIC_PROTOCOL_VERSION,
    status: 'open',
    idempotent: false,
    session: publicSession(updated),
    context: echoedContext(updated),
  });
}

async function closeSession(request, sessionId, dependencies) {
  if (!dependencies.repository) throw new AcousticProtocolError('storage_unavailable', 'Acoustic session storage is not configured.', 503);
  const body = await readJson(request);
  if (Number(body.protocolVersion) !== ACOUSTIC_PROTOCOL_VERSION) {
    throw new AcousticProtocolError('unsupported_protocol', `protocolVersion must be ${ACOUSTIC_PROTOCOL_VERSION}.`);
  }
  const context = normalizeSessionContext(body.context);
  const session = await dependencies.repository.getSession(sessionId);
  assertStoredSessionIsPublic(session, dependencies);
  assertCurrentSession(session, context);
  const closed = await dependencies.repository.closeSession(sessionId, context, nowSeconds(dependencies));
  if (!closed) throw new AcousticProtocolError('stale_session', 'The session changed before it could be closed.', 409);
  return jsonResponse({
    protocolVersion: ACOUSTIC_PROTOCOL_VERSION,
    status: 'closed',
    context: echoedContext(session, context),
  });
}

function contextFromHeader(request) {
  const value = request.headers.get('x-ecouter-session-context');
  if (!value) throw new AcousticProtocolError('invalid_request', 'x-ecouter-session-context is required.');
  try {
    return normalizeSessionContext(JSON.parse(value));
  } catch (error) {
    if (error instanceof AcousticProtocolError) throw error;
    throw new AcousticProtocolError('invalid_request', 'x-ecouter-session-context must be valid JSON.');
  }
}

async function listSessionPatches(request, sessionId, dependencies) {
  if (!dependencies.repository) throw new AcousticProtocolError('storage_unavailable', 'Acoustic session storage is not configured.', 503);
  const context = contextFromHeader(request);
  const session = await dependencies.repository.getSession(sessionId);
  assertStoredSessionIsPublic(session, dependencies);
  assertCurrentSession(session, context);
  const url = new URL(request.url);
  const afterRevision = Number(url.searchParams.get('afterRevision') || 0);
  const requestedLimit = Number(url.searchParams.get('limit') || 50);
  if (!Number.isSafeInteger(afterRevision) || afterRevision < 0
    || !Number.isSafeInteger(requestedLimit) || requestedLimit < 1) {
    throw new AcousticProtocolError('invalid_request', 'Patch cursor parameters are invalid.');
  }
  const rows = await dependencies.repository.listPatches(
    session.acousticMapId,
    afterRevision,
    Math.min(PATCH_PAGE_LIMIT, requestedLimit),
  );
  let acousticMap = null;
  try {
    acousticMap = await dependencies.mapStore?.getAcousticMap(session.acousticMapId);
  } catch {}
  const patches = rows.map((row) => hydrateMapPatch(
    acousticMap ? deduplicatePatchAgainstAcousticMap(acousticMap, row.patch) : row.patch,
    row.revision,
  ));
  const bilingualMap = session.bilingualAlignmentMapId
    ? await dependencies.mapStore?.getBilingualAlignmentMap(session.bilingualAlignmentMapId)
    : null;
  return jsonResponse({
    protocolVersion: ACOUSTIC_PROTOCOL_VERSION,
    status: 'ok',
    context: echoedContext(session, context),
    acousticMapId: session.acousticMapId,
    afterRevision,
    latestRevision: patches.at(-1)?.revision || afterRevision,
    patches,
    bilingualAlignment: bilingualCapability(dependencies.providers, session, { map: bilingualMap }),
  });
}

function chunkResultResponse({
  session,
  context,
  patch,
  map,
  providers,
  bilingualAlignment,
  windowKey,
  shared = false,
  idempotent = false,
  storageWarning,
}) {
  const responseStatus = patch.quality === 'verified' ? 'verified' : 'provisional';
  return jsonResponse({
    protocolVersion: ACOUSTIC_PROTOCOL_VERSION,
    status: responseStatus,
    timingStatus: patch.quality,
    idempotent,
    window: windowKey ? { key: windowKey, shared } : undefined,
    context: echoedContext(session, context),
    detectedSourceLanguage: {
      language: patch.sourceLanguage,
      confidence: patch.languageConfidence,
    },
    patch,
    acousticMap: map ? {
      id: map.id,
      revision: map.revision,
      status: map.status,
      complete: map.complete,
    } : {
      id: session.acousticMapId,
      revision: patch.revision,
      status: 'patch_only',
      complete: false,
    },
    storage: storageWarning ? { status: 'degraded', warning: storageWarning } : { status: 'ready' },
    bilingualAlignment: bilingualAlignment || bilingualCapability(providers, session),
  });
}

function cachedMapSourceBatches(acousticMap, linkedSourceIds) {
  const pendingById = new Map(
    acousticMap.words
      .filter((word) => !linkedSourceIds.has(word.id))
      .map((word) => [word.id, word]),
  );
  const groups = [];
  const groupedIds = new Set();
  for (const paragraph of acousticMap.paragraphs) {
    if (!paragraph.complete) continue;
    const words = acousticMap.words
      .slice(paragraph.wordStart, paragraph.wordEnd)
      .filter((word) => pendingById.has(word.id) && !groupedIds.has(word.id));
    if (words.length) {
      groups.push(words);
      words.forEach((word) => groupedIds.add(word.id));
    }
  }
  if (acousticMap.complete) {
    const remainder = acousticMap.words.filter(
      (word) => pendingById.has(word.id) && !groupedIds.has(word.id),
    );
    if (remainder.length) groups.push(remainder);
  }

  const batches = [];
  let batch = [];
  let characters = 0;
  const flush = () => {
    if (batch.length) batches.push(batch);
    batch = [];
    characters = 0;
  };
  for (const group of groups) {
    for (const word of group) {
      const wordCharacters = word.text.length + 1;
      if (batch.length && (batch.length >= MAX_BILINGUAL_BATCH_WORDS
        || characters + wordCharacters > MAX_BILINGUAL_BATCH_CHARACTERS)) {
        flush();
      }
      batch.push(word);
      characters += wordCharacters;
    }
  }
  flush();
  return batches;
}

async function buildBilingualAlignmentForAcousticMap({ session, acousticMap, providers, mapStore }) {
  if (!session.targetLanguage) return bilingualCapability(providers, session);
  const capabilities = providers.capabilities();
  if (!capabilities.acousticTranslation.available || !capabilities.crossLingualAligner.available) {
    return bilingualCapability(providers, session);
  }
  if (!session.bilingualAlignmentMapId
    || capabilities.acousticTranslation.model !== session.translationModelVersion
    || capabilities.crossLingualAligner.model !== session.crossLingualAlignerVersion) {
    return bilingualCapability(providers, session, { error: 'provider_configuration_changed' });
  }
  try {
    const existing = await mapStore.getBilingualAlignmentMap(session.bilingualAlignmentMapId);
    if (existing?.complete) return bilingualCapability(providers, session, { map: existing });
    const linkedSourceIds = new Set((existing?.links || []).flatMap((link) => link.source));
    const revision = Math.max(acousticMap.revision, (existing?.revision || 0) + 1);
    const targetTokens = [...(existing?.targetTokens || [])];
    const links = [...(existing?.links || [])];
    const providerVersions = { translation: new Set(), spanAlignment: new Set() };
    const batches = cachedMapSourceBatches(acousticMap, linkedSourceIds);
    for (let batchIndex = 0; batchIndex < batches.length; batchIndex += 1) {
      const sourceWords = batches[batchIndex];
      const translation = await providers.translationProvider.translate({
        sourceWords,
        sourceLanguage: acousticMap.sourceLanguage,
        targetLanguage: session.targetLanguage,
      });
      const translatedTokens = translation.targetTokens.map((token, tokenIndex) => ({
        id: `r${revision}:b${batchIndex}:t${tokenIndex}`,
        text: token.text,
      }));
      const alignment = await providers.crossLingualAligner.align({
        sourceWords,
        targetTokens: translatedTokens,
        sourceLanguage: acousticMap.sourceLanguage,
        targetLanguage: session.targetLanguage,
      });
      const referencedTargetIds = new Set(alignment.links.flatMap((link) => link.target));
      targetTokens.push(...translatedTokens.filter((token) => referencedTargetIds.has(token.id)));
      links.push(...alignment.links);
      alignment.links.flatMap((link) => link.source).forEach((id) => linkedSourceIds.add(id));
      providerVersions.translation.add(translation.providerVersion);
      providerVersions.spanAlignment.add(alignment.providerVersion);
    }
    const sourceIds = new Set(acousticMap.words.map((word) => word.id));
    const complete = acousticMap.complete
      && [...sourceIds].every((id) => linkedSourceIds.has(id));
    const stored = await mapStore.putBilingualAlignmentMap({
      schemaVersion: 1,
      id: session.bilingualAlignmentMapId,
      acousticMapId: session.acousticMapId,
      targetLanguage: session.targetLanguage,
      translationModelVersion: session.translationModelVersion,
      alignmentModelVersion: session.crossLingualAlignerVersion,
      revision,
      complete,
      targetTokens,
      links,
    });
    return {
      ...bilingualCapability(providers, session, { map: stored.map }),
      providers: {
        translation: [...providerVersions.translation],
        spanAlignment: [...providerVersions.spanAlignment],
      },
    };
  } catch (error) {
    if (error instanceof AcousticProtocolError) {
      if (error.code === 'revision_conflict' || error.code === 'snapshot_write_conflict') {
        const winner = await mapStore.getBilingualAlignmentMap(session.bilingualAlignmentMapId);
        if (winner) return bilingualCapability(providers, session, { map: winner });
      }
      return bilingualCapability(providers, session, {
        error: `bilingual_storage:${error.code}`,
      });
    }
    const failure = providerErrorResponse(error);
    return bilingualCapability(providers, session, {
      error: `${failure.body.provider || 'bilingual'}:${failure.body.error}`,
    });
  }
}

async function resumeBilingualAlignment({ session, acousticMap, dependencies }) {
  const existing = session.bilingualAlignmentMapId
    ? await dependencies.mapStore.getBilingualAlignmentMap(session.bilingualAlignmentMapId)
    : null;
  if (!session.targetLanguage || !acousticMap || existing?.complete) {
    return bilingualCapability(dependencies.providers, session, { map: existing });
  }
  try {
    await dependencies.chargeProviderQuota?.();
    return await buildBilingualAlignmentForAcousticMap({
      session,
      acousticMap,
      providers: dependencies.providers,
      mapStore: dependencies.mapStore,
    });
  } catch (error) {
    return bilingualCapability(dependencies.providers, session, {
      map: existing,
      error: `bilingual_resume:${error?.code || 'provider_work_denied'}`,
    });
  }
}

async function buildBilingualAlignment({ session, patch, acousticMap, providers, mapStore }) {
  if (!session.targetLanguage) return bilingualCapability(providers, session);
  const capabilities = providers.capabilities();
  if (!capabilities.acousticTranslation.available || !capabilities.crossLingualAligner.available) {
    return bilingualCapability(providers, session);
  }
  if (!session.bilingualAlignmentMapId
    || capabilities.acousticTranslation.model !== session.translationModelVersion
    || capabilities.crossLingualAligner.model !== session.crossLingualAlignerVersion) {
    return bilingualCapability(providers, session, { error: 'provider_configuration_changed' });
  }
  if (!acousticMap) {
    return bilingualCapability(providers, session, { error: 'acoustic_snapshot_unavailable' });
  }
  if (acousticMap.complete) {
    return buildBilingualAlignmentForAcousticMap({ session, acousticMap, providers, mapStore });
  }
  if (!patch.sentenceComplete) {
    const existing = await mapStore.getBilingualAlignmentMap(session.bilingualAlignmentMapId);
    return existing
      ? bilingualCapability(providers, session, { map: existing })
      : bilingualCapability(providers, session, { status: 'waiting_for_sentence' });
  }
  // Build from the accumulated map rather than only the latest patch. This
  // translates every still-unlinked word through each committed sentence
  // boundary, including boundaries that occur in the middle of a window.
  return buildBilingualAlignmentForAcousticMap({ session, acousticMap, providers, mapStore });
}

async function rebuildAcousticSnapshot(repository, session, throughRevision) {
  const rows = await repository.listPatchesThrough(session.acousticMapId, throughRevision);
  if (rows.at(-1)?.revision !== throughRevision) {
    throw new AcousticProtocolError('storage_failure', 'The serialized patch log is incomplete.', 500);
  }
  let map = null;
  for (const row of rows) {
    map = applyPatchToAcousticMap(map, row.patch, session, row.revision);
  }
  return map;
}

export async function repairAcousticSnapshot(repository, mapStore, session) {
  let latestMap = await mapStore.getAcousticMap(session.acousticMapId);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const job = await repository.getMapJob(session.acousticMapId);
    const latestRevision = Number(job?.latestRevision || 0);
    if (latestRevision < 1) return latestMap;
    if (latestMap?.revision > latestRevision) {
      throw new AcousticProtocolError(
        'storage_failure',
        'The R2 snapshot revision is ahead of the serialized D1 patch log.',
        500,
      );
    }
    if (latestMap?.revision === latestRevision) {
      if (Number(job.objectRevision || 0) >= latestRevision) return latestMap;
      const marked = await repository.markMapObjectRevision(
        session.acousticMapId,
        latestRevision,
        latestMap.complete,
        Math.floor(Date.now() / 1000),
      );
      if (marked) return latestMap;
      continue;
    }
    const rebuilt = await rebuildAcousticSnapshot(repository, session, latestRevision);
    await mapStore.putAcousticMap(rebuilt);
    const marked = await repository.markMapObjectRevision(
      session.acousticMapId,
      latestRevision,
      rebuilt.complete,
      Math.floor(Date.now() / 1000),
    );
    latestMap = rebuilt;
    if (marked) return latestMap;
  }
  throw new AcousticProtocolError(
    'snapshot_repair_raced',
    'The acoustic map changed repeatedly while its snapshot was being repaired; retry shortly.',
    503,
  );
}

async function processAudioChunk(request, sessionId, dependencies) {
  if (!dependencies.repository || !dependencies.mapStore) {
    throw new AcousticProtocolError('storage_unavailable', 'Acoustic session storage is not configured.', 503);
  }
  const chunk = await parseAudioChunkRequest(request);
  const repository = dependencies.repository;
  let session = await repository.getSession(sessionId);
  assertStoredSessionIsPublic(session, dependencies);
  assertCurrentSession(session, chunk.context);
  if (chunk.clock.mediaTimeEnd > session.mediaDurationSeconds + 1) {
    throw new AcousticProtocolError(
      'invalid_clock',
      'The audio window extends beyond the session media duration.',
      409,
      { mediaDurationSeconds: session.mediaDurationSeconds },
    );
  }
  if (session.mode === 'cache_hit') {
    const map = await repairAcousticSnapshot(repository, dependencies.mapStore, session);
    const bilingualAlignment = await resumeBilingualAlignment({
      session,
      acousticMap: map,
      dependencies,
    });
    const ready = Boolean(map?.complete
      && (!session.targetLanguage || bilingualAlignment.complete));
    return jsonResponse({
      protocolVersion: ACOUSTIC_PROTOCOL_VERSION,
      status: ready ? 'ready' : 'partial',
      context: echoedContext(session, chunk.context),
      acousticMap: map || undefined,
      bilingualAlignment,
    }, ready ? 200 : 202);
  }

  const asrCapability = dependencies.providers.asr.capability();
  if (!asrCapability.available) {
    return jsonResponse({
      protocolVersion: ACOUSTIC_PROTOCOL_VERSION,
      status: 'degraded',
      error: 'provider_unavailable',
      message: 'Chunk ASR is not configured; no acoustic result was generated.',
      context: echoedContext(session, chunk.context),
      capability: asrCapability,
      bilingualAlignment: bilingualCapability(dependencies.providers, session),
    }, 503);
  }

  const fingerprint = await sha256Hex(chunk.audio);
  const windowKey = await acousticWindowKeyFor(session.acousticMapId, chunk.clock);
  let existing = await repository.getChunk(session.id, chunk.context.epochId, chunk.sequence);
  if (existing && (existing.fingerprint !== fingerprint || existing.windowKey !== windowKey)) {
    throw new AcousticProtocolError(
      'chunk_sequence_conflict',
      'This epoch/sequence was already used for different audio or media time.',
      409,
    );
  }
  if (existing?.status === 'ready') {
    const stored = await repository.getPatchForChunk(session.id, chunk.context.epochId, chunk.sequence);
    if (!stored) throw new AcousticProtocolError('storage_failure', 'The completed chunk has no stored patch.', 500);
    let patch = hydrateMapPatch(stored.patch, stored.revision);
    const map = await repairAcousticSnapshot(repository, dependencies.mapStore, session);
    if (map) patch = hydrateMapPatch(deduplicatePatchAgainstAcousticMap(map, stored.patch), stored.revision);
    const bilingualAlignment = await resumeBilingualAlignment({
      session,
      acousticMap: map,
      dependencies,
    });
    return chunkResultResponse({
      session,
      context: chunk.context,
      patch,
      map,
      providers: dependencies.providers,
      bilingualAlignment,
      windowKey,
      idempotent: true,
    });
  }
  const now = nowSeconds(dependencies);
  if (existing?.status === 'processing' && existing.leaseUntil >= now) {
    return jsonResponse({
      protocolVersion: ACOUSTIC_PROTOCOL_VERSION,
      status: 'processing',
      context: echoedContext(session, chunk.context),
      chunk: {
        epochId: chunk.context.epochId,
        sequence: chunk.sequence,
        fingerprint,
        windowKey,
      },
    }, 202, { 'retry-after': '1' });
  }

  const leaseToken = randomUuid(dependencies);
  const leaseUntil = now + ACOUSTIC_MAP_LEASE_SECONDS;
  const windowClaim = await repository.claimWindow({
    session,
    context: chunk.context,
    sequence: chunk.sequence,
    windowKey,
    fingerprint,
    clock: chunk.clock,
    leaseToken,
    now,
    leaseUntil,
  });
  if (windowClaim.role === 'conflict') {
    throw new AcousticProtocolError(
      'window_fingerprint_conflict',
      'This media window was already processed from different audio bytes.',
      409,
    );
  }
  if (windowClaim.role === 'ready') {
    const consumed = await repository.consumeReadyWindow({
      session,
      context: chunk.context,
      sequence: chunk.sequence,
      windowKey,
      fingerprint,
      now,
      expiresAt: now + ACOUSTIC_SESSION_TTL_SECONDS,
    });
    const local = await repository.getChunk(session.id, chunk.context.epochId, chunk.sequence);
    if (!consumed && local?.status !== 'ready') {
      session = await repository.getSession(sessionId);
      assertStoredSessionIsPublic(session, dependencies);
      assertCurrentSession(session, chunk.context);
      return jsonResponse({
        protocolVersion: ACOUSTIC_PROTOCOL_VERSION,
        status: 'processing',
        context: echoedContext(session, chunk.context),
        window: { key: windowKey, shared: true },
      }, 202, { 'retry-after': '1' });
    }
    const stored = await repository.getPatchForChunk(session.id, chunk.context.epochId, chunk.sequence);
    if (!stored) throw new AcousticProtocolError('storage_failure', 'The shared window has no stored patch.', 500);
    let patch = hydrateMapPatch(stored.patch, stored.revision);
    const map = await repairAcousticSnapshot(repository, dependencies.mapStore, session);
    if (map) patch = hydrateMapPatch(deduplicatePatchAgainstAcousticMap(map, stored.patch), stored.revision);
    const bilingualAlignment = await resumeBilingualAlignment({
      session,
      acousticMap: map,
      dependencies,
    });
    return chunkResultResponse({
      session,
      context: chunk.context,
      patch,
      map,
      providers: dependencies.providers,
      bilingualAlignment,
      windowKey,
      shared: true,
      idempotent: true,
    });
  }
  if (windowClaim.role !== 'owner') {
    return jsonResponse({
      protocolVersion: ACOUSTIC_PROTOCOL_VERSION,
      status: 'following',
      context: echoedContext(session, chunk.context),
      acousticMapId: session.acousticMapId,
      window: { key: windowKey, shared: true },
      poll: `/v1/acoustic/sessions/${session.id}/patches`,
      bilingualAlignment: bilingualCapability(dependencies.providers, session),
    }, 202, { 'retry-after': '1' });
  }
  const claimed = existing
    ? await repository.reclaimChunk({
      session,
      context: chunk.context,
      sequence: chunk.sequence,
      windowKey,
      fingerprint,
      leaseToken,
      now,
      leaseUntil,
    })
    : await repository.claimChunk({
      session,
      context: chunk.context,
      sequence: chunk.sequence,
      windowKey,
      fingerprint,
      leaseToken,
      now,
      leaseUntil,
    });
  if (!claimed) {
    session = await repository.getSession(sessionId);
    assertStoredSessionIsPublic(session, dependencies);
    assertCurrentSession(session, chunk.context);
    if (session.lastChunkSequence !== chunk.sequence - 1) {
      throw new AcousticProtocolError('out_of_order_chunk', `Expected chunk sequence ${session.lastChunkSequence + 1}.`, 409, {
        expectedSequence: session.lastChunkSequence + 1,
      });
    }
    return jsonResponse({
      protocolVersion: ACOUSTIC_PROTOCOL_VERSION,
      status: 'following',
      context: echoedContext(session, chunk.context),
      acousticMapId: session.acousticMapId,
      window: { key: windowKey, shared: true },
      bilingualAlignment: bilingualCapability(dependencies.providers, session),
    }, 202, { 'retry-after': '1' });
  }

  try {
    await dependencies.chargeProviderQuota?.();
  } catch (error) {
    await repository.failChunk({
      sessionId: session.id,
      epochId: chunk.context.epochId,
      sequence: chunk.sequence,
      windowKey,
      leaseToken,
      error: error?.code || 'provider_quota_unavailable',
      now: nowSeconds(dependencies),
    });
    throw error;
  }

  let asr;
  let alignment = null;
  let refinementWarning;
  try {
    asr = await dependencies.providers.asr.transcribeChunk({ session, chunk });
    if (dependencies.providers.aligner.capability().available && asr.words.length) {
      try {
        alignment = await dependencies.providers.aligner.alignChunk({ session, chunk, asr });
      } catch (error) {
        refinementWarning = error instanceof AcousticProviderError
          ? `${error.provider}:${error.code}`
          : 'forced_aligner:provider_failure';
      }
    } else if (asr.words.length) {
      refinementWarning = 'forced_aligner:not_configured';
    }
  } catch (error) {
    const providerError = providerErrorResponse(error);
    await repository.failChunk({
      sessionId: session.id,
      epochId: chunk.context.epochId,
      sequence: chunk.sequence,
      windowKey,
      leaseToken,
      error: providerError.body.error,
      now: nowSeconds(dependencies),
    });
    return jsonResponse({
      protocolVersion: ACOUSTIC_PROTOCOL_VERSION,
      status: 'degraded',
      context: echoedContext(session, chunk.context),
      ...providerError.body,
      bilingualAlignment: bilingualCapability(dependencies.providers, session),
    }, providerError.status);
  }

  let patchDraft = createAsrMapPatch({
    session: {
      ...session,
      sourceLanguageHint: chunk.sourceLanguageHint !== 'und' ? chunk.sourceLanguageHint : session.sourceLanguageHint,
    },
    chunk,
    windowKey,
    chunkFingerprint: fingerprint,
    asr,
    alignment,
    warning: refinementWarning,
  });
  try {
    const existingMap = await dependencies.mapStore.getAcousticMap(session.acousticMapId);
    patchDraft = deduplicatePatchAgainstAcousticMap(existingMap, patchDraft);
  } catch {}
  if (patchDraft.complete) {
    let coverageVerified = false;
    try {
      coverageVerified = typeof repository.hasContiguousCoverage === 'function'
        && await repository.hasContiguousCoverage({
          mapId: session.acousticMapId,
          currentWindowKey: windowKey,
          leaseToken,
      durationSeconds: session.mediaDurationSeconds,
        });
    } catch {}
    if (!coverageVerified) {
      patchDraft = {
        ...patchDraft,
        complete: false,
        warnings: [...new Set([...patchDraft.warnings, 'finalize_map:incomplete_media_coverage'])],
      };
    }
  }
  let revision;
  try {
    revision = await repository.completeChunk({
      session,
      chunk,
      windowKey,
      leaseToken,
      patch: patchDraft,
      now: nowSeconds(dependencies),
      leaseUntil: nowSeconds(dependencies) + ACOUSTIC_MAP_LEASE_SECONDS,
    });
  } catch (error) {
    await repository.failChunk({
      sessionId: session.id,
      epochId: chunk.context.epochId,
      sequence: chunk.sequence,
      windowKey,
      leaseToken,
      error: error?.code || 'completion_failed',
      now: nowSeconds(dependencies),
    });
    throw error;
  }
  let patch = hydrateMapPatch(patchDraft, revision);

  let map;
  let storageWarning;
  try {
    map = await rebuildAcousticSnapshot(repository, session, revision);
    await dependencies.mapStore.putAcousticMap(map);
    await repository.markMapObjectRevision(session.acousticMapId, revision, map.complete, nowSeconds(dependencies));
    patch = hydrateMapPatch(deduplicatePatchAgainstAcousticMap(map, patchDraft), revision);
  } catch {
    storageWarning = 'versioned_map_snapshot_failed';
  }
  const bilingualAlignment = await buildBilingualAlignment({
    session,
    patch,
    acousticMap: map,
    providers: dependencies.providers,
    mapStore: dependencies.mapStore,
  });
  return chunkResultResponse({
    session,
    context: chunk.context,
    patch,
    map,
    providers: dependencies.providers,
    bilingualAlignment,
    windowKey,
    storageWarning,
  });
}

async function lookupAcousticMap(request, dependencies) {
  if (!dependencies.mapStore) throw new AcousticProtocolError('storage_unavailable', 'Acoustic map storage is not configured.', 503);
  const body = await readJson(request);
  let id = body.acousticMapId;
  if (body.identity || body.versions) {
    let identity = normalizeAcousticIdentity(body.identity);
    if (identity.durationBucket !== durationBucket(identity.durationSeconds)) {
      throw new AcousticProtocolError(
        'invalid_request',
        'identity.durationBucket does not match identity.durationSeconds.',
      );
    }
    const versions = dependencies.enforceServerVersions
      ? dependencies.serverVersions
      : normalizeAcousticVersions(body.versions);
    const sharedAllowed = dependencies.sharedAcousticMediaAllowed(
      identity.provider,
      identity.videoId,
    );
    let access;
    if (!sharedAllowed) {
      if (!dependencies.accessGrant?.subjectHash) {
        throw new AcousticProtocolError('not_found', 'The acoustic map was not found.', 404);
      }
      assertGrantForMedia(dependencies.accessGrant, {
        purpose: 'acoustic',
        provider: identity.provider,
        videoId: identity.videoId,
      });
      identity = {
        ...identity,
        audioFingerprint: await sha256Hex([
          identity.audioFingerprint,
          identity.fingerprintVersion,
          dependencies.accessGrant.subjectHash,
        ].join('\u0000')),
        fingerprintVersion: 'principal-private-v1',
      };
      access = {
        scope: 'principal_private',
        principalHash: dependencies.accessGrant.subjectHash,
      };
    }
    const computed = await acousticMapIdFor(identity, versions, access);
    if (id && id !== computed) throw new AcousticProtocolError('identity_mismatch', 'acousticMapId does not match the supplied identity.', 409);
    id = computed;
  }
  if (!isSha256(id)) throw new AcousticProtocolError('invalid_request', 'A valid acousticMapId or fingerprint identity is required.');
  const revision = body.revision === undefined ? 'latest' : Number(body.revision);
  if (revision !== 'latest' && (!Number.isSafeInteger(revision) || revision < 1)) {
    throw new AcousticProtocolError('invalid_request', 'revision must be a positive integer.');
  }
  let map = await dependencies.mapStore.getAcousticMap(id, revision);
  try {
    if (revision === 'latest' && dependencies.repository) {
      const job = await dependencies.repository.getMapJob(id);
      if (job) {
        assertStoredMapIsPublic({
          identity: { provider: job.provider, videoId: job.videoId },
          access: { scope: job.accessScope, principalHash: job.principalHash },
        }, dependencies);
        map = await repairAcousticSnapshot(
          dependencies.repository,
          dependencies.mapStore,
          mapJobAsSession(job),
        );
      }
    }
    assertStoredMapIsPublic(map, dependencies);
  } catch (error) {
    if (!(error instanceof AcousticProtocolError) || error.code !== 'not_found') throw error;
    map = null;
  }
  return map
    ? jsonResponse({ protocolVersion: ACOUSTIC_PROTOCOL_VERSION, status: map.complete ? 'ready' : 'partial', acousticMap: map })
    : jsonResponse({ protocolVersion: ACOUSTIC_PROTOCOL_VERSION, status: 'missing', acousticMapId: id }, 404);
}

async function lookupBilingualMap(request, dependencies) {
  if (!dependencies.mapStore) throw new AcousticProtocolError('storage_unavailable', 'Bilingual map storage is not configured.', 503);
  const body = await readJson(request);
  let id = body.bilingualAlignmentMapId;
  if (body.acousticMapId || body.targetLanguage || body.translationModelVersion || body.alignmentModelVersion) {
    const computed = await bilingualAlignmentMapIdFor(body);
    if (id && id !== computed) throw new AcousticProtocolError('identity_mismatch', 'bilingualAlignmentMapId does not match the supplied identity.', 409);
    id = computed;
  }
  if (!isSha256(id)) throw new AcousticProtocolError('invalid_request', 'A valid bilingual map identity is required.');
  const revision = body.revision === undefined ? 'latest' : Number(body.revision);
  if (revision !== 'latest' && (!Number.isSafeInteger(revision) || revision < 1)) {
    throw new AcousticProtocolError('invalid_request', 'revision must be a positive integer.');
  }
  let map;
  try {
    map = await dependencies.mapStore.getBilingualAlignmentMap(id, revision);
  } catch (error) {
    if (!(error instanceof AcousticProtocolError) || error.code !== 'missing_acoustic_map') throw error;
    map = null;
  }
  if (map) {
    const acousticMap = await dependencies.mapStore.getAcousticMap(map.acousticMapId);
    if (!acousticMap) {
      return jsonResponse({
        protocolVersion: ACOUSTIC_PROTOCOL_VERSION,
        status: 'missing',
        bilingualAlignmentMapId: id,
      }, 404);
    }
    try {
      assertStoredMapIsPublic(acousticMap, dependencies);
    } catch (error) {
      if (!(error instanceof AcousticProtocolError) || error.code !== 'not_found') throw error;
      map = null;
    }
  }
  return map
    ? jsonResponse({ protocolVersion: ACOUSTIC_PROTOCOL_VERSION, status: map.complete ? 'ready' : 'partial', bilingualAlignmentMap: map })
    : jsonResponse({
      protocolVersion: ACOUSTIC_PROTOCOL_VERSION,
      status: 'missing',
      bilingualAlignmentMapId: id,
      capability: bilingualCapability(dependencies.providers),
    }, 404);
}

export async function handleAcousticRequest(request, env, overrides = {}) {
  const url = new URL(request.url);
  const isAcousticRoute = url.pathname === '/v1/acoustic/capabilities'
    || url.pathname === '/v1/acoustic/sessions'
    || url.pathname === '/v1/acoustic-maps/lookup'
    || url.pathname === '/v1/bilingual-alignment-maps/lookup'
    || url.pathname.startsWith('/v1/acoustic/sessions/');
  if (!isAcousticRoute) return null;
  const dependencies = getDependencies(env, overrides);
  try {
    if (request.method === 'GET' && url.pathname === '/v1/acoustic/capabilities') {
      return jsonResponse({
        protocolVersion: ACOUSTIC_PROTOCOL_VERSION,
        service: 'ecouter-acoustic-control-plane',
        capabilities: dependencies.providers.capabilities(),
        identityVersions: dependencies.serverVersions,
      });
    }
    if (request.method === 'POST' && url.pathname === '/v1/acoustic/sessions') {
      return await createSession(request, env, dependencies);
    }
    if (request.method === 'POST' && url.pathname === '/v1/acoustic-maps/lookup') {
      return await lookupAcousticMap(request, dependencies);
    }
    if (request.method === 'POST' && url.pathname === '/v1/bilingual-alignment-maps/lookup') {
      return await lookupBilingualMap(request, dependencies);
    }
    const match = url.pathname.match(/^\/v1\/acoustic\/sessions\/([a-f0-9-]+)\/(epochs|chunks|patches|close)$/iu);
    if (!match || !isSessionId(match[1])) return jsonResponse({ error: 'Not found.' }, 404);
    const [, sessionId, action] = match;
    if (request.method === 'POST' && action === 'epochs') return await advanceSessionEpoch(request, sessionId, dependencies);
    if (request.method === 'POST' && action === 'chunks') return await processAudioChunk(request, sessionId, dependencies);
    if (request.method === 'GET' && action === 'patches') return await listSessionPatches(request, sessionId, dependencies);
    if (request.method === 'POST' && action === 'close') return await closeSession(request, sessionId, dependencies);
    return jsonResponse({ error: 'Not found.' }, 404);
  } catch (error) {
    if (error instanceof AcousticProtocolError) {
      return jsonResponse({
        protocolVersion: ACOUSTIC_PROTOCOL_VERSION,
        error: error.code,
        message: error.message,
        details: error.details,
      }, error.status);
    }
    throw error;
  }
}
