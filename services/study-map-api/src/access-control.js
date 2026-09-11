const DEFAULT_AUDIENCE = 'ecouter-study-map-api';
const DEFAULT_MAX_TOKEN_TTL_SECONDS = 15 * 60;
const PURPOSE_BY_SCOPE = Object.freeze({
  'acoustic:write': 'acoustic',
  'translation:generate': 'translation',
});

export class AccessControlError extends Error {
  constructor(code, message, status, details) {
    super(message);
    this.name = 'AccessControlError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

function fail(code, message, status, details) {
  throw new AccessControlError(code, message, status, details);
}

function base64UrlBytes(value) {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) fail('invalid_access_token', 'The access token is malformed.', 401);
  const padded = value.replaceAll('-', '+').replaceAll('_', '/')
    .padEnd(Math.ceil(value.length / 4) * 4, '=');
  try {
    return Uint8Array.from(atob(padded), (character) => character.charCodeAt(0));
  } catch {
    return fail('invalid_access_token', 'The access token is malformed.', 401);
  }
}

function base64UrlJson(value) {
  try {
    return JSON.parse(new TextDecoder().decode(base64UrlBytes(value)));
  } catch (error) {
    if (error instanceof AccessControlError) throw error;
    return fail('invalid_access_token', 'The access token payload is malformed.', 401);
  }
}

async function hmacKey(secret) {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}

async function subjectHash(key, subject) {
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`quota:${subject}`));
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function scopesFrom(payload) {
  if (Array.isArray(payload.scope)) return payload.scope.map(String);
  return String(payload.scope || '').split(/\s+/u).filter(Boolean);
}

function boundedClaim(value, label, maximum) {
  const normalized = String(value || '').trim();
  if (!normalized || normalized.length > maximum || /[\u0000-\u001f\u007f]/u.test(normalized)) {
    fail('invalid_access_token', `The access token ${label} claim is invalid.`, 401);
  }
  return normalized;
}

