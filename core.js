(function exposeEcouterCore(root, factory) {
  const core = factory();
  if (typeof module === 'object' && module.exports) module.exports = core;
  if (root) root.EcouterCore = core;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createEcouterCore() {
  'use strict';

  const BASE_MAP_SCHEMA_VERSION = 2;
  const MAPPING_ALGORITHM_VERSION = 'paragraph-v2';
  const TRANSLATION_MAP_SCHEMA_VERSION = 1;
  const TRANSLATION_MODEL_VERSION = 'provider-v1';

  function normalizeLanguageTag(value, fallback = 'und') {
    const candidate = String(value || '').trim().replace(/_/g, '-');
    if (!candidate) return fallback;
    try {
      return Intl.getCanonicalLocales(candidate)[0] || fallback;
    } catch {
      return fallback;
    }
  }

  function primaryLanguage(value) {
    return normalizeLanguageTag(value).split('-')[0].toLocaleLowerCase('en');
  }

  function parseTimestamp(value) {
    if (typeof value !== 'string') return Number.NaN;
    const cleaned = value.trim().replace(',', '.');
    const match = cleaned.match(/^(?:(\d+):)?(\d{1,2}):(\d{2}(?:\.\d+)?)$/);
    if (!match) return Number.NaN;
    const hours = Number(match[1] || 0);
    const minutes = Number(match[2]);
    const seconds = Number(match[3]);
    if (![hours, minutes, seconds].every(Number.isFinite) || seconds >= 60) {
      return Number.NaN;
    }
    return hours * 3600 + minutes * 60 + seconds;
  }

  function extractTimestamp(value) {
    if (typeof value !== 'string') return '';
    const matches = value.match(/(?:(?:\d+):)?\d{1,2}:\d{2}(?:[.,]\d+)?/g) || [];
    return matches.find((match) => Number.isFinite(parseTimestamp(match))) || '';
  }

  function extractVideoId(url) {
    try {
      const parsed = new URL(url);
      if (!/(^|\.)youtube\.com$/.test(parsed.hostname)) return '';
      return parsed.pathname === '/watch' ? parsed.searchParams.get('v') || '' : '';
    } catch {
      return '';
    }
  }

  function decodeCaptionText(value) {
    return value
      .replace(/<br\s*\/?\s*>/gi, ' ')
      .replace(/<[^>]*>/g, '')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&apos;/gi, "'")
      .replace(/\s+/g, ' ')
      .trim();
  }

  function normalizeSegments(rawSegments, duration) {
    const safeDuration = Number.isFinite(duration) && duration > 0 ? duration : 0;
    const seen = new Set();
    const sorted = rawSegments
      .map((segment) => ({
        start: Number(segment.start),
        end: Number(segment.end),
        source: decodeCaptionText(String(segment.source || segment.french || segment.text || '')),
        target: segment.target || segment.translation || segment.english
          ? decodeCaptionText(String(segment.target || segment.translation || segment.english))
          : '',
        words: Array.isArray(segment.words) ? segment.words : undefined,
        targetWords: Array.isArray(segment.targetWords)
          ? segment.targetWords
          : Array.isArray(segment.englishWords)
            ? segment.englishWords
            : undefined,
        sourceCueCount: Number(segment.sourceCueCount),
      }))
      .filter((segment) => Number.isFinite(segment.start) && segment.start >= 0 && segment.source)
      .sort((left, right) => left.start - right.start)
      .filter((segment) => {
        const key = `${segment.start.toFixed(3)}\u0000${segment.source}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });

    return sorted.map((segment, index) => {
      const nextStart = sorted[index + 1]?.start;
      const naturalEnd = Number.isFinite(segment.end) && segment.end > segment.start
        ? segment.end
        : Number.isFinite(nextStart) && nextStart > segment.start
          ? nextStart
          : safeDuration > segment.start
            ? safeDuration
            : segment.start + 6;
      const end = Math.max(segment.start + 0.2, naturalEnd);
      const normalized = {
        id: `segment-${index + 1}`,
        start: segment.start,
        end,
        source: segment.source,
        target: segment.target,
        // These aliases keep existing cached data and the original UI build
        // compatible while the reusable pipeline uses neutral field names.
        french: segment.source,
        english: segment.target,
      };
      if (Array.isArray(segment.words)) normalized.words = segment.words;
      if (Array.isArray(segment.targetWords)) {
        normalized.targetWords = segment.targetWords;
        normalized.englishWords = segment.targetWords;
      }
      if (Number.isFinite(segment.sourceCueCount)) {
        normalized.sourceCueCount = segment.sourceCueCount;
      }
      return normalized;
    });
  }

  function parseCaptionFile(input, duration) {
    if (typeof input !== 'string') return [];
    const text = input.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
    if (!text) return [];

    const timedSegments = [];
    const blocks = text.split(/\n{2,}/);

    for (const block of blocks) {
      const lines = block.split('\n').map((line) => line.trim()).filter(Boolean);
      const timingIndex = lines.findIndex((line) => line.includes('-->'));
      if (timingIndex < 0) continue;
      const [rawStart, rawEndWithSettings] = lines[timingIndex].split('-->');
      const rawEnd = rawEndWithSettings?.trim().split(/\s+/)[0] || '';
      const start = parseTimestamp(rawStart.trim());
      const end = parseTimestamp(rawEnd);
      const french = lines.slice(timingIndex + 1).join(' ');
      if (Number.isFinite(start) && french) timedSegments.push({ start, end, french });
    }

    if (timedSegments.length) return normalizeSegments(timedSegments, duration);

    const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
    const copiedSegments = [];
    for (let index = 0; index < lines.length; index += 1) {
      const start = parseTimestamp(lines[index]);
      if (!Number.isFinite(start)) continue;
      const captionLines = [];
      index += 1;
      while (index < lines.length && !Number.isFinite(parseTimestamp(lines[index]))) {
        captionLines.push(lines[index]);
        index += 1;
      }
      index -= 1;
      const french = captionLines.join(' ');
      if (french) copiedSegments.push({ start, french });
    }
    return normalizeSegments(copiedSegments, duration);
  }

  function parseJson3Captions(payload) {
    if (!payload || !Array.isArray(payload.events)) return [];
    const rawSegments = payload.events.map((event) => {
      const start = Number(event.tStartMs) / 1000;
      const duration = Number(event.dDurationMs) / 1000;
      const french = Array.isArray(event.segs)
        ? event.segs.map((segment) => segment.utf8 || '').join('')
        : '';
      return {
        start,
        end: Number.isFinite(duration) && duration > 0 ? start + duration : Number.NaN,
        french: french.replace(/\n+/g, ' '),
      };
    });
    return normalizeSegments(rawSegments);
  }

  function readYoutubeText(value) {
    if (!value) return '';
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.map(readYoutubeText).join('');
    if (typeof value !== 'object') return '';
    if (typeof value.content === 'string') return value.content;
    if (typeof value.simpleText === 'string') return value.simpleText;
    if (Array.isArray(value.runs)) return value.runs.map((run) => run?.text || '').join('');
    return '';
  }

  function readYoutubeMilliseconds(segment, names) {
    const containers = [segment, segment?.segment, segment?.cue].filter(Boolean);
    for (const container of containers) {
      for (const name of names) {
        const value = Number(container?.[name]);
        if (Number.isFinite(value) && value >= 0) return value;
      }
    }
    return Number.NaN;
  }

  function parseYoutubeTranscriptResponse(payload) {
    if (!payload || typeof payload !== 'object') return [];
    const rawSegments = [];
    const stack = [payload];
    const visited = new Set();

    while (stack.length) {
      const value = stack.pop();
      if (!value || typeof value !== 'object' || visited.has(value)) continue;
      visited.add(value);

      const segment = value.transcriptSegmentRenderer || value.transcriptSegmentViewModel;
      if (segment) {
        let startMs = readYoutubeMilliseconds(segment, [
          'startMs',
          'startTimeMs',
          'startTimeMilliseconds',
          'startMilliseconds',
        ]);
        const endMs = readYoutubeMilliseconds(segment, [
          'endMs',
          'endTimeMs',
          'endTimeMilliseconds',
          'endMilliseconds',
        ]);
        const durationMs = readYoutubeMilliseconds(segment, [
          'durationMs',
          'durationMilliseconds',
        ]);
        const timestamp = readYoutubeText(segment.startTimeText)
          || readYoutubeText(segment.timestampText)
          || readYoutubeText(segment.segment?.startTimeText)
          || readYoutubeText(segment.segment?.timestampText);
        if (!Number.isFinite(startMs) && timestamp) startMs = parseTimestamp(timestamp) * 1000;

        const french = readYoutubeText(segment.snippet)
          || readYoutubeText(segment.segment?.snippet)
          || readYoutubeText(segment.cue?.snippet)
          || readYoutubeText(segment.caption)
          || readYoutubeText(segment.segment?.caption);
        if (Number.isFinite(startMs) && french) {
          const computedEndMs = Number.isFinite(endMs)
            ? endMs
            : Number.isFinite(durationMs)
              ? startMs + durationMs
              : Number.NaN;
          rawSegments.push({
            start: startMs / 1000,
            end: computedEndMs / 1000,
            french,
          });
        }
      }

      if (Array.isArray(value)) value.forEach((child) => stack.push(child));
      else Object.values(value).forEach((child) => stack.push(child));
    }

    return normalizeSegments(rawSegments);
  }

  function alignTranslationSegments(sourceSegments, translatedSegments) {
    if (!Array.isArray(sourceSegments) || !Array.isArray(translatedSegments)) return [];
    return sourceSegments.map((source) => {
      const overlapping = translatedSegments.filter((translated) => (
        translated.start < source.end - 0.001
        && translated.end > source.start + 0.001
      ));
      let matches = overlapping;
      if (!matches.length) {
        const closest = translatedSegments.reduce((best, translated) => {
          const distance = Math.abs(translated.start - source.start);
          return !best || distance < best.distance ? { translated, distance } : best;
        }, null);
        if (closest && closest.distance <= 1.5) matches = [closest.translated];
      }

      const seen = new Set();
      const target = matches.map((match) => (
        match.target || match.translation || match.english || match.source || match.french || match.text || ''
      ))
        .map((text) => decodeCaptionText(String(text)))
        .filter((text) => text && !seen.has(text) && seen.add(text))
        .join(' ');
      return { ...source, target, english: target };
    });
  }

  function wordTokens(text, language = 'und') {
    const value = String(text || '').trim();
    if (!value) return [];
    const languageCode = primaryLanguage(language);
    if (!['zh', 'ja', 'th'].includes(languageCode) || /\s/u.test(value)) {
      return value.match(/\S+/gu) || [];
    }
    if (typeof Intl.Segmenter !== 'function') return Array.from(value);
    const output = [];
    for (const part of new Intl.Segmenter(languageCode, { granularity: 'word' }).segment(value)) {
      const token = String(part.segment || '');
      if (!token.trim()) continue;
      if (part.isWordLike || !output.length) output.push(token);
      else output[output.length - 1] += token;
    }
    return output;
  }

  function joinWordTokens(tokens, language = 'und') {
    return ['zh', 'ja', 'th'].includes(primaryLanguage(language))
      ? tokens.join('')
      : tokens.join(' ');
  }

  function buildWordCues(text, start, end, language = 'und') {
    const tokens = wordTokens(text, language);
    if (!tokens.length) return [];
    const safeStart = Number.isFinite(start) ? start : 0;
    const safeEnd = Number.isFinite(end) && end > safeStart ? end : safeStart + 0.2;
    const weights = tokens.map((token) => {
      const length = token.replace(/[^\p{L}\p{N}]/gu, '').length;
      return Math.max(1, length ** 0.72);
    });
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    let consumed = 0;
    return tokens.map((word, index) => {
      const cueStart = safeStart + (consumed / total) * (safeEnd - safeStart);
      consumed += weights[index];
      const cueEnd = safeStart + (consumed / total) * (safeEnd - safeStart);
      return { word, start: cueStart, end: cueEnd };
    });
  }

  function splitOversizedSegments(inputSegments, options = {}) {
    const maxWords = Math.max(8, Number(options.maxWords) || 68);
    const maxDuration = Math.max(6, Number(options.maxDuration) || 38);
    const sourceLanguage = normalizeLanguageTag(options.sourceLanguage);
    const targetLanguage = normalizeLanguageTag(options.targetLanguage);
    const segments = normalizeSegments(inputSegments);
    const output = [];

    segments.forEach((segment) => {
      const sourceWords = Array.isArray(segment.words) && segment.words.length
        ? segment.words
        : buildWordCues(segment.source, segment.start, segment.end, sourceLanguage);
      const needsSplit = sourceWords.length > maxWords || segment.end - segment.start > maxDuration;
      if (!needsSplit || sourceWords.length < 2) {
        output.push(segment);
        return;
      }

      const targetWords = segment.target
        ? Array.isArray(segment.targetWords) && segment.targetWords.length
          ? segment.targetWords
          : buildWordCues(segment.target, segment.start, segment.end, targetLanguage)
        : [];
      const durationChunks = Math.max(1, Math.ceil((segment.end - segment.start) / maxDuration));
      const chunkWordLimit = Math.min(maxWords, Math.max(1, Math.ceil(sourceWords.length / durationChunks)));
      let offset = 0;
      while (offset < sourceWords.length) {
        let endOffset = Math.min(sourceWords.length, offset + chunkWordLimit);
        const minimumBoundary = Math.min(endOffset, offset + Math.max(4, Math.floor(chunkWordLimit * 0.55)));
        for (let index = endOffset - 1; index >= minimumBoundary; index -= 1) {
          if (/[.!?…](?:["'’”»\])]+)?$/u.test(sourceWords[index].word)) {
            endOffset = index + 1;
            break;
          }
        }
        const slice = sourceWords.slice(offset, endOffset);
        const start = slice[0].start;
        const end = slice[slice.length - 1].end;
        const translatedSlice = targetWords.filter((word) => word.start < end && word.end > start);
        const sourceText = joinWordTokens(slice.map((word) => word.word), sourceLanguage);
        const targetText = joinWordTokens(translatedSlice.map((word) => word.word), targetLanguage);
        output.push({
          start,
          end,
          source: sourceText,
          target: targetText,
          words: slice,
          targetWords: translatedSlice,
          sourceCueCount: segment.sourceCueCount || 1,
        });
        offset = endOffset;
      }
    });

    return normalizeSegments(output);
  }

  function groupSegmentsIntoParagraphs(inputSegments, options = {}) {
    const sourceLanguage = normalizeLanguageTag(options.sourceLanguage);
    const targetLanguage = normalizeLanguageTag(options.targetLanguage);
    const targetWords = Number(options.targetWords) || 46;
    const maxWords = Number(options.maxWords) || 68;
    const maxDuration = Number(options.maxDuration) || 38;
    const hardPause = Number(options.hardPause) || 2.4;
    const segments = splitOversizedSegments(inputSegments, {
      maxWords,
      maxDuration,
      sourceLanguage,
      targetLanguage,
    });
    if (!segments.length) return [];
    const paragraphs = [];
    let bucket = [];
    let bucketWordCount = 0;

    const countWords = (text) => wordTokens(text, sourceLanguage).length;
    const endsSentence = (text) => /[.!?…](?:["'’”»\])]+)?$/.test(String(text || '').trim());
    const joinText = (items, key, language) => {
      const separator = ['zh', 'ja', 'th'].includes(primaryLanguage(language)) ? '' : ' ';
      return items
        .map((item) => String(item[key] || '').trim())
        .filter(Boolean)
        .join(separator)
        .replace(/\s+/g, ' ')
        .trim();
    };
    const flush = () => {
      if (!bucket.length) return;
      const first = bucket[0];
      const last = bucket[bucket.length - 1];
      const source = joinText(bucket, 'source', sourceLanguage);
      const target = joinText(bucket, 'target', targetLanguage);
      const words = bucket.flatMap((segment) => (
        Array.isArray(segment.words) && segment.words.length
          ? segment.words
          : buildWordCues(segment.source, segment.start, segment.end, sourceLanguage)
      ));
      const targetWords = bucket.flatMap((segment) => (
        segment.target
          ? Array.isArray(segment.targetWords) && segment.targetWords.length
            ? segment.targetWords
            : buildWordCues(segment.target, segment.start, segment.end, targetLanguage)
          : []
      ));
      paragraphs.push({
        start: first.start,
        end: last.end,
        source,
        target,
        words,
        targetWords,
        sourceCueCount: bucket.reduce((sum, segment) => sum + (segment.sourceCueCount || 1), 0),
      });
      bucket = [];
      bucketWordCount = 0;
    };

    segments.forEach((segment) => {
      const previous = bucket[bucket.length - 1];
      const nextWordCount = countWords(segment.source);
      const gap = previous ? Math.max(0, segment.start - previous.end) : 0;
      const duration = previous ? previous.end - bucket[0].start : 0;
      if (bucket.length && (
        bucketWordCount >= maxWords
        || duration >= maxDuration
        || (gap >= hardPause && bucketWordCount >= 18)
      )) flush();

      bucket.push(segment);
      bucketWordCount += nextWordCount;
      const paragraphDuration = segment.end - bucket[0].start;
      if (
        bucketWordCount >= maxWords
        || paragraphDuration >= maxDuration
        || (bucketWordCount >= targetWords && endsSentence(segment.source))
      ) flush();
    });
    flush();

    return normalizeSegments(paragraphs);
  }

  function applyParagraphTimingMap(inputSegments, timingMap, options = {}) {
    const sourceLanguage = normalizeLanguageTag(options.sourceLanguage || timingMap?.sourceLanguage);
    const targetLanguage = normalizeLanguageTag(options.targetLanguage || timingMap?.targetLanguage);
    const segments = normalizeSegments(inputSegments);
    const mappedParagraphs = Array.isArray(timingMap?.paragraphs) ? timingMap.paragraphs : [];
    if (!segments.length || !mappedParagraphs.length) return [];

    const sourceWords = segments.flatMap((segment) => (
      Array.isArray(segment.words) && segment.words.length
        ? segment.words.map((word) => ({ ...word }))
        : buildWordCues(segment.source, segment.start, segment.end, sourceLanguage)
    ));
    const mappedWordCount = mappedParagraphs.reduce((total, paragraph) => (
      total + (Array.isArray(paragraph.words) ? paragraph.words.length : 0)
    ), 0);
    if (!sourceWords.length || sourceWords.length !== mappedWordCount) return [];

    let wordOffset = 0;
    const paragraphs = mappedParagraphs.map((paragraph) => {
      const wordTimes = paragraph.words;
      const words = sourceWords.slice(wordOffset, wordOffset + wordTimes.length)
        .map((sourceWord, index) => ({
          word: sourceWord.word,
          start: Number(wordTimes[index][0]),
          end: Number(wordTimes[index][1]),
        }));
      wordOffset += wordTimes.length;

      const start = Number(paragraph.start);
      const end = Number(paragraph.end);
      const overlapping = segments.filter((segment) => (
        segment.start < end - 0.001 && segment.end > start + 0.001
      ));
      const target = overlapping.map((segment) => segment.target || '')
        .filter(Boolean)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      const targetWords = overlapping.flatMap((segment) => (
        segment.target
          ? Array.isArray(segment.targetWords) && segment.targetWords.length
            ? segment.targetWords
            : buildWordCues(segment.target, segment.start, segment.end, targetLanguage)
          : []
      )).filter((word) => word.start < end && word.end > start);

      return {
        start,
        end,
        source: joinWordTokens(words.map((word) => word.word), sourceLanguage),
        target,
        words,
        targetWords,
        sourceCueCount: overlapping.length,
      };
    });

    if (paragraphs.some((paragraph) => (
      !Number.isFinite(paragraph.start)
      || !Number.isFinite(paragraph.end)
      || paragraph.end <= paragraph.start
      || paragraph.words.some((word) => (
        !Number.isFinite(word.start)
        || !Number.isFinite(word.end)
        || word.end <= word.start
      ))
    ))) return [];

    return normalizeSegments(paragraphs);
  }

  function canonicalizeTimedCues(inputSegments) {
    return normalizeSegments(inputSegments).map((segment) => ({
      start: Math.round(segment.start * 1000) / 1000,
      end: Math.round(segment.end * 1000) / 1000,
      source: segment.source.normalize('NFC').replace(/\s+/gu, ' ').trim(),
    }));
  }

  async function sha256(value) {
    const text = String(value || '');
    const subtle = globalThis.crypto?.subtle;
    if (subtle) {
      const digest = await subtle.digest('SHA-256', new TextEncoder().encode(text));
      return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
    }
    if (typeof require === 'function') {
      return require('node:crypto').createHash('sha256').update(text).digest('hex');
    }
    throw new Error('SHA-256 is unavailable in this environment.');
  }

  function stripParagraphTiming(paragraph) {
    return {
      start: Math.round(paragraph.start * 1000) / 1000,
      end: Math.round(paragraph.end * 1000) / 1000,
      words: (paragraph.words || []).map((word) => ([
        Math.round(word.start * 1000) / 1000,
        Math.round(word.end * 1000) / 1000,
      ])),
    };
  }

  async function createBaseMap(inputSegments, metadata = {}, options = {}) {
    const sourceLanguage = normalizeLanguageTag(metadata.sourceLanguage);
    const cues = canonicalizeTimedCues(inputSegments);
    const fingerprint = await sha256(JSON.stringify(cues));
    const precomputed = options.timingMap
      ? applyParagraphTimingMap(inputSegments, options.timingMap, metadata)
      : [];
    const mappingVersion = precomputed.length
      ? `timing-map-v${Number(options.timingMap.schemaVersion) || 1}`
      : options.mappingVersion || MAPPING_ALGORITHM_VERSION;
    const identity = [
      metadata.provider || 'unknown',
      metadata.mediaId || '',
      metadata.trackId || '',
      sourceLanguage,
      fingerprint,
      mappingVersion,
    ].join('\u0000');
    const id = await sha256(identity);
    const paragraphs = precomputed.length ? precomputed : groupSegmentsIntoParagraphs(inputSegments, {
      ...options,
      sourceLanguage,
      targetLanguage: metadata.targetLanguage,
    });
    return {
      schemaVersion: BASE_MAP_SCHEMA_VERSION,
      mappingVersion,
      id,
      fingerprint,
      provider: metadata.provider || 'unknown',
      mediaId: metadata.mediaId || '',
      trackId: metadata.trackId || '',
      sourceLanguage,
      cueCount: cues.length,
      tokenCount: paragraphs.reduce((total, paragraph) => total + paragraph.words.length, 0),
      paragraphs: paragraphs.map(stripParagraphTiming),
    };
  }

  async function createTranslationMap(baseMapId, targetLanguage, translations, options = {}) {
    const language = normalizeLanguageTag(targetLanguage);
    const modelVersion = options.modelVersion || TRANSLATION_MODEL_VERSION;
    const id = await sha256([baseMapId, language, modelVersion].join('\u0000'));
    return {
      schemaVersion: TRANSLATION_MAP_SCHEMA_VERSION,
      modelVersion,
      id,
      baseMapId,
      targetLanguage: language,
      paragraphs: (translations || []).map((value, index) => ({
        paragraphId: `${baseMapId}:${index}`,
        text: decodeCaptionText(String(value?.text || value?.target || value || '')),
      })),
    };
  }

  function applyTranslationMap(inputParagraphs, translationMap, targetLanguage = '') {
    const paragraphs = normalizeSegments(inputParagraphs);
    const translations = Array.isArray(translationMap?.paragraphs) ? translationMap.paragraphs : [];
    return paragraphs.map((paragraph, index) => {
      const text = decodeCaptionText(String(translations[index]?.text || ''));
      const targetWords = text
        ? buildWordCues(text, paragraph.start, paragraph.end, targetLanguage || translationMap?.targetLanguage)
        : [];
      return normalizeSegments([{ ...paragraph, target: text, targetWords }])[0];
    });
  }

  function normalizeForComparison(value, language = 'und', options = {}) {
    let text = String(value || '').normalize('NFC').toLocaleLowerCase(normalizeLanguageTag(language));
    if (options.accentInsensitive) {
      text = text.normalize('NFD').replace(/\p{M}+/gu, '').normalize('NFC');
    }
    return text.replace(/[^\p{L}\p{N}']+/gu, ' ').replace(/\s+/gu, ' ').trim();
  }

  function scoreDictation(expected, actual, language = 'und', options = {}) {
    const expectedTokens = wordTokens(normalizeForComparison(expected, language, options), language);
    const actualTokens = wordTokens(normalizeForComparison(actual, language, options), language);
    const rows = Array.from({ length: expectedTokens.length + 1 }, () => (
      Array(actualTokens.length + 1).fill(0)
    ));
    for (let left = 0; left <= expectedTokens.length; left += 1) rows[left][0] = left;
    for (let right = 0; right <= actualTokens.length; right += 1) rows[0][right] = right;
    for (let left = 1; left <= expectedTokens.length; left += 1) {
      for (let right = 1; right <= actualTokens.length; right += 1) {
        const cost = expectedTokens[left - 1] === actualTokens[right - 1] ? 0 : 1;
        rows[left][right] = Math.min(
          rows[left - 1][right] + 1,
          rows[left][right - 1] + 1,
          rows[left - 1][right - 1] + cost,
        );
      }
    }
    const distance = rows[expectedTokens.length][actualTokens.length];
    const denominator = Math.max(1, expectedTokens.length, actualTokens.length);
    return {
      accuracy: Math.max(0, Math.round((1 - distance / denominator) * 100)),
      distance,
      expectedTokenCount: expectedTokens.length,
      actualTokenCount: actualTokens.length,
    };
  }

  function findActiveIndex(segments, time) {
    if (!Array.isArray(segments) || !segments.length || !Number.isFinite(time)) return -1;
    let low = 0;
    let high = segments.length - 1;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const segment = segments[middle];
      if (time < segment.start) high = middle - 1;
      else if (time >= segment.end) low = middle + 1;
      else return middle;
    }
    return -1;
  }

  return {
    BASE_MAP_SCHEMA_VERSION,
    MAPPING_ALGORITHM_VERSION,
    TRANSLATION_MAP_SCHEMA_VERSION,
    TRANSLATION_MODEL_VERSION,
    alignTranslationSegments,
    applyTranslationMap,
    applyParagraphTimingMap,
    buildWordCues,
    canonicalizeTimedCues,
    createBaseMap,
    createTranslationMap,
    extractTimestamp,
    extractVideoId,
    findActiveIndex,
    groupSegmentsIntoParagraphs,
    joinWordTokens,
    normalizeForComparison,
    normalizeLanguageTag,
    normalizeSegments,
    parseCaptionFile,
    parseJson3Captions,
    parseYoutubeTranscriptResponse,
    parseTimestamp,
    primaryLanguage,
    scoreDictation,
    sha256,
    splitOversizedSegments,
    wordTokens,
  };
});
