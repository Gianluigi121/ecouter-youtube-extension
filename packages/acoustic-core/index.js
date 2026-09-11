(function exposeEcouterAcousticCore(root, factory) {
  const acousticCore = factory();
  if (typeof module === 'object' && module.exports) module.exports = acousticCore;
  if (root) root.EcouterAcousticCore = acousticCore;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createAcousticCore() {
  'use strict';

  const ACOUSTIC_MAP_SCHEMA_VERSION = 1;
  const BILINGUAL_ALIGNMENT_MAP_SCHEMA_VERSION = 1;
  const ACOUSTIC_PIPELINE_VERSION = 'acoustic-v1';
  const TERMINAL_PUNCTUATION = /[.!?…。！？](?:["'’”»)\]}]+)?$/u;
  const CLAUSE_PUNCTUATION = /[,;:—–](?:["'’”»)\]}]+)?$/u;
  const RESET_EVENTS = new Set([
    'activate',
    'audio-track-change',
    'buffering',
    'content-change',
    'pause',
    'play',
    'ratechange',
    'seeked',
    'seeking',
  ]);

  function clamp(value, minimum = 0, maximum = 1) {
    return Math.max(minimum, Math.min(maximum, Number(value)));
  }

  function finiteNumber(value, fallback = Number.NaN) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  function round(value, places = 6) {
    const scale = 10 ** places;
    return Math.round(Number(value) * scale) / scale;
  }

  function median(values) {
    const sorted = values.filter(Number.isFinite).sort((left, right) => left - right);
    if (!sorted.length) return Number.NaN;
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  }

  function percentile(values, proportion) {
    const sorted = values.filter(Number.isFinite).sort((left, right) => left - right);
    if (!sorted.length) return Number.NaN;
    const position = clamp(proportion) * (sorted.length - 1);
    const lower = Math.floor(position);
    const upper = Math.ceil(position);
    if (lower === upper) return sorted[lower];
    return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
  }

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

  function lexicalForm(value, options = {}) {
    let text = String(value || '')
      .normalize('NFKC')
      .replace(/[`´‘’ʼ]/gu, "'")
      .toLocaleLowerCase(normalizeLanguageTag(options.language));
    text = text.replace(/œ/gu, 'oe').replace(/æ/gu, 'ae').replace(/ß/gu, 'ss');
    text = text.replace(/^[^\p{L}\p{M}\p{N}]+|[^\p{L}\p{M}\p{N}]+$/gu, '');
    if (options.removeApostrophes) text = text.replace(/'/gu, '');
    if (options.removeDiacritics) {
      text = text.normalize('NFD').replace(/\p{M}+/gu, '').normalize('NFC');
    }
    return text;
  }

  function isOnlyPunctuation(value) {
    return Boolean(String(value || '').trim()) && !/[\p{L}\p{M}\p{N}]/u.test(String(value));
  }

  function tokenizeText(value, language = 'und') {
    const text = String(value || '').normalize('NFC').trim();
    if (!text) return [];
    const tokens = [];
    let prefix = '';

    if (typeof Intl?.Segmenter === 'function') {
      const segmenter = new Intl.Segmenter(normalizeLanguageTag(language), { granularity: 'word' });
      for (const part of segmenter.segment(text)) {
        const token = part.segment;
        if (!token.trim()) continue;
        if (part.isWordLike) {
          tokens.push(`${prefix}${token}`);
          prefix = '';
        } else if (tokens.length && /^[,.;:!?…、。！？%"'’”»)\]}]+$/u.test(token)) {
          tokens[tokens.length - 1] += token;
        } else {
          prefix += token;
        }
      }
      if (prefix) {
        if (tokens.length) tokens[tokens.length - 1] += prefix;
        else tokens.push(prefix);
      }
      return tokens;
    }

    return text.match(/[\p{L}\p{M}\p{N}]+(?:['’][\p{L}\p{M}\p{N}]+)*(?:[^\s\p{L}\p{M}\p{N}]+)?/gu) || [];
  }

  function coerceTokens(input, options = {}) {
    const language = normalizeLanguageTag(options.language);
    const prefix = String(options.prefix || 'token');
    const values = typeof input === 'string' ? tokenizeText(input, language) : Array.isArray(input) ? input : [];
    return values.map((value, index) => {
      const record = typeof value === 'string' ? { text: value } : { ...(value || {}) };
      const text = String(record.text ?? record.word ?? record.token ?? '').normalize('NFC').trim();
      const confidence = Number.isFinite(Number(record.confidence))
        ? clamp(record.confidence)
        : Number.isFinite(Number(options.defaultConfidence))
          ? clamp(options.defaultConfidence)
          : 0.75;
      const provenance = Array.isArray(record.provenance)
        ? [...new Set(record.provenance.map(String).filter(Boolean))]
        : record.provenance
          ? [String(record.provenance)]
          : options.provenance
            ? [String(options.provenance)]
            : [];
      return {
        ...record,
        id: String(record.id || `${prefix}-${index}`),
        text,
        start: finiteNumber(record.start),
        end: finiteNumber(record.end),
        confidence,
        provenance,
        normalized: lexicalForm(text, { language }),
      };
    }).filter((token) => token.text);
  }

  function joinTokenText(tokens, language = 'und') {
    const compact = new Set(['zh', 'ja', 'th']);
    return tokens.map((token) => String((token?.text ?? token?.word ?? token) || '')).join(
      compact.has(primaryLanguage(language)) ? '' : ' ',
    ).replace(/\s+([,.;:!?…、。！？])/gu, '$1').trim();
  }

  function normalizedEditDistance(left, right) {
    const a = Array.from(String(left || ''));
    const b = Array.from(String(right || ''));
    if (!a.length || !b.length) return a.length === b.length ? 0 : 1;
    let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
    for (let leftIndex = 1; leftIndex <= a.length; leftIndex += 1) {
      const current = [leftIndex];
      for (let rightIndex = 1; rightIndex <= b.length; rightIndex += 1) {
        current[rightIndex] = Math.min(
          current[rightIndex - 1] + 1,
          previous[rightIndex] + 1,
          previous[rightIndex - 1] + Number(a[leftIndex - 1] !== b[rightIndex - 1]),
        );
      }
      previous = current;
    }
    return previous[b.length] / Math.max(a.length, b.length);
  }

  function equivalentPair(left, right, equivalents = []) {
    const leftValue = lexicalForm(left, { removeDiacritics: true, removeApostrophes: true });
    const rightValue = lexicalForm(right, { removeDiacritics: true, removeApostrophes: true });
    return equivalents.some((entry) => {
      const values = Array.isArray(entry) ? entry : [entry?.left, entry?.right];
      if (values.length < 2) return false;
      const normalized = values.map((value) => lexicalForm(value, {
        removeDiacritics: true,
        removeApostrophes: true,
      }));
      return normalized.includes(leftValue) && normalized.includes(rightValue);
    });
  }

  function tokenSimilarity(left, right, options = {}) {
    const leftText = String(left?.text ?? left ?? '');
    const rightText = String(right?.text ?? right ?? '');
    if (!leftText || !rightText) return 0;
    const language = options.language;
    const exactLeft = lexicalForm(leftText, { language });
    const exactRight = lexicalForm(rightText, { language });
    if (exactLeft && exactLeft === exactRight) return 1;
    if (isOnlyPunctuation(leftText) || isOnlyPunctuation(rightText)) {
      return leftText === rightText ? 1 : Number(isOnlyPunctuation(leftText) && isOnlyPunctuation(rightText)) * 0.45;
    }
    const accentLeft = lexicalForm(leftText, { language, removeDiacritics: true });
    const accentRight = lexicalForm(rightText, { language, removeDiacritics: true });
    if (accentLeft && accentLeft === accentRight) return 0.96;
    const apostropheLeft = lexicalForm(leftText, {
      language,
      removeDiacritics: true,
      removeApostrophes: true,
    });
    const apostropheRight = lexicalForm(rightText, {
      language,
      removeDiacritics: true,
      removeApostrophes: true,
    });
    if (apostropheLeft && apostropheLeft === apostropheRight) return 0.92;
    if (equivalentPair(leftText, rightText, options.equivalents)) return 0.9;
    return clamp(1 - normalizedEditDistance(accentLeft, accentRight));
  }

  function stableHash(value) {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    let first = 0x811c9dc5;
    let second = 0x9e3779b9;
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      first = Math.imul(first ^ code, 0x01000193) >>> 0;
      second = Math.imul(second ^ (code + index), 0x85ebca6b) >>> 0;
    }
    return `${first.toString(16).padStart(8, '0')}${second.toString(16).padStart(8, '0')}`;
  }

  function createPlaybackSession(input = {}) {
    const provider = String(input.provider || 'youtube');
    const videoId = String(input.videoId || input.mediaId || '');
    const audioTrackId = String(input.audioTrackId || 'original');
    const activationRun = Number.isFinite(Number(input.activationRun)) ? Number(input.activationRun) : 0;
    const sessionId = String(input.sessionId || [
      provider,
      videoId,
      audioTrackId,
      input.tabId ?? '',
      activationRun,
      input.nonce ?? '',
    ].join(':'));
    return {
      sessionId,
      provider,
      videoId,
      audioTrackId,
      tabId: input.tabId ?? null,
      duration: finiteNumber(input.duration),
      activationRun,
      epochId: String(input.epochId ?? '0'),
    };
  }

  function isSessionMessageCurrent(session, message = {}) {
    if (!session || !message) return false;
    return ['sessionId', 'videoId', 'audioTrackId', 'epochId'].every((key) => (
      message[key] !== undefined && String(message[key]) === String(session[key])
    ));
  }

  function leastSquares(points, expectedSlope) {
    if (!points.length) return { slope: Number.NaN, intercept: Number.NaN };
    if (points.length === 1) {
      const slope = Number.isFinite(expectedSlope) ? expectedSlope : 1;
      return { slope, intercept: points[0].y - slope * points[0].x };
    }
    const meanX = points.reduce((sum, point) => sum + point.x, 0) / points.length;
    const meanY = points.reduce((sum, point) => sum + point.y, 0) / points.length;
    const denominator = points.reduce((sum, point) => sum + (point.x - meanX) ** 2, 0);
    const slope = denominator > 1e-12
      ? points.reduce((sum, point) => sum + (point.x - meanX) * (point.y - meanY), 0) / denominator
      : Number.isFinite(expectedSlope) ? expectedSlope : 1;
    return { slope, intercept: meanY - slope * meanX };
  }

  function robustInitialLine(points, expectedSlope) {
    if (points.length < 2) return leastSquares(points, expectedSlope);
    const slopes = [];
    for (let left = 0; left < points.length; left += 1) {
      for (let right = left + 1; right < points.length; right += 1) {
        const dx = points[right].x - points[left].x;
        if (Math.abs(dx) > 1e-9) slopes.push((points[right].y - points[left].y) / dx);
      }
    }
    let slope = median(slopes);
    if (!Number.isFinite(slope)) slope = Number.isFinite(expectedSlope) ? expectedSlope : 1;
    const intercept = median(points.map((point) => point.y - slope * point.x));
    return { slope, intercept };
  }

  function fitMediaClockEpoch(observations, options = {}) {
    const sampleRate = Math.max(1, finiteNumber(options.sampleRate, 16000));
    const points = (Array.isArray(observations) ? observations : []).map((observation, index) => ({
      observation,
      index,
      x: finiteNumber(observation?.sample ?? observation?.sampleIndex) / sampleRate,
      y: finiteNumber(observation?.videoTime ?? observation?.mediaTime),
    })).filter((point) => Number.isFinite(point.x) && Number.isFinite(point.y));
    const expectedSlope = finiteNumber(options.expectedSlope,
      median(points.map(({ observation }) => finiteNumber(observation.playbackRate)).filter(Number.isFinite)));
    if (!points.length) {
      return {
        epochId: String(options.epochId ?? '0'),
        sampleRate,
        slope: Number.NaN,
        intercept: Number.NaN,
        observationCount: 0,
        inlierCount: 0,
        rmsResidual: Number.NaN,
        maxResidual: Number.NaN,
        valid: false,
        errors: ['At least one finite sample/media observation is required.'],
      };
    }

    const initial = robustInitialLine(points, expectedSlope);
    const initialResiduals = points.map((point) => Math.abs(point.y - (initial.intercept + initial.slope * point.x)));
    const residualMedian = median(initialResiduals);
    const deviation = median(initialResiduals.map((value) => Math.abs(value - residualMedian)));
    const residualLimit = Math.max(
      finiteNumber(options.maxResidual, 0.08),
      Number.isFinite(deviation) ? residualMedian + Math.max(0.01, deviation * 3.5) : 0,
    );
    const inliers = points.filter((point) => (
      Math.abs(point.y - (initial.intercept + initial.slope * point.x)) <= residualLimit
    ));
    const fit = leastSquares(inliers.length ? inliers : points, expectedSlope);
    const residuals = (inliers.length ? inliers : points)
      .map((point) => Math.abs(point.y - (fit.intercept + fit.slope * point.x)));
    const rmsResidual = Math.sqrt(residuals.reduce((sum, value) => sum + value ** 2, 0) / residuals.length);
    const maxResidual = Math.max(...residuals);
    const slopeTolerance = finiteNumber(options.slopeTolerance, 0.035);
    const errors = [];
    if (points.length < Math.max(2, finiteNumber(options.minimumObservations, 2))) {
      errors.push('Too few observations to verify a media-clock epoch.');
    }
    if (points.length > 1 && inliers.length < Math.max(2, Math.ceil(points.length * 0.55))) {
      errors.push('Too few clock observations agreed on one epoch.');
    }
    if (maxResidual > finiteNumber(options.rejectResidual, 0.12)) {
      errors.push('Media-clock residual exceeded the rejection threshold.');
    }
    if (Number.isFinite(expectedSlope) && Math.abs(fit.slope - expectedSlope) > slopeTolerance) {
      errors.push('Fitted media-clock slope disagreed with playback rate.');
    }
    return {
      epochId: String(options.epochId ?? points[0].observation?.epochId ?? '0'),
      sampleRate,
      sampleStart: Math.min(...points.map((point) => point.x * sampleRate)),
      sampleEnd: Math.max(...points.map((point) => point.x * sampleRate)),
      slope: fit.slope,
      intercept: fit.intercept,
      expectedSlope,
      observationCount: points.length,
      inlierCount: inliers.length || points.length,
      outlierIndices: points.filter((point) => !inliers.includes(point)).map((point) => point.index),
      rmsResidual,
      maxResidual,
      valid: errors.length === 0,
      errors,
    };
  }

  function mapSampleToMediaTime(epoch, sample) {
    if (!epoch || !Number.isFinite(epoch.slope) || !Number.isFinite(epoch.intercept)) return Number.NaN;
    const sampleRate = Math.max(1, finiteNumber(epoch.sampleRate, 16000));
    return epoch.intercept + epoch.slope * finiteNumber(sample) / sampleRate;
  }

  function mapWindowOffsetToMediaTime(epoch, windowStartSample, offsetSeconds) {
    const sampleRate = Math.max(1, finiteNumber(epoch?.sampleRate, 16000));
    return mapSampleToMediaTime(epoch, finiteNumber(windowStartSample) + finiteNumber(offsetSeconds, 0) * sampleRate);
  }

  function epochBoundaryReasons(previous, next, options = {}) {
    if (!previous || !next) return previous ? [] : ['initial'];
    const reasons = [];
    ['sessionId', 'videoId', 'audioTrackId'].forEach((key) => {
      if (previous[key] !== undefined && next[key] !== undefined && String(previous[key]) !== String(next[key])) {
        reasons.push(`${key}-changed`);
      }
    });
    const event = String(next.event || next.reason || '').toLocaleLowerCase('en');
    if (RESET_EVENTS.has(event)) reasons.push(event);
    if (Boolean(previous.paused) !== Boolean(next.paused)) reasons.push('pause-state-changed');
    if (next.seeking) reasons.push('seeking');
    const previousRate = finiteNumber(previous.playbackRate, 1);
    const nextRate = finiteNumber(next.playbackRate, previousRate);
    if (Math.abs(previousRate - nextRate) > finiteNumber(options.rateTolerance, 0.001)) {
      reasons.push('playback-rate-changed');
    }
    const sampleRate = Math.max(1, finiteNumber(options.sampleRate, 16000));
    const previousSample = finiteNumber(previous.sample ?? previous.sampleIndex);
    const nextSample = finiteNumber(next.sample ?? next.sampleIndex);
    const previousMedia = finiteNumber(previous.videoTime ?? previous.mediaTime);
    const nextMedia = finiteNumber(next.videoTime ?? next.mediaTime);
    if ([previousSample, nextSample, previousMedia, nextMedia].every(Number.isFinite)) {
      const sampleDelta = (nextSample - previousSample) / sampleRate;
      if (sampleDelta < 0) reasons.push('sample-counter-reset');
      const expectedDelta = sampleDelta * (previous.paused ? 0 : previousRate);
      const mediaDelta = nextMedia - previousMedia;
      if (Math.abs(mediaDelta - expectedDelta) > finiteNumber(options.seekThreshold, 0.5)) {
        reasons.push('media-discontinuity');
      } else if (Math.abs(mediaDelta - expectedDelta) > finiteNumber(options.maxClockResidual, 0.08)) {
        reasons.push('clock-residual');
      }
    }
    return [...new Set(reasons)];
  }

  function shouldStartNewEpoch(previous, next, options = {}) {
    return epochBoundaryReasons(previous, next, options).length > 0;
  }

  function buildMediaClockEpochs(observations, options = {}) {
    const values = Array.isArray(observations) ? observations : [];
    const groups = [];
    let current = [];
    values.forEach((observation) => {
      if (current.length && shouldStartNewEpoch(current[current.length - 1], observation, options)) {
        groups.push(current);
        current = [];
      }
      current.push(observation);
    });
    if (current.length) groups.push(current);
    return groups.map((group, index) => ({
      ...fitMediaClockEpoch(group, {
        ...options,
        expectedSlope: group[0]?.paused ? 0 : finiteNumber(group[0]?.playbackRate, options.expectedSlope),
        epochId: group[0]?.epochId ?? index,
      }),
      boundaryReasons: index ? epochBoundaryReasons(groups[index - 1].at(-1), group[0], options) : ['initial'],
    }));
  }

  function alignTokenSequences(leftTokens, rightTokens, options = {}) {
    const left = leftTokens;
    const right = rightTokens;
    const rows = Array.from({ length: left.length + 1 }, () => Array(right.length + 1).fill(null));
    rows[0][0] = { cost: 0, operation: null };
    for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
      const cost = options.leftGapCost(left[leftIndex - 1]);
      rows[leftIndex][0] = { cost: rows[leftIndex - 1][0].cost + cost, operation: 'left-only' };
    }
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
      const cost = options.rightGapCost(right[rightIndex - 1]);
      rows[0][rightIndex] = { cost: rows[0][rightIndex - 1].cost + cost, operation: 'right-only' };
    }
    for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
      for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
        const pair = options.pairCost(
          left[leftIndex - 1],
          right[rightIndex - 1],
          leftIndex - 1,
          rightIndex - 1,
          left.length,
          right.length,
        );
        const candidates = [
          {
            cost: rows[leftIndex - 1][rightIndex - 1].cost + pair.cost,
            operation: pair.similarity >= finiteNumber(options.matchThreshold, 0.72) ? 'match' : 'substitute',
            similarity: pair.similarity,
          },
          {
            cost: rows[leftIndex - 1][rightIndex].cost + options.leftGapCost(left[leftIndex - 1]),
            operation: 'left-only',
          },
          {
            cost: rows[leftIndex][rightIndex - 1].cost + options.rightGapCost(right[rightIndex - 1]),
            operation: 'right-only',
          },
        ].sort((a, b) => a.cost - b.cost || Number(a.operation !== 'match') - Number(b.operation !== 'match'));
        rows[leftIndex][rightIndex] = candidates[0];
      }
    }

    const operations = [];
    let leftIndex = left.length;
    let rightIndex = right.length;
    while (leftIndex || rightIndex) {
      const cell = rows[leftIndex][rightIndex];
      if (cell.operation === 'match' || cell.operation === 'substitute') {
        operations.push({
          type: cell.operation,
          leftIndex: leftIndex - 1,
          rightIndex: rightIndex - 1,
          similarity: cell.similarity,
        });
        leftIndex -= 1;
        rightIndex -= 1;
      } else if (cell.operation === 'left-only') {
        operations.push({ type: 'left-only', leftIndex: leftIndex - 1, rightIndex: -1, similarity: 0 });
        leftIndex -= 1;
      } else {
        operations.push({ type: 'right-only', leftIndex: -1, rightIndex: rightIndex - 1, similarity: 0 });
        rightIndex -= 1;
      }
    }
    return { operations: operations.reverse(), cost: rows[left.length][right.length].cost };
  }

  function reconcileCaptionAndAsr(captionInput, asrInput, options = {}) {
    const language = normalizeLanguageTag(options.language || options.sourceLanguage);
    const caption = coerceTokens(captionInput, {
      language,
      prefix: 'caption',
      provenance: 'caption',
      defaultConfidence: finiteNumber(options.captionConfidence, 0.72),
    });
    const asr = coerceTokens(asrInput, {
      language,
      prefix: 'asr',
      provenance: 'asr',
      defaultConfidence: finiteNumber(options.asrConfidence, 0.7),
    });
    const alignment = alignTokenSequences(caption, asr, {
      matchThreshold: finiteNumber(options.matchThreshold, 0.72),
      pairCost: (left, right, leftIndex, rightIndex, leftCount, rightCount) => {
        const similarity = tokenSimilarity(left, right, { language, equivalents: options.equivalents });
        const punctuationDiscount = isOnlyPunctuation(left.text) && isOnlyPunctuation(right.text) ? 0.45 : 1;
        // The relative-position term is deliberately weak evidence. It resolves
        // repeated passages in favour of their corresponding spoken pass while
        // still allowing insertions and deletions to win when audio disagrees.
        const leftPosition = (leftIndex + 0.5) / Math.max(1, leftCount);
        const rightPosition = (rightIndex + 0.5) / Math.max(1, rightCount);
        const positionBonus = finiteNumber(options.positionStrength, 0.08)
          * (1 - Math.abs(leftPosition - rightPosition)) * similarity;
        return { similarity, cost: (1 - similarity) * punctuationDiscount - positionBonus };
      },
      leftGapCost: (token) => isOnlyPunctuation(token.text)
        ? 0.14
        : finiteNumber(options.unsupportedCaptionPenalty, 1.15),
      rightGapCost: (token) => 0.3 + (1 - token.confidence) * 0.45,
    });

    const fused = [];
    let supportedCaptionCount = 0;
    let droppedCaptionCount = 0;
    let matchedSimilarity = 0;
    let matchedCount = 0;
    alignment.operations.forEach((operation) => {
      const captionToken = caption[operation.leftIndex];
      const asrToken = asr[operation.rightIndex];
      if (captionToken && asrToken) {
        matchedCount += 1;
        matchedSimilarity += operation.similarity;
        if (operation.similarity >= finiteNumber(options.supportThreshold, 0.58)) supportedCaptionCount += 1;
        const preferCaption = operation.similarity >= 0.7 || asrToken.confidence < 0.52;
        const chosen = preferCaption ? captionToken : asrToken;
        fused.push({
          ...chosen,
          id: `fused-${fused.length}`,
          start: asrToken.start,
          end: asrToken.end,
          confidence: clamp(asrToken.confidence * 0.72 + operation.similarity * 0.28),
          provenance: [...new Set([...captionToken.provenance, ...asrToken.provenance])],
          captionIndex: operation.leftIndex,
          asrIndex: operation.rightIndex,
          acousticSupport: true,
          similarity: operation.similarity,
        });
      } else if (asrToken) {
        fused.push({
          ...asrToken,
          id: `fused-${fused.length}`,
          captionIndex: -1,
          asrIndex: operation.rightIndex,
          acousticSupport: true,
          similarity: 0,
        });
      } else if (captionToken && (isOnlyPunctuation(captionToken.text) || options.includeUnsupportedCaptionWords)) {
        fused.push({
          ...captionToken,
          id: `fused-${fused.length}`,
          confidence: Math.min(captionToken.confidence, 0.35),
          captionIndex: operation.leftIndex,
          asrIndex: -1,
          acousticSupport: false,
          similarity: 0,
        });
      } else if (captionToken) {
        droppedCaptionCount += 1;
      }
    });

    const meanSimilarity = matchedCount ? matchedSimilarity / matchedCount : 0;
    const asrConfidence = asr.length
      ? asr.reduce((sum, token) => sum + token.confidence, 0) / asr.length
      : 0;
    const captionLexicalCount = caption.filter((token) => !isOnlyPunctuation(token.text)).length;
    const coverage = captionLexicalCount ? supportedCaptionCount / captionLexicalCount : 1;
    const confidence = clamp(meanSimilarity * 0.45 + asrConfidence * 0.4 + clamp(coverage) * 0.15);
    return {
      tokens: fused,
      text: joinTokenText(fused, language),
      alignment: alignment.operations,
      cost: alignment.cost,
      confidence,
      metrics: {
        captionTokenCount: caption.length,
        asrTokenCount: asr.length,
        fusedTokenCount: fused.length,
        supportedCaptionCount,
        droppedCaptionCount,
        meanSimilarity,
        acousticCoverage: asr.length ? fused.filter((token) => token.acousticSupport).length / fused.length : 0,
      },
    };
  }

  function computeStablePrefix(previousInput, currentInput, options = {}) {
    const language = normalizeLanguageTag(options.language);
    const previous = coerceTokens(previousInput, { language, prefix: 'previous' });
    const current = coerceTokens(currentInput, { language, prefix: 'current' });
    let unchangedLength = 0;
    while (unchangedLength < Math.min(previous.length, current.length)) {
      if (tokenSimilarity(previous[unchangedLength], current[unchangedLength], { language })
        < finiteNumber(options.similarityThreshold, 0.9)) break;
      unchangedLength += 1;
    }
    const horizonTime = finiteNumber(options.currentTime) - finiteNumber(options.revisionHorizon, 1.2);
    let agedLength = 0;
    if (Number.isFinite(horizonTime)) {
      while (agedLength < current.length) {
        const end = finiteNumber(current[agedLength].end);
        if (!Number.isFinite(end) || end > horizonTime) break;
        agedLength += 1;
      }
    }
    const stableLength = options.final ? current.length : Math.max(unchangedLength, agedLength);
    return {
      stablePrefix: current.slice(0, stableLength).map((token) => ({ ...token, stable: true })),
      mutableTail: current.slice(stableLength).map((token) => ({ ...token, stable: false })),
      stableLength,
      unchangedLength,
      agedLength,
    };
  }

  function lcsTokenPairs(left, right, options = {}) {
    const rows = Array.from({ length: left.length + 1 }, () => Array(right.length + 1).fill(0));
    for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
      for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
        const matches = tokenSimilarity(left[leftIndex - 1], right[rightIndex - 1], options)
          >= finiteNumber(options.similarityThreshold, 0.86);
        rows[leftIndex][rightIndex] = matches
          ? rows[leftIndex - 1][rightIndex - 1] + 1
          : Math.max(rows[leftIndex - 1][rightIndex], rows[leftIndex][rightIndex - 1]);
      }
    }
    const pairs = [];
    let leftIndex = left.length;
    let rightIndex = right.length;
    while (leftIndex && rightIndex) {
      if (tokenSimilarity(left[leftIndex - 1], right[rightIndex - 1], options)
        >= finiteNumber(options.similarityThreshold, 0.86)) {
        pairs.push([leftIndex - 1, rightIndex - 1]);
        leftIndex -= 1;
        rightIndex -= 1;
      } else if (rows[leftIndex - 1][rightIndex] >= rows[leftIndex][rightIndex - 1]) leftIndex -= 1;
      else rightIndex -= 1;
    }
    return pairs.reverse();
  }

  function mergeTokenEvidence(left, right) {
    const preferred = right.confidence > left.confidence || right.final ? right : left;
    return {
      ...preferred,
      id: left.id || right.id,
      confidence: Math.max(left.confidence, right.confidence),
      provenance: [...new Set([...left.provenance, ...right.provenance])],
      stable: Boolean(left.stable || right.stable),
    };
  }

  function mergeOverlappingTokenWindows(existingInput, incomingInput, options = {}) {
    const language = normalizeLanguageTag(options.language);
    const existing = coerceTokens(existingInput, { language, prefix: 'existing' });
    const incoming = coerceTokens(incomingInput, { language, prefix: 'incoming' });
    if (!existing.length) return { tokens: incoming, overlap: 0, agreement: 1, merged: true };
    if (!incoming.length) return { tokens: existing, overlap: 0, agreement: 1, merged: true };
    const maxOverlapWords = Math.max(1, finiteNumber(options.maxOverlapWords, 64));
    let existingStart = Math.max(0, existing.length - maxOverlapWords);
    let incomingEnd = Math.min(incoming.length, maxOverlapWords);
    if (Number.isFinite(incoming[0].start)) {
      const byTime = existing.findIndex((token) => finiteNumber(token.end, token.start) >= incoming[0].start - 0.25);
      if (byTime >= 0) existingStart = byTime;
    }
    if (Number.isFinite(existing.at(-1).end)) {
      let last = -1;
      incoming.forEach((token, index) => {
        if (finiteNumber(token.start, token.end) <= existing.at(-1).end + 0.25) last = index;
      });
      if (last >= 0) incomingEnd = last + 1;
    }
    const leftOverlap = existing.slice(existingStart);
    const rightOverlap = incoming.slice(0, incomingEnd);
    const pairs = lcsTokenPairs(leftOverlap, rightOverlap, {
      language,
      similarityThreshold: finiteNumber(options.similarityThreshold, 0.86),
    });
    const denominator = Math.max(1, Math.min(leftOverlap.length, rightOverlap.length));
    const agreement = pairs.length / denominator;
    if (!pairs.length || agreement < finiteNumber(options.minimumAgreement, 0.45)) {
      const last = existing.at(-1);
      const first = incoming[0];
      const clearlySeparate = Number.isFinite(last.end) && Number.isFinite(first.start) && first.start >= last.end - 0.05;
      return {
        tokens: clearlySeparate ? [...existing, ...incoming] : existing,
        overlap: 0,
        agreement,
        merged: false,
      };
    }

    const mergedOverlap = [];
    let leftCursor = 0;
    let rightCursor = 0;
    pairs.forEach(([leftIndex, rightIndex]) => {
      const leftGap = leftOverlap.slice(leftCursor, leftIndex);
      const rightGap = rightOverlap.slice(rightCursor, rightIndex);
      const leftScore = leftGap.reduce((sum, token) => sum + token.confidence, 0);
      const rightScore = rightGap.reduce((sum, token) => sum + token.confidence, 0);
      mergedOverlap.push(...(rightScore > leftScore ? rightGap : leftGap));
      mergedOverlap.push(mergeTokenEvidence(leftOverlap[leftIndex], rightOverlap[rightIndex]));
      leftCursor = leftIndex + 1;
      rightCursor = rightIndex + 1;
    });
    const leftTail = leftOverlap.slice(leftCursor);
    const rightTail = rightOverlap.slice(rightCursor);
    const leftTailScore = leftTail.reduce((sum, token) => sum + token.confidence, 0);
    const rightTailScore = rightTail.reduce((sum, token) => sum + token.confidence, 0);
    mergedOverlap.push(...(rightTailScore >= leftTailScore ? rightTail : leftTail));
    const tokens = [
      ...existing.slice(0, existingStart),
      ...mergedOverlap,
      ...incoming.slice(incomingEnd),
    ].map((token, index) => ({ ...token, id: token.id || `merged-${index}` }));
    return { tokens, overlap: pairs.length, agreement, merged: true, pairs };
  }

  function intervalUnionDuration(intervals) {
    const sorted = intervals
      .map((interval) => [finiteNumber(interval?.start ?? interval?.[0]), finiteNumber(interval?.end ?? interval?.[1])])
      .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start)
      .sort((left, right) => left[0] - right[0]);
    if (!sorted.length) return 0;
    let duration = 0;
    let [start, end] = sorted[0];
    for (let index = 1; index < sorted.length; index += 1) {
      if (sorted[index][0] <= end) end = Math.max(end, sorted[index][1]);
      else {
        duration += end - start;
        [start, end] = sorted[index];
      }
    }
    return duration + end - start;
  }

  function voicedCoverage(words, voicedIntervals) {
    const voiced = (Array.isArray(voicedIntervals) ? voicedIntervals : [])
      .map((interval) => ({
        start: finiteNumber(interval?.start ?? interval?.[0]),
        end: finiteNumber(interval?.end ?? interval?.[1]),
      })).filter((interval) => Number.isFinite(interval.start) && interval.end > interval.start);
    if (!voiced.length) return 1;
    const total = intervalUnionDuration(voiced);
    const intersections = [];
    voiced.forEach((voice) => {
      words.forEach((word) => {
        const start = Math.max(voice.start, word.start);
        const end = Math.min(voice.end, word.end);
        if (end > start) intersections.push({ start, end });
      });
    });
    return total ? clamp(intervalUnionDuration(intersections) / total) : 1;
  }

  function hasForcedAlignmentEvidence(word, options = {}) {
    if (word.verified === true) return true;
    const pattern = options.alignerPattern || /(?:forced|aligner|whisperx|nemo|qwen3)/iu;
    return (word.provenance || []).some((source) => pattern.test(String(source)));
  }

  function validateWordAlignment(inputWords, options = {}) {
    const words = coerceTokens(inputWords, { language: options.language, prefix: 'word' });
    const errors = [];
    const warnings = [];
    let invalidIntervalCount = 0;
    let nonMonotonicCount = 0;
    let implausibleOverlapCount = 0;
    const maxOverlap = finiteNumber(options.maxOverlap, 0.12);
    words.forEach((word, index) => {
      if (!Number.isFinite(word.start) || !Number.isFinite(word.end) || word.end <= word.start) {
        invalidIntervalCount += 1;
      }
      const previous = words[index - 1];
      if (previous && Number.isFinite(previous.start) && Number.isFinite(word.start) && word.start < previous.start - 0.001) {
        nonMonotonicCount += 1;
      }
      if (previous && Number.isFinite(previous.end) && Number.isFinite(word.start)
        && previous.end - word.start > maxOverlap) implausibleOverlapCount += 1;
    });
    if (!words.length) errors.push('Alignment contains no words.');
    if (invalidIntervalCount) errors.push(`${invalidIntervalCount} word interval(s) were invalid.`);
    if (nonMonotonicCount) errors.push(`${nonMonotonicCount} word start time(s) were non-monotonic.`);
    if (implausibleOverlapCount) errors.push(`${implausibleOverlapCount} adjacent word overlap(s) were implausible.`);

    const expectedTokenCount = Math.max(1, finiteNumber(options.expectedTokenCount, words.length));
    const tokenCoverage = clamp((words.length - invalidIntervalCount) / expectedTokenCount);
    const voiceCoverage = voicedCoverage(words, options.voicedIntervals);
    if (tokenCoverage < finiteNumber(options.minimumTokenCoverage, 0.9)) {
      errors.push('Aligned-token coverage fell below the required threshold.');
    }
    if (voiceCoverage < finiteNumber(options.minimumVoicedCoverage, 0.72)) {
      errors.push('A large voiced interval had no aligned word support.');
    }

    const challenger = Array.isArray(options.secondHypothesis) ? options.secondHypothesis : [];
    const disagreements = words.slice(0, challenger.length).map((word, index) => (
      Math.abs(word.start - finiteNumber(challenger[index]?.start))
    )).filter(Number.isFinite);
    const medianDisagreement = disagreements.length ? median(disagreements) : 0;
    const p95Disagreement = disagreements.length ? percentile(disagreements, 0.95) : 0;
    if (medianDisagreement > finiteNumber(options.maxMedianDisagreement, 0.25)) {
      errors.push('A second timing hypothesis disagreed beyond the permitted threshold.');
    } else if (p95Disagreement > finiteNumber(options.warnP95Disagreement, 0.35)) {
      warnings.push('Some word boundaries disagreed with the second timing hypothesis.');
    }

    const meanConfidence = words.length
      ? words.reduce((sum, word) => sum + word.confidence, 0) / words.length
      : 0;
    const forcedCoverage = words.length
      ? words.filter((word) => hasForcedAlignmentEvidence(word, options)).length / words.length
      : 0;
    const structuralScore = clamp(1 - (nonMonotonicCount + implausibleOverlapCount) / Math.max(1, words.length));
    const challengerScore = clamp(1 - medianDisagreement / Math.max(0.001, finiteNumber(options.maxMedianDisagreement, 0.25)));
    const confidence = clamp(
      meanConfidence * 0.38
      + tokenCoverage * 0.2
      + voiceCoverage * 0.16
      + structuralScore * 0.14
      + challengerScore * 0.12,
    );
    const valid = errors.length === 0;
    const verifiedThreshold = finiteNumber(options.verifiedConfidence, 0.78);
    const status = !valid
      ? 'rejected'
      : forcedCoverage >= finiteNumber(options.minimumForcedCoverage, 0.9) && confidence >= verifiedThreshold
        ? 'verified'
        : 'estimated';
    if (valid && status === 'estimated') warnings.push('Timing is structurally usable but lacks enough forced-alignment evidence.');
    return {
      valid,
      status,
      confidence,
      errors,
      warnings,
      metrics: {
        wordCount: words.length,
        invalidIntervalCount,
        nonMonotonicCount,
        implausibleOverlapCount,
        tokenCoverage,
        voicedCoverage: voiceCoverage,
        forcedCoverage,
        meanConfidence,
        medianDisagreement,
        p95Disagreement,
      },
    };
  }

  function isBadClauseBoundary(word, language = 'und') {
    const common = new Set([
      'a', 'an', 'and', 'are', 'as', 'at', 'but', 'de', 'des', 'der', 'die', 'ein', 'et', 'for',
      'in', 'la', 'le', 'les', 'mit', 'of', 'on', 'or', 'the', 'to', 'und', 'une', 'von', 'with',
    ]);
    const normalized = lexicalForm(word?.text ?? word, { language, removeDiacritics: true });
    return common.has(normalized) || /[\(“«]$/u.test(String((word?.text ?? word) || ''));
  }

  function splitLongSentence(sentence, words, options = {}) {
    const hardMaxWords = Math.max(8, finiteNumber(options.hardMaxWords, 48));
    // A paragraph may be long, but it must not end at a comma or an arbitrary
    // pause. Clause splitting is an explicit opt-in for non-reader consumers;
    // the study UI keeps every sentence intact.
    if (sentence.end - sentence.start <= hardMaxWords || options.allowClauseSplits !== true) return [sentence];
    const targetWords = Math.max(6, finiteNumber(options.targetWords, 24));
    const minimumClausePause = finiteNumber(options.minimumClausePause, 0.35);
    const output = [];
    let start = sentence.start;
    while (sentence.end - start > hardMaxWords) {
      const maximum = Math.min(sentence.end - 1, start + hardMaxWords);
      const minimum = Math.min(maximum, start + Math.max(5, Math.floor(targetWords * 0.55)));
      let best = null;
      for (let boundary = minimum; boundary <= maximum; boundary += 1) {
        const previous = words[boundary - 1];
        const next = words[boundary];
        const pause = finiteNumber(next?.start) - finiteNumber(previous?.end);
        if (!CLAUSE_PUNCTUATION.test(previous?.text || '') || pause < minimumClausePause
          || isBadClauseBoundary(previous, options.language)) continue;
        const score = pause * 3 - Math.abs((boundary - start) - targetWords) / targetWords;
        if (!best || score > best.score) best = { boundary, score };
      }
      if (!best) return [sentence];
      output.push({ start, end: best.boundary, clauseSplit: true });
      start = best.boundary;
    }
    output.push({ start, end: sentence.end, clauseSplit: false });
    return output;
  }

  function paragraphSpanCost(units, startIndex, endIndex, words, options = {}) {
    const first = units[startIndex];
    const last = units[endIndex - 1];
    const wordCount = last.end - first.start;
    const duration = finiteNumber(words[last.end - 1]?.end) - finiteNumber(words[first.start]?.start);
    const targetWords = Math.max(1, finiteNumber(options.targetWords, 24));
    const targetDuration = Math.max(1, finiteNumber(options.targetDuration, 14));
    const minimumWords = Math.max(1, finiteNumber(options.minimumWords, 12));
    const maximumWords = Math.max(minimumWords, finiteNumber(options.maximumWords, 35));
    const minimumDuration = Math.max(0, finiteNumber(options.minimumDuration, 8));
    const maximumDuration = Math.max(minimumDuration, finiteNumber(options.maximumDuration, 20));
    let cost = ((wordCount - targetWords) / targetWords) ** 2 * 1.35;
    cost += ((duration - targetDuration) / targetDuration) ** 2;
    if (wordCount < minimumWords && endIndex < units.length) cost += (minimumWords - wordCount) / minimumWords * 2.3;
    if (wordCount > maximumWords) cost += (wordCount - maximumWords) / maximumWords * 3.2;
    if (duration < minimumDuration && endIndex < units.length) cost += (minimumDuration - duration) / Math.max(1, minimumDuration);
    if (duration > maximumDuration) cost += (duration - maximumDuration) / maximumDuration * 2.4;
    const nextWord = words[last.end];
    const pause = nextWord ? Math.max(0, finiteNumber(nextWord.start) - finiteNumber(words[last.end - 1]?.end)) : 0;
    cost -= Math.min(1.4, pause / Math.max(0.1, finiteNumber(options.pauseRewardThreshold, 0.55))) * 0.8;
    if (nextWord && words[last.end - 1]?.speaker !== undefined
      && nextWord.speaker !== words[last.end - 1].speaker) cost -= 0.75;
    if (last.clauseSplit) cost += 0.6;
    return cost;
  }

  function buildSentenceCompleteParagraphs(inputWords, options = {}) {
    const language = normalizeLanguageTag(options.language);
    const words = coerceTokens(inputWords, { language, prefix: 'word' });
    let stableCount = 0;
    while (stableCount < words.length && words[stableCount].stable !== false) stableCount += 1;
    let committedEnd = -1;
    for (let index = 0; index < stableCount; index += 1) {
      if (TERMINAL_PUNCTUATION.test(words[index].text) || words[index].sentenceEnd === true) {
        committedEnd = index + 1;
      }
    }
    if (options.final === true && stableCount === words.length) committedEnd = stableCount;
    if (committedEnd < 0) {
      return { paragraphs: [], committedWords: [], mutableTail: words, cost: 0 };
    }
    const committedWords = words.slice(0, committedEnd);
    const mutableTail = words.slice(committedEnd);
    const sentences = [];
    let sentenceStart = 0;
    committedWords.forEach((word, index) => {
      const mediaEnd = options.final === true && index === committedWords.length - 1;
      if (!TERMINAL_PUNCTUATION.test(word.text) && word.sentenceEnd !== true && !mediaEnd) return;
      sentences.push({ start: sentenceStart, end: index + 1, mediaEnd });
      sentenceStart = index + 1;
    });
    const units = sentences.flatMap((sentence) => splitLongSentence(sentence, committedWords, {
      ...options,
      language,
    }));
    const hardMaxWords = Math.max(8, finiteNumber(options.hardMaxWords, 48));
    const hardMaxDuration = Math.max(3, finiteNumber(options.hardMaxDuration, 28));
    const costs = Array(units.length + 1).fill(Number.POSITIVE_INFINITY);
    const previous = Array(units.length + 1).fill(-1);
    costs[0] = 0;
    for (let endIndex = 1; endIndex <= units.length; endIndex += 1) {
      for (let startIndex = endIndex - 1; startIndex >= 0; startIndex -= 1) {
        const wordStart = units[startIndex].start;
        const wordEnd = units[endIndex - 1].end;
        const wordCount = wordEnd - wordStart;
        const duration = committedWords[wordEnd - 1].end - committedWords[wordStart].start;
        if ((wordCount > hardMaxWords || duration > hardMaxDuration) && endIndex - startIndex > 1) break;
        const spanCost = paragraphSpanCost(units, startIndex, endIndex, committedWords, options);
        if (costs[startIndex] + spanCost < costs[endIndex]) {
          costs[endIndex] = costs[startIndex] + spanCost;
          previous[endIndex] = startIndex;
        }
      }
    }
    const spans = [];
    let cursor = units.length;
    while (cursor > 0 && previous[cursor] >= 0) {
      const startIndex = previous[cursor];
      spans.push({ startIndex, endIndex: cursor });
      cursor = startIndex;
    }
    spans.reverse();
    const paragraphs = spans.map((span, index) => {
      const firstUnit = units[span.startIndex];
      const lastUnit = units[span.endIndex - 1];
      const paragraphWords = committedWords.slice(firstUnit.start, lastUnit.end);
      return {
        id: String(options.idPrefix || 'p') + index,
        wordStart: firstUnit.start,
        wordEnd: lastUnit.end,
        start: paragraphWords[0].start,
        end: paragraphWords.at(-1).end,
        text: joinTokenText(paragraphWords, language),
        complete: true,
        boundaryType: lastUnit.mediaEnd
          ? 'media-end'
          : lastUnit.clauseSplit
            ? 'clause-pause'
            : 'sentence',
      };
    });
    return { paragraphs, committedWords, mutableTail, cost: costs[units.length] };
  }

  function monotonicSemanticPath(scoreRows, options = {}) {
    const rows = Array.isArray(scoreRows) ? scoreRows : [];
    const targetCount = rows.length;
    const sourceCount = targetCount && Array.isArray(rows[0]) ? rows[0].length : 0;
    if (!targetCount || !sourceCount || rows.some((row) => !Array.isArray(row) || row.length !== sourceCount)) {
      return [];
    }
    const duplicatePenalty = finiteNumber(
      options.duplicatePenalty,
      targetCount > sourceCount ? 0.04 : 0.14,
    );
    const skipPenalty = finiteNumber(options.skipPenalty, 0.035);
    const positionStrength = finiteNumber(options.positionStrength, 0.48);
    const floor = Math.max(1e-8, finiteNumber(options.scoreFloor, 1e-8));
    const backpointers = [Array(sourceCount).fill(-1)];
    const emission = (targetIndex, sourceIndex) => {
      const targetPosition = targetIndex / Math.max(1, targetCount - 1);
      const sourcePosition = sourceIndex / Math.max(1, sourceCount - 1);
      const score = Math.max(floor, finiteNumber(rows[targetIndex][sourceIndex], floor));
      return Math.log(score) - positionStrength * Math.abs(targetPosition - sourcePosition);
    };
    let previous = Array.from(
      { length: sourceCount },
      (_, sourceIndex) => emission(0, sourceIndex) - 0.025 * sourceIndex,
    );
    for (let targetIndex = 1; targetIndex < targetCount; targetIndex += 1) {
      const current = Array(sourceCount).fill(Number.NEGATIVE_INFINITY);
      const pointers = Array(sourceCount).fill(-1);
      let bestAdvanceValue = Number.NEGATIVE_INFINITY;
      let bestAdvanceIndex = -1;
      for (let sourceIndex = 0; sourceIndex < sourceCount; sourceIndex += 1) {
        if (sourceIndex > 0) {
          const candidateIndex = sourceIndex - 1;
          const candidateValue = previous[candidateIndex] + skipPenalty * candidateIndex;
          if (candidateValue > bestAdvanceValue) {
            bestAdvanceValue = candidateValue;
            bestAdvanceIndex = candidateIndex;
          }
        }
        const stay = previous[sourceIndex] - duplicatePenalty;
        const advance = bestAdvanceIndex >= 0
          ? bestAdvanceValue - skipPenalty * sourceIndex
          : Number.NEGATIVE_INFINITY;
        if (stay >= advance) {
          current[sourceIndex] = stay + emission(targetIndex, sourceIndex);
          pointers[sourceIndex] = sourceIndex;
        } else {
          current[sourceIndex] = advance + emission(targetIndex, sourceIndex);
          pointers[sourceIndex] = bestAdvanceIndex;
        }
      }
      previous = current;
      backpointers.push(pointers);
    }
    let sourceIndex = previous.reduce(
      (best, value, index) => (value > previous[best] ? index : best),
      0,
    );
    const path = [sourceIndex];
    for (let targetIndex = targetCount - 1; targetIndex > 0; targetIndex -= 1) {
      sourceIndex = backpointers[targetIndex][sourceIndex];
      path.push(sourceIndex);
    }
    return path.reverse();
  }

  function buildSpanLinksFromScores(sourceInput, targetInput, scoreRows, options = {}) {
    const source = coerceTokens(sourceInput, { language: options.sourceLanguage, prefix: 'w' });
    const target = coerceTokens(targetInput, { language: options.targetLanguage, prefix: 't' });
    if (!source.length || !target.length) return [];
    if (!Array.isArray(scoreRows) || scoreRows.length !== target.length
      || scoreRows.some((row) => !Array.isArray(row) || row.length !== source.length)) return [];

    const path = monotonicSemanticPath(scoreRows, options);
    const relativeThreshold = clamp(finiteNumber(options.relativeThreshold, 0.82), 0, 1);
    const absoluteThreshold = Math.max(0, finiteNumber(options.absoluteThreshold, 0.02));
    const reorderMargin = Math.max(0, finiteNumber(options.reorderMargin, 0.2));
    const targetSources = target.map((_, targetIndex) => {
      const row = scoreRows[targetIndex].map((score) => Math.max(0, finiteNumber(score, 0)));
      const monotonicIndex = path[targetIndex];
      const bestScore = Math.max(...row);
      const bestIndex = row.indexOf(bestScore);
      let anchor = monotonicIndex;
      if (options.allowReordering !== false
        && row[bestIndex] > row[monotonicIndex] * (1 + reorderMargin)) anchor = bestIndex;
      const threshold = Math.max(absoluteThreshold, row[anchor] * relativeThreshold);
      const candidates = row
        .map((score, sourceIndex) => ({ score, sourceIndex }))
        .filter(({ score, sourceIndex }) => (
          score >= threshold && Math.abs(sourceIndex - anchor) <= finiteNumber(options.maximumSpanRadius, 2)
        ))
        .map(({ sourceIndex }) => sourceIndex);
      if (!candidates.includes(anchor)) candidates.push(anchor);
      return [...new Set(candidates)].sort((left, right) => left - right);
    });

    const links = [];
    targetSources.forEach((sourceIndices, targetIndex) => {
      const previous = links.at(-1);
      const sourceIds = sourceIndices.map((index) => source[index].id);
      const targetId = target[targetIndex].id;
      const score = Math.max(...sourceIndices.map((index) => finiteNumber(scoreRows[targetIndex][index], 0)));
      const sameSourceSpan = previous
        && previous.source.length === sourceIds.length
        && previous.source.every((id, index) => id === sourceIds[index]);
      if (sameSourceSpan) {
        previous.target.push(targetId);
        previous.confidence = Math.min(previous.confidence, clamp(score));
      } else {
        links.push({
          id: `link-${links.length}`,
          source: sourceIds,
          target: [targetId],
          confidence: clamp(score),
        });
      }
    });
    return links;
  }

  function normalizeLinkSide(value) {
    const values = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
    return [...new Set(values.map((entry) => String(entry)).filter(Boolean))];
  }

  function normalizeSpanLinks(inputLinks) {
    return (Array.isArray(inputLinks) ? inputLinks : []).map((link, index) => ({
      id: String(link?.id || `link-${index}`),
      source: normalizeLinkSide(link?.source ?? link?.sourceIds ?? link?.sourceIndices),
      target: normalizeLinkSide(link?.target ?? link?.targetIds ?? link?.targetIndices),
      confidence: Number.isFinite(Number(link?.confidence)) ? clamp(link.confidence) : 0.75,
    }));
  }

  function resolveSpanLinks(inputLinks, sourceTokens, targetTokens) {
    const source = coerceTokens(sourceTokens, { prefix: 'w' });
    const target = coerceTokens(targetTokens, { prefix: 't' });
    const sourceIds = new Set(source.map((token) => token.id));
    const targetIds = new Set(target.map((token) => token.id));
    const resolve = (reference, tokens, ids) => {
      if (ids.has(reference)) return reference;
      if (/^\d+$/u.test(reference) && tokens[Number(reference)]) return tokens[Number(reference)].id;
      return reference;
    };
    return normalizeSpanLinks(inputLinks).map((link) => ({
      ...link,
      source: link.source.map((reference) => resolve(reference, source, sourceIds)),
      target: link.target.map((reference) => resolve(reference, target, targetIds)),
    }));
  }

  function validateSpanLinks(inputLinks, sourceTokens, targetTokens) {
    const sourceCatalog = coerceTokens(sourceTokens, { prefix: 'w' });
    const targetCatalog = coerceTokens(targetTokens, { prefix: 't' });
    const links = resolveSpanLinks(inputLinks, sourceCatalog, targetCatalog);
    const sourceIds = new Set(sourceCatalog.map((token) => token.id));
    const targetIds = new Set(targetCatalog.map((token) => token.id));
    const checkSourceReferences = sourceCatalog.length > 0;
    const checkTargetReferences = targetCatalog.length > 0;
    const errors = [];
    const ids = new Set();
    links.forEach((link) => {
      if (ids.has(link.id)) errors.push(`Duplicate link id: ${link.id}`);
      ids.add(link.id);
      if (!link.source.length || !link.target.length) errors.push(`Link ${link.id} must reference both sides.`);
      link.source.forEach((id) => {
        if (checkSourceReferences && !sourceIds.has(id)) {
          errors.push(`Link ${link.id} references unknown source token ${id}.`);
        }
      });
      link.target.forEach((id) => {
        if (checkTargetReferences && !targetIds.has(id)) {
          errors.push(`Link ${link.id} references unknown target token ${id}.`);
        }
      });
    });
    return { valid: errors.length === 0, errors, links };
  }

  function resolveTargetIntervalOverlaps(tokens, options = {}) {
    const timed = tokens.map((token, index) => ({
      token,
      index,
      start: finiteNumber(token?.start),
      end: finiteNumber(token?.end),
    })).filter(({ start, end }) => Number.isFinite(start) && Number.isFinite(end) && end > start)
      .sort((left, right) => (
        left.start - right.start || left.end - right.end || left.index - right.index
      ));
    const components = [];
    let component = [];
    let componentEnd = Number.NEGATIVE_INFINITY;
    timed.forEach((entry) => {
      if (component.length && entry.start >= componentEnd) {
        components.push(component);
        component = [];
        componentEnd = Number.NEGATIVE_INFINITY;
      }
      component.push(entry);
      componentEnd = Math.max(componentEnd, entry.end);
    });
    if (component.length) components.push(component);

    components.filter((entries) => entries.length > 1).forEach((entries) => {
      const start = Math.min(...entries.map((entry) => entry.start));
      const end = Math.max(...entries.map((entry) => entry.end));
      const weights = entries.map((entry) => Math.max(0.001, entry.end - entry.start));
      const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
      let elapsedWeight = 0;
      entries.forEach((entry, index) => {
        entry.token.start = index === 0
          ? start
          : start + (end - start) * elapsedWeight / totalWeight;
        elapsedWeight += weights[index];
        entry.token.end = index === entries.length - 1
          ? end
          : start + (end - start) * elapsedWeight / totalWeight;
      });
    });
    return tokens;
  }

  function projectTargetIntervals(sourceInput, targetInput, inputLinks, options = {}) {
    const source = coerceTokens(sourceInput, { language: options.sourceLanguage, prefix: 'w' });
    const target = coerceTokens(targetInput, { language: options.targetLanguage, prefix: 't' });
    const links = resolveSpanLinks(inputLinks, source, target);
    const sourceById = new Map(source.map((token) => [token.id, token]));
    const targetById = new Map(target.map((token) => [token.id, token]));
    const targetIndexById = new Map(target.map((token, index) => [token.id, index]));
    const projected = target.map((token) => ({ ...token, start: Number.NaN, end: Number.NaN, timing: 'unmapped', sourceIds: [] }));
    const projectedById = new Map(projected.map((token) => [token.id, token]));

    links.forEach((link) => {
      const sources = link.source.map((id) => sourceById.get(id)).filter((token) => (
        token && Number.isFinite(token.start) && Number.isFinite(token.end) && token.end > token.start
      ));
      if (!sources.length) return;
      const start = Math.min(...sources.map((token) => token.start));
      const end = Math.max(...sources.map((token) => token.end));
      const targetIds = [...new Set(link.target)]
        .filter((targetId) => projectedById.has(targetId))
        .sort((left, right) => targetIndexById.get(left) - targetIndexById.get(right));
      const weights = targetIds.map((targetId) => {
        const text = targetById.get(targetId)?.text || '';
        const lexicalLength = Array.from(lexicalForm(text, {
          language: options.targetLanguage,
          removeApostrophes: true,
        })).length;
        return Math.sqrt(Math.max(1, lexicalLength));
      });
      const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
      let elapsedWeight = 0;
      targetIds.forEach((targetId, targetIndex) => {
        const token = projectedById.get(targetId);
        if (!token) return;
        const intervalStart = targetIndex === 0
          ? start
          : start + (end - start) * elapsedWeight / totalWeight;
        elapsedWeight += weights[targetIndex];
        const intervalEnd = targetIndex === targetIds.length - 1
          ? end
          : start + (end - start) * elapsedWeight / totalWeight;
        token.start = Number.isFinite(token.start) ? Math.min(token.start, intervalStart) : intervalStart;
        token.end = Number.isFinite(token.end) ? Math.max(token.end, intervalEnd) : intervalEnd;
        token.timing = 'linked';
        token.sourceIds = [...new Set([...token.sourceIds, ...sources.map((sourceToken) => sourceToken.id)])];
      });
    });

    const sentenceGroups = new Map();
    projected.forEach((token, index) => {
      const key = String(targetById.get(token.id)?.sentenceId ?? '__all__');
      if (!sentenceGroups.has(key)) sentenceGroups.set(key, []);
      sentenceGroups.get(key).push(index);
    });
    const sourceStarts = source.filter((token) => Number.isFinite(token.start)).map((token) => token.start);
    const sourceEnds = source.filter((token) => Number.isFinite(token.end)).map((token) => token.end);
    const globalStart = Number.isFinite(finiteNumber(options.sentenceStart))
      ? finiteNumber(options.sentenceStart)
      : sourceStarts.length ? Math.min(...sourceStarts) : 0;
    const globalEnd = Number.isFinite(finiteNumber(options.sentenceEnd))
      ? finiteNumber(options.sentenceEnd)
      : sourceEnds.length ? Math.max(...sourceEnds) : globalStart + 0.2;

    sentenceGroups.forEach((indices, sentenceId) => {
      const configuredInterval = options.sentenceIntervals?.[sentenceId];
      const sourceInSentence = source.filter((token) => String(token.sentenceId ?? '__all__') === sentenceId);
      const directInSentence = indices.map((index) => projected[index]).filter((token) => token.timing === 'linked');
      const sentenceStart = Number.isFinite(finiteNumber(configuredInterval?.start ?? configuredInterval?.[0]))
        ? finiteNumber(configuredInterval?.start ?? configuredInterval?.[0])
        : sourceInSentence.length
          ? Math.min(...sourceInSentence.map((token) => token.start))
          : directInSentence.length
            ? Math.min(...directInSentence.map((token) => token.start))
            : globalStart;
      const sentenceEnd = Number.isFinite(finiteNumber(configuredInterval?.end ?? configuredInterval?.[1]))
        ? finiteNumber(configuredInterval?.end ?? configuredInterval?.[1])
        : sourceInSentence.length
          ? Math.max(...sourceInSentence.map((token) => token.end))
          : directInSentence.length
            ? Math.max(...directInSentence.map((token) => token.end))
            : globalEnd;
      let offset = 0;
      while (offset < indices.length) {
        if (projected[indices[offset]].timing === 'linked') {
          offset += 1;
          continue;
        }
        let runEnd = offset;
        while (runEnd < indices.length && projected[indices[runEnd]].timing !== 'linked') runEnd += 1;
        const run = indices.slice(offset, runEnd);
        const left = offset > 0 ? projected[indices[offset - 1]] : null;
        const right = runEnd < indices.length ? projected[indices[runEnd]] : null;
        const intervalStart = left && Number.isFinite(left.end) ? left.end : sentenceStart;
        const intervalEnd = right && Number.isFinite(right.start) ? right.start : sentenceEnd;
        if (intervalEnd > intervalStart + 0.001) {
          const step = (intervalEnd - intervalStart) / Math.max(1, run.length);
          run.forEach((index, runIndex) => {
            projected[index].start = intervalStart + step * runIndex;
            projected[index].end = Math.max(
              projected[index].start + 0.001,
              intervalStart + step * (runIndex + 1),
            );
            projected[index].timing = 'interpolated';
          });
        } else {
          const leftCenter = left ? (left.start + left.end) / 2 : sentenceStart;
          const rightCenter = right ? (right.start + right.end) / 2 : sentenceEnd;
          const averageDuration = source.length
            ? source.reduce((sum, token) => sum + Math.max(0.001, token.end - token.start), 0) / source.length
            : 0.2;
          run.forEach((index, runIndex) => {
            const progress = (runIndex + 1) / (run.length + 1);
            const center = leftCenter + (rightCenter - leftCenter) * progress;
            const duration = Math.max(0.001, averageDuration * 0.35);
            projected[index].start = center - duration / 2;
            projected[index].end = center + duration / 2;
            projected[index].timing = 'interpolated-reordered';
          });
        }
        offset = runEnd;
      }
    });
    // Separate semantic links can legitimately cross or share source spans.
    // Keep those links and sourceIds intact, but partition every connected
    // target-time overlap so rendering can activate only one target word.
    return resolveTargetIntervalOverlaps(projected, options);
  }

  function canonicalWord(word, index) {
    return {
      id: String(word.id || `w${index}`),
      text: String(word.text ?? word.word ?? ''),
      start: finiteNumber(word.start),
      end: finiteNumber(word.end),
      confidence: Number.isFinite(Number(word.confidence)) ? clamp(word.confidence) : 0.75,
      provenance: Array.isArray(word.provenance) ? [...new Set(word.provenance.map(String))] : [],
      ...(word.speaker !== undefined ? { speaker: word.speaker } : {}),
      ...(word.sentenceId !== undefined ? { sentenceId: word.sentenceId } : {}),
    };
  }

  function validateAcousticMap(map, options = {}) {
    const errors = [];
    const warnings = [];
    if (!map || typeof map !== 'object') return { valid: false, errors: ['AcousticMap must be an object.'], warnings };
    if (map.schemaVersion !== ACOUSTIC_MAP_SCHEMA_VERSION) errors.push('Unsupported AcousticMap schemaVersion.');
    if (map.pipelineVersion !== ACOUSTIC_PIPELINE_VERSION && !options.allowOtherPipelineVersions) {
      warnings.push('AcousticMap uses a different pipeline version.');
    }
    ['provider', 'videoId', 'audioTrackId', 'audioFingerprint'].forEach((key) => {
      if (!String(map.identity?.[key] || '')) errors.push(`AcousticMap identity.${key} is required.`);
    });
    if (!String(map.sourceLanguage || '')) errors.push('AcousticMap sourceLanguage is required.');
    if (!['provisional', 'estimated', 'verified', 'rejected'].includes(map.status)) {
      errors.push('AcousticMap status is invalid.');
    }
    const words = Array.isArray(map.words) ? map.words : [];
    const wordIds = new Set();
    words.forEach((word) => {
      if (!String(word?.id || '')) errors.push('Every source word requires an id.');
      if (!String(word?.text || '')) errors.push(`Source word ${word?.id || '(unknown)'} requires text.`);
      if (wordIds.has(word.id)) errors.push(`Duplicate source word id: ${word.id}`);
      wordIds.add(word.id);
    });
    const alignment = validateWordAlignment(words, {
      ...options,
      expectedTokenCount: finiteNumber(options.expectedTokenCount, words.length),
    });
    if (!alignment.valid) errors.push(...alignment.errors);
    if (map.status === 'verified' && alignment.status !== 'verified') {
      errors.push('A verified AcousticMap requires forced-alignment evidence and passing confidence.');
    }
    if (map.status === 'verified' && normalizeLanguageTag(map.sourceLanguage) === 'und') {
      errors.push('A verified AcousticMap requires a resolved source language.');
    }
    if (map.status === 'verified' && finiteNumber(map.languageConfidence, 0) < 0.5) {
      errors.push('A verified AcousticMap requires credible acoustic language confidence.');
    }
    if (!Number.isInteger(map.revision) || map.revision < 1) {
      errors.push('AcousticMap revision must be a positive integer.');
    }
    const paragraphs = Array.isArray(map.paragraphs) ? map.paragraphs : [];
    const paragraphIds = new Set();
    let previousWordEnd = 0;
    paragraphs.forEach((paragraph) => {
      if (paragraphIds.has(paragraph.id)) errors.push(`Duplicate paragraph id: ${paragraph.id}`);
      paragraphIds.add(paragraph.id);
      if (!Number.isInteger(paragraph.wordStart) || !Number.isInteger(paragraph.wordEnd)
        || paragraph.wordStart < 0 || paragraph.wordEnd <= paragraph.wordStart || paragraph.wordEnd > words.length) {
        errors.push(`Paragraph ${paragraph.id} has an invalid word span.`);
      }
      if (paragraph.complete !== true) errors.push(`Paragraph ${paragraph.id} is not complete.`);
      if (Number.isInteger(paragraph.wordStart) && paragraph.wordStart < previousWordEnd) {
        errors.push(`Paragraph ${paragraph.id} overlaps an earlier paragraph.`);
      }
      if (Number.isInteger(paragraph.wordEnd)) previousWordEnd = Math.max(previousWordEnd, paragraph.wordEnd);
    });
    return { valid: errors.length === 0, errors: [...new Set(errors)], warnings, alignment };
  }

  function buildAcousticMap(input = {}, options = {}) {
    const identity = {
      provider: String(input.identity?.provider || input.provider || 'youtube'),
      videoId: String(input.identity?.videoId || input.videoId || input.mediaId || ''),
      audioTrackId: String(input.identity?.audioTrackId || input.audioTrackId || ''),
      audioFingerprint: String(input.identity?.audioFingerprint || input.audioFingerprint || ''),
      ...(input.identity?.durationBucket !== undefined
        ? { durationBucket: Number(input.identity.durationBucket) }
        : {}),
      ...(input.identity?.fingerprintVersion
        ? { fingerprintVersion: String(input.identity.fingerprintVersion) }
        : {}),
    };
    const sourceLanguage = normalizeLanguageTag(input.sourceLanguage);
    const words = (Array.isArray(input.words) ? input.words : []).map(canonicalWord);
    const alignment = validateWordAlignment(words, {
      ...options,
      language: sourceLanguage,
      expectedTokenCount: finiteNumber(options.expectedTokenCount, words.length),
    });
    let status = String(input.status || alignment.status);
    if (status === 'verified' && alignment.status !== 'verified') status = alignment.status;
    const generated = buildSentenceCompleteParagraphs(words, { ...options.paragraphOptions, language: sourceLanguage });
    const paragraphs = (Array.isArray(input.paragraphs) ? input.paragraphs : generated.paragraphs).map((paragraph, index) => ({
      id: String(paragraph.id || `p${index}`),
      wordStart: Number(paragraph.wordStart),
      wordEnd: Number(paragraph.wordEnd),
      complete: paragraph.complete === true,
    }));
    const map = {
      id: String(input.id || `acoustic-${stableHash({ identity, sourceLanguage, revision: input.revision || 1 })}`),
      schemaVersion: ACOUSTIC_MAP_SCHEMA_VERSION,
      pipelineVersion: String(input.pipelineVersion || ACOUSTIC_PIPELINE_VERSION),
      identity,
      sourceLanguage,
      languageConfidence: Number.isFinite(Number(input.languageConfidence)) ? clamp(input.languageConfidence) : 0,
      status,
      revision: Math.max(1, Math.floor(finiteNumber(input.revision, 1))),
      complete: Boolean(input.complete),
      ...(input.versions ? {
        versions: {
          asrVersion: String(input.versions.asrVersion || 'unknown'),
          alignerVersion: String(input.versions.alignerVersion || 'unknown'),
        },
      } : {}),
      words,
      paragraphs,
    };
    const validation = validateAcousticMap(map, options);
    if (!validation.valid && options.throwOnInvalid !== false) {
      throw new TypeError(`Invalid AcousticMap: ${validation.errors.join(' ')}`);
    }
    return map;
  }

  function validateBilingualAlignmentMap(map, options = {}) {
    const errors = [];
    const warnings = [];
    if (!map || typeof map !== 'object') {
      return { valid: false, errors: ['BilingualAlignmentMap must be an object.'], warnings };
    }
    if (map.schemaVersion !== BILINGUAL_ALIGNMENT_MAP_SCHEMA_VERSION) {
      errors.push('Unsupported BilingualAlignmentMap schemaVersion.');
    }
    if (!String(map.acousticMapId || '')) errors.push('BilingualAlignmentMap acousticMapId is required.');
    if (!String(map.targetLanguage || '')) errors.push('BilingualAlignmentMap targetLanguage is required.');
    if (!String(map.translationModelVersion || '')) errors.push('BilingualAlignmentMap translationModelVersion is required.');
    if (!String(map.alignmentModelVersion || '')) errors.push('BilingualAlignmentMap alignmentModelVersion is required.');
    if (!Number.isInteger(map.revision) || map.revision < 1) {
      errors.push('BilingualAlignmentMap revision must be a positive integer.');
    }
    const sourceTokens = options.acousticMap?.words || options.sourceTokens || [];
    const targetTokens = Array.isArray(map.targetTokens) ? map.targetTokens : [];
    if (!targetTokens.length) errors.push('BilingualAlignmentMap requires at least one target token.');
    const targetIds = new Set();
    targetTokens.forEach((token) => {
      if (!String(token?.id || '')) errors.push('Every target token requires an id.');
      if (!String(token?.text || '')) errors.push(`Target token ${token?.id || '(unknown)'} requires text.`);
      if (targetIds.has(token.id)) errors.push(`Duplicate target token id: ${token.id}`);
      targetIds.add(token.id);
    });
    const linkValidation = validateSpanLinks(map.links, sourceTokens, targetTokens);
    errors.push(...linkValidation.errors);
    if (options.acousticMap && map.acousticMapId !== options.acousticMap.id) {
      errors.push('BilingualAlignmentMap references a different AcousticMap.');
    }
    return { valid: errors.length === 0, errors: [...new Set(errors)], warnings, links: linkValidation.links };
  }

  function buildBilingualAlignmentMap(input = {}, options = {}) {
    const acousticMap = input.acousticMap || options.acousticMap;
    const acousticMapId = String(input.acousticMapId || acousticMap?.id || '');
    const targetLanguage = normalizeLanguageTag(input.targetLanguage);
    const targetTokens = coerceTokens(input.targetTokens, {
      language: targetLanguage,
      prefix: 't',
      defaultConfidence: 0.75,
    }).map((token, index) => ({
      id: String(token.id || `t${index}`),
      text: token.text,
      ...(token.sentenceId !== undefined ? { sentenceId: token.sentenceId } : {}),
    }));
    const links = resolveSpanLinks(input.links, acousticMap?.words || [], targetTokens);
    const projected = acousticMap
      ? projectTargetIntervals(acousticMap.words, targetTokens, links, {
        sourceLanguage: acousticMap.sourceLanguage,
        targetLanguage,
        ...options,
      }).map((token) => ({
        id: token.id,
        text: token.text,
        start: token.start,
        end: token.end,
        timing: token.timing,
        sourceIds: token.sourceIds,
        ...(token.sentenceId !== undefined ? { sentenceId: token.sentenceId } : {}),
      }))
      : targetTokens;
    const map = {
      id: String(input.id || `bilingual-${stableHash({ acousticMapId, targetLanguage, model: input.translationModelVersion })}`),
      schemaVersion: BILINGUAL_ALIGNMENT_MAP_SCHEMA_VERSION,
      acousticMapId,
      targetLanguage,
      translationModelVersion: String(input.translationModelVersion || 'unknown'),
      alignmentModelVersion: String(input.alignmentModelVersion || 'semantic-span-v1'),
      revision: Math.max(1, Math.floor(finiteNumber(input.revision, 1))),
      complete: Boolean(input.complete),
      targetTokens: projected,
      links,
    };
    const validation = validateBilingualAlignmentMap(map, { ...options, acousticMap });
    if (!validation.valid && options.throwOnInvalid !== false) {
      throw new TypeError(`Invalid BilingualAlignmentMap: ${validation.errors.join(' ')}`);
    }
    return map;
  }

  function linkedTargetTokenIds(activeSourceIds, inputLinks) {
    const active = new Set(normalizeLinkSide(activeSourceIds));
    const target = [];
    normalizeSpanLinks(inputLinks).forEach((link) => {
      if (link.source.some((id) => active.has(id))) target.push(...link.target);
    });
    return [...new Set(target)];
  }

  return {
    ACOUSTIC_MAP_SCHEMA_VERSION,
    ACOUSTIC_PIPELINE_VERSION,
    BILINGUAL_ALIGNMENT_MAP_SCHEMA_VERSION,
    buildAcousticMap,
    buildBilingualAlignmentMap,
    buildMediaClockEpochs,
    buildSentenceCompleteParagraphs,
    buildSpanLinksFromScores,
    coerceTokens,
    commitStablePrefix: computeStablePrefix,
    computeStablePrefix,
    createPlaybackSession,
    epochBoundaryReasons,
    fitMediaClockEpoch,
    isSessionMessageCurrent,
    joinTokenText,
    linkedTargetTokenIds,
    mapSampleToMediaTime,
    mapWindowOffsetToMediaTime,
    mergeOverlappingTokenWindows,
    mergeOverlappingWindows: mergeOverlappingTokenWindows,
    monotonicSemanticPath,
    normalizeSpanLinks,
    projectTargetIntervals,
    reconcileCaptionAndAsr,
    reconcileCaptionWithAsr: reconcileCaptionAndAsr,
    resolveSpanLinks,
    scoreAlignmentConfidence: (words, options) => validateWordAlignment(words, options).confidence,
    shouldStartNewEpoch,
    stableHash,
    tokenSimilarity,
    tokenizeText,
    validateAcousticMap,
    validateAlignment: validateWordAlignment,
    validateBilingualAlignmentMap,
    validateSpanLinks,
    validateWordAlignment,
  };
});
