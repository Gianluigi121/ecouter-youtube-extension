# Audio-verified alignment pipeline

Research and architecture decision — 2026-09-10

## Decision

The current pipeline cannot become reliably word-synchronized through more
caption heuristics. It explicitly treats YouTube cue times as hard anchors and
does not inspect the audio. The replacement should be a progressive,
audio-verified pipeline:

1. render a cached map or provisional caption text immediately;
2. capture only the playing tab's audio after the user activates the extension;
3. recognize the spoken language from audio, independently of YouTube metadata;
4. reconcile any supplied captions with ASR as optional evidence;
5. force-align the reconciled source transcript to short audio windows;
6. translate complete source sentences and align source/target *spans*;
7. publish and cache a versioned map without retaining raw audio.

For the first production version, use Deepgram Nova-3 Multilingual as the
low-latency streaming ASR and use a warm GPU worker running Qwen3-ASR-1.7B plus
Qwen3-ForcedAligner-0.6B as the authoritative refinement path. This combination
is faster to integrate than building a streaming ASR service immediately, yet
it does not mistake a vendor's initial word estimates for final alignment.
Qwen3's current open stack recognizes 52 languages/dialects and its dedicated
aligner supports word timestamps for 11 languages including French, German,
English, Spanish, Italian and Portuguese.[^1] Deepgram's live result contains
per-word start, end, confidence, and language fields, and its documented Nova-3
streaming latency is below 300 ms.[^2]

The existing DeepL translation adapter can remain behind the current provider
interface. Add SimAlign on the server for source-to-target word/span alignment;
it produces multilingual word alignments without pair-specific parallel
training.[^3]

This is the best balance of perceived speed, alignment quality, engineering
time, and future language coverage. It is deliberately provider-modular: a
benchmark can replace Deepgram, Qwen, DeepL, or SimAlign without changing the
extension protocol or stored map.

### Implemented v1 slice

The checked-in extension implements the safety-critical path now: user-gesture
tab capture, 16 kHz mono PCM, a piecewise media clock, four-second HTTP windows
with one second of overlap, strict video/track/session/epoch envelopes,
caption–ASR reconciliation, sentence-aware paragraphs, many-to-many bilingual
links, and D1/R2 control-plane storage. Deepgram, Qwen forced alignment,
translation, and cross-lingual alignment remain replaceable server adapters.

The service interface is deliberately transport-neutral, but v1 uses bounded
HTTP uploads rather than the future WebSocket streaming optimization described
below. Its AcousticMap identity binds the YouTube video, selected audio track,
exact millisecond-rounded duration, derived duration bucket, logical
fingerprint, server-resolved model versions, and private principal. Every PCM
window is independently content-hashed. Browser audio is always processed in a
short-lived principal-private namespace; it cannot seed a global cache. A
feature-derived acoustic fingerprint is a future hardening layer, not a claim
made by the current client.

## What “bulletproof” can and cannot mean

No speech system can guarantee every word in overlapping speech, music,
extreme accents, or bad recordings. “Bulletproof” should therefore mean:

- no wrong-video or wrong-audio-track cache hits;
- no caption language is trusted merely because YouTube labels it that way;
- no word is marked acoustically verified unless an aligner found supporting
  audio;
- low-confidence output is shown as provisional or estimated, never silently
  presented as exact;
- pauses, seeks, buffering, ads, and playback-rate changes start a new clock
  epoch instead of accumulating drift;
- the system always has a defined fallback and never leaves stale content on a
  newly navigated video.

There is also a physical latency limit. On a never-seen video, an extension that
captures only audio the user is currently playing cannot acoustically verify
the future of the video instantly. The correct product behavior is:

- **cache hit:** final map in roughly 100–300 ms;
- **new video with captions:** provisional text in roughly 100–300 ms, then
  verified words about 2–4 seconds behind playback;
- **new video without captions:** first ASR words in about 0.5–1.5 seconds, then
  verified words about 2–4 seconds behind playback;
- **the same authorized user while a private map is retained:** an immediate
  private cache hit; a shared hit is possible only for separately approved
  public caption maps or a future trusted server-ingestion path.

Popular channels can be prewarmed only when there is a permitted source of
audio, such as creator-supplied media. Otherwise, just-in-time processing is the
honest default.

