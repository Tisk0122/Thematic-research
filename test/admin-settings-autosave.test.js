'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'js', 'admin.js'), 'utf8');
const startup = fs.readFileSync(path.join(root, 'js', 'admin-startup.js'), 'utf8');
const cspBindings = fs.readFileSync(path.join(root, 'js', 'csp-bindings.js'), 'utf8');

function extractFunction(name) {
  const match = new RegExp('^function\\s+' + name + '\\s*\\(', 'm').exec(source);
  assert.ok(match, `${name} が js/admin.js に見つかりません`);
  const lines = source.slice(match.index).split('\n');
  const extracted = [];
  for (const line of lines) {
    extracted.push(line);
    if (line === '}') break;
  }
  return extracted.join('\n');
}

function createEnv(initialPayload) {
  const timers = [];
  const status = { textContent: '', dataset: {} };
  let payload = { ...initialPayload };
  let saveCalls = 0;
  const context = {
    document: { getElementById: id => id === 'settings-save-status' ? status : null },
    collectSettingsPayload: () => ({ ...payload }),
    settingsSnapshot: JSON.stringify(initialPayload),
    settingsDirty: false,
    settingsSaveTimer: null,
    settingsSavePromise: null,
    SETTINGS_SAVE_DEBOUNCE_MS: 500,
    window: { __adminImeComposing: false },
    clearTimeout(timer) {
      if (timer) timer.cleared = true;
    },
    setTimeout(callback, delay) {
      const timer = { callback, delay, cleared: false };
      timers.push(timer);
      return timer;
    },
    saveSettings() { saveCalls += 1; }
  };
  vm.createContext(context);
  vm.runInContext([
    extractFunction('isAdminImeComposing'),
    extractFunction('updateSettingsSaveStatus'),
    extractFunction('scheduleSettingsSave'),
    extractFunction('markSettingsDirty')
  ].join('\n\n'), context);
  return {
    context,
    timers,
    status,
    getSaveCalls: () => saveCalls,
    setPayload(value) { payload = { ...value }; }
  };
}

test('設定変更は500msのデバウンス後に自動保存する', () => {
  const env = createEnv({ returnDeadlineHour: 17 });
  env.setPayload({ returnDeadlineHour: 18 });

  env.context.markSettingsDirty();

  assert.equal(env.context.settingsDirty, true);
  assert.equal(env.status.textContent, '変更を自動保存します…');
  assert.equal(env.status.dataset.state, 'pending');
  assert.equal(env.timers[0].delay, 500);
  assert.equal(env.getSaveCalls(), 0);

  env.timers[0].callback();
  assert.equal(env.getSaveCalls(), 1);
});

test('保存済みの値に戻した場合は待機中の自動保存を取り消す', () => {
  const env = createEnv({ returnDeadlineHour: 17 });
  env.setPayload({ returnDeadlineHour: 18 });
  env.context.markSettingsDirty();
  const pendingTimer = env.timers[0];

  env.setPayload({ returnDeadlineHour: 17 });
  env.context.markSettingsDirty();

  assert.equal(pendingTimer.cleared, true);
  assert.equal(env.context.settingsDirty, false);
  assert.equal(env.status.textContent, 'すべて保存済み');
  assert.equal(env.status.dataset.state, 'saved');
  assert.equal(env.getSaveCalls(), 0);
});

test('日本語IMEの変換中は設定を保存せず、確定後に自動保存する', () => {
  const env = createEnv({ classOptions: ['A'] });
  env.context.window.__adminImeComposing = true;
  env.setPayload({ classOptions: ['あ'] });

  env.context.markSettingsDirty();

  assert.equal(env.context.settingsDirty, true);
  assert.equal(env.status.textContent, '日本語入力中…');
  assert.equal(env.timers.length, 0);

  env.context.window.__adminImeComposing = false;
  env.context.markSettingsDirty();
  assert.equal(env.timers[0].delay, 500);
});

test('ログイン画面からボードへ戻れ、設定の手動保存・破棄UIはない', () => {
  const html = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');
  const loginScreen = html.split('<!-- ============ ログイン画面 ============ -->')[1]
    .split('<!-- ============ 共通確認ダイアログ ============ -->')[0];

  assert.doesNotMatch(loginScreen, /キオスク画面（生徒用）に戻る/);
  assert.match(loginScreen, /class="login-board-return" data-csp-click-id="static-149"[\s\S]*?貸出状況ボードへ戻る/);
  assert.doesNotMatch(loginScreen, /exitAdministratorFullscreen/);
  assert.match(startup, /function returnToBoardFromLogin\(\) \{\s*location\.href = 'board\.html';\s*\}/);
  assert.match(cspBindings, /id: "static-149", event: "click", handler: function\(event\) \{ returnToBoardFromLogin\(\) \}/);
  assert.doesNotMatch(html, /id="save-settings-btn"|id="save-sticky"|badge-settings-unsaved/);
  assert.match(html, /id="settings-save-status"/);
  assert.doesNotMatch(source, /discardSettingsChanges/);
});
