'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function extractFunction(source, name) {
  const match = new RegExp('^(?:async\\s+)?function\\s+' + name + '\\s*\\(', 'm').exec(source);
  assert.ok(match, `${name} がソースに見つかりません`);
  const lines = source.slice(match.index).split('\n');
  const extracted = [];
  let depth = 0;
  for (const line of lines) {
    extracted.push(line);
    depth += (line.match(/{/g) || []).length;
    depth -= (line.match(/}/g) || []).length;
    if (depth === 0) break;
  }
  return extracted.join('\n');
}

const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const adminSource = fs.readFileSync(path.join(__dirname, '..', 'js', 'admin.js'), 'utf8');

test('移行対象の抽出は新規ファイルと完全コピー済みファイルを転送対象から除外する', async () => {
  const internalRec = path.join('internal', 'recordings');
  const externalRec = path.join('external', 'recordings');
  const internalBackups = path.join('internal', 'backups');
  const internalSettingsBackups = path.join('internal', 'settings');
  const sizes = new Map();
  const existingPaths = new Set();
  const backupFiles = new Map([
    [internalBackups, [
      { name: 'db-pending', size: 12, mtimeMs: 1000 },
      { name: 'db-copied', size: 20, mtimeMs: 1000 },
      { name: 'db-fresh', size: 8, mtimeMs: 99000 }
    ]],
    [internalSettingsBackups, [
      { name: 'settings-pending', size: 14, mtimeMs: 1000 }
    ]]
  ]);
  const recordingFolders = [
    { sessionId: 'pending', folder: path.join(internalRec, 'pending'), mtime: 1000 },
    { sessionId: 'copied', folder: path.join(internalRec, 'copied'), mtime: 1000 },
    { sessionId: 'fresh', folder: path.join(internalRec, 'fresh'), mtime: 99000 }
  ];
  sizes.set(recordingFolders[0].folder, 100);
  sizes.set(path.join(externalRec, 'copied'), 200);
  sizes.set(recordingFolders[1].folder, 200);

  const context = {
    Date,
    Promise,
    path,
    fs: { existsSync: value => existingPaths.has(value) },
    fsp: {
      stat: async value => {
        if (value === path.join('external', 'backups', 'db-copied')) return { size: 20 };
        throw new Error('not found');
      }
    },
    INTERNAL_REC_DIR: internalRec,
    REC_DIR: externalRec,
    INTERNAL_BACKUPS_DIR: internalBackups,
    INTERNAL_SETTINGS_BACKUPS_DIR: internalSettingsBackups,
    MIGRATE_FRESH_MS: 60000,
    RECORDING_COPY_CACHE_MS: 5000,
    _recordingCopyCache: new Map(),
    BACKUP_NAME_RE: /^db-/,
    SETTINGS_BACKUP_NAME_RE: /^settings-/,
    getBackupDir: () => path.join('external', 'backups'),
    getSettingsBackupDir: () => path.join('external', 'settings'),
    _collectRecordingFoldersIn: async () => recordingFolders,
    _listStableBackupFiles: async dir => backupFiles.get(dir) || [],
    _dirSize: async dir => {
      if (!sizes.has(dir)) throw new Error('unavailable');
      return sizes.get(dir);
    }
  };
  existingPaths.add(path.join(externalRec, 'copied'));
  vm.createContext(context);
  vm.runInContext([
    extractFunction(serverSource, '_hasCompleteRecordingCopy'),
    extractFunction(serverSource, '_hasCompleteBackupCopy'),
    extractFunction(serverSource, '_getInternalMigrationCandidates'),
    'globalThis.getCandidates = _getInternalMigrationCandidates;'
  ].join('\n\n'), context);

  const transferCandidates = await context.getCandidates({ now: 100000 });
  assert.deepEqual(
    JSON.parse(JSON.stringify(transferCandidates)),
    {
      recordings: [recordingFolders[0]],
      dbBackups: [backupFiles.get(internalBackups)[0]],
      settingsBackups: [backupFiles.get(internalSettingsBackups)[0]]
    }
  );

  const pendingCandidates = await context.getCandidates({ includeFresh: true, now: 100000 });
  assert.deepEqual(
    JSON.parse(JSON.stringify(pendingCandidates)),
    {
      recordings: [recordingFolders[0], recordingFolders[2]],
      dbBackups: [backupFiles.get(internalBackups)[0], backupFiles.get(internalBackups)[2]],
      settingsBackups: [backupFiles.get(internalSettingsBackups)[0]]
    }
  );
});

