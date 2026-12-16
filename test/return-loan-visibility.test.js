'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const appSource = fs.readFileSync(path.join(__dirname, '..', 'js', 'app.js'), 'utf8');

function extractFunction(name, nextMarker) {
  const start = appSource.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} が見つかりません`);
  const end = appSource.indexOf(nextMarker, start);
  assert.notEqual(end, -1, `${nextMarker} が見つかりません`);
  return appSource.slice(start, end).trim();
}

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'return-loans-'));
process.env.LOCAL_DB_PATH = path.join(tempDir, 'test.db');
const db = require('../local-db/db');
const LDB = require('../local-db/lending');
db.prepare('INSERT INTO settings (id, data_json, updated_at, updated_by) VALUES (1, ?, ?, ?)')
  .run(JSON.stringify({
    ...LDB.DEFAULT_SETTINGS,
    testMode: true,
    returnVerifyMethod: 'student_email',
  }),
    new Date().toISOString(), 'test');

function createLoanProjector() {
  const context = {};
  vm.runInNewContext([
    extractFunction('_projectKioskLoans', '\nfunction _getReturnableLoans'),
    extractFunction('_getReturnableLoans', '\nfunction _projectKioskFailures'),
    'globalThis.project = _projectKioskLoans;',
    'globalThis.getReturnable = _getReturnableLoans;'
  ].join('\n\n'), context);
  return context;
}

test('扉閉鎖前に貸出記録が未確定でも、解錠済みの貸出は返却一覧に残す', () => {
  db.exec('DELETE FROM active_loans; DELETE FROM history;');
  db.prepare(`
    INSERT INTO active_loans
      (id, name, email, device_id, dob, checkout_time, session_id, return_verify_required, unlock_authorized)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('prepared-loan', 'テスト利用者', 'student@example.test', 'CB-01',
    '2010-01-01', new Date().toISOString(), 'test-session', 1, 1);

  const loan = LDB.getLoans().loans[0];
  assert.equal(loan.isPrepared, true);
  assert.equal(loan.unlockAuthorized, true);

  const context = createLoanProjector();
  const projected = context.project([{
    id: loan.id,
    deviceId: loan.deviceId,
    isPrepared: loan.isPrepared,
    unlockAuthorized: loan.unlockAuthorized
  }]);
  assert.equal(context.getReturnable(projected).length, 1);

  const recovered = LDB.returnVerify({ loanId: loan.id, dob: '2010-01-01' });
  assert.equal(recovered.success, true, recovered.message);
  assert.equal(LDB.getLoans().loans[0].isPrepared, false);
});

test('未解錠の仮予約は返却可能な貸出として扱わない', () => {
  const context = createLoanProjector();
  const loans = context.project([
    { id: 'prepared', deviceId: 'CB-01', isPrepared: true, unlockAuthorized: false },
    { id: 'committed', deviceId: 'CB-02', isPrepared: false, unlockAuthorized: false }
  ]);
  assert.deepEqual(
    JSON.parse(JSON.stringify(context.getReturnable(loans).map(loan => loan.id))),
    ['committed']
  );
});

