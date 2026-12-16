'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const app = fs.readFileSync(path.join(root, 'js', 'app.js'), 'utf8');
const ui = fs.readFileSync(path.join(root, 'js', 'ui.js'), 'utf8');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const sketch = fs.readFileSync(path.join(root, 'arduino_sketch', 'arduino_sketch.ino'), 'utf8');

test('扉監視中はArduinoから実状態を定期取得し、不明状態を開扉扱いしない', () => {
  const polling = ui.slice(ui.indexOf('function startDoorPolling('), ui.indexOf('function stopDoorPolling()'));
  assert.match(polling, /_doorPollTimer = setTimeout\(poll, DOOR_POLL_INTERVAL_MS\)/,
    '解錠要求より先に状態照会をシリアルキューへ入れない');
  assert.match(polling, /now - lastFreshStatusAt >= 1000/);
  assert.match(polling, /status\/all\$\{refreshStatus \? '\?refresh=1' : ''\}/);
  assert.match(polling, /doorState === 'closed' \? true : doorState === 'open' \? false : null/);
  assert.match(polling, /if \(isCurrentlyClosed === null\) \{\s*resetCloseConfirmation\(\);/);
  assert.match(polling, /扉の状態を確認できません。接続を確認しています/);
  assert.match(polling, /if \(!connected\) \{\s*resetCloseConfirmation\(\);/);
  assert.match(polling, /catch \(e\) \{[\s\S]*?resetCloseConfirmation\(\);/);
  assert.match(polling, /isCurrentlyClosed === null/);
  assert.match(server, /url\.searchParams\.get\('refresh'\) === '1'[\s\S]*?await refreshDoorStatusCache\(\)/);
  assert.match(server, /async function refreshDoorStatusCache\(\)[\s\S]*?now - _lastDirectDoorStatusRefreshAt < 500/);
  assert.match(server, /serialSendRecv\('d', 2000, 0\)/,
    '扉状態の失敗した読取が複数回リトライされて解錠を待たせない');
});

test('ArduinoのI2C読み取り失敗は旧スケッチで安全側の開扉として扱う', () => {
  assert.match(server, /const allClosed = ALL_DEVICES\.every\(deviceId => doors\[deviceId\] === 'closed'\);/);
  assert.match(server, /_lastDoorStatus = anyOpen \? 'open' : allClosed \? 'closed' : 'unknown';/);
  assert.match(sketch, /if \(!allOk\)[\s\S]*?return "open";/);
  assert.match(sketch, /bool isOpen = allOk \? isDoorOpen\(doorNum, sensorStates\) : true;/);

  const start = server.indexOf('function _updateDoorCache(');
  const end = server.indexOf('\n}', start) + 2;
  assert.ok(start !== -1 && end > start);
  const context = {
    ALL_DEVICES: ['CB-01', 'CB-02'],
    _doorCache: {},
    _doorOpenedAt: {},
    _doorEvents: { observe() {} },
    _doorHealth: { observeDoorState() {} }
  };
  require('node:vm').runInNewContext(
    `${server.slice(start, end)}\nglobalThis.updateDoorCache = _updateDoorCache;`,
    context
  );

  context.updateDoorCache({ 'CB-01': 'closed', 'CB-02': 'unknown' });
  assert.equal(context._lastDoorStatus, 'unknown');
  context.updateDoorCache({ 'CB-01': 'closed', 'CB-02': 'closed' });
  assert.equal(context._lastDoorStatus, 'closed');
  context.updateDoorCache({ 'CB-01': 'open', 'CB-02': 'unknown' });
  assert.equal(context._lastDoorStatus, 'open');
});

test('返却の扉監視を解錠コマンド送信より先に開始する', () => {
  const returnFlow = app.slice(app.indexOf('async function proceedToReturnDoor()'), app.indexOf('async function _finalizeReturn('));
  assert.ok(returnFlow.indexOf("await doorPageActivation") < returnFlow.indexOf('startDoorPolling('),
    '返却ページの切替完了後に扉監視を開始する');
  assert.match(returnFlow, /const doorPageActivation = goTo\('return-door'\);\s*_navLocked = true;\s*await doorPageActivation;/);
  assert.ok(returnFlow.indexOf('startDoorPolling(') < returnFlow.indexOf("sendArduinoCommand('open'"));
  assert.match(returnFlow, /const cmdResult = await commandPromise/);
  assert.match(returnFlow, /if \(cmdResult && !cmdResult\.ok && !cmdResult\.uncertain\) \{\s*hideLoading\(\);\s*const waitEl/);
  assert.match(returnFlow, /stopDoorPolling\(\);\s*_navLocked = false;/);
  assert.match(returnFlow, /sendArduinoCommand\('open', loan\.deviceId, loan\.id, \{ purpose: 'return' \}\)/);
  assert.match(returnFlow, /if \(cmdResult && !cmdResult\.ok && !cmdResult\.uncertain\) return/);
});

test('返却認可は貸出締切を迂回するが、貸出認可には締切を適用する', () => {
  const commandStart = ui.indexOf('async function sendArduinoCommand(');
  const commandEnd = ui.indexOf('\nlet _doorWaitStartTime', commandStart);
  const command = ui.slice(commandStart, commandEnd);
  assert.match(command, /JSON\.stringify\(\{ loanId, deviceId, purpose \}\)/);
  assert.match(command, /sendArduinoCommand\(action, deviceId, loanId, \{ purpose, retry: retry \+ 1 \}\)/);

  const authorizeStart = server.indexOf("if (method === 'POST' && url.pathname === '/arduino/authorize')");
  const authorizeEnd = server.indexOf("if (method === 'GET' && url.pathname === '/arduino/status')", authorizeStart);
  const authorize = server.slice(authorizeStart, authorizeEnd);
  assert.match(authorize, /if \(purpose === 'checkout'\)[\s\S]*?getCheckoutCutoffMessage/);
  assert.match(authorize, /authorizeReturnUnlock\(\{ loanId, deviceId \}\)/);
});

test('貸出の扉監視はページ切替完了後に開始する', () => {
  const checkoutFlow = app.slice(app.indexOf('async function finalizeCheckout()'), app.indexOf('async function doCheckoutComplete()'));
  assert.ok(checkoutFlow.indexOf('await doorPageActivation') < checkoutFlow.indexOf('startDoorPolling('),
    '貸出ページの切替完了後に扉監視を開始する');
  assert.match(checkoutFlow, /const doorPageActivation = goTo\('checkout-door'\);\s*_navLocked = true;\s*await doorPageActivation;/);
  assert.ok(checkoutFlow.indexOf('startDoorPolling(') < checkoutFlow.indexOf("sendArduinoCommand('open'"));
  assert.match(checkoutFlow, /if \(cmdResult && !cmdResult\.ok && !cmdResult\.uncertain\) return/);
  assert.match(checkoutFlow, /if \(cmdResult && !cmdResult\.ok && !cmdResult\.uncertain\) \{/);
});

test('解錠応答不明をアプリへ引き継ぎ、状態確認より前に失敗扱いしない', async () => {
  const commandStart = ui.indexOf('async function sendArduinoCommand(');
  const commandEnd = ui.indexOf('\nlet _doorWaitStartTime', commandStart);
  assert.ok(commandStart !== -1 && commandEnd > commandStart);
  const waitText = { textContent: '' };
  const calls = [];
  const context = {
    Date,
    document: {
      querySelector: () => ({ id: 'page-checkout-door' }),
      getElementById: () => waitText
    },
    localCall: async path => {
      calls.push(path);
      if (path === '/arduino/authorize') return { ok: true };
      const error = new Error('Arduinoの応答タイムアウト');
      error.uncertain = true;
      throw error;
    },
    dlog() {},
    console: { warn() {} },
    setTimeout
  };
  require('node:vm').runInNewContext(
    `${ui.slice(commandStart, commandEnd)}\nglobalThis.sendArduinoCommand = sendArduinoCommand;`,
    context
  );
  const result = await context.sendArduinoCommand('open', 'CB-01', 'loan-1');
  assert.equal(result.ok, false);
  assert.equal(result.uncertain, true);
  assert.match(waitText.textContent, /扉の開閉を確認しています/);
  assert.deepEqual(calls, ['/arduino/authorize', '/arduino/open']);
  assert.match(server, /serialSendRecv\(cmd, 3000, 0\)/,
    '物理解錠コマンドをタイムアウト後に重複送信しない');
  assert.match(server, /uncertain: true,[\s\S]*?ARDUINO_REPLY_UNKNOWN/);
  assert.equal((app.match(/uncertain: e\.uncertain === true/g) || []).length, 2,
    '貸出・返却の例外変換で応答不明を失わない');
});