function createAdminMigrationContext() {
  const elements = new Map();
  for (const id of [
    'storage-progress-card', 'storage-progress-title', 'storage-progress-detail',
    'storage-progress-current', 'storage-progress-meta', 'storage-progress-done',
    'storage-progress-bar', 'migrate-float', 'migrate-float-status',
    'migrate-float-detail', 'migrate-float-current', 'migrate-float-bar',
    'migrate-float-meta'
  ]) {
    elements.set(id, {
      style: { display: id === 'migrate-float' ? 'none' : '', visibility: 'hidden', width: '' },
      textContent: '',
      className: '',
      setAttribute(name, value) { this[name] = value; }
    });
  }
  let now = 100000;
  let apiResponse = { migration: { running: false, total: 0 } };
  class TestDate extends Date {
    static now() { return now; }
  }
  const context = {
    Date: TestDate,
    Number,
    Math,
    console: { warn: () => { } },
    document: { getElementById: id => elements.get(id) || null },
    applyStorageStatusEverywhere: () => { },
    showToast: () => { },
    apiJson: async () => apiResponse
  };
  vm.createContext(context);
  vm.runInContext([
    'let migrateFloatPollInFlight = false;',
    'let storageStatusPollInFlight = false;',
    'let migrationStatusPollInFlight = false;',
    'let migrationStatusLastSuccessAt = 0;',
    'let migrationStatusFailureReported = false;',
    'const MIGRATION_STATUS_STALE_MS = 10000;',
    'let _lastStorageExternal = null;',
    'let _lastMigrateRunning = null;',
    extractFunction(adminSource, 'renderMigrationProgress'),
    extractFunction(adminSource, 'renderMigrateFloatProgress'),
    extractFunction(adminSource, 'pollMigrationStatus'),
    extractFunction(adminSource, 'pollStorageStatus'),
    extractFunction(adminSource, 'pollMigrateFloat'),
    'globalThis.api = { render: renderMigrationProgress, poll: pollMigrateFloat, pollStorage: pollStorageStatus };'
  ].join('\n\n'), context);
  return {
    context,
    elements,
    setNow: value => { now = value; },
    setResponse: value => { apiResponse = value; },
    setApiJson: value => { context.apiJson = value; }
  };
}

test('移行進捗UIは0件・不正状態を表示せず、完了時は正しいラベルに切り替わる', async () => {
  const env = createAdminMigrationContext();
  const float = env.elements.get('migrate-float');
  const card = env.elements.get('storage-progress-card');

  await env.context.api.poll();
  assert.equal(float.style.display, 'none');
  env.context.api.render({ running: true, total: 0, done: 0 });
  assert.equal(card.style.visibility, 'hidden');
  assert.equal(card['aria-hidden'], 'true');

  env.setResponse({ migration: { running: true, phase: 'recordings', phaseLabel: '録画ファイルを移行中', total: 2, done: 1, skipped: 0, failed: 0 } });
  await env.context.api.poll();
  assert.equal(float.style.display, '');
  assert.equal(env.elements.get('migrate-float-status').textContent, '移行中');

  env.setResponse({ migration: { running: false, finishedAt: 100000, summary: '録画 1件を移行しました', total: 2, failed: 0 } });
  await env.context.api.poll();
  assert.equal(env.elements.get('migrate-float-status').textContent, '完了');

  env.setNow(105000);
  await env.context.api.poll();
  assert.equal(float.style.display, 'none');
  env.context.api.render({ running: false, total: 1, finishedAt: 100000, summary: '完了', failed: 0 });
  assert.equal(card.style.visibility, 'hidden');
  assert.equal(card['aria-hidden'], 'true');
});

