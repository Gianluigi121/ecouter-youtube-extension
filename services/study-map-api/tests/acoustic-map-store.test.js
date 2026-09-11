import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import test from 'node:test';

import { VersionedAcousticMapStore } from '../src/acoustic-map-store.js';
import {
  acousticMapIdFor,
  bilingualAlignmentMapIdFor,
} from '../src/acoustic-protocol.js';

globalThis.crypto ||= webcrypto;

class MemoryBucket {
  constructor() {
    this.values = new Map();
    this.versions = new Map();
  }

  async get(key) {
    if (!this.values.has(key)) return null;
    const value = this.values.get(key);
    return { json: async () => JSON.parse(value), etag: String(this.versions.get(key)) };
  }

  async put(key, value, options = {}) {
    const currentEtag = this.values.has(key) ? String(this.versions.get(key)) : null;
    if (options.onlyIf?.etagDoesNotMatch === '*' && currentEtag !== null) return null;
    if (options.onlyIf?.etagMatches && options.onlyIf.etagMatches !== currentEtag) return null;
    this.values.set(key, String(value));
    const etag = (this.versions.get(key) || 0) + 1;
    this.versions.set(key, etag);
    return { etag: String(etag) };
  }

  async list({ prefix }) {
    return {
      objects: [...this.values.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key })),
      truncated: false,
    };
  }

  async delete(keys) {
    for (const key of (Array.isArray(keys) ? keys : [keys])) {
      this.values.delete(key);
      this.versions.delete(key);
    }
  }
}

async function acousticMap() {
  const identity = {
    provider: 'youtube',
    videoId: 'video-store-test',
    audioTrackId: 'original:fr',
    durationSeconds: 120,
    durationBucket: 120,
    audioFingerprint: 'd'.repeat(64),
    fingerprintVersion: 'acoustic-features-v1',
  };
  const versions = {
    pipelineVersion: 'acoustic-v1',
    asrVersion: 'asr-test-v1',
    alignerVersion: 'none-v1',
  };
  return {
    schemaVersion: 1,
    pipelineVersion: versions.pipelineVersion,
    id: await acousticMapIdFor(identity, versions),
    identity,
    access: { scope: 'shared_public', principalHash: null },
    versions: {
      asrVersion: versions.asrVersion,
      alignerVersion: versions.alignerVersion,
    },
    sourceLanguage: 'fr',
    languageConfidence: 0.9,
    status: 'estimated',
    revision: 1,
    complete: false,
    words: [{
      id: 'e0:c0:w0',
      text: 'Bonjour.',
      start: 4.1,
      end: 4.7,
      confidence: 0.9,
      provenance: ['asr-test:v1'],
    }],
    paragraphs: [],
  };
}

test('R2 adapter stores immutable AcousticMap and BilingualAlignmentMap revisions', async () => {
  const store = new VersionedAcousticMapStore(new MemoryBucket());
  const acoustic = await acousticMap();
  let stored = await store.putAcousticMap(acoustic);
  assert.equal(stored.created, true);
  assert.deepEqual(await store.getAcousticMap(acoustic.id, 1), acoustic);
  assert.deepEqual(await store.getAcousticMap(acoustic.id), acoustic);

  stored = await store.putAcousticMap(acoustic);
  assert.equal(stored.created, false);
  await assert.rejects(() => store.putAcousticMap({
    ...acoustic,
    words: [{ ...acoustic.words[0], text: 'Changed.' }],
  }), (error) => error.code === 'revision_conflict');
  const acousticRevision2 = {
    ...acoustic,
    revision: 2,
    words: [{ ...acoustic.words[0], confidence: 0.95 }],
  };
  await store.putAcousticMap(acousticRevision2);
  await store.putAcousticMap(acoustic);
  assert.equal((await store.getAcousticMap(acoustic.id)).revision, 2);

  const bilingualIdentity = {
    acousticMapId: acoustic.id,
    targetLanguage: 'en',
    translationModelVersion: 'translation-test-v1',
    alignmentModelVersion: 'alignment-test-v1',
  };
  const bilingual = {
    schemaVersion: 1,
    id: await bilingualAlignmentMapIdFor(bilingualIdentity),
    ...bilingualIdentity,
    revision: 1,
    complete: false,
    targetTokens: [{ id: 'e0:c0:t0', text: 'Hello.' }],
    links: [{ source: ['e0:c0:w0'], target: ['e0:c0:t0'], confidence: 0.95 }],
  };
  await store.putBilingualAlignmentMap(bilingual);
  assert.deepEqual(await store.getBilingualAlignmentMap(bilingual.id, 1), bilingual);
  assert.deepEqual(await store.getBilingualAlignmentMap(bilingual.id), bilingual);

  const deleted = await store.deletePrivateMapObjects(acoustic.id, [bilingual.id]);
  assert.equal(deleted, 5, 'all immutable revisions and latest pointers are removed');
  assert.equal(await store.getAcousticMap(acoustic.id), null);
});
