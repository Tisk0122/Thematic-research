'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const adminHtml = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');
const commonSource = fs.readFileSync(path.join(root, 'js', 'admin-ui-common.js'), 'utf8');
const cspBindings = fs.readFileSync(path.join(root, 'js', 'csp-bindings.js'), 'utf8');
const tokens = fs.readFileSync(path.join(root, 'css', 'tokens.css'), 'utf8');
const adminBaseCss = fs.readFileSync(path.join(root, 'css', 'admin-base.css'), 'utf8');
const adminComponentsCss = fs.readFileSync(path.join(root, 'css', 'admin-components.css'), 'utf8');
const adminAnalyticsCss = fs.readFileSync(path.join(root, 'css', 'admin-analytics.css'), 'utf8');
const allAdminComponentCss = adminComponentsCss + '\n' + adminAnalyticsCss;
const adminSelectCss = fs.readFileSync(path.join(root, 'css', 'admin-select.css'), 'utf8');
const remoteSettingsCss = fs.readFileSync(path.join(root, 'css', 'admin-remote-settings.css'), 'utf8');

function luminance(color) {
  const channels = color.slice(1).match(/.{2}/g).map(channel => parseInt(channel, 16) / 255);
  const [red, green, blue] = channels.map(value =>
    value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  );
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrastRatio(foreground, background) {
  const values = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return (values[0] + 0.05) / (values[1] + 0.05);
}

function createStyle(value, priority = '') {
  return {
    value,
    priority,
    getPropertyValue(name) {
      return name === 'font-size' ? this.value : '';
    },
    getPropertyPriority(name) {
      return name === 'font-size' ? this.priority : '';
    },
    setProperty(name, nextValue, nextPriority = '') {
      if (name === 'font-size') {
        this.value = nextValue;
        this.priority = nextPriority;
      }
    }
  };
}

test('文字サイズを全画面共通のナビゲーションで5%単位に調整できる', () => {
  assert.match(adminHtml, /<label class="topbar-text-size-control" for="admin-text-size">/);
  assert.match(adminHtml, /id="admin-text-size" type="range" min="100" max="160" step="5" value="100"/);
  assert.match(adminHtml, /id="admin-text-size-value"[^>]*>100%<\/output>/);
  assert.match(cspBindings, /id: "static-193", event: "input", handler: function\(event\) \{ setAdminTextSize\(this\.value\) \}/);
});

test('補助テキストのコントラストは標準的な画面背景で4.5:1以上', () => {
  const dimColors = [...tokens.matchAll(/--text-dim:\s*(#[0-9a-f]{6})/gi)].map(match => match[1]);
  assert.equal(dimColors.length, 2);
  assert.ok(contrastRatio(dimColors[0], '#1c202b') >= 4.5);
  assert.ok(contrastRatio(dimColors[1], '#ffffff') >= 4.5);
});

test('塗りつぶし状態色の文字はダーク・ライト両テーマで4.5:1以上', () => {
  const tokenValues = name => [...tokens.matchAll(new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, 'gi'))]
    .map(match => match[1]);
  const pairs = [
    ['warn', 'text-on-warn'],
    ['danger', 'text-on-danger'],
    ['overdue-solid', 'text-on-overdue']
  ];
  for (const [backgroundName, foregroundName] of pairs) {
    const backgrounds = tokenValues(backgroundName);
    const foregrounds = tokenValues(foregroundName);
    assert.equal(backgrounds.length, 2, `${backgroundName} に両テーマの色があること`);
    assert.equal(foregrounds.length, 2, `${foregroundName} に両テーマの文字色があること`);
    for (let theme = 0; theme < 2; theme += 1) {
      assert.ok(
        contrastRatio(foregrounds[theme], backgrounds[theme]) >= 4.5,
        `${foregroundName} と ${backgroundName} のコントラストが4.5:1以上であること`
      );
    }
  }
  assert.match(adminComponentsCss, /\.btn-warn-solid\s*\{[^}]*color:\s*var\(--text-on-warn\)/s);
  assert.match(adminComponentsCss, /\.chip-overdue\s*\{[^}]*color:\s*var\(--text-on-overdue\)/s);
});

test('文字サイズ切替はCSS・インライン文字を拡大し、標準に戻すと元へ戻る', () => {
  const start = commonSource.indexOf("const ADMIN_TEXT_SIZE_KEY = 'admin-text-size';");
  const end = commonSource.indexOf('\n/* ---------------- トースト ---------------- */', start);
  assert.ok(start !== -1 && end > start);

  const stylesheetDeclaration = createStyle('14px', 'important');
  const textSizeControlDeclaration = createStyle('13.5px');
  const inlineDeclaration = createStyle('12px');
  class MockElement {
    constructor(style) {
      this.style = style;
      this.dataset = {};
    }
    hasAttribute(name) {
      return name === 'style' && Boolean(this.style.getPropertyValue('font-size'));
    }
    querySelectorAll() {
      return [inlineElement];
    }
  }
  const inlineElement = new MockElement(inlineDeclaration);
  const control = { value: '100', setAttribute(name, value) { this[name] = value; } };
  const output = { textContent: '' };
  const stored = new Map();
  const rootElement = new MockElement(createStyle(''));
  rootElement.querySelectorAll = () => [inlineElement];
  const context = {
    CSS: { supports: () => true },
    Element: MockElement,
    document: {
      documentElement: rootElement,
      styleSheets: [{
        cssRules: [
          { selectorText: '.page-head h1', style: stylesheetDeclaration },
          { selectorText: '.topbar-text-size-control', style: textSizeControlDeclaration }
        ]
      }],
      getElementById: id => id === 'admin-text-size'
        ? control
        : id === 'admin-text-size-value' ? output : null
    },
    localStorage: {
      setItem: (key, value) => stored.set(key, value)
    },
    console: { warn() {} }
  };
  vm.createContext(context);
  vm.runInContext(
    `${commonSource.slice(start, end)}\nglobalThis.setSize = setAdminTextSize;`,
    context
  );

  context.setSize('108');
  assert.equal(stylesheetDeclaration.value, 'calc((14px) * 1.1)');
  assert.equal(stylesheetDeclaration.priority, 'important');
  assert.equal(textSizeControlDeclaration.value, '13.5px');
  assert.equal(inlineDeclaration.value, 'calc((12px) * 1.1)');
  assert.equal(rootElement.dataset.adminTextSizeExpanded, 'true');
  assert.equal(control.value, '110');
  assert.equal(control['aria-valuetext'], '110%');
  assert.equal(output.textContent, '110%');
  assert.equal(stored.get('admin-text-size'), '110');

  context.setSize('160');
  assert.equal(stylesheetDeclaration.value, 'calc((14px) * 1.6)');
  context.setSize('100');
  assert.equal(stylesheetDeclaration.value, '14px');
  assert.equal(textSizeControlDeclaration.value, '13.5px');
  assert.equal(inlineDeclaration.value, '12px');
  assert.equal(rootElement.dataset.adminTextSizeExpanded, 'false');
  assert.equal(stored.get('admin-text-size'), '100');
});

test('拡大時は固定高と省略を解除して内容を折り返す', () => {
  assert.match(allAdminComponentCss, /\.tile-note\s*\{[^}]*height:\s*auto;[^}]*overflow:\s*visible;[^}]*white-space:\s*normal;/s,
    '標準サイズでもタイルの補助テキストを切らずに折り返す');
  assert.match(allAdminComponentCss, /\.card-head \.card-title,\s*\.card-head \.card-sub\s*\{[^}]*white-space:\s*normal;/s,
    'カード見出しの説明を文字サイズにかかわらず省略しない');
  assert.match(allAdminComponentCss, /\.bar-chart-detail\s*\{[^}]*line-height:\s*1\.5;/s,
    'グラフ説明の行高を文字サイズに追従させる');
  assert.ok(allAdminComponentCss.includes('html[data-admin-text-size-expanded="true"] .stats-trend-grid {') &&
    allAdminComponentCss.includes('grid-template-columns: minmax(0, 1fr);'),
  '拡大時は統計グラフを縦に並べ、ラベルの幅を確保する');
  assert.match(allAdminComponentCss, /@media \(max-width: 1100px\) \{\s*\.stats-trend-grid \{ grid-template-columns: minmax\(0, 1fr\); \}/,
    '狭い画面では標準サイズでも統計グラフを縦に並べる');
  assert.ok(adminBaseCss.includes('html[data-admin-text-size-expanded="true"] .topbar {') &&
    adminBaseCss.includes('flex-wrap: wrap;'),
  'トップバーを必要に応じて複数行にする');
  assert.ok(adminBaseCss.includes('html[data-admin-text-size-expanded="true"] .topbar-text-size-control {') &&
    adminBaseCss.includes('flex-wrap: nowrap;') &&
    adminBaseCss.includes('flex: 0 0 200px;') &&
    adminBaseCss.includes('align-self: flex-start;') &&
    adminBaseCss.includes('margin-top: 0;') &&
    adminBaseCss.includes('html[data-admin-text-size-expanded="true"] .sidebar {') &&
    adminBaseCss.includes('width: max-content;') &&
    adminBaseCss.includes('transition: padding var(--dur-med) var(--ease);') &&
    adminBaseCss.includes('html[data-admin-text-size-expanded="true"] .nav-label {') &&
    adminBaseCss.includes('white-space: nowrap;'),
  '文字サイズ操作部は固定し、ナビゲーションはラベル幅に合わせて広げる');
  assert.ok(allAdminComponentCss.includes('html[data-admin-text-size-expanded="true"] .btn {') &&
    allAdminComponentCss.includes('html[data-admin-text-size-expanded="true"] .card-head .card-title,') &&
    allAdminComponentCss.includes('html[data-admin-text-size-expanded="true"] .audit-row-detail-short {'),
  'ボタン・カード見出し・操作ログの省略表示を解除する');
  assert.ok(adminSelectCss.includes('html[data-admin-text-size-expanded="true"] .cs-trigger-label,'),
    'カスタム選択肢を拡大時に折り返す');
  assert.ok(remoteSettingsCss.includes('html[data-admin-text-size-expanded="true"] .rs-diff-header {') &&
    remoteSettingsCss.includes('html[data-admin-text-size-expanded="true"] .rs-option-grid {'),
  'リモート設定の比較と選択肢を拡大時に再配置する');
});
