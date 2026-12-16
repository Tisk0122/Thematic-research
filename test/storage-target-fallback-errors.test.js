'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const start = source.indexOf('async function _refreshStorageTargetCore(initial)');
const end = source.indexOf('\n// USB/SD', start);
const refreshSource = source.slice(start, end);

function createHarness({ externalRoot = null, detectedRoot = null, mkdir }) {
  const messages = [];
  const mkdirCalls = [];
  let backupDirs = {
    backupsDir: 'internal-backups',
    settingsBackupsDir: 'internal-settings-backups'
  };
  let migrationStarted = false;
  const context = {
    EXTERNAL_ROOT: externalRoot,
    _usingSdCard: !!externalRoot,
    REC_DIR: externalRoot ? path.join(externalRoot, 'recordings') : 'internal-recordings',
    INTERNAL_REC_DIR: 'internal-recordings',
    INTERNAL_BACKUPS_DIR: 'internal-backups',
    INTERNAL_SETTINGS_BACKUPS_DIR: 'internal-settings-backups',
    externalStorage: { detect: async () => ({ found: !!detectedRoot, root: detectedRoot }) },
    fsp: {
      mkdir: async (target, options) => {
        mkdirCalls.push(target);
        await mkdir(target, options);
      }
    },
    path,
    setBackupTargetDirs: dirs => { backupDirs = dirs; },
    getBackupDir: () => backupDirs.backupsDir,
    getSettingsBackupDir: () => backupDirs.settingsBackupsDir,
    _storageDiagWarn: async () => {},
    slog: (level, message) => messages.push({ level, message }),
    analyticsLog: { record() {} },
    _migrateInternalToExternal: async () => { migrationStarted = true; },
    _broadcastSse() {},
    _getOperatingModeSsePayload: () => ({}),
    console
  };
  vm.runInNewContext(`${refreshSource}\nglobalThis.refresh = _refreshStorageTargetCore;`, context);
  return {
    context,
    messages,
    mkdirCalls,
    migrationStarted: () => migrationStarted
  };
}

test('external storage setup failure falls back to internal paths without starting external migration', async () => {
  const { context, messages, mkdirCalls, migrationStarted } = createHarness({
    detectedRoot: 'external',
    mkdir: async target => {
      if (target === path.join('external', 'recordings')) {
        throw Object.assign(new Error('read-only filesystem'), { code: 'EROFS' });
      }
    }
  });

  assert.equal(await context.refresh(true), false);

  assert.equal(context.EXTERNAL_ROOT, null);
  assert.equal(context.REC_DIR, 'internal-recordings');
  assert.deepEqual(mkdirCalls.slice(1), [
    'internal-recordings',
    'internal-backups',
    'internal-settings-backups'
  ]);
  assert.equal(migrationStarted(), false);
  assert.ok(messages.some(entry => entry.message.includes('外部ストレージへの書き込みに失敗')));
});

test('storage refresh fails explicitly when the internal fallback is not writable', async () => {
  const { context, messages } = createHarness({
    externalRoot: 'previous-external',
    detectedRoot: null,
    mkdir: async target => {
      if (target === 'internal-recordings') {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
    }
  });

  await assert.rejects(context.refresh(false), /permission denied/);
  assert.equal(context.EXTERNAL_ROOT, null);
  assert.ok(messages.some(entry => entry.message.includes('保存先ディレクトリの作成に失敗')));
});