## Why the current method fails

The existing `ARCHITECTURE.md` describes this timing chain:

```text
YouTube cue/fragment timestamps
  -> interpolate tokens inside each cue
  -> paragraph timing
  -> project translated words onto source anchors
```

That can improve a well-formed caption track, but it has four irreducible
failure modes:

1. a cue can begin early, end late, or cover several rapidly spoken words;
2. timing errors can vary inside the same video, so one global offset cannot
   fix them;
3. YouTube can expose an English track while the audio is French, causing
   language metadata to put target text in the source column;
4. interpolating English across a French paragraph assumes proportional word
   order and duration even though translation can reorder, merge, or omit
   words.

The new authority chain must instead be:

```text
tab audio + media clock
  -> acoustic language ID + streaming ASR
  -> caption/ASR reconciliation (captions are hints)
  -> forced alignment to audio (source word truth)
  -> sentence-complete paragraphs
  -> translation + many-to-many span alignment
  -> projected target highlights
  -> versioned principal-private cache (public only through trusted ingestion)
```

WhisperX established the same important separation between recognition and
timing: VAD plus forced phoneme alignment addresses drift, repetition, and
inaccurate timestamps from long-form Whisper decoding.[^4] NVIDIA's NeMo Forced
Aligner likewise accepts reference or ASR text and emits token-, word-, and
segment-level CTM timing.[^5]

## Model and algorithm survey

| Candidate | Useful capability | Limitation for this product | Decision |
| --- | --- | --- | --- |
| Qwen3-ASR + Qwen3-ForcedAligner | Open weights; streaming/offline ASR; audio language ID; dedicated non-autoregressive word aligner for 11 major languages; supports speech with background music | Streaming ASR itself does not return timestamps; the aligner must run as a second pass on bounded audio | **Final/refinement authority for its 11 alignment languages** |
| Deepgram Nova-3 Multilingual | Streaming response has per-word start/end/confidence/language; keyterm prompting; documented sub-300 ms latency | Vendor word times are estimates, not an independent forced-alignment proof; streaming dominant-language detection has product-specific limitations | **Initial live ASR and timing candidate** |
| OpenAI GPT-Live-Transcribe / GPT-Transcribe | Low-latency or high-accuracy text; audio language detection; context, keyword, and multiple-language hints | OpenAI's current guide says granular word timestamps are supported only by `whisper-1`, not the recommended `gpt-transcribe`; streaming deltas therefore need an external aligner[^6] | Optional transcript-quality challenger; not the timing authority |
| Google Chirp 3 | Multilingual streaming, automatic language detection, phrase biasing | Its current feature table explicitly lists word-level timestamps as unsupported[^7] | Exclude from timing core |
| Azure Fast Transcription | Faster-than-real-time file processing with word timestamps, language selection, and diarization[^8] | File-oriented rather than the cleanest live-tab path; still requires independent evaluation of boundary accuracy | Benchmark as a batch/prewarm alternative |
| WhisperX / CTC alignment | Proven VAD + ASR + forced-alignment architecture; broad ecosystem | Language-specific alignment models and operational complexity; older timestamp path than Qwen3's dedicated aligner | Fallback for languages outside the Qwen aligner or as a benchmark baseline |
| SeamlessM4T / SeamlessStreaming | ASR and speech/text translation across close to 100 languages[^9] | Translation breadth does not make it a precise word-boundary authority | Future translation/coverage challenger |

The model choice must be validated on Écouter's content, not accepted from
vendor accuracy claims. The interfaces below intentionally support an A/B
runner for every stage.

## End-to-end algorithm

### 1. Resolve identity before doing work

Create a new `PlaybackSession` whenever any of these changes:

- YouTube video ID;
- selected audio track or auto-dub state;
- browser tab;
- content duration;
- seek discontinuity greater than 500 ms;
- extension activation run ID.

Every async message carries `{sessionId, videoId, audioTrackId, epochId}`. A
response with any stale field is discarded before it can mutate the UI. This is
the hard guarantee against the last-video transcript bug.

A stored map is addressed by logical media identity and pipeline versions:

```text
sha256(
  provider | videoId | audioTrackId | exactDurationMs | durationBucket |
  mediaIdentityHash | pipelineVersion | asrVersion | alignerVersion |
  privatePrincipal
)
```

