'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const uiSource = fs.readFileSync(path.join(root, 'js', 'ui.js'), 'utf8');
const adminSource = fs.readFileSync(path.join(root, 'js', 'admin.js'), 'utf8');
const adminHtml = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');

function createTimerHarness(settings, activePage = null) {
  const timers = [];
  const context = {
    _sysSettings: settings,
    IDLE_COUNTDOWN_SEC: 15,
    stopIdleTimer() {},
    _isAdminPage: () => false,
    isPageActive: pageName => pageName === activePage,
    NO_IDLE_TIMEOUT_PAGES: [],
    document: { body: { dataset: { page: 'kiosk' } } },
    CameraModule: { isRecording: () => false },
    setTimeout(callback, delay) {
      timers.push({ callback, delay });
      return timers.length;
    },
    showIdleCountdown(seconds) { context.countdownSeconds = seconds; },
    Date,
    Math,
    Number
  };
  const start = uiSource.slice(
    uiSource.indexOf('function startIdleTimer() {'),
    uiSource.indexOf('\nfunction stopIdleTimer()', uiSource.indexOf('function startIdleTimer() {'))
  );
  vm.createContext(context);
  vm.runInContext(start + '\nglobalThis.start = startIdleTimer;', context);
  return { context, timers };
}

test('設定した無操作時間の経過後に確認カウントダウンを開始する', () => {
  const { context, timers } = createTimerHarness({ idleTimeoutEnabled: true, idleTimeoutMinutes: 5 });
  context.start();

  assert.equal(timers[0].delay, 285000);
  timers[0].callback();
  assert.equal(context.countdownSeconds, 15);
});

test('管理画面に1〜60分のタイムアウト設定欄があり設定保存に含まれる', () => {
  assert.match(adminHtml, /id="set-idle-timeout-minutes"[^>]*min="1"[^>]*max="60"/);
  assert.match(adminSource, /set-idle-timeout-minutes'\)\.value = s\.idleTimeoutMinutes \?\? 2/);
  assert.match(adminSource, /idleTimeoutMinutes: clampInt\(document\.getElementById\('set-idle-timeout-minutes'\)\.value, 1, 60, 2\)/);
});
