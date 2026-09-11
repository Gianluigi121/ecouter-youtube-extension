# Écouter StudyMap API

This optional Cloudflare service generates and stores versioned timing and
translation maps. Explicitly server-allowlisted public caption maps may use a
shared cache. Authenticated, explicitly approved non-allowlisted requests use a
short-lived principal-private namespace instead. Client-captured PCM is always
principal-private in this service: a browser-supplied logical media identity is
not sufficient evidence for publishing a globally readable AcousticMap.

The existing `BaseMap`/`TranslationMap` route paths remain, but their request
identity contract is now fail-closed. The acoustic API adds a provider-neutral
control plane for short, epoch-safe audio windows. Raw
audio exists only in the active request and provider call; it is never written
to D1, R2, Queue messages, or application logs.

## Storage model

- D1 stores scoped translation jobs, acoustic sessions, short media-window
  leases, chunk fingerprints, and a serialized text/timing patch log.
- R2 stores `BaseMap` JSON, `TranslationMap` JSON, append-only
  `AcousticMap v1` revisions, and `BilingualAlignmentMap v1` revisions.
- `AcousticMap` identity hashes provider, video, audio track, exact normalized
  duration (rounded to milliseconds), the derived duration bucket, the
  fingerprint and fingerprint version, server-resolved pipeline/provider
  versions, and the access scope. The current extension sends
  `youtube-track-duration-v1`: a SHA-256 stable logical identity derived from
  `{provider, videoId, audioTrackId, durationBucket}`. It supports stable
  client/session correlation, but it is not a content-derived acoustic feature
  fingerprint and conveys no global-cache trust. For principal-private storage the server derives a new
  principal-bound fingerprint and map ID; callers cannot choose a namespace.
- `BilingualAlignmentMap` identity hashes the AcousticMap ID, target language,
  translation model version, and cross-lingual alignment model version.

R2 keys are append-only:

```text
acoustic/v1/{acousticMapId}/{revision}.json
acoustic/v1/{acousticMapId}/latest.json
bilingual/v1/{bilingualAlignmentMapId}/{revision}.json
bilingual/v1/{bilingualAlignmentMapId}/latest.json
```

`VersionedAcousticMapStore` is the server-side interface for writing both map
types. Public API lookup never lets a client claim that unverified text is
provider output.

## Shared-cache eligibility (deny by default)

`PUBLIC_MEDIA_ALLOWLIST` is a server-controlled, comma-separated list of exact
`provider:mediaId` entries, for example
`youtube:YLXE3rdYM8E,youtube:anotherPublicId`. Empty or unset means no media may
be written to or read from the shared cache. Provider names are normalized to
lowercase; media IDs are exact and case-sensitive. There are no prefixes,
wildcards, caller-selected namespaces, or client `visibility` overrides.

Only add media after independently confirming it is public and suitable for
shared caption-map processing. Never list private, unlisted, members-only,
paid, or user-specific media. A deterministic fingerprint proves cache
identity, not public visibility. Denied lookup and job reads deliberately use
the same generic `404` shape as missing records so a map ID is not a
private-media existence oracle.

Authenticated non-allowlisted caption generation remains usable for arbitrary
videos, but its BaseMap, TranslationMap, job, and lookup keys are derived into a
principal-private namespace and expire. Acoustic uploads are even stricter:
ordinary client PCM is never eligible for `shared_public`, including when the
video is on `PUBLIC_MEDIA_ALLOWLIST`. A future trusted server ingestion path
may opt in only after it binds the map to independently fetched media or an
equivalent attestation/quorum; the current browser upload route cannot.

This policy is enforced from the canonical stored BaseMap/AcousticMap identity,
not from a provider/media pair supplied beside a lookup ID. Removing an entry
also revokes reads of already-stored translation, acoustic, bilingual, session,
and job data.

## Caption BaseMap and TranslationMap integrity

Generation now requires canonical timed cues so the Worker can independently
recompute every cache identity before writing R2, D1, or Queue state:

```http
POST /v1/study-maps/generate
Content-Type: application/json
```

