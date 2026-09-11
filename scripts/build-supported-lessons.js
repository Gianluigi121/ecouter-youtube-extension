#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const roundTime = (value) => Math.round(Number(value) * 1000) / 1000;
const wordWeight = (word) => Math.max(
  1,
  String(word || '').replace(/[^\p{L}\p{N}]/gu, '').length ** 0.72,
);

function smoothSevereEnglishRuns(segment, phrases, sourceWords) {
  const pairs = Array.isArray(segment.sentencePairs) ? segment.sentencePairs : [];
  if (!pairs.length) return phrases;

  const pairFrenchWords = pairs.flatMap((pair) => String(pair.french || '').trim().split(/\s+/u).filter(Boolean));
  const pairEnglishWords = pairs.flatMap((pair) => String(pair.english || '').trim().split(/\s+/u).filter(Boolean));
  if (pairFrenchWords.length !== sourceWords.length || pairEnglishWords.length !== phrases.length) {
    return phrases;
  }

  const adjusted = phrases.map((phrase) => ({ ...phrase }));
  let sourceOffset = 0;
  let targetOffset = 0;
  pairs.forEach((pair) => {
    const frenchWords = String(pair.french || '').trim().split(/\s+/u).filter(Boolean);
    const englishWords = String(pair.english || '').trim().split(/\s+/u).filter(Boolean);
    const pairPhrases = adjusted.slice(targetOffset, targetOffset + englishWords.length);
    let previousSource = -1;
    let currentRun = 0;
    let longestRun = 0;
    pairPhrases.forEach((phrase) => {
      const source = phrase.sourceWordStart ?? -1;
      currentRun = source === previousSource ? currentRun + 1 : 1;
      longestRun = Math.max(longestRun, currentRun);
      previousSource = source;
    });

    if (longestRun > 6 && frenchWords.length && englishWords.length) {
      const pairStart = sourceWords[sourceOffset].start;
      const pairEnd = sourceWords[sourceOffset + frenchWords.length - 1].end;
      const weights = englishWords.map(wordWeight);
      const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
      let consumed = 0;
      englishWords.forEach((_, index) => {
        const phrase = adjusted[targetOffset + index];
        phrase.start = pairStart + (consumed / totalWeight) * (pairEnd - pairStart);
        consumed += weights[index];
        phrase.end = pairStart + (consumed / totalWeight) * (pairEnd - pairStart);
      });
    }

    sourceOffset += frenchWords.length;
    targetOffset += englishWords.length;
  });
  return adjusted;
}

function englishWordTimeline(segment) {
  const publishedWords = String(segment.english || '').trim().split(/\s+/u).filter(Boolean);
  const mappings = Array.isArray(segment.englishPhrases) ? segment.englishPhrases : [];
  const sourceWords = Array.isArray(segment.words) ? segment.words : [];
  if (!publishedWords.length || publishedWords.length !== mappings.length || !sourceWords.length) {
    throw new Error(`${segment.id || 'segment'} does not have a complete word-level bilingual map.`);
  }
  if (!mappings.every((phrase) => Number.isInteger(phrase.sourceWordStart))) {
    throw new Error(`${segment.id || 'segment'} is missing an English-to-French source index.`);
  }

  const resolved = mappings.map((phrase, index) => {
    const sourceStart = Math.max(0, Math.min(sourceWords.length - 1, phrase.sourceWordStart));
    const sourceEnd = Math.max(
      sourceStart + 1,
      Math.min(sourceWords.length, Number(phrase.sourceWordEnd) || sourceStart + 1),
    );
    return {
      word: publishedWords[index],
      start: sourceWords[sourceStart].start,
      end: sourceWords[sourceEnd - 1].end,
      sourceTime: sourceWords[sourceStart].start,
      sourceWordStart: phrase.sourceWordStart,
      sourceWordEnd: phrase.sourceWordEnd,
    };
  });

  for (let groupStart = 0; groupStart < resolved.length;) {
    let groupEnd = groupStart + 1;
    while (
      groupEnd < resolved.length
      && resolved[groupEnd].sourceWordStart === resolved[groupStart].sourceWordStart
      && resolved[groupEnd].sourceWordEnd === resolved[groupStart].sourceWordEnd
    ) groupEnd += 1;

    if (groupEnd - groupStart > 1) {
      const start = resolved[groupStart].start;
      const end = resolved[groupStart].end;
      const weights = resolved.slice(groupStart, groupEnd).map((phrase) => wordWeight(phrase.word));
      const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
      let consumed = 0;
      for (let index = groupStart; index < groupEnd; index += 1) {
        resolved[index].start = start + (consumed / totalWeight) * (end - start);
        consumed += weights[index - groupStart];
        resolved[index].end = start + (consumed / totalWeight) * (end - start);
      }
    }
    groupStart = groupEnd;
  }

  return smoothSevereEnglishRuns(segment, resolved, sourceWords).map((phrase) => ([
    phrase.word,
    roundTime(phrase.start),
    roundTime(phrase.end),
    roundTime(phrase.sourceTime),
  ]));
}

