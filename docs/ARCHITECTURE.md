# Reusable language-study pipeline

Écouter uses a progressive hybrid pipeline. Caption acquisition and initial
paragraph generation work locally and appear immediately. A user-initiated
audio path independently checks those captions—or supplies the source when
captions are missing. Online maps are an optional reusable accelerator, never a
prerequisite for opening study mode.

```text
user clicks Écouter
  ├─ CaptionSource → immediate estimated BaseMap
  └─ tabCapture → 16 kHz PCM → piecewise media clock
                         → local ASR or bounded HTTPS chunks
                         → ASR word times → optional forced aligner
caption text + acoustic words
  → global monotonic reconciliation (captions are spelling hints, not clocks)
  → validation gates → AcousticMap revision
  → sentence-complete paragraph DP
  → translation + many-to-many bilingual span links
  → synchronized reader: estimate first, verified evidence when available
```

## Modules

- `core.js` contains dependency-free parsing, tokenization, paragraph splitting,
  mapping, alignment, hashing, and dictation scoring. It runs as a classic
  Chrome script and through `packages/study-core` in Node.
- `packages/study-pipeline` owns source-neutral orchestration and repository
  interfaces. A source adapter supplies cues; repositories supply cached or
  generated translations.
- `offscreen` owns the Web Audio graph, 16 kHz AudioWorklet framing, bounded PCM
  memory, and robust PCM-sample/media-time regression. Every discontinuity gets
  a new epoch.
- `packages/acoustic-core` contains dependency-free playback identity guards,
  caption/ASR dynamic programming, stable-window merging, confidence gates,
  sentence-complete paragraph optimization, semantic span paths, and map
  validators.
- `packages/acoustic-client` reduces local/cloud acoustic patches into the
  current rendered transcript. It rejects stale sessions, videos, tracks,
  epochs, sequences, and revisions before changing the UI.
- `content.js` is the YouTube `CaptionSource`, Chrome storage adapter, player
  bridge, and UI renderer.
- `services/study-map-api` implements the optional remote repository.

Adding a source does not require changing the mapping engine. An adapter needs
to provide `{start, end, source}` cues plus provider/media/track identifiers.

## Resolution order

1. The toolbar click creates a random activation session and tab-capture stream.
   Audio is looped back so YouTube remains audible. Capture stops on close,
   navigation, tab close, or media-track failure.
2. Wait until a preroll ends and observe the audio track currently selected by
   the learner. Écouter never changes that choice silently. A later track change
   rotates the session identity and reloads captions before accepting evidence.
3. Capture the selected source caption track locally and render it without
   waiting for speech recognition.
4. Preserve progressive word/fragment offsets when YouTube supplies them. If a
   rolling auto-caption has only phrase-level timing, clip its display window at
   the next spoken cue before interpolating tokens. Rows sharing one rounded
   timestamp are sequenced inside that window, so low-confidence timing never
   activates several source words at once.
5. Split and group at sentence endings or explicit ASR utterance-final markers.
   An unfinished tail stays provisional; size targets never deliberately cut a
   known unfinished sentence.
6. Normalize cues and derive a versioned BaseMap identity.
7. In parallel, resample audible tab audio into finalized four-second windows
   with one second of overlap. A 0.5–4 second partial window is finalized at an
   epoch boundary so buffering or a rate change does not erase speech. Media
   observations fit a robust line per epoch,
   so seek, pause,
   buffering, ad transitions, and playback-rate changes never share one offset.
8. Prefer a cached AcousticMap. Otherwise transcribe locally when Chrome makes
   an audio-capable Language Model available, or upload bounded PCM to the
   configured service. Provider secrets live only at the service.
9. Reconcile caption and ASR tokens with a global monotonic dynamic program.
   Repeated phrases use weak relative-position evidence, unsupported caption
   words are dropped, and timing always comes from acoustic evidence.
10. Treat ASR timing as estimated. Promote a window to verified only when forced
    alignment, monotonicity, voiced coverage, token coverage, and optional
    challenger-disagreement thresholds pass.
11. Commit paragraph boundaries only at complete sentences. A dynamic program
    balances reading length and duration; the unfinished live tail stays
    provisional rather than ending a published paragraph mid-sentence.
12. Use an attached YouTube target track when present, then the fingerprinted
    TranslationMap cache, Chrome on-device translation, or the cloud queue.
13. Project target words through explicit many-to-many bilingual links. Warp
    unlinked target words only between linked source anchors. When no semantic
    aligner is available, use token-order warping only as an explicitly
    estimated visual fallback, not as a claim of lexical equivalence.
14. Persist immutable, versioned AcousticMap and BilingualAlignmentMap revisions
    without raw audio. A later view can load them immediately.

The renderer compares the best accepted word intervals with the existing
YouTube video's `currentTime` every animation frame. A compact status makes the
current authority explicit: caption estimate, listening/checking, or audio
verified.

Every asynchronous load also carries the video ID and run number that started
it. YouTube navigation invalidates that run and clears the previous rows
immediately, so late caption, translation, and cache responses cannot render on
the next video's page.

## Failure behavior

YouTube selectors, Chrome local models, tab capture, local storage, the online
API, ASR, aligner, translation, and bilingual alignment can fail independently.
Every failure keeps the last validated lower-quality result: verified audio,
then estimated audio, then caption timing, then authorized SRT/VTT. A provider
response cannot overwrite a better revision, and an obsolete session/epoch can
never render on the current video.
