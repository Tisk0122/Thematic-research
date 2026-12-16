'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { parseGasUrl, resolveGasUrlSetting } = require('../lib/gas-url');

test('空/未設定の値自体はURLとして受理しない', () => {
  // ファイル・環境変数からの既定値解決は parseGasUrl の外側で行う。
  for (const value of ['', '   ']) {
    const result = parseGasUrl(value);
    assert.equal(result.url, '');
    assert.match(result.error, /GAS_URL/);
  }
});

test('起動時は環境変数とconfig.envからのみGAS_URLを解決する', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dls-gas-url-'));
  const config = path.join(directory, 'config.env');
  const example = path.join(directory, 'config.env.example');
  const configUrl = 'https://script.google.com/macros/s/site-deployment/exec';

  try {
    fs.writeFileSync(example, `GAS_URL=https://script.google.com/macros/s/example-deployment/exec\r\n`);
    assert.equal(resolveGasUrlSetting('', directory), '');

    fs.writeFileSync(config, `\uFEFF  export GAS_URL = "${configUrl}" \r\n`);
    assert.equal(
      resolveGasUrlSetting('', directory),
      configUrl
    );
    assert.equal(
      resolveGasUrlSetting('https://script.google.com/macros/s/process-deployment/exec', directory),
      'https://script.google.com/macros/s/process-deployment/exec'
    );

    fs.writeFileSync(config, 'GAS_URL=\n');
    assert.equal(resolveGasUrlSetting('', directory), '');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('config.env の値は行末コメントを無視して解釈する', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dls-gas-url-comments-'));
  try {
    fs.writeFileSync(path.join(directory, 'config.env'), 'GAS_URL = "https://script.google.com/macros/s/commented/exec" # 例\n');
    assert.equal(resolveGasUrlSetting('', directory), 'https://script.google.com/macros/s/commented/exec');
    assert.equal(parseGasUrl(resolveGasUrlSetting('', directory)).error, '');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('既定のGAS URLは設定例から読み込まれ、実行コードにハードコードされていないこと', () => {
  const root = path.join(__dirname, '..');
  const example = fs.readFileSync(path.join(root, 'config.env.example'), 'utf8');
  const match = /^GAS_URL=(.+)$/m.exec(example);
  assert.ok(match, 'config.env.example に既定のGAS_URLが設定されていません');
  assert.equal(parseGasUrl(match[1]).error, '', '既定のGAS_URLが有効なウェブアプリURLではありません');

  const targets = ['lib/gas-url.js', 'server.js', 'scripts/install.sh'];
  for (const rel of targets) {
    const content = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.ok(
      !/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]{20,}\/exec/.test(content),
      `${rel} に本番GAS URLが残っています`
    );
  }
});

test('a valid Apps Script web app URL is accepted', () => {
  const result = parseGasUrl('https://script.google.com/macros/s/deployment-id/exec');
  assert.equal(result.error, '');
  assert.equal(result.url, 'https://script.google.com/macros/s/deployment-id/exec');
});

test('invalid GAS URLs are reported without throwing', () => {
  for (const value of [
    'not a url',
    'http://script.google.com/macros/s/id/exec',
    'https://example.com/macros/s/id/exec',
    'https://script.google.com/'
  ]) {
    const result = parseGasUrl(value);
    assert.equal(result.url, '');
    assert.match(result.error, /GAS_URL/);
  }
});
