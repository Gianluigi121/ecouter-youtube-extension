import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import test from 'node:test';

import {
  AcousticTranslationHttpProvider,
  CrossLingualAlignerHttpProvider,
  DeepgramNova3ChunkProvider,
  QwenForcedAlignerHttpProvider,
  createAcousticProviderRegistry,
} from '../src/acoustic-providers.js';

globalThis.crypto ||= webcrypto;

function chunk() {
  return {
    encoding: 'linear16',
    sampleRate: 16000,
    channels: 1,
    durationSeconds: 3,
    audio: new Uint8Array(96000),
  };
}

test('provider registry exposes honest unavailable capabilities without credentials', () => {
  const registry = createAcousticProviderRegistry({});
  const capabilities = registry.capabilities();
  assert.equal(capabilities.asr.available, false);
  assert.equal(capabilities.forcedAligner.available, false);
  assert.equal(capabilities.acousticTranslation.available, false);
  assert.equal(capabilities.crossLingualAligner.available, false);
  assert.equal(capabilities.transport.current, 'bounded_http_chunks');
});

test('provider registry enables only explicitly configured bilingual HTTP stages', () => {
  const registry = createAcousticProviderRegistry({
    ACOUSTIC_TRANSLATION_URL: 'https://provider.test/translate',
    ACOUSTIC_TRANSLATION_MODEL: 'translation-test-v1',
    CROSS_LINGUAL_ALIGNER_URL: 'https://provider.test/align',
    CROSS_LINGUAL_ALIGNER_MODEL: 'alignment-test-v1',
  }, { fetchImpl: async () => new Response('{}') });
  const capabilities = registry.capabilities();
  assert.equal(capabilities.asr.available, false);
  assert.equal(capabilities.acousticTranslation.available, true);
  assert.equal(capabilities.acousticTranslation.model, 'translation-test-v1');
  assert.equal(capabilities.crossLingualAligner.available, true);
  assert.equal(capabilities.crossLingualAligner.model, 'alignment-test-v1');
});

