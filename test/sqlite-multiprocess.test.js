'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dls-sqlite-processes-'));
process.env.LOCAL_DB_PATH = path.join(directory, 'app.db');
process.env.LOCAL_DB_BACKUP_DIR = path.join(directory, 'backups');
const db = require('../local-db/db');
const LDB = require('../local-db/lending');
const projectRoot = path.join(__dirname, '..');
db.prepare('INSERT INTO settings (id, data_json, updated_at, updated_by) VALUES (1, ?, ?, ?)')
  .run(JSON.stringify({
    ...LDB.DEFAULT_SETTINGS,
    testMode: true
  }), new Date().toISOString(), 'test');

function spawnWorker(source, env = {}) {
  return spawn(process.execPath, ['-e', source], {
    env: { ...process.env, PROJECT_ROOT: projectRoot, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
}

function collect(worker) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    worker.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    worker.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    worker.once('error', reject);
    worker.once('close', (code) => {
      if (code !== 0) return reject(new Error(`Worker exited ${code}: ${stderr}`));
      try {
        resolve(JSON.parse(stdout.trim()));
      } catch (error) {
        reject(new Error(`Invalid worker output: ${stdout}\n${stderr}\n${error.message}`));
      }
    });
  });
}

async function waitForFiles(files, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (files.every(file => fs.existsSync(file))) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for workers: ${files.filter(file => !fs.existsSync(file)).join(', ')}`);
}

async function runBarrierWorkers(operation, count) {
  const startPath = path.join(directory, `${operation}-start`);
  const readyPaths = Array.from({ length: count }, (_, i) =>
    path.join(directory, `${operation}-${i}-ready`)
  );
  const workerSource = `
    const fs = require('node:fs');
    const path = require('node:path');
    const LDB = require(path.join(process.env.PROJECT_ROOT, 'local-db/lending'));
    const workerId = Number(process.env.WORKER_ID);
    fs.writeFileSync(process.env.READY_PATH, 'ready');
    const deadline = Date.now() + 10000;
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    (async () => {
      while (!fs.existsSync(process.env.START_PATH)) {
        if (Date.now() > deadline) throw new Error('start barrier timed out');
        await wait(5);
      }
      const result = process.env.OPERATION === 'checkout'
        ? LDB.checkout({
          name: 'Process Student ' + workerId,
          email: 'process-' + workerId + '@example.test',
          dob: '2010-01-01',
          grade: '2年生',
          className: 'A',
          attendanceNumber: '1',
          deviceId: 'CB-01',
          sessionId: 'process-' + workerId
        })
        : LDB.returnComplete({ loanId: process.env.LOAN_ID });
      process.stdout.write(JSON.stringify(result));
    })().catch(error => {
      console.error(error.stack || error.message);
      process.exitCode = 1;
    });
  `;
  const workers = readyPaths.map((readyPath, index) => spawnWorker(workerSource, {
    OPERATION: operation,
    WORKER_ID: String(index),
    READY_PATH: readyPath,
    START_PATH: startPath,
    LOAN_ID: process.env.LOAN_ID || ''
  }));
  const resultsPromise = Promise.all(workers.map(collect));
  await waitForFiles(readyPaths);
  fs.writeFileSync(startPath, 'go');
  return resultsPromise;
}

test('複数プロセスの同一端末貸出は一件だけ確定する', async () => {
  db.exec('DELETE FROM active_loans; DELETE FROM history; DELETE FROM blacklist;');

  const results = await runBarrierWorkers('checkout', 4);
  assert.equal(results.filter(result => result.success).length, 1, JSON.stringify(results));
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM active_loans WHERE device_id = ?').get('CB-01').count, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM history WHERE device_id = ?').get('CB-01').count, 1);
  assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
});

test('複数プロセスの同一貸出返却は一度だけ成功し、延滞ペナルティも重複しない', async () => {
  db.exec('DELETE FROM active_loans; DELETE FROM history; DELETE FROM users; DELETE FROM blacklist;');
  db.prepare(`
    INSERT INTO active_loans (id, name, email, device_id, dob, checkout_time, session_id, return_verify_required)
    VALUES (?, ?, ?, ?, ?, ?, ?, 0)
  `).run('shared-return', 'Overdue Process Student', 'overdue-process@example.test',
    'CB-02', '2010-01-01', '2000-01-01T00:00:00.000Z', 'shared-session');
  db.prepare(`
    INSERT INTO history (id, name, email, device_id, dob, checkout_time, session_id, return_time, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, '', '貸出中')
  `).run('shared-return', 'Overdue Process Student', 'overdue-process@example.test',
    'CB-02', '2010-01-01', '2000-01-01T00:00:00.000Z', 'shared-session');

  process.env.LOAN_ID = 'shared-return';
  let results;
  try {
    results = await runBarrierWorkers('return', 2);
  } finally {
    delete process.env.LOAN_ID;
  }

  assert.equal(results.filter(result => result.success).length, 1, JSON.stringify(results));
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM active_loans WHERE id = ?').get('shared-return').count, 0);
  assert.equal(db.prepare('SELECT status FROM history WHERE id = ?').get('shared-return').status, '延滞返却');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM blacklist WHERE email = ?').get('overdue-process@example.test').count, 1);
  assert.equal(db.prepare('SELECT penalty_count FROM users WHERE email = ?').get('overdue-process@example.test').penalty_count, 1);
  assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
});

test('SQLiteのロック待ちが期限切れの場合はSQLITE_BUSYとして明示される', async () => {
  const heldPath = path.join(directory, 'writer-held');
  const releasePath = path.join(directory, 'writer-release');
  const holdWorker = spawnWorker(`
    const fs = require('node:fs');
    const path = require('node:path');
    const db = require(path.join(process.env.PROJECT_ROOT, 'local-db/db'));
    db.exec('BEGIN IMMEDIATE');
    fs.writeFileSync(process.env.HELD_PATH, 'held');
    const wait = new Int32Array(new SharedArrayBuffer(4));
    const deadline = Date.now() + 10000;
    while (!fs.existsSync(process.env.RELEASE_PATH) && Date.now() < deadline) {
      Atomics.wait(wait, 0, 0, 20);
    }
    if (!fs.existsSync(process.env.RELEASE_PATH)) throw new Error('writer release timed out');
    db.exec('COMMIT');
    process.stdout.write(JSON.stringify({ committed: true }));
    db.close();
  `, { HELD_PATH: heldPath, RELEASE_PATH: releasePath });
  const holdResult = collect(holdWorker);
  await waitForFiles([heldPath]);

  const contentionWorker = spawnWorker(`
    const path = require('node:path');
    const db = require(path.join(process.env.PROJECT_ROOT, 'local-db/db'));
    db.pragma('busy_timeout = 100');
    try {
      db.prepare("INSERT INTO users (email, name) VALUES ('busy@example.test', 'Busy')").run();
      process.stdout.write(JSON.stringify({ busy: false }));
    } catch (error) {
      process.stdout.write(JSON.stringify({ busy: error.code === 'SQLITE_BUSY', code: error.code }));
    }
    db.close();
  `);
  let contention;
  try {
    contention = await collect(contentionWorker);
  } finally {
    fs.writeFileSync(releasePath, 'release');
  }
  await holdResult;

  assert.deepEqual(contention, { busy: true, code: 'SQLITE_BUSY' });
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM users WHERE email = ?').get('busy@example.test').count, 0);
  assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
});

test('トランザクション中にプロセスが終了した場合は未確定の更新をロールバックする', async () => {
  const markerPath = path.join(directory, 'transaction-open');
  const worker = spawnWorker(`
    const fs = require('node:fs');
    const path = require('node:path');
    const db = require(path.join(process.env.PROJECT_ROOT, 'local-db/db'));
    db.exec('BEGIN IMMEDIATE');
    db.prepare("INSERT INTO users (email, name) VALUES ('crash@example.test', 'Crash')").run();
    fs.writeFileSync(process.env.MARKER_PATH, 'open');
    process.exit(0);
  `, { MARKER_PATH: markerPath });
  const resultPromise = collect(worker);
  const exitAssertion = assert.rejects(resultPromise, /Invalid worker output/);
  await waitForFiles([markerPath]);
  await exitAssertion;

  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM users WHERE email = ?').get('crash@example.test').count, 0);
  assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
});

test('1万件の合成履歴を取得・バックアップして件数と整合性を保つ', async (t) => {
  db.exec('DELETE FROM active_loans; DELETE FROM history;');
  const insert = db.prepare(`
    INSERT INTO history (id, name, email, device_id, dob, checkout_time, session_id, return_time, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const startMemory = process.memoryUsage().heapUsed;
  const insertStart = performance.now();
  db.transaction(() => {
    for (let i = 0; i < 10000; i++) {
      const day = String((i % 28) + 1).padStart(2, '0');
      insert.run(
        `volume-${i}`,
        `Student ${i % 300}`,
        `student-${i % 300}@example.test`,
        `CB-${String((i % 12) + 1).padStart(2, '0')}`,
        '2010-01-01',
        `2025-01-${day}T08:00:00.000Z`,
        `volume-session-${i}`,
        `2025-01-${day}T16:00:00.000Z`,
        '返却済'
      );
    }
  })();
  const insertMs = performance.now() - insertStart;

  const queryStart = performance.now();
  const rows = LDB.getHistory().history;
  const queryMs = performance.now() - queryStart;
  const queryHeapDelta = process.memoryUsage().heapUsed - startMemory;
  assert.equal(rows.length, 10000);
  assert.equal(rows[0].id, 'volume-9999');

  const backupPath = path.join(directory, 'volume-backup.db');
  const backupStart = performance.now();
  await db.backup(backupPath);
  const backupMs = performance.now() - backupStart;
  const backupSizeBytes = fs.statSync(backupPath).size;
  const Database = require('better-sqlite3');
  const restored = new Database(backupPath, { readonly: true });
  try {
    assert.equal(restored.prepare('SELECT COUNT(*) AS count FROM history').get().count, 10000);
    assert.equal(restored.pragma('integrity_check', { simple: true }), 'ok');
  } finally {
    restored.close();
  }
  t.diagnostic(JSON.stringify({
    rows: rows.length,
    insertMs: Number(insertMs.toFixed(1)),
    queryMs: Number(queryMs.toFixed(1)),
    backupMs: Number(backupMs.toFixed(1)),
    backupSizeBytes,
    queryHeapDeltaBytes: queryHeapDelta
  }));
  assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
});

test.after(() => {
  db.close();
  fs.rmSync(directory, { recursive: true, force: true });
});
