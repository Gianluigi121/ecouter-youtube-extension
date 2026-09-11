import {
  baseMapIdFor,
  baseObjectKey,
  createTranslationMap,
  isMapId,
  isPublicMediaAllowed,
  jsonResponse,
  MAX_PARAGRAPHS,
  privateTranslationObjectKeys,
  readLimitedJson,
  sanitizeBaseMap,
  translationJobIdFor,
  translationObjectKey,
  translationRequestObjectKey,
  validateGenerationRequest,
  validateLookupIdentity,
  validateTranslationMapBinding,
} from './lib.js';
import { handleAcousticRequest, repairAcousticSnapshot } from './acoustic-routes.js';
import { D1AcousticRepository } from './acoustic-repository.js';
import { VersionedAcousticMapStore } from './acoustic-map-store.js';
import {
  AccessControlError,
  assertGrantForMedia,
  authorizeProviderRequest,
  consumeProviderQuota,
  verifyAccessGrant,
} from './access-control.js';

const DEFAULT_PRIVATE_TRANSLATION_TTL_SECONDS = 4 * 60 * 60;
const MIN_PRIVATE_TRANSLATION_TTL_SECONDS = 15 * 60;
const MAX_PRIVATE_TRANSLATION_TTL_SECONDS = 24 * 60 * 60;
const TRANSLATION_JOB_LEASE_SECONDS = 5 * 60;
const TRANSLATION_QUEUE_STALE_SECONDS = 15;
const TRANSLATION_PROVIDER_LEASE_MARGIN_SECONDS = 15;
const MAX_TRANSLATION_PROVIDER_CALLS = Math.ceil(MAX_PARAGRAPHS / 40);
const DEFAULT_TRANSLATION_PROVIDER_TIMEOUT_MS = 10_000;
const MAX_TRANSLATION_PROVIDER_TIMEOUT_MS = Math.floor(
  ((TRANSLATION_JOB_LEASE_SECONDS - TRANSLATION_PROVIDER_LEASE_MARGIN_SECONDS) * 1000)
  / MAX_TRANSLATION_PROVIDER_CALLS,
);

function privateTranslationTtlSeconds(env) {
  const configured = Number(env.PRIVATE_TRANSLATION_TTL_SECONDS || DEFAULT_PRIVATE_TRANSLATION_TTL_SECONDS);
  if (!Number.isSafeInteger(configured)) return DEFAULT_PRIVATE_TRANSLATION_TTL_SECONDS;
  return Math.max(MIN_PRIVATE_TRANSLATION_TTL_SECONDS, Math.min(MAX_PRIVATE_TRANSLATION_TTL_SECONDS, configured));
}

function currentUnixSeconds() {
  return Math.floor(Date.now() / 1000);
}

function translationProviderTimeoutMs(env) {
  const configured = Number(env.TRANSLATION_PROVIDER_TIMEOUT_MS || DEFAULT_TRANSLATION_PROVIDER_TIMEOUT_MS);
  if (!Number.isFinite(configured)) return DEFAULT_TRANSLATION_PROVIDER_TIMEOUT_MS;
  return Math.max(100, Math.min(MAX_TRANSLATION_PROVIDER_TIMEOUT_MS, Math.floor(configured)));
}

