# Supported lesson assets

Écouter has two deliberately separate execution paths:

1. An exact video listed in `supported-lessons/index.json` loads a packaged, checksum-verified bilingual lesson before any YouTube caption request. Its reviewed paragraph boundaries, French word intervals, English text, and English-to-French word mapping are rendered directly. Audio transcription is stopped so asynchronous evidence cannot rewrite the reviewed lesson.
2. Any other video continues through the reusable YouTube caption/audio/translation pipeline. A missing, corrupt, wrong-language, wrong-video, wrong-channel, or wrong-duration supported asset is rejected and falls back to that generic path.

Generate one channel or selected lessons from the website library:

```sh
node scripts/build-supported-lessons.js ../public/data/youtube/leo supported-lessons UCuZ4Np7Sg_Tu6Geq71JaeeA QwWgrYHv53A
```

Generate every computed lesson from all four website channels:

```sh
node scripts/build-supported-lessons.js --catalog scripts/supported-channel-catalog.json ../public/data/youtube supported-lessons
```

The catalog build enumerates the JSON files that actually exist in each configured channel directory. It does not support a channel by name or channel ID alone, so newly uploaded or otherwise uncomputed videos continue through the generic pipeline until a reviewed local asset is added and the index is rebuilt.

The generator ports the website's English word-display timing exactly. It retains each English word's semantic French source time separately, subdivides words that share one source span, and applies the same sentence-level smoothing for severe translation reordering.

The French word times retain the authority declared by each website lesson. The current Leo library uses normalized YouTube JSON3 timing, while other computed libraries may declare offline audio/forced-alignment sources. Packaging a lesson does not upgrade its timing authority. A future reviewed alignment pass can replace word intervals and regenerate the same extension assets without changing the runtime pipeline.