The v1 client media-identity hash is deterministic across playback start
positions, but the server derives a principal-bound fingerprint and map ID for
browser audio. Each PCM window also has a content hash for retry/idempotency
checks. A later client may additionally compute non-reconstructive acoustic
features from several voiced windows to detect a provider-side media
replacement.

### 2. Capture audio only after explicit activation

Add the Manifest V3 `tabCapture` and `offscreen` permissions. Chrome permits tab
capture only after the user invokes the extension, and a stream ID created by a
service worker can be consumed in an offscreen document.[^10] The offscreen
document should:

- capture audio only, never video;
- resample to 16 kHz mono PCM;
- forward the stream to an `AudioContext` destination so activation does not
  mute YouTube—Chrome documents that captured tab audio otherwise stops playing
  locally;[^10]
- produce 20–40 ms PCM frames using an `AudioWorklet`;
- retain only a rolling 12-second buffer;
- close the stream immediately on deactivation, tab close, navigation, or
  permission failure.

### 3. Replace the “one speed” assumption with a piecewise media clock

This is essential. ASR times are relative to captured audio samples, while the
reader highlights against `video.currentTime`. Map them with a sequence of
clock epochs, not one offset:

```text
videoTime(sample) = intercept(epoch) + slope(epoch) * sample / sampleRate
```

The content script sends high-frequency observations containing:

```json
{
  "epochId": 12,
  "wallClock": 1789012345.123,
  "videoTime": 36.482,
  "playbackRate": 1.25,
  "paused": false,
  "seeking": false
}
```

The offscreen processor tags PCM blocks with the same monotonic wall-clock
basis and a sample counter. Fit the slope/intercept with robust least squares,
rejecting message-jitter outliers. Start a new epoch on `play`, `pause`,
`seeking`, `seeked`, `ratechange`, buffering discontinuities, ad/content
transitions, or residual error above 80 ms. Never stretch one epoch across a
seek or playback-rate change.

The forced aligner returns offsets within its PCM window. Converting those
offsets through the relevant epoch produces real YouTube media times for each
word. A caption track may estimate an initial constant capture offset, but it
cannot control the slope or individual boundaries.

### 4. Determine the spoken language from audio

YouTube track labels are weak priors only. Run acoustic language ID on the first
1.5–3 seconds of voiced audio and continue scoring at sentence boundaries for
code-switching.

Classify every caption candidate separately:

1. text-language identification on a representative sample;
2. compare its tokens or cross-lingual sentence embedding with the first stable
   ASR hypothesis;
3. label it `source_candidate`, `target_candidate`, or `unrelated`.

Example: acoustic ID says French, the only YouTube caption track is English.
That track becomes an English target candidate. French ASR still fills the
source column; the English text is accepted only if its semantic alignment with
the French sentence passes a threshold. Otherwise the pipeline translates the
French itself.

### 5. Stream first; commit only a stable prefix

Send 20–40 ms frames through a WebSocket to `StreamingAsrProvider`. Request a
multilingual model and provide at most 100 high-value caption terms as optional
keyterm hints. Deepgram documents Nova-3 keyterm prompting for both monolingual
and multilingual transcription.[^11]

Keep two representations:

- `hypothesis`: mutable words shown lightly for responsiveness;
- `stablePrefix`: words unchanged across two final/interim hypotheses or older
  than the model's revision horizon.

Process overlapping 6–10 second windows with 0.8–1.2 seconds of overlap. Merge
windows by maximum token agreement plus acoustic confidence, not by taking the
later result wholesale. This prevents duplicate or missing words at boundaries.

### 6. Fuse captions and ASR without treating either as truth

Within each stable window, normalize apostrophes, casing, Unicode, numerals, and
punctuation, then align caption and ASR token sequences with weighted dynamic
programming.

Use a Needleman–Wunsch/Levenshtein cost with:

- lower substitution cost for accents, apostrophe forms, and homophones;
- ASR log/confidence as the acoustic evidence weight;
- caption provenance and track type as a weak prior;
- a strong penalty for inserting a caption word that has no acoustic support;
- a smaller penalty for punctuation changes;
- named-entity/keyterm bonuses only when acoustically plausible.

