import {
  ACOUSTIC_MAP_LEASE_SECONDS,
  AcousticProtocolError,
  normalizeLanguageTag,
} from './acoustic-protocol.js';

const DEFAULT_PROVIDER_TIMEOUT_MS = 3_500;
const MAX_PROVIDER_TIMEOUT_MS = Math.min(4_000, (ACOUSTIC_MAP_LEASE_SECONDS * 1000) - 1_000);

/**
 * @typedef {Object} ChunkAsrProvider
 * @property {() => Object} capability
 * @property {(input: Object) => Promise<Object>} transcribeChunk
 */

/**
 * @typedef {Object} ForcedAlignerProvider
 * @property {() => Object} capability
 * @property {(input: Object) => Promise<Object>} alignChunk
 */

/**
 * @typedef {{ fuse(input: Object): Promise<Object> }} TranscriptReconciler
 * @typedef {{ translate(input: Object): Promise<Object> }} AcousticTranslationProvider
 * @typedef {{ align(input: Object): Promise<Object> }} CrossLingualAligner
 */

export class AcousticProviderError extends Error {
  constructor(code, message, { status = 502, retryable = true, provider = 'unknown' } = {}) {
    super(message);
    this.name = 'AcousticProviderError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
    this.provider = provider;
  }
}

export class UnavailableAcousticProvider {
  constructor(kind, reason = 'not_configured') {
    this.kind = kind;
    this.reason = reason;
  }

  capability() {
    return {
      kind: this.kind,
      available: false,
      reason: this.reason,
      identityVersion: `${this.kind}:unavailable`,
    };
  }

  async transcribeChunk() {
    throw new AcousticProviderError('provider_unavailable', `${this.kind} is not configured.`, {
      status: 503,
      retryable: false,
      provider: this.kind,
    });
  }

  async alignChunk() {
    return null;
  }

  async fuse() {
    throw new AcousticProviderError('provider_unavailable', `${this.kind} is not configured.`, {
      status: 503,
      retryable: false,
      provider: this.kind,
    });
  }

  async translate() {
    throw new AcousticProviderError('provider_unavailable', `${this.kind} is not configured.`, {
      status: 503,
      retryable: false,
      provider: this.kind,
    });
  }

  async align() {
    throw new AcousticProviderError('provider_unavailable', `${this.kind} is not configured.`, {
      status: 503,
      retryable: false,
      provider: this.kind,
    });
  }
}

function providerVersion(value, fallback) {
  const text = String(value || fallback).normalize('NFC').trim();
  return text.slice(0, 100) || fallback;
}

function providerLanguage(value, provider) {
  try {
    return normalizeLanguageTag(value, `${provider} language`);
  } catch {
    throw new AcousticProviderError('invalid_provider_response', `${provider} returned an invalid language tag.`, {
      provider,
      retryable: false,
    });
  }
}

function assertConfiguredModelVersion(payload, configured, provider) {
  if (payload?.modelVersion === undefined) {
    throw new AcousticProviderError(
      'provider_version_missing',
      `${provider} did not attest its configured modelVersion.`,
      { provider, retryable: false },
    );
  }
  const returned = providerVersion(payload.modelVersion, '');
  if (returned !== configured) {
    throw new AcousticProviderError(
      'provider_version_mismatch',
      `${provider} returned modelVersion ${returned}; ${configured} was configured.`,
      { provider, retryable: false },
    );
  }
}

function providerTimeout(value) {
  const timeout = Number(value ?? DEFAULT_PROVIDER_TIMEOUT_MS);
  if (!Number.isFinite(timeout) || timeout < 10 || timeout > MAX_PROVIDER_TIMEOUT_MS) {
    throw new TypeError(`Provider timeout must be between 10 and ${MAX_PROVIDER_TIMEOUT_MS} milliseconds.`);
  }
  return Math.floor(timeout);
}

