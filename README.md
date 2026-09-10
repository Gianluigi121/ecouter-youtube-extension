# Écouter — YouTube Study Mode

This folder is a completely standalone Chrome extension. It does not import,
build, or serve any part of the Écouter website in the parent project.

The extension adds a synchronized multilingual reading and dictation workspace
below the current YouTube video. It controls the video already playing on
YouTube; it does not download or rehost the video or audio.

## Current features

- User-initiated activation on a YouTube watch page.
- Caption cues read directly from the active YouTube player, with the
  visible transcript panel retained as a fallback.
- Source and target language selectors using BCP-47 language codes.
- YouTube target-language captions or auto-translation aligned to source cues
  when the player makes them available.
- Local SRT, WebVTT, and timestamped-text import as a fallback.
- Chrome on-device translation for supported language pairs.
- Timestamp-aligned capture of a user-selected target-language transcript as a
  fallback when Chrome's on-device Translator API is unavailable.
- Website-style paragraph rows with synchronized word underlining.
- Exact paragraph boundaries and word timing for 44 supported Leo French
  Teacher videos, reconstructed from the transcript visible to the user.
- A compact bundled map containing timing numbers only—no French transcript,
  English translation, video, or audio.
- Language-aware paragraph construction for every captioned video, including a
  repair pass that splits a single oversized YouTube cue.
- SHA-256 caption fingerprints and versioned BaseMap/TranslationMap identities.
- Optional online map lookup and queued cloud translation, with strict local
  fallback.
- Click-to-seek from either language.
- Follow-audio and Back to current line behavior.
- Optional distraction-free page layout.
- Optional lower-right mini-player using the same native YouTube player. It is
  off by default and can be enabled from the study controls.
- A local cache of the 64 most recent fingerprinted translation maps, plus local
  display preferences.
- Dictation mode with local scoring and bounded progress history.
- Repeat-line playback for paragraph practice.

## Install locally

1. Open `chrome://extensions` in Chrome.
2. Turn on **Developer mode**.
3. Choose **Load unpacked**.
4. Select this `chrome-extension` folder.
5. Pin **Écouter — YouTube Study Mode** if you want its button visible.

No package installation or build step is required.

## Use it

1. Open a standard YouTube video page (`youtube.com/watch?...`).
2. Select the Écouter extension button. It reads the caption tracks attached to
   the current player and builds readable timed paragraphs automatically.
3. Confirm the **From** and **To** languages. When a target caption is not
   already available, choose **Translate**. Chrome may download the language
   pack the first time; translation then runs on-device.

If Chrome's Translator API is unavailable, leave Écouter open, select the
target or auto-translated track in YouTube's transcript controls, and choose
**Capture target**. Écouter retains the source rows and aligns the visible
target rows by timestamp.

Use **Dictation** to hide the source paragraph, type what you hear, and check a
locally calculated word-level score. **Repeat line** loops the active paragraph.

If YouTube does not provide a transcript, choose **Paste SRT/VTT** and supply a
timestamped transcript you are authorized to use.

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

The checked-in build has no server URL, so all processing remains local. To
enable shared online maps, deploy `services/study-map-api`, put its Workers URL
in `config.js`, reload the extension, and enable **Online maps**. Chrome asks for
access only to that service origin. See `docs/ARCHITECTURE.md` and
`services/study-map-api/README.md`.

## Deliberate limitations

- The 44 currently supported Leo French Teacher videos retain precomputed numeric
  paragraph and word timings. Other videos fall back to paragraph grouping and
  proportional word timing from YouTube's phrase-level cues.
- Caption-track requests go only to YouTube for the video the user activated.
  The extension never downloads or copies the video or audio.
- Chrome's on-device Translator API supports a finite set of language pairs.
  The optional cloud-provider adapter expands coverage when configured.
- YouTube can change its page structure. Transcript selectors are isolated in
  `content.js` so they can be updated without changing the transcript UI.
- The on-device Translator API requires a compatible desktop Chrome version.

## Folder structure

- `manifest.json` — Manifest V3 declaration and minimal permissions
- `background.js` — user-action activation and script injection
- `core.js` — standalone timestamp, caption, and timing utilities
- `packages/study-core/` — reusable Node entry point for the browser core
- `packages/study-pipeline/` — source-neutral StudyMap orchestration
- `channel-maps/leo.json` — timing-only maps for supported channel videos
- `scripts/build-channel-map.js` — reproducible timing-map generator
- `content.js` — YouTube adapter, player synchronization, and interface logic
- `content.css` — styles isolated inside the injected Shadow DOM
- `tests/` — dependency-free tests for transcript parsing and timing
- `services/study-map-api/` — optional Cloudflare Worker, D1, R2, and Queue service
- `PRIVACY.md` — local-data behavior and permission rationale
