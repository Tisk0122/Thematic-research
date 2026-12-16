'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'overdue-suspension-'));
process.env.LOCAL_DB_PATH = path.join(tempDir, 'test.db');

const db = require('../local-db/db');
const LDB = require('../local-db/lending');
const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const schemaSource = fs.readFileSync(path.join(__dirname, '..', 'local-db', 'schema.sql'), 'utf8');
const gasSource = fs.readFileSync(path.join(__dirname, '..', 'gas', 'Code.gs'), 'utf8');

function extractFunction(source, name) {
  const match = new RegExp('^function\\s+' + name + '\\s*\\(', 'm').exec(source);
  assert.ok(match, `${name} が見つかりません`);
  const end = source.indexOf('\n}', match.index);
  assert.notEqual(end, -1, `${name} の終端が見つかりません`);
  return source.slice(match.index, end + 2);
}

function resetDatabase(settings) {
  db.exec('DELETE FROM active_loans; DELETE FROM history; DELETE FROM users; DELETE FROM blacklist; DELETE FROM settings;');
  db.prepare(`
    INSERT INTO settings (id, data_json, updated_at, updated_by)
    VALUES (1, ?, ?, 'test')
  `).run(JSON.stringify(Object.assign({}, LDB.DEFAULT_SETTINGS, settings)), new Date().toISOString());
}

function addLoan(id, name, email, checkoutTime) {
  db.prepare(`
    INSERT INTO active_loans (id, name, email, device_id, checkout_time, return_verify_required)
    VALUES (?, ?, ?, ?, ?, 0)
  `).run(id, name, email, 'CB-01', checkoutTime);
  db.prepare(`
    INSERT INTO history (id, name, email, device_id, checkout_time, status)
    VALUES (?, ?, ?, ?, ?, '貸出中')
  `).run(id, name, email, 'CB-01', checkoutTime);
}

function lateCheckoutTime() {
  return new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
}

test('GASの自動個人停止期間も翌日を起算日として月単位で満了する', () => {
  const context = {};
  vm.runInNewContext(
    `${extractFunction(gasSource, '_automaticRestrictionExpiry')}\nglobalThis.expiry = _automaticRestrictionExpiry;`,
    context
  );
  const expiry = context.expiry(1, new Date(2026, 10, 11, 10, 30));
  assert.equal(expiry.getTime(), new Date(2026, 11, 12, 0, 0).getTime());
});

test('延滞返却時に本人を1カ月制限し、しきい値未満でも全体貸出を既定7日停止する', () => {
  resetDatabase({ blThreshold: 10, overdueGlobalSuspensionDays: 7 });
  addLoan('overdue-default', '延滞テスト', 'late@example.test', lateCheckoutTime());
  const returned = LDB.returnComplete({ loanId: 'overdue-default' });
  assert.equal(returned.success, true);
  assert.equal(returned.isLate, true);

  const user = db.prepare('SELECT restricted_until, overdue_count FROM users WHERE email = ?')
    .get('late@example.test');
  const returnTime = new Date(db.prepare('SELECT return_time FROM history WHERE id = ?')
    .get('overdue-default').return_time);
  const expectedRestriction = new Date(
    returnTime.getFullYear(),
    returnTime.getMonth(),
    returnTime.getDate() + 1
  );
  const originalDay = expectedRestriction.getDate();
  expectedRestriction.setDate(1);
  expectedRestriction.setMonth(expectedRestriction.getMonth() + 1);
  expectedRestriction.setDate(Math.min(originalDay,
    new Date(expectedRestriction.getFullYear(), expectedRestriction.getMonth() + 1, 0).getDate()));
  assert.equal(user.restricted_until, expectedRestriction.toISOString());
  assert.equal(returned.restrictedUntil, user.restricted_until);
  assert.equal(returned.restrictionPeriod, '1か月間');
  const restrictedUntil = new Date(user.restricted_until);
  const now = Date.now();
  assert.ok(restrictedUntil.getTime() > now + 27 * 24 * 60 * 60 * 1000);
  assert.ok(restrictedUntil.getTime() < now + 32 * 24 * 60 * 60 * 1000);
  assert.equal(user.overdue_count, 1, '既存の延滞回数しきい値集計は維持する');
  assert.match(LDB.isBlacklisted('延滞テスト', 'late@example.test'), /理由: 延滞による個人貸出停止/);
  assert.match(LDB.isBlacklisted('延滞テスト', 'late@example.test'), /貸出再開予定:/);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM blacklist').get().count, 0,
    'しきい値未満では既存ブラックリスト判定を追加しない');

  const settings = LDB.getSettings().settings;
  const globalUntil = Date.parse(settings.overdueLendingSuspendedUntil);
  const expectedGlobalUntil = new Date(
    returnTime.getFullYear(),
    returnTime.getMonth(),
    returnTime.getDate() + 1 + 7
  );
  assert.equal(globalUntil, expectedGlobalUntil.getTime(),
    '翌日を1日目として7日目の終日まで停止し、次の日の0時に再開する');
  assert.equal(returned.globalSuspendedUntil, settings.overdueLendingSuspendedUntil);
  assert.equal(returned.globalSuspensionDays, 7);
  const blocked = LDB.checkout({});
  assert.equal(blocked.success, false);
  assert.match(blocked.message, /貸出を休止しています/);
  assert.match(blocked.message, /まで/);
});

