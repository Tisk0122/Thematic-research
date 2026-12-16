'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lending-usage-'));
process.env.LOCAL_DB_PATH = path.join(tempDir, 'test.db');

const db = require('../local-db/db');
const LDB = require('../local-db/lending');
const { buildGradeClassUsageCsv } = require('../lib/lending-analytics');

test('学年・学級別集計は貸出月ごとの件数と実利用者数を個人情報なしで返す', () => {
  db.exec('DELETE FROM history');
  const insert = db.prepare(`
    INSERT INTO history
      (id, name, grade, class_name, attendance_number, email, device_id, dob, checkout_time, return_time, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const add = (id, grade, className, attendanceNumber, checkoutTime, returnTime, status) => {
    insert.run(id, `Student ${id}`, grade, className, attendanceNumber, `${id}@example.test`,
      'CB-01', '2010-01-01', checkoutTime, returnTime, status);
  };
  add('a', '7年', '2組', '03', '2026-03-01T10:00:00.000Z', '', '貸出中');
  add('b', '7年', '2組', '03', '2026-03-02T10:00:00.000Z', '2026-03-02T11:00:00.000Z', '返却済');
  add('c', '7年', '2組', '04', '2026-03-03T10:00:00.000Z', '2026-03-04T11:00:00.000Z', '延滞返却');
  add('d', '8年', '1組', '01', '2026-03-03T10:00:00.000Z', '', '貸出中');
  add('outside', '7年', '2組', '05', '2026-04-01T10:00:00.000Z', '', '貸出中');

  const result = LDB.getGradeClassUsageSummary('2026-03-01', '2026-03-31');
  assert.deepEqual(result, [
    {
      month: '2026-03',
      grade: '7年',
      className: '2組',
      checkoutCount: 3,
      borrowerCount: 2,
      returnedCount: 2,
      overdueReturnCount: 1
    },
    {
      month: '2026-03',
      grade: '8年',
      className: '1組',
      checkoutCount: 1,
      borrowerCount: 1,
      returnedCount: 0,
      overdueReturnCount: 0
    }
  ]);
  assert.throws(() => LDB.getGradeClassUsageSummary('2026-02-30', '2026-03-31'), /集計期間/);
});

test('学年・学級CSVは集計項目だけを書き出し、Excel用の値をエスケープする', () => {
  const csv = buildGradeClassUsageCsv([{
    month: '2026-03',
    grade: '=1年',
    className: '2"組',
    checkoutCount: 4,
    borrowerCount: 3,
    returnedCount: 3,
    overdueReturnCount: 1,
    name: 'must not be exported',
    attendanceNumber: 'must not be exported'
  }], { from: '2026-03-01', to: '2026-03-31' });

  assert.ok(csv.startsWith('\uFEFF'));
  assert.match(csv, /"'=1年"/);
  assert.match(csv, /"2""組"/);
  assert.match(csv, /利用者数（出席番号ベース）/);
  assert.doesNotMatch(csv, /must not be exported/);
  assert.throws(() => buildGradeClassUsageCsv([], { from: '2026-02-30', to: '2026-03-31' }), /CSVデータ/);
});

test('週次集計は期間前の貸出に対する返却を含み、貸出中の行は返却に数えない', () => {
  const previousTimezone = process.env.TZ;
  process.env.TZ = 'Asia/Tokyo';
  try {
    db.exec('DELETE FROM history');
    const insert = db.prepare(`
      INSERT INTO history (id, name, device_id, dob, checkout_time, return_time, status)
      VALUES (?, 'fixture', ?, '2010-01-01', ?, ?, ?)
    `);
    const localCheckoutBeforeRange = new Date(2026, 10, 30, 12).toISOString();
    const localReturnInRange = new Date(2026, 11, 3, 10).toISOString();
    insert.run('prior-loan', 'CB-01', localCheckoutBeforeRange, localReturnInRange, '返却済');

    let summary = LDB.getLendingAnalyticsSummary('2026-12-01', '2026-12-07').monthly[0];
    assert.equal(summary.loans, 0);
    assert.equal(summary.returnedLoans, 1);

    insert.run(
      'early-local-checkout',
      'CB-02',
      new Date(2026, 11, 1, 0, 30).toISOString(),
      new Date(2026, 11, 2, 10).toISOString(),
      '返却済'
    );
    summary = LDB.getLendingAnalyticsSummary('2026-12-01', '2026-12-07').monthly[0];
    assert.equal(summary.loans, 1, '12月1日の日本時間0時台も期間に含める');

    insert.run(
      'open-row-with-return-time',
      'CB-03',
      new Date(2026, 11, 2, 10).toISOString(),
      new Date(2026, 11, 3, 11).toISOString(),
      '貸出中'
    );
    summary = LDB.getLendingAnalyticsSummary('2026-12-01', '2026-12-07').monthly[0];
    assert.equal(summary.loans, 2);
    assert.equal(summary.returnedLoans, 2);
  } finally {
    if (previousTimezone === undefined) delete process.env.TZ;
    else process.env.TZ = previousTimezone;
  }
});