```json
{
  "canonicalCues": [{ "start": 0, "end": 2, "source": "Bonjour le monde." }],
  "baseMap": {
    "schemaVersion": 2,
    "mappingVersion": "paragraph-v6",
    "id": "sha256",
    "fingerprint": "sha256",
    "provider": "youtube",
    "mediaId": "YLXE3rdYM8E",
    "trackId": ".fr",
    "sourceLanguage": "fr",
    "cueCount": 1,
    "tokenCount": 3,
    "paragraphs": [{ "start": 0, "end": 2, "words": [[0, 0.6], [0.6, 1.1], [1.1, 2]] }]
  },
  "translationMapId": "sha256",
  "targetLanguage": "en",
  "translationModelVersion": "provider-v1",
  "paragraphs": [{ "paragraphId": "{baseMapId}:0", "source": "Bonjour le monde." }]
}
```

Canonical cues are sorted, deduplicated by rounded start/source, decoded,
NFC-normalized, whitespace-normalized, and rounded to milliseconds. Their
fingerprint is `SHA-256(JSON.stringify(canonicalCues))`. The layout-bound
BaseMap ID is exactly:

```text
SHA-256([
  provider || "unknown",
  mediaId || "",
  trackId || "",
  canonicalSourceLanguage,
  captionFingerprint,
  mappingVersion,
  JSON.stringify({ cueCount, tokenCount, paragraphs })
].join("\0"))
```

In the final field, each paragraph is `{start,end,words}` in schema order and
all paragraph times and `[wordStart,wordEnd]` pairs are rounded to three decimal
places. This prevents reusing a legitimate caption fingerprint with a different
paragraph/timing layout. The TranslationMap ID is
`SHA-256([baseMapId, canonicalTargetLanguage, modelVersion].join("\0"))`.
Paragraph source text, IDs, counts, and every fetched cached/job map binding are
validated against the canonical request.

Lookup requires the complete bound identity; sending only a caller-selected ID
is not sufficient:

```http
POST /v1/study-maps/lookup
Content-Type: application/json

{"baseMapId":"sha256","translationMapId":"sha256","targetLanguage":"en","translationModelVersion":"provider-v1"}
```

For allowlisted public media, `jobId` equals `translationMapId` and public
lookups may be anonymous. For authenticated non-allowlisted media, the response
returns a server-derived principal-private `jobId`; poll exactly
`GET /v1/jobs/{jobId}` with the same purpose/media-bound translation grant.
`POST /v1/study-maps/lookup` keeps the canonical body above and also requires
that grant for private results. Callers never send a namespace or principal
hash, and another principal/wrong-media grant receives the same `404
{"status":"missing"}` as an absent map.

Queue envelopes contain only the derived job ID and access scope; caption text
lives in the TTL-scoped R2 request object and is fetched by the consumer. The
configured `TRANSLATION_MODEL_VERSION` pins generation and lookup and defaults
to `provider-v1`. It is the DeepL adapter/deployment version (because DeepL does
not return a model field); operators must bump it when provider/model behavior
changes. A custom HTTP translation response must explicitly return that exact
`modelVersion`.

## Acoustic HTTP protocol

All timestamps returned in map patches are YouTube/media times, not offsets
inside the uploaded PCM window. Every mutating request is checked against
`activationRunId`, `videoId`, `audioTrackId`, and `epochId`. A mismatch returns
HTTP `409` with `error: "stale_session"` before a provider result can be stored.

The current transport normally uses finalized 3–6 second HTTP chunks. A genuine
media-tail chunk (`finalizeMap: true`) or a flushed epoch boundary
(`boundaryReason: "epoch-boundary"`) may be 0.5–6 seconds. The patch format and
session state are transport-independent, so a WebSocket gateway can replace the
upload endpoint later without changing stored maps or UI messages.

### Capabilities

```http
GET /v1/acoustic/capabilities
```

This reports each stage independently. With no provider credentials it returns
HTTP `200` and `available: false`; it never manufactures a transcript, timing,
translation, or alignment.

### Create or resume a session

```http
POST /v1/acoustic/sessions
Content-Type: application/json
```

```json
{
  "protocolVersion": 1,
  "clientSessionId": "client-generated-session-id",
  "activationRunId": "activation-run-id",
  "identity": {
    "provider": "youtube",
    "videoId": "YLXE3rdYM8E",
    "audioTrackId": "original:fr",
    "durationSeconds": 601.4,
    "audioFingerprint": "64-lowercase-hex-characters",
    "fingerprintVersion": "youtube-track-duration-v1"
  },
  "versions": { "pipelineVersion": "acoustic-v1" },
  "sourceLanguageHint": "fr",
  "bilingual": { "targetLanguage": "en" },
  "initialEpochId": 0
}
```

