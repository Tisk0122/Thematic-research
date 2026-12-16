'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const jobSource = fs.readFileSync(path.join(__dirname, '..', 'local-db', 'remote_settings_job.js'), 'utf8');
const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

function extractFunction(source, signature, nextDeclaration) {
  const start = source.indexOf(signature);
  const end = source.indexOf(nextDeclaration, start);
  assert.notEqual(start, -1, `${signature} が見つかること`);
  assert.notEqual(end, -1, `${nextDeclaration} が見つかること`);
  return source.slice(start, end);
}

function createRemoteSettingsJobHarness(overrides = {}) {
  const warnings = [];
  const errors = [];
  const receivedAutoDeps = [];
  const RS = {
    expireOld() {},
    collectReports: () => [],
    getPolicy: () => ({ mode: 'approve' }),
    getState: overrides.getState || (() => ({ mode: 'approve', autoKeys: ['maintenanceMode'] })),
    markReported() {},
    ingestRequest(_raw, options) {
      receivedAutoDeps.push(options.autoDeps);
      return {
        result: 'stored',
        autoApplied: options.autoDeps ? ['maintenanceMode'] : [],
        finished: true,
        id: 'request-1'
      };
    },
    applyCancels() {},
    recordPoll() {},
    REMOTE_SCHEMA: { maintenanceMode: { label: 'メンテナンスモード' } }
  };
  const context = {
    module: { exports: {} },
    Promise,
    Set,
    Date,
    Math,
    require: name => {
      if (name === './remote_settings') return RS;
      if (name === './sync') return { postJson: async () => ({ success: true, requests: [] }) };
      throw new Error(`unexpected module: ${name}`);
    }
  };
  vm.runInNewContext(jobSource, context);
  const job = context.module.exports.createRemoteSettingsJob({
    gasUrl: 'https://example.invalid',
    token: 'test-token',
    post: async () => ({
      success: true,
      requests: [{ changes: { maintenanceMode: true } }],
      cancelIds: []
    }),
    deps: {
      snapshotBefore: async () => ({ success: true }),
      audit: async () => {},
      ...overrides.deps
    },
    onNewPending: overrides.onNewPending,
    logger: {
      info() {},
      warn: message => warnings.push(message),
      error: message => errors.push(message)
    }
  });
  return { job, warnings, errors, receivedAutoDeps };
}

test('設定スナップショットは作成失敗を呼び出し側へ返し、整理失敗と区別する', async () => {
  const snapshotSource = extractFunction(
    serverSource,
    'async function snapshotSettingsBackup(',
    '\n[REC_DIR, LOG_DIR, DATA_DIR, ASSETS_DIR]'
  );
  const warnings = [];
  let pruneCalls = 0;
  const context = {
    buildSettingsExportData: async () => ({ maintenanceMode: true }),
    saveSettingsBackup: async () => ({ success: false, message: 'disk full' }),
    pruneOldSettingsBackups: async () => { pruneCalls++; return { success: true }; },
    slog: (...args) => warnings.push(args)
  };
  vm.runInNewContext(`${snapshotSource}\nglobalThis.snapshot = snapshotSettingsBackup;`, context);

  const failed = await context.snapshot('auto');
  assert.equal(failed.success, false);
  assert.equal(pruneCalls, 0);

  context.saveSettingsBackup = async () => ({ success: true, filename: 'snapshot.json' });
  context.pruneOldSettingsBackups = async () => ({ success: false, message: 'prune failed' });
  const saved = await context.snapshot('auto');
  assert.equal(saved.success, true);
  assert.equal(saved.pruneSucceeded, false);
  assert.ok(warnings.some(args => args[1] === '設定バックアップの古い世代を整理できませんでした'));
});

test('事前バックアップ失敗時は自動適用せず、依頼を承認待ちに残す', async () => {
  const { job, warnings, receivedAutoDeps } = createRemoteSettingsJobHarness({
    deps: { snapshotBefore: async () => ({ success: false, message: 'disk full' }) },
    onNewPending: async () => { throw new Error('notification unavailable'); }
  });

  const result = await job.runOnce({ force: true });

  assert.equal(result.success, true);
  assert.equal(receivedAutoDeps[0], undefined);
  assert.ok(warnings.some(message => /スナップショットを作成できないため承認待ち/.test(message)));
  assert.ok(warnings.some(message => /新規依頼の通知に失敗/.test(message)));
});

test('相乗りポーリングはPromiseの監査失敗を警告し、未処理拒否にしない', async () => {
  const { job, warnings, receivedAutoDeps } = createRemoteSettingsJobHarness({
    deps: {
      snapshotBefore: async () => ({ success: true }),
      audit: async () => { throw new Error('audit disk full'); }
    },
    onNewPending: async () => { throw new Error('notification unavailable'); }
  });
  const delegate = job.createDelegate();

  await delegate.handleResponse({
    success: true,
    requests: [{ changes: { maintenanceMode: true } }],
    cancelIds: []
  }, []);

  assert.equal(receivedAutoDeps[0] !== undefined, true);
  assert.ok(warnings.some(message => /自動適用の監査ログに失敗/.test(message)));
  assert.ok(warnings.some(message => /新規依頼の通知に失敗/.test(message)));
});

test('受信状態の読み込み失敗はジョブ結果とエラーログに記録し、同期例外を漏らさない', async () => {
  const { job, errors } = createRemoteSettingsJobHarness({
    getState: () => { throw new Error('database unavailable'); }
  });

  const result = await job.runOnce({ force: true });

  assert.equal(result.success, false);
  assert.match(result.message, /受信状態を読み込めませんでした: database unavailable/);
  assert.deepEqual(errors, ['[remote-settings] リモート設定の受信状態を読み込めませんでした: database unavailable']);
});
