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

test('publishes checksum-indexed full supported lessons separately from the timing-only fallback', () => {
  const resources = manifest.web_accessible_resources || [];
  const lessonRule = resources.find((rule) => (
    rule.resources?.includes('supported-lessons/index.json')
    && rule.resources?.includes('supported-lessons/*/*.json')
  ));
  const index = JSON.parse(fs.readFileSync(
    path.join(extensionRoot, 'supported-lessons', 'index.json'),
    'utf8',
  ));

  assert.ok(lessonRule, 'supported lesson assets must be readable by the injected interface');
  assert.ok(index.lessons.QwWgrYHv53A);
  assert.equal(index.lessons.QwWgrYHv53A.counts.paragraphs, 26);
  assert.equal(Object.keys(index.lessons).length, 189);
  assert.deepEqual(Object.keys(index.channels).sort(), ['adeline', 'gaspard', 'leo', 'yourbestfrench']);
});

test('keeps package and extension versions synchronized', () => {
  const packageJson = JSON.parse(fs.readFileSync(path.join(extensionRoot, 'package.json'), 'utf8'));
  assert.equal(packageJson.version, manifest.version);
});

test('packages the Écouter exclamation mark in inactive and active toolbar states', () => {
  const background = fs.readFileSync(path.join(extensionRoot, 'background.js'), 'utf8');
  const content = fs.readFileSync(path.join(extensionRoot, 'content.js'), 'utf8');

  [16, 32, 48, 128].forEach((size) => {
    const inactivePath = `icons/icon-inactive-${size}.png`;
    const activePath = `icons/icon-active-${size}.png`;
    assert.equal(manifest.icons[String(size)], inactivePath);
    assert.equal(manifest.action.default_icon[String(size)], inactivePath);
    [inactivePath, activePath].forEach((relativePath) => {
      const image = fs.readFileSync(path.join(extensionRoot, relativePath));
      assert.equal(image.readUInt32BE(16), size, `${relativePath} width`);
      assert.equal(image.readUInt32BE(20), size, `${relativePath} height`);
    });
    assert.ok(background.includes(`'${activePath}'`), `${activePath} must be selectable`);
  });

  assert.match(background, /chrome\.action\.setIcon/);
  assert.match(background, /Close Écouter study mode/);
  assert.match(content, /this\.notifyExtensionState\(true\)/);
  assert.match(content, /this\.notifyExtensionState\(false\)/);
});

test('keeps online access optional and grants only the configured origin at runtime', () => {
  assert.ok(manifest.optional_host_permissions.includes('https://*/*'));
  assert.ok(manifest.optional_host_permissions.includes('http://localhost/*'));
  assert.equal(manifest.host_permissions, undefined);
  const background = fs.readFileSync(path.join(extensionRoot, 'background.js'), 'utf8');
  const options = fs.readFileSync(path.join(extensionRoot, 'options.js'), 'utf8');
  assert.equal(manifest.options_ui.page, 'options.html');
  assert.match(options, /chrome\.permissions\.request\(\{ origins: \[origin\] \}\)/);
  assert.match(options, /ecouterCloudAudioConsentV1/);
  assert.match(options, /chrome\.permissions\.remove/);
  assert.doesNotMatch(background, /chrome\.permissions\.request/);
  assert.match(background, /endpoint\.origin !== base\.origin/);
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
