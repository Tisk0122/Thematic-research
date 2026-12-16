'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const localSource = fs.readFileSync(path.join(root, 'local-db', 'lending.js'), 'utf8');
const gasSource = fs.readFileSync(path.join(root, 'gas', 'Code.gs'), 'utf8');
const remoteSettingsSource = fs.readFileSync(path.join(root, 'local-db', 'remote_settings.js'), 'utf8');
const appSource = fs.readFileSync(path.join(root, 'js', 'app.js'), 'utf8');
const uiSource = fs.readFileSync(path.join(root, 'js', 'ui.js'), 'utf8');
const adminHtml = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');
const adminJs = fs.readFileSync(path.join(root, 'js', 'admin.js'), 'utf8');
const remoteConsoleHtml = fs.readFileSync(path.join(root, 'usb', 'remote-settings.html'), 'utf8');
const maintenanceCss = fs.readFileSync(path.join(root, 'css', 'maintenance.css'), 'utf8');

function extractFunction(source, name) {
  const match = new RegExp('^function\\s+' + name + '\\s*\\(', 'm').exec(source);
  assert.ok(match, `${name} が見つかりません`);
  const end = source.indexOf('\n}', match.index);
  assert.notEqual(end, -1, `${name} の終端が見つかりません`);
  return source.slice(match.index, end + 2);
}

function extractAsyncFunction(source, name) {
  const match = new RegExp('^async function\\s+' + name + '\\s*\\(', 'm').exec(source);
  assert.ok(match, `${name} が見つかりません`);
  const end = source.indexOf('\n}', match.index);
  assert.notEqual(end, -1, `${name} の終端が見つかりません`);
  return source.slice(match.index, end + 2);
}

function createLocalContext(settings) {
  const context = {
    Date,
    DEFAULT_SETTINGS: {},
    getSettings: () => ({ success: true, settings }),
  };
  const functions = [
    '_localDateString', '_isValidDateOnly', '_isLendingSuspensionActive',
    '_lendingSuspensionUntil', '_formatLendingSuspensionUntil', '_modeBlockMessage'
  ]
    .map(name => extractFunction(localSource, name))
    .join('\n');
  vm.runInNewContext(
    `${functions}\nglobalThis.checkActive = _isLendingSuspensionActive;\nglobalThis.blockMessage = _modeBlockMessage;\nglobalThis.formatUntil = _formatLendingSuspensionUntil;`,
    context
  );
  return context;
}

function createGasContext(settings, today) {
  const context = {
    Date,
    DEFAULT_SETTINGS: {},
    getRemoteSettings: () => ({ settings }),
    Session: { getScriptTimeZone: () => 'Etc/GMT' },
    Utilities: { formatDate: () => today },
  };
  const functions = ['_rsValidDateOnly', '_rsSuspensionActive', '_modeBlockMessage']
    .map(name => extractFunction(gasSource, name))
    .join('\n');
  vm.runInNewContext(`${functions}\nglobalThis.checkActive = _rsSuspensionActive;\nglobalThis.blockMessage = _modeBlockMessage;`, context);
  return context;
}

test('指定日を含めて貸出休止し、翌日から自動解除する', () => {
  const settings = { lendingSuspended: true, lendingSuspendedUntil: '2026-10-10' };
  const local = createLocalContext(settings);
  assert.equal(local.checkActive(settings, new Date(2026, 9, 10, 12)), true);
  assert.equal(local.checkActive(settings, new Date(2026, 9, 11, 0)), false);
  assert.equal(local.formatUntil(new Date(2026, 9, 19, 0).toISOString()), '2026年10月18日まで');
  assert.equal(local.formatUntil(new Date(2026, 9, 18, 12).toISOString()), '2026年10月18日まで');

  const gas = createGasContext(settings, '2026-10-10');
  assert.equal(gas.checkActive(settings), true);
  const nextDayGas = createGasContext(settings, '2026-10-11');
  assert.equal(nextDayGas.checkActive(settings), false);

  const studentContext = {};
  const studentFunctions = [
    '_studentDateString', '_getLendingSuspensionStatus', '_isLendingSuspensionActive', '_formatSuspensionEndDate'
  ]
    .map(name => extractFunction(appSource, name))
    .join('\n');
  vm.runInNewContext(studentFunctions + '\nglobalThis.active = _isLendingSuspensionActive;\nglobalThis.formatDate = _formatSuspensionEndDate;', studentContext);
  assert.equal(studentContext.active(settings, new Date(2026, 9, 10, 12)), true);
  assert.equal(studentContext.active(settings, new Date(2026, 9, 11, 0)), false);
  assert.equal(studentContext.formatDate('2026-10-10'), '2026年10月10日');
  const endOfSevenDayPause = new Date(2026, 9, 19, 0).toISOString();
  assert.equal(studentContext.formatDate(endOfSevenDayPause), '2026年10月18日');
  assert.equal(studentContext.formatDate(new Date(2026, 9, 18, 12).toISOString()), '2026年10月18日');
  const unlimitedSettings = { lendingSuspended: true, lendingSuspendedUntil: '' };
  assert.equal(studentContext.active(unlimitedSettings, new Date(2026, 9, 11, 0)), true);
  assert.equal(studentContext.formatDate(''), '');
});

