'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const styles = fs.readFileSync(path.join(root, 'css', 'maintenance.css'), 'utf8');
const backgroundStyles = fs.readFileSync(path.join(root, 'css', 'kiosk-background.css'), 'utf8');
const cspBindings = fs.readFileSync(path.join(root, 'js', 'csp-bindings.js'), 'utf8');
const uiSource = fs.readFileSync(path.join(root, 'js', 'ui.js'), 'utf8');
const appSource = fs.readFileSync(path.join(root, 'js', 'app.js'), 'utf8');

test('利用停止画面はLucideアイコンと共通の1366px向けカードレイアウトを持つ', () => {
  for (const [screen, icon] of [
    ['maintenance-overlay', 'lucide-wrench'],
    ['lending-suspended-overlay', 'lucide-calendar-days'],
    ['arduino-down-overlay', 'lucide-power-off'],
  ]) {
    const start = html.indexOf(`id="${screen}"`);
    const end = html.indexOf('</div>', start);
    assert.notEqual(start, -1, `${screen} が必要`);
    assert.ok(html.slice(start, start + 3500).includes(icon), `${screen} に ${icon} が必要`);
  }
  assert.match(styles, /\.system-status-card\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1\.12fr\)\s+minmax\(330px,\s*\.88fr\)/s);
  assert.match(styles, /\.system-status-overlay\s*\{[^}]*line-break:\s*strict;[^}]*word-break:\s*normal;/s);
  assert.match(styles, /\.system-status-title\s*\{[^}]*text-wrap:\s*pretty/);
  assert.match(styles, /\.system-status-message\s*\{[^}]*text-wrap:\s*pretty/);
  assert.match(styles, /@media \(max-width: 760px\)/);
  assert.match(styles, /\.system-status-overlay\s*\{[^}]*position:\s*fixed;[^}]*inset:\s*0;[^}]*background:\s*transparent;/s);
  assert.match(backgroundStyles, /body\[data-page="kiosk"\] \.kiosk-background\s*\{[^}]*position:\s*fixed;/s);
  assert.match(backgroundStyles, /body\[data-page="kiosk"\]\.has-system-status-overlay \.kiosk-background\s*\{\s*z-index:\s*99997;/);
});

test('停止画面は優先順位に従って一つだけ表示し、上位画面を閉じると次の画面を表示する', () => {
  const ids = ['arduino-down-overlay', 'maintenance-overlay', 'lending-suspended-overlay', 'daily-checkout-closed'];
  const elements = new Map(ids.map(id => [id, { dataset: {}, style: { display: 'none' } }]));
  const bodyClasses = new Set();
  const document = {
    body: {
      classList: {
        toggle(name, enabled) {
          if (enabled) bodyClasses.add(name);
          else bodyClasses.delete(name);
        }
      }
    },
    getElementById: id => elements.get(id) || null
  };
  const start = uiSource.indexOf('function _setSystemStatusOverlay(');
  const end = uiSource.indexOf('\nfunction _isAnyConnected()', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const context = {
    document,
    _sysSettings: { testMode: false },
    _testModeScenario: { scenario: 'none' },
    _testScenarioStatusOverlays: { maintenance: 'maintenance-overlay' }
  };
  vm.createContext(context);
  vm.runInContext(
    `${uiSource.slice(start, end)}\nglobalThis.setStatus = _setSystemStatusOverlay;`,
    context
  );
  const visible = () => ids.filter(id => elements.get(id).style.display === 'flex');

  context.setStatus('daily-checkout-closed', true);
  assert.deepEqual(visible(), ['daily-checkout-closed']);
  context.setStatus('lending-suspended-overlay', true);
  assert.deepEqual(visible(), ['lending-suspended-overlay']);
  context.setStatus('maintenance-overlay', true);
  assert.deepEqual(visible(), ['maintenance-overlay']);
  context.setStatus('arduino-down-overlay', true);
  assert.deepEqual(visible(), ['arduino-down-overlay']);
  context.setStatus('arduino-down-overlay', false);
  assert.deepEqual(visible(), ['maintenance-overlay']);
  context.setStatus('maintenance-overlay', false);
  assert.deepEqual(visible(), ['lending-suspended-overlay']);
  context.setStatus('lending-suspended-overlay', false);
  assert.deepEqual(visible(), ['daily-checkout-closed']);
  assert.equal(bodyClasses.has('has-system-status-overlay'), true);
  context.setStatus('daily-checkout-closed', false);
  assert.deepEqual(visible(), []);
  assert.equal(bodyClasses.has('has-system-status-overlay'), false);

  context._sysSettings.testMode = true;
  context._testModeScenario = { scenario: 'maintenance' };
  context.setStatus('maintenance-overlay', false);
  assert.deepEqual(visible(), ['maintenance-overlay']);
  context._sysSettings.testMode = false;
  context.setStatus('maintenance-overlay', false);
  assert.deepEqual(visible(), []);
});

test('貸出休止画面は返却可能と明示し、Arduino切断画面は両方停止と案内する', () => {
  const suspension = html.slice(html.indexOf('id="lending-suspended-overlay"'), html.indexOf('id="arduino-down-overlay"'));
  const offline = html.slice(html.indexOf('id="arduino-down-overlay"'), html.indexOf('id="custom-dialog"'));
  assert.match(suspension, /返却はいつもどおり/);
  assert.match(suspension, /data-csp-click-id="static-2" disabled/);
  assert.match(cspBindings, /id: "static-2", event: "click", handler: function\(event\) \{ goToReturn\(\) \}/);
  assert.match(suspension, /id="lending-suspended-return-panel"/);
  assert.match(suspension, /id="lending-suspended-note"/);
  assert.match(styles, /\.lending-suspended-overlay\.no-returnable-loans \.system-status-card\s*\{[^}]*width:\s*min\(100%,\s*760px\)/s);
  assert.match(styles, /\.lending-suspended-overlay\.no-returnable-loans \.system-status-side\s*\{\s*display:\s*none/);
  assert.match(styles, /\.lending-suspended-return-btn:disabled\s*\{/);
  assert.match(appSource, /no-returnable-loans/);
  assert.match(offline, /貸出・返却を一時停止/);
  assert.match(offline, /自動で再確認/);
  assert.doesNotMatch(`${suspension}${offline}`, /<br\s*\/?>/);
  assert.match(styles, /\.system-status-line\s*\{\s*display:\s*block/);
  assert.match(suspension, /<span class="system-status-line">貸出は一時休止しています。<\/span>/);
  assert.match(suspension, /<span class="system-status-line">お持ちの端末の返却は通常どおり利用できます。<\/span>/);
  assert.match(offline, /<span class="system-status-line">Arduino（施錠装置）との通信が切れています。<\/span>/);
  assert.match(appSource, /function _setSystemStatusMessageLines\(/);
  assert.match(appSource, /'現在、システムの保守点検を行っております。'/);
});