async function fetchProviderJson({ url, init, fetchImpl, provider, failureLabel, timeoutMs }) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), providerTimeout(timeoutMs));
  try {
    const response = await fetchImpl(url, { ...init, signal: controller.signal });
    if (!response.ok) {
      throw new AcousticProviderError('provider_http_error', `${failureLabel} returned HTTP ${response.status}.`, {
        provider,
        retryable: response.status === 408 || response.status === 429 || response.status >= 500,
      });
    }
    try {
      return await response.json();
    } catch {
      throw new AcousticProviderError('invalid_provider_response', `${failureLabel} returned invalid JSON.`, {
        provider,
        retryable: false,
      });
    }
  } catch (error) {
    if (error instanceof AcousticProviderError) throw error;
    if (controller.signal.aborted) {
      throw new AcousticProviderError('provider_timeout', `${failureLabel} exceeded its processing deadline.`, {
        provider,
        status: 504,
        retryable: true,
      });
    }
    throw new AcousticProviderError('provider_network_error', `${failureLabel} could not be reached.`, {
      provider,
    });
  } finally {
    clearTimeout(timeout);
  }
}

async function providerJsonRequest({ url, token, body, fetchImpl, provider, failureLabel, timeoutMs }) {
  return fetchProviderJson({
    url,
    fetchImpl,
    provider,
    failureLabel,
    timeoutMs,
    init: {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    },
  });
}

function validateProviderWords(value, provider, durationSeconds) {
  if (!Array.isArray(value)) {
    throw new AcousticProviderError('invalid_provider_response', `${provider} did not return a word array.`, {
      provider,
      retryable: false,
    });
  }
  const words = value.map((word, index) => {
    const text = String(word?.punctuated_word || word?.text || word?.word || '').normalize('NFC').trim();
    const start = Number(word?.start);
    const end = Number(word?.end);
    const confidenceValue = word?.confidence === undefined ? undefined : Number(word.confidence);
    if (!text || !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start
      || end > durationSeconds + 0.75
      || (confidenceValue !== undefined && (!Number.isFinite(confidenceValue) || confidenceValue < 0 || confidenceValue > 1))) {
      throw new AcousticProviderError('invalid_provider_response', `${provider} returned invalid word ${index}.`, {
        provider,
        retryable: false,
      });
    }
    return {
      text,
      start,
      end,
      confidence: confidenceValue,
      language: word?.language ? providerLanguage(word.language, provider) : undefined,
    };
  });
  for (let index = 1; index < words.length; index += 1) {
    if (words[index].start < words[index - 1].start) {
      throw new AcousticProviderError('invalid_provider_response', `${provider} returned non-monotonic word times.`, {
        provider,
        retryable: false,
      });
    }
  }
  return words;
}

export class DeepgramNova3ChunkProvider {
  constructor({ apiKey, apiUrl = 'https://api.deepgram.com/v1/listen', model = 'nova-3', fetchImpl = fetch, timeoutMs } = {}) {
    if (!apiKey) throw new TypeError('DeepgramNova3ChunkProvider requires apiKey.');
    this.apiKey = apiKey;
    this.apiUrl = apiUrl;
    this.model = model;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = providerTimeout(timeoutMs);
  }

  capability() {
    return {
      kind: 'chunk_asr',
      provider: 'deepgram',
      model: this.model,
      identityVersion: `deepgram:${this.model}`,
      transport: 'http_prerecorded_chunks',
      available: true,
      timingAuthority: 'estimated',
    };
  }

