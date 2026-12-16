'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const uiSource = fs.readFileSync(path.join(__dirname, '..', 'js', 'ui.js'), 'utf8');
const appSource = fs.readFileSync(path.join(__dirname, '..', 'js', 'app.js'), 'utf8');

function extractFunction(name) {
  const start = uiSource.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} が見つかりません`);
  const end = uiSource.indexOf('\n}', start);
  assert.notEqual(end, -1, `${name} の終端が見つかりません`);
  return uiSource.slice(start, end + 2);
}

function extractAppFunction(name) {
  const start = appSource.indexOf(`async function ${name}(`);
  assert.notEqual(start, -1, `${name} が見つかりません`);
  const end = appSource.indexOf('\n}', start);
  assert.notEqual(end, -1, `${name} の終端が見つかりません`);
  return appSource.slice(start, end + 2);
}

function createContext(now, loans = [], loansFreshAt = Date.now()) {
  const elements = new Map();
  const document = {
    getElementById(id) {
      if (!elements.has(id)) {
        elements.set(id, {
          style: {},
          disabled: false,
          classList: { toggle() {} }
        });
      }
      return elements.get(id);
    }
  };
  class FixedDate extends Date {
    constructor(...args) {
      super(...(args.length ? args : [now.getTime()]));
    }
  }
  const context = {
    Date: FixedDate,
    document,
    navigator: { onLine: true },
    _sysSettings: { returnDeadlineHour: 17, returnDeadlineMinute: 0 },
    _connState: { server: true, gas: true, arduino: true },
    store: { loans, loansFreshAt, failures: [] },
    _isLendingSuspensionActive: () => false,
    _getAvailableDeviceCount: () => 2,
    _isFullyConnected: () => true,
    _isAnyConnected: () => true,
    _isGasOnCooldown: () => false,
    _loadCache: () => null,
    _updateActionCards() {},
    _setSystemStatusOverlay(id, active) {
      const notice = context.document.getElementById(id);
      notice.style.display = active ? 'flex' : 'none';
      context._syncSystemStatusBackground();
    },
    _syncSystemStatusBackground() {},
    escHtml: value => String(value),
    ALL_DEVICES: Array.from({ length: 12 }, (_, i) => `D${i + 1}`)
  };
  const updateBanner = uiSource.slice(
    uiSource.indexOf('function updateStatusBanner() {'),
    uiSource.indexOf('\nfunction _updateActionCards()', uiSource.indexOf('function updateStatusBanner() {'))
  );
  vm.runInNewContext([
    extractFunction('_getDailyCheckoutCutoffMessage'),
    extractFunction('_fmtTime'),
    extractFunction('_updateDailyCheckoutNotice'),
    extractFunction('_updateActionCards'),
    extractFunction('_setActionCardBadge'),
    updateBanner,
    'globalThis.updateNotice = _updateDailyCheckoutNotice;',
    'globalThis.updateCards = _updateActionCards;',
    'globalThis.updateBanner = updateStatusBanner;'
  ].join('\n\n'), context);
  return { context, elements };
}

test('締切時に貸出を止め、返却操作は引き続き利用できる', () => {
  const { context, elements } = createContext(new Date(2025, 8, 1, 17, 0));
  context.updateCards();

  assert.equal(elements.get('action-checkout').disabled, true);
  assert.equal(elements.get('action-return').disabled, false);
  assert.equal(elements.get('suspended-badge').textContent, '本日の貸出終了');
});

test('テストモードでは締め切り後も貸出・返却画面を利用できる', () => {
  const { context, elements } = createContext(new Date(2025, 8, 1, 18, 0));
  context._sysSettings.testMode = true;
  context.navigator.onLine = false;
  context._connState.gas = false;
  context.updateCards();
  context.updateNotice(new Date(2025, 8, 1, 18, 0));

  assert.equal(elements.get('action-checkout').disabled, false);
  assert.equal(elements.get('action-return').disabled, false);
  assert.equal(elements.get('daily-checkout-closed').style.display, 'none');
});

test('締切後に貸出中端末がある場合、状態欄は貸出終了と返却継続を明示する', () => {
  const loansFreshAt = Date.now();
  const { context, elements } = createContext(new Date(2025, 8, 1, 17, 0), [{ id: 'loan' }], loansFreshAt);
  context.updateBanner();

  assert.match(elements.get('status-text').innerHTML, /本日の貸出受付は終了しました/);
  assert.match(elements.get('status-text').innerHTML, /貸出中 1 \/ 12 台/);
  assert.match(elements.get('status-text').innerHTML, /返却は通常どおり利用できます/);
});

test('貸出開始時は締切案内を出し、貸出画面へ遷移しない', async () => {
  const alerts = [];
  const context = {
    _processing: false,
    _connState: { arduino: true },
    _sysSettings: { maintenanceMode: false },
    vibrate() {},
    _isFullyConnected: () => true,
    _isLendingSuspensionActive: () => false,
    _getDailyCheckoutCutoffMessage: () => '本日の貸出受付時間は終了しました。',
    showCustomAlert: (title, message) => alerts.push({ title, message }),
    _getAvailableDeviceCount: () => 1,
    showLoading() { throw new Error('締切後に貸出画面へ進みました'); }
  };
  vm.runInNewContext(`${extractAppFunction('goToCheckout')}\nglobalThis.startCheckout = goToCheckout;`, context);
  await context.startCheckout();

  assert.equal(alerts.length, 1);
  assert.match(alerts[0].message, /返却は通常どおり/);
});

test('終了案内は締切後かつ最新の貸出情報で貸出中端末がない場合だけ表示する', () => {
  const now = new Date();
  let state = createContext(new Date(2025, 8, 1, 17, 0), [], now.getTime());
  state.context.updateNotice(new Date(2025, 8, 1, 17, 0));
  assert.equal(state.elements.get('daily-checkout-closed').style.display, 'flex');

  state = createContext(new Date(2025, 8, 1, 17, 0), [{ id: 'loan' }], now.getTime());
  state.context.updateNotice(new Date(2025, 8, 1, 17, 0));
  assert.equal(state.elements.get('daily-checkout-closed').style.display, 'none');

  state = createContext(new Date(2025, 8, 1, 17, 0), [], now.getTime() - 60000);
  state.context.updateNotice(new Date(2025, 8, 1, 17, 0));
  assert.equal(state.elements.get('daily-checkout-closed').style.display, 'none');

  state = createContext(new Date(2025, 8, 2, 0, 0), [], now.getTime());
  state.context.updateNotice(new Date(2025, 8, 2, 0, 0));
  assert.equal(state.elements.get('daily-checkout-closed').style.display, 'none');
});

test('終了案内は全画面を覆い、再開時期を「翌日」と表示する', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'css', 'pages.css'), 'utf8');
  assert.match(html, /id="daily-checkout-closed"[\s\S]*?本日の貸出・返却は終了しました[\s\S]*?新しい貸し出しは翌日から再開します/);
  assert.match(html, /<\/main>\s*<\/div>\s*<div class="daily-checkout-closed"/);
  assert.match(css, /\.daily-checkout-closed\s*\{[^}]*position:\s*fixed;[^}]*inset:\s*0;[^}]*width:\s*100vw;[^}]*height:\s*100vh;[^}]*height:\s*100dvh;/);
  assert.match(css, /\.daily-checkout-closed\s*\{[^}]*background:\s*transparent;/);
  assert.match(css, /\.daily-checkout-closed\s*\{[^}]*z-index:\s*99998;/);
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'js', 'ui.js'), 'utf8'),
    /const priority = \['arduino-down-overlay', 'maintenance-overlay', 'lending-suspended-overlay', 'daily-checkout-closed'\]/);
});

test('キオスクのテストモード表示バーを表示せず、デザイン領域の高さを変えない', () => {
  const root = path.join(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const styles = fs.readFileSync(path.join(root, 'css', 'pages.css'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'js', 'app.js'), 'utf8');
  assert.doesNotMatch(html, /test-mode-banner/);
  assert.doesNotMatch(styles, /\.test-mode-banner/);
  assert.doesNotMatch(app, /test-mode-banner/);
});
