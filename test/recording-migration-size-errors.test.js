'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const start = source.indexOf('async function _migrateInternalToExternal()');
const end = source.indexOf('\n// 管理画面（録画データ / バックアップ', start);
const migrationSource = source.slice(start, end);

test('recording migration reports size inspection errors instead of claiming files are already copied', async () => {
  const destination = path.join('external', 'recordings', 'session-1');
  const warnings = [];
  let copied = false;
  let sourceDeleted = false;
  const migrationStats = {};
  const context = {
    EXTERNAL_ROOT: 'external',
    REC_DIR: path.join('external', 'recordings'),
    INTERNAL_REC_DIR: 'internal-recordings',
    _migrating: new Set(),
    _migrateStats: migrationStats,
    MIGRATE_FRESH_MS: 60_000,
    MIGRATE_PHASE_LABELS: { prep: '準備', recordings: '録画', backups: 'バックアップ' },
    _getInternalMigrationCandidates: async () => ({
      recordings: [{
        folder: path.join('internal-recordings', 'session-1'),
        sessionId: 'session-1',
        mtime: Date.now() - 120_000
      }],
      dbBackups: [],
      settingsBackups: []
    }),
    fs: { existsSync: () => true },
    fsp: {
      rm: async target => {
        if (target === path.join('internal-recordings', 'session-1')) sourceDeleted = true;
      },
      mkdir: async () => {}
    },
    _dirSize: async dir => {
      if (dir === destination) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      return 128;
    },
    _copyTree: async () => { copied = true; },
    getBackupDir: () => 'external-backups',
    getSettingsBackupDir: () => 'external-settings-backups',
    path,
    Date,
    slog: (level, message) => warnings.push({ level, message }),
    console
  };
  vm.runInNewContext(`${migrationSource}\nglobalThis.migrate = _migrateInternalToExternal;`, context);

  await context.migrate();

  assert.equal(migrationStats.failed, 1);
  assert.equal(migrationStats.skipped, 0);
  assert.equal(sourceDeleted, false);
  assert.equal(copied, false);
  assert.match(migrationStats.summary, /失敗 1件/);
  assert.ok(warnings.some(entry => entry.message.includes('サイズ確認失敗')));
});