export async function verifyAccessGrant(request, env, requiredScope, now = Math.floor(Date.now() / 1000)) {
  if (String(env.AUTH_REQUIRED || 'true').toLowerCase() === 'false') {
    return {
      sub: 'development-bypass',
      subjectHash: 'd'.repeat(64),
      scopes: ['*'],
      purpose: PURPOSE_BY_SCOPE[requiredScope] || 'development',
      media: null,
      bypass: true,
    };
  }
  const secret = String(env.ACCESS_TOKEN_HMAC_SECRET || '');
  if (secret.length < 32) {
    fail('service_auth_not_configured', 'Provider-backed processing is disabled until service auth is configured.', 503);
  }
  const authorization = request.headers.get('authorization') || '';
  const match = authorization.match(/^Bearer\s+([^\s]+)$/iu);
  if (!match) fail('access_token_required', 'A short-lived access token is required.', 401);
  const parts = match[1].split('.');
  if (parts.length !== 3) fail('invalid_access_token', 'The access token is malformed.', 401);
  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  const header = base64UrlJson(encodedHeader);
  const payload = base64UrlJson(encodedPayload);
  if (header?.alg !== 'HS256' || (header.typ && header.typ !== 'JWT')) {
    fail('invalid_access_token', 'The access token algorithm is not accepted.', 401);
  }
  const key = await hmacKey(secret);
  const verified = await crypto.subtle.verify(
    'HMAC',
    key,
    base64UrlBytes(encodedSignature),
    new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`),
  );
  if (!verified) fail('invalid_access_token', 'The access token signature is invalid.', 401);

  const subject = String(payload?.sub || '').trim();
  const issuedAt = Number(payload?.iat);
  const notBefore = payload?.nbf === undefined ? issuedAt : Number(payload.nbf);
  const expiresAt = Number(payload?.exp);
  const audience = String(env.AUTH_TOKEN_AUDIENCE || DEFAULT_AUDIENCE);
  const maxTtl = Number(env.AUTH_MAX_TOKEN_TTL_SECONDS || DEFAULT_MAX_TOKEN_TTL_SECONDS);
  if (!subject || subject.length > 160
    || !Number.isSafeInteger(issuedAt)
    || !Number.isSafeInteger(notBefore)
    || !Number.isSafeInteger(expiresAt)
    || expiresAt <= now
    || notBefore > now + 30
    || issuedAt > now + 30
    || expiresAt <= issuedAt
    || !Number.isSafeInteger(maxTtl)
    || maxTtl < 60
    || expiresAt - issuedAt > maxTtl
    || payload.aud !== audience
    || (env.AUTH_TOKEN_ISSUER && payload.iss !== env.AUTH_TOKEN_ISSUER)) {
    fail('invalid_access_token', 'The access token claims are invalid or expired.', 401);
  }
  const scopes = scopesFrom(payload);
  if (!scopes.includes(requiredScope) && !scopes.includes('*')) {
    fail('insufficient_scope', `The access token does not grant ${requiredScope}.`, 403);
  }
  const expectedPurpose = PURPOSE_BY_SCOPE[requiredScope];
  const purpose = boundedClaim(payload.purpose, 'purpose', 40);
  if (expectedPurpose && purpose !== expectedPurpose) {
    fail('insufficient_scope', `The access token is not valid for ${expectedPurpose} processing.`, 403);
  }
  const media = payload.media && typeof payload.media === 'object' && !Array.isArray(payload.media)
    ? {
      provider: boundedClaim(payload.media.provider, 'media.provider', 80),
      videoId: boundedClaim(payload.media.videoId, 'media.videoId', 160),
    }
    : fail('invalid_access_token', 'The access token must bind one media identity.', 401);
  return {
    sub: subject,
    scopes,
    key,
    purpose,
    media,
    subjectHash: await subjectHash(key, subject),
  };
}

export function assertGrantForMedia(grant, { purpose, provider, videoId }) {
  if (grant?.bypass) return;
  if (!grant || grant.purpose !== purpose
    || grant.media?.provider !== String(provider || '')
    || grant.media?.videoId !== String(videoId || '')) {
    fail('media_grant_mismatch', 'The access token is not valid for this media request.', 403);
  }
}

export async function enforceProviderRateLimit(env, grant) {
  if (grant.bypass) return;
  if (String(env.REQUIRE_PROVIDER_RATE_LIMITER || 'true').toLowerCase() !== 'false') {
    if (!env.PROVIDER_RATE_LIMITER?.limit) {
      fail('rate_limiter_not_configured', 'Provider-backed processing is disabled until rate limiting is configured.', 503);
    }
    const result = await env.PROVIDER_RATE_LIMITER.limit({ key: grant.subjectHash });
    if (!result?.success) fail('rate_limit_exceeded', 'The provider request rate limit was exceeded.', 429);
  }
}

export async function consumeProviderQuota(env, grant, now = Math.floor(Date.now() / 1000)) {
  if (grant.bypass) return;
  const dailyLimit = Number(env.PROVIDER_DAILY_REQUEST_LIMIT || 0);
  if (!Number.isSafeInteger(dailyLimit) || dailyLimit < 1 || !env.DB?.prepare) {
    fail('provider_quota_not_configured', 'Provider-backed processing is disabled until a daily quota is configured.', 503);
  }
  const usageDay = Math.floor(now / 86400);
  const result = await env.DB.prepare(`
    INSERT INTO provider_usage (subject_hash, usage_day, request_count, updated_at)
    VALUES (?1, ?2, 1, ?3)
    ON CONFLICT(subject_hash, usage_day) DO UPDATE SET
      request_count = provider_usage.request_count + 1,
      updated_at = excluded.updated_at
    WHERE provider_usage.request_count < ?4
  `).bind(grant.subjectHash, usageDay, now, dailyLimit).run();
  if (Number(result.meta?.changes || 0) !== 1) {
    fail('provider_quota_exceeded', 'The daily provider request quota was exceeded.', 429);
  }
}

export async function authorizeProviderRequest(request, env, requiredScope, now) {
  const grant = await verifyAccessGrant(request, env, requiredScope, now);
  await enforceProviderRateLimit(env, grant);
  return grant;
}
