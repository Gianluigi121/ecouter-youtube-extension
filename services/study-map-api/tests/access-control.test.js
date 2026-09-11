import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import test from 'node:test';

import {
  AccessControlError,
  assertGrantForMedia,
  authorizeProviderRequest,
  consumeProviderQuota,
  verifyAccessGrant,
} from '../src/access-control.js';
import worker, { handleFetch } from '../src/index.js';

globalThis.crypto ||= webcrypto;

function base64Url(value) {
  return Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
}

async function accessToken(secret, payload) {
  const encodedHeader = base64Url({ alg: 'HS256', typ: 'JWT' });
  const encodedPayload = base64Url(payload);
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`),
  );
  return `${encodedHeader}.${encodedPayload}.${Buffer.from(signature).toString('base64url')}`;
}

test('provider-backed routes fail closed before storage when service auth is not configured', async () => {
  let storageReads = 0;
  const response = await handleFetch(new Request('https://api.test/v1/study-maps/generate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  }), {
    STUDY_MAPS: { async get() { storageReads += 1; return null; } },
  });
  const body = await response.json();
  assert.equal(response.status, 503);
  assert.equal(body.error, 'service_auth_not_configured');
  assert.equal(storageReads, 0);
});

test('Cloudflare ExecutionContext cannot be mistaken for dependency injection and bypass auth', async () => {
  const response = await worker.fetch(new Request('https://api.test/v1/acoustic/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  }), {}, { waitUntil() {}, enumerableContextMarker: true });
  const body = await response.json();
  assert.equal(response.status, 503);
  assert.equal(body.error, 'service_auth_not_configured');
});

test('short-lived grants enforce signature, audience, scope, burst rate, and daily quota', async () => {
  const now = 1_800_000_000;
  const secret = 'test-secret-with-at-least-thirty-two-bytes-long';
  const token = await accessToken(secret, {
    sub: 'learner-123',
    aud: 'ecouter-study-map-api',
    iat: now - 5,
    exp: now + 300,
    scope: 'acoustic:write',
    purpose: 'acoustic',
    media: { provider: 'youtube', videoId: 'video-123' },
  });
  let rateCalls = 0;
  let quotaCalls = 0;
  const env = {
    ACCESS_TOKEN_HMAC_SECRET: secret,
    AUTH_TOKEN_AUDIENCE: 'ecouter-study-map-api',
    AUTH_MAX_TOKEN_TTL_SECONDS: '900',
    REQUIRE_PROVIDER_RATE_LIMITER: 'true',
    PROVIDER_RATE_LIMITER: {
      async limit({ key }) {
        rateCalls += 1;
        assert.match(key, /^[a-f0-9]{64}$/u);
        return { success: true };
      },
    },
    PROVIDER_DAILY_REQUEST_LIMIT: '20',
    DB: {
      prepare(sql) {
        assert.match(sql, /INSERT INTO provider_usage/u);
        return {
          bind(subjectHash, usageDay, timestamp, limit) {
            assert.match(subjectHash, /^[a-f0-9]{64}$/u);
            assert.equal(usageDay, Math.floor(now / 86400));
            assert.equal(timestamp, now);
            assert.equal(limit, 20);
            return { async run() { quotaCalls += 1; return { meta: { changes: 1 } }; } };
          },
        };
      },
    },
  };
  const request = new Request('https://api.test/v1/acoustic/sessions', {
    headers: { authorization: `Bearer ${token}` },
  });
  const grant = await authorizeProviderRequest(request, env, 'acoustic:write', now);
  assert.equal(grant.sub, 'learner-123');
  assert.deepEqual(grant.media, { provider: 'youtube', videoId: 'video-123' });
  assert.doesNotThrow(() => assertGrantForMedia(grant, {
    purpose: 'acoustic', provider: 'youtube', videoId: 'video-123',
  }));
  assert.throws(
    () => assertGrantForMedia(grant, {
      purpose: 'acoustic', provider: 'youtube', videoId: 'another-video',
    }),
    (error) => error instanceof AccessControlError && error.code === 'media_grant_mismatch',
  );
  assert.equal(rateCalls, 1);
  assert.equal(quotaCalls, 0, 'authentication/rate checks do not charge provider quota');
  await consumeProviderQuota(env, grant, now);
  assert.equal(quotaCalls, 1);

  await assert.rejects(
    verifyAccessGrant(request, env, 'translation:generate', now),
    (error) => error instanceof AccessControlError && error.code === 'insufficient_scope',
  );
  const tokenParts = token.split('.');
  tokenParts[2] = `${tokenParts[2].startsWith('a') ? 'b' : 'a'}${tokenParts[2].slice(1)}`;
  const tampered = tokenParts.join('.');
  await assert.rejects(
    verifyAccessGrant(new Request('https://api.test', {
      headers: { authorization: `Bearer ${tampered}` },
    }), env, 'acoustic:write', now),
    (error) => error instanceof AccessControlError && error.code === 'invalid_access_token',
  );
});
