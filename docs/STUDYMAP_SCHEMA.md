# StudyMap schema

## BaseMap v2

A BaseMap is independent of the target language and stores no transcript text.
Its identity hashes the provider, media ID, track ID, source language, canonical
timed-cue fingerprint, and mapping algorithm version.

Each token pair stores its highlight interval. YouTube fragment or cue times are
hard anchors; when an anchor contains several tokens, its duration is divided
into non-overlapping, language-aware token intervals for one-word highlighting.

```json
{
  "schemaVersion": 2,
  "mappingVersion": "paragraph-v6",
  "id": "sha256…",
  "fingerprint": "sha256…",
  "provider": "youtube",
  "mediaId": "video-id",
  "trackId": ".fr",
  "sourceLanguage": "fr",
  "cueCount": 100,
  "tokenCount": 600,
  "paragraphs": [{ "start": 0, "end": 22, "words": [[0, 0.4], [0.4, 1.1]] }]
}
```

## TranslationMap v1

A TranslationMap is keyed by BaseMap ID, target language, and translation-model
version. This lets one timing map support many target languages and makes cache
invalidation explicit.

```json
{
  "schemaVersion": 1,
  "modelVersion": "provider-v1",
  "id": "sha256…",
  "baseMapId": "sha256…",
  "targetLanguage": "en",
  "paragraphs": [{ "paragraphId": "base-id:0", "text": "Translated paragraph." }]
}
```

## AcousticMap v1

An AcousticMap is independent of captions and target languages. Its identity
includes the media/audio-track identity, exact millisecond-rounded duration,
derived duration bucket, logical fingerprint, exact server-resolved
pipeline/ASR/aligner versions, and the owner for a private map. Revisions are
immutable; `latest` is a pointer to the highest accepted revision. Raw audio is
never part of the map.

```json
{
  "schemaVersion": 1,
  "pipelineVersion": "acoustic-v1",
  "id": "sha256…",
  "identity": {
    "provider": "youtube",
    "videoId": "video-id",
    "audioTrackId": "youtube:active",
    "durationSeconds": 612.437,
    "durationBucket": 615,
    "audioFingerprint": "sha256…",
    "fingerprintVersion": "youtube-track-duration-v1"
  },
  "versions": {
    "asrVersion": "deepgram-nova-3",
    "alignerVersion": "qwen3-forced-aligner-0.6b"
  },
  "sourceLanguage": "fr",
  "status": "verified",
  "revision": 4,
  "complete": false,
  "words": [
    {
      "id": "w:window-sha256:0",
      "text": "bonjour",
      "start": 42.18,
      "end": 42.61,
      "confidence": 0.96,
      "provenance": ["deepgram:nova-3", "qwen-aligner:0.6b"]
    }
  ],
  "paragraphs": [
    { "id": "p:2:7", "wordStart": 0, "wordEnd": 18, "complete": true }
  ]
}
```

`status: "verified"` is permitted only when forced-alignment provenance and
the structural/coverage confidence gates pass. ASR-only word times remain
`estimated`, even if their provider marks the recognition request final.

The field remains named `audioFingerprint` for protocol compatibility. The
current YouTube client fills it with a stable logical hash of provider, video,
selected audio track, and duration bucket. It is not a content-derived proof.
For browser audio, the server derives a principal-bound fingerprint and map ID;
those maps are short-lived and never globally readable. Each uploaded window is
separately content-hashed. A future `acoustic-features-v1` client can add
feature-derived media-replacement checks. Only a separately trusted,
server-attested ingestion path could create a public AcousticMap.

## BilingualAlignmentMap v1

This map keys translation and cross-language alignment to one AcousticMap. Links
are explicit many-to-many token-ID spans, so an idiom can map several source
words to one or several target words without underlining a whole paragraph.

```json
{
  "schemaVersion": 1,
  "id": "sha256…",
  "acousticMapId": "sha256…",
  "targetLanguage": "en",
  "translationModelVersion": "deepl-v1",
  "alignmentModelVersion": "simalign-v1",
  "revision": 1,
  "complete": false,
  "targetTokens": [{ "id": "t0", "text": "hello" }],
  "links": [
    {
      "source": ["w:window-sha256:0"],
      "target": ["t0"],
      "confidence": 0.94
    }
  ]
}
```

The renderer projects a linked target token onto the union of its linked source
intervals. It interpolates only genuinely unlinked target tokens between nearby
linked anchors.