test('延滞による全体停止は自動期限で有効になり、生徒画面に終了日時を表示する', () => {
  const studentContext = {};
  const studentFunctions = [
    '_studentDateString', '_getLendingSuspensionStatus', '_isLendingSuspensionActive', '_formatSuspensionEndDate'
  ].map(name => extractFunction(appSource, name)).join('\n');
  vm.runInNewContext(
    `${studentFunctions}\nglobalThis.status = _getLendingSuspensionStatus;\nglobalThis.formatDate = _formatSuspensionEndDate;`,
    studentContext
  );
  const now = new Date(2026, 9, 10, 12, 0);
  const automaticUntil = new Date(2026, 9, 17, 12, 0).toISOString();
  const status = studentContext.status({ overdueLendingSuspendedUntil: automaticUntil }, now);
  assert.equal(status.active, true);
  assert.equal(status.until, automaticUntil);
  assert.equal(studentContext.formatDate(automaticUntil), '2026年10月17日');
  assert.equal(studentContext.status(
    { overdueLendingSuspendedUntil: automaticUntil },
    new Date(2026, 9, 17, 12, 0)
  ).active, false);

  const combined = studentContext.status({
    lendingSuspended: true,
    lendingSuspendedUntil: '2026-10-20',
    overdueLendingSuspendedUntil: automaticUntil
  }, now);
  assert.equal(combined.until, '2026-10-20', '手動休止と延滞停止のうち遅い期限を表示する');
});

test('返却導線は最新の貸出状況に返却対象がある場合だけ画面遷移する', async () => {
  const navigate = [];
  const alerts = [];
  const context = {
    _processing: false,
    _sysSettings: { maintenanceMode: false },
    _isFullyConnected: () => true,
    vibrate() {},
    syncLoans: async () => ({ loansFresh: true }),
    store: { loans: [{ isPrepared: false, unlockAuthorized: false }] },
    setTimeout: () => 1,
    clearTimeout() {},
    hideLoading() {},
    showLoading() {},
    showCustomAlert: (...args) => alerts.push(args),
    goTo: page => navigate.push(page),
  };
  vm.runInNewContext(
    `${extractFunction(appSource, '_getReturnableLoans')}\n${extractAsyncFunction(appSource, 'goToReturn')}\nglobalThis.run = goToReturn;`,
    context
  );
  await context.run();
  assert.deepEqual(navigate, ['return-select']);
  assert.deepEqual(alerts, []);

  context.store.loans = [];
  await context.run();
  assert.deepEqual(navigate, ['return-select']);
  assert.equal(alerts.at(-1)[1], '現在、返却する端末はありません。');

  context.syncLoans = async () => ({ loansFresh: false });
  context.store.loans = [{ isPrepared: false, unlockAuthorized: false }];
  await context.run();
  assert.deepEqual(navigate, ['return-select']);
  assert.match(alerts.at(-1)[1], /貸出状況を確認できませんでした/);
});