test('Deepgram adapter sends Nova-3 multilingual audio and validates words', async () => {
  let captured;
  const provider = new DeepgramNova3ChunkProvider({
    apiKey: 'test-only-key',
    fetchImpl: async (url, init) => {
      captured = { url: String(url), init };
      return new Response(JSON.stringify({
        metadata: { model_info: { name: 'nova-3' } },
        results: {
          utterances: [{ start: 0.05, end: 1.2, transcript: 'Bonjour le monde.' }],
          channels: [{
            detected_language: 'fr',
            language_confidence: 0.97,
            alternatives: [{
              transcript: 'Bonjour le monde.',
              words: [
                { word: 'bonjour', punctuated_word: 'Bonjour', start: 0.1, end: 0.45, confidence: 0.94 },
                { word: 'monde', punctuated_word: 'monde.', start: 0.8, end: 1.2, confidence: 0.91 },
              ],
            }],
          }],
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  const result = await provider.transcribeChunk({ chunk: chunk() });
  const url = new URL(captured.url);
  assert.equal(url.searchParams.get('model'), 'nova-3');
  assert.equal(url.searchParams.get('language'), 'multi');
  assert.equal(captured.init.headers.authorization, 'Token test-only-key');
  assert.equal(captured.init.body.byteLength, 96000);
  assert.equal(result.language, 'fr');
  assert.equal(result.words[1].text, 'monde.');
  assert.equal(result.providerVersion, 'deepgram:nova-3');
  assert.deepEqual(result.utteranceBoundaries, [1.2]);
});

test('Qwen adapter uses the documented JSON contract and is network-mockable', async () => {
  let body;
  const provider = new QwenForcedAlignerHttpProvider({
    url: 'https://aligner.test/v1/align',
    token: 'test-only-token',
    fetchImpl: async (_url, init) => {
      body = JSON.parse(init.body);
      return new Response(JSON.stringify({
        modelVersion: 'qwen3-forced-aligner-0.6b',
        words: [{ text: 'Bonjour.', start: 0.12, end: 0.5 }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  const result = await provider.alignChunk({
    chunk: chunk(),
    asr: {
      language: 'fr',
      words: [{ text: 'Bonjour.', start: 0.1, end: 0.55, confidence: 0.9 }],
    },
  });
  assert.equal(body.schemaVersion, 1);
  assert.equal(body.audio.sampleRate, 16000);
  assert.ok(body.audio.dataBase64.length > 1000);
  assert.equal(body.text, 'Bonjour.');
  assert.equal(result.words[0].start, 0.12);
  assert.match(result.providerVersion, /^qwen-aligner:/u);
});

test('translation and cross-lingual HTTP adapters validate token and span contracts', async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push({ url, body, authorization: init.headers.authorization });
    if (String(url).includes('translate')) {
      return new Response(JSON.stringify({
        modelVersion: 'translation-test-v1',
        targetTokens: [{ text: 'Hello everyone.' }],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      modelVersion: 'alignment-test-v1',
      links: [
        { source: ['s0'], target: ['t0'], confidence: 0.98 },
        { source: ['s1'], target: ['t1'], confidence: 0.95 },
      ],
    }), { status: 200 });
  };
  const translation = new AcousticTranslationHttpProvider({
    url: 'https://provider.test/translate',
    token: 'translation-token',
    model: 'translation-test-v1',
    fetchImpl,
  });
  const translated = await translation.translate({
    sourceLanguage: 'fr',
    targetLanguage: 'en',
    sourceWords: [{ id: 's0', text: 'Bonjour' }, { id: 's1', text: 'monde.' }],
  });
  const targetTokens = translated.targetTokens.map((token, index) => ({ ...token, id: `t${index}` }));
  assert.deepEqual(translated.targetTokens, [{ text: 'Hello' }, { text: 'everyone.' }]);
  const aligner = new CrossLingualAlignerHttpProvider({
    url: 'https://provider.test/align',
    token: 'alignment-token',
    model: 'alignment-test-v1',
    fetchImpl,
  });
  const aligned = await aligner.align({
    sourceLanguage: 'fr',
    targetLanguage: 'en',
    sourceWords: [{ id: 's0', text: 'Bonjour' }, { id: 's1', text: 'monde.' }],
    targetTokens,
  });
  assert.equal(requests[0].authorization, 'Bearer translation-token');
  assert.equal(requests[0].body.sourceWords[0].id, 's0');
  assert.equal(requests[1].authorization, 'Bearer alignment-token');
  assert.equal(requests[1].body.targetTokens[1].id, 't1');
  assert.deepEqual(aligned.links[0], { source: ['s0'], target: ['t0'], confidence: 0.98 });
});

test('configured provider model version mismatches are rejected', async () => {
  const provider = new AcousticTranslationHttpProvider({
    url: 'https://provider.test/translate',
    model: 'expected-v1',
    fetchImpl: async () => new Response(JSON.stringify({
      modelVersion: 'different-v2',
      targetTokens: [{ text: 'Hello' }],
    }), { status: 200 }),
  });
  await assert.rejects(() => provider.translate({
    sourceLanguage: 'fr',
    targetLanguage: 'en',
    sourceWords: [{ id: 's0', text: 'Bonjour' }],
  }), (error) => error.code === 'provider_version_mismatch');

  const missing = new AcousticTranslationHttpProvider({
    url: 'https://provider.test/translate',
    model: 'expected-v1',
    fetchImpl: async () => new Response(JSON.stringify({
      targetTokens: [{ text: 'Hello' }],
    }), { status: 200 }),
  });
  await assert.rejects(() => missing.translate({
    sourceLanguage: 'fr',
    targetLanguage: 'en',
    sourceWords: [{ id: 's0', text: 'Bonjour' }],
  }), (error) => error.code === 'provider_version_missing');
});

test('hung downstream providers are aborted before the chunk processing lease can expire', async () => {
  let observedSignal;
  const provider = new DeepgramNova3ChunkProvider({
    apiKey: 'test-only-key',
    timeoutMs: 20,
    fetchImpl: async (_url, init) => {
      observedSignal = init.signal;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    },
  });
  await assert.rejects(
    provider.transcribeChunk({ chunk: chunk() }),
    (error) => error.code === 'provider_timeout' && error.status === 504 && error.retryable === true,
  );
  assert.equal(observedSignal.aborted, true);
});
