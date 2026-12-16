'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const backupSource = fs.readFileSync(path.join(__dirname, '..', 'local-db', 'backup.js'), 'utf8');
const start = backupSource.indexOf('function createBackupJob(');
const end = backupSource.indexOf('\n/* ============================================================', start);
assert.notEqual(start, -1, 'createBackupJob が見つかること');
assert.notEqual(end, -1, 'createBackupJob の終端が見つかること');
const jobSource = backupSource.slice(start, end);

test('定期バックアップの予期しない失敗を記録し、未処理拒否にしない', async () => {
  const errors = [];
  const scheduledCallbacks = [];
  let intervalCallback;
  const context = {
    module: { exports: {} },
    runBackup: async () => { throw new Error('backup subsystem failure'); },
    pruneOldBackups: async () => ({ success: true }),
    setTimeout: callback => { scheduledCallbacks.push(callback); return {}; },
    setInterval: callback => {
      intervalCallback = callback;
      return { unref() {} };
    },
    clearInterval() {},
    Promise
  };
  vm.runInNewContext(`${jobSource}\nglobalThis.createJob = createBackupJob;`, context);

  const job = context.createJob({
    intervalMs: 1000,
    retentionDays: 1,
    maxBackups: 1,
    logger: { warn() {}, error: message => errors.push(message) }
  });
  job.start();
  scheduledCallbacks[0]();
  intervalCallback();
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(errors.length, 2);
  assert.ok(errors.every(message => /定期処理で予期しないエラー/.test(message)));
});