The service computes both the AcousticMap ID and a retry-safe idempotency key.
`durationBucket` is derived from exact `durationSeconds`; clients may include it
only when it exactly matches the nearest-five-second calculation (minimum five).
A mismatch is rejected before session or map state is created. The exact
duration remains on the session and is used for end-of-media validation.

The request `versions` object is optional and may contain any subset of
`pipelineVersion`, `asrVersion`, and `alignerVersion` as advisory compatibility
hints. The server always derives and pins the real identities from
`ACOUSTIC_PIPELINE_VERSION` and its configured ASR/aligner capabilities. It
returns those resolved values in `session.versions` and
`versionNegotiation.resolvedVersions`; `hintsMatched` is `true`, `false`, or
`null` when no hints were supplied. Changing a configured model therefore
produces a new AcousticMap identity without requiring packaged client
placeholders to match deployment secrets.

Repeating the same request returns the same server session with `reused: true`.
The response contains:

```json
{
  "protocolVersion": 1,
  "status": "open",
  "reused": false,
  "session": {
    "id": "server-session-uuid",
    "clientSessionId": "client-generated-session-id",
    "activationRunId": "activation-run-id",
    "acousticMapId": "sha256",
    "cachePolicy": { "scope": "principal_private" },
    "identity": {
      "provider": "youtube",
      "videoId": "YLXE3rdYM8E",
      "audioTrackId": "original:fr",
      "durationSeconds": 601.4,
      "durationBucket": 600,
      "audioFingerprint": "sha256",
      "fingerprintVersion": "principal-private-v1"
    },
    "versions": {
      "pipelineVersion": "acoustic-v1",
      "asrVersion": "deepgram:nova-3",
      "alignerVersion": "qwen-aligner:qwen3-forced-aligner-0.6b"
    },
    "sourceLanguageHint": "fr",
    "status": "open",
    "mode": "owner",
    "currentEpochId": 0,
    "latestCompletedChunkSequence": -1,
    "expiresAt": 1789099200,
    "bilingual": {
      "targetLanguage": "en",
      "translationModelVersion": "acoustic-translation-v1",
      "alignmentModelVersion": "cross-lingual-aligner-v1",
      "bilingualAlignmentMapId": "sha256"
    }
  },
  "context": {
    "sessionId": "server-session-uuid",
    "activationRunId": "activation-run-id",
    "videoId": "YLXE3rdYM8E",
    "audioTrackId": "original:fr",
    "epochId": 0
  },
  "versionNegotiation": {
    "hintsMatched": true,
    "resolvedVersions": {
      "pipelineVersion": "acoustic-v1",
      "asrVersion": "deepgram:nova-3",
      "alignerVersion": "qwen-aligner:qwen3-forced-aligner-0.6b"
    }
  },
  "patchCursor": 0,
  "capabilities": {
    "transport": {
      "current": "bounded_http_chunks",
      "minChunkSeconds": 3,
      "minFinalChunkSeconds": 0.5,
      "minEpochBoundaryChunkSeconds": 0.5,
      "maxChunkSeconds": 6,
      "windowLeaseSeconds": 15,
      "providerTimeoutMs": 3500,
      "websocketUpgradePlanned": true
    },
    "asr": { "kind": "chunk_asr", "available": true },
    "forcedAligner": { "kind": "forced_aligner", "available": true },
    "transcriptReconciler": { "available": false },
    "acousticTranslation": { "available": true },
    "crossLingualAligner": { "available": true }
  },
  "bilingualAlignment": {
    "status": "available",
    "requested": true,
    "configured": true,
    "degraded": false,
    "targetLanguage": "en",
    "targetTokens": [],
    "links": []
  }
}
```

Session modes are `owner`, `follower`, `cache_hit`, or `degraded`. `owner` and
`follower` describe initial map coordination, not an exclusive video-long lock.
Every session may contribute a disjoint media-time window immediately. Exactly
one short lease owns a matching `(AcousticMap, rounded media-time range)`;
another authorized session for that same map follows and then reuses its stored
patch. For browser audio, both sessions must belong to the same authenticated
principal because the map is principal-private. This prevents duplicate provider
charges without blocking that learner's concurrent or resumed sessions.
Concurrent contributions receive serialized D1 revisions, and each R2 snapshot
is rebuilt from that revision log. The response field `window.shared` describes
this lease deduplication only; it does not mean the map has public access scope.
`status: "ready"` and `session.mode: "cache_hit"` mean every requested map is
complete. If a complete AcousticMap is cached but its requested bilingual map
is missing or partial, the create request translates and aligns its uncovered
paragraph/source spans first. It reports `degraded` rather than a false cache
hit if those configured stages fail or cannot cover the source map.
Omit `bilingual` to receive `bilingualAlignment.status: "not_requested"` and
avoid all translation/alignment calls.

