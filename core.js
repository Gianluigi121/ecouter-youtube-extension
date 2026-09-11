(function exposeEcouterCore(root, factory) {
  const core = factory();
  if (typeof module === 'object' && module.exports) module.exports = core;
  if (root) root.EcouterCore = core;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createEcouterCore() {
  'use strict';

  const BASE_MAP_SCHEMA_VERSION = 2;
  const MAPPING_ALGORITHM_VERSION = 'paragraph-v6';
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

  const LANGUAGE_SIGNAL_WORDS = {
    de: new Set(['aber', 'auch', 'auf', 'das', 'der', 'die', 'ein', 'eine', 'für', 'haben', 'ich', 'ist', 'mit', 'nicht', 'sie', 'und', 'von', 'was', 'wir', 'zu']),
    en: new Set(['and', 'are', 'but', 'for', 'from', 'have', 'here', 'is', 'not', 'of', 'that', 'the', 'this', 'to', 'was', 'we', 'what', 'with', 'you', 'your']),
    es: new Set(['con', 'de', 'el', 'ella', 'en', 'es', 'esta', 'las', 'los', 'más', 'no', 'para', 'pero', 'por', 'que', 'se', 'son', 'una', 'y', 'yo']),
    fr: new Set(['au', 'aux', 'avec', 'ça', 'ce', 'dans', 'de', 'des', 'du', 'elle', 'en', 'est', 'et', 'il', 'je', 'la', 'le', 'les', 'mais', 'nous', 'on', 'pas', 'plus', 'pour', 'que', 'qui', 'sur', 'très', 'tu', 'une', 'vous']),
    it: new Set(['che', 'con', 'da', 'dei', 'del', 'della', 'è', 'gli', 'il', 'in', 'io', 'la', 'le', 'ma', 'non', 'per', 'più', 'sono', 'un', 'una', 'e']),
    nl: new Set(['als', 'dat', 'de', 'een', 'en', 'het', 'ik', 'in', 'is', 'maar', 'met', 'niet', 'om', 'op', 'te', 'van', 'voor', 'wat', 'we', 'zijn']),
    pt: new Set(['com', 'da', 'de', 'do', 'dos', 'ela', 'ele', 'em', 'e', 'é', 'mais', 'não', 'o', 'os', 'para', 'por', 'que', 'se', 'uma', 'você']),
  };

  function inferLanguageFromText(value) {
    const tokens = String(value || '')
      .normalize('NFC')
      .toLocaleLowerCase('und')
      .match(/[\p{L}]+(?:['’][\p{L}]+)?/gu) || [];
    if (tokens.length < 6) return '';

    const scores = Object.entries(LANGUAGE_SIGNAL_WORDS).map(([language, signals]) => {
      let score = tokens.reduce((total, token) => total + Number(signals.has(token)), 0);
      if (language === 'fr') {
        score += tokens.filter((token) => /^(?:[cdjlmnst]|qu)['’]/u.test(token)).length * 1.5;
        score += tokens.filter((token) => /[àâçéèêëîïôùûüÿœ]/u.test(token)).length * 0.35;
      }
      if (language === 'de') score += tokens.filter((token) => /[äöüß]/u.test(token)).length * 0.6;
      if (language === 'es') score += tokens.filter((token) => /[ñ¿¡]/u.test(token)).length * 0.6;
      return { language, score };
    }).sort((left, right) => right.score - left.score);

    const best = scores[0];
    const runnerUp = scores[1];
    const minimumScore = Math.max(3, tokens.length * 0.045);
    if (!best || best.score < minimumScore || best.score < (runnerUp?.score || 0) + 1.5) return '';
    return best.language;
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

  function isCurrentMediaLoad(state = {}) {
    const requestedVideoId = String(state.requestedVideoId || '');
    const currentVideoId = String(state.currentVideoId || '');
    const locationVideoId = extractVideoId(state.locationUrl || '');
    const runMatches = state.requestedRun === undefined
      || state.requestedRun === state.currentRun;
    return Boolean(
      state.active
      && requestedVideoId
      && requestedVideoId === currentVideoId
      && requestedVideoId === locationVideoId
      && runMatches
    );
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
        hasExplicitEnd: Number.isFinite(Number(segment.end))
          && Number(segment.end) > Number(segment.start),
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
        targetTimingAuthority: String(segment.targetTimingAuthority || ''),
        paragraphBoundaryAuthority: String(segment.paragraphBoundaryAuthority || ''),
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
      let nextStart = Number.NaN;
      for (let nextIndex = index + 1; nextIndex < sorted.length; nextIndex += 1) {
        if (sorted[nextIndex].start > segment.start + 0.001) {
          nextStart = sorted[nextIndex].start;
          break;
        }
      }
      const sameStartGroup = sorted.filter((candidate) => (
        Math.abs(candidate.start - segment.start) <= 0.001
      ));
      const shouldSequenceSharedTimestamp = sameStartGroup.length > 1
        && sameStartGroup.every((candidate) => !candidate.hasExplicitEnd && !candidate.words?.length)
        && Number.isFinite(nextStart)
        && nextStart > segment.start;
      let normalizedStart = segment.start;
      let normalizedEnd = Number.NaN;
      if (shouldSequenceSharedTimestamp) {
        const weights = sameStartGroup.map((candidate) => (
          Math.max(1, wordTokenEntries(candidate.source).length)
        ));
        const groupIndex = sameStartGroup.indexOf(segment);
        const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
        const consumedBefore = weights.slice(0, groupIndex).reduce((sum, weight) => sum + weight, 0);
        const consumedAfter = consumedBefore + weights[groupIndex];
        const sharedDuration = nextStart - segment.start;
        normalizedStart = segment.start + (consumedBefore / totalWeight) * sharedDuration;
        normalizedEnd = segment.start + (consumedAfter / totalWeight) * sharedDuration;
      }
      const naturalEnd = Number.isFinite(normalizedEnd) && normalizedEnd > normalizedStart
        ? normalizedEnd
        : Number.isFinite(segment.end) && segment.end > normalizedStart
          ? segment.end
          : Number.isFinite(nextStart) && nextStart > normalizedStart
            ? nextStart
            : safeDuration > normalizedStart
              ? safeDuration
              : normalizedStart + 6;
      const end = Math.max(normalizedStart + 0.02, naturalEnd);
      const normalized = {
        id: `segment-${index + 1}`,
        start: normalizedStart,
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
      if (segment.targetTimingAuthority) {
        normalized.targetTimingAuthority = segment.targetTimingAuthority;
      }
      if (segment.paragraphBoundaryAuthority) {
        normalized.paragraphBoundaryAuthority = segment.paragraphBoundaryAuthority;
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

  function wordTokenEntries(text, language = 'und') {
    const value = String(text || '');
    if (!value.trim()) return [];
    const languageCode = primaryLanguage(language);
    if (!['zh', 'ja', 'th'].includes(languageCode) || /\s/u.test(value)) {
      return [...value.matchAll(/\S+/gu)].map((match) => ({
        word: match[0],
        index: match.index,
        end: match.index + match[0].length,
      }));
    }
    if (typeof Intl.Segmenter !== 'function') {
      return Array.from(value, (word, index) => ({ word, index, end: index + word.length }));
    }
    const output = [];
    for (const part of new Intl.Segmenter(languageCode, { granularity: 'word' }).segment(value)) {
      const token = String(part.segment || '');
      if (!token.trim()) continue;
      if (part.isWordLike || !output.length) {
        output.push({ word: token, index: part.index, end: part.index + token.length });
      } else {
        output[output.length - 1].word += token;
        output[output.length - 1].end = part.index + token.length;
      }
    }
    return output;
  }

  function buildPhraseCues(text, start, end, language = 'und') {
    const safeStart = Number.isFinite(start) ? start : 0;
    const safeEnd = Number.isFinite(end) && end > safeStart ? end : safeStart + 0.2;
    return wordTokenEntries(text, language).map(({ word }) => ({
      word,
      start: safeStart,
      end: safeEnd,
    }));
  }

  function distributeWordEntries(entries, start, end) {
    if (!Array.isArray(entries) || !entries.length) return [];
    const safeStart = Number.isFinite(start) ? start : 0;
    const safeEnd = Number.isFinite(end) && end > safeStart ? end : safeStart + 0.2;
    const weights = entries.map((entry) => {
      const length = String(entry.word || '').replace(/[^\p{L}\p{N}]/gu, '').length;
      return Math.max(1, length ** 0.72);
    });
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    let consumed = 0;
    return entries.map((entry, index) => {
      const cueStart = safeStart + (consumed / total) * (safeEnd - safeStart);
      consumed += weights[index];
      const cueEnd = safeStart + (consumed / total) * (safeEnd - safeStart);
      return { word: entry.word, start: cueStart, end: cueEnd };
    });
  }

  function hasProgressiveFragmentTiming(event) {
    const offsets = (Array.isArray(event?.segs) ? event.segs : [])
      .map((fragment) => {
        const value = fragment?.tOffsetMs;
        if (value === undefined || value === null || value === '') return Number.NaN;
        return Number(value);
      })
      .filter((value) => Number.isFinite(value) && value >= 0);
    return new Set(offsets.map((value) => Math.round(value))).size >= 2;
  }

  function boundRollingCaptionWindows(rawSegments) {
    const sorted = rawSegments
      .filter((segment) => Number.isFinite(segment.start) && segment.start >= 0 && segment.french)
      .sort((left, right) => left.start - right.start);

    return sorted.map((segment, index) => {
      if (segment.hasProgressiveTiming) return segment;
      let nextStart = Number.NaN;
      for (let nextIndex = index + 1; nextIndex < sorted.length; nextIndex += 1) {
        if (sorted[nextIndex].start > segment.start + 0.001) {
          nextStart = sorted[nextIndex].start;
          break;
        }
      }
      if (!Number.isFinite(nextStart)) return segment;
      const end = Number.isFinite(segment.end) && segment.end > segment.start
        ? Math.min(segment.end, nextStart)
        : nextStart;
      return {
        ...segment,
        end: end > segment.start ? end : segment.end,
      };
    });
  }

  function buildJson3FragmentCues(event, start, end, language = 'und') {
    const fragments = Array.isArray(event?.segs) ? event.segs : [];
    const rawText = fragments.map((fragment) => String(fragment?.utf8 || '')).join('');
    const tokens = wordTokenEntries(rawText, language);
    if (!tokens.length) return [];

    const fragmentRanges = [];
    let characterOffset = 0;
    fragments.forEach((fragment, index) => {
      const text = String(fragment?.utf8 || '');
      const rawOffset = fragment?.tOffsetMs;
      const offsetMilliseconds = rawOffset === undefined || rawOffset === null || rawOffset === ''
        ? Number.NaN
        : Number(rawOffset);
      const relativeStart = Number.isFinite(offsetMilliseconds) && offsetMilliseconds >= 0
        ? offsetMilliseconds / 1000
        : Number.NaN;
      fragmentRanges.push({
        index,
        characterStart: characterOffset,
        characterEnd: characterOffset + text.length,
        relativeStart,
      });
      characterOffset += text.length;
    });

    const hasFragmentTiming = hasProgressiveFragmentTiming(event);
    if (!hasFragmentTiming) return distributeWordEntries(tokens, start, end);

    fragmentRanges.forEach((fragment, index) => {
      let relativeStart = fragment.relativeStart;
      if (!Number.isFinite(relativeStart)) {
        for (let previous = index - 1; previous >= 0; previous -= 1) {
          if (Number.isFinite(fragmentRanges[previous].relativeStart)) {
            relativeStart = fragmentRanges[previous].relativeStart;
            break;
          }
        }
      }
      if (!Number.isFinite(relativeStart)) relativeStart = 0;

      let relativeEnd = end - start;
      for (let next = index + 1; next < fragmentRanges.length; next += 1) {
        const candidate = fragmentRanges[next].relativeStart;
        if (Number.isFinite(candidate) && candidate > relativeStart) {
          relativeEnd = candidate;
          break;
        }
      }
      const latestStart = Math.max(start, end - 0.02);
      fragment.start = Math.max(start, Math.min(latestStart, start + relativeStart));
      fragment.end = Math.min(end, Math.max(fragment.start + 0.02, start + relativeEnd));
    });

    const anchoredGroups = [];
    tokens.forEach((token) => {
      const fragment = fragmentRanges.find((candidate) => (
        token.index >= candidate.characterStart && token.index < candidate.characterEnd
      )) || fragmentRanges.at(-1);
      const groupStart = fragment?.start ?? start;
      const groupEnd = fragment?.end ?? end;
      const previous = anchoredGroups.at(-1);
      if (previous && previous.start === groupStart && previous.end === groupEnd) {
        previous.tokens.push(token);
      } else {
        anchoredGroups.push({ start: groupStart, end: groupEnd, tokens: [token] });
      }
    });

    return anchoredGroups.flatMap((group) => (
      distributeWordEntries(group.tokens, group.start, group.end)
    ));
  }

  function parseJson3Captions(payload, language = 'und') {
    if (!payload || !Array.isArray(payload.events)) return [];
    const rawSegments = payload.events.map((event) => {
      const start = Number(event.tStartMs) / 1000;
      const duration = Number(event.dDurationMs) / 1000;
      const end = Number.isFinite(duration) && duration > 0 ? start + duration : Number.NaN;
      const french = Array.isArray(event.segs)
        ? event.segs.map((segment) => segment.utf8 || '').join('')
        : '';
      return {
        start,
        end,
        french: french.replace(/\n+/g, ' '),
        event,
        hasProgressiveTiming: hasProgressiveFragmentTiming(event),
      };
    });
    const boundedSegments = boundRollingCaptionWindows(rawSegments).map((segment) => ({
      ...segment,
      words: Number.isFinite(segment.start) && Number.isFinite(segment.end)
        ? buildJson3FragmentCues(segment.event, segment.start, segment.end, language)
        : undefined,
    }));
    return normalizeSegments(boundedSegments);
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

    return normalizeSegments(boundRollingCaptionWindows(rawSegments));
  }

  function alignTranslationSegments(sourceSegments, translatedSegments, targetLanguage = 'und') {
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
      const uniqueMatches = matches.map((match) => ({
        match,
        text: decodeCaptionText(String(
          match.target || match.translation || match.english || match.source || match.french || match.text || '',
        )),
      })).filter(({ text }) => text && !seen.has(text) && seen.add(text));
      const target = uniqueMatches.map(({ text }) => text).join(' ');
      const targetWords = uniqueMatches.flatMap(({ match, text }) => (
        Array.isArray(match.words) && match.words.length
          ? match.words.map((word) => ({ ...word }))
          : buildWordCues(text, match.start, match.end, targetLanguage)
      ));
      return { ...source, target, english: target, targetWords, englishWords: targetWords };
    });
  }

  function wordTokens(text, language = 'und') {
    return wordTokenEntries(text, language).map(({ word }) => word);
  }

  function joinWordTokens(tokens, language = 'und') {
    return ['zh', 'ja', 'th'].includes(primaryLanguage(language))
      ? tokens.join('')
      : tokens.join(' ');
  }

  function buildWordCues(text, start, end, language = 'und') {
    return distributeWordEntries(wordTokenEntries(text, language), start, end);
  }

  function buildAnchoredWordCues(text, sourceWords, start, end, language = 'und') {
    const entries = wordTokenEntries(text, language);
    if (!entries.length) return [];
    const safeStart = Number.isFinite(start) ? start : 0;
    const safeEnd = Number.isFinite(end) && end > safeStart ? end : safeStart + 0.2;
    const anchors = (Array.isArray(sourceWords) ? sourceWords : [])
      .map((word) => ({
        start: Math.max(safeStart, Number(word?.start)),
        end: Math.min(safeEnd, Number(word?.end)),
      }))
      .filter((word) => Number.isFinite(word.start) && Number.isFinite(word.end) && word.end > word.start)
      .sort((left, right) => left.start - right.start || left.end - right.end);
    if (!anchors.length) return distributeWordEntries(entries, safeStart, safeEnd);

    const boundaryTime = (progress, side) => {
      if (progress <= 0) return anchors[0].start;
      if (progress >= 1) return anchors.at(-1).end;
      const position = progress * anchors.length;
      const rounded = Math.round(position);
      if (Math.abs(position - rounded) < 0.000001) {
        return side === 'start'
          ? anchors[Math.min(rounded, anchors.length - 1)].start
          : anchors[Math.max(0, rounded - 1)].end;
      }
      const index = Math.min(anchors.length - 1, Math.floor(position));
      const fraction = position - index;
      return anchors[index].start + fraction * (anchors[index].end - anchors[index].start);
    };

    return entries.map((entry, index) => {
      const cueStart = boundaryTime(index / entries.length, 'start');
      const rawEnd = boundaryTime((index + 1) / entries.length, 'end');
      return {
        word: entry.word,
        start: cueStart,
        end: Math.max(cueStart + 0.001, rawEnd),
      };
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

      const hasProgressiveTiming = sourceWords.some((word, index) => (
        index > 0 && (word.start > sourceWords[index - 1].start || word.end > sourceWords[index - 1].end)
      ));
      const splittingWords = hasProgressiveTiming
        ? sourceWords
        : buildWordCues(segment.source, segment.start, segment.end, sourceLanguage);

      const targetWords = segment.target
        ? Array.isArray(segment.targetWords) && segment.targetWords.length
          ? segment.targetWords
          : buildAnchoredWordCues(
            segment.target,
            sourceWords,
            segment.start,
            segment.end,
            targetLanguage,
          )
        : [];
      const durationChunks = Math.max(1, Math.ceil((segment.end - segment.start) / maxDuration));
      const chunkWordLimit = Math.min(maxWords, Math.max(1, Math.ceil(splittingWords.length / durationChunks)));
      const hasSentenceBoundary = splittingWords.some((word) => (
        /[.!?…](?:["'’”»\])}]+)?$/u.test(word.word)
      ));
      let offset = 0;
      while (offset < splittingWords.length) {
        let endOffset = Math.min(splittingWords.length, offset + chunkWordLimit);
        let sentenceBoundary = -1;
        for (let index = endOffset - 1; index >= offset; index -= 1) {
          if (/[.!?…](?:["'’”»\])]+)?$/u.test(splittingWords[index].word)) {
            sentenceBoundary = index + 1;
            break;
          }
        }
        // Readability limits are soft. If they land inside a sentence, extend
        // to the next real sentence end instead of publishing an unfinished
        // paragraph. A genuinely long sentence stays one long paragraph.
        if (sentenceBoundary < 0) {
          for (let index = endOffset; index < splittingWords.length; index += 1) {
            if (/[.!?…](?:["'’”»\])]+)?$/u.test(splittingWords[index].word)) {
              sentenceBoundary = index + 1;
              break;
            }
          }
        }
        endOffset = sentenceBoundary > offset
          ? sentenceBoundary
          : hasSentenceBoundary
            ? splittingWords.length
            : endOffset;
        const slice = splittingWords.slice(offset, endOffset);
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
          words: hasProgressiveTiming
            ? slice
            : buildWordCues(sourceText, start, end, sourceLanguage),
          targetWords: translatedSlice,
          paragraphBoundaryAuthority: hasSentenceBoundary
            ? segment.paragraphBoundaryAuthority || 'sentence-aware'
            : 'estimated-caption-boundary',
          sourceCueCount: segment.sourceCueCount || 1,
        });
        offset = endOffset;
      }
    });

    return normalizeSegments(output);
  }

  function splitSegmentsAtSentenceBoundaries(inputSegments, options = {}) {
    const sourceLanguage = normalizeLanguageTag(options.sourceLanguage);
    const targetLanguage = normalizeLanguageTag(options.targetLanguage);
    const output = [];

    normalizeSegments(inputSegments).forEach((segment) => {
      const sourceWords = Array.isArray(segment.words) && segment.words.length
        ? segment.words
        : buildWordCues(segment.source, segment.start, segment.end, sourceLanguage);
      const targetWords = segment.target
        ? Array.isArray(segment.targetWords) && segment.targetWords.length
          ? segment.targetWords
          : buildAnchoredWordCues(
            segment.target,
            sourceWords,
            segment.start,
            segment.end,
            targetLanguage,
          )
        : [];
      const boundaries = sourceWords
        .map((word, index) => (/[.!?…](?:["'’”»\])}]+)?$/u.test(word.word) ? index + 1 : 0))
        .filter((index) => index > 0);
      if (!boundaries.length || (boundaries.length === 1 && boundaries[0] === sourceWords.length)) {
        output.push({ ...segment, words: sourceWords, targetWords });
        return;
      }

      let offset = 0;
      [...boundaries, sourceWords.length].forEach((boundary) => {
        if (boundary <= offset) return;
        const words = sourceWords.slice(offset, boundary);
        const start = words[0].start;
        const end = words.at(-1).end;
        const translated = targetWords.filter((word) => {
          const midpoint = word.start + (word.end - word.start) / 2;
          return midpoint >= start && midpoint < end;
        });
        output.push({
          start,
          end,
          source: joinWordTokens(words.map((word) => word.word), sourceLanguage),
          target: joinWordTokens(translated.map((word) => word.word), targetLanguage),
          words,
          targetWords: translated,
          sourceCueCount: segment.sourceCueCount || 1,
        });
        offset = boundary;
      });
    });

    return normalizeSegments(output);
  }

  function groupSegmentsIntoParagraphs(inputSegments, options = {}) {
    const sourceLanguage = normalizeLanguageTag(options.sourceLanguage);
    const targetLanguage = normalizeLanguageTag(options.targetLanguage);
    const targetWords = Number(options.targetWords) || 46;
    const maxWords = Number(options.maxWords) || 68;
    const maxDuration = Number(options.maxDuration) || 38;
    const hardMaxWords = Math.max(maxWords + 12, Number(options.hardMaxWords) || Math.ceil(maxWords * 1.55));
    const hardMaxDuration = Math.max(maxDuration + 8, Number(options.hardMaxDuration) || maxDuration * 1.55);
    const repairedSegments = splitOversizedSegments(inputSegments, {
      maxWords,
      maxDuration,
      sourceLanguage,
      targetLanguage,
    });
    const segments = splitSegmentsAtSentenceBoundaries(repairedSegments, {
      sourceLanguage,
      targetLanguage,
    });
    if (!segments.length) return [];
    const hasKnownSentenceBoundary = segments.some((segment) => (
      /[.!?…](?:["'’”»\])]+)?$/u.test(String(segment.source || '').trim())
    ));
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
    const flush = (paragraphBoundaryAuthority = 'sentence-aware') => {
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
            : buildAnchoredWordCues(
              segment.target,
              segment.words,
              segment.start,
              segment.end,
              targetLanguage,
            )
          : []
      ));
      paragraphs.push({
        start: first.start,
        end: last.end,
        source,
        target,
        words,
        targetWords,
        targetTimingAuthority: target && bucket.every((segment) => (
          segment.targetTimingAuthority === 'semantic-alignment'
        )) ? 'semantic-alignment' : target ? 'estimated-token-warp' : '',
        paragraphBoundaryAuthority,
        sourceCueCount: bucket.reduce((sum, segment) => sum + (segment.sourceCueCount || 1), 0),
      });
      bucket = [];
      bucketWordCount = 0;
    };

    segments.forEach((segment) => {
      const nextWordCount = countWords(segment.source);
      const previous = bucket[bucket.length - 1];
      const nextTotal = bucketWordCount + nextWordCount;
      const nextDuration = bucket.length ? segment.end - bucket[0].start : segment.end - segment.start;
      const closesPreviousSentence = previous ? endsSentence(previous.source) : false;
      const exceedsSoftLimit = nextTotal > maxWords || nextDuration > maxDuration;
      const exceedsHardLimit = nextTotal > hardMaxWords || nextDuration > hardMaxDuration;
      if (bucket.length && (
        (exceedsSoftLimit && closesPreviousSentence)
        || (!hasKnownSentenceBoundary && exceedsHardLimit)
      )) flush(hasKnownSentenceBoundary ? 'sentence-aware' : 'estimated-caption-boundary');

      bucket.push(segment);
      bucketWordCount += nextWordCount;
      const paragraphDuration = segment.end - bucket[0].start;
      if (
        endsSentence(segment.source)
        && (bucketWordCount >= targetWords
          || bucketWordCount >= hardMaxWords
          || paragraphDuration >= hardMaxDuration)
      ) flush('sentence-aware');
    });
    flush(hasKnownSentenceBoundary ? 'sentence-aware' : 'estimated-caption-boundary');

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
            : buildAnchoredWordCues(
              segment.target,
              segment.words,
              segment.start,
              segment.end,
              targetLanguage,
            )
          : []
      )).filter((word) => word.start < end && word.end > start);

      return {
        start,
        end,
        source: joinWordTokens(words.map((word) => word.word), sourceLanguage),
        target,
        words,
        targetWords,
        targetTimingAuthority: target && overlapping.every((segment) => (
          segment.targetTimingAuthority === 'semantic-alignment'
        )) ? 'semantic-alignment' : target ? 'estimated-timestamp-alignment' : '',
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

  function hydrateSupportedLesson(payload, expected = {}) {
    const fail = (message) => {
      throw new Error(`Invalid supported lesson: ${message}`);
    };
    if (!payload || typeof payload !== 'object') fail('the asset is not an object.');
    if (payload.schemaVersion !== 1) fail('the schema version is unsupported.');
    if (payload.provider !== 'youtube') fail('the media provider is unsupported.');

    const videoId = String(payload.videoId || '');
    const sourceLanguage = normalizeLanguageTag(payload.sourceLanguage);
    const targetLanguage = normalizeLanguageTag(payload.targetLanguage);
    const durationSeconds = Number(payload.durationSeconds);
    if (!videoId || (expected.videoId && videoId !== expected.videoId)) fail('the video identity does not match.');
    if (expected.channelId && String(payload.channelId || '') !== expected.channelId) fail('the channel identity does not match.');
    if (expected.sourceLanguage && primaryLanguage(sourceLanguage) !== primaryLanguage(expected.sourceLanguage)) {
      fail('the source language does not match.');
    }
    if (expected.targetLanguage && primaryLanguage(targetLanguage) !== primaryLanguage(expected.targetLanguage)) {
      fail('the target language does not match.');
    }
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) fail('the duration is invalid.');
    const expectedDuration = Number(expected.durationSeconds);
    const durationTolerance = Math.max(0, Number(expected.durationToleranceSeconds) || 2);
    if (Number.isFinite(expectedDuration) && expectedDuration > 0
      && Math.abs(durationSeconds - expectedDuration) > durationTolerance) {
      fail('the media duration does not match.');
    }

    const rawSegments = Array.isArray(payload.segments) ? payload.segments : [];
    if (!rawSegments.length) fail('the asset has no paragraphs.');
    let previousSegmentEnd = -1;
    let sourceWordCount = 0;
    let targetWordCount = 0;
    const segments = rawSegments.map((rawSegment, segmentIndex) => {
      const start = Number(rawSegment?.start);
      const end = Number(rawSegment?.end);
      const source = decodeCaptionText(String(rawSegment?.source || ''));
      const target = decodeCaptionText(String(rawSegment?.target || ''));
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) {
        fail(`paragraph ${segmentIndex + 1} has an invalid interval.`);
      }
      if (start < previousSegmentEnd - 0.001) fail(`paragraph ${segmentIndex + 1} overlaps the previous paragraph.`);
      if (end > durationSeconds + durationTolerance) fail(`paragraph ${segmentIndex + 1} exceeds the media duration.`);
      if (!source || !target) fail(`paragraph ${segmentIndex + 1} is not bilingual.`);
      previousSegmentEnd = end;

      const hydrateWords = (tuples, label) => {
        if (!Array.isArray(tuples) || !tuples.length) fail(`paragraph ${segmentIndex + 1} has no ${label} words.`);
        return tuples.map((tuple, wordIndex) => {
          if (!Array.isArray(tuple) || tuple.length < 3) {
            fail(`paragraph ${segmentIndex + 1}, ${label} word ${wordIndex + 1} is malformed.`);
          }
          const word = String(tuple[0] || '').normalize('NFC');
          const wordStart = Number(tuple[1]);
          const wordEnd = Number(tuple[2]);
          if (!word || !Number.isFinite(wordStart) || !Number.isFinite(wordEnd) || wordEnd <= wordStart
            || wordStart < start - 0.001 || wordEnd > end + 0.001) {
            fail(`paragraph ${segmentIndex + 1}, ${label} word ${wordIndex + 1} has an invalid interval.`);
          }
          const hydrated = { word, start: wordStart, end: wordEnd };
          if (tuple.length > 3) {
            const sourceTime = Number(tuple[3]);
            if (!Number.isFinite(sourceTime) || sourceTime < start - 0.001 || sourceTime > end + 0.001) {
              fail(`paragraph ${segmentIndex + 1}, ${label} word ${wordIndex + 1} has an invalid source link.`);
            }
            hydrated.sourceTime = sourceTime;
          }
          return hydrated;
        });
      };

      const words = hydrateWords(rawSegment.words, 'source');
      const targetWords = hydrateWords(rawSegment.targetWords, 'target');
      if (joinWordTokens(words.map((word) => word.word), sourceLanguage) !== source) {
        fail(`paragraph ${segmentIndex + 1} source text and word tokens disagree.`);
      }
      if (joinWordTokens(targetWords.map((word) => word.word), targetLanguage) !== target) {
        fail(`paragraph ${segmentIndex + 1} target text and word tokens disagree.`);
      }
      sourceWordCount += words.length;
      targetWordCount += targetWords.length;
      return {
        start,
        end,
        source,
        target,
        words,
        targetWords,
        sourceCueCount: 1,
        targetTimingAuthority: 'semantic-alignment',
        paragraphBoundaryAuthority: 'reviewed-offline',
      };
    });

    const counts = payload.counts || {};
    if (Number(counts.paragraphs) !== segments.length
      || Number(counts.sourceWords) !== sourceWordCount
      || Number(counts.targetWords) !== targetWordCount) {
      fail('the declared paragraph or word counts do not match the asset.');
    }

    return {
      schemaVersion: payload.schemaVersion,
      datasetVersion: String(payload.datasetVersion || ''),
      provider: payload.provider,
      videoId,
      channelId: String(payload.channelId || ''),
      channelName: String(payload.channelName || ''),
      title: String(payload.title || ''),
      durationSeconds,
      sourceLanguage,
      targetLanguage,
      counts: { paragraphs: segments.length, sourceWords: sourceWordCount, targetWords: targetWordCount },
      assetHash: String(expected.assetHash || ''),
      segments: normalizeSegments(segments, durationSeconds),
    };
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
    const paragraphs = precomputed.length ? precomputed : groupSegmentsIntoParagraphs(inputSegments, {
      ...options,
      sourceLanguage,
      targetLanguage: metadata.targetLanguage,
    });
    const canonicalParagraphs = paragraphs.map(stripParagraphTiming);
    const cueCount = cues.length;
    const tokenCount = canonicalParagraphs.reduce((total, paragraph) => total + paragraph.words.length, 0);
    const canonicalLayout = JSON.stringify({
      cueCount,
      tokenCount,
      paragraphs: canonicalParagraphs,
    });
    const identity = [
      metadata.provider || 'unknown',
      metadata.mediaId || '',
      metadata.trackId || '',
      sourceLanguage,
      fingerprint,
      mappingVersion,
      canonicalLayout,
    ].join('\u0000');
    const id = await sha256(identity);
    return {
      schemaVersion: BASE_MAP_SCHEMA_VERSION,
      mappingVersion,
      id,
      fingerprint,
      provider: metadata.provider || 'unknown',
      mediaId: metadata.mediaId || '',
      trackId: metadata.trackId || '',
      sourceLanguage,
      cueCount,
      tokenCount,
      paragraphs: canonicalParagraphs,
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
      const canReuseTimedTarget = text
        && text === paragraph.target
        && Array.isArray(paragraph.targetWords)
        && paragraph.targetWords.length;
      const targetWords = canReuseTimedTarget
        ? paragraph.targetWords
        : text
          ? buildAnchoredWordCues(
            text,
            paragraph.words,
            paragraph.start,
            paragraph.end,
            targetLanguage || translationMap?.targetLanguage,
          )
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

  function findActiveIndices(cues, time) {
    if (!Array.isArray(cues) || !Number.isFinite(time)) return [];
    const active = [];
    cues.forEach((cue, index) => {
      if (time >= cue.start && time < cue.end) active.push({ cue, index });
    });
    if (active.length <= 1) return active.map(({ index }) => index);

    const latestStart = Math.max(...active.map(({ cue }) => cue.start));
    const latest = active.filter(({ cue }) => Math.abs(cue.start - latestStart) < 0.000001);
    const earliestEnd = Math.min(...latest.map(({ cue }) => cue.end));
    const narrowest = latest.filter(({ cue }) => Math.abs(cue.end - earliestEnd) < 0.000001);
    if (narrowest.length === 1) return [narrowest[0].index];

    // Old cached cue-level maps can contain several tokens with one identical
    // interval. Advance through those tokens rather than underlining all of
    // them while the versioned cache is rebuilt.
    const duration = Math.max(0.001, earliestEnd - latestStart);
    const progress = Math.max(0, Math.min(0.999999, (time - latestStart) / duration));
    return [narrowest[Math.floor(progress * narrowest.length)].index];
  }

  return {
    BASE_MAP_SCHEMA_VERSION,
    MAPPING_ALGORITHM_VERSION,
    TRANSLATION_MAP_SCHEMA_VERSION,
    TRANSLATION_MODEL_VERSION,
    alignTranslationSegments,
    applyTranslationMap,
    applyParagraphTimingMap,
    buildAnchoredWordCues,
    buildPhraseCues,
    buildWordCues,
    canonicalizeTimedCues,
    createBaseMap,
    createTranslationMap,
    extractTimestamp,
    extractVideoId,
    findActiveIndex,
    findActiveIndices,
    groupSegmentsIntoParagraphs,
    hydrateSupportedLesson,
    inferLanguageFromText,
    isCurrentMediaLoad,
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
    splitSegmentsAtSentenceBoundaries,
    wordTokenEntries,
    wordTokens,
  };
});
