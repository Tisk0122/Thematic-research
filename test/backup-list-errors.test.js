'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const test = require('node:test');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-list-errors-'));
const previousBackupDir = process.env.LOCAL_DB_BACKUP_DIR;
const previousSettingsBackupDir = process.env.SETTINGS_BACKUP_DIR;
process.env.LOCAL_DB_BACKUP_DIR = path.join(tempDir, 'backups');
process.env.SETTINGS_BACKUP_DIR = path.join(tempDir, 'settings-backups');

const dbPath = require.resolve('../local-db/db');
const dbStub = new Module(dbPath, module);
dbStub.filename = dbPath;
dbStub.loaded = true;
dbStub.exports = {};
require.cache[dbPath] = dbStub;

const backup = require('../local-db/backup');

test('backup listings distinguish missing directories from filesystem errors', async () => {
  assert.deepEqual(await backup.listBackups(), []);
  assert.deepEqual(await backup.listSettingsBackups(), []);

  const notDirectory = path.join(tempDir, 'not-a-directory');
  fs.writeFileSync(notDirectory, 'file');
  backup.setBackupTargetDirs({
    backupsDir: notDirectory,
    settingsBackupsDir: notDirectory
  });

  await assert.rejects(backup.listBackups(), error => error.code === 'ENOTDIR');
  await assert.rejects(backup.listSettingsBackups(), error => error.code === 'ENOTDIR');
});

test('settings backups are written atomically and remain readable', async () => {
  backup.setBackupTargetDirs(null);
  const saved = await backup.saveSettingsBackup({ maintenanceMode: true }, {
    logger: { info() {}, warn() {}, error() {} }
  });
  assert.equal(saved.success, true, saved.message);

  const entries = fs.readdirSync(process.env.SETTINGS_BACKUP_DIR);
  assert.deepEqual(entries, [saved.filename]);
  const listed = await backup.listSettingsBackups();
  assert.deepEqual(listed[0].content, { maintenanceMode: true });
});

test('failed database backup reports when its partial file cannot be removed', async () => {
  const backupDir = path.join(tempDir, 'failed-backups');
  backup.setBackupTargetDirs({ backupsDir: backupDir, settingsBackupsDir: path.join(tempDir, 'settings') });
  const warnings = [];
  const originalRm = fs.promises.rm;
  fs.promises.rm = async (target, options) => {
    if (String(target).startsWith(backupDir)) {
      const error = new Error('cleanup denied');
      error.code = 'EACCES';
      throw error;
    }
    return originalRm.call(fs.promises, target, options);
  };
  try {
    const result = await backup.runBackup({
      logger: { info() {}, warn: message => warnings.push(message) }
    });
    assert.equal(result.success, false);
    assert.ok(warnings.some(message => /不完全なバックアップを削除できません/.test(message)));
  } finally {
    fs.promises.rm = originalRm;
    backup.setBackupTargetDirs(null);
  }
});

test.after(() => {
  backup.setBackupTargetDirs(null);
  if (previousBackupDir === undefined) delete process.env.LOCAL_DB_BACKUP_DIR;
  else process.env.LOCAL_DB_BACKUP_DIR = previousBackupDir;
  if (previousSettingsBackupDir === undefined) delete process.env.SETTINGS_BACKUP_DIR;
  else process.env.SETTINGS_BACKUP_DIR = previousSettingsBackupDir;
  fs.rmSync(tempDir, { recursive: true, force: true });
});
