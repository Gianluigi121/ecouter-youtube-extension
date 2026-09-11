export const MAX_PARAGRAPHS = 500;
export const MAX_SOURCE_CHARACTERS = 80000;
export const MAX_QUEUE_PAYLOAD_BYTES = 90000;
export const MAX_CANONICAL_CUES = 10_000;
export const BASE_MAP_SCHEMA_VERSION = 2;
export const TRANSLATION_MAP_SCHEMA_VERSION = 1;
export const DEFAULT_TRANSLATION_MODEL_VERSION = 'provider-v1';
export const MAX_LEGACY_REQUEST_BYTES = 256 * 1024;

const SUPPORTED_MAPPING_VERSION = /^(?:paragraph-v6|timing-map-v[1-9]\d*)$/u;

export async function readLimitedJson(request, maxBytes = MAX_LEGACY_REQUEST_BYTES) {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    const error = new Error('The request body is too large.');
    error.status = 413;
    throw error;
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
        const error = new Error('The request body is too large.');
        error.status = 413;
        throw error;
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
    const error = new Error('The request body is not valid JSON.');
    error.status = 400;
    throw error;
  }
}

export function jsonResponse(value, status = 200, extraHeaders = {}) {
  return new Response(status === 204 ? null : JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
      'access-control-allow-headers': [
        'content-type',
        'authorization',
        'x-ecouter-session-context',
        'x-ecouter-protocol-version',
        'x-ecouter-chunk-sequence',
        'x-ecouter-audio-encoding',
        'x-ecouter-sample-rate',
        'x-ecouter-channels',
        'x-ecouter-language-hint',
        'x-ecouter-sentence-complete',
        'x-ecouter-finalize-map',
        'x-ecouter-sample-start',
        'x-ecouter-media-time-start',
        'x-ecouter-media-time-end',
        'x-ecouter-playback-rate',
      ].join(', '),
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      ...extraHeaders,
    },
  });
}

export function isMapId(value) {
  return /^[a-f0-9]{64}$/u.test(String(value || ''));
}

export function publicMediaKey(provider, mediaId) {
  return `${String(provider || '').trim().toLocaleLowerCase('en')}:${String(mediaId || '').trim()}`;
}

export function isPublicMediaAllowed(env, provider, mediaId) {
  const requested = publicMediaKey(provider, mediaId);
  if (requested === ':') return false;
  const allowlist = String(env?.PUBLIC_MEDIA_ALLOWLIST || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const separator = entry.indexOf(':');
      return separator < 1
        ? ''
        : publicMediaKey(entry.slice(0, separator), entry.slice(separator + 1));
    })
    .filter(Boolean);
  return allowlist.includes(requested);
}

function legacyLanguageTag(value, fallback = 'und') {
  const candidate = String(value || '').trim().replaceAll('_', '-');
  if (!candidate) return fallback;
  try {
    return Intl.getCanonicalLocales(candidate)[0] || fallback;
  } catch {
    return fallback;
  }
}

function decodeCaptionText(value) {
  return String(value || '')
    .replace(/<br\s*\/?\s*>/giu, ' ')
    .replace(/<[^>]*>/gu, '')
    .replace(/&nbsp;/giu, ' ')
    .replace(/&amp;/giu, '&')
    .replace(/&lt;/giu, '<')
    .replace(/&gt;/giu, '>')
    .replace(/&quot;/giu, '"')
    .replace(/&#39;|&apos;/giu, "'")
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .trim();
}

async function sha256(value) {
  if (!globalThis.crypto?.subtle) throw new Error('SHA-256 is unavailable in this runtime.');
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(value || '')));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function primaryLanguage(value) {
  return legacyLanguageTag(value).split('-')[0].toLocaleLowerCase('en');
}

function wordTokens(text, language) {
  const value = String(text || '');
  if (!value.trim()) return [];
  const languageCode = primaryLanguage(language);
  if (!['zh', 'ja', 'th'].includes(languageCode) || /\s/u.test(value)) {
    return [...value.matchAll(/\S+/gu)].map((match) => match[0]);
  }
  if (typeof Intl.Segmenter !== 'function') return Array.from(value);
  const output = [];
  for (const part of new Intl.Segmenter(languageCode, { granularity: 'word' }).segment(value)) {
    const token = String(part.segment || '');
    if (!token.trim()) continue;
    if (part.isWordLike || !output.length) {
      output.push(token);
    } else {
      output[output.length - 1] += token;
    }
  }
  return output;
}

