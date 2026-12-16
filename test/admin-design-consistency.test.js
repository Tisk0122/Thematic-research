'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');
const cssDir = path.join(root, 'css');
const tokens = fs.readFileSync(path.join(cssDir, 'tokens.css'), 'utf8');
const fonts = fs.readFileSync(path.join(cssDir, 'fonts.css'), 'utf8');
const design = fs.readFileSync(path.join(cssDir, 'admin-design-system.css'), 'utf8');
const logs = fs.readFileSync(path.join(cssDir, 'admin-logs.css'), 'utf8');
const components = fs.readFileSync(path.join(cssDir, 'admin-components.css'), 'utf8');
const docs = fs.readFileSync(path.join(cssDir, 'admin-docs.css'), 'utf8');
const analytics = fs.readFileSync(path.join(cssDir, 'admin-analytics.css'), 'utf8');

const tokenNames = new Set([
  ...[...tokens.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map(([, name]) => name),
  ...[...fonts.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map(([, name]) => name)
]);

function linkedCss() {
  return [...html.matchAll(/<link[^>]+href="(css\/[^\"]+\.css)"/g)].map(([, href]) => href);
}

test('HTMLが参照する全CSSファイルがZIP内に存在する', () => {
  const missing = linkedCss().filter(href => !fs.existsSync(path.join(root, href)));
  assert.deepEqual(missing, []);
  assert.ok(linkedCss().includes('css/tokens.css'));
  assert.ok(linkedCss().includes('css/fonts.css'));
  assert.ok(linkedCss().includes('css/admin-design-system.css'));
});

test('ダーク・ライト両テーマの共通カラートークンを定義する', () => {
  assert.match(tokens, /:root,\s*:root\[data-theme="dark"\]/);
  assert.match(tokens, /:root\[data-theme="light"\]/);
  for (const token of [
    '--bg', '--bg-elevated', '--surface', '--surface-sunken', '--surface-hover',
    '--text', '--text-sub', '--text-dim', '--border', '--border-strong',
    '--focus', '--focus-dim', '--text-on-solid', '--ok', '--ok-strong', '--ok-dim', '--ok-border',
    '--warn', '--warn-strong', '--warn-dim', '--warn-border', '--danger',
    '--danger-strong', '--danger-dim', '--danger-border', '--inuse-strong',
    '--inuse-dim', '--inuse-border', '--overdue-solid', '--sidebar-w',
    '--r-sm', '--r-md', '--r-lg', '--r-full', '--shadow-sm', '--shadow-md', '--shadow-lg'
  ]) assert.ok(tokenNames.has(token), `missing token: ${token}`);
});

test('フォントはローカル優先で共通化され、外部Webフォントへ依存しない', () => {
  assert.match(fonts, /--font-text:\s*var\(--font-sans\)/);
  assert.match(fonts, /--font-mono:/);
  assert.doesNotMatch(fonts, /@import|https?:\/\//i);
  assert.match(html, /href="css\/fonts\.css"/);
});

test('共通UIレイヤーが全画面CSSの後から読み込まれる', () => {
  assert.ok(html.indexOf('css/admin-design-system.css') > html.indexOf('css/admin-login.css'));
  assert.match(design, /prefers-reduced-motion/);
  assert.match(design, /forced-colors/);
  assert.match(design, /\.btn/);
  assert.match(design, /\.input/);
  assert.match(design, /\.table-wrap/);
});

test('端末・画面にかかわらずログとコードの色は名前付きトークンで管理する', () => {
  assert.match(tokens, /--terminal-bg:/);
  assert.match(tokens, /--terminal-error:/);
  assert.match(logs, /background:\s*var\(--terminal-bg\)/);
  assert.match(logs, /color:\s*var\(--terminal-error\)/);
  assert.match(docs, /\.docs-code\s*\{[\s\S]*?background:\s*var\(--terminal-bg\)/);
  assert.match(docs, /\.docs-code pre code\s*\{[\s\S]*?color:\s*var\(--terminal-text\)/);
  assert.match(analytics, /\.analytics-diagnostics-summary\s*\{/);
  assert.doesNotMatch(logs, /#[0-9a-fA-F]{3,8}/);
});

test('共通スタイルのインライン指定を削減し、列幅をクラス管理する', () => {
  const inlineCount = [...html.matchAll(/\sstyle\s*=/gi)].length;
  assert.ok(inlineCount < 231, `expected fewer than 231 inline styles, got ${inlineCount}`);
  assert.doesNotMatch(html, /<col\b[^>]*\sstyle=/i);
  assert.match(html, /<col class="col-w-\d+">/);
  assert.match(design, /\.col-w-22\s*\{\s*width:\s*22%/);
});

 test('全てのCSSカスタムプロパティ参照が共通トークンまたは動的プロパティとして定義される', () => {
  const allCss = fs.readdirSync(cssDir).filter(name => name.endsWith('.css')).map(name => fs.readFileSync(path.join(cssDir, name), 'utf8')).join('\n');
  const definedNames = new Set([...allCss.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map(([, name]) => name));
  const refs = new Set([...allCss.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)].map(([, name]) => name));
  const runtime = new Set(['--analytics-day-count', '--bar-height']);
  const missing = [...refs].filter(name => !definedNames.has(name) && !runtime.has(name));
  assert.deepEqual(missing, []);
});

test('15個の管理画面ビューを維持し、それぞれ固有のビューIDを持つ', () => {
  const viewIds = [...html.matchAll(/<section\b[^>]*class="[^"]*\bview\b[^"]*"[^>]*id="(view-[^"]+)"/g)].map(([, id]) => id);
  assert.equal(viewIds.length, 15);
  assert.equal(new Set(viewIds).size, 15);
});

test('移行した共通ユーティリティクラスは全て共通CSSに定義されている', () => {
  const utilityClasses = new Set([...html.matchAll(/class="([^"]*)"/g)]
    .flatMap(([, classes]) => classes.split(/\s+/))
    .filter(name => name.startsWith('u-') || name.startsWith('col-w-')));
  const missing = [...utilityClasses].filter(name => !new RegExp(`\\.${name.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')}\\b`).test(design));
  assert.deepEqual(missing, []);
});