async function fetchTranslationProvider(env, url, init, label) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), translationProviderTimeoutMs(env));
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (error) {
    if (controller.signal.aborted) throw new Error(`${label} exceeded its processing deadline.`);
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function deeplLanguage(value, isTarget = false) {
  const primary = String(value || '').split('-')[0].toUpperCase();
  if (isTarget && primary === 'EN') return 'EN-US';
  if (isTarget && primary === 'PT') return 'PT-BR';
  if (primary === 'ZH') return 'ZH-HANS';
  return primary;
}

async function translateWithDeepL(env, job) {
  if (!env.DEEPL_AUTH_KEY) throw new Error('DEEPL_AUTH_KEY is not configured.');
  const sourceLanguage = deeplLanguage(job.baseMap.sourceLanguage);
  const translations = [];
  for (let offset = 0; offset < job.paragraphs.length; offset += 40) {
    const body = new URLSearchParams();
    job.paragraphs.slice(offset, offset + 40)
      .forEach((paragraph) => body.append('text', paragraph.source));
    if (sourceLanguage && sourceLanguage !== 'UND') body.set('source_lang', sourceLanguage);
    body.set('target_lang', deeplLanguage(job.targetLanguage, true));
    body.set('preserve_formatting', '1');
    const response = await fetchTranslationProvider(env, env.DEEPL_API_URL || 'https://api-free.deepl.com/v2/translate', {
      method: 'POST',
      headers: {
        authorization: `DeepL-Auth-Key ${env.DEEPL_AUTH_KEY}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body,
    }, 'DeepL');
    if (!response.ok) throw new Error(`DeepL returned ${response.status}.`);
    const payload = await response.json();
    translations.push(...(payload.translations || []).map((translation) => translation.text || ''));
  }
  return translations;
}

async function translateWithCustomProvider(env, job) {
  if (!env.TRANSLATION_API_URL) throw new Error('TRANSLATION_API_URL is not configured.');
  const translations = [];
  for (let offset = 0; offset < job.paragraphs.length; offset += 50) {
    const response = await fetchTranslationProvider(env, env.TRANSLATION_API_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(env.TRANSLATION_API_TOKEN
          ? { authorization: `Bearer ${env.TRANSLATION_API_TOKEN}` }
          : {}),
      },
      body: JSON.stringify({
        sourceLanguageCode: job.baseMap.sourceLanguage,
        targetLanguageCode: job.targetLanguage,
        contents: job.paragraphs.slice(offset, offset + 50).map((paragraph) => paragraph.source),
      }),
    }, 'Translation provider');
    if (!response.ok) throw new Error(`Translation provider returned ${response.status}.`);
    const payload = await response.json();
    if (typeof payload?.modelVersion !== 'string'
      || payload.modelVersion !== job.translationModelVersion) {
      throw new Error('Translation provider returned a missing or mismatched modelVersion.');
    }
    translations.push(...(payload.translations || []).map((translation) => (
      typeof translation === 'string' ? translation : translation.translatedText || translation.text || ''
    )));
  }
  return translations;
}

async function translateJob(env, job) {
  return String(env.TRANSLATION_PROVIDER || 'deepl').toLowerCase() === 'custom'
    ? translateWithCustomProvider(env, job)
    : translateWithDeepL(env, job);
}

function expectedTranslationModelVersion(env) {
  return String(env.TRANSLATION_MODEL_VERSION || 'provider-v1');
}

async function findTranslationAtKey(env, identity, objectKey, baseMap = null) {
  const object = await env.STUDY_MAPS.get(objectKey);
  if (!object) return { status: 'missing', translationMap: null };
  try {
    return {
      status: 'ready',
      translationMap: validateTranslationMapBinding(await object.json(), identity, baseMap),
    };
  } catch (error) {
    return { status: 'invalid', translationMap: null, error };
  }
}

async function findTranslation(env, identity, baseMap = null) {
  return findTranslationAtKey(
    env,
    identity,
    translationObjectKey(identity.translationMapId),
    baseMap,
  );
}

async function findBaseMapAtKey(env, baseMapId, objectKey) {
  const object = await env.STUDY_MAPS.get(objectKey);
  if (!object) return { status: 'missing', baseMap: null };
  try {
    const baseMap = sanitizeBaseMap(await object.json());
    const expectedId = await baseMapIdFor(baseMap, baseMap.fingerprint);
    if (baseMap.id !== baseMapId || expectedId !== baseMapId) {
      throw new Error('The cached BaseMap does not match its canonical identity.');
    }
    return { status: 'ready', baseMap };
  } catch (error) {
    return { status: 'invalid', baseMap: null, error };
  }
}

async function findBaseMap(env, baseMapId) {
  return findBaseMapAtKey(env, baseMapId, baseObjectKey(baseMapId));
}

function translationJobFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    translationMapId: row.translationMapId || row.id,
    baseMapId: row.baseMapId,
    targetLanguage: row.targetLanguage,
    modelVersion: row.modelVersion,
    status: row.status,
    error: row.error || undefined,
    updatedAt: Number(row.updatedAt || 0),
    accessScope: row.accessScope || 'shared_public',
    principalHash: row.principalHash || null,
    provider: row.provider || null,
    mediaId: row.mediaId || null,
    expiresAt: row.expiresAt === null || row.expiresAt === undefined
      ? null
      : Number(row.expiresAt),
  };
}

async function getTranslationJob(env, id) {
  const row = await env.DB.prepare(`
    SELECT id, COALESCE(translation_map_id, id) AS translationMapId,
      base_map_id AS baseMapId, target_language AS targetLanguage,
      model_version AS modelVersion, status, error, updated_at AS updatedAt,
      access_scope AS accessScope, principal_hash AS principalHash,
      provider, media_id AS mediaId, expires_at AS expiresAt
    FROM translation_jobs WHERE id = ?1
  `).bind(id).first();
  if (row && row.id === undefined) row.id = id;
  return translationJobFromRow(row);
}

function privateJobMatchesGrant(job, grant, now = currentUnixSeconds()) {
  return Boolean(
    job
    && job.accessScope === 'principal_private'
    && grant
    && !grant.bypass
    && grant.purpose === 'translation'
    && job.principalHash === grant.subjectHash
    && job.provider === grant.media?.provider
    && job.mediaId === grant.media?.videoId
    && Number.isSafeInteger(job.expiresAt)
    && job.expiresAt > now
  );
}

function missingTranslationResponse() {
  return jsonResponse({ status: 'missing' }, 404);
}

function translationStorageObjectKeys({ jobId, baseMapId, translationMapId, principalPrivate }) {
  return principalPrivate
    ? privateTranslationObjectKeys(jobId)
    : {
      base: baseObjectKey(baseMapId),
      request: translationRequestObjectKey(jobId),
      translation: translationObjectKey(translationMapId),
    };
}

function translationQueueEnvelope(jobId, accessScope) {
  return { jobId, accessScope };
}

function translationJobNeedsRedispatch(job, now = currentUnixSeconds()) {
  return Boolean(job?.status === 'queued' && (
    job.error === 'queue_dispatch_failed'
    || Number(job.updatedAt || 0) <= now - TRANSLATION_QUEUE_STALE_SECONDS
  ));
}

async function dispatchTranslationJob(env, job) {
  try {
    await env.TRANSLATION_JOBS.send(translationQueueEnvelope(job.id, job.accessScope));
    await env.DB.prepare(`
      UPDATE translation_jobs
      SET error = NULL, updated_at = unixepoch()
      WHERE id = ?1 AND status = 'queued'
    `).bind(job.id).run();
    return true;
  } catch {
    await env.DB.prepare(`
      UPDATE translation_jobs
      SET error = 'queue_dispatch_failed', updated_at = unixepoch()
      WHERE id = ?1 AND status = 'queued'
    `).bind(job.id).run();
    return false;
  }
}

async function requirePublicBaseMap(env, baseMapId) {
  const result = await findBaseMap(env, baseMapId);
  if (result.status === 'invalid') {
    return {
      response: jsonResponse({ status: 'invalid', error: 'Cached BaseMap failed its identity binding.' }, 502),
      baseMap: null,
    };
  }
  if (!result.baseMap
    || !isPublicMediaAllowed(env, result.baseMap.provider, result.baseMap.mediaId)) {
    // Missing and non-public records intentionally have the same response so the
    // deterministic map id cannot be used as a private-media existence oracle.
    return {
      response: jsonResponse({ status: 'missing' }, 404),
      baseMap: null,
    };
  }
  return { response: null, baseMap: result.baseMap };
}

async function handleLookup(request, env, accessGrant = null) {
  let identity;
  try {
    identity = await validateLookupIdentity(await readLimitedJson(request), {
      expectedModelVersion: expectedTranslationModelVersion(env),
    });
  } catch (error) {
    return jsonResponse({ error: error.message }, error.status || 400);
  }
  const baseAccess = await requirePublicBaseMap(env, identity.baseMapId);
  if (!baseAccess.response) {
    const result = await findTranslation(env, identity, baseAccess.baseMap);
    if (result.status === 'invalid') {
      return jsonResponse({ status: 'invalid', error: 'Cached TranslationMap failed its identity binding.' }, 502);
    }
    return result.translationMap
      ? jsonResponse({ status: 'ready', translationMap: result.translationMap })
      : jsonResponse({ status: 'missing', translationMapId: identity.translationMapId }, 404);
  }
  if (baseAccess.response.status !== 404) return baseAccess.response;
  if (!env.DB || !accessGrant || accessGrant.bypass) return missingTranslationResponse();

  const privateJobId = await translationJobIdFor(identity.translationMapId, accessGrant.subjectHash);
  const privateJob = await getTranslationJob(env, privateJobId);
  const expectedPrivateJobId = privateJob?.principalHash
    ? await translationJobIdFor(identity.translationMapId, privateJob.principalHash)
    : null;
  if (!privateJobMatchesGrant(privateJob, accessGrant)
    || expectedPrivateJobId !== privateJobId
    || privateJob.translationMapId !== identity.translationMapId
    || privateJob.baseMapId !== identity.baseMapId
    || privateJob.targetLanguage !== identity.targetLanguage
    || privateJob.modelVersion !== identity.modelVersion) {
    return missingTranslationResponse();
  }
  const objectKeys = privateTranslationObjectKeys(privateJobId);
  const storedBaseMap = await findBaseMapAtKey(env, identity.baseMapId, objectKeys.base);
  if (!storedBaseMap.baseMap) {
    return storedBaseMap.status === 'invalid'
      ? jsonResponse({ status: 'invalid', error: 'Cached private BaseMap failed its identity binding.' }, 502)
      : missingTranslationResponse();
  }
  if (storedBaseMap.baseMap.provider !== privateJob.provider
    || storedBaseMap.baseMap.mediaId !== privateJob.mediaId) {
    return jsonResponse({ status: 'invalid', error: 'Cached private BaseMap failed its job binding.' }, 502);
  }
  const result = await findTranslationAtKey(env, identity, objectKeys.translation, storedBaseMap.baseMap);
  if (result.status === 'invalid') {
    return jsonResponse({ status: 'invalid', error: 'Cached private TranslationMap failed its identity binding.' }, 502);
  }
  return result.translationMap
    ? jsonResponse({ status: 'ready', translationMap: result.translationMap })
    : missingTranslationResponse();
}

async function handleGenerate(request, env, accessGrant) {
  let job;
  try {
    job = await validateGenerationRequest(await readLimitedJson(request), {
      expectedModelVersion: expectedTranslationModelVersion(env),
    });
  } catch (error) {
    return jsonResponse({ error: error.message }, error.status || 400);
  }

  if (accessGrant) {
    assertGrantForMedia(accessGrant, {
      purpose: 'translation',
      provider: job.baseMap.provider,
      videoId: job.baseMap.mediaId,
    });
  }
  const sharedPublic = isPublicMediaAllowed(env, job.baseMap.provider, job.baseMap.mediaId);
  const principalPrivate = !sharedPublic && Boolean(accessGrant && !accessGrant.bypass);
  if (!sharedPublic && !principalPrivate) {
    return jsonResponse({ error: 'Authenticated private processing is required for this media.' }, 403);
  }

  const identity = {
    translationMapId: job.translationMapId,
    baseMapId: job.baseMap.id,
    targetLanguage: job.targetLanguage,
    modelVersion: job.translationModelVersion,
  };
  const accessScope = sharedPublic ? 'shared_public' : 'principal_private';
  const principalHash = principalPrivate ? accessGrant.subjectHash : null;
  const jobId = await translationJobIdFor(job.translationMapId, principalHash);
  const objectKeys = translationStorageObjectKeys({
    jobId,
    baseMapId: job.baseMap.id,
    translationMapId: job.translationMapId,
    principalPrivate,
  });
  const storedBaseMap = await findBaseMapAtKey(env, job.baseMap.id, objectKeys.base);
  if (storedBaseMap.status === 'invalid') {
    return jsonResponse({ status: 'invalid', error: 'Cached BaseMap failed its identity binding.' }, 502);
  }
  if (storedBaseMap.baseMap
    && JSON.stringify(storedBaseMap.baseMap) !== JSON.stringify(job.baseMap)) {
    return jsonResponse({ status: 'invalid', error: 'Cached BaseMap conflicts with the canonical request.' }, 502);
  }
  const existingMap = await findTranslationAtKey(env, identity, objectKeys.translation, job.baseMap);
  if (existingMap.status === 'invalid') {
    return jsonResponse({ status: 'invalid', error: 'Cached TranslationMap failed its identity binding.' }, 502);
  }
  if (existingMap.translationMap && !principalPrivate) {
    return jsonResponse({ status: 'ready', translationMap: existingMap.translationMap });
  }

  const existingJob = await getTranslationJob(env, jobId);
  if (existingJob && (existingJob.translationMapId !== job.translationMapId
    || existingJob.baseMapId !== job.baseMap.id
    || existingJob.targetLanguage !== job.targetLanguage
    || existingJob.modelVersion !== job.translationModelVersion
    || existingJob.accessScope !== accessScope
    || existingJob.principalHash !== principalHash
    || (principalPrivate && (existingJob.provider !== job.baseMap.provider
      || existingJob.mediaId !== job.baseMap.mediaId)))) {
    return jsonResponse({ status: 'invalid', error: 'Translation job storage identity conflicts with the request.' }, 500);
  }
  if (existingMap.translationMap && privateJobMatchesGrant(existingJob, accessGrant)) {
    return jsonResponse({ status: 'ready', translationMap: existingMap.translationMap });
  }
  const existingPrivateExpired = principalPrivate
    && (!Number.isSafeInteger(existingJob?.expiresAt) || existingJob.expiresAt <= currentUnixSeconds());
  if (!existingPrivateExpired && existingJob?.status === 'ready') {
    const translationMap = await findTranslationAtKey(env, identity, objectKeys.translation, job.baseMap);
    if (translationMap.status === 'invalid') {
      return jsonResponse({ status: 'invalid', error: 'Cached TranslationMap failed its identity binding.' }, 502);
    }
    if (translationMap.translationMap) return jsonResponse({ status: 'ready', translationMap: translationMap.translationMap });
  }
  if (!existingPrivateExpired && existingJob?.status === 'queued') {
    if (translationJobNeedsRedispatch(existingJob)) {
      const dispatched = await dispatchTranslationJob(env, existingJob);
      if (!dispatched) {
        return jsonResponse({
          status: 'queued',
          jobId,
          error: 'queue_dispatch_failed',
          retryable: true,
        }, 503);
      }
    }
    return jsonResponse({ status: 'queued', jobId }, 202);
  }
  if (!existingPrivateExpired && existingJob?.status === 'running') {
    return jsonResponse({ status: existingJob.status, jobId }, 202);
  }

  await consumeProviderQuota(env, accessGrant);

  const expiresAt = principalPrivate
    ? currentUnixSeconds() + privateTranslationTtlSeconds(env)
    : null;
  const inserted = await env.DB.prepare(`
    INSERT INTO translation_jobs
      (id, translation_map_id, base_map_id, target_language, model_version,
       access_scope, principal_hash, provider, media_id, expires_at,
       status, attempts, error, created_at, updated_at)
    SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10,
      'failed', 0, 'staging_payload', unixepoch(), unixepoch()
    WHERE ?6 = 'shared_public' OR NOT EXISTS (
      SELECT 1 FROM private_translation_purge_tombstones WHERE job_id = ?1
    )
    ON CONFLICT(id) DO UPDATE SET
      translation_map_id = excluded.translation_map_id,
      base_map_id = excluded.base_map_id,
      target_language = excluded.target_language,
      model_version = excluded.model_version,
      access_scope = excluded.access_scope,
      principal_hash = excluded.principal_hash,
      provider = excluded.provider,
      media_id = excluded.media_id,
      expires_at = excluded.expires_at,
      status = 'failed', error = 'staging_payload',
      lease_token = NULL, lease_until = NULL, updated_at = unixepoch()
    WHERE (translation_jobs.status IN ('failed', 'ready') OR translation_jobs.expires_at <= unixepoch())
      AND (?6 = 'shared_public' OR NOT EXISTS (
        SELECT 1 FROM private_translation_purge_tombstones WHERE job_id = ?1
      ))
  `).bind(
    jobId,
    job.translationMapId,
    job.baseMap.id,
    job.targetLanguage,
    job.translationModelVersion,
    accessScope,
    principalHash,
    job.baseMap.provider,
    job.baseMap.mediaId,
    expiresAt,
  ).run();
  if (inserted.meta?.changes === 0) {
    const winner = await getTranslationJob(env, jobId);
    if (!winner) {
      return jsonResponse({ status: 'purging', retryable: true }, 503, { 'retry-after': '1' });
    }
    return jsonResponse({ status: winner.status || 'queued', jobId }, 202);
  }
  const storedRequest = {
    schemaVersion: 1,
    jobId,
    accessScope,
    expiresAt,
    baseMap: { id: job.baseMap.id, sourceLanguage: job.baseMap.sourceLanguage },
    translationMapId: job.translationMapId,
    targetLanguage: job.targetLanguage,
    translationModelVersion: job.translationModelVersion,
    paragraphs: job.paragraphs,
  };
  try {
    await env.STUDY_MAPS.put(objectKeys.base, JSON.stringify(job.baseMap), {
      httpMetadata: { contentType: 'application/json' },
    });
    await env.STUDY_MAPS.put(objectKeys.request, JSON.stringify(storedRequest), {
      httpMetadata: { contentType: 'application/json' },
    });
  } catch {
    await env.DB.prepare(`
      UPDATE translation_jobs
      SET status = 'failed', error = 'base_storage_failed', updated_at = unixepoch()
      WHERE id = ?1 AND status = 'failed'
    `).bind(jobId).run();
    return jsonResponse({
      status: 'failed',
      jobId,
      error: 'base_storage_failed',
      retryable: true,
    }, 503);
  }
  const staged = await env.DB.prepare(`
    UPDATE translation_jobs
    SET status = 'queued', error = NULL, updated_at = unixepoch()
    WHERE id = ?1 AND status = 'failed' AND error = 'staging_payload'
      AND access_scope = ?2
      AND (?2 = 'shared_public' OR (principal_hash = ?3 AND expires_at = ?4))
  `).bind(jobId, accessScope, principalHash, expiresAt).run();
  if (Number(staged.meta?.changes || 0) !== 1) {
    if (principalPrivate) {
      await env.STUDY_MAPS.delete([objectKeys.base, objectKeys.request]);
    }
    return jsonResponse({ status: 'failed', jobId, error: 'staging_raced', retryable: true }, 503);
  }
  const dispatched = await dispatchTranslationJob(env, {
    id: jobId,
    accessScope,
  });
  if (!dispatched) {
    return jsonResponse({
      status: 'queued',
      jobId,
      error: 'queue_dispatch_failed',
      retryable: true,
    }, 503);
  }
  return jsonResponse({ status: 'queued', jobId }, 202);
}

async function handleJobStatus(env, jobId, accessGrant = null) {
  if (!isMapId(jobId)) return jsonResponse({ error: 'Invalid job identity.' }, 400);
  const job = await getTranslationJob(env, jobId);
  if (!job) return jsonResponse({ status: 'missing' }, 404);
  const principalPrivate = job.accessScope === 'principal_private';
  if (principalPrivate) {
    const expectedJobId = job.principalHash
      ? await translationJobIdFor(job.translationMapId, job.principalHash)
      : null;
    if (expectedJobId !== job.id || !privateJobMatchesGrant(job, accessGrant)) {
      return missingTranslationResponse();
    }
  }
  if (translationJobNeedsRedispatch(job)) {
    const dispatched = await dispatchTranslationJob(env, job);
    if (!dispatched) {
      return jsonResponse({
        status: 'queued',
        jobId,
        error: 'queue_dispatch_failed',
        retryable: true,
      }, 503);
    }
    job.error = undefined;
    job.updatedAt = currentUnixSeconds();
  }
  let identity;
  try {
    identity = await validateLookupIdentity({
      translationMapId: job.translationMapId,
      baseMapId: job.baseMapId,
      targetLanguage: job.targetLanguage,
      translationModelVersion: job.modelVersion,
    }, { expectedModelVersion: expectedTranslationModelVersion(env) });
  } catch {
    return jsonResponse({ status: 'invalid', error: 'Translation job identity failed validation.' }, 500);
  }
  const objectKeys = translationStorageObjectKeys({
    jobId: job.id,
    baseMapId: identity.baseMapId,
    translationMapId: identity.translationMapId,
    principalPrivate,
  });
  let baseMap;
  if (principalPrivate) {
    const result = await findBaseMapAtKey(env, identity.baseMapId, objectKeys.base);
    if (!result.baseMap) {
      return result.status === 'invalid'
        ? jsonResponse({ status: 'invalid', error: 'Cached private BaseMap failed its job binding.' }, 502)
        : missingTranslationResponse();
    }
    if (result.baseMap.provider !== job.provider || result.baseMap.mediaId !== job.mediaId) {
      return jsonResponse({ status: 'invalid', error: 'Cached private BaseMap failed its job binding.' }, 502);
    }
    baseMap = result.baseMap;
  } else {
    const baseAccess = await requirePublicBaseMap(env, identity.baseMapId);
    if (baseAccess.response) return baseAccess.response;
    baseMap = baseAccess.baseMap;
  }
  if (job.status === 'ready') {
    const translationMap = await findTranslationAtKey(env, identity, objectKeys.translation, baseMap);
    if (translationMap.status === 'invalid') {
      return jsonResponse({ status: 'invalid', error: 'Cached TranslationMap failed its job binding.' }, 502);
    }
    if (translationMap.translationMap) return jsonResponse({ status: 'ready', translationMap: translationMap.translationMap });
  }
  return jsonResponse({ status: job.status, error: job.error || undefined, updatedAt: job.updatedAt });
}

function allowedOrigins(env) {
  const configured = String(env.ALLOWED_ORIGIN || '*').split(',').map((value) => value.trim()).filter(Boolean);
  return configured.length ? configured : ['*'];
}

function applyCorsPolicy(response, request, env, { blocked = false } = {}) {
  const headers = new Headers(response.headers);
  const origin = request.headers.get('origin');
  const configured = allowedOrigins(env);
  headers.set('vary', [headers.get('vary'), 'Origin'].filter(Boolean).join(', '));
  if (blocked) {
    headers.delete('access-control-allow-origin');
  } else if (configured.includes('*')) {
    headers.set('access-control-allow-origin', '*');
  } else if (origin && configured.includes(origin)) {
    headers.set('access-control-allow-origin', origin);
  } else {
    headers.delete('access-control-allow-origin');
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function routeFetch(request, env, dependencies = {}) {
  if (request.method === 'OPTIONS') return jsonResponse({}, 204);
  const url = new URL(request.url);
  if (request.method === 'GET' && url.pathname === '/health') {
    return jsonResponse({ ok: true, service: 'ecouter-study-map-api' });
  }
  const injectedDependencies = Object.keys(dependencies).length > 0;
  const accessScope = request.method === 'POST' && url.pathname === '/v1/study-maps/generate'
    ? 'translation:generate'
    : ((url.pathname === '/v1/acoustic/sessions'
      || url.pathname.startsWith('/v1/acoustic/sessions/')
      || url.pathname === '/v1/acoustic-maps/lookup'
      || url.pathname === '/v1/bilingual-alignment-maps/lookup')
      ? 'acoustic:write'
      : null);
  const accessGrant = accessScope && !injectedDependencies
    ? await authorizeProviderRequest(request, env, accessScope)
    : null;
  const isTranslationRead = (request.method === 'POST' && url.pathname === '/v1/study-maps/lookup')
    || (request.method === 'GET' && /^\/v1\/jobs\/[a-f0-9]{64}$/u.test(url.pathname));
  const translationReadGrant = isTranslationRead
    && request.headers.has('authorization')
    && !injectedDependencies
    ? await verifyAccessGrant(request, env, 'translation:generate')
    : null;
  const acousticDependencies = accessGrant ? {
    ...dependencies,
    accessGrant,
    chargeProviderQuota: () => consumeProviderQuota(env, accessGrant),
  } : dependencies;
  const acousticResponse = await handleAcousticRequest(request, env, acousticDependencies);
  if (acousticResponse) return acousticResponse;
  if (request.method === 'POST' && url.pathname === '/v1/study-maps/lookup') {
    return handleLookup(request, env, translationReadGrant);
  }
  if (request.method === 'POST' && url.pathname === '/v1/study-maps/generate') {
    return handleGenerate(request, env, accessGrant);
  }
  const match = url.pathname.match(/^\/v1\/jobs\/([a-f0-9]{64})$/u);
  if (request.method === 'GET' && match) return handleJobStatus(env, match[1], translationReadGrant);
  return jsonResponse({ error: 'Not found.' }, 404);
}

async function handleFetch(request, env, dependencies = {}) {
  const origin = request.headers.get('origin');
  const configured = allowedOrigins(env);
  if (origin && !configured.includes('*') && !configured.includes(origin)) {
    return applyCorsPolicy(jsonResponse({ error: 'Origin is not allowed.' }, 403), request, env, { blocked: true });
  }
  try {
    return applyCorsPolicy(await routeFetch(request, env, dependencies), request, env);
  } catch (error) {
    if (error instanceof AccessControlError) {
      return applyCorsPolicy(jsonResponse({
        error: error.code,
        message: error.message,
        details: error.details,
      }, error.status), request, env);
    }
    throw error;
  }
}

async function handleQueue(batch, env) {
  for (const message of batch.messages) {
    const envelope = message.body;
    const storageJobId = envelope.jobId || envelope.translationMapId;
    let leaseToken = null;
    try {
      if (!isMapId(storageJobId)) throw new Error('The queued translation job id is invalid.');
      const storedJob = await getTranslationJob(env, storageJobId);
      if (!storedJob) {
        message.ack();
        continue;
      }
      if (envelope.accessScope && envelope.accessScope !== storedJob.accessScope) {
        throw new Error('The queued translation access scope does not match its D1 job.');
      }
      const principalPrivate = storedJob.accessScope === 'principal_private';
      if (principalPrivate && (!Number.isSafeInteger(storedJob.expiresAt)
        || storedJob.expiresAt <= currentUnixSeconds())) {
        message.ack();
        continue;
      }
      const objectKeys = translationStorageObjectKeys({
        jobId: storageJobId,
        baseMapId: storedJob.baseMapId,
        translationMapId: storedJob.translationMapId,
        principalPrivate,
      });
      const requestObject = await env.STUDY_MAPS.get(objectKeys.request);
      let job = requestObject ? await requestObject.json() : null;
      if (!job && !principalPrivate && envelope.translationMapId && envelope.paragraphs) {
        // Backwards-compatible consumption of public messages dispatched before
        // the durable R2 outbox payload was introduced. Private queue messages
        // never fall back to transcript-bearing envelopes.
        job = envelope;
      }
      if (!job || Number(job.schemaVersion || 1) !== 1
        || (job.jobId && job.jobId !== storageJobId)
        || (job.accessScope && job.accessScope !== storedJob.accessScope)
        || (principalPrivate && job.expiresAt !== storedJob.expiresAt)) {
        throw new Error('The queued translation request payload is missing or invalid.');
      }
      const identity = await validateLookupIdentity({
        translationMapId: job.translationMapId,
        baseMapId: job.baseMap?.id,
        targetLanguage: job.targetLanguage,
        translationModelVersion: job.translationModelVersion,
      }, { expectedModelVersion: expectedTranslationModelVersion(env) });
      if (storedJob.translationMapId !== identity.translationMapId
        || storedJob.baseMapId !== identity.baseMapId
        || storedJob.targetLanguage !== identity.targetLanguage
        || storedJob.modelVersion !== identity.modelVersion) {
        throw new Error('The queued translation payload does not match its D1 job.');
      }
      if (principalPrivate) {
        const expectedJobId = storedJob.principalHash
          ? await translationJobIdFor(storedJob.translationMapId, storedJob.principalHash)
          : null;
        if (expectedJobId !== storageJobId || !storedJob.provider || !storedJob.mediaId) {
          throw new Error('The queued private translation job identity is invalid.');
        }
      } else if (storageJobId !== identity.translationMapId) {
        throw new Error('The queued shared translation job identity is invalid.');
      }
      const storedBaseMap = await findBaseMapAtKey(env, identity.baseMapId, objectKeys.base);
      if (!storedBaseMap.baseMap) {
        throw new Error(storedBaseMap.status === 'invalid'
          ? 'The queued BaseMap failed its identity binding.'
          : 'The queued BaseMap is missing.');
      }
      if (principalPrivate) {
        if (storedBaseMap.baseMap.provider !== storedJob.provider
          || storedBaseMap.baseMap.mediaId !== storedJob.mediaId) {
          throw new Error('The queued private BaseMap does not match its D1 job.');
        }
      } else if (!isPublicMediaAllowed(env, storedBaseMap.baseMap.provider, storedBaseMap.baseMap.mediaId)) {
        throw new Error('The queued media is not enabled for shared map generation.');
      }
      if (job.baseMap?.sourceLanguage !== storedBaseMap.baseMap.sourceLanguage) {
        throw new Error('The queued source language does not match the stored BaseMap.');
      }
      const existing = await findTranslationAtKey(env, identity, objectKeys.translation, storedBaseMap.baseMap);
      if (existing.status === 'invalid') {
        throw new Error('The cached TranslationMap failed its queued-job binding.');
      }
      if (existing.translationMap) {
        await env.DB.prepare(
          "UPDATE translation_jobs SET status = 'ready', updated_at = unixepoch() WHERE id = ?1",
        ).bind(storageJobId).run();
        message.ack();
        continue;
      }
      leaseToken = crypto.randomUUID();
      const leaseUntil = currentUnixSeconds() + TRANSLATION_JOB_LEASE_SECONDS;
      const lease = await env.DB.prepare(`
        UPDATE translation_jobs
        SET status = 'running', attempts = attempts + 1,
          lease_token = ?2, lease_until = ?3, updated_at = unixepoch()
        WHERE id = ?1
          AND (access_scope != 'principal_private' OR expires_at > unixepoch())
          AND (status = 'queued' OR (status = 'running' AND lease_until < unixepoch()))
      `).bind(storageJobId, leaseToken, leaseUntil).run();
      if (lease.meta?.changes === 0) {
        message.retry({ delaySeconds: 15 });
        continue;
      }
      const translations = await translateJob(env, job);
      const translationMap = createTranslationMap(job, translations);
      validateTranslationMapBinding(translationMap, identity, storedBaseMap.baseMap);
      await env.STUDY_MAPS.put(
        objectKeys.translation,
        JSON.stringify(translationMap),
        { httpMetadata: { contentType: 'application/json' } },
      );
      const completed = await env.DB.prepare(`
        UPDATE translation_jobs
        SET status = 'ready', error = NULL,
          lease_token = NULL, lease_until = NULL, updated_at = unixepoch()
        WHERE id = ?1 AND lease_token = ?2
          AND (access_scope != 'principal_private' OR expires_at > unixepoch())
      `).bind(storageJobId, leaseToken).run();
      if (principalPrivate && Number(completed.meta?.changes || 0) !== 1) {
        await env.STUDY_MAPS.delete(objectKeys.translation);
      }
      message.ack();
    } catch (error) {
      if (leaseToken) {
        await env.DB.prepare(`
          UPDATE translation_jobs
          SET status = ?3, error = ?4,
            lease_token = NULL, lease_until = NULL, updated_at = unixepoch()
          WHERE id = ?1 AND status = 'running' AND lease_token = ?2
        `).bind(
          storageJobId,
          leaseToken,
          message.attempts >= 3 ? 'failed' : 'queued',
          String(error?.message || error).slice(0, 500),
        ).run();
      }
      if (message.attempts >= 3) message.ack();
      else message.retry({ delaySeconds: Math.min(60, 5 * message.attempts) });
    }
  }
}

export async function purgeExpiredPrivateTranslations(env, now, { limit = 50 } = {}) {
  const totals = { privateTranslationsPurged: 0, privateTranslationObjectsDeleted: 0 };
  if (!env.DB || !env.STUDY_MAPS?.delete) return totals;
  const boundedLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  const candidates = await env.DB.prepare(`
    SELECT id FROM translation_jobs
    WHERE access_scope = 'principal_private' AND expires_at <= ?1
    ORDER BY expires_at ASC, id ASC LIMIT ?2
  `).bind(now, boundedLimit).all();
  for (const candidate of candidates.results || []) {
    if (!isMapId(candidate.id)) continue;
    const objectKeys = Object.values(privateTranslationObjectKeys(candidate.id));
    await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO private_translation_purge_tombstones (
          job_id, object_keys_json, created_at, updated_at
        )
        SELECT ?1, ?2, ?3, ?3
        WHERE EXISTS (
          SELECT 1 FROM translation_jobs
          WHERE id = ?1 AND access_scope = 'principal_private' AND expires_at <= ?4
        )
        ON CONFLICT(job_id) DO UPDATE SET
          object_keys_json = excluded.object_keys_json,
          updated_at = excluded.updated_at
      `).bind(candidate.id, JSON.stringify(objectKeys), now, now),
      env.DB.prepare(`
        DELETE FROM translation_jobs
        WHERE id = ?1 AND access_scope = 'principal_private' AND expires_at <= ?2
          AND EXISTS (
            SELECT 1 FROM private_translation_purge_tombstones WHERE job_id = ?1
          )
      `).bind(candidate.id, now),
    ]);
  }

  const tombstones = await env.DB.prepare(`
    SELECT job_id AS jobId, object_keys_json AS objectKeysJson
    FROM private_translation_purge_tombstones
    ORDER BY updated_at ASC LIMIT ?1
  `).bind(Math.min(500, boundedLimit * 2)).all();
  for (const tombstone of tombstones.results || []) {
    try {
      if (!isMapId(tombstone.jobId)) throw new Error('invalid_private_translation_tombstone');
      const expectedKeys = Object.values(privateTranslationObjectKeys(tombstone.jobId));
      const storedKeys = JSON.parse(tombstone.objectKeysJson || '[]');
      if (!Array.isArray(storedKeys)
        || storedKeys.length !== expectedKeys.length
        || storedKeys.some((key, index) => key !== expectedKeys[index])) {
        throw new Error('invalid_private_translation_tombstone');
      }
      await env.STUDY_MAPS.delete(expectedKeys);
      totals.privateTranslationObjectsDeleted += expectedKeys.length;
      const completed = await env.DB.prepare(
        'DELETE FROM private_translation_purge_tombstones WHERE job_id = ?1',
      ).bind(tombstone.jobId).run();
      if (Number(completed.meta?.changes || 0) === 1) totals.privateTranslationsPurged += 1;
    } catch (error) {
      await env.DB.prepare(`
        UPDATE private_translation_purge_tombstones
        SET last_error = ?2, updated_at = ?3 WHERE job_id = ?1
      `).bind(
        tombstone.jobId,
        String(error?.message || error || 'r2_delete_failed').slice(0, 300),
        now,
      ).run();
    }
  }
  return totals;
}

export async function purgeExpiredPrivateState(repository, mapStore, now) {
  const totals = { privatePurged: 0, privateObjectsDeleted: 0 };
  const candidates = await repository.listExpiredPrivateMapBundles(now, { limit: 50 });
  for (const candidate of candidates) await repository.stagePrivateMapPurge(candidate, now);
  const tombstones = await repository.listPrivateMapPurgeTombstones(100);
  for (const tombstone of tombstones) {
    try {
      totals.privateObjectsDeleted += await mapStore.deletePrivateMapObjects(
        tombstone.acousticMapId,
        tombstone.bilingualMapIds,
      );
      if (await repository.completePrivateMapPurge(tombstone.acousticMapId)) {
        totals.privatePurged += 1;
      }
    } catch (error) {
      await repository.markPrivateMapPurgeFailure(
        tombstone.acousticMapId,
        error?.code || error?.message || 'r2_delete_failed',
        now,
      );
    }
  }
  return totals;
}

async function runAcousticMaintenance(env, scheduledTime = Date.now()) {
  if (!env.DB) return { expired: 0, deleted: 0 };
  const repository = new D1AcousticRepository(env.DB);
  const mapStore = env.STUDY_MAPS ? new VersionedAcousticMapStore(env.STUDY_MAPS) : null;
  const totals = {
    expired: 0,
    deleted: 0,
    privatePurged: 0,
    privateObjectsDeleted: 0,
    privateTranslationsPurged: 0,
    privateTranslationObjectsDeleted: 0,
  };
  const now = Math.floor(scheduledTime / 1000);
  if (env.STUDY_MAPS) Object.assign(totals, await purgeExpiredPrivateTranslations(env, now));
  if (mapStore) Object.assign(totals, await purgeExpiredPrivateState(repository, mapStore, now));
  for (let batch = 0; batch < 5; batch += 1) {
    const result = await repository.cleanupExpiredSessions(now, { limit: 200 });
    totals.expired += result.expired;
    totals.deleted += result.deleted;
    if (result.deleted < 200) break;
  }
  if (mapStore) {
    const jobs = await repository.listMapJobsNeedingSnapshot(100);
    for (const job of jobs) {
      try {
        await repairAcousticSnapshot(repository, mapStore, {
          acousticMapId: job.id,
          ...job,
        });
      } catch {
        // A later cron invocation retries any job whose object_revision remains stale.
      }
    }
  }
  return totals;
}

export default {
  fetch(request, env) {
    // Cloudflare's third fetch argument is ExecutionContext, not dependency
    // overrides. Keep the injectable third argument private to direct test calls.
    return handleFetch(request, env);
  },
  queue: handleQueue,
  scheduled(controller, env, context) {
    context.waitUntil(runAcousticMaintenance(env, controller.scheduledTime));
  },
};
export { handleFetch, handleQueue, runAcousticMaintenance, translateJob };