test('運用モード設定だけを即時反映し、通常設定は変更しない', () => {
  const elements = new Map();
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, { style: {}, classList: { contains: () => false } });
      return elements.get(id);
    }
  };
  const context = {
    document,
    _sysSettings: { unrelatedOption: 'preserve' },
    noticeUpdates: 0,
    cardUpdates: 0,
    _setSystemStatusOverlay(id, active) {
      const overlay = document.getElementById(id);
      overlay.style.display = active ? 'flex' : 'none';
      context._syncSystemStatusBackground();
    },
    _syncSystemStatusBackground() {},
    _updateLendingSuspensionNotice() { context.noticeUpdates += 1; },
    _updateActionCards() { context.cardUpdates += 1; }
  };
  vm.runInNewContext(
    `${extractFunction(appSource, '_setSystemStatusMessageLines')}\n${extractFunction(appSource, '_applyOperatingModeSettings')}\nglobalThis.apply = _applyOperatingModeSettings;`,
    context
  );
  context.apply({
    maintenanceMode: true,
    lendingSuspended: true,
    lendingSuspendedUntil: '2026-12-01',
    overdueLendingSuspendedUntil: '2026-12-02T03:00:00.000Z',
    unrelatedOption: 'must not be applied'
  });
  assert.equal(context._sysSettings.maintenanceMode, true);
  assert.equal(context._sysSettings.lendingSuspended, true);
  assert.equal(context._sysSettings.lendingSuspendedUntil, '2026-12-01');
  assert.equal(context._sysSettings.overdueLendingSuspendedUntil, '2026-12-02T03:00:00.000Z');
  assert.equal(context._sysSettings.unrelatedOption, 'preserve');
  assert.equal(elements.get('maintenance-overlay').style.display, 'flex');
  assert.equal(context.noticeUpdates, 1);
  assert.equal(context.cardUpdates, 1);
  assert.match(appSource, /data\.type === 'settings_changed'/);
  assert.doesNotMatch(appSource, /setInterval\(pollOperatingMode, 1000\)/);
  assert.doesNotMatch(appSource, /settings\/meta\?_t=/);
});

test('貸出同期の設定更新日時が変わった場合だけ設定を再取得する', async () => {
  let fetchCount = 0;
  let applyCount = 0;
  const context = {
    _lastSettingsUpdatedAt: '2026-11-01T00:00:00.000Z',
    _settingsRefreshPromise: null,
    _sysSettings: {},
    fetchSettings: async () => {
      fetchCount++;
      context._sysSettings.settingsUpdatedAt = '2026-11-02T00:00:00.000Z';
      return true;
    },
    applySettingsToUI: () => { applyCount++; }
  };
  vm.createContext(context);
  vm.runInContext(
    `${extractAsyncFunction(appSource, '_refreshSettingsIfUpdated')}\nglobalThis.refresh = _refreshSettingsIfUpdated;`,
    context
  );

  await context.refresh('2026-11-02T00:00:00.000Z');
  await context.refresh('2026-11-02T00:00:00.000Z');
  assert.equal(fetchCount, 1);
  assert.equal(applyCount, 1);
  assert.equal(context._lastSettingsUpdatedAt, '2026-11-02T00:00:00.000Z');
});

test('GASと教室PCのリモート設定スキーマが一致し、休止終了日を date として扱う', () => {
  const gasMatch = /^const RS_SCHEMA = \{[\s\S]*?^\};/m.exec(gasSource);
  const nodeMatch = /^const REMOTE_SCHEMA = \{[\s\S]*?^\};/m.exec(remoteSettingsSource);
  assert.ok(gasMatch, 'GAS側のRS_SCHEMAが見つかりません');
  assert.ok(nodeMatch, 'Node側のREMOTE_SCHEMAが見つかりません');
  const context = {};
  vm.runInNewContext(`${gasMatch[0]}\n${nodeMatch[0]}\nglobalThis.schemas = [RS_SCHEMA, REMOTE_SCHEMA];`, context);
  const [gasSchema, nodeSchema] = JSON.parse(JSON.stringify(context.schemas));
  assert.deepEqual(gasSchema, nodeSchema);
  assert.equal(nodeSchema.lendingSuspendedUntil.type, 'date');

  const gasNormalizer = extractFunction(gasSource, '_rsNormalize');
  const nodeDateValidator = extractFunction(remoteSettingsSource, '_isValidRemoteDateOnly');
  const nodeNormalizer = extractFunction(remoteSettingsSource, 'normalizeValue');
  const normalizerContext = {};
  vm.runInNewContext(
    `${gasNormalizer}\n${nodeDateValidator}\n${nodeNormalizer}\nglobalThis.normalizers = [raw => _rsNormalize({ type: 'date' }, raw), raw => normalizeValue({ type: 'date' }, raw)];`,
    normalizerContext
  );
  for (const value of ['2026-12-31', '2026-02-30', '2026/12/31', '', 'unlimited']) {
    const [gasResult, nodeResult] = normalizerContext.normalizers.map(normalize => normalize(value));
    assert.equal(gasResult.ok, nodeResult.ok, value);
    if (gasResult.ok) assert.equal(gasResult.value, nodeResult.value);
  }

  const gasDisplay = extractFunction(gasSource, '_rsDisplay');
  const nodeWireToSetting = extractFunction(remoteSettingsSource, 'toSettingValue');
  const nodeSettingToWire = extractFunction(remoteSettingsSource, 'fromSettingValue');
  const conversionContext = {};
  vm.runInNewContext(
    `${gasDisplay}\n${nodeWireToSetting}\n${nodeSettingToWire}\nglobalThis.gasDisplay = _rsDisplay({ type: 'date' }, 'unlimited');\nglobalThis.toSetting = toSettingValue({ type: 'date' }, 'unlimited');\nglobalThis.fromSetting = fromSettingValue({ type: 'date' }, '');`,
    conversionContext
  );
  assert.equal(conversionContext.gasDisplay, '無期限');
  assert.equal(conversionContext.toSetting, '');
  assert.equal(conversionContext.fromSetting, 'unlimited');
});