The fused transcript chooses spelling and punctuation, not time. Time remains
the forced aligner's responsibility. Preserve both source IDs and confidence so
the result is auditable.

### 7. Force-align every finalized source sentence

For French, German, English, Spanish, Italian, Portuguese, Russian, Japanese,
Korean, Chinese, and Cantonese, send the same short PCM window plus fused text to
Qwen3-ForcedAligner-0.6B. Its official implementation accepts audio/text pairs,
supports batch inference, and returns word or character start/end times; it is
limited to five-minute inputs, far above the proposed short windows.[^1]

Run Qwen3-ASR-1.7B as a second transcript hypothesis when:

- streaming confidence is low;
- caption and streaming ASR disagree materially;
- the language changes;
- music or overlapping speech is detected;
- the aligner cannot cover at least 90% of spoken tokens.

For other languages, route to a language-specific NeMo/WhisperX CTC aligner
when available. If no forced aligner supports the language, retain the streaming
provider's word times but mark the map `estimated`, not `verified`.

Reject an alignment when timestamps are non-monotonic, overlap implausibly,
leave a large voiced interval unexplained, or disagree with a second timing
hypothesis beyond a language-specific threshold. Re-run once with a wider
window; after that, degrade visibly instead of inventing precision.

### 8. Build complete paragraphs deterministically

Paragraph generation should run only on stable, punctuated source sentences.
The unfinished tail remains mutable and cannot be committed to a paragraph.

Score a boundary after each source word using:

- strong reward for final punctuation;
- reward for an acoustic pause of at least 450–700 ms;
- reward when the next token begins a new sentence or speaker turn;
- penalty after articles, prepositions, auxiliaries, conjunctions, or open
  quotation marks;
- soft target of 12–35 words or 8–20 seconds;
- hard maximum that may split only at the best clause-level pause.

Use dynamic programming over the sentence to minimize total boundary cost. Do
not cut merely because a YouTube cue ended or a character cap was reached. If
punctuation is absent, run punctuation restoration first and require both a
clause boundary and an acoustic pause.

### 9. Translate by sentence, then align spans rather than forcing 1:1 words

There is no literal English audio in a French video. “Audio-to-English word
sync” therefore means projecting verified French word intervals through a
source/target alignment graph.

Translate complete sentences, then tokenize both sides and produce a
many-to-many bipartite graph with SimAlign or the selected provider's alignment
information. One French word may map to several English words, several French
words may map to one English word, and function words may be unaligned. This is
normal translation behavior; forcing a bijection would create false mappings.

For each target token:

- one linked source token: inherit that token's interval;
- several linked source tokens: inherit their union;
- no direct link: interpolate only between the nearest linked neighbors inside
  the same sentence;
- reordered link: preserve the semantic link even if target display order is
  not time-monotonic.

The UI still underlines words individually. During playback it highlights the
active source word and its linked target token or token group. This gives the
desired word-level interaction without claiming that every translation is
one-to-one.

### 10. Publish an append-only verified map

Introduce `AcousticMap v1` and `BilingualAlignmentMap v1` rather than mutating
`BaseMap v2` semantics.

```json
{
  "schemaVersion": 1,
  "pipelineVersion": "acoustic-v1",
  "identity": {
    "provider": "youtube",
    "videoId": "YLXE3rdYM8E",
    "audioTrackId": "original:fr",
    "durationSeconds": 612.437,
    "durationBucket": 610,
    "audioFingerprint": "sha256..."
  },
  "sourceLanguage": "fr",
  "languageConfidence": 0.99,
  "status": "verified",
  "revision": 7,
  "words": [
    {
      "id": "w0",
      "text": "Bonjour",
      "start": 1.084,
      "end": 1.492,
      "confidence": 0.97,
      "provenance": ["deepgram", "qwen3-aligner"]
    }
  ],
  "paragraphs": [
    {"id": "p0", "wordStart": 0, "wordEnd": 24, "complete": true}
  ]
}
```

```json
{
  "schemaVersion": 1,
  "acousticMapId": "sha256...",
  "targetLanguage": "en",
  "translationModelVersion": "deepl-v1",
  "targetTokens": [{"id": "t0", "text": "Hello"}],
  "links": [{"source": ["w0"], "target": ["t0"], "confidence": 0.96}]
}
```

