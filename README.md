# Écouter — YouTube Study Mode

This folder is a completely standalone Chrome extension. It does not import,
build, or serve any part of the Écouter website in the parent project.

The extension adds a synchronized multilingual reading workspace
below the current YouTube video. It controls the video already playing on
YouTube; it does not download or rehost the video or audio.

Running the extension in the learner's browser reduces unnecessary copying,
but does not by itself remove copyright, privacy, contractual, or YouTube Terms
obligations. Process only media you are allowed to use, and publish the actual
provider/retention disclosures for any hosted online service.

## Current features

- User-initiated activation on a YouTube watch page.
- A dark Écouter exclamation-mark toolbar icon while inactive and a blue icon
  while study mode is active on that tab.
- User-initiated tab-audio capture that stops on deactivation, navigation, tab
  close, or capture-track failure. YouTube remains audible through an explicit
  Web Audio loopback.
- A 16 kHz mono AudioWorklet pipeline with four-second windows and one second
  of overlap. Finalized 0.5–4 second boundary windows preserve speech across
  brief buffering, pause, seek, and playback-rate changes; raw PCM
  lives only in a rolling memory buffer and never enters extension storage.
- A robust piecewise PCM-to-video clock. Pause, seek, buffering, playback-rate,
  ad, and audio-track changes start new epochs instead of applying one global
  offset to the entire video.
- Progressive timing states: **Caption estimate**, **Listening**, **Checking
  audio**, and **Audio verified** appear beside the listening-progress meter.
- A compact session strip shows the current passage, percent complete, and
  remaining listening time without changing YouTube playback.
- Focus mode hides YouTube's transcript panel, recommendations, and comments by
  default while expanding the player and study reader into one wide column;
  its visible toggle restores the normal YouTube panels at any time.
- The mini player keeps a compact 16:9 video in the lower-right corner after
  the main player scrolls out of view, with visible controls to disable or close
  it when the learner wants a text-only session.
- Automatic preroll waiting and selected-audio-track detection. Changing
  YouTube's audio track creates a new isolated session instead of mixing a dub
  with the previous transcript.
- Caption cues read directly from the active YouTube player, with the
  visible transcript panel retained as a fallback.
- Source and target language selectors using BCP-47 language codes.
- YouTube target-language captions or auto-translation aligned to source cues
  when the player makes them available.
- Local SRT, WebVTT, and timestamped-text import as a fallback.
- Chrome on-device translation for supported language pairs.
- Website-style paragraph rows with one-word-at-a-time underlining. Captions are
  immediate hints, while matching audio evidence progressively replaces their
  word intervals; YouTube timestamps are not treated as ground truth.
- Rolling auto-caption windows are clipped at the next spoken cue, and rows that
  share a rounded timestamp are sequenced instead of highlighted concurrently.
- With a semantic bilingual alignment map, target words follow explicit
  many-to-many source-word links. Without that optional aligner, target timing
  is visibly useful but estimated by warping token order onto source anchors;
  it is not claimed as a dictionary-style word correspondence.
- Strict YouTube navigation isolation: previous rows clear immediately, and
  delayed caption, translation, or cache results are rejected by video ID.
- Exact packaged paragraph boundaries, French word timing, English text, and
  bilingual word mapping for the 189 videos already computed by the local
  website across Leo French Teacher, Adeline Talks, Gaspard Français, and
  YourBestFrench. Other videos from those channels still use the general
  pipeline until they have their own reviewed asset.
- Checksum-verified per-video lesson assets containing text and timing metadata
  only—never video or audio.
- Sentence-aware paragraph construction for every captioned video, including
  sentence boundaries inside a cue, explicit ASR utterance endings, and a
  repair pass that never deliberately cuts a known unfinished sentence.
- SHA-256 caption fingerprints and versioned BaseMap/TranslationMap identities.
- Versioned AcousticMap/BilingualAlignmentMap identities, monotonic global
  caption–ASR reconciliation, overlap-safe streaming merges, confidence gates,
  and many-to-many source/target span links.
- Captionless speech support through Chrome's local audio Language Model when it
  is available, or through the optional Deepgram/Qwen online pipeline.
- Optional online map lookup and queued cloud translation, with strict local
  fallback.
- Click-to-seek from either language.
- Follow-audio and Back to current line behavior.
- A local cache of the 64 most recent fingerprinted translation maps, plus local
  display preferences.

## Install locally

1. Open `chrome://extensions` in Chrome.
2. Turn on **Developer mode**.
3. Choose **Load unpacked**.
4. Select this `chrome-extension` folder.
5. Pin **Écouter — YouTube Study Mode** if you want its button visible.

No package installation or build step is required.

## Use it

1. Open a standard YouTube video page (`youtube.com/watch?...`).
2. Select the Écouter extension button. This is the explicit gesture that opens
   the reader and starts listening to the audible tab. Caption rows render
   immediately when available; audio evidence upgrades them as the video plays.
3. Confirm the **From** and **To** languages in the compact header. Écouter first
   asks YouTube for a translated caption track, then uses Chrome's on-device
   Translator API when needed. Chrome may download its language pack on first
   use.
4. Use the **Focus mode** control when you want to show or hide YouTube's native
   transcript, recommendations, and comments during the session.
