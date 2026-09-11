# Privacy and data behavior

Écouter — YouTube Study Mode is a user-initiated language-study tool. It starts
only when the learner selects the extension button on a YouTube watch page and
stops when study mode is closed. A YouTube navigation ends the old capture
session so audio or transcript results cannot leak into the next video.

## Default checked-in build

- No analytics, advertising identifier, or personal profile is collected.
- `config.js` contains no online service URL. In that default configuration,
  browsing activity, captions, translations, and audio are not sent to an
  Écouter-operated server.
- While study mode is active, Chrome's `tabCapture` API supplies the audible tab
  audio to an offscreen extension document. The stream is resampled to 16 kHz
  mono and kept only in a short in-memory rolling buffer. Captured audio is
  looped back to the speakers so enabling study mode does not mute YouTube.
- When Chrome's built-in audio-capable Language Model is available, a short
  audio window can be transcribed locally. The extension does not save that raw
  window to disk.
- Selecting the extension button again closes the interface, stops every audio
  track, closes the audio context, and clears the in-memory PCM buffers.

Caption cues are requested only from YouTube for the video where the user
activated study mode. The extension displays and controls the video already on
YouTube; it does not rehost or publish the video or audio.

## Optional online audio verification

An operator can deploy the separate StudyMap service and set its HTTPS URL in
`config.js`. Online processing remains off until the learner opens the
extension's Options page, reads the disclosure, explicitly enables it, and
grants Chrome access to that service origin. If consent or permission is absent,
or the service is down, the reader falls back to local captions and local
browser models. Turning the option off revokes the origin permission and stops
active online transports without stopping local capture.

When that service is configured and authorized:

- Finalized, seek-safe 0.5–4 second audio windows (normally four seconds with
  one second of overlap) are uploaded as 16 kHz mono PCM over HTTPS only while
  study mode is active. Short windows preserve speech at a clock boundary.
- Each request carries a random activation/session ID, the YouTube video ID,
  audio-track ID, playback-clock epoch, language hint, and media-time bounds.
- The checked-in Worker passes a chunk to Deepgram Nova-3 when
  `DEEPGRAM_API_KEY` is configured. It can also pass the same bounded chunk and
  recognized text to an operator-controlled Qwen forced-aligner endpoint.
- The Worker never writes raw audio to D1 or R2. Provider processing and
  retention are governed by the service operator's contracts with those
  providers and must be disclosed by any production deployment.
- For server-approved public media, the service may store a stable
  media-identity hash and per-window content hashes plus versioned recognized words,
  word timestamps, confidence/provenance, paragraph boundaries, translations,
  and cross-language span links. This lets a later learner reuse a finished map
  without uploading the same audio again.
- Authenticated non-allowlisted media uses a principal-private namespace. Its
  D1 records and every R2 map revision/pointer are deleted after the configured
  private retention window and are never exposed through public lookup. Client-
  captured audio alone is not sufficient to publish a globally shared map.
- A static provider secret is never packaged in the extension. Deepgram,
  translation, and aligner credentials remain Worker secrets.
- A production deployment uses a same-origin login broker to mint a short-lived,
  purpose-scoped grant. Grants remain only in service-worker memory and are
  cleared on deactivation, navigation, or tab close. Local development may
  explicitly disable service authentication; production must not.

## Other local and online data

- Up to 64 recent fingerprinted TranslationMaps, display preferences, bounded
  dictation progress, the explicit online-processing preference, and per-video
  manual timing adjustments may be stored in `chrome.storage.local`.
- The bundled Leo French Teacher map contains only numeric paragraph and word
  timing pairs—no transcript text, translation, video, or audio.
- YouTube may supply a target-language caption track or auto-translation. Those
  results remain in the extension's local cache unless optional online maps are
  enabled.
- Chrome may download on-device language-model or translation-model files for
  supported languages.
- On an online translation cache miss, source paragraph text is sent over HTTPS
  to the configured StudyMap service. Its translation queue stores the minimum
  text needed for the job and the resulting target-language map.

## Permission rationale

- `activeTab` grants temporary page access after the learner selects Écouter.
- `scripting` injects the packaged reader and media-clock observer into that tab.
- `tabCapture` captures only the activated tab's audible output for local or
  explicitly configured audio verification.
- `offscreen` hosts the Web Audio graph after the extension service worker
  suspends.
- `storage` saves the local preferences and bounded caches described above.
- Online origins are optional. Although the manifest permits requesting an
  arbitrary HTTPS deployment (plus localhost for development), Chrome grants
  only the single origin computed from the configured StudyMap URL and only
  after the learner's toolbar gesture.

The extension requests no persistent YouTube host permission and no access to
all websites.