Partial revisions may be cached during playback, but only complete verified
sentences are committed. Browser-produced revisions stay principal-private and
expire; they are never promoted to shared-public state. Cache invalidation
includes exact duration, the logical fingerprint, ownership scope, and every
model/algorithm version.

## Service architecture

Keep the existing Cloudflare Worker as the control plane, not the inference
machine:

```text
Chrome extension
  -> authenticated WebSocket/session gateway
  -> streaming ASR provider (initial hypotheses)
  -> queue of finalized 6–10 s windows
  -> warm GPU worker: Qwen ASR challenger + forced aligner
  -> translation provider + SimAlign worker
  -> D1 job metadata + R2 versioned maps
  -> extension patch stream
```

Add provider-neutral interfaces:

```ts
interface StreamingAsrProvider {
  open(session: AudioSession): AsyncIterable<AsrRevision>;
}

interface TranscriptReconciler {
  fuse(audioHypothesis: Tokens, captionCandidates: CaptionTrack[]): FusedText;
}

interface ForcedAlignerProvider {
  align(audio: PcmWindow, text: FusedText, language: string): WordAlignment;
}

interface TranslationProvider {
  translate(sentences: string[], source: string, target: string): string[];
}

interface CrossLingualAligner {
  align(source: Tokens, target: Tokens): SpanLink[];
}
```

The extension should never contain provider secrets. The gateway issues
short-lived session tokens, enforces per-user/video budgets, deduplicates work,
and streams map patches back to the active `sessionId` only.

## Privacy and legal guardrails

This design changes the current promise that audio is never uploaded, so it
requires explicit product consent and an updated privacy policy before release.

- Capture begins only on a deliberate activation click; Chrome itself enforces
  that user-invocation requirement for `tabCapture`.[^10]
- Show an unmistakable active-capture state and stop immediately when the
  extension is closed or disabled.
- Encrypt audio in transit and keep only a 12-second in-memory rolling window.
- Do not write raw PCM to D1, R2, logs, analytics, crash reports, or queues.
- Configure vendors for the strongest available no-training/zero-retention
  terms and verify those terms before production.
- Persist only text, word times, confidence, fingerprints, and provenance.
- Provide a local-only mode and a delete-my-maps path.
- Obtain legal review for YouTube terms, copyright, privacy disclosures, and
  any proposed shared cache. An extension reduces some distribution concerns;
  it does not automatically remove them. The implemented browser-audio path is
  principal-private, but that privacy boundary is not a substitute for review.

## Delivery plan

### Phase 0 — benchmark spike (1–2 days)

- Build a command-line harness that feeds the same audio clips to Deepgram,
  Qwen3, WhisperX, and one commercial challenger.
- Manually label 100–200 word boundaries across the known failure videos.
- Record WER, boundary error, language-ID accuracy, real-time factor, and cost.
- Confirm the final provider choice with data before wiring production.

### Phase 1 — audio clock and transport (2–4 days)

- Add `tabCapture`, offscreen document, AudioWorklet, and audible loopback.
- Implement session/epoch state, seek/rate/buffer resets, and rolling PCM.
- Add deterministic unit tests for 0.5×, 1×, 1.25×, 1.5×, and 2× playback.

### Phase 2 — live ASR and cache protocol (3–5 days)

- Add authenticated WebSocket streaming and Deepgram adapter.
- Add provisional/stable revisions and wrong-language caption classification.
- Add `AcousticMap` schema, fingerprinted lookup, and stale-session rejection.

### Phase 3 — authoritative alignment (4–7 days)

- Deploy warm Qwen3 ASR/aligner GPU worker.
- Add caption/ASR fusion, window overlap reconciliation, confidence gates, and
  estimated fallback.
- Stream verified patches back without jumping the reader position.

### Phase 4 — paragraph and bilingual mapping (3–5 days)

- Add sentence-tail holding and dynamic-programming paragraph boundaries.
- Add translation plus SimAlign span links and target time projection.
- Render one-word underlines while supporting many-to-many linked highlights.

### Phase 5 — stress, privacy, and launch gates (3–5 days)

- Run the matrix below, add latency dashboards, vendor budgets, deletion, and
  privacy controls.
- Update README, privacy policy, onboarding, permissions explanation, and store
  disclosure.