function compactLesson(input, channel) {
  const video = input.video || {};
  const segments = (input.segments || []).map((segment) => ({
    start: roundTime(segment.start),
    end: roundTime(segment.end),
    source: String(segment.french || '').normalize('NFC').replace(/\s+/gu, ' ').trim(),
    target: String(segment.english || '').normalize('NFC').replace(/\s+/gu, ' ').trim(),
    words: (segment.words || []).map((word) => ([
      String(word.word || '').normalize('NFC'),
      roundTime(word.start),
      roundTime(word.end),
    ])),
    targetWords: englishWordTimeline(segment),
  }));
  const sourceWords = segments.reduce((sum, segment) => sum + segment.words.length, 0);
  const targetWords = segments.reduce((sum, segment) => sum + segment.targetWords.length, 0);
  return {
    schemaVersion: 1,
    datasetVersion: `${channel.slug}-reviewed-v1`,
    provider: 'youtube',
    videoId: String(video.id || ''),
    channelId: channel.channelId,
    channelName: String(video.channel || ''),
    title: String(video.title || ''),
    durationSeconds: Number(video.durationSeconds),
    sourceLanguage: 'fr',
    targetLanguage: 'en',
    timingAuthority: {
      paragraphs: 'reviewed-local-library',
      sourceWords: String(
        input.alignment?.frenchTimingSource
          || input.alignment?.frenchAudioMapping
          || input.alignment?.frenchTiming
          || 'reviewed-local-library',
      ),
      targetWords: 'reviewed semantic English-to-French mapping with local display timing',
    },
    counts: { paragraphs: segments.length, sourceWords, targetWords },
    segments,
  };
}

function sourceVideoIds(sourceDirectory) {
  return fs.readdirSync(sourceDirectory)
    .filter((file) => file.endsWith('.json'))
    .map((file) => path.basename(file, '.json'));
}

function buildSupportedLibrary(outputDirectory, channels) {
  fs.mkdirSync(outputDirectory, { recursive: true });
  const index = { schemaVersion: 1, channels: {}, lessons: {} };

  channels.forEach((channel) => {
    if (!/^[a-z0-9-]+$/u.test(channel.slug) || !channel.channelId) {
      throw new Error('Every supported channel requires a safe slug and YouTube channel ID.');
    }
    const lessonDirectory = path.join(outputDirectory, channel.slug);
    fs.mkdirSync(lessonDirectory, { recursive: true });
    const videoIds = channel.videoIds?.length
      ? channel.videoIds
      : sourceVideoIds(channel.sourceDirectory);
    const channelCounts = { videos: 0, paragraphs: 0, sourceWords: 0, targetWords: 0 };

    [...new Set(videoIds)].sort().forEach((videoId) => {
      if (index.lessons[videoId]) throw new Error(`Duplicate supported video ID: ${videoId}`);
      const sourcePath = path.join(channel.sourceDirectory, `${videoId}.json`);
      const input = JSON.parse(fs.readFileSync(sourcePath, 'utf8'));
      if (input.video?.id !== videoId) throw new Error(`${sourcePath} contains a different video ID.`);
      const lesson = compactLesson(input, channel);
      const relativePath = `supported-lessons/${channel.slug}/${videoId}.json`;
      const serialized = JSON.stringify(lesson);
      fs.writeFileSync(path.join(lessonDirectory, `${videoId}.json`), serialized);
      index.lessons[videoId] = {
        path: relativePath,
        sha256: crypto.createHash('sha256').update(serialized).digest('hex'),
        channelSlug: channel.slug,
        channelId: channel.channelId,
        durationSeconds: lesson.durationSeconds,
        sourceLanguage: lesson.sourceLanguage,
        targetLanguage: lesson.targetLanguage,
        counts: lesson.counts,
      };
      channelCounts.videos += 1;
      channelCounts.paragraphs += lesson.counts.paragraphs;
      channelCounts.sourceWords += lesson.counts.sourceWords;
      channelCounts.targetWords += lesson.counts.targetWords;
    });

    index.channels[channel.slug] = {
      channelId: channel.channelId,
      name: channel.name || '',
      counts: channelCounts,
    };
  });

  fs.writeFileSync(path.join(outputDirectory, 'index.json'), JSON.stringify(index));
  return index;
}

function main(argumentsList) {
  let outputDirectory;
  let channels;
  if (argumentsList[0] === '--catalog') {
    const [, catalogArg, sourceRootArg, outputDirectoryArg] = argumentsList;
    if (!catalogArg || !sourceRootArg || !outputDirectoryArg) {
      throw new Error('Usage: node scripts/build-supported-lessons.js --catalog <catalog.json> <source-root> <output-directory>');
    }
    const catalog = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), catalogArg), 'utf8'));
    const sourceRoot = path.resolve(process.cwd(), sourceRootArg);
    outputDirectory = path.resolve(process.cwd(), outputDirectoryArg);
    channels = (catalog.channels || []).map((channel) => ({
      ...channel,
      sourceDirectory: path.join(sourceRoot, channel.slug),
    }));
  } else {
    const [sourceDirectoryArg, outputDirectoryArg, channelId, ...requestedVideoIds] = argumentsList;
    if (!sourceDirectoryArg || !outputDirectoryArg || !channelId || !requestedVideoIds.length) {
      throw new Error('Usage: node scripts/build-supported-lessons.js <source-directory> <output-directory> <channel-id> <video-id...|--all>');
    }
    const sourceDirectory = path.resolve(process.cwd(), sourceDirectoryArg);
    outputDirectory = path.resolve(process.cwd(), outputDirectoryArg);
    channels = [{
      slug: path.basename(sourceDirectory),
      channelId,
      sourceDirectory,
      videoIds: requestedVideoIds.includes('--all') ? sourceVideoIds(sourceDirectory) : requestedVideoIds,
    }];
  }
  const index = buildSupportedLibrary(outputDirectory, channels);
  console.log(`Built ${Object.keys(index.lessons).length} supported lesson asset(s) across ${Object.keys(index.channels).length} channel(s) in ${outputDirectory}.`);
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error?.message || error);
    process.exitCode = 1;
  }
}

module.exports = { buildSupportedLibrary, compactLesson, englishWordTimeline };
