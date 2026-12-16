'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  applySettingsTransaction,
  validateLocalSettings,
  withSettingsTransactionLock
} = require('../lib/settings-transaction');

function createHarness(overrides = {}) {
  const calls = [];
  const previousLocal = { assetConfig: { old: false }, captureDeviceId: 'old-device' };
  const previousSettings = { maintenanceMode: true };
  const deps = {
    assetConfig: { new: true },
    captureDeviceId: 'new-device',
    remoteSettings: { maintenanceMode: false },
    readLocalConfig: async () => previousLocal,
    writeLocalConfig: async value => calls.push(['local', value]),
    getSettings: async () => previousSettings,
    applySettings: async value => calls.push(['settings', value]),
    createSafetyBackup: async () => ({ success: true }),
    logger: { error() {} },
    ...overrides
  };
  return { calls, deps, previousLocal, previousSettings };
}

test('settings import does not mutate data when safety backup fails', async () => {
  const { calls, deps } = createHarness({
    createSafetyBackup: async () => ({ success: false, message: 'disk full' })
  });

  const result = await applySettingsTransaction(deps);

  assert.equal(result.status, 503);
  assert.equal(result.body.code, 'SETTINGS_IMPORT_BACKUP_FAILED');
  assert.deepEqual(calls, []);
});

test('settings import stops when safety backup throws', async () => {
  const { calls, deps } = createHarness({
    createSafetyBackup: async () => { throw new Error('disk unavailable'); }
  });

  const result = await applySettingsTransaction(deps);

  assert.equal(result.status, 503);
  assert.equal(result.body.code, 'SETTINGS_IMPORT_BACKUP_FAILED');
  assert.deepEqual(calls, []);
});

test('settings transaction reports pre-apply validation exceptions without mutating settings', async () => {
  const { calls, deps } = createHarness({
    validateBeforeApply: async () => { throw new Error('database unavailable'); }
  });

  const result = await applySettingsTransaction(deps);

  assert.equal(result.status, 500);
  assert.equal(result.body.code, 'SETTINGS_IMPORT_FAILED');
  assert.deepEqual(calls, []);
});

test('settings import does not write local config when settings validation fails', async () => {
  const { calls, deps, previousLocal, previousSettings } = createHarness({
    applySettings: async value => {
      calls.push(['settings', value]);
      if (value.maintenanceMode === false) {
        const error = new Error('invalid settings');
        error.code = 'INVALID_SETTINGS';
        throw error;
      }
    }
  });

  const result = await applySettingsTransaction(deps);

  assert.equal(result.status, 400);
  assert.equal(result.body.code, 'INVALID_SETTINGS');
  assert.deepEqual(calls, [['settings', { maintenanceMode: false }]]);
});

test('settings import rolls back settings when the local config write fails', async () => {
  const { calls, deps, previousLocal, previousSettings } = createHarness({
    writeLocalConfig: async value => {
      calls.push(['local', value]);
      if (value.assetConfig.new) throw new Error('disk unavailable');
    }
  });

  const result = await applySettingsTransaction(deps);

  assert.equal(result.status, 500);
  assert.equal(result.body.code, 'SETTINGS_IMPORT_FAILED');
  assert.equal(result.body.partial, false);
  assert.deepEqual(calls, [
    ['settings', { maintenanceMode: false }],
    ['local', { assetConfig: { new: true }, captureDeviceId: 'new-device' }],
    ['settings', previousSettings],
    ['local', previousLocal]
  ]);
});

test('settings import reports partial state if compensation fails', async () => {
  const { deps } = createHarness({
    writeLocalConfig: async value => {
      if (value.assetConfig.new || value.assetConfig.old === false) throw new Error('disk unavailable');
    }
  });

  const result = await applySettingsTransaction(deps);

  assert.equal(result.status, 500);
  assert.equal(result.body.code, 'SETTINGS_IMPORT_PARTIAL');
  assert.equal(result.body.partial, true);
});

test('local settings reject malformed asset maps and non-string capture device ids', () => {
  assert.match(validateLocalSettings({ assetConfig: [] }), /オブジェクト/);
  assert.match(validateLocalSettings({ assetConfig: { camera: 'false' } }), /項目/);
  assert.match(validateLocalSettings({ captureDeviceId: 1 }), /文字列/);
  assert.equal(validateLocalSettings({ assetConfig: { camera: false }, captureDeviceId: '' }), null);
});

test('settings update reports a partial outcome if its follow-up side effect fails', async () => {
  const { deps } = createHarness({
    createSafetyBackup: undefined,
    afterApply: async () => { throw new Error('test storage unavailable'); },
    operation: 'SETTINGS_UPDATE'
  });

  const result = await applySettingsTransaction(deps);

  assert.equal(result.status, 500);
  assert.equal(result.body.code, 'SETTINGS_UPDATE_PARTIAL');
  assert.equal(result.body.partial, true);
});

test('settings mutations are serialized across callers', async () => {
  const order = [];
  let releaseFirst;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  const first = withSettingsTransactionLock(async () => {
    order.push('first-start');
    await firstGate;
    order.push('first-end');
  });
  const second = withSettingsTransactionLock(async () => {
    order.push('second');
  });

  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order, ['first-start']);
  releaseFirst();
  await Promise.all([first, second]);
  assert.deepEqual(order, ['first-start', 'first-end', 'second']);
});