A narrow audio-verified French/German MVP is approximately 2–3 engineering
weeks after provider credentials and GPU hosting are available. Generalizing the
verified aligner beyond Qwen's 11 languages is an additional track, not a reason
to delay the French/German release.

## Acceptance and stress-test matrix

Use at least the previously reported failures:

- `aMx0d42wzBs` — small variable drift;
- `l6FvMjxJo18` — random French video/load failure;
- `FldhNbzhu6I` — clearly incorrect audio synchronization;
- `YLXE3rdYM8E` — French audio with missing/wrong-language English behavior.

Add randomized samples with:

- no captions;
- accurate manual French captions;
- poor automatic French captions;
- English-only captions over French audio;
- auto-dubbed audio selected;
- French/English code-switching;
- background music, silence, overlapping speakers, and rapid speech;
- preroll/midroll ads;
- repeated seek, pause/resume, tab backgrounding, buffering, and every supported
  playback rate;
- rapid navigation through 20 video IDs in one tab.

Launch targets—not assumed results—should be:

| Metric | Target |
| --- | --- |
| Stale map rendered after navigation | 0 in 10,000 navigation cycles |
| Spoken-language classification | >= 99% on the French/German launch set |
| Source word start-time median absolute error | <= 120 ms |
| Source word start-time p95 absolute error | <= 250 ms |
| Verified token coverage on clear single-speaker speech | >= 95% |
| Paragraphs ending in an unfinished sentence | < 1% |
| Cache-hit render p95 | <= 300 ms |
| First provisional text p95 | <= 1.0 s |
| Verified map delay behind playback p95 | <= 4.0 s |

The benchmark must report metrics separately for manual captions, automatic
captions, wrong-language captions, and no captions. A good aggregate can hide
the exact cases this architecture is meant to fix.

## Immediate implementation decision

Do not keep tuning proportional interpolation as the main timing engine. Keep it
only as the zero-permission fallback and label it `estimated`.

The first code slice should be Phase 0 plus the piecewise media clock from Phase
1. If the clock is wrong, no ASR or aligner can repair absolute YouTube times.
Once that passes rate/seek/buffering simulations, integrate Deepgram for fast
hypotheses and Qwen3 for verified final words. This sequence attacks the actual
failure rather than masking it with new offsets.

## Sources

[^1]: [QwenLM, Qwen3-ASR official repository and model documentation](https://github.com/QwenLM/Qwen3-ASR/blob/main/README.md); [Qwen3-ASR Technical Report](https://arxiv.org/abs/2601.21337).
[^2]: [Deepgram live audio API response schema](https://developers.deepgram.com/reference/speech-to-text/listen-streaming); [Deepgram streaming-latency documentation](https://developers.deepgram.com/docs/measuring-streaming-latency).
[^3]: [SimAlign: High Quality Word Alignments Without Parallel Training Data](https://aclanthology.org/2020.findings-emnlp.147/).
[^4]: [WhisperX: Time-Accurate Speech Transcription of Long-Form Audio](https://arxiv.org/abs/2303.00747).
[^5]: [NVIDIA NeMo Forced Aligner documentation](https://docs.nvidia.com/nemo/speech/nightly/tools/nemo_forced_aligner.html).
[^6]: [OpenAI file transcription guide](https://developers.openai.com/api/docs/guides/speech-to-text); [GPT-Live-Transcribe model documentation](https://developers.openai.com/api/docs/models/gpt-live-transcribe).
[^7]: [Google Cloud Chirp 3 transcription documentation](https://docs.cloud.google.com/speech-to-text/v2/docs/chirp-model).
[^8]: [Microsoft Azure Fast Transcription documentation](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/fast-transcription-create).
[^9]: [Meta AI SeamlessM4T research publication](https://ai.meta.com/research/publications/seamlessm4t-massively-multilingual-multimodal-machine-translation/); [Seamless Communication official repository](https://github.com/facebookresearch/seamless_communication).
[^10]: [Chrome `tabCapture` API documentation](https://developer.chrome.com/docs/extensions/reference/api/tabCapture); [Chrome `offscreen` API documentation](https://developer.chrome.com/docs/extensions/reference/api/offscreen).
[^11]: [Deepgram Nova-3 keyterm prompting documentation](https://developers.deepgram.com/docs/keyterm).
