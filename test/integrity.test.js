'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

// 一時DBを使い、本番DBには触れない(db.js より前に設定する)
process.env.LOCAL_DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'integrity-')), 'test.db');

const db = require('../local-db/db');
const LDB = require('../local-db/lending');
const { runIntegrityCheck, runIntegrityRepair } = require('../local-db/integrity');
const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

const DEVICE_IDS = ['CB-01', 'CB-02'];

function resetAll() {
  db.exec(`
    DELETE FROM active_loans;
    DELETE FROM history;
    DELETE FROM email_queue;
    DELETE FROM settings;
    DELETE FROM blacklist;
    DELETE FROM users;
    DELETE FROM failures;
  `);
}

function find(checks, id) {
  const found = checks.find(c => c.id === id);
  assert.ok(found, `チェック ${id} が結果にありません`);
  return found;
}

function insertHistory(row) {
  db.prepare(`
    INSERT INTO history (id, name, email, device_id, dob, checkout_time, session_id,
                         return_time, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(row.id, row.name || '太郎', row.email || 't@example.jp', row.deviceId || 'CB-01',
    row.dob || '2010-01-01', row.checkoutTime || '2026-10-01T00:00:00.000Z',
    row.sessionId || 's', row.returnTime || '', row.status || '貸出中');
}

function insertActive(row) {
  db.prepare(`
    INSERT INTO active_loans (id, name, email, device_id, dob, checkout_time, session_id)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(row.id, row.name || '太郎', row.email || 't@example.jp', row.deviceId || 'CB-01',
    row.dob || '2010-01-01', row.checkoutTime || '2026-10-01T00:00:00.000Z',
    row.sessionId || 's');
}

test('正常な空のDBでは全チェックが問題なしで、自動修復の対象も0件', () => {
  resetAll();
  const result = runIntegrityCheck(db, { deviceIds: DEVICE_IDS });

  assert.equal(result.summary.problemCount, 0);
  assert.equal(result.summary.fixable, 0);
  for (const check of result.checks) {
    assert.equal(check.status, 'ok', `${check.id} が ${check.status}: ${check.message}`);
  }
  assert.ok(result.checkedAt);
});

test('確認は読み取り専用で、実行してもデータが変わらない', () => {
  resetAll();
  insertHistory({ id: 'L-RO', returnTime: '2026-10-01T05:00:00.000Z', status: '返却済' });
  insertActive({ id: 'L-RO' });

  const activeBefore = db.prepare('SELECT COUNT(*) c FROM active_loans').get().c;
  const historyBefore = db.prepare('SELECT COUNT(*) c FROM history').get().c;
  runIntegrityCheck(db, { deviceIds: DEVICE_IDS });

  assert.equal(db.prepare('SELECT COUNT(*) c FROM active_loans').get().c, activeBefore);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM history').get().c, historyBefore);
});

test('返却済なのに貸出中に残った記録を検出し、修復で貸出中からだけ削除する', () => {
  resetAll();
  insertHistory({ id: 'L-1', returnTime: '2026-10-01T05:00:00.000Z', status: '返却済' });
  insertActive({ id: 'L-1' });

  const before = runIntegrityCheck(db, { deviceIds: DEVICE_IDS });
  const check = find(before.checks, 'returned_still_active');
  assert.equal(check.status, 'warn');
  assert.equal(check.fixable, true);
  assert.equal(check.count, 1);

  const repaired = runIntegrityRepair(db, { deviceIds: DEVICE_IDS });
  assert.equal(db.prepare('SELECT COUNT(*) c FROM active_loans').get().c, 0, '貸出中テーブルから消える');
  assert.equal(db.prepare('SELECT COUNT(*) c FROM history').get().c, 1, '履歴は残る');
  assert.equal(find(repaired.checks, 'returned_still_active').status, 'ok');
  assert.equal(repaired.actions.length, 1);
  assert.equal(repaired.actions[0].id, 'returned_still_active');
  assert.equal(repaired.actions[0].fixed, 1);
});

test('返却時刻がありながら状態が貸出中の履歴を「返却済」に修正する', () => {
  resetAll();
  insertHistory({ id: 'L-2', returnTime: '2026-10-01T05:00:00.000Z', status: '貸出中' });

  const before = runIntegrityCheck(db, { deviceIds: DEVICE_IDS });
  const check = find(before.checks, 'history_open_with_return_time');
  assert.equal(check.status, 'warn');
  assert.equal(check.fixable, true);
  assert.equal(check.count, 1);

  const repaired = runIntegrityRepair(db, { deviceIds: DEVICE_IDS });
  const row = db.prepare('SELECT status, return_time FROM history WHERE id = ?').get('L-2');
  assert.equal(row.status, '返却済');
  assert.equal(row.return_time, '2026-10-01T05:00:00.000Z', '返却時刻は書き換えない');
  assert.equal(find(repaired.checks, 'history_open_with_return_time').status, 'ok');
});

test('返却時刻のない返却済履歴は警告のまま残し、修復では触らない', () => {
  resetAll();
  insertHistory({ id: 'L-3', returnTime: '', status: '返却済' });

  const before = runIntegrityCheck(db, { deviceIds: DEVICE_IDS });
  const check = find(before.checks, 'history_returned_without_time');
  assert.equal(check.status, 'warn');
  assert.equal(check.fixable, false, '推測で時刻を書き込まないため自動修復しない');
  assert.ok(check.hint, '管理者向けの対処方法が示される');

  const repaired = runIntegrityRepair(db, { deviceIds: DEVICE_IDS });
  assert.equal(repaired.actions.length, 0, '修復対象にしない');
  const row = db.prepare('SELECT status, return_time FROM history WHERE id = ?').get('L-3');
  assert.equal(row.status, '返却済');
  assert.equal(row.return_time, '');
});

test('送信できないメールキューだけを検出して破棄し、正常な行は残す', () => {
  resetAll();
  const insert = db.prepare(`
    INSERT INTO email_queue (kind, payload_json, attempts, next_attempt_at, created_at)
    VALUES (?, ?, 0, ?, ?)
  `);
  const now = '2026-10-01T00:00:00.000Z';
  insert.run('checkout', '{"email":"a@example.jp"}', now, now);           // 正常
  insert.run('checkout', '{broken json', now, now);                        // payload破損
  insert.run('unknown-kind', '{"email":"b@example.jp"}', now, now);        // 種別不正
  insert.run('checkout', '[]', now, now);                                  // 形式不正
  insert.run('checkout', '{"name":"宛先なし"}', now, now);                  // 宛先なし

  const before = runIntegrityCheck(db, { deviceIds: DEVICE_IDS });
  const check = find(before.checks, 'email_queue_broken');
  assert.equal(check.status, 'warn');
  assert.equal(check.fixable, true);
  assert.equal(check.count, 4);

  const repaired = runIntegrityRepair(db, { deviceIds: DEVICE_IDS });
  assert.equal(repaired.actions[0].fixed, 4);
  const good = db.prepare("SELECT sent_at FROM email_queue WHERE payload_json = ?")
    .get('{"email":"a@example.jp"}');
  assert.equal(good.sent_at, '', '正常な未送信メールはそのまま残る');
  const pending = db.prepare("SELECT COUNT(*) c FROM email_queue WHERE sent_at = ''").get().c;
  assert.equal(pending, 1);
  const discarded = db.prepare(
    "SELECT last_error FROM email_queue WHERE sent_at != '' AND payload_json = ?"
  ).get('{broken json');
  assert.ok(discarded.last_error.includes('整合性修復'), '破棄した理由が残る');
});

test('端末一覧にない貸出中記録は警告で出し、修復では削除しない', () => {
  resetAll();
  insertActive({ id: 'L-4', deviceId: 'ZZ-99' });

  const before = runIntegrityCheck(db, { deviceIds: DEVICE_IDS });
  const check = find(before.checks, 'active_device_unknown');
  assert.equal(check.status, 'warn');
  assert.equal(check.fixable, false, 'どちらが正しいか不明なため自動では直さない');

  const repaired = runIntegrityRepair(db, { deviceIds: DEVICE_IDS });
  assert.equal(db.prepare('SELECT COUNT(*) c FROM active_loans').get().c, 1, '貸出記録は残る');
  assert.equal(find(repaired.checks, 'active_device_unknown').status, 'warn');
});

test('端末一覧が渡らないときは端末番号の確認をスキップにする', () => {
  resetAll();
  insertActive({ id: 'L-5', deviceId: 'ZZ-99' });

  const result = runIntegrityCheck(db);
  const check = find(result.checks, 'active_device_unknown');
  assert.equal(check.status, 'skip');
});

test('運用設定がJSONとして読めないときはエラーとして出し、修復では書き換えない', () => {
  resetAll();
  db.prepare('INSERT INTO settings (id, data_json) VALUES (1, ?)').run('{broken');

  const before = runIntegrityCheck(db, { deviceIds: DEVICE_IDS });
  const check = find(before.checks, 'settings_broken');
  assert.equal(check.status, 'error');
  assert.equal(check.fixable, false);
  assert.ok(check.hint);

  const repaired = runIntegrityRepair(db, { deviceIds: DEVICE_IDS });
  assert.equal(repaired.actions.length, 0);
  const row = db.prepare('SELECT data_json FROM settings WHERE id = 1').get();
  assert.equal(row.data_json, '{broken', '既存の値は上書きしない');
  assert.equal(find(repaired.checks, 'settings_broken').status, 'error');
});

test('運用設定のJSONトップレベルがオブジェクトでなければ読み込みを失敗として返す', () => {
  resetAll();
  db.prepare('INSERT INTO settings (id, data_json) VALUES (1, ?)').run('[]');

  const result = LDB.getSettings();

  assert.equal(result.success, false);
  assert.match(result.message, /JSONオブジェクトではありません/);
  assert.equal(LDB.getLoans().success, false);

  const update = LDB.updateSettings({
    passcode: 'authenticated',
    data: JSON.stringify({ maintenanceMode: true })
  });
  assert.equal(update.success, false);
  assert.equal(db.prepare('SELECT data_json FROM settings WHERE id = 1').get().data_json, '[]');
  assert.throws(() => LDB.checkout({
    name: 'Student',
    email: 'student@example.test',
    deviceId: 'CB-01',
    sessionId: 'invalid-settings'
  }), /JSONオブジェクトではありません/);
});

test('サーバーは保存済み設定の読み込み失敗を既定値で隠さない', () => {
  const start = serverSource.indexOf('function getCurrentSettings(');
  const end = serverSource.indexOf('\nfunction pushSettingsLocal(', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const context = {
    LDB: {
      getSettings: () => ({ success: false, message: '保存済み設定が壊れています' }),
      DEFAULT_SETTINGS: {}
    },
    _settingsCache: null,
    _settingsUpdatedAt: null,
    _settingsUpdatedBy: '',
    _enableDebugLogs: false
  };
  vm.runInNewContext(
    `${serverSource.slice(start, end)}\nglobalThis.getCurrentSettings = getCurrentSettings;`,
    context
  );

  assert.throws(() => context.getCurrentSettings(), /保存済み設定が壊れています/);
});

test('解錠済みで長時間未確定の貸出を警告する(6時間未満は経過観察と判定)', () => {
  resetAll();
  const fresh = new Date(Date.now() - 60 * 60 * 1000).toISOString(); // 1時間前
  const stale = new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString(); // 7時間前
  insertActive({ id: 'L-fresh', checkoutTime: fresh });
  insertActive({ id: 'L-stale', checkoutTime: stale, deviceId: 'CB-02' });
  db.prepare('UPDATE active_loans SET unlock_authorized = 1').run();

  const result = runIntegrityCheck(db, { deviceIds: DEVICE_IDS });
  const check = find(result.checks, 'unlock_ghost');
  assert.equal(check.status, 'warn');
  assert.equal(check.count, 1, '7時間前の1件だけが対象');
  assert.equal(check.fixable, false);
});