### Upload an audio window

```http
POST /v1/acoustic/sessions/{serverSessionId}/chunks
Content-Type: application/json
```

The offscreen `ecouter:audio-chunk-ready` payload maps directly to this body;
the background adds `protocolVersion`, `activationRunId`, and the language and
completion hints retained with the session:

```json
{
  "protocolVersion": 1,
  "activationRunId": "activation-run-id",
  "videoId": "YLXE3rdYM8E",
  "audioTrackId": "original:fr",
  "epochId": 0,
  "sequence": 0,
  "sampleStart": 0,
  "sampleEnd": 48000,
  "mediaTimeStart": 12.0,
  "mediaTimeEnd": 15.0,
  "playbackRate": 1,
  "sampleRate": 16000,
  "channels": 1,
  "encoding": "linear16",
  "durationSeconds": 3,
  "sourceLanguageHint": "fr",
  "sentenceComplete": true,
  "finalizeMap": false,
  "boundaryReason": null,
  "audioBase64": "..."
}
```

Nested `context` and `clock` objects are also accepted:

```json
{
  "protocolVersion": 1,
  "context": {
    "activationRunId": "activation-run-id",
    "videoId": "YLXE3rdYM8E",
    "audioTrackId": "original:fr",
    "epochId": 0
  },
  "sequence": 0,
  "clock": {
    "sampleStart": 0,
    "mediaTimeStart": 12.0,
    "mediaTimeEnd": 15.0,
    "playbackRate": 1
  },
  "sampleRate": 16000,
  "channels": 1,
  "encoding": "linear16",
  "audioBase64": "..."
}
```

The server recomputes decoded duration and expected sample end and rejects
mismatches. A chunk whose `mediaTimeEnd` is more than one second beyond the
session's exact `durationSeconds` is rejected before ASR or storage mutation;
the rounded duration bucket is never used for this bound. Binary `audio/wav`,
`audio/L16`, and `application/octet-stream`
requests are also accepted. Put JSON session context in
`x-ecouter-session-context` and send the corresponding `x-ecouter-*` clock,
sequence, encoding, sample-rate, channel, language, and completion headers
listed in the CORS response.

For a short seek/rate/buffer flush, send
`"boundaryReason":"epoch-boundary"` (or
`X-Ecouter-Boundary-Reason: epoch-boundary`) before advancing the epoch. This
is the only nonterminal reason that lowers the decoded-audio minimum to 0.5s;
arbitrary short chunks are still rejected.

Use approximately one second of overlap between successive windows. Sequence
numbers still increment normally, while `sampleStart` and media times reflect
the overlap. The server detects lexically similar words with substantially
overlapping media intervals, retains the first canonical source-word ID, and
lets the higher-authority/higher-confidence observation improve its timing.
The same canonical ID also prevents duplicate target tokens and links in the
cumulative BilingualAlignmentMap.

A Deepgram-only timing result remains honest about its timing authority, even
when optional real bilingual stages also succeed:

