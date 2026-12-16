'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const uiSource = fs.readFileSync(path.join(__dirname, '..', 'js', 'ui.js'), 'utf8');
const appSource = fs.readFileSync(path.join(__dirname, '..', 'js', 'app.js'), 'utf8');

function createScenarioContext(testMode = true) {
  const overlayIds = [
    'arduino-down-overlay',
    'maintenance-overlay',
    'lending-suspended-overlay',
    'daily-checkout-closed'
  ];
  const elements = new Map(overlayIds.map(id => [
    id,
    { dataset: {}, style: { display: 'none' } }
  ]));
  const pages = ['page-top', 'page-checkout', 'page-return-done'].map(id => ({
    id,
    inert: false,
    dataset: {}
  }));
  const bodyClasses = new Set();
  const navigations = [];
  const ecoCalls = [];
  const document = {
    body: {
      classList: {
        toggle(name, enabled) {
          if (enabled) bodyClasses.add(name);
          else bodyClasses.delete(name);
        }
      }
    },
    getElementById: id => elements.get(id) || null,
    querySelectorAll: selector => selector === '.page' ? pages : []
  };
  const context = {
    document,
    window: {
      EcoMode: {
        previewForTest() { ecoCalls.push('preview'); },
        clearTestPreview() { ecoCalls.push('clear'); }
      }
    },
    _sysSettings: { testMode },
    _testModeScenario: { scenario: 'none', pageId: '' },
    _testScenarioStatusOverlays: {
      'daily-checkout-closed': 'daily-checkout-closed',
      maintenance: 'maintenance-overlay',
      'lending-suspended': 'lending-suspended-overlay',
      'arduino-disconnected': 'arduino-down-overlay'
    },
    goTo(page, force) {
      navigations.push({ page, force });
      return Promise.resolve();
    }
  };

  const start = uiSource.indexOf('function _setSystemStatusOverlay(');
  const end = uiSource.indexOf('\nfunction _isAnyConnected()', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  vm.createContext(context);
  vm.runInContext(
    `${uiSource.slice(start, end)}\nglobalThis.applyScenario = setTestModeScenario;`,
    context
  );
  return { context, elements, pages, bodyClasses, navigations, ecoCalls };
}

test('シミュレーション停止画面は一枚だけ表示し、解除後も実際の停止状態を維持する', () => {
  const { context, elements, bodyClasses } = createScenarioContext();
  elements.get('daily-checkout-closed').dataset.realStatusActive = 'true';

  context.applyScenario({ scenario: 'maintenance' });
  assert.equal(elements.get('maintenance-overlay').dataset.statusActive, 'true');
  assert.equal(elements.get('daily-checkout-closed').dataset.statusActive, 'true');
  assert.equal(elements.get('maintenance-overlay').style.display, 'flex');
  assert.equal(elements.get('daily-checkout-closed').style.display, 'none');

  context.applyScenario({ scenario: 'none' });
  assert.equal(elements.get('maintenance-overlay').dataset.statusActive, 'false');
  assert.equal(elements.get('daily-checkout-closed').dataset.statusActive, 'true');
  assert.equal(bodyClasses.has('has-system-status-overlay'), true);

  elements.get('daily-checkout-closed').dataset.realStatusActive = 'false';
  context.applyScenario({ scenario: 'none' });
  assert.equal(bodyClasses.has('has-system-status-overlay'), false);
});

test('テストシナリオ中は背面ページを操作できず、通常表示に戻すと元の inert 状態へ戻す', () => {
  const { context, pages, navigations } = createScenarioContext();
  pages[1].inert = true;

  context.applyScenario({ scenario: 'page-preview', pageId: 'return-done' });
  assert.deepEqual(pages.map(page => page.inert), [true, true, true]);
  assert.deepEqual(navigations, [{ page: 'return-done', force: true }]);

  context.applyScenario({ scenario: 'none' });
  assert.deepEqual(pages.map(page => page.inert), [false, true, false]);
});

test('許可されたページだけをプレビューし、ECO MODEプレビューは解除時に終了する', async () => {
  const { context, navigations, ecoCalls, pages } = createScenarioContext();

  context.applyScenario({ scenario: 'page-preview', pageId: 'return-done' });
  assert.deepEqual(navigations, [{ page: 'return-done', force: true }]);
  context.applyScenario({ scenario: 'page-preview', pageId: '../server' });
  assert.deepEqual(navigations.at(-1), { page: 'top', force: true });

  context.applyScenario({ scenario: 'eco-mode' });
  await Promise.resolve();
  assert.deepEqual(ecoCalls, ['clear', 'clear', 'preview']);
  // エコモードはタップで復帰して通常操作（貸出・返却）に戻れる必要がある。
  assert.deepEqual(pages.map(page => page.inert), [false, false, false]);
  context.applyScenario({ scenario: 'none' });
  assert.equal(ecoCalls.at(-1), 'clear');
});

test('テストモードでは貸出休止・メンテナンス・Arduino切断でも貸出を開始でき、本番では拒否する', async () => {
  const start = appSource.indexOf('async function goToCheckout()');
  const end = appSource.indexOf('function _handleArduinoDisconnectedDuringCheckout()', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);

  async function runCheckout({ testMode, suspended, maintenance, arduino }) {
    const calls = [];
    const context = {
      _processing: false,
      document: { getElementById: () => null },
      _connState: { arduino },
      _sysSettings: { testMode, maintenanceMode: maintenance },
      vibrate() {},
      _isFullyConnected: () => true,
      _isLendingSuspensionActive: () => suspended,
      _getLendingSuspensionStatus: () => ({ active: suspended, until: '' }),
      _formatSuspensionEndDate: () => '',
      _getDailyCheckoutCutoffMessage: () => '',
      _getAvailableDeviceCount: () => 3,
      CameraModule: {
        isRecording: () => false,
        startRecording: async () => true
      },
      showCustomAlert: (title, message) => calls.push(`alert:${message}`),
      showLoading() {},
      hideLoading() {},
      _setCheckoutRecordingNotice() {},
      initCheckoutSteps() {},
      setTimeout: () => 1,
      clearTimeout() {},
      goTo(page) {
        calls.push(`navigate:${page}`);
        return Promise.resolve();
      },
      showFlash() {},
      console
    };
    vm.createContext(context);
    vm.runInContext(`${appSource.slice(start, end)}\nglobalThis.startCheckout = goToCheckout;`, context);
    await context.startCheckout();
    return calls;
  }

  assert.deepEqual(
    await runCheckout({ testMode: true, suspended: true, maintenance: true, arduino: false }),
    ['navigate:checkout']
  );
  const production = await runCheckout({ testMode: false, suspended: true, maintenance: false, arduino: true });
  assert.equal(production.length, 1);
  assert.match(production[0], /貸出を休止しています/);
});

test('テストモードではメンテナンス中でも返却画面へ進める', async () => {
  const returnableStart = appSource.indexOf('function _getReturnableLoans(');
  const returnableEnd = appSource.indexOf('\nfunction _hasFreshReturnableLoans(', returnableStart);
  const returnStart = appSource.indexOf('async function goToReturn()');
  const returnEnd = appSource.indexOf('\n/* ====', returnStart);
  assert.notEqual(returnableStart, -1);
  assert.notEqual(returnableEnd, -1);
  assert.notEqual(returnStart, -1);
  assert.notEqual(returnEnd, -1);

  const navigations = [];
  const alerts = [];
  const context = {
    _processing: false,
    _sysSettings: { maintenanceMode: true, testMode: true },
    _isFullyConnected: () => true,
    vibrate() {},
    syncLoans: async () => ({ loansFresh: true }),
    store: { loans: [{ isPrepared: false, unlockAuthorized: false }] },
    setTimeout: () => 1,
    clearTimeout() {},
    showLoading() {},
    hideLoading() {},
    showCustomAlert: (...args) => alerts.push(args),
    goTo: page => navigations.push(page),
    console
  };
  vm.createContext(context);
  vm.runInContext(
    `${appSource.slice(returnableStart, returnableEnd)}\n${appSource.slice(returnStart, returnEnd)}\nglobalThis.runReturn = goToReturn;`,
    context
  );
  await context.runReturn();

  assert.deepEqual(navigations, ['return-select']);
  assert.deepEqual(alerts, []);
});

test('テストモードがOFFならシナリオ指定を拒否して通常状態へ戻す', () => {
  const { context, elements, pages } = createScenarioContext(false);
  context.applyScenario({ scenario: 'maintenance' });

  assert.equal(context._testModeScenario.scenario, 'none');
  assert.equal(elements.get('maintenance-overlay').dataset.statusActive, 'false');
  assert.deepEqual(pages.map(page => page.inert), [false, false, false]);
});

test('架空延滞貸出の返却は物理解錠を呼ばず、テストDBの返却確定へ進む', async () => {
  const start = appSource.indexOf('async function proceedToReturnDoor()');
  const end = appSource.indexOf('\nasync function _finalizeReturn(', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);

  const calls = [];
  const context = {
    _sysSettings: { testMode: true },
    _resetReturnDoorCompletionState() { calls.push('reset'); },
    window: {
      _selectedLoan: {
        id: 'scenario-loan',
        deviceId: 'CB-01',
        isTestScenarioLoan: true
      }
    },
    goTo(page) {
      calls.push(`navigate:${page}`);
      return Promise.resolve();
    },
    async _finalizeReturn(loan) {
      calls.push(`return:${loan.id}`);
    },
    sendArduinoCommand() {
      calls.push('physical-unlock');
    },
    console
  };
  vm.createContext(context);
  vm.runInContext(
    `${appSource.slice(start, end)}\nglobalThis.runReturn = proceedToReturnDoor;`,
    context
  );
  await context.runReturn();

  assert.deepEqual(calls, ['reset', 'navigate:return-door', 'return:scenario-loan']);
});

test('キオスクはシナリオ更新を反映し、架空貸出が消えた場合は選択中の画面を安全に戻す', async () => {
  const start = appSource.indexOf('function _applyTestScenarioState(');
  const end = appSource.indexOf('\nfunction _initTopSse()', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);

  const calls = [];
  const context = {
    _sysSettings: { testScenario: { scenario: 'overdue', pageId: '' } },
    setTestModeScenario(state) { calls.push(`overlay:${state.scenario}`); },
    window: {
      _selectedLoan: { isTestScenarioLoan: true }
    },
    goTo(page, force) { calls.push(`navigate:${page}:${force}`); },
    async syncLoans() { calls.push('sync'); return { loansFresh: true }; },
    updateStatusBanner() { calls.push('status'); },
    isPageActive(page) { return page === 'return-select'; },
    renderReturnList() { calls.push('render'); },
    console
  };
  vm.createContext(context);
  vm.runInContext(
    `${appSource.slice(start, end)}\nglobalThis.applyScenarioState = _applyTestScenarioState;`,
    context
  );
  context.applyScenarioState({ scenario: 'none' });
  await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(calls, [
    'overlay:none',
    'navigate:top:true',
    'sync',
    'status',
    'render'
  ]);
  assert.equal(context.window._selectedLoan, null);
});