5. Leave **Mini player** on to keep the video visible while reading farther down
   the transcript, or turn it off from the study strip or the floating player.

If YouTube selected a dubbed track, choose the language you actually want to
study in YouTube's **Settings → Audio track** menu. Écouter respects that choice
and resets the transcript identity when the selected track changes.

If YouTube does not provide a transcript, keep the video playing: a compatible
local model or configured online service builds the source words from audio.
Pasting an authorized SRT/VTT remains a fast manual fallback.

Selecting the extension button again closes study mode and restores the normal
YouTube page.

## Development checks

The project uses Node's built-in test runner and has no npm dependencies:

```bash
npm test
npm run check
```

After changing extension files, open `chrome://extensions` and select the reload
button on the extension card. Refresh any YouTube tab that already had the
extension active.

## Optional online pipeline

The checked-in build has no server URL, so audio and text remain local. To
support arbitrary captionless videos and reusable verified maps, deploy
`services/study-map-api`, configure its provider secrets, and put its Workers
URL in `config.js`. For a production service, also configure a same-origin
`studyMapGrantPath` that exchanges your first-party login session for a
short-lived, purpose-scoped bearer grant. The extension keeps that grant only
in service-worker memory. Online processing stays off until the learner opens
the extension's **Options**, reads the audio/text disclosure, opts in, and
grants Chrome access to the configured origin. Revoking that preference stops
active online transports; local study mode remains available. See
`docs/ARCHITECTURE.md`, `docs/AUDIO_VERIFIED_ALIGNMENT_PIPELINE.md`, and
`services/study-map-api/README.md`.

## Deliberate limitations

- The 189 currently computed website lessons retain their reviewed bilingual
  paragraphs and word maps and therefore open instantly. Uncomputed videos,
  including new uploads from the same four channels, first show a caption
  estimate and continue through the general pipeline.
- Écouter does not silently change YouTube's audio selection. On an auto-dubbed
  video, the learner must select the French/original track in YouTube; Écouter
  detects the change, rotates the session identity, and reloads the matching
  source rather than reusing the previous track's words.
- A first view cannot audio-verify speech that has not played yet. New results
  normally trail playback by one bounded recognition window; a cached map can
  load in a snap.
- Deepgram word times are useful acoustic estimates. The UI labels timing
  **Audio verified** only after an optional forced-aligner result passes the
  structural and coverage gates; otherwise the estimate remains visible and is
  never misrepresented as verified.
- With no configured service, captionless support depends on availability of
  Chrome's local audio-capable Language Model. Caption-based study mode and
  SRT/VTT import continue to work when that model is absent.
- Audio recognition cannot guarantee useful output for silent videos,
  music-only sections, overlapping speakers, or unsupported languages. Those
  failures degrade to the best valid caption/source map instead of inventing
  synchronization.
- Server-approved public *caption* maps may use a shared reusable cache.
  Arbitrary authenticated videos use a principal-private, short-lived
  namespace. Browser-captured audio is always principal-private and can never
  promote an AcousticMap into the public cache.
- Chrome's on-device Translator API supports a finite set of language pairs.
  Its no-aligner fallback estimates target timing by token order. The optional
  cloud translation and cross-lingual aligner expand coverage and supply
  semantic many-to-many word links when configured.
- YouTube can change its page structure. Transcript selectors are isolated in
  `content.js` so they can be updated without changing the transcript UI.
- The on-device Translator API requires a compatible desktop Chrome version.
- Acoustic identities bind the YouTube video, selected audio track, exact
  millisecond-rounded duration, derived duration bucket, logical fingerprint,
  server-resolved model versions, and private owner when applicable. Each
  uploaded window is independently content-hashed. The current logical
  fingerprint is not a content-derived proof; a future acoustic-feature
  fingerprint can additionally detect provider-side media replacement.

## Folder structure

- `manifest.json` — Manifest V3 declaration and minimal permissions
- `background.js` — user-action activation and script injection
- `core.js` — standalone timestamp, caption, and timing utilities
- `offscreen/` — bounded tab-audio capture, AudioWorklet PCM framing, and the
  piecewise media clock
- `packages/acoustic-core/` — provider-neutral reconciliation, validation,
  paragraph, and bilingual span algorithms
- `packages/acoustic-client/` — stale-safe progressive audio/caption reducer
- `packages/study-core/` — reusable Node entry point for the browser core
- `packages/study-pipeline/` — source-neutral StudyMap orchestration
- `channel-maps/leo.json` — timing-only maps for supported channel videos
- `scripts/build-channel-map.js` — reproducible timing-map generator
- `supported-lessons/` — checksum-indexed bilingual assets for exactly the
  computed local-website videos
- `scripts/build-supported-lessons.js` and `scripts/supported-channel-catalog.json`
  — reproducible four-channel supported-library build
- `content.js` — YouTube adapter, player synchronization, and interface logic
- `content.css` — styles isolated inside the injected Shadow DOM
- `tests/` — dependency-free tests for transcript parsing and timing
- `services/study-map-api/` — optional Cloudflare Worker, D1, R2, and Queue service
- `PRIVACY.md` — local-data behavior and permission rationale