```json
{
  "protocolVersion": 1,
  "status": "provisional",
  "timingStatus": "estimated",
  "idempotent": false,
  "window": { "key": "sha256", "shared": false },
  "context": {
    "sessionId": "server-session-uuid",
    "activationRunId": "activation-run-id",
    "videoId": "YLXE3rdYM8E",
    "audioTrackId": "original:fr",
    "epochId": 0
  },
  "detectedSourceLanguage": { "language": "fr", "confidence": 0.97 },
  "patch": {
    "schemaVersion": 1,
    "protocolVersion": 1,
    "acousticMapId": "sha256",
    "revision": 1,
    "previousRevision": 0,
    "operation": "upsert_words",
    "epochId": 0,
    "chunkSequence": 0,
    "chunkFingerprint": "sha256",
    "sourceWindow": { "mediaTimeStart": 12.0, "mediaTimeEnd": 15.0 },
    "sourceLanguage": "fr",
    "languageConfidence": 0.97,
    "quality": "estimated",
    "words": [
      {
        "id": "w:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef:0",
        "text": "Bonjour.",
        "start": 12.1,
        "end": 12.5,
        "confidence": 0.94,
        "provenance": ["deepgram:nova-3"]
      }
    ],
    "sentenceComplete": true,
    "sentenceBoundaryWordIds": [
      "w:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef:0"
    ],
    "complete": false,
    "providers": {
      "asr": "deepgram:nova-3",
      "aligner": "unavailable"
    },
    "warnings": ["forced_aligner:not_configured"]
  },
  "acousticMap": {
    "id": "sha256",
    "revision": 1,
    "status": "estimated",
    "complete": false
  },
  "storage": { "status": "ready" },
  "bilingualAlignment": {
    "status": "partial",
    "requested": true,
    "configured": true,
    "degraded": false,
    "targetLanguage": "en",
    "bilingualAlignmentMapId": "sha256",
    "acousticMapId": "sha256",
    "revision": 1,
    "complete": false,
    "targetTokens": [
      { "id": "r1:b0:t0", "text": "Hello" }
    ],
    "links": [
      {
        "source": ["w:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef:0"],
        "target": ["r1:b0:t0"],
        "confidence": 0.96
      }
    ],
    "translation": {
      "kind": "acoustic_translation",
      "provider": "translation-http",
      "model": "acoustic-translation-v1",
      "available": true
    },
    "spanAlignment": {
      "kind": "cross_lingual_aligner",
      "provider": "cross-lingual-http",
      "model": "cross-lingual-aligner-v1",
      "available": true
    },
    "providers": {
      "translation": "translation-http:acoustic-translation-v1",
      "spanAlignment": "cross-lingual-http:cross-lingual-aligner-v1"
    }
  }
}
```

`status` and `timingStatus` become `verified` only when the configured forced
aligner returns exactly one valid, lexically matching interval for every ASR
word and declares the exact server-pinned aligner version. A failed, partial,
or absent aligner leaves the real Deepgram result `estimated`; it does not
promote timing. A map is reusable/ready only when it is complete and every
stored source word retains this verified forced-alignment provenance.

Target tokens and links appear only when the session requested `bilingual` and
both configured HTTP adapters returned valid, real output. Otherwise the shape
is explicit and empty: `{"status":"unavailable","requested":true,
"configured":false,"degraded":true,"targetTokens":[],"links":[]}`. A
bilingual-stage failure does not discard a valid acoustic patch.
Every stored/returned patch contains immutable `sourceWindow.mediaTimeStart`
and `sourceWindow.mediaTimeEnd` copied from the validated chunk clock.
Translation/alignment consumes every contiguous, still-unlinked source span
through every committed sentence boundary, including boundaries in the middle
of a window. An idempotent retry of a source-ready chunk resumes missing
bilingual work instead of treating the source result as terminal. When there
is no stable boundary, `status` is `waiting_for_sentence`, with empty new
token/link arrays and no bilingual provider request. Prerecorded ASR `final`
only means that HTTP request finished. Terminal punctuation becomes a committed
sentence boundary when following audio ages it by at least 0.75 seconds, when
Deepgram provides an utterance/speech-final boundary, or on a trusted
`finalizeMap` window at the genuine media end. Boundary-near punctuation is held with
`sentence_boundary:awaiting_overlap`. The client `sentenceComplete` bit is a
hint and cannot force a stored paragraph.

`finalizeMap: true` is only a completion candidate when the final ASR window
reaches within one second of the exact duration declared when the session was
created and contains real forced-aligner-verified words. Empty or ASR-only
estimated maps cannot become sticky cache hits. Before committing
`complete: true`, the service also proves that the
accepted stored windows begin within one second of media time zero, reach that
near-end boundary, and contain no gap larger than 0.5 seconds. A lone tail
window therefore remains partial with
`finalize_map:incomplete_media_coverage`; an early final window receives
`finalize_map:not_at_media_end`. This lets older clients that always sent
`sentenceComplete: false` still finish a genuinely start-to-end map.

The same `(session, epoch, sequence, PCM SHA-256)` is idempotent. Reusing a
sequence with different bytes returns `409 chunk_sequence_conflict`. Chunks
must complete in sequence within an epoch. A failed R2 snapshot write does not
discard the committed D1 patch revision: an identical ready-chunk retry repairs
the missing/stale object, and scheduled maintenance reconciles any map whose
`object_revision` trails `latest_revision`.

