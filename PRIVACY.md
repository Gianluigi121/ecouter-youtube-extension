# Privacy and data behavior

Écouter — YouTube Study Mode is designed for local, user-initiated language
study.

## Data handling

- The extension does not collect analytics or personal information.
- The default checked-in build has no online service URL and does not send
  browsing activity, transcripts, translations, video, or audio to a
  developer-operated server.
- Caption cues are requested only from YouTube for the video where the user
  activates study mode. Video and audio are never downloaded or copied.
- The extension includes a timing-only map for the currently supported Leo
  French Teacher videos. It contains numeric paragraph boundaries and word
  timing pairs, but no transcript words, translations, video, or audio.
- The 64 most recent fingerprinted translation maps are cached with
  `chrome.storage.local`. Display preferences and a bounded dictation score
  history are stored there as well.
- YouTube may provide a target-language caption track or auto-translation. Those cue
  results are stored only in the extension's local cache.
- Chrome itself may download an on-device language pack when the user requests
  translation. Translation text is processed through Chrome's built-in
  Translator API rather than a third-party translation endpoint.

## Optional online maps

An operator may configure the separate StudyMap service before distributing a
build. Online maps remain off until the user enables them and grants Chrome
access to that service origin.

- Cache lookups send the media provider, video ID, source/target language,
  algorithm versions, and a SHA-256 caption fingerprint. They do not send the
  transcript.
- On a cache miss, source paragraph text is sent over HTTPS to the configured
  translation service and exists transiently in its work queue.
- The service stores numeric source timing maps and target-language translated
  paragraphs. It does not store source transcript text, video, or audio.
- If the service is unavailable or permission is declined, local study mode
  continues to work.

## Permission rationale

- `activeTab` gives temporary access only after the user selects the extension.
- `scripting` injects the packaged study interface into that active tab.
- `storage` saves local display preferences, fingerprinted translation maps,
  and bounded dictation progress described above.
- The optional `workers.dev` host permission is requested only if the user
  enables a configured online StudyMap service.

The extension requests no persistent YouTube host permission and no access to
all websites.
