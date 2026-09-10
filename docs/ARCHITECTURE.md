# Reusable language-study pipeline

Écouter uses a hybrid pipeline. Caption acquisition and paragraph generation
always work locally. Online maps are an optional cache and translation
accelerator, never a prerequisite for opening study mode.

```text
CaptionSource (YouTube first)
  → normalize + language-aware tokenize
  → SHA-256 caption fingerprint
  → BaseMap (source-free timing data)
  → TranslationMap lookup: local → online
  → translation provider: YouTube → Chrome on-device → cloud queue
  → synchronized reader / dictation / repeat-line exercises
```

## Modules

- `core.js` contains dependency-free parsing, tokenization, paragraph splitting,
  mapping, alignment, hashing, and dictation scoring. It runs as a classic
  Chrome script and through `packages/study-core` in Node.
- `packages/study-pipeline` owns source-neutral orchestration and repository
  interfaces. A source adapter supplies cues; repositories supply cached or
  generated translations.
- `content.js` is the YouTube `CaptionSource`, Chrome storage adapter, player
  bridge, and UI renderer.
- `services/study-map-api` implements the optional remote repository.

Adding a source does not require changing the mapping engine. An adapter needs
to provide `{start, end, source}` cues plus provider/media/track identifiers.

## Resolution order

1. Capture the selected source track locally.
2. Normalize cues and derive a versioned BaseMap identity.
3. Use an attached YouTube target track when present.
4. Otherwise read the fingerprinted local TranslationMap cache.
5. If online maps are enabled, attempt a short remote lookup.
6. Render source paragraphs immediately even on every cache miss.
7. Use an already-installed Chrome translation model automatically. A model
   download remains behind the user's Translate button.
8. If configured and allowed, queue cloud translation and replace target cells
   when the job completes.

## Failure behavior

YouTube selectors, Chrome translation, local storage, the online API, and the
translation provider can fail independently. Only missing source captions stop
the reader. Every network failure degrades to the local source-language map.
