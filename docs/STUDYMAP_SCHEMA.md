# StudyMap schema

## BaseMap v2

A BaseMap is independent of the target language and stores no transcript text.
Its identity hashes the provider, media ID, track ID, source language, canonical
timed-cue fingerprint, and mapping algorithm version.

```json
{
  "schemaVersion": 2,
  "mappingVersion": "paragraph-v2",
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
