'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const adminSource = fs.readFileSync(path.join(root, 'js', 'admin.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');
const fontsCss = fs.readFileSync(path.join(root, 'css', 'fonts.css'), 'utf8');

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[char]);
}

function createDocsRenderer() {
  const safeUrlStart = adminSource.indexOf('function _docsSafeUrl(value, kind = \'link\') {');
  const markedStart = adminSource.indexOf('function _docsInitMarked() {', safeUrlStart);
  const markedEnd = adminSource.indexOf('function _docsHeadingLabel(', markedStart);
  assert.ok(safeUrlStart >= 0 && markedStart > safeUrlStart && markedEnd > markedStart);

  let renderer;
  const markedMock = {
    setOptions() {},
    use(options) { renderer = options.renderer; }
  };
  const context = {
    URL,
    String,
    escHtml: escapeHtml,
    window: { marked: markedMock },
    marked: markedMock,
    _docsMarkedInit: false
  };
  vm.createContext(context);
  vm.runInContext(adminSource.slice(safeUrlStart, markedEnd), context);
  context._docsInitMarked();
  return { context, renderer };
}

test('ドキュメントのURL許可リストは危険なスキームを拒否する', () => {
  const { context } = createDocsRenderer();
  const safe = context._docsSafeUrl;
  for (const url of [
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'blob:https://example.test/id',
    '//evil.example/path',
    'https:\\\\evil.example/path',
    'java\nscript:alert(1)'
  ]) {
    assert.equal(safe(url, 'link'), '', `${url} を拒否する`);
  }
  assert.equal(safe('https://example.test/manual', 'link'), 'https://example.test/manual');
  assert.equal(safe('/docs/manual.md', 'link'), '/docs/manual.md');
  assert.equal(safe('../manual.md', 'link'), '../manual.md');
  assert.equal(safe('#section-1', 'link'), '#section-1');
  assert.equal(safe('mailto:admin@example.test', 'link'), 'mailto:admin@example.test');
  assert.equal(safe('mailto:admin@example.test', 'image'), '');
});

test('Markdown内の生HTMLは文字列として扱い、危険なリンク・画像を生成しない', () => {
  const { renderer } = createDocsRenderer();
  const rawHtml = '<img src=x onerror=alert(1)>';
  assert.equal(renderer.html({ text: rawHtml }), '&lt;img src=x onerror=alert(1)&gt;');

  const inlineParser = { parseInline(tokens) { return tokens.join(''); } };
  const unsafeLink = renderer.link.call({ parser: inlineParser }, {
    href: 'javascript:alert(1)', tokens: ['開く'], title: null
  });
  assert.equal(unsafeLink, '開く');

  const safeLink = renderer.link.call({ parser: inlineParser }, {
    href: 'https://example.test/help', tokens: ['ヘルプ'], title: 'ヘルプページ'
  });
  assert.match(safeLink, /<a href="https:\/\/example\.test\/help" title="ヘルプページ">ヘルプ<\/a>/);

  const unsafeImage = renderer.image({ href: 'data:image/svg+xml,<svg onload=alert(1)>', text: '画像', title: null });
  assert.equal(unsafeImage, '画像');
  const safeImage = renderer.image({ href: '/assets/help.png', text: 'ヘルプ画像', title: null });
  assert.match(safeImage, /<img src="\/assets\/help\.png" alt="ヘルプ画像" loading="lazy" decoding="async">/);
});

test('パスワード欄は追加時に局所初期化され、document全体の再走査監視はしない', () => {
  const initStart = adminSource.indexOf('async function initAdmin() {');
  const initEnd = adminSource.indexOf("document.addEventListener('DOMContentLoaded', initAdmin)", initStart);
  const initBlock = adminSource.slice(initStart, initEnd);
  assert.match(initBlock, /hardenPasswordInputs\(\)/);
  assert.doesNotMatch(initBlock, /new MutationObserver[\s\S]*?hardenPasswordInputs/);
  assert.equal((adminSource.match(/^\s*hardenPasswordInputs\(overlay\);/gm) || []).length, 2);
});

test('Noto Sans JPの各ウェイトがfonts.cssの参照先に存在する', () => {
  for (const weight of [400, 500, 600, 700, 800, 900]) {
    const asset = path.join(root, 'fonts', `noto-sans-jp-${weight}.woff2`);
    assert.ok(fs.existsSync(asset), `${weight}ウェイトのフォントファイルが存在する`);
    assert.match(fontsCss, new RegExp(`noto-sans-jp-${weight}\\.woff2`));
  }
  assert.match(html, /rel="preload"[^>]+noto-sans-jp-400\.woff2/);
});

test('管理者パネルのファビコン参照先が同梱されている', () => {
  assert.match(html, /rel="icon" href="img\/icon\.svg" type="image\/svg\+xml"/);
  assert.ok(fs.existsSync(path.join(root, 'img', 'icon.svg')));
});


test('モバイル端末で利用者の拡大操作を禁止しない', () => {
  assert.match(html, /name="viewport" content="width=device-width, initial-scale=1\.0, viewport-fit=cover"/);
  assert.doesNotMatch(html, /user-scalable=no|maximum-scale=1(?:\.0)?/);
});
