# `@ecouter/acoustic-core`

Dependency-free acoustic mapping algorithms shared by browser and Node runtimes.
The module contains no audio capture, provider, network, storage, or UI code.
Load `index.js` with CommonJS or as a classic browser script; the browser global
is `EcouterAcousticCore`.

## Main stages

- `createPlaybackSession`, `isSessionMessageCurrent` — reject results from an
  earlier activation, video, audio track, or media-clock epoch.
- `fitMediaClockEpoch`, `buildMediaClockEpochs`, `mapSampleToMediaTime` — fit a
  robust piecewise mapping between PCM sample counters and media time.
- `reconcileCaptionAndAsr` — weighted global caption/ASR reconciliation. Caption
  words can improve spelling and punctuation, but unsupported caption words are
  excluded by default and all fused timings come from ASR.
- `computeStablePrefix`, `mergeOverlappingTokenWindows` — commit stable streaming
  words and merge overlapping ASR windows without duplicate boundaries.
- `validateWordAlignment` — structural, voiced-coverage, second-hypothesis, and
  forced-aligner confidence gates. Results are `verified`, `estimated`, or
  `rejected`.
- `buildSentenceCompleteParagraphs` — dynamic-programming paragraph boundaries
  over finalized sentences, with optional acoustically supported clause splits
  for a single oversized sentence.
- `monotonicSemanticPath`, `buildSpanLinksFromScores` — convert semantic or
  attention score matrices into auditable many-to-many source/target links.
- `projectTargetIntervals` — inherit linked source intervals, union many-source
  spans, subdivide a shared span monotonically across its linked target words,
  globally partition overlaps from separate cross-links, and interpolate only
  unlinked target tokens inside their sentence.
- `buildAcousticMap`, `validateAcousticMap`, `buildBilingualAlignmentMap`, and
  `validateBilingualAlignmentMap` — canonical v1 map builders and validators.

All timestamps use seconds. Link sides contain stable token IDs rather than
array positions. `AcousticMap` status can be `provisional`, `estimated`,
`verified`, or `rejected`; the builder will not retain `verified` unless at
least 90% of words carry forced-alignment provenance and the confidence gates
pass.
