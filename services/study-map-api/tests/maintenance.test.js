import assert from 'node:assert/strict';
import test from 'node:test';

import { purgeExpiredPrivateState } from '../src/index.js';

test('private cleanup keeps a tombstone until every private R2 object is deleted', async () => {
  const acousticMapId = 'a'.repeat(64);
  const bilingualMapId = 'b'.repeat(64);
  const calls = [];
  let tombstone = null;
  const repository = {
    async listExpiredPrivateMapBundles() {
      return tombstone ? [] : [{ acousticMapId, bilingualMapIds: [bilingualMapId], cutoff: 100 }];
    },
    async stagePrivateMapPurge(candidate) {
      calls.push(['stage', candidate.acousticMapId]);
      tombstone = { acousticMapId, bilingualMapIds: [bilingualMapId] };
      return true;
    },
    async listPrivateMapPurgeTombstones() { return tombstone ? [tombstone] : []; },
    async completePrivateMapPurge(id) {
      calls.push(['complete', id]);
      tombstone = null;
      return true;
    },
    async markPrivateMapPurgeFailure(id, error) { calls.push(['failed', id, error]); },
  };
  let failDelete = true;
  const mapStore = {
    async deletePrivateMapObjects(id, bilingualIds) {
      calls.push(['r2', id, bilingualIds]);
      if (failDelete) throw new Error('temporary-r2-failure');
      return 5;
    },
  };

  let result = await purgeExpiredPrivateState(repository, mapStore, 1_000);
  assert.deepEqual(result, { privatePurged: 0, privateObjectsDeleted: 0 });
  assert.ok(tombstone, 'the tombstone remains durable after an R2 failure');
  assert.equal(calls.some(([name]) => name === 'complete'), false);

  failDelete = false;
  result = await purgeExpiredPrivateState(repository, mapStore, 1_001);
  assert.deepEqual(result, { privatePurged: 1, privateObjectsDeleted: 5 });
  assert.equal(tombstone, null);
  assert.deepEqual(calls.at(-1), ['complete', acousticMapId]);
});
