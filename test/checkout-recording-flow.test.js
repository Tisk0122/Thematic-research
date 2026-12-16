'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname, '..', 'js', 'app.js'), 'utf8');
const camera = fs.readFileSync(path.join(__dirname, '..', 'js', 'camera.js'), 'utf8');
const ui = fs.readFileSync(path.join(__dirname, '..', 'js', 'ui.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');

test('checkout recording stays active through door-close confirmation and saves in both completion paths', () => {
  const checkoutEntry = app.slice(app.indexOf('async function goToCheckout()'), app.indexOf('function _handleArduinoDisconnectedDuringCheckout()'));
  const returnEntry = app.slice(app.indexOf('async function selectLoanForReturn('), app.indexOf('async function doReturnConfirm()'));
  const checkout = app.slice(app.indexOf('async function finalizeCheckout()'), app.indexOf('async function doCheckoutComplete()'));
  const closedHandler = checkout.slice(checkout.indexOf('startDoorPolling('));
  const manual = app.slice(app.indexOf('async function doCheckoutComplete()'), app.indexOf('async function _saveCheckoutRecording('));

  assert.ok(checkout.indexOf('startDoorPolling(') < checkout.indexOf("sendArduinoCommand('open'"));
  assert.match(checkout, /const cmdResult = await commandPromise/);
  assert.match(checkout, /if \(cmdResult && !cmdResult\.ok && !cmdResult\.uncertain\) \{\s*hideLoading\(\);\s*stopDoorPolling\(\);\s*_navLocked = false;/);
  assert.doesNotMatch(checkout, /stopAndSaveRecording/);
  assert.doesNotMatch(checkout, /if \(!alreadyCommitted\)/);
  assert.match(closedHandler, /_saveCheckoutRecording\(name, email, assignedDevice(?:, _checkoutData)?\)\.catch/);
  assert.doesNotMatch(closedHandler, /await _saveCheckoutRecording\(name, email, assignedDevice/);
  assert.ok(closedHandler.indexOf('_saveCheckoutRecording(name, email, assignedDevice')
    < closedHandler.indexOf("goTo('checkout-warning', true)"));
  assert.match(manual, /_saveCheckoutRecording\([\s\S]*?\)\.catch/);
  assert.doesNotMatch(manual, /await _saveCheckoutRecording\(/);
  assert.match(checkoutEntry, /if \(!recordingStarted\) \{[\s\S]*?showFlash\('checkout', 'error'/);
  assert.match(returnEntry, /if \(!recordingStarted\) \{\s*showFlash\('return-confirm', 'error'/);
  assert.match(closedHandler, /_markCheckoutDoorCompleteSteps\(\)/);
  assert.match(manual, /_markCheckoutDoorCompleteSteps\(\)/);
  assert.doesNotMatch(manual, /stopAndDeleteRecording\('checkout_error'\)/);
});

test('checkout door allows the active checkout recording and communicates its actual save timing', () => {
  assert.match(camera, /allowedPage === 'checkout-door'/);
  assert.match(camera, /'checkout-door-rec-notice'/);
  assert.match(html, /扉が閉まるまで本人確認の映像を録画中/);
  assert.match(html, /扉が閉まると保存されます/);
  assert.match(html, /id="checkout-recording-save-status"/);
  assert.match(html, /id="checkout-warning-recording-status"/);
  assert.doesNotMatch(html, /step-rec-saved/);
  assert.ok(html.indexOf('id="checkout-recording-save-status"') > html.indexOf('id="checkout-door-step3-num"'));
  assert.ok(html.indexOf('id="checkout-recording-save-status"') < html.indexOf('id="checkout-door-wait"'));
  assert.match(app, /status\.style\.display = 'flex'/);
  assert.match(app, /'端末を取り出しました'/);
  assert.match(app, /'扉を閉めました'/);
  assert.match(app, /'貸出完了'/);
  assert.match(app, /'貸出が完了しました'/);
  assert.match(app, /updateStatus\('本人確認録画を保存しています…', false\)/);
  assert.match(app, /本人確認録画を保存できませんでした。管理者にお知らせください。/);
  assert.match(app, /if \(saved !== true\) showFlash\('top', 'error', message\)/);
  assert.match(app, /window\._checkoutRecordingSavePending = false;\s*if \(isPageActive\('checkout-warning'\)\) startWarnAutoReturn\(\)/);
  assert.match(ui, /if \(window\._checkoutRecordingSavePending === true\)/);
});

test('checkout recording notice is visible while the camera is being prepared', () => {
  assert.match(html, /id="checkout-rec-notice-text"/);
  assert.match(html, /id="checkout-rec-notice-sub"/);
  const entry = app.slice(app.indexOf('async function goToCheckout()'), app.indexOf('function _handleArduinoDisconnectedDuringCheckout()'));
  const initStepsIndex = entry.indexOf('initCheckoutSteps()');
  const activationIndex = entry.indexOf("const activation = goTo('checkout')");
  assert.ok(entry.indexOf("_setCheckoutRecordingNotice('本人確認の映像を準備中（音声なし）'")
    < initStepsIndex);
  assert.ok(initStepsIndex < activationIndex);
  assert.ok(activationIndex < entry.indexOf('await activation'));
  assert.match(entry, /_setCheckoutRecordingNotice\('本人確認のため映像のみ録画中（音声なし）'/);
  assert.match(entry, /_setCheckoutRecordingNotice\('録画を開始できませんでした'/);
});

test('checkout disconnect reports recording cleanup failures', async () => {
  const start = app.indexOf('function _handleArduinoDisconnectedDuringCheckout()');
  const end = app.indexOf('\nasync function goToReturn()', start);
  const handler = app.slice(start, end);
  const warnings = [];
  const context = {
    _processing: false,
    document: { querySelector: () => ({ id: 'page-checkout' }) },
    vibrate() {},
    CameraModule: {
      isRecording: () => true,
      stopAndDeleteRecording: async () => { throw new Error('delete failed'); }
    },
    console: { warn: (...args) => warnings.push(args) },
    showCustomAlert: () => Promise.resolve(),
    goTo() {}
  };
  vm.runInNewContext(`${handler}\nglobalThis.runHandler = _handleArduinoDisconnectedDuringCheckout;`, context);

  context.runHandler();
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(warnings.length, 1);
  assert.match(warnings[0][0], /録画削除に失敗/);
});

test('recording save reports success only after the finalize endpoint confirms it', () => {
  const save = camera.slice(camera.indexOf('async function stopAndSaveRecording'), camera.indexOf('async function stopAndDeleteRecording'));
  assert.match(save, /if \(!res\.ok \|\| !payload \|\| payload\.ok !== true\)/);
  assert.match(save, /return saved;/);
});

test('CameraModule keeps a checkout recording alive on the door page and hides the notice after saving', async () => {
  const notices = new Map([
    'checkout-rec-notice',
    'confirm-rec-notice',
    'checkout-door-rec-notice',
  ].map(id => [id, { style: { display: 'none' } }]));
  const fetchCalls = [];
  class MockMediaRecorder {
    static isTypeSupported() { return true; }
    constructor() {
      this.state = 'inactive';
      this.listeners = new Map();
    }
    addEventListener(name, callback) { this.listeners.set(name, callback); }
    start() { this.state = 'recording'; }
    stop() {
      this.ondataavailable({ data: { size: 12, type: 'video/webm' } });
      this.state = 'inactive';
      this.listeners.get('stop')?.();
    }
  }
  const sandbox = {
    window: { location: { origin: 'http://localhost' } },
    navigator: {
      mediaDevices: {
        getUserMedia: async () => ({ active: true, getVideoTracks: () => [] }),
      },
    },
    MediaRecorder: MockMediaRecorder,
    document: { getElementById: id => notices.get(id) || null },
    fetch: async (url, options) => {
      fetchCalls.push(url);
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
    AbortController,
    Date,
    Math,
    Promise,
    JSON,
  };
  vm.runInNewContext(camera, sandbox);

  const module = sandbox.window.CameraModule;
  assert.equal(await module.startRecording({ kind: 'checkout' }, 'checkout'), true);
  assert.equal(notices.get('checkout-door-rec-notice').style.display, 'flex');
  await module.abortIfOrphan('checkout-door');
  assert.equal(module.isRecording(), true);

  assert.equal(await module.stopAndSaveRecording({ kind: 'checkout' }), true);
  assert.equal(module.isRecording(), false);
  assert.equal(notices.get('checkout-door-rec-notice').style.display, 'none');
  assert.ok(fetchCalls.some(url => url.endsWith('/finalize')));
});

test('checkout recording finalize timeout does not block navigation and orphan cleanup', async () => {
  const notices = new Map([
    'checkout-rec-notice',
    'confirm-rec-notice',
    'checkout-door-rec-notice',
  ].map(id => [id, { style: { display: 'none' } }]));
  const fetchCalls = [];
  class MockMediaRecorder {
    static isTypeSupported() { return true; }
    constructor() {
      this.state = 'inactive';
      this.listeners = new Map();
    }
    addEventListener(name, callback) { this.listeners.set(name, callback); }
    start() { this.state = 'recording'; }
    stop() {
      this.ondataavailable({ data: { size: 12, type: 'video/webm' } });
      this.state = 'inactive';
      this.listeners.get('stop')?.();
    }
  }
  const sandbox = {
    window: { location: { origin: 'http://localhost' } },
    navigator: {
      mediaDevices: {
        getUserMedia: async () => ({ active: true, getVideoTracks: () => [] }),
      },
    },
    MediaRecorder: MockMediaRecorder,
    document: { getElementById: id => notices.get(id) || null },
    fetch: async (url, options) => {
      fetchCalls.push({ url, options });
      if (url.endsWith('/finalize')) return new Promise(() => {});
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    console: { log() {}, warn() {}, error() {} },
    setTimeout: (callback, delay) => setTimeout(callback, Math.min(delay, 10)),
    clearTimeout,
    AbortController,
    Date,
    Math,
    Promise,
    JSON,
  };
  vm.runInNewContext(camera, sandbox);

  const module = sandbox.window.CameraModule;
  assert.equal(await module.startRecording({ kind: 'checkout' }, 'checkout'), true);
  const save = module.stopAndSaveRecording({ kind: 'checkout' });
  await module.abortIfOrphan('checkout-warning');
  assert.equal(module.isRecording(), true);

  assert.equal(await save, false);
  assert.equal(module.isRecording(), false);
  const finalizeCall = fetchCalls.find(call => call.url.endsWith('/finalize'));
  assert.ok(finalizeCall);
  assert.equal(finalizeCall.options.signal.aborted, true);
});
