import {
  AcousticProtocolError,
  acousticMapObjectKey,
  assertAcousticMapIdentity,
  assertBilingualMapIdentity,
  bilingualMapObjectKey,
  isSha256,
  stableStringify,
} from './acoustic-protocol.js';

async function readJsonObject(bucket, key) {
  const object = await bucket.get(key);
  if (!object) return null;
  return object.json();
}

async function readJsonRecord(bucket, key) {
  const object = await bucket.get(key);
  if (!object) return null;
  return { value: await object.json(), etag: object.etag };
}

function mapPutOptions(value, onlyIf) {
  return {
    ...(onlyIf ? { onlyIf } : {}),
    httpMetadata: { contentType: 'application/json; charset=utf-8' },
    customMetadata: {
      schemaVersion: String(value.schemaVersion),
      revision: String(value.revision),
    },
  };
}

async function putImmutable(bucket, key, value) {
  const serialized = stableStringify(value);
  const existing = await readJsonObject(bucket, key);
  if (existing) {
    if (stableStringify(existing) !== serialized) {
      throw new AcousticProtocolError('revision_conflict', 'A different map already occupies this immutable revision.', 409);
    }
    return false;
  }
  const written = await bucket.put(
    key,
    serialized,
    mapPutOptions(value, { etagDoesNotMatch: '*' }),
  );
  if (written === null) {
    const winner = await readJsonObject(bucket, key);
    if (!winner || stableStringify(winner) !== serialized) {
      throw new AcousticProtocolError('revision_conflict', 'A different map won this immutable revision.', 409);
    }
    return false;
  }
  return true;
}

async function putLatestMonotonic(bucket, key, value) {
  const serialized = stableStringify(value);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const current = await readJsonRecord(bucket, key);
    if (current && Number(current.value?.revision) > value.revision) return false;
    const onlyIf = current?.etag
      ? { etagMatches: current.etag }
      : (current ? undefined : { etagDoesNotMatch: '*' });
    const written = await bucket.put(key, serialized, mapPutOptions(value, onlyIf));
    if (written !== null) return true;
  }
  throw new AcousticProtocolError('snapshot_write_conflict', 'The latest map changed too frequently to update safely.', 409);
}

export class VersionedAcousticMapStore {
  constructor(bucket) {
    if (!bucket) throw new TypeError('VersionedAcousticMapStore requires an R2-compatible bucket.');
    this.bucket = bucket;
  }

  async getAcousticMap(id, revision = 'latest') {
    if (!isSha256(id)) throw new AcousticProtocolError('invalid_request', 'Invalid AcousticMap id.');
    const value = await readJsonObject(this.bucket, acousticMapObjectKey(id, revision));
    return value ? assertAcousticMapIdentity(value) : null;
  }

  async putAcousticMap(value) {
    const map = await assertAcousticMapIdentity(value);
    const revisionKey = acousticMapObjectKey(map.id, map.revision);
    const created = await putImmutable(this.bucket, revisionKey, map);
    await putLatestMonotonic(this.bucket, acousticMapObjectKey(map.id), map);
    return { map, created };
  }

  async getBilingualAlignmentMap(id, revision = 'latest') {
    if (!isSha256(id)) throw new AcousticProtocolError('invalid_request', 'Invalid BilingualAlignmentMap id.');
    const value = await readJsonObject(this.bucket, bilingualMapObjectKey(id, revision));
    if (!value) return null;
    const acousticMap = await this.getAcousticMap(value.acousticMapId);
    if (!acousticMap) {
      throw new AcousticProtocolError(
        'missing_acoustic_map',
        'The bilingual map cannot be used without its bound AcousticMap.',
        409,
      );
    }
    return assertBilingualMapIdentity(value, acousticMap);
  }

  async putBilingualAlignmentMap(value) {
    if (!isSha256(value?.acousticMapId)) throw new AcousticProtocolError('invalid_request', 'Invalid acousticMapId.');
    const acousticMap = await this.getAcousticMap(value.acousticMapId);
    if (!acousticMap) throw new AcousticProtocolError('missing_acoustic_map', 'The referenced AcousticMap is not stored.', 409);
    const map = await assertBilingualMapIdentity(value, acousticMap);
    const revisionKey = bilingualMapObjectKey(map.id, map.revision);
    const created = await putImmutable(this.bucket, revisionKey, map);
    await putLatestMonotonic(this.bucket, bilingualMapObjectKey(map.id), map);
    return { map, created };
  }

  async deletePrivateMapObjects(acousticMapId, bilingualMapIds = []) {
    if (!isSha256(acousticMapId) || bilingualMapIds.some((id) => !isSha256(id))) {
      throw new AcousticProtocolError('invalid_request', 'Invalid private map purge identity.');
    }
    if (!this.bucket.list || !this.bucket.delete) {
      throw new AcousticProtocolError('storage_unavailable', 'R2 list/delete support is required for private cleanup.', 503);
    }
    const prefixes = [
      `acoustic/v1/${acousticMapId}/`,
      ...[...new Set(bilingualMapIds)].map((id) => `bilingual/v1/${id}/`),
    ];
    let deleted = 0;
    for (const prefix of prefixes) {
      let cursor;
      do {
        const page = await this.bucket.list({ prefix, ...(cursor ? { cursor } : {}), limit: 1000 });
        const keys = (page.objects || []).map((object) => object.key);
        if (keys.length) {
          await this.bucket.delete(keys);
          deleted += keys.length;
        }
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
    }
    return deleted;
  }
}