test('返却本人確認と仮予約履歴の復旧は原子的で、再試行しても重複しない', () => {
  db.exec('DELETE FROM active_loans; DELETE FROM history;');
  db.prepare(`
    INSERT INTO active_loans
      (id, name, email, device_id, dob, checkout_time, session_id, return_verify_required, unlock_authorized)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('atomic-return', 'テスト利用者', 'student@example.test', 'CB-01',
    '2010-01-01', new Date().toISOString(), 'test-session', 1, 1);
  db.exec(`
    CREATE TRIGGER reject_recovery_history
    BEFORE INSERT ON history
    BEGIN
      SELECT RAISE(ABORT, 'injected recovery failure');
    END;
  `);

  assert.throws(
    () => LDB.returnVerify({ loanId: 'atomic-return', dob: '2010-01-01' }),
    /injected recovery failure/
  );
  assert.equal(
    db.prepare('SELECT return_verified_at FROM active_loans WHERE id = ?').get('atomic-return').return_verified_at,
    '',
    '履歴復旧に失敗した場合、本人確認済み印もロールバックされる'
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM history').get().count, 0);

  db.exec('DROP TRIGGER reject_recovery_history');
  assert.equal(LDB.returnVerify({ loanId: 'atomic-return', dob: '2010-01-01' }).success, true);
  assert.equal(LDB.returnVerify({ loanId: 'atomic-return', dob: '2010-01-01' }).success, true);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM history WHERE id = ?').get('atomic-return').count, 1);

  assert.equal(LDB.returnComplete({ loanId: 'atomic-return' }).success, true);
  assert.equal(LDB.returnComplete({ loanId: 'atomic-return' }).success, false);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM active_loans').get().count, 0);
  assert.equal(
    db.prepare('SELECT status FROM history WHERE id = ?').get('atomic-return').status,
    '返却済'
  );
});

test('従来の生年月日方式は維持され、学生情報認証とは別に照合する', () => {
  db.exec('DELETE FROM active_loans; DELETE FROM history;');
  const savedSettings = LDB.getSettings().settings;
  const dobSettings = {
    ...savedSettings,
    checkoutFields: 'all',
    returnVerify: true,
    returnVerifyMethod: 'dob'
  };
  db.prepare('UPDATE settings SET data_json = ? WHERE id = 1').run(JSON.stringify(dobSettings));

  try {
    const missingDob = LDB.checkout({
      name: 'DOB Student',
      email: 'missing-dob@example.test',
      dob: '',
      grade: '2年生',
      className: 'A',
      attendanceNumber: '1',
      deviceId: 'CB-04',
      sessionId: 'missing-dob-session'
    });
    assert.equal(missingDob.success, false);
    assert.match(missingDob.message, /生年月日/);

    const checkout = LDB.checkout({
      name: 'DOB Student',
      email: 'dob@example.test',
      dob: '2012-02-29',
      grade: '2年生',
      className: 'A',
      attendanceNumber: '1',
      deviceId: 'CB-05',
      sessionId: 'dob-session'
    });
    assert.equal(checkout.success, true, checkout.message);
    const loan = LDB.getLoans().loans.find(item => item.id === checkout.loanId);
    assert.equal(loan.returnIdentityAvailable, false);

    assert.equal(LDB.returnVerify({
      loanId: checkout.loanId,
      dob: '2012-02-28',
      grade: '2年生',
      className: 'A',
      attendanceNumber: '1',
      email: 'dob@example.test'
    }).success, false);
    assert.equal(LDB.returnVerify({
      loanId: checkout.loanId,
      dob: '2012-02-29',
      grade: '3年生',
      className: 'C',
      attendanceNumber: '99',
      email: 'different@example.test'
    }).success, true);
  } finally {
    db.exec('DELETE FROM active_loans; DELETE FROM history;');
    db.prepare('UPDATE settings SET data_json = ? WHERE id = 1').run(JSON.stringify(savedSettings));
  }
});

test('同時貸出は端末・利用者ごとに一件だけ確定し、履歴登録失敗はロールバックされる', async () => {
  db.exec('DELETE FROM active_loans; DELETE FROM history;');
  db.exec(`
    CREATE TRIGGER reject_checkout_history
    BEFORE INSERT ON history
    BEGIN
      SELECT RAISE(ABORT, 'injected checkout failure');
    END;
  `);
  assert.throws(
    () => LDB.checkout({
      name: 'Checkout Student',
      email: 'checkout@example.test',
      dob: '2010-01-01',
      grade: '2年生',
      className: 'A',
      attendanceNumber: '1',
      deviceId: 'CB-02',
      sessionId: 'checkout-session'
    }),
    /injected checkout failure/
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM active_loans').get().count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM history').get().count, 0);
  db.exec('DROP TRIGGER reject_checkout_history');

  const requests = [
    { name: 'Student One', email: 'one@example.test', deviceId: 'CB-02' },
    { name: 'Student Two', email: 'two@example.test', deviceId: 'CB-02' }
  ];
  const results = await Promise.all(requests.map(params => new Promise(resolve => {
    setImmediate(() => resolve(LDB.checkout({
      ...params,
      dob: '',
      grade: '2年生',
      className: 'A',
      attendanceNumber: '1',
      sessionId: `session-${params.email}`
    })));
  })));
  assert.equal(results.filter(result => result.success).length, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM active_loans').get().count, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM history').get().count, 1);

  const winner = results.find(result => result.success);
  const winnerParams = requests[results.indexOf(winner)];
  assert.equal(LDB.checkout({
    name: winnerParams.name,
    email: winnerParams.email,
    dob: '',
    grade: '2年生',
    className: 'A',
    attendanceNumber: '1',
    deviceId: 'CB-03',
    sessionId: 'duplicate-user'
  }).success, false);
  assert.equal(LDB.checkout({
    name: 'Different Student',
    email: 'different@example.test',
    dob: '2010-01-01',
    grade: '2年生',
    className: 'A',
    attendanceNumber: '1',
    deviceId: 'CB-02',
    sessionId: 'duplicate-device'
  }).success, false);
  assert.equal(LDB.returnVerify({
    loanId: winner.loanId,
    grade: '2年生',
    className: 'B',
    attendanceNumber: '1',
    email: winnerParams.email
  }).success, false);
  assert.equal(LDB.returnVerify({
    loanId: winner.loanId,
    grade: '2年生',
    className: 'A',
    attendanceNumber: '1',
    email: winnerParams.email
  }).success, true);
  assert.equal(LDB.returnComplete({ loanId: winner.loanId }).success, true);
});

test('延滞返却と利用者ペナルティ登録は原子的に確定する', () => {
  db.exec('DELETE FROM active_loans; DELETE FROM history; DELETE FROM users; DELETE FROM blacklist;');
  db.prepare(`
    INSERT INTO active_loans (id, name, email, device_id, dob, checkout_time, session_id, return_verify_required)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run('overdue-atomic', 'Overdue Student', 'overdue@example.test', 'CB-04',
    '2010-01-01', '2020-01-01T00:00:00.000Z', 'overdue-session', 0);
  db.prepare(`
    INSERT INTO history (id, name, email, device_id, dob, checkout_time, session_id, return_time, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, '', '貸出中')
  `).run('overdue-atomic', 'Overdue Student', 'overdue@example.test', 'CB-04',
    '2010-01-01', '2020-01-01T00:00:00.000Z', 'overdue-session');
  db.exec(`
    CREATE TRIGGER reject_overdue_blacklist
    BEFORE INSERT ON blacklist
    BEGIN
      SELECT RAISE(ABORT, 'injected blacklist failure');
    END;
  `);

  assert.throws(
    () => LDB.returnComplete({ loanId: 'overdue-atomic' }),
    /injected blacklist failure/
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM active_loans WHERE id = ?').get('overdue-atomic').count, 1);
  assert.equal(db.prepare('SELECT return_time FROM history WHERE id = ?').get('overdue-atomic').return_time, '');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM users').get().count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM blacklist').get().count, 0);

  db.exec('DROP TRIGGER reject_overdue_blacklist');
  db.prepare(`
    INSERT INTO passcode_state (id, fail_count, locked_until)
    VALUES (1, 0, ?)
    ON CONFLICT(id) DO UPDATE SET locked_until = excluded.locked_until
  `).run(new Date(Date.now() + 60 * 60 * 1000).toISOString());
  const completed = LDB.returnComplete({ loanId: 'overdue-atomic' });
  assert.equal(completed.success, true);
  assert.equal(completed.isLate, true);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM active_loans').get().count, 0);
  assert.equal(db.prepare('SELECT status FROM history WHERE id = ?').get('overdue-atomic').status, '延滞返却');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM users').get().count, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM blacklist').get().count, 1);
});