test('設定した延滞制限期間を返却結果へ含める', () => {
  resetDatabase({ blThreshold: 1, blDuration: 3, overdueGlobalSuspensionDays: 5 });
  addLoan('overdue-custom-period', '期間設定テスト', 'period@example.test', lateCheckoutTime());
  const result = LDB.returnComplete({ loanId: 'overdue-custom-period' });

  assert.equal(result.success, true);
  assert.equal(result.restrictionPeriod, '3か月間');
  assert.equal(result.globalSuspensionDays, 5);
  assert.ok(result.restrictedUntil);
  assert.ok(result.globalSuspendedUntil);
});

test('延滞回数は累計で保持し、しきい値到達時だけペナルティを加算する', () => {
  resetDatabase({ blThreshold: 2, blDuration: 1, overdueGlobalSuspensionEnabled: false });

  function addOverdueLoan(id) {
    addLoan(id, '累計テスト', 'cumulative@example.test', lateCheckoutTime());
    assert.equal(LDB.processOverdueLoans().processed, 1);
    // 同一端末の貸出中レコードは1件だけというDB制約があるため、
    // 次の延滞を追加する前に処理済みの貸出を片付ける。
    db.prepare('DELETE FROM active_loans WHERE id = ?').run(id);
    return db.prepare('SELECT overdue_count, penalty_count FROM users WHERE email = ?')
      .get('cumulative@example.test');
  }
  const blacklistCount = () => db.prepare('SELECT COUNT(*) AS c FROM blacklist').get().c;

  let user = addOverdueLoan('cumulative-1');
  assert.equal(user.overdue_count, 1);
  assert.equal(user.penalty_count, 0);
  assert.equal(blacklistCount(), 0);

  user = addOverdueLoan('cumulative-2');
  assert.equal(user.overdue_count, 2, 'ペナルティ発生後も延滞回数を0に戻さない');
  assert.equal(user.penalty_count, 1);
  assert.equal(blacklistCount(), 1);

  user = addOverdueLoan('cumulative-3');
  assert.equal(user.overdue_count, 3);
  assert.equal(user.penalty_count, 1);

  user = addOverdueLoan('cumulative-4');
  assert.equal(user.overdue_count, 4);
  assert.equal(user.penalty_count, 2, '次のしきい値で再犯ペナルティを加算する');
  assert.equal(blacklistCount(), 2);
});

test('旧実装で延滞回数0・ペナルティありの行も累計へ復元して判定する', () => {
  resetDatabase({ blThreshold: 1, blDuration: 2, overdueGlobalSuspensionEnabled: false });
  db.prepare(`
    INSERT INTO users (email, name, overdue_count, penalty_count, restricted_until)
    VALUES (?, ?, 0, 1, ?)
  `).run('legacy@example.test', '旧データ', new Date(Date.now() + 86400000).toISOString());
  addLoan('legacy-overdue', '旧データ', 'legacy@example.test', lateCheckoutTime());
  assert.equal(LDB.processOverdueLoans().processed, 1);

  const user = db.prepare('SELECT overdue_count, penalty_count FROM users WHERE email = ?')
    .get('legacy@example.test');
  assert.equal(user.overdue_count, 2);
  assert.equal(user.penalty_count, 2);
});

test('全体停止の日数は設定値を使い、停止中も返却できる', () => {
  resetDatabase({ blThreshold: 10, overdueGlobalSuspensionDays: 3 });
  addLoan('overdue-custom', '延滞テスト2', 'late2@example.test', lateCheckoutTime());
  assert.equal(LDB.returnComplete({ loanId: 'overdue-custom' }).isLate, true);

  const globalUntil = Date.parse(LDB.getSettings().settings.overdueLendingSuspendedUntil);
  assert.ok(globalUntil > Date.now() + 2 * 24 * 60 * 60 * 1000);
  assert.ok(globalUntil < Date.now() + 4 * 24 * 60 * 60 * 1000);

  addLoan('return-during-suspension', '返却テスト', '', new Date().toISOString());
  const returned = LDB.returnComplete({ loanId: 'return-during-suspension' });
  assert.equal(returned.success, true);
  assert.equal(returned.isLate, false);
  assert.equal(returned.restrictedUntil, '');
  assert.equal(returned.globalSuspendedUntil, '');
});

