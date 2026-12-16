'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'return-unlock-'));
process.env.LOCAL_DB_PATH = path.join(tempDir, 'test.db');
const db = require('../local-db/db');
const LDB = require('../local-db/lending');

function saveSettings(overrides = {}) {
  const settings = { ...LDB.DEFAULT_SETTINGS, ...overrides };
  db.prepare(`
    INSERT INTO settings (id, data_json, updated_at, updated_by)
    VALUES (1, ?, ?, 'test')
    ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json,
      updated_at = excluded.updated_at, updated_by = excluded.updated_by
  `).run(JSON.stringify(settings), new Date().toISOString());
  return settings;
}

function addLoan({ id, deviceId = 'CB-01', returnVerifyRequired = 0, returnVerifiedAt = '' }) {
  const checkoutTime = '2020-01-01T00:00:00.000Z';
  db.prepare(`
    INSERT INTO active_loans
      (id, name, device_id, checkout_time, return_verify_required, return_verified_at)
    VALUES (?, '返却テスト', ?, ?, ?, ?)
  `).run(id, deviceId, checkoutTime, returnVerifyRequired, returnVerifiedAt);
  db.prepare(`
    INSERT INTO history
      (id, name, device_id, checkout_time, return_time, status)
    VALUES (?, '返却テスト', ?, ?, '', '貸出中')
  `).run(id, deviceId, checkoutTime);
}

test.beforeEach(() => {
  db.exec('DELETE FROM active_loans; DELETE FROM history;');
});

test('締切後の延滞返却は、正しい貸出記録なら解錠認可される', () => {
  const settings = saveSettings({
    returnDeadlineHour: 0,
    returnDeadlineMinute: 0,
    gracePeriodMinutes: 0,
    testMode: false,
    maintenanceMode: false,
    overdueGlobalSuspensionEnabled: true
  });
  addLoan({ id: 'late-return' });

  assert.ok(LDB.getCheckoutCutoffMessage(new Date(), settings));
  assert.equal(LDB.isOverdueLoan({
    checkout_time: '2020-01-01T00:00:00.000Z'
  }, settings), true);
  assert.deepEqual(
    JSON.parse(JSON.stringify(LDB.authorizeReturnUnlock({
      loanId: 'late-return',
      deviceId: 'CB-01'
    }))),
    { success: true }
  );
});

test('返却解錠は貸出ID・端末番号・返却可能状態を検証する', () => {
  saveSettings({ maintenanceMode: false });
  addLoan({ id: 'active-return' });

  assert.equal(LDB.authorizeReturnUnlock({
    loanId: 'active-return',
    deviceId: 'CB-02'
  }).success, false);
  assert.equal(LDB.authorizeReturnUnlock({
    loanId: 'missing-return',
    deviceId: 'CB-01'
  }).success, false);

  db.prepare("UPDATE history SET status = '返却済', return_time = ? WHERE id = ?")
    .run(new Date().toISOString(), 'active-return');
  assert.equal(LDB.authorizeReturnUnlock({
    loanId: 'active-return',
    deviceId: 'CB-01'
  }).success, false);
});

test('返却本人確認とメンテナンス制限は解錠時にも維持される', () => {
  saveSettings({ returnVerify: true, maintenanceMode: false });
  addLoan({ id: 'verified-return', returnVerifyRequired: 1 });

  assert.equal(LDB.authorizeReturnUnlock({
    loanId: 'verified-return',
    deviceId: 'CB-01'
  }).success, false);
  db.prepare('UPDATE active_loans SET return_verified_at = ? WHERE id = ?')
    .run(new Date().toISOString(), 'verified-return');
  assert.equal(LDB.authorizeReturnUnlock({
    loanId: 'verified-return',
    deviceId: 'CB-01'
  }).success, true);

  saveSettings({ returnVerify: true, maintenanceMode: true });
  assert.equal(LDB.authorizeReturnUnlock({
    loanId: 'verified-return',
    deviceId: 'CB-01'
  }).success, false);
});

test.after(() => {
  db.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});