test('貸出情報が取得できなくても、故障情報の失敗で貸出結果を捨てない', async () => {
  const syncStart = appSource.indexOf('async function syncLoans()');
  const syncEnd = appSource.indexOf('\nasync function goToCheckout()', syncStart);
  assert.notEqual(syncStart, -1);
  assert.notEqual(syncEnd, -1);
  const store = { loans: [], failures: [] };
  const calls = [];
  const context = {
    __store: store,
    gasCall: async action => {
      calls.push(action);
      if (action === 'getKioskLoans') {
        return { success: true, loans: [{ id: 'loan', deviceId: 'CB-01', name: '利用者', isPrepared: false, unlockAuthorized: false }] };
      }
      throw new Error('故障データの通信に失敗');
    },
    _saveCache() {},
    _loadCache() { return null; },
    console: { warn() {} }
  };
  vm.runInNewContext([
    'const store = __store;',
    "const CACHE_KEYS = { loans: 'loans', failures: 'failures' };",
    'let _syncLoansPromise = null;',
    'async function _refreshSettingsIfUpdated() {}',
    extractFunction('_projectKioskLoans', '\nfunction _getReturnableLoans'),
    extractFunction('_projectKioskFailures', '\nasync function syncLoans'),
    appSource.slice(syncStart, syncEnd),
    'globalThis.runSync = syncLoans;'
  ].join('\n\n'), context);

  const state = await context.runSync();
  assert.equal(state.loansFresh, true);
  assert.equal(state.failuresFresh, false);
  assert.deepEqual(calls, ['getKioskLoans', 'getKioskFailures']);
  assert.equal(store.loans.length, 1);
});