function joinWordTokens(tokens, language) {
  return ['zh', 'ja', 'th'].includes(primaryLanguage(language)) ? tokens.join('') : tokens.join(' ');
}

export function canonicalizeCaptionCues(value) {
  if (!Array.isArray(value) || !value.length || value.length > MAX_CANONICAL_CUES) {
    throw new Error(`canonicalCues must contain 1–${MAX_CANONICAL_CUES} timed cues.`);
  }
  const seen = new Set();
  return value.map((cue, index) => {
    const start = Number(cue?.start);
    const end = Number(cue?.end);
    const source = decodeCaptionText(cue?.source ?? cue?.text ?? cue?.french);
    if (!Number.isFinite(start) || start < 0 || !Number.isFinite(end) || end <= start || !source) {
      throw new Error(`canonicalCues[${index}] is invalid.`);
    }
    return {
      start: Math.round(start * 1000) / 1000,
      end: Math.round(end * 1000) / 1000,
      source,
    };
  }).sort((left, right) => left.start - right.start).filter((cue) => {
    const key = `${cue.start.toFixed(3)}\u0000${cue.source}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export async function captionFingerprintFor(canonicalCues) {
  return sha256(JSON.stringify(canonicalizeCaptionCues(canonicalCues)));
}

export async function baseMapIdFor(baseMap, fingerprint) {
  const layout = {
    cueCount: Number(baseMap.cueCount),
    tokenCount: Number(baseMap.tokenCount),
    paragraphs: (baseMap.paragraphs || []).map((paragraph) => ({
      start: Math.round(Number(paragraph.start) * 1000) / 1000,
      end: Math.round(Number(paragraph.end) * 1000) / 1000,
      words: (paragraph.words || []).map((pair) => ([
        Math.round(Number(pair?.[0]) * 1000) / 1000,
        Math.round(Number(pair?.[1]) * 1000) / 1000,
      ])),
    })),
  };
  return sha256([
    baseMap.provider || 'unknown',
    baseMap.mediaId || '',
    baseMap.trackId || '',
    legacyLanguageTag(baseMap.sourceLanguage),
    fingerprint,
    baseMap.mappingVersion,
    JSON.stringify(layout),
  ].join('\u0000'));
}

export async function translationMapIdFor(baseMapId, targetLanguage, modelVersion) {
  return sha256([
    baseMapId,
    legacyLanguageTag(targetLanguage),
    String(modelVersion || DEFAULT_TRANSLATION_MODEL_VERSION),
  ].join('\u0000'));
}

export async function translationJobIdFor(translationMapId, principalHash = null) {
  if (!isMapId(translationMapId)) throw new Error('Invalid translation map identity.');
  if (principalHash === null || principalHash === undefined) return translationMapId;
  if (!isMapId(principalHash)) throw new Error('Invalid private translation principal identity.');
  return sha256([
    'principal-private-translation-job-v1',
    translationMapId,
    principalHash,
  ].join('\u0000'));
}

export function sanitizeBaseMap(value) {
  if (!value || Number(value.schemaVersion) !== BASE_MAP_SCHEMA_VERSION
    || !isMapId(value.id) || !isMapId(value.fingerprint)) {
    throw new Error('The base map identity is invalid.');
  }
  const mappingVersion = String(value.mappingVersion || '');
  if (!SUPPORTED_MAPPING_VERSION.test(mappingVersion)) {
    throw new Error('The BaseMap mappingVersion is not supported by this service release.');
  }
  if (!Array.isArray(value.paragraphs) || !value.paragraphs.length || value.paragraphs.length > MAX_PARAGRAPHS) {
    throw new Error(`A base map must contain 1–${MAX_PARAGRAPHS} paragraphs.`);
  }
  const paragraphs = value.paragraphs.map((paragraph, index) => {
    const start = Number(paragraph.start);
    const end = Number(paragraph.end);
    const words = Array.isArray(paragraph.words) ? paragraph.words.map((pair) => (
      [Math.round(Number(pair?.[0]) * 1000) / 1000, Math.round(Number(pair?.[1]) * 1000) / 1000]
    )) : [];
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || !words.length) {
      throw new Error('The base map contains invalid paragraph timing.');
    }
    if (words.some((pair) => !Number.isFinite(pair[0]) || !Number.isFinite(pair[1]) || pair[1] <= pair[0])) {
      throw new Error('The base map contains invalid word timing.');
    }
    if (index && start < Number(value.paragraphs[index - 1]?.start)) {
      throw new Error('BaseMap paragraphs must be ordered by media time.');
    }
    return {
      start: Math.round(start * 1000) / 1000,
      end: Math.round(end * 1000) / 1000,
      words,
    };
  });
  const cueCount = Number(value.cueCount);
  const tokenCount = paragraphs.reduce((total, paragraph) => total + paragraph.words.length, 0);
  if (!Number.isSafeInteger(cueCount) || cueCount < 1 || Number(value.tokenCount) !== tokenCount) {
    throw new Error('The BaseMap cue/token counts are invalid.');
  }
  return {
    schemaVersion: BASE_MAP_SCHEMA_VERSION,
    mappingVersion,
    id: value.id,
    fingerprint: value.fingerprint,
    provider: String(value.provider || '').slice(0, 40),
    mediaId: String(value.mediaId || '').slice(0, 160),
    trackId: String(value.trackId || '').slice(0, 240),
    sourceLanguage: legacyLanguageTag(value.sourceLanguage),
    cueCount,
    tokenCount,
    paragraphs,
  };
}

function expectedParagraphSources(canonicalCues, baseMap) {
  const tokens = canonicalCues.flatMap((cue) => wordTokens(cue.source, baseMap.sourceLanguage));
  if (tokens.length !== baseMap.tokenCount) {
    throw new Error('canonicalCues tokenization does not match the BaseMap timing map.');
  }
  let offset = 0;
  return baseMap.paragraphs.map((paragraph) => {
    const count = paragraph.words.length;
    const source = joinWordTokens(tokens.slice(offset, offset + count), baseMap.sourceLanguage);
    offset += count;
    return source;
  });
}

export async function validateGenerationRequest(value, options = {}) {
  if (!value || !isMapId(value.translationMapId)) {
    throw new Error('The translation map identity is invalid.');
  }
  const baseMap = sanitizeBaseMap(value.baseMap);
  const canonicalCues = canonicalizeCaptionCues(value.canonicalCues);
  if (canonicalCues.length !== baseMap.cueCount) {
    throw new Error('canonicalCues do not match BaseMap.cueCount.');
  }
  const fingerprint = await captionFingerprintFor(canonicalCues);
  if (fingerprint !== baseMap.fingerprint) {
    throw new Error('The BaseMap caption fingerprint does not match canonicalCues.');
  }
  const baseMapId = await baseMapIdFor(baseMap, fingerprint);
  if (baseMapId !== baseMap.id) {
    throw new Error('The BaseMap id does not match its canonical identity.');
  }
  if (!Array.isArray(value.paragraphs) || value.paragraphs.length !== baseMap.paragraphs.length) {
    throw new Error('Source paragraphs must match the base map.');
  }
  const expectedSources = expectedParagraphSources(canonicalCues, baseMap);
  let characterCount = 0;
  const paragraphs = value.paragraphs.map((paragraph, index) => {
    const source = decodeCaptionText(paragraph?.source);
    characterCount += source.length;
    if (!source) throw new Error(`Source paragraph ${index + 1} is empty.`);
    if (source !== expectedSources[index]) {
      throw new Error(`Source paragraph ${index + 1} does not match canonicalCues.`);
    }
    if (paragraph?.paragraphId !== undefined && paragraph.paragraphId !== `${baseMap.id}:${index}`) {
      throw new Error(`Source paragraph ${index + 1} has the wrong paragraphId.`);
    }
    return {
      paragraphId: `${baseMap.id}:${index}`,
      source,
    };
  });
  if (characterCount > MAX_SOURCE_CHARACTERS) {
    throw new Error(`The transcript exceeds the ${MAX_SOURCE_CHARACTERS}-character limit.`);
  }
  const targetLanguage = legacyLanguageTag(value.targetLanguage);
  const translationModelVersion = String(value.translationModelVersion || DEFAULT_TRANSLATION_MODEL_VERSION).slice(0, 80);
  if (options.expectedModelVersion && translationModelVersion !== options.expectedModelVersion) {
    throw new Error('translationModelVersion is not enabled by this service release.');
  }
  const translationMapId = await translationMapIdFor(baseMap.id, targetLanguage, translationModelVersion);
  if (translationMapId !== value.translationMapId) {
    throw new Error('The TranslationMap id does not match its canonical identity.');
  }
  const job = {
    baseMap,
    translationMapId,
    targetLanguage,
    translationModelVersion,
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

export async function validateLookupIdentity(value, options = {}) {
  if (!value || !isMapId(value.baseMapId) || !isMapId(value.translationMapId)) {
    throw new Error('A BaseMap id and TranslationMap id are required.');
  }
  const targetLanguage = legacyLanguageTag(value.targetLanguage);
  const modelVersion = String(
    value.translationModelVersion || options.expectedModelVersion || DEFAULT_TRANSLATION_MODEL_VERSION,
  ).slice(0, 80);
  if (options.expectedModelVersion && modelVersion !== options.expectedModelVersion) {
    throw new Error('translationModelVersion is not enabled by this service release.');
  }
  const translationMapId = await translationMapIdFor(value.baseMapId, targetLanguage, modelVersion);
  if (translationMapId !== value.translationMapId) {
    throw new Error('The TranslationMap lookup identity is not canonical.');
  }
  return {
    translationMapId,
    baseMapId: value.baseMapId,
    targetLanguage,
    modelVersion,
  };
}

export function validateTranslationMapBinding(value, identity, baseMap = null) {
  if (!value || Number(value.schemaVersion) !== TRANSLATION_MAP_SCHEMA_VERSION
    || value.id !== identity.translationMapId
    || value.baseMapId !== identity.baseMapId
    || legacyLanguageTag(value.targetLanguage) !== identity.targetLanguage
    || String(value.modelVersion || '') !== identity.modelVersion
    || !Array.isArray(value.paragraphs)
    || value.paragraphs.length > MAX_PARAGRAPHS) {
    throw new Error('The cached TranslationMap does not match its requested identity.');
  }
  if (baseMap && (baseMap.id !== identity.baseMapId
    || value.paragraphs.length !== baseMap.paragraphs.length)) {
    throw new Error('The cached TranslationMap does not match its BaseMap paragraph layout.');
  }
  let characterCount = 0;
  const paragraphs = value.paragraphs.map((paragraph, index) => {
    if (paragraph?.paragraphId !== `${identity.baseMapId}:${index}`) {
      throw new Error('The cached TranslationMap paragraph binding is invalid.');
    }
    const text = decodeCaptionText(paragraph.text);
    characterCount += text.length;
    return { paragraphId: paragraph.paragraphId, text };
  });
  if (characterCount > MAX_SOURCE_CHARACTERS) {
    throw new Error('The cached TranslationMap is too large.');
  }
  return {
    schemaVersion: TRANSLATION_MAP_SCHEMA_VERSION,
    modelVersion: identity.modelVersion,
    id: identity.translationMapId,
    baseMapId: identity.baseMapId,
    targetLanguage: identity.targetLanguage,
    paragraphs,
  };
}

export function translationObjectKey(id) {
  if (!isMapId(id)) throw new Error('Invalid translation map identity.');
  return `translations/${id}.json`;
}

export function privateTranslationObjectKeys(jobId) {
  if (!isMapId(jobId)) throw new Error('Invalid private translation job identity.');
  const prefix = `private/translation-jobs/${jobId}`;
  return {
    base: `${prefix}/base.json`,
    request: `${prefix}/request.json`,
    translation: `${prefix}/translation.json`,
  };
}

export function translationRequestObjectKey(jobId) {
  if (!isMapId(jobId)) throw new Error('Invalid translation job identity.');
  return `translation-jobs/${jobId}/request.json`;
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
