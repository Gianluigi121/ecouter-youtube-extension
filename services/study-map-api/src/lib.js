export const MAX_PARAGRAPHS = 500;
export const MAX_SOURCE_CHARACTERS = 80000;
export const MAX_QUEUE_PAYLOAD_BYTES = 90000;

export function jsonResponse(value, status = 200, extraHeaders = {}) {
  return new Response(status === 204 ? null : JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      ...extraHeaders,
    },
  });
}

export function isMapId(value) {
  return /^[a-f0-9]{64}$/u.test(String(value || ''));
}

export function sanitizeBaseMap(value) {
  if (!value || !isMapId(value.id) || !isMapId(value.fingerprint)) {
    throw new Error('The base map identity is invalid.');
  }
  if (!Array.isArray(value.paragraphs) || !value.paragraphs.length || value.paragraphs.length > MAX_PARAGRAPHS) {
    throw new Error(`A base map must contain 1–${MAX_PARAGRAPHS} paragraphs.`);
  }
  const paragraphs = value.paragraphs.map((paragraph) => {
    const start = Number(paragraph.start);
    const end = Number(paragraph.end);
    const words = Array.isArray(paragraph.words) ? paragraph.words.map((pair) => (
      [Number(pair?.[0]), Number(pair?.[1])]
    )) : [];
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || !words.length) {
      throw new Error('The base map contains invalid paragraph timing.');
    }
    if (words.some((pair) => !Number.isFinite(pair[0]) || !Number.isFinite(pair[1]) || pair[1] <= pair[0])) {
      throw new Error('The base map contains invalid word timing.');
    }
    return { start, end, words };
  });
  return {
    schemaVersion: Number(value.schemaVersion) || 2,
    mappingVersion: String(value.mappingVersion || ''),
    id: value.id,
    fingerprint: value.fingerprint,
    provider: String(value.provider || '').slice(0, 40),
    mediaId: String(value.mediaId || '').slice(0, 160),
    trackId: String(value.trackId || '').slice(0, 240),
    sourceLanguage: String(value.sourceLanguage || 'und').slice(0, 40),
    cueCount: Number(value.cueCount) || 0,
    tokenCount: Number(value.tokenCount) || 0,
    paragraphs,
  };
}

export function validateGenerationRequest(value) {
  if (!value || !isMapId(value.translationMapId)) {
    throw new Error('The translation map identity is invalid.');
  }
  const baseMap = sanitizeBaseMap(value.baseMap);
  if (!Array.isArray(value.paragraphs) || value.paragraphs.length !== baseMap.paragraphs.length) {
    throw new Error('Source paragraphs must match the base map.');
  }
  let characterCount = 0;
  const paragraphs = value.paragraphs.map((paragraph, index) => {
    const source = String(paragraph?.source || '').normalize('NFC').replace(/\s+/gu, ' ').trim();
    characterCount += source.length;
    if (!source) throw new Error(`Source paragraph ${index + 1} is empty.`);
    return {
      paragraphId: `${baseMap.id}:${index}`,
      source,
    };
  });
  if (characterCount > MAX_SOURCE_CHARACTERS) {
    throw new Error(`The transcript exceeds the ${MAX_SOURCE_CHARACTERS}-character limit.`);
  }
  const job = {
    baseMap,
    translationMapId: value.translationMapId,
    targetLanguage: String(value.targetLanguage || '').slice(0, 40),
    translationModelVersion: String(value.translationModelVersion || 'provider-v1').slice(0, 80),
    media: {
      provider: String(value.media?.provider || baseMap.provider).slice(0, 40),
      mediaId: String(value.media?.mediaId || baseMap.mediaId).slice(0, 160),
      title: String(value.media?.title || '').slice(0, 300),
    },
    paragraphs,
  };
  const compactQueuePayload = {
    baseMap: { id: job.baseMap.id, sourceLanguage: job.baseMap.sourceLanguage },
    translationMapId: job.translationMapId,
    targetLanguage: job.targetLanguage,
    translationModelVersion: job.translationModelVersion,
    paragraphs: job.paragraphs,
  };
  if (new TextEncoder().encode(JSON.stringify(compactQueuePayload)).byteLength > MAX_QUEUE_PAYLOAD_BYTES) {
    throw new Error('The transcript is too large for one translation job.');
  }
  return job;
}

export function translationObjectKey(id) {
  if (!isMapId(id)) throw new Error('Invalid translation map identity.');
  return `translations/${id}.json`;
}

export function baseObjectKey(id) {
  if (!isMapId(id)) throw new Error('Invalid base map identity.');
  return `base/${id}.json`;
}

export function createTranslationMap(job, translations) {
  if (!Array.isArray(translations) || translations.length !== job.paragraphs.length) {
    throw new Error('The translation provider returned the wrong number of paragraphs.');
  }
  return {
    schemaVersion: 1,
    modelVersion: job.translationModelVersion,
    id: job.translationMapId,
    baseMapId: job.baseMap.id,
    targetLanguage: job.targetLanguage,
    paragraphs: translations.map((text, index) => ({
      paragraphId: `${job.baseMap.id}:${index}`,
      text: String(text || '').trim(),
    })),
  };
}
