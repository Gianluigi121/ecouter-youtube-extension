(function exposeEcouterCore(root, factory) {
  const core = factory();
  if (typeof module === 'object' && module.exports) module.exports = core;
  if (root) root.EcouterCore = core;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createEcouterCore() {
  'use strict';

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
        french: decodeCaptionText(String(segment.french || segment.text || '')),
        english: segment.english ? decodeCaptionText(String(segment.english)) : '',
        words: Array.isArray(segment.words) ? segment.words : undefined,
        englishWords: Array.isArray(segment.englishWords) ? segment.englishWords : undefined,
        sourceCueCount: Number(segment.sourceCueCount),
      }))
      .filter((segment) => Number.isFinite(segment.start) && segment.start >= 0 && segment.french)
      .sort((left, right) => left.start - right.start)
      .filter((segment) => {
        const key = `${segment.start.toFixed(3)}\u0000${segment.french}`;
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
        french: segment.french,
        english: segment.english,
      };
      if (Array.isArray(segment.words)) normalized.words = segment.words;
      if (Array.isArray(segment.englishWords)) normalized.englishWords = segment.englishWords;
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
      const english = matches.map((match) => match.english || match.french || match.text || '')
        .map((text) => decodeCaptionText(String(text)))
        .filter((text) => text && !seen.has(text) && seen.add(text))
        .join(' ');
      return { ...source, english };
    });
  }

  function wordTokens(text) {
    return String(text || '').trim().match(/\S+/g) || [];
  }

  function buildWordCues(text, start, end) {
    const tokens = wordTokens(text);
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

  function groupSegmentsIntoParagraphs(inputSegments, options = {}) {
    const segments = normalizeSegments(inputSegments);
    if (!segments.length) return [];
    const targetWords = Number(options.targetWords) || 46;
    const maxWords = Number(options.maxWords) || 68;
    const maxDuration = Number(options.maxDuration) || 38;
    const hardPause = Number(options.hardPause) || 2.4;
    const paragraphs = [];
    let bucket = [];
    let bucketWordCount = 0;

    const countWords = (text) => wordTokens(text).length;
    const endsSentence = (text) => /[.!?…](?:["'’”»\])]+)?$/.test(String(text || '').trim());
    const joinText = (items, key) => items
      .map((item) => String(item[key] || '').trim())
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    const flush = () => {
      if (!bucket.length) return;
      const first = bucket[0];
      const last = bucket[bucket.length - 1];
      const french = joinText(bucket, 'french');
      const english = joinText(bucket, 'english');
      const words = bucket.flatMap((segment) => (
        Array.isArray(segment.words) && segment.words.length
          ? segment.words
          : buildWordCues(segment.french, segment.start, segment.end)
      ));
      const englishWords = bucket.flatMap((segment) => (
        segment.english
          ? Array.isArray(segment.englishWords) && segment.englishWords.length
            ? segment.englishWords
            : buildWordCues(segment.english, segment.start, segment.end)
          : []
      ));
      paragraphs.push({
        start: first.start,
        end: last.end,
        french,
        english,
        words,
        englishWords,
        sourceCueCount: bucket.reduce((sum, segment) => sum + (segment.sourceCueCount || 1), 0),
      });
      bucket = [];
      bucketWordCount = 0;
    };

    segments.forEach((segment) => {
      const previous = bucket[bucket.length - 1];
      const nextWordCount = countWords(segment.french);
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
        || (bucketWordCount >= targetWords && endsSentence(segment.french))
      ) flush();
    });
    flush();

    return normalizeSegments(paragraphs);
  }

  function applyParagraphTimingMap(inputSegments, timingMap) {
    const segments = normalizeSegments(inputSegments);
    const mappedParagraphs = Array.isArray(timingMap?.paragraphs) ? timingMap.paragraphs : [];
    if (!segments.length || !mappedParagraphs.length) return [];

    const sourceWords = segments.flatMap((segment) => (
      Array.isArray(segment.words) && segment.words.length
        ? segment.words.map((word) => ({ ...word }))
        : buildWordCues(segment.french, segment.start, segment.end)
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
      const english = overlapping.map((segment) => segment.english || '')
        .filter(Boolean)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      const englishWords = overlapping.flatMap((segment) => (
        segment.english
          ? Array.isArray(segment.englishWords) && segment.englishWords.length
            ? segment.englishWords
            : buildWordCues(segment.english, segment.start, segment.end)
          : []
      )).filter((word) => word.start < end && word.end > start);

      return {
        start,
        end,
        french: words.map((word) => word.word).join(' '),
        english,
        words,
        englishWords,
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
    alignTranslationSegments,
    applyParagraphTimingMap,
    buildWordCues,
    extractTimestamp,
    extractVideoId,
    findActiveIndex,
    groupSegmentsIntoParagraphs,
    normalizeSegments,
    parseCaptionFile,
    parseJson3Captions,
    parseYoutubeTranscriptResponse,
    parseTimestamp,
    wordTokens,
  };
});
