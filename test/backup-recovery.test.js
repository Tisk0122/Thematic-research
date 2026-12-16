'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-recovery-'));
const dbPath = path.join(tempDir, 'db', 'app.db');
process.env.LOCAL_DB_PATH = dbPath;
process.env.LOCAL_DB_BACKUP_DIR = path.join(tempDir, 'backups');

const Database = require('better-sqlite3');
const db = require('../local-db/db');
const backup = require('../local-db/backup');
let backupFilename;

test('バックアップは稼働DBを変更せず、内容を検査できる', async () => {
  db.prepare(`
    INSERT INTO history
      (id, name, email, device_id, dob, checkout_time, session_id, return_time, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('backup-history', 'Synthetic Student', 'student@example.test', 'CB-01',
    '2010-01-01', '2026-11-08T00:00:00.000Z', 'session', '2026-11-08T01:00:00.000Z', '返却済');

  const analytics = [];
  const result = await backup.runBackup({
    kind: 'auto',
    logger: { info() {}, warn() {} },
    onResult: event => analytics.push(event)
  });
  assert.equal(result.success, true, result.message);
  assert.deepEqual(analytics, [{ kind: 'auto', outcome: 'success' }]);
  backupFilename = result.filename;

  const inspected = await backup.inspectBackup(backupFilename, 'internal');
  assert.equal(inspected.counts.history, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM history').get().count, 1);
  assert.deepEqual(db.pragma('integrity_check'), [{ integrity_check: 'ok' }]);
});

test('破損バックアップの復元を拒否し、現在のDBを保持する', async () => {
  const corruptName = 'app-20261108-100000.db';
  fs.writeFileSync(backup.resolveBackupPath(corruptName, 'internal'), 'not a SQLite database');

  await assert.rejects(
    backup.prepareDatabaseRestore(corruptName, 'internal'),
    error => ['SQLITE_NOTADB', 'INVALID_RESTORE_DATABASE'].includes(error.code)
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM history').get().count, 1);
});

test('復元は検証済みスナップショットに戻し、後から加えたデータを混ぜない', async () => {
  db.prepare('INSERT INTO users (email, name) VALUES (?, ?)').run('later@example.test', 'Later Student');

  const prepared = await backup.prepareDatabaseRestore(backupFilename, 'internal');
  assert.equal(prepared.success, true, prepared.message);
  prepared.activate();

  const restored = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    assert.equal(restored.prepare('SELECT COUNT(*) AS count FROM history WHERE id = ?').get('backup-history').count, 1);
    assert.equal(restored.prepare('SELECT COUNT(*) AS count FROM users WHERE email = ?').get('later@example.test').count, 0);
    assert.deepEqual(restored.pragma('integrity_check'), [{ integrity_check: 'ok' }]);
  } finally {
    restored.close();
  }
});

test.after(() => {
  if (db.open) db.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});