test('録画タブの進捗もAPIが長時間失敗したら非表示にする', async () => {
  const env = createAdminMigrationContext();
  const card = env.elements.get('storage-progress-card');
  env.setResponse({ externalStorage: true, migration: { running: true, total: 1, done: 0 } });
  await env.context.api.pollStorage();
  assert.equal(card.style.visibility, 'visible');
  assert.equal(card['aria-hidden'], 'false');

  env.setNow(111000);
  env.setApiJson(async () => { throw new Error('offline'); });
  await env.context.api.pollStorage();
  assert.equal(card.style.visibility, 'hidden');
  assert.equal(card['aria-hidden'], 'true');
});

test('進捗APIの失敗が続いた場合に浮遊表示を隠し、ポーリングを多重化しない', async () => {
  const env = createAdminMigrationContext();
  let resolveRequest;
  let calls = 0;
  env.setApiJson(() => {
    calls++;
    if (calls === 1) return new Promise(resolve => { resolveRequest = resolve; });
    return Promise.reject(new Error('offline'));
  });
  const firstPoll = env.context.api.poll();
  await env.context.api.poll();
  assert.equal(calls, 1);

  resolveRequest({ migration: { running: true, total: 1, done: 0 } });
  await firstPoll;
  assert.equal(env.elements.get('migrate-float').style.display, '');

  env.setNow(111000);
  await env.context.api.poll();
  assert.equal(env.elements.get('migrate-float').style.display, 'none');
});

function createServerMigrationContext(candidates, existsSync) {
  const context = {
    Date,
    Math,
    path,
    fs: { existsSync },
    EXTERNAL_ROOT: 'external',
    REC_DIR: path.join('external', 'recordings'),
    INTERNAL_REC_DIR: path.join('internal', 'recordings'),
    _migrating: new Set(),
    _migrateStats: {
      running: false, phase: '', phaseLabel: '', current: '', currentKind: '',
      done: 0, total: 0, skipped: 0, failed: 0, summary: '', startedAt: 0, finishedAt: 0
    },
    _getInternalMigrationCandidates: async () => candidates,
    slog: () => { }
  };
  vm.createContext(context);
  vm.runInContext([
    extractFunction(serverSource, '_migrateInternalToExternal'),
    'globalThis.runMigration = _migrateInternalToExternal;'
  ].join('\n\n'), context);
  return context;
}

test('移行候補が0件なら進捗状態を開始しない', async () => {
  const context = createServerMigrationContext(
    { recordings: [], dbBackups: [], settingsBackups: [] },
    () => false
  );
  await context.runMigration();
  assert.equal(context._migrateStats.running, false);
  assert.equal(context._migrateStats.total, 0);
  assert.equal(context._migrateStats.finishedAt, 0);
  assert.equal(context._migrating.has('running'), false);
});

test('移行中の予期しない例外でも進捗を失敗状態で終了させる', async () => {
  const context = createServerMigrationContext(
    {
      recordings: [{ sessionId: 'demo', folder: path.join('internal', 'recordings', 'demo'), mtime: 0 }],
      dbBackups: [],
      settingsBackups: []
    },
    () => { throw new Error('USB unavailable'); }
  );
  await context.runMigration();
  assert.equal(context._migrateStats.running, false);
  assert.equal(context._migrateStats.failed, 1);
  assert.match(context._migrateStats.summary, /移行を中断しました/);
  assert.ok(context._migrateStats.finishedAt > 0);
  assert.equal(context._migrating.has('running'), false);
});