### Advance a media-clock epoch

Call this after seek, rate/buffer discontinuity, track change handling, or any
event that starts a new piecewise media clock:

```http
POST /v1/acoustic/sessions/{serverSessionId}/epochs
Content-Type: application/json

{
  "protocolVersion": 1,
  "context": {
    "activationRunId": "activation-run-id",
    "videoId": "YLXE3rdYM8E",
    "audioTrackId": "original:fr",
    "epochId": 0
  },
  "nextEpochId": 1
}
```

Epochs increment by exactly one. An old chunk or provider completion is rejected
after this update.

Successful response:

```json
{
  "protocolVersion": 1,
  "status": "open",
  "session": { "id": "server-session-uuid", "currentEpochId": 1 },
  "context": {
    "sessionId": "server-session-uuid",
    "activationRunId": "activation-run-id",
    "videoId": "YLXE3rdYM8E",
    "audioTrackId": "original:fr",
    "epochId": 1
  }
}
```

### Poll map patches

```http
GET /v1/acoustic/sessions/{serverSessionId}/patches?afterRevision=0&limit=50
X-Ecouter-Session-Context: {"activationRunId":"...","videoId":"...","audioTrackId":"...","epochId":0}
```

The response echoes the requesting session context and returns ascending,
append-only patches plus `latestRevision`. Check the echoed context again in
the background/content boundary before applying a patch.

```json
{
  "protocolVersion": 1,
  "status": "ok",
  "context": {
    "sessionId": "server-session-uuid",
    "activationRunId": "activation-run-id",
    "videoId": "YLXE3rdYM8E",
    "audioTrackId": "original:fr",
    "epochId": 0
  },
  "acousticMapId": "sha256",
  "afterRevision": 0,
  "latestRevision": 1,
  "patches": [{ "revision": 1, "previousRevision": 0, "words": [] }],
  "bilingualAlignment": {
    "status": "partial",
    "bilingualAlignmentMapId": "sha256",
    "acousticMapId": "sha256",
    "revision": 1,
    "complete": false,
    "targetTokens": [],
    "links": []
  }
}
```

### Close a session

```http
POST /v1/acoustic/sessions/{serverSessionId}/close
Content-Type: application/json

{
  "protocolVersion": 1,
  "context": {
    "activationRunId": "activation-run-id",
    "videoId": "YLXE3rdYM8E",
    "audioTrackId": "original:fr",
    "epochId": 0
  }
}
```

Successful response is `{"protocolVersion":1,"status":"closed",
"context":{"sessionId":"…","activationRunId":"…","videoId":"…",
"audioTrackId":"…","epochId":0}}`.

### Look up versioned maps

```http
POST /v1/acoustic-maps/lookup
Content-Type: application/json

{"acousticMapId":"sha256","revision":1}
```

Omit `revision` for latest. The request may instead contain the same `identity`
and resolved `versions` objects returned when the session was created; the
service computes the ID in the authenticated principal-private namespace.

```http
POST /v1/bilingual-alignment-maps/lookup
Content-Type: application/json

{
  "acousticMapId": "sha256",
  "targetLanguage": "en",
  "translationModelVersion": "acoustic-translation-v1",
  "alignmentModelVersion": "cross-lingual-aligner-v1"
}
```

The service validates bilingual target-token IDs and, when writing server-side,
that every source link references the stored AcousticMap.
Successful lookups return `status: "ready"` or `"partial"` plus the full map;
missing maps return HTTP `404` and `status: "missing"`.
Direct IDs never bypass access scope. Acoustic lookups require the same
media-scoped acoustic grant; an existing map owned by another principal, a
wrong-media grant, and a genuinely absent map all return the same generic
`404` shape without map contents.

## Providers and configuration