  async transcribeChunk({ chunk }) {
    const url = new URL(this.apiUrl);
    url.searchParams.set('model', this.model);
    url.searchParams.set('language', 'multi');
    url.searchParams.set('punctuate', 'true');
    url.searchParams.set('smart_format', 'true');
    url.searchParams.set('utterances', 'true');
    if (chunk.encoding === 'linear16') {
      url.searchParams.set('encoding', 'linear16');
      url.searchParams.set('sample_rate', String(chunk.sampleRate));
      url.searchParams.set('channels', String(chunk.channels));
    }
    const payload = await fetchProviderJson({
      url,
      fetchImpl: this.fetchImpl,
      provider: 'deepgram',
      failureLabel: 'Deepgram',
      timeoutMs: this.timeoutMs,
      init: {
        method: 'POST',
        headers: {
          authorization: `Token ${this.apiKey}`,
          'content-type': chunk.encoding === 'wav' ? 'audio/wav' : 'application/octet-stream',
        },
        body: chunk.audio,
      },
    });
    const channel = payload?.results?.channels?.[0];
    const alternative = channel?.alternatives?.[0];
    if (!alternative || !Array.isArray(alternative.words)) {
      throw new AcousticProviderError('invalid_provider_response', 'Deepgram returned no transcription alternative.', {
        provider: 'deepgram',
        retryable: false,
      });
    }
    const languageCounts = alternative.words.reduce((counts, word) => {
      if (word?.language) counts.set(word.language, (counts.get(word.language) || 0) + 1);
      return counts;
    }, new Map());
    const dominantWordLanguage = [...languageCounts.entries()].sort((left, right) => right[1] - left[1])[0];
    const detectedLanguage = channel.detected_language
      || alternative.detected_language
      || payload?.results?.detected_language
      || alternative.languages?.[0]
      || dominantWordLanguage?.[0];
    const detectedConfidence = Number(channel.language_confidence ?? alternative.language_confidence);
    const utteranceBoundaries = (payload?.results?.utterances || [])
      .map((utterance) => Number(utterance?.end))
      .filter((value) => Number.isFinite(value) && value >= 0 && value <= chunk.durationSeconds + 0.05);
    return {
      provider: 'deepgram',
      providerVersion: `deepgram:${providerVersion(payload?.metadata?.model_info?.name || this.model, this.model)}`,
      transcript: String(alternative.transcript || '').normalize('NFC').trim(),
      language: detectedLanguage ? providerLanguage(detectedLanguage, 'deepgram') : 'und',
      languageConfidence: Number.isFinite(detectedConfidence) && detectedConfidence >= 0 && detectedConfidence <= 1
        ? detectedConfidence
        : (dominantWordLanguage ? dominantWordLanguage[1] / Math.max(1, alternative.words.length) : 0),
      words: validateProviderWords(alternative.words, 'deepgram', chunk.durationSeconds),
      utteranceBoundaries,
      speechFinal: Boolean(payload?.speech_final || payload?.results?.speech_final),
      final: true,
    };
  }
}

function encodeBase64(bytes) {
  let binary = '';
  const blockSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += blockSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + blockSize));
  }
  return btoa(binary);
}

export class QwenForcedAlignerHttpProvider {
  constructor({ url, token, model = 'qwen3-forced-aligner-0.6b', fetchImpl = fetch, timeoutMs } = {}) {
    if (!url) throw new TypeError('QwenForcedAlignerHttpProvider requires url.');
    this.url = url;
    this.token = token;
    this.model = model;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = providerTimeout(timeoutMs);
  }

  capability() {
    return {
      kind: 'forced_aligner',
      provider: 'qwen-http',
      model: this.model,
      identityVersion: `qwen-aligner:${this.model}`,
      available: true,
      authenticated: Boolean(this.token),
      timingAuthority: 'verified_candidate',
    };
  }

  async alignChunk({ chunk, asr }) {
    if (!asr.words.length) return null;
    const payload = await providerJsonRequest({
      url: this.url,
      token: this.token,
      fetchImpl: this.fetchImpl,
      provider: 'qwen-http',
      failureLabel: 'The Qwen aligner',
      timeoutMs: this.timeoutMs,
      body: {
        schemaVersion: 1,
        model: this.model,
        audio: {
          encoding: chunk.encoding,
          sampleRate: chunk.sampleRate,
          channels: chunk.channels,
          dataBase64: encodeBase64(chunk.audio),
        },
        text: asr.words.map((word) => word.text).join(' '),
        language: asr.language,
      },
    });
    assertConfiguredModelVersion(payload, this.model, 'qwen-http');
    return {
      provider: 'qwen-http',
      providerVersion: `qwen-aligner:${this.model}`,
      words: validateProviderWords(payload.words, 'qwen-http', chunk.durationSeconds),
    };
  }
}

