#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const [sourceDirectory, outputFile, channelId = ''] = process.argv.slice(2);
if (!sourceDirectory || !outputFile) {
  throw new Error('Usage: node scripts/build-channel-map.js <lesson-json-directory> <output-json> [channel-id]');
}

const round = (value) => Math.round(Number(value) * 1000) / 1000;
const videos = {};

for (const fileName of fs.readdirSync(sourceDirectory).filter((name) => name.endsWith('.json')).sort()) {
  const lesson = JSON.parse(fs.readFileSync(path.join(sourceDirectory, fileName), 'utf8'));
  const videoId = String(lesson.video?.id || path.basename(fileName, '.json'));
  const paragraphs = (lesson.segments || []).map((segment) => ({
    start: round(segment.start),
    end: round(segment.end),
    words: (segment.words || []).map((word) => [round(word.start), round(word.end)]),
  }));
  if (!videoId || !paragraphs.length || paragraphs.some((paragraph) => !paragraph.words.length)) continue;
  videos[videoId] = {
    paragraphCount: paragraphs.length,
    wordCount: paragraphs.reduce((total, paragraph) => total + paragraph.words.length, 0),
    paragraphs,
  };
}

const payload = {
  schemaVersion: 1,
  channelId,
  description: 'Paragraph boundaries and word timing pairs only; no transcript or translation text.',
  videos,
};

fs.mkdirSync(path.dirname(outputFile), { recursive: true });
fs.writeFileSync(outputFile, `${JSON.stringify(payload)}\n`);
console.log(`Wrote timing maps for ${Object.keys(videos).length} videos to ${outputFile}`);