The production adapter sends bounded prerecorded chunks to
[Deepgram's prerecorded `/v1/listen` API](https://developers.deepgram.com/docs/pre-recorded-audio)
with Nova-3 Multilingual (`model=nova-3&language=multi`). Raw `linear16` also
sets the required encoding, sample-rate, and channel parameters. Configure its
key only as a Worker secret:

```sh
npx wrangler secret put DEEPGRAM_API_KEY
```

Optional non-secret variables are `DEEPGRAM_API_URL` and `DEEPGRAM_MODEL`.
Defaults are already present in `wrangler.toml`. All acoustic downstream calls
use an `AbortSignal`; `ACOUSTIC_PROVIDER_TIMEOUT_MS` defaults to 3500ms and is
capped at 4000ms, strictly below the 15-second per-window processing lease.
Keep the client polling/retry horizon at least 18 seconds so one lease can
expire and be safely reclaimed without duplicate provider completions.

For authoritative refinement, set `QWEN_ALIGNER_URL` to a warm worker endpoint.
If it requires authentication, store `QWEN_ALIGNER_TOKEN` as a Worker secret.
`QWEN_ALIGNER_MODEL` is a non-secret version label. The endpoint receives:

```json
{
  "schemaVersion": 1,
  "model": "qwen3-forced-aligner-0.6b",
  "audio": {
    "encoding": "linear16",
    "sampleRate": 16000,
    "channels": 1,
    "dataBase64": "..."
  },
  "text": "Bonjour le monde.",
  "language": "fr"
}
```

It must return real alignment output shaped as
`{"modelVersion":"…","words":[{"text":"Bonjour","start":0.1,"end":0.5}]}`.
Invalid or unreachable output degrades to Deepgram-estimated timing.

The optional word-level bilingual stages are vendor-neutral HTTP adapters.
Configure non-secret endpoint URLs as `ACOUSTIC_TRANSLATION_URL` and
`CROSS_LINGUAL_ALIGNER_URL`. Keep their optional credentials in Worker secrets
named `ACOUSTIC_TRANSLATION_TOKEN` and `CROSS_LINGUAL_ALIGNER_TOKEN`. Their
version-pinned, non-secret model labels are `ACOUSTIC_TRANSLATION_MODEL` and
`CROSS_LINGUAL_ALIGNER_MODEL`; a response that declares a different
`modelVersion` is rejected instead of contaminating an existing map identity.

The translation endpoint receives:

```json
{
  "schemaVersion": 1,
  "model": "acoustic-translation-v1",
  "sourceLanguage": "fr",
  "targetLanguage": "en",
  "sourceWords": [{ "id": "w:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef:0", "text": "Bonjour" }]
}
```

It returns tokenized real output:

```json
{
  "modelVersion": "acoustic-translation-v1",
  "targetTokens": [{ "text": "Hello" }]
}
```

Each returned entry is normalized to a display token. Whitespace-delimited
phrases such as `"Hello everyone."` become `"Hello"` and `"everyone."` before
IDs are assigned and alignment runs; punctuation is preserved, while scripts
that do not use spaces remain intact.

The service assigns stable target IDs, then the cross-lingual endpoint receives:

```json
{
  "schemaVersion": 1,
  "model": "cross-lingual-aligner-v1",
  "sourceLanguage": "fr",
  "targetLanguage": "en",
  "sourceWords": [{ "id": "w:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef:0", "text": "Bonjour" }],
  "targetTokens": [{ "id": "r1:b0:t0", "text": "Hello" }]
}
```

It returns validated many-to-many links:

```json
{
  "modelVersion": "cross-lingual-aligner-v1",
  "links": [
    {
      "source": ["w:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef:0"],
      "target": ["r1:b0:t0"],
      "confidence": 0.96
    }
  ]
}
```

The existing DeepL translation adapter remains configured with
`DEEPL_AUTH_KEY`. Set `TRANSLATION_PROVIDER = "custom"` to retain the existing
custom translation endpoint behavior. `TRANSLATION_MODEL_VERSION` is the
server-side legacy TranslationMap model pin and defaults to `provider-v1`.

No credential value belongs in `wrangler.toml`, source control, extension code,
or a static extension token. See Cloudflare's
[Workers secrets guidance](https://developers.cloudflare.com/workers/configuration/secrets/).

## Service authorization, rate, and quota contract

Provider-backed routes fail closed by default. Production clients obtain a
short-lived HS256 JWT from an external authenticated broker/login service and
send `Authorization: Bearer {token}`. The extension never contains the signing
secret or a reusable service token. Set `ACCESS_TOKEN_HMAC_SECRET` only as a
Worker secret. Required claims are:

```json
{
  "sub": "authenticated-principal-id",
  "aud": "ecouter-study-map-api",
  "iat": 1789000000,
  "exp": 1789000900,
  "scope": "acoustic:write",
  "purpose": "acoustic",
  "media": { "provider": "youtube", "videoId": "YLXE3rdYM8E" }
}
```

`exp - iat` may not exceed `AUTH_MAX_TOKEN_TTL_SECONDS` (900 by default).
Set `AUTH_TOKEN_ISSUER` to require an `iss` claim. A token is bound to one exact
purpose and media item; request a separate grant with `purpose: "translation"`
and `scope: "translation:generate"` for caption-map generation and private job
polling. All acoustic session/map routes require `acoustic:write`. Only a keyed
HMAC of `sub` is stored, and every private session, job, and map read/mutation
must match both the principal and media binding. Public allowlisted caption-map
lookup may remain anonymous. A static token packaged in the extension is not a
secret and is never an acceptable production credential.

Bind a Cloudflare Workers Rate Limiting binding as `PROVIDER_RATE_LIMITER` and
set a positive `PROVIDER_DAILY_REQUEST_LIMIT`. D1 atomically accounts daily
provider work by principal. Translation quota is charged only for a newly
dispatched job; acoustic quota is charged only after a session wins a unique
media-window lease, so cache hits/followers do not consume provider budget.
Missing auth, limiter, or quota configuration disables provider calls with a
fail-closed `503`; exhausted limits return `429`. `AUTH_REQUIRED=false` is an
explicit personal-development escape hatch and is not a production setting.

## Retention

Raw audio is never persisted. Principal-private caption and acoustic state has a
four-hour TTL by default (`PRIVATE_TRANSLATION_TTL_SECONDS` is bounded to
15 minutes–24 hours). A cron runs every 15 minutes. Private caption cleanup
stages retryable tombstones, deletes every scoped BaseMap/TranslationMap object,
then removes its D1 job state; an R2 failure leaves the tombstone for the next
cron rather than losing the object keys. Private acoustic cleanup removes all
AcousticMap and BilingualAlignmentMap revisions and `latest.json` pointers, as
well as D1 sessions, windows, chunks, patches, jobs, and map rows. Failed R2
deletion is also retained and retried from a tombstone.

Shared-public caption R2 maps follow the operator's public-cache retention
policy. Non-private expired/closed session-control rows are deleted after a
ten-minute grace (longer than the processing lease), while daily keyed
principal quota hashes are retained for seven UTC days. No private state is
promoted into the shared namespace during cleanup or retry.

## Deploy and test

1. Use Node.js 22 or newer and run `npm install` in this directory.
2. Create the D1 database, R2 bucket, translation queue, and dead-letter queue
   named in `wrangler.toml`.
3. Replace the D1 database ID in `wrangler.toml`.
4. Apply all migrations with `npm run db:migrate:remote`.
5. Set `PUBLIC_MEDIA_ALLOWLIST` to only exact public media IDs you approved for
   shared caption-map caching. This never makes browser PCM globally trusted.
6. Configure the broker-issued access-token secret, Rate Limiting binding, and
   positive daily quota before enabling provider-backed routes.
7. Configure only the provider credentials and endpoints you intend to use.
8. Before enabling reads, purge or audit any R2/D1 records created before
   canonical layout binding and the allowlist policy. Old deterministic keys
   are not assumed safe.
9. Run `npm test`, then `npm run deploy`.

## Production abuse controls

`ALLOWED_ORIGIN` optionally accepts one origin or a comma-separated allowlist,
for example the released `chrome-extension://{extension-id}` origin. It defaults
to `*` for local development. Set it in production, but do not treat CORS as
authentication: command-line clients can forge or omit `Origin`.
Neither CORS nor authentication establishes that media is public; shared-cache
eligibility remains the independent server allowlist.

Before distributing a cloud-enabled build:

- add [Cloudflare rate-limiting rules](https://developers.cloudflare.com/waf/rate-limiting-rules/)
  for session and chunk routes;
- require the documented short-lived broker-issued grants;
- cap requests per user, map, IP, and day;
- retain the service's `Content-Length` fast-fail and streaming byte caps for
  legacy JSON, acoustic control JSON, and audio bodies;
- cap provider concurrency and provider spend;
- keep the normal 3–6 second (0.5s only for final/epoch-boundary), 256 KiB
  chunk limit;
- never ship a reusable provider or API token inside the extension;
- configure vendor zero-retention/no-training terms and release the required
  audio-upload consent and privacy disclosures.
