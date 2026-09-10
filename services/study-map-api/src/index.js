import {
  baseObjectKey,
  createTranslationMap,
  isMapId,
  jsonResponse,
  translationObjectKey,
  validateGenerationRequest,
} from './lib.js';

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
    const response = await fetch(env.DEEPL_API_URL || 'https://api-free.deepl.com/v2/translate', {
      method: 'POST',
      headers: {
        authorization: `DeepL-Auth-Key ${env.DEEPL_AUTH_KEY}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body,
    });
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
    const response = await fetch(env.TRANSLATION_API_URL, {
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
    });
    if (!response.ok) throw new Error(`Translation provider returned ${response.status}.`);
    const payload = await response.json();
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

async function findTranslation(env, id) {
  const object = await env.STUDY_MAPS.get(translationObjectKey(id));
  if (!object) return null;
  return object.json();
}

async function handleLookup(request, env) {
  const body = await request.json();
  if (!isMapId(body?.translationMapId)) return jsonResponse({ error: 'Invalid translation map identity.' }, 400);
  const translationMap = await findTranslation(env, body.translationMapId);
  return translationMap
    ? jsonResponse({ status: 'ready', translationMap })
    : jsonResponse({ status: 'missing' }, 404);
}

async function handleGenerate(request, env) {
  let job;
  try {
    job = validateGenerationRequest(await request.json());
  } catch (error) {
    return jsonResponse({ error: error.message }, 400);
  }

  const existingMap = await findTranslation(env, job.translationMapId);
  if (existingMap) return jsonResponse({ status: 'ready', translationMap: existingMap });

  const jobId = job.translationMapId;
  const existingJob = await env.DB.prepare(
    'SELECT status, error FROM translation_jobs WHERE id = ?1',
  ).bind(jobId).first();
  if (existingJob?.status === 'ready') {
    const translationMap = await findTranslation(env, job.translationMapId);
    if (translationMap) return jsonResponse({ status: 'ready', translationMap });
  }
  if (existingJob?.status === 'queued' || existingJob?.status === 'running') {
    return jsonResponse({ status: existingJob.status, jobId }, 202);
  }

  await env.STUDY_MAPS.put(baseObjectKey(job.baseMap.id), JSON.stringify(job.baseMap), {
    httpMetadata: { contentType: 'application/json' },
  });
  const inserted = await env.DB.prepare(`
    INSERT INTO translation_jobs
      (id, base_map_id, target_language, model_version, status, attempts, created_at, updated_at)
    VALUES (?1, ?2, ?3, ?4, 'queued', 0, unixepoch(), unixepoch())
    ON CONFLICT(id) DO UPDATE SET
      status = 'queued', error = NULL, updated_at = unixepoch()
    WHERE translation_jobs.status IN ('failed', 'ready')
  `).bind(
    jobId,
    job.baseMap.id,
    job.targetLanguage,
    job.translationModelVersion,
  ).run();
  if (inserted.meta?.changes === 0) {
    return jsonResponse({ status: existingJob?.status || 'queued', jobId }, 202);
  }
  await env.TRANSLATION_JOBS.send({
    baseMap: { id: job.baseMap.id, sourceLanguage: job.baseMap.sourceLanguage },
    translationMapId: job.translationMapId,
    targetLanguage: job.targetLanguage,
    translationModelVersion: job.translationModelVersion,
    paragraphs: job.paragraphs,
  });
  return jsonResponse({ status: 'queued', jobId }, 202);
}

async function handleJobStatus(env, jobId) {
  if (!isMapId(jobId)) return jsonResponse({ error: 'Invalid job identity.' }, 400);
  const job = await env.DB.prepare(
    'SELECT status, error, updated_at AS updatedAt FROM translation_jobs WHERE id = ?1',
  ).bind(jobId).first();
  if (!job) return jsonResponse({ status: 'missing' }, 404);
  if (job.status === 'ready') {
    const translationMap = await findTranslation(env, jobId);
    if (translationMap) return jsonResponse({ status: 'ready', translationMap });
  }
  return jsonResponse({ status: job.status, error: job.error || undefined, updatedAt: job.updatedAt });
}

async function handleFetch(request, env) {
  if (request.method === 'OPTIONS') return jsonResponse({}, 204);
  const url = new URL(request.url);
  if (request.method === 'GET' && url.pathname === '/health') {
    return jsonResponse({ ok: true, service: 'ecouter-study-map-api' });
  }
  if (request.method === 'POST' && url.pathname === '/v1/study-maps/lookup') {
    return handleLookup(request, env);
  }
  if (request.method === 'POST' && url.pathname === '/v1/study-maps/generate') {
    return handleGenerate(request, env);
  }
  const match = url.pathname.match(/^\/v1\/jobs\/([a-f0-9]{64})$/u);
  if (request.method === 'GET' && match) return handleJobStatus(env, match[1]);
  return jsonResponse({ error: 'Not found.' }, 404);
}

async function handleQueue(batch, env) {
  for (const message of batch.messages) {
    const job = message.body;
    try {
      const existing = await findTranslation(env, job.translationMapId);
      if (existing) {
        await env.DB.prepare(
          "UPDATE translation_jobs SET status = 'ready', updated_at = unixepoch() WHERE id = ?1",
        ).bind(job.translationMapId).run();
        message.ack();
        continue;
      }
      const lease = await env.DB.prepare(`
        UPDATE translation_jobs
        SET status = 'running', attempts = attempts + 1, updated_at = unixepoch()
        WHERE id = ?1
          AND (status = 'queued' OR (status = 'running' AND updated_at < unixepoch() - 180))
      `).bind(job.translationMapId).run();
      if (lease.meta?.changes === 0) {
        message.retry({ delaySeconds: 15 });
        continue;
      }
      const translations = await translateJob(env, job);
      const translationMap = createTranslationMap(job, translations);
      await env.STUDY_MAPS.put(
        translationObjectKey(job.translationMapId),
        JSON.stringify(translationMap),
        { httpMetadata: { contentType: 'application/json' } },
      );
      await env.DB.prepare(`
        UPDATE translation_jobs
        SET status = 'ready', error = NULL, updated_at = unixepoch()
        WHERE id = ?1
      `).bind(job.translationMapId).run();
      message.ack();
    } catch (error) {
      await env.DB.prepare(`
        UPDATE translation_jobs
        SET status = ?2, error = ?3, updated_at = unixepoch()
        WHERE id = ?1
      `).bind(
        job.translationMapId,
        message.attempts >= 3 ? 'failed' : 'queued',
        String(error?.message || error).slice(0, 500),
      ).run();
      if (message.attempts >= 3) message.ack();
      else message.retry({ delaySeconds: Math.min(60, 5 * message.attempts) });
    }
  }
}

export default { fetch: handleFetch, queue: handleQueue };
export { handleFetch, handleQueue, translateJob };