test('一時休止中は貸出だけを拒否し、返却は許可する', () => {
  const settings = { lendingSuspended: true, lendingSuspendedUntil: '2099-10-10' };
  const local = createLocalContext(settings);
  const checkoutMessage = local.blockMessage('checkout');
  assert.match(checkoutMessage, /貸出を休止/);
  assert.match(checkoutMessage, /2099年10月10日まで/);
  assert.equal(local.blockMessage('return'), null);

  const gas = createGasContext(settings, '2099-10-10');
  assert.match(gas.blockMessage('checkout'), /貸出を休止/);
  assert.equal(gas.blockMessage('return'), null);

  const unlimited = createLocalContext({ lendingSuspended: true, lendingSuspendedUntil: '' });
  assert.equal(unlimited.blockMessage('checkout').includes('まで'), false);
  assert.equal(unlimited.blockMessage('return'), null);
});

test('メンテナンスは貸出・返却の両方を止め、日付入力の不備は休止を解除しない', () => {
  const maintenance = createLocalContext({ maintenanceMode: true, lendingSuspended: true });
  assert.match(maintenance.blockMessage('checkout'), /メンテナンス/);
  assert.match(maintenance.blockMessage('return'), /メンテナンス/);

  const invalidDate = createLocalContext({ lendingSuspended: true, lendingSuspendedUntil: '2026-02-30' });
  assert.equal(invalidDate.checkActive(
    { lendingSuspended: true, lendingSuspendedUntil: '2026-02-30' },
    new Date(2026, 9, 10, 12)
  ), true);
});

test('管理者・USBコンソールに期限入力があり、貸出休止中は返却を許可しArduino切断時は停止する', () => {
  assert.match(adminHtml, /id="set-lending-suspended-until"/);
  assert.match(adminHtml, /空欄は無期限です/);
  assert.match(adminJs, /lendingSuspendedUntil: document\.getElementById\('set-lending-suspended-until'\)\.value/);
  assert.match(adminHtml, /id="set-overdue-global-suspension-days"[^>]*min="1" max="365"/);
  assert.match(adminHtml, /id="set-overdue-global-suspension-enabled"/);
  assert.match(adminJs, /overdueGlobalSuspensionEnabled: document\.getElementById\('set-overdue-global-suspension-enabled'\)\.checked/);
  assert.match(adminJs, /s\.overdueGlobalSuspensionEnabled !== false/);
  assert.match(adminJs, /overdueGlobalSuspensionDays: clampInt\(document\.getElementById\('set-overdue-global-suspension-days'\)\.value, 1, 365, 7\)/);
  assert.match(remoteConsoleHtml, /id: 'quick-lending-suspended-until'/);
  assert.match(remoteConsoleHtml, /ch\.lendingSuspendedUntil = until/);
  assert.match(remoteConsoleHtml, /type: 'date'/);
  // テストモードは休止・メンテナンス・受付終了・Arduino切断でも操作を塞がない
  assert.match(uiSource, /const effectiveMaint = testMode \? false : maint;/);
  assert.match(uiSource, /const effectiveSusp = testMode \? false : susp;/);
  assert.match(uiSource, /const effectiveArduinoOk = testMode \? true : arduinoOk;/);
  assert.match(uiSource, /const returnDisabled = !canOperate \|\| effectiveMaint \|\| !effectiveArduinoOk;/);
});

test('メンテナンス・貸出停止画面は添付背景をそのまま表示する', () => {
  for (const selector of ['.maintenance-overlay', '.lending-suspended-overlay']) {
    const start = maintenanceCss.indexOf(selector);
    assert.notEqual(start, -1, `${selector} が見つかりません`);
    const end = maintenanceCss.indexOf('\n}', start);
    const block = maintenanceCss.slice(start, end);
    assert.doesNotMatch(block, /background:\s*rgba\(/);
    assert.doesNotMatch(block, /backdrop-filter:\s*blur\(/);
  }
  assert.match(maintenanceCss, /\.system-status-overlay\s*\{[^}]*background:\s*transparent;/s);
});
