const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const extensionRoot = path.resolve(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(extensionRoot, 'manifest.json'), 'utf8'));

test('publishes the Shadow DOM stylesheet to YouTube', () => {
  const resources = manifest.web_accessible_resources || [];
  const styleRule = resources.find((rule) => rule.resources?.includes('content.css'));

  assert.ok(styleRule, 'content.css must be web-accessible for the injected interface');
  assert.ok(styleRule.matches.includes('https://www.youtube.com/*'));
  assert.ok(fs.statSync(path.join(extensionRoot, 'content.css')).size > 1000);
});

test('publishes a timing-only Leo channel map without transcript text', () => {
  const resources = manifest.web_accessible_resources || [];
  const mapRule = resources.find((rule) => rule.resources?.includes('channel-maps/leo.json'));
  const mapPath = path.join(extensionRoot, 'channel-maps', 'leo.json');
  const mapText = fs.readFileSync(mapPath, 'utf8');
  const map = JSON.parse(mapText);

  assert.ok(mapRule, 'the timing map must be readable by the injected interface');
  assert.equal(Object.keys(map.videos).length, 44);
  assert.equal(/"(?:french|english|word)"\s*:/.test(mapText), false);
  assert.ok(Object.values(map.videos).every((video) => video.paragraphCount === video.paragraphs.length));
});

test('keeps package and extension versions synchronized', () => {
  const packageJson = JSON.parse(fs.readFileSync(path.join(extensionRoot, 'package.json'), 'utf8'));
  assert.equal(packageJson.version, manifest.version);
});

test('keeps online access optional and limited to the deployment host family', () => {
  assert.deepEqual(manifest.optional_host_permissions, ['https://*.workers.dev/*']);
  assert.equal(manifest.host_permissions, undefined);
});

test('packages every script injected by the extension action', () => {
  const background = fs.readFileSync(path.join(extensionRoot, 'background.js'), 'utf8');
  [
    'config.js',
    'core.js',
    'packages/study-pipeline/index.js',
    'content.js',
  ].forEach((file) => {
    assert.ok(background.includes(`'${file}'`), `${file} must be injected`);
    assert.ok(fs.existsSync(path.join(extensionRoot, file)), `${file} must exist`);
  });
});
