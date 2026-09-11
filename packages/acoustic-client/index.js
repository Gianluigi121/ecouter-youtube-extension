(function exposeEcouterAcousticClient(root, factory) {
  'use strict';

  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.EcouterAcousticClient = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  'use strict';

  const QUALITY_RANK = Object.freeze({ provisional: 1, estimated: 2, verified: 3 });
  const TERMINAL_PUNCTUATION = /[.!?…。！？](?:["'’”»)\]}]+)?$/u;
  const REVISION_HORIZON_SECONDS = 1.05;

  function finite(value, fallback = Number.NaN) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  function clamp(value, minimum = 0, maximum = 1) {
    return Math.max(minimum, Math.min(maximum, finite(value, minimum)));
  }

  function normalizeQuality(value) {
    return Object.hasOwn(QUALITY_RANK, value) ? value : 'estimated';
  }

  function primaryLanguage(value) {
    return String(value || 'und')
      .trim()
      .replace(/_/gu, '-')
      .split('-')[0]
      .toLocaleLowerCase('en');
  }

  function wordText(value) {
    return String(value?.text ?? value?.word ?? value ?? '').normalize('NFC').trim();
  }

  function distributeTokens(acoustic, text, startValue, endValue, language, provenance) {
    const labels = acoustic.tokenizeText(text, language);
    if (!labels.length) return [];
    const start = Math.max(0, finite(startValue, 0));
    const end = Math.max(start + labels.length * 0.035, finite(endValue, start + 0.2));
    const weights = labels.map((label) => Math.max(
      1,
      wordText(label).replace(/[^\p{L}\p{M}\p{N}]/gu, '').length ** 0.72,
    ));
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    let elapsed = 0;
    return labels.map((label, index) => {
      const tokenStart = start + (elapsed / total) * (end - start);
      elapsed += weights[index];
      return {
        id: `audio-${Math.round(start * 1000)}-${index}`,
        text: wordText(label),
        start: tokenStart,
        end: start + (elapsed / total) * (end - start),
        confidence: 0.55,
        provenance: [provenance],
      };
    });
  }

  function normalizeIncomingWords(acoustic, message, language) {
    const quality = normalizeQuality(message.quality || message.status);
    const provenance = String(message.source || message.providers?.asr || 'audio-asr');
    const input = Array.isArray(message.words) && message.words.length
      ? message.words
      : distributeTokens(
        acoustic,
        message.text || message.transcript,
        message.startTime ?? message.mediaTimeStart,
        message.endTime ?? message.mediaTimeEnd,
        language,
        provenance,
      );
    const inferredWindowEnd = input.reduce((latest, word) => (
      Math.max(latest, finite(word?.end, 0))
    ), 0);
    const windowEnd = finite(
      message.window?.mediaTimeEnd
        ?? message.mediaTimeEnd
        ?? message.endTime,
      inferredWindowEnd,
    );
    const fullyStable = message.complete === true || message.finalizeMap === true;
    return input.map((word, index) => {
      const isLast = index === input.length - 1;
      const sentenceEnd = word.sentenceEnd === true || (isLast && message.sentenceComplete === true);
      return ({
        ...word,
        id: String(word.id || `e${message.epochId ?? 0}:c${message.chunkSequence ?? message.sequence ?? 0}:w${index}`),
        text: wordText(word),
        start: finite(word.start),
        end: finite(word.end),
        confidence: clamp(word.confidence ?? (quality === 'verified' ? 0.92 : 0.66)),
        provenance: Array.isArray(word.provenance) && word.provenance.length
          ? word.provenance.map(String)
          : [provenance],
        quality,
        observations: Math.max(1, Number(word.observations) || 1),
        windowEnd: finite(word.windowEnd, windowEnd),
        sentenceEnd,
        stable: fullyStable || word.stable === true || sentenceEnd,
      });
    }).filter((word) => (
      word.text && Number.isFinite(word.start) && Number.isFinite(word.end) && word.end > word.start
    ));
  }

  function flattenCaptionSegments(segments, language) {
    const output = [];
    (Array.isArray(segments) ? segments : []).forEach((segment, segmentIndex) => {
      const words = Array.isArray(segment.words) && segment.words.length
        ? segment.words
        : [];
      words.forEach((word, wordIndex) => {
        const text = wordText(word);
        if (!text) return;
        output.push({
          id: `caption:${segmentIndex}:${wordIndex}`,
          text,
          start: finite(word.start),
          end: finite(word.end),
          confidence: clamp(word.confidence ?? 0.72),
          provenance: ['youtube-caption'],
          segmentIndex,
          wordIndex,
          language,
        });
      });
    });
    return output;
  }

  function envelopeMatches(session, message, currentEpochId) {
    if (!session || !message) return false;
    if (String(message.sessionId || '') !== session.sessionId) return false;
    if (String(message.videoId || '') !== session.videoId) return false;
    if (message.audioTrackId !== undefined
      && String(message.audioTrackId) !== session.audioTrackId) return false;
    if (currentEpochId > 0 && message.epochId !== undefined
      && Number(message.epochId) !== currentEpochId) return false;
    return true;
  }

  function wordsOverlap(left, right) {
    if (!Number.isFinite(left.start) || !Number.isFinite(left.end)
      || !Number.isFinite(right.start) || !Number.isFinite(right.end)) return false;
    return left.start < right.end + 0.22 && left.end > right.start - 0.22;
  }

  function joinWords(acoustic, words, language) {
    return acoustic.joinTokenText(words.map((word) => ({ text: wordText(word) })), language);
  }

  function translationKey(segment) {
    const wordIds = (Array.isArray(segment?.words) ? segment.words : [])
      .map((word) => String(word?.id || ''))
      .filter(Boolean);
    return wordIds.length
      ? `ids:${wordIds.join('\u0000')}`
      : `text:${String(segment?.source || '').normalize('NFC')}`;
  }

  function normalizeBilingualPayload(value) {
    const payload = value?.bilingualAlignmentMap || value;
    if (!payload || typeof payload !== 'object') return null;
    const targetTokens = (Array.isArray(payload.targetTokens) ? payload.targetTokens : [])
      .map((token, index) => ({
        ...token,
        id: String(token?.id || `target:${index}`),
        text: wordText(token),
      }))
      .filter((token) => token.id && token.text);
    const links = (Array.isArray(payload.links) ? payload.links : [])
      .map((link, index) => ({
        id: String(link?.id || `bilingual-link:${index}`),
        source: [...new Set((Array.isArray(link?.source) ? link.source : []).map(String).filter(Boolean))],
        target: [...new Set((Array.isArray(link?.target) ? link.target : []).map(String).filter(Boolean))],
        confidence: clamp(link?.confidence ?? 0.75),
      }))
      .filter((link) => link.source.length && link.target.length);
    if (!targetTokens.length || !links.length) return null;
    return {
      revision: Math.max(0, Math.floor(finite(payload.revision, 0))),
      targetLanguage: String(payload.targetLanguage || 'und'),
      bilingualMapId: String(payload.bilingualAlignmentMapId || payload.id || ''),
      acousticMapId: String(payload.acousticMapId || ''),
      complete: payload.complete === true,
      status: String(payload.status || ''),
      targetTokens,
      links,
    };
  }

  class AcousticTranscriptReducer {
    constructor({ acousticCore, sourceLanguage = 'und' } = {}) {
      if (!acousticCore) throw new TypeError('AcousticTranscriptReducer requires acousticCore.');
      this.acoustic = acousticCore;
      this.sourceLanguage = sourceLanguage;
      this.reset();
    }

    reset(session = null) {
      this.session = session ? {
        sessionId: String(session.sessionId || ''),
        videoId: String(session.videoId || ''),
        audioTrackId: String(session.audioTrackId || 'youtube:active'),
      } : null;
      this.currentEpochId = Number(session?.epochId) || 0;
      this.captionSegments = [];
      this.captionWords = [];
      this.audioWords = [];
      this.audioComplete = false;
      this.sourceIdAliases = new Map();
      this.captionTiming = new Map();
      this.lastPatchRevision = 0;
      this.lastChunkByEpoch = new Map();
      this.languageConfidence = 0;
      this.rejectedMessages = 0;
      this.captionLanguage = 'und';
      this.captionMismatchWindows = 0;
      this.captionRejected = false;
      this.derivedTranslations = new Map();
      this.targetLanguage = 'und';
      this.targetTokens = [];
      this.bilingualLinks = [];
      this.bilingualRevision = 0;
      this.hasBilingualSnapshot = false;
      this.bilingualMapId = '';
      this.acousticMapId = '';
      this.bilingualComplete = false;
      return this.snapshot();
    }

    startSession(session) {
      return this.reset(session);
    }

    setEpoch(epochId) {
      const numeric = Number(epochId);
      if (Number.isInteger(numeric) && numeric >= this.currentEpochId) this.currentEpochId = numeric;
    }

    setTargetLanguage(language) {
      const normalized = String(language || 'und');
      if (normalized !== 'und') this.targetLanguage = normalized;
    }

    setCaptions(segments, language = this.sourceLanguage) {
      this.sourceLanguage = language || 'und';
      this.captionLanguage = this.sourceLanguage;
      this.captionMismatchWindows = 0;
      this.captionRejected = false;
      this.captionSegments = (Array.isArray(segments) ? segments : []).map((segment) => ({
        ...segment,
        words: Array.isArray(segment.words) ? segment.words.map((word) => ({ ...word })) : [],
        targetWords: Array.isArray(segment.targetWords)
          ? segment.targetWords.map((word) => ({ ...word }))
          : [],
      }));
      this.captionWords = flattenCaptionSegments(this.captionSegments, this.sourceLanguage);
      return this.snapshot();
    }

    updateCaptionTranslations(segments) {
      if (!Array.isArray(segments)) return;
      segments.forEach((segment) => {
        const target = String(segment?.target || segment?.english || '');
        if (!target) return;
        this.derivedTranslations.set(translationKey(segment), {
          target,
          english: target,
          targetWords: Array.isArray(segment.targetWords)
            ? segment.targetWords.map((word) => ({ ...word }))
            : [],
          englishWords: Array.isArray(segment.englishWords)
            ? segment.englishWords.map((word) => ({ ...word }))
            : [],
        });
      });
      if (!this.captionSegments.length) return;
      const byId = new Map(segments
        .filter((segment) => segment?.id)
        .map((segment) => [String(segment.id), segment]));
      const bySource = new Map(segments
        .filter((segment) => segment?.source)
        .map((segment) => [String(segment.source), segment]));
      this.captionSegments = this.captionSegments.map((baseline, index) => {
        const current = (baseline.id && byId.get(String(baseline.id)))
          || bySource.get(String(baseline.source || ''))
          || segments[index];
        if (!current || String(current.source || '') !== String(baseline.source || '')) return baseline;
        return {
          ...baseline,
          target: String(current.target || current.english || baseline.target || ''),
          english: String(current.target || current.english || baseline.english || ''),
          targetWords: Array.isArray(current.targetWords) && current.targetWords.length
            ? current.targetWords.map((word) => ({ ...word }))
            : baseline.targetWords,
          englishWords: Array.isArray(current.englishWords) && current.englishWords.length
            ? current.englishWords.map((word) => ({ ...word }))
            : baseline.englishWords,
        };
      });
    }

    canonicalSourceId(id) {
      let current = String(id || '');
      const visited = new Set();
      while (this.sourceIdAliases.has(current) && !visited.has(current)) {
        visited.add(current);
        current = this.sourceIdAliases.get(current);
      }
      return current;
    }

    mergeAudioWords(incoming) {
      const combined = this.audioWords.map((word) => ({ ...word }));
      const canonicalIncoming = [];
      incoming.forEach((candidate) => {
        let bestIndex = -1;
        let bestScore = 0;
        combined.forEach((existing, index) => {
          if (!wordsOverlap(existing, candidate)) return;
          const score = this.acoustic.tokenSimilarity(existing, candidate, {
            language: this.sourceLanguage,
          });
          if (score > bestScore) {
            bestIndex = index;
            bestScore = score;
          }
        });
        if (bestIndex < 0 || bestScore < 0.78) {
          combined.push(candidate);
          this.sourceIdAliases.set(candidate.id, candidate.id);
          canonicalIncoming.push(candidate);
          return;
        }
        const existing = combined[bestIndex];
        this.sourceIdAliases.set(candidate.id, existing.id);
        const candidateRank = QUALITY_RANK[candidate.quality] || 1;
        const existingRank = QUALITY_RANK[existing.quality] || 1;
        // Equal-quality overlap is a later recognition pass and may remove
        // punctuation hallucinated at the previous 4-second cutoff. Preserve
        // a higher-quality forced alignment, otherwise prefer the revision.
        const preferred = candidateRank >= existingRank ? candidate : existing;
        combined[bestIndex] = {
          ...preferred,
          id: existing.id,
          confidence: Math.max(existing.confidence, candidate.confidence),
          provenance: [...new Set([...existing.provenance, ...candidate.provenance])],
          quality: candidateRank > existingRank ? candidate.quality : existing.quality,
          observations: Math.max(1, Number(existing.observations) || 1)
            + Math.max(1, Number(candidate.observations) || 1),
          windowEnd: Math.max(
            finite(existing.windowEnd, existing.end),
            finite(candidate.windowEnd, candidate.end),
          ),
          stable: Boolean(existing.stable || candidate.stable),
          sentenceEnd: Boolean(existing.sentenceEnd || candidate.sentenceEnd),
        };
        canonicalIncoming.push({ ...candidate, id: existing.id });
      });
      this.audioWords = combined.sort((left, right) => (
        left.start - right.start || left.end - right.end || left.id.localeCompare(right.id)
      ));
      return canonicalIncoming;
    }

    stabilizeAudioWords(message) {
      if (!this.audioWords.length) return;
      const currentTime = this.audioWords.reduce((latest, word) => Math.max(
        latest,
        finite(word.windowEnd, word.end),
      ), Math.max(
        finite(message.window?.mediaTimeEnd, 0),
        finite(message.mediaTimeEnd, 0),
        finite(message.endTime, 0),
      ));
      const fullyStable = message.complete === true || message.finalizeMap === true;
      this.audioWords = this.audioWords.map((word) => {
        const aged = word.end <= currentTime - REVISION_HORIZON_SECONDS;
        const terminal = TERMINAL_PUNCTUATION.test(word.text);
        const safelyInsideWindow = word.end <= finite(word.windowEnd, word.end)
          - REVISION_HORIZON_SECONDS;
        const boundaryConfirmed = !terminal
          || safelyInsideWindow
          || Number(word.observations) >= 2;
        return {
          ...word,
          stable: Boolean(word.stable || fullyStable || (aged && boundaryConfirmed)),
        };
      });
    }

    mergeBilingualPayload(value) {
      const payload = normalizeBilingualPayload(value);
      if (!payload) return false;
      if (payload.acousticMapId && this.acousticMapId
        && payload.acousticMapId !== this.acousticMapId) return false;
      if (payload.bilingualMapId && this.bilingualMapId
        && payload.bilingualMapId !== this.bilingualMapId) return false;
      if (this.hasBilingualSnapshot && payload.revision <= this.bilingualRevision) return false;
      if (this.targetLanguage !== 'und' && payload.targetLanguage !== 'und'
        && primaryLanguage(this.targetLanguage) !== primaryLanguage(payload.targetLanguage)) return false;
      const normalizedLinks = payload.links.map((link) => ({
        ...link,
        source: [...new Set(link.source.map((id) => this.canonicalSourceId(id)).filter(Boolean))],
      })).filter((link) => link.source.length);
      this.targetLanguage = payload.targetLanguage === 'und'
        ? this.targetLanguage
        : payload.targetLanguage;
      this.targetTokens = payload.targetTokens;
      this.bilingualLinks = normalizedLinks;
      this.bilingualRevision = payload.revision;
      this.hasBilingualSnapshot = true;
      this.bilingualMapId = payload.bilingualMapId || this.bilingualMapId;
      this.acousticMapId = payload.acousticMapId || this.acousticMapId;
      this.bilingualComplete = payload.complete;
      return true;
    }

    selectCaptionWindow(incoming) {
      if (!this.captionWords.length || !incoming.length) return [];
      const incomingStart = Math.min(...incoming.map((word) => word.start));
      const incomingEnd = Math.max(...incoming.map((word) => word.end));
      const center = (incomingStart + incomingEnd) / 2;
      const estimatedIndex = this.captionWords.findIndex((word) => word.end >= incomingStart - 8);
      const estimatedStart = Math.max(
        0,
        estimatedIndex < 0 ? this.captionWords.length - incoming.length : estimatedIndex,
      );
      const startScores = new Map([[estimatedStart, 0.25]]);
      const anchorCount = Math.min(5, incoming.length);
      for (let incomingIndex = 0; incomingIndex < anchorCount; incomingIndex += 1) {
        this.captionWords.forEach((caption, captionIndex) => {
          const similarity = this.acoustic.tokenSimilarity(caption, incoming[incomingIndex], {
            language: this.sourceLanguage,
          });
          if (similarity < 0.88) return;
          const start = Math.max(0, captionIndex - incomingIndex);
          startScores.set(start, (startScores.get(start) || 0) + similarity);
        });
      }

      const radiusBefore = 5;
      const windowLength = Math.max(18, Math.ceil(incoming.length * 1.9));
      let best = null;
      [...startScores]
        .sort((left, right) => (
          right[1] - left[1] || Math.abs(left[0] - estimatedStart) - Math.abs(right[0] - estimatedStart)
        ))
        .slice(0, 240)
        .forEach(([start]) => {
        const first = Math.max(0, start - radiusBefore);
        const candidates = this.captionWords.slice(first, Math.min(
          this.captionWords.length,
          start + windowLength,
        ));
        if (!candidates.length) return;
        const reconciliation = this.acoustic.reconcileCaptionAndAsr(candidates, incoming, {
          language: this.sourceLanguage,
          includeUnsupportedCaptionWords: false,
        });
        const candidateCenter = candidates.reduce((sum, word) => (
          sum + (finite(word.start, center) + finite(word.end, center)) / 2
        ), 0) / candidates.length;
        const timePenalty = Math.min(0.18, Math.abs(candidateCenter - center) / 240);
        const lexicalCoverage = reconciliation.metrics.supportedCaptionCount
          / Math.max(1, Math.min(candidates.length, incoming.length));
        const score = reconciliation.confidence * 0.64
          + reconciliation.metrics.meanSimilarity * 0.24
          + lexicalCoverage * 0.12
          - timePenalty;
        if (!best || score > best.score) best = { candidates, score };
        });
      return best?.candidates || [];
    }

    updateCaptionTiming(incoming, quality) {
      if (!this.captionWords.length || !incoming.length) return { matched: 0, confidence: 0 };
      // Timestamps narrow the search, but never decide it. A lexical scan can
      // recover the correct passage when a caption track has a large global
      // offset or repeats text, which is the same principle used by the local
      // site's global forced-alignment pass.
      const candidates = this.selectCaptionWindow(incoming);
      if (!candidates.length) return { matched: 0, confidence: 0 };
      const reconciliation = this.acoustic.reconcileCaptionAndAsr(candidates, incoming, {
        language: this.sourceLanguage,
        includeUnsupportedCaptionWords: false,
      });
      let matched = 0;
      reconciliation.tokens.forEach((fused) => {
        if (fused.captionIndex < 0 || fused.asrIndex < 0 || fused.similarity < 0.58) return;
        const caption = candidates[fused.captionIndex];
        const heard = incoming[fused.asrIndex];
        if (!caption || !heard) return;
        const existing = this.captionTiming.get(caption.id);
        const nextRank = QUALITY_RANK[quality] || 1;
        const existingRank = QUALITY_RANK[existing?.quality] || 0;
        if (existing && existingRank > nextRank) return;
        if (existing && existingRank === nextRank && existing.confidence > fused.confidence) return;
        this.captionTiming.set(caption.id, {
          acousticWordId: heard.id,
          start: heard.start,
          end: heard.end,
          confidence: fused.confidence,
          similarity: fused.similarity,
          quality,
          provenance: [...new Set([...(caption.provenance || []), ...(heard.provenance || [])])],
        });
        matched += 1;
      });
      return { matched, confidence: reconciliation.confidence, metrics: reconciliation.metrics };
    }

    ingest(message) {
      if (!envelopeMatches(this.session, message, this.currentEpochId)) {
        this.rejectedMessages += 1;
        return { accepted: false, reason: 'stale-session', snapshot: this.snapshot() };
      }
      const epochId = Number(message.epochId) || 0;
      const sequence = Number(message.chunkSequence ?? message.sequence);
      const revision = Number(message.revision);
      const hasGlobalRevision = Number.isInteger(revision) && revision > 0;
      const language = String(message.sourceLanguage || message.language || this.sourceLanguage || 'und');
      const words = normalizeIncomingWords(this.acoustic, message, language);
      const lastSequence = this.lastChunkByEpoch.get(epochId);
      // A server revision orders the shared map across every viewer/session.
      // Per-capture chunk sequence is authoritative only for local evidence;
      // comparing another viewer's sequence would incorrectly discard a new
      // shared revision.
      if (words.length && !hasGlobalRevision && Number.isInteger(sequence)
        && Number.isInteger(lastSequence) && sequence <= lastSequence) {
        this.rejectedMessages += 1;
        return { accepted: false, reason: 'stale-chunk', snapshot: this.snapshot() };
      }
      if (words.length && hasGlobalRevision && revision <= this.lastPatchRevision) {
        this.rejectedMessages += 1;
        return { accepted: false, reason: 'stale-revision', snapshot: this.snapshot() };
      }
      const incomingAcousticMapId = String(message.acousticMapId || '');
      if (incomingAcousticMapId && this.acousticMapId
        && incomingAcousticMapId !== this.acousticMapId) {
        this.rejectedMessages += 1;
        return { accepted: false, reason: 'stale-map', snapshot: this.snapshot() };
      }
      if (incomingAcousticMapId) this.acousticMapId = incomingAcousticMapId;
      if (words.length && !hasGlobalRevision && Number.isInteger(sequence)) {
        this.lastChunkByEpoch.set(epochId, sequence);
      }
      if (words.length && hasGlobalRevision) this.lastPatchRevision = revision;
      const quality = normalizeQuality(message.quality || message.status);
      let canonicalWords = words;
      if (words.length) {
        canonicalWords = this.mergeAudioWords(words);
        this.stabilizeAudioWords(message);
        this.sourceLanguage = language === 'und' ? this.sourceLanguage : language;
        this.languageConfidence = Math.max(
          this.languageConfidence,
          clamp(message.languageConfidence || 0),
        );
      }
      if (message.complete === true || message.finalizeMap === true) this.audioComplete = true;
      const bilingualChanged = this.mergeBilingualPayload(
        message.bilingualAlignment || message.bilingualAlignmentMap,
      );
      let reconciliation = this.captionRejected
        ? { matched: 0, confidence: 0 }
        : this.updateCaptionTiming(canonicalWords, quality);
      if (this.captionWords.length && canonicalWords.length && !this.captionRejected) {
        const audioLanguage = primaryLanguage(language);
        const captionLanguage = primaryLanguage(this.captionLanguage);
        const confidentLanguageMismatch = audioLanguage !== 'und'
          && captionLanguage !== 'und'
          && audioLanguage !== captionLanguage
          && clamp(message.languageConfidence || 0) >= 0.62;
        const lexicalMismatch = reconciliation.matched === 0
          || reconciliation.confidence < 0.34;
        this.captionMismatchWindows = lexicalMismatch
          ? this.captionMismatchWindows + 1
          : 0;
        if (confidentLanguageMismatch || this.captionMismatchWindows >= 2) {
          this.captionRejected = true;
          this.captionTiming.clear();
          reconciliation = {
            ...reconciliation,
            captionRejected: true,
            reason: confidentLanguageMismatch ? 'language-mismatch' : 'repeated-lexical-mismatch',
          };
        }
      }
      return {
        accepted: true,
        wordCount: words.length,
        bilingualChanged,
        quality,
        reconciliation,
        snapshot: this.snapshot(),
      };
    }

    renderableSegments() {
      let segments;
      if (this.captionSegments.length && !this.captionRejected) {
        segments = this.captionSegments.map((segment, segmentIndex) => {
          const words = segment.words.map((word, wordIndex) => {
            const captionId = `caption:${segmentIndex}:${wordIndex}`;
            const timing = this.captionTiming.get(captionId);
            return timing ? {
              ...word,
              id: timing.acousticWordId || word.id || captionId,
              captionId,
              start: timing.start,
              end: timing.end,
              timingSource: timing.quality === 'verified'
                ? 'audio-forced-alignment'
                : 'audio-asr-estimated',
              timingConfidence: timing.confidence,
              provenance: timing.provenance,
            } : { ...word, id: word.id || captionId, captionId };
          });
          const timedWords = words.filter((word) => Number.isFinite(word.start) && Number.isFinite(word.end));
          return {
            ...segment,
            start: timedWords.length ? timedWords[0].start : segment.start,
            end: timedWords.length ? timedWords.at(-1).end : segment.end,
            words,
          };
        });
      } else {
        if (!this.audioWords.length) return [];
        const paragraphResult = this.acoustic.buildSentenceCompleteParagraphs(this.audioWords, {
          language: this.sourceLanguage,
          targetWords: 24,
          maximumWords: 38,
          hardMaxWords: 52,
          targetDuration: 14,
          maximumDuration: 22,
          hardMaxDuration: 30,
          final: this.audioComplete,
        });
        segments = paragraphResult.paragraphs.map((paragraph) => {
          const words = paragraphResult.committedWords
            .slice(paragraph.wordStart, paragraph.wordEnd)
            .map((word) => ({ ...word, word: word.text }));
          return {
            id: paragraph.id,
            start: words[0].start,
            end: words.at(-1).end,
            source: joinWords(this.acoustic, words, this.sourceLanguage),
            french: joinWords(this.acoustic, words, this.sourceLanguage),
            target: '',
            english: '',
            words,
            targetWords: [],
            complete: true,
          };
        });
        // Keep the unfinished ASR tail mutable and off-screen. Publishing it
        // as a normal row lets a later patch appear to finish the sentence in
        // a different paragraph. It becomes renderable only after the
        // sentence boundary algorithm commits it.
      }
      segments = segments.map((segment) => {
        if (segment.target) return segment;
        const cached = this.derivedTranslations.get(translationKey(segment));
        return cached ? { ...segment, ...cached } : segment;
      });
      return this.applyBilingualAlignment(segments);
    }

    applyBilingualAlignment(segments) {
      if (!this.targetTokens.length || !this.bilingualLinks.length) return segments;
      const sourceOwner = new Map();
      segments.forEach((segment, segmentIndex) => {
        segment.words.forEach((word) => sourceOwner.set(String(word.id || ''), segmentIndex));
      });
      const tokenOrder = new Map(this.targetTokens.map((token, index) => [token.id, index]));
      return segments.map((segment, segmentIndex) => {
        const sourceIds = new Set(segment.words.map((word) => String(word.id || '')).filter(Boolean));
        const links = this.bilingualLinks.filter((link) => {
          const owners = link.source.map((id) => sourceOwner.get(id)).filter(Number.isInteger);
          return owners.length && owners.every((owner) => owner === segmentIndex);
        });
        const linkedSourceIds = new Set(links.flatMap((link) => link.source).filter((id) => sourceIds.has(id)));
        const coverage = linkedSourceIds.size / Math.max(1, segment.words.length);
        // A provisional fragment must never replace a complete translation.
        // Wait until every source word in this paragraph has a semantic link.
        if (coverage < 1) return segment;
        const targetIds = new Set(links.flatMap((link) => link.target));
        const selectedIndices = this.targetTokens
          .map((token, index) => (targetIds.has(token.id) ? index : -1))
          .filter((index) => index >= 0);
        if (!selectedIndices.length) return segment;
        const included = new Set(selectedIndices);
        const punctuationOnly = (token) => Boolean(token)
          && !/[\p{L}\p{M}\p{N}]/u.test(String(token.text || ''));
        let left = Math.min(...selectedIndices) - 1;
        let right = Math.max(...selectedIndices) + 1;
        while (left >= 0 && punctuationOnly(this.targetTokens[left])) included.add(left--);
        while (right < this.targetTokens.length && punctuationOnly(this.targetTokens[right])) included.add(right++);
        const targetTokens = this.targetTokens
          .filter((token, index) => included.has(index))
          .sort((left, right) => tokenOrder.get(left.id) - tokenOrder.get(right.id));
        if (!targetTokens.length) return segment;
        const targetWords = this.acoustic.projectTargetIntervals(
          segment.words,
          targetTokens,
          links,
          { sourceLanguage: this.sourceLanguage, targetLanguage: this.targetLanguage },
        ).map((word) => ({ ...word, word: word.text }));
        if (!targetWords.length || targetWords.some((word) => !Number.isFinite(word.start))) return segment;
        const target = joinWords(this.acoustic, targetWords, this.targetLanguage);
        return {
          ...segment,
          target,
          english: target,
          targetWords,
          englishWords: targetWords,
          targetTimingAuthority: 'semantic-alignment',
          bilingualCoverage: coverage,
          bilingualRevision: this.bilingualRevision,
        };
      });
    }

    snapshot() {
      const matched = this.captionTiming.size;
      const verified = [...this.captionTiming.values()]
        .filter((timing) => timing.quality === 'verified').length;
      const captionBaselineActive = Boolean(this.captionWords.length && !this.captionRejected);
      const denominator = captionBaselineActive ? this.captionWords.length : this.audioWords.length || 1;
      const verifiedAudio = this.audioWords.filter((word) => word.quality === 'verified').length;
      const verifiedCoverage = captionBaselineActive
        ? verified / denominator
        : verifiedAudio / denominator;
      const evidenceCoverage = captionBaselineActive
        ? matched / denominator
        : this.audioWords.length ? 1 : 0;
      return {
        session: this.session ? { ...this.session } : null,
        currentEpochId: this.currentEpochId,
        sourceLanguage: this.sourceLanguage,
        languageConfidence: this.languageConfidence,
        captionWordCount: this.captionWords.length,
        captionBaselineActive,
        captionRejected: this.captionRejected,
        audioWordCount: this.audioWords.length,
        acousticallyMatchedWordCount: matched,
        verifiedWordCount: captionBaselineActive ? verified : verifiedAudio,
        evidenceCoverage,
        verifiedCoverage,
        targetLanguage: this.targetLanguage,
        targetTokenCount: this.targetTokens.length,
        bilingualLinkCount: this.bilingualLinks.length,
        bilingualRevision: this.bilingualRevision,
        lastPatchRevision: this.lastPatchRevision,
        bilingualMapId: this.bilingualMapId,
        acousticMapId: this.acousticMapId,
        bilingualComplete: this.bilingualComplete,
        status: verifiedCoverage >= 0.85
          ? 'verified'
          : evidenceCoverage > 0
            ? 'provisional'
            : 'listening',
        rejectedMessages: this.rejectedMessages,
      };
    }
  }

  return {
    AcousticTranscriptReducer,
    QUALITY_RANK,
    distributeTokens,
    envelopeMatches,
    flattenCaptionSegments,
    normalizeBilingualPayload,
    normalizeIncomingWords,
  };
});