function validateTargetTokenResponse(value, provider) {
  if (!Array.isArray(value) || !value.length || value.length > 2_000) {
    throw new AcousticProviderError('invalid_provider_response', `${provider} did not return a bounded targetTokens array.`, {
      provider,
      retryable: false,
    });
  }
  const tokens = value.flatMap((token, index) => {
    const text = String(typeof token === 'string' ? token : token?.text || '').normalize('NFC').trim();
    if (!text || text.length > 300) {
      throw new AcousticProviderError('invalid_provider_response', `${provider} returned invalid target token ${index}.`, {
        provider,
        retryable: false,
      });
    }
    return text.split(/\s+/u).filter(Boolean).map((part) => ({ text: part }));
  });
  if (tokens.length > 2_000) {
    throw new AcousticProviderError('invalid_provider_response', `${provider} returned too many display tokens.`, {
      provider,
      retryable: false,
    });
  }
  return tokens;
}

export class AcousticTranslationHttpProvider {
  constructor({ url, token, model = 'acoustic-translation-v1', fetchImpl = fetch, timeoutMs } = {}) {
    if (!url) throw new TypeError('AcousticTranslationHttpProvider requires url.');
    this.url = url;
    this.token = token;
    this.model = model;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = providerTimeout(timeoutMs);
  }

  capability() {
    return {
      kind: 'acoustic_translation',
      provider: 'translation-http',
      model: this.model,
      available: true,
      authenticated: Boolean(this.token),
      output: 'target_tokens',
    };
  }

  async translate({ sourceWords, sourceLanguage, targetLanguage }) {
    const payload = await providerJsonRequest({
      url: this.url,
      token: this.token,
      fetchImpl: this.fetchImpl,
      provider: 'translation-http',
      failureLabel: 'The acoustic translation provider',
      timeoutMs: this.timeoutMs,
      body: {
        schemaVersion: 1,
        model: this.model,
        sourceLanguage,
        targetLanguage,
        sourceWords: sourceWords.map(({ id, text }) => ({ id, text })),
      },
    });
    assertConfiguredModelVersion(payload, this.model, 'translation-http');
    return {
      provider: 'translation-http',
      providerVersion: `translation-http:${this.model}`,
      targetTokens: validateTargetTokenResponse(payload.targetTokens, 'translation-http'),
    };
  }
}

function validateSpanLinks(value, sourceWords, targetTokens, provider) {
  if (!Array.isArray(value) || !value.length || value.length > 5_000) {
    throw new AcousticProviderError('invalid_provider_response', `${provider} did not return a bounded links array.`, {
      provider,
      retryable: false,
    });
  }
  const sourceIds = new Set(sourceWords.map((word) => word.id));
  const targetIds = new Set(targetTokens.map((token) => token.id));
  return value.map((link, index) => {
    const source = Array.isArray(link?.source) ? [...new Set(link.source.map(String))] : [];
    const target = Array.isArray(link?.target) ? [...new Set(link.target.map(String))] : [];
    const confidence = Number(link?.confidence);
    if (!source.length || !target.length
      || source.some((id) => !sourceIds.has(id))
      || target.some((id) => !targetIds.has(id))
      || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      throw new AcousticProviderError('invalid_provider_response', `${provider} returned invalid span link ${index}.`, {
        provider,
        retryable: false,
      });
    }
    return { source, target, confidence };
  });
}

export class CrossLingualAlignerHttpProvider {
  constructor({ url, token, model = 'cross-lingual-aligner-v1', fetchImpl = fetch, timeoutMs } = {}) {
    if (!url) throw new TypeError('CrossLingualAlignerHttpProvider requires url.');
    this.url = url;
    this.token = token;
    this.model = model;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = providerTimeout(timeoutMs);
  }

  capability() {
    return {
      kind: 'cross_lingual_aligner',
      provider: 'cross-lingual-http',
      model: this.model,
      available: true,
      authenticated: Boolean(this.token),
      output: 'many_to_many_span_links',
    };
  }

