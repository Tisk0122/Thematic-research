'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const adminHtml = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');
const adminSource = fs.readFileSync(path.join(root, 'js', 'admin.js'), 'utf8');
const localSource = fs.readFileSync(path.join(root, 'local-db', 'lending.js'), 'utf8');
const gasSource = fs.readFileSync(path.join(root, 'gas', 'Code.gs'), 'utf8');
const serverSource = fs.readFileSync(path.join(root, 'server.js'), 'utf8');

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} が見つかりません`);
  const end = source.indexOf('\n}', start);
  assert.notEqual(end, -1, `${name} の終端が見つかりません`);
  return source.slice(start, end + 2);
}

test('管理画面でメンテナンス表示を切り替え、貸出休止と同時にONにならない', () => {
  assert.match(adminHtml, /id="set-maintenance-mode"/);
  assert.match(adminHtml, /メンテナンス表示とは同時にONにできません/);

  const controls = {
    'set-maintenance-mode': { checked: false },
    'set-lending-suspended': { checked: false }
  };
  let dirtyCount = 0;
  const context = {
    document: { getElementById: id => controls[id] },
    markSettingsDirty: () => { dirtyCount += 1; }
  };
  vm.createContext(context);
  vm.runInContext(extractFunction(adminSource, 'handleOperatingModeChange'), context);

  controls['set-lending-suspended'].checked = true;
  context.handleOperatingModeChange('suspension');
  assert.equal(controls['set-maintenance-mode'].checked, false);

  controls['set-maintenance-mode'].checked = true;
  context.handleOperatingModeChange('maintenance');
  assert.equal(controls['set-lending-suspended'].checked, false);
  assert.equal(dirtyCount, 2);
});

test('設定検証は競合モードを拒否する', () => {
  const marked = [];
  const controls = {
    'set-maintenance-mode': {
      classList: { add: name => marked.push(name) },
      title: ''
    }
  };
  const context = {
    document: {
      querySelectorAll: () => [],
      getElementById: id => controls[id] || null
    },
    Date,
    console
  };
  vm.createContext(context);
  vm.runInContext([
    extractFunction(adminSource, 'clearSettingsInvalid'),
    extractFunction(adminSource, 'validateSettingsPayload'),
    'globalThis.validate = validateSettingsPayload;'
  ].join('\n'), context);

  const errors = context.validate({ maintenanceMode: true, lendingSuspended: true });
  assert.equal(errors.length, 1);
  assert.equal(errors[0][0], 'set-maintenance-mode');
  assert.match(errors[0][1], /同時に有効にできません/);
  assert.deepEqual(marked, ['is-invalid']);
});

test('ローカルDBとGASの保存処理も排他ルールを適用する', () => {
  for (const source of [localSource, gasSource]) {
    assert.match(source, /function _enforceExclusiveOperatingModes\(merged, incoming\)/);
    assert.match(source, /incoming\.maintenanceMode === true && incoming\.lendingSuspended === true/);
    assert.match(source, /incoming\.maintenanceMode === true\) merged\.lendingSuspended = false/);
    assert.match(source, /incoming\.lendingSuspended === true\) merged\.maintenanceMode = false/);
  }

  const context = {};
  vm.runInNewContext(
    `${extractFunction(localSource, '_enforceExclusiveOperatingModes')}\nglobalThis.enforce = _enforceExclusiveOperatingModes;`,
    context
  );
  const mergedToMaintenance = { maintenanceMode: true, lendingSuspended: true };
  assert.equal(context.enforce(mergedToMaintenance, { maintenanceMode: true }), null);
  assert.deepEqual(JSON.parse(JSON.stringify(mergedToMaintenance)), {
    maintenanceMode: true,
    lendingSuspended: false
  });

  const mergedToSuspension = { maintenanceMode: true, lendingSuspended: true };
  assert.equal(context.enforce(mergedToSuspension, { lendingSuspended: true }), null);
  assert.deepEqual(JSON.parse(JSON.stringify(mergedToSuspension)), {
    maintenanceMode: false,
    lendingSuspended: true
  });

  const conflicting = { maintenanceMode: true, lendingSuspended: true };
  assert.match(context.enforce(conflicting, { maintenanceMode: true, lendingSuspended: true }), /同時に有効にできません/);
});

test('管理画面のupdateSettings成功時は接続中のキオスクへSSE通知する', () => {
  const events = [];
  let savedParams;
  const context = {
    LDB: {
      DEFAULT_SETTINGS: {},
      updateSettings: params => { savedParams = params; return { success: true }; }
    },
    getOperationalLDB() { throw new Error('updateSettings は本番設定DBを使う'); },
    getCurrentSettings() {},
    _getOperatingModeSsePayload: () => ({ type: 'settings_changed' }),
    _broadcastSse: event => events.push(event),
    isTestModeEnabled: () => false,
    GRADE_CLASS_USAGE_REFRESH_ACTIONS: new Set([
      'checkoutCommit', 'checkout', 'checkoutAuto', 'returnComplete',
      'forceReturnLoan', 'editHistoryEntry', 'deleteHistoryEntry', 'clearData'
    ]),
    scheduleGradeClassUsageRefresh() {},
    // 管理画面の updateSettings はクライアント側で監査記録するため、
    // サーバー側の自動記録からは除外される。
    CLIENT_AUDITED_ADMIN_ACTIONS: new Set(['updateSettings']),
    scheduleSync() {}
  };
  vm.createContext(context);
  vm.runInContext(
    `${extractFunction(serverSource, 'callLocalAction')}\nglobalThis.call = callLocalAction;`,
    context
  );

  context.call('updateSettings', { data: '{}' }, { sessionVerified: true });
  assert.equal(savedParams.passcode, 'authenticated');
  assert.deepEqual(events, [{ type: 'settings_changed' }]);
});