test('復旧判定情報のない古い貸出API応答を、正常な空一覧として扱わない', async () => {
  const syncStart = appSource.indexOf('async function syncLoans()');
  const syncEnd = appSource.indexOf('\nasync function goToCheckout()', syncStart);
  const store = { loans: [], failures: [] };
  const context = {
    __store: store,
    gasCall: async action => action === 'getKioskLoans'
      ? { success: true, loans: [{ id: 'pending', deviceId: 'CB-01', isPrepared: true }] }
      : { success: true, failures: [] },
    _saveCache() {},
    _loadCache() { return null; },
    console: { warn() {} }
  };
  vm.runInNewContext([
    'const store = __store;',
    "const CACHE_KEYS = { loans: 'loans', failures: 'failures' };",
    'let _syncLoansPromise = null;',
    'async function _refreshSettingsIfUpdated() {}',
    extractFunction('_projectKioskLoans', '\nfunction _getReturnableLoans'),
    extractFunction('_projectKioskFailures', '\nasync function syncLoans'),
    appSource.slice(syncStart, syncEnd),
    'globalThis.runSync = syncLoans;'
  ].join('\n\n'), context);

  const state = await context.runSync();
  assert.equal(state.loansFresh, false);
  assert.equal(store.loans.length, 0);
});

test('貸出API失敗は「返却する端末なし」ではなく取得失敗として区別する', () => {
  assert.match(appSource, /貸出情報を取得できませんでした/);
  assert.match(appSource, /貸出中の人がいないとは確認できていません/);
  assert.match(appSource, /loan\.unlockAuthorized !== 'boolean'/);
});

test('設定された返却時刻以降はすべての新規貸出入口を拒否する', () => {
  db.exec('DELETE FROM active_loans; DELETE FROM history;');
  const pastDeadline = new Date(Date.now() - 60 * 1000);
  db.prepare('INSERT OR REPLACE INTO settings (id, data_json, updated_at, updated_by) VALUES (1, ?, ?, ?)')
    .run(JSON.stringify({
      ...LDB.DEFAULT_SETTINGS,
      returnDeadlineHour: pastDeadline.getHours(),
      returnDeadlineMinute: pastDeadline.getMinutes()
    }), new Date().toISOString(), 'test');

  for (const result of [LDB.checkoutPrepare({}), LDB.checkout({}), LDB.checkoutAuto({})]) {
    assert.equal(result.success, false);
    assert.match(result.message, /翌日0:00/);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM active_loans').get().count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM history').get().count, 0);
});

test.after(() => {
  db.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});
