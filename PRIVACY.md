# Privacy and data behavior

Écouter — YouTube Study Mode is designed for local, user-initiated language
study.

## Data handling

- The extension does not collect analytics or personal information.
- It does not send browsing activity, transcripts, translations, video, or
  audio to a developer-operated server.
- Caption cues are requested only from YouTube for the video where the user
  activates study mode. Video and audio are never downloaded or copied.
- The extension includes a timing-only map for the currently supported Leo
  French Teacher videos. It contains numeric paragraph boundaries and word
  timing pairs, but no transcript words, translations, video, or audio.
- The 24 most recent timestamped French/English paragraphs are cached with
  `chrome.storage.local` so revisiting a video loads immediately. Display
  preferences are stored there as well.
- YouTube may provide an English caption track or auto-translation. Those cue
  results are stored only in the extension's local cache.
- Chrome itself may download an on-device language pack when the user requests
  translation. Translation text is processed through Chrome's built-in
  Translator API rather than a third-party translation endpoint.

## Permission rationale

- `activeTab` gives temporary access only after the user selects the extension.
- `scripting` injects the packaged study interface into that active tab.
- `storage` saves local display preferences and the bounded transcript cache
  described above.

The extension requests no persistent YouTube host permission and no access to
all websites.