test('全体自動停止をオフにすると、延滞後も本人制限は適用し全体停止は発生しない', () => {
  resetDatabase({ blThreshold: 10, overdueGlobalSuspensionEnabled: false });
  addLoan('overdue-global-off', '全体停止オフ', 'global-off@example.test', lateCheckoutTime());

  const result = LDB.processOverdueLoans();
  assert.equal(result.processed, 1);
  const user = db.prepare('SELECT restricted_until FROM users WHERE email = ?')
    .get('global-off@example.test');
  assert.ok(Date.parse(user.restricted_until) > Date.now());
  assert.equal(LDB.getSettings().settings.overdueLendingSuspendedUntil, '');
});

test('全体自動停止をオフに保存すると、進行中の延滞全体停止も解除する', () => {
  const until = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString();
  resetDatabase({
    overdueGlobalSuspensionEnabled: true,
    overdueLendingSuspendedUntil: until
  });
  const settings = { ...LDB.getSettings().settings, overdueGlobalSuspensionEnabled: false };
  const saved = LDB.updateSettings({
    passcode: 'authenticated',
    data: JSON.stringify(settings),
    updatedBy: 'test'
  });

  assert.equal(saved.success, true);
  assert.equal(saved.settings.overdueGlobalSuspensionEnabled, false);
  assert.equal(saved.settings.overdueLendingSuspendedUntil, '');
  assert.equal(LDB.getSettings().settings.overdueLendingSuspendedUntil, '');
});

test('ブラックリスト理由と期限を表示し、期限当日は有効として扱う', () => {
  resetDatabase();
  const expiry = new Date();
  expiry.setDate(expiry.getDate() + 1);
  const expiryDay = `${expiry.getFullYear()}-${String(expiry.getMonth() + 1).padStart(2, '0')}-${String(expiry.getDate()).padStart(2, '0')}`;
  db.prepare(`
    INSERT INTO blacklist (email, name, reason, created_at, expiry, violations)
    VALUES (?, ?, ?, ?, ?, 0)
  `).run('blocked@example.test', '制限テスト', '端末の未返却', new Date().toISOString(), expiryDay);

  const message = LDB.isBlacklisted('制限テスト', 'blocked@example.test');
  assert.match(message, /端末を借りられません/);
  assert.match(message, /理由: 端末の未返却/);
  assert.match(message, /貸出再開予定:/);
  assert.match(message, new RegExp(`${expiry.getMonth() + 1}月${expiry.getDate()}日`));
});

test('貸出期限を過ぎた貸出は返却前に自動検出され、再検出で制限が重複しない', () => {
  resetDatabase({ blThreshold: 10, overdueGlobalSuspensionDays: 7 });
  addLoan('overdue-active', '貸出中の延滞者', 'active-late@example.test', lateCheckoutTime());
  const firstScan = LDB.processOverdueLoans();
  assert.equal(firstScan.processed, 1);
  assert.ok(LDB.getSettings().settings.overdueLendingSuspendedUntil);
  assert.equal(db.prepare('SELECT overdue_processed_at FROM active_loans WHERE id = ?')
    .get('overdue-active').overdue_processed_at, firstScan.processedAt);
  assert.equal(db.prepare('SELECT overdue_count FROM users WHERE email = ?')
    .get('active-late@example.test').overdue_count, 1);
  assert.equal(LDB.processOverdueLoans().processed, 0);
  assert.equal(db.prepare('SELECT overdue_count FROM users WHERE email = ?')
    .get('active-late@example.test').overdue_count, 1, '同じ貸出で延滞回数を重複加算しない');

  const returned = LDB.returnComplete({ loanId: 'overdue-active' });
  assert.equal(returned.success, true);
  assert.equal(returned.isLate, true);
  assert.equal(db.prepare('SELECT overdue_count FROM users WHERE email = ?')
    .get('active-late@example.test').overdue_count, 1, '返却時に延滞処理を重複しない');
  assert.equal(returned.restrictionPeriod, '1か月間');
  assert.equal(returned.globalSuspensionDays, 7);
});

test('サーバーは30秒間隔で期限到来を検出し、貸出レコードへ一度だけ処理済みを記録する', () => {
  assert.match(serverSource, /setInterval\(_processOverdueLoansAndSync, 30 \* 1000\)\.unref\(\)/);
  assert.match(schemaSource, /overdue_processed_at TEXT NOT NULL DEFAULT ''/);
  assert.match(serverSource, /getOperationalLDB\(\)\.processOverdueLoans\(\)/);
});

test('既により長い延滞停止期間がある場合は期限を短縮しない', () => {
  const existingUntil = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString();
  resetDatabase({
    blThreshold: 10,
    overdueGlobalSuspensionDays: 7,
    overdueLendingSuspendedUntil: existingUntil
  });
  addLoan('overdue-extend', '延滞テスト3', 'late3@example.test', lateCheckoutTime());
  assert.equal(LDB.returnComplete({ loanId: 'overdue-extend' }).isLate, true);
  assert.equal(LDB.getSettings().settings.overdueLendingSuspendedUntil, existingUntil);
});