  async align({ sourceWords, targetTokens, sourceLanguage, targetLanguage }) {
    const payload = await providerJsonRequest({
      url: this.url,
      token: this.token,
      fetchImpl: this.fetchImpl,
      provider: 'cross-lingual-http',
      failureLabel: 'The cross-lingual aligner',
      timeoutMs: this.timeoutMs,
      body: {
        schemaVersion: 1,
        model: this.model,
        sourceLanguage,
        targetLanguage,
        sourceWords: sourceWords.map(({ id, text }) => ({ id, text })),
        targetTokens: targetTokens.map(({ id, text }) => ({ id, text })),
      },
    });
    assertConfiguredModelVersion(payload, this.model, 'cross-lingual-http');
    return {
      provider: 'cross-lingual-http',
      providerVersion: `cross-lingual-http:${this.model}`,
      links: validateSpanLinks(payload.links, sourceWords, targetTokens, 'cross-lingual-http'),
    };
  }
}

export function createAcousticProviderRegistry(env, { fetchImpl = fetch } = {}) {
  const timeoutMs = providerTimeout(env.ACOUSTIC_PROVIDER_TIMEOUT_MS || DEFAULT_PROVIDER_TIMEOUT_MS);
  const asr = env.DEEPGRAM_API_KEY
    ? new DeepgramNova3ChunkProvider({
      apiKey: env.DEEPGRAM_API_KEY,
      apiUrl: env.DEEPGRAM_API_URL,
      model: env.DEEPGRAM_MODEL || 'nova-3',
      fetchImpl,
      timeoutMs,
    })
    : new UnavailableAcousticProvider('chunk_asr');
  const aligner = env.QWEN_ALIGNER_URL
    ? new QwenForcedAlignerHttpProvider({
      url: env.QWEN_ALIGNER_URL,
      token: env.QWEN_ALIGNER_TOKEN,
      model: env.QWEN_ALIGNER_MODEL || 'qwen3-forced-aligner-0.6b',
      fetchImpl,
      timeoutMs,
    })
    : new UnavailableAcousticProvider('forced_aligner');
  const translationProvider = env.ACOUSTIC_TRANSLATION_URL
    ? new AcousticTranslationHttpProvider({
      url: env.ACOUSTIC_TRANSLATION_URL,
      token: env.ACOUSTIC_TRANSLATION_TOKEN,
      model: env.ACOUSTIC_TRANSLATION_MODEL || 'acoustic-translation-v1',
      fetchImpl,
      timeoutMs,
    })
    : new UnavailableAcousticProvider('acoustic_translation');
  const crossLingualAligner = env.CROSS_LINGUAL_ALIGNER_URL
    ? new CrossLingualAlignerHttpProvider({
      url: env.CROSS_LINGUAL_ALIGNER_URL,
      token: env.CROSS_LINGUAL_ALIGNER_TOKEN,
      model: env.CROSS_LINGUAL_ALIGNER_MODEL || 'cross-lingual-aligner-v1',
      fetchImpl,
      timeoutMs,
    })
    : new UnavailableAcousticProvider('cross_lingual_aligner');
  return {
    asr,
    aligner,
    transcriptReconciler: new UnavailableAcousticProvider('transcript_reconciler'),
    translationProvider,
    crossLingualAligner,
    capabilities() {
      return {
        transport: {
          current: 'bounded_http_chunks',
          minChunkSeconds: 3,
          minFinalChunkSeconds: 0.5,
          minEpochBoundaryChunkSeconds: 0.5,
          maxChunkSeconds: 6,
          windowLeaseSeconds: ACOUSTIC_MAP_LEASE_SECONDS,
          providerTimeoutMs: timeoutMs,
          websocketUpgradePlanned: true,
        },
        asr: asr.capability(),
        forcedAligner: aligner.capability(),
        transcriptReconciler: this.transcriptReconciler.capability(),
        acousticTranslation: this.translationProvider.capability(),
        crossLingualAligner: this.crossLingualAligner.capability(),
      };
    },
  };
}

export function providerErrorResponse(error) {
  if (error instanceof AcousticProviderError) {
    return {
      status: error.status,
      body: {
        error: error.code,
        message: error.message,
        provider: error.provider,
        retryable: error.retryable,
        degraded: true,
      },
    };
  }
  if (error instanceof AcousticProtocolError) throw error;
  return {
    status: 502,
    body: {
      error: 'provider_failure',
      message: 'The acoustic provider failed without a usable result.',
      retryable: true,
      degraded: true,
    },
  };
}
