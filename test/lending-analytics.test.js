'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { summarizeLendingActivity } = require('../lib/lending-analytics');

test('月別貸出分析は対象期間の日数で平均を計算し、故障・延滞率を定義どおり算出する', () => {
  const result = summarizeLendingActivity({
    from: '2026-10-30',
    to: '2026-11-02',
    deviceCount: 12,
    loans: [
      { month: '2026-10', count: 6 },
      { month: '2026-11', count: 4 }
    ],
    returns: [
      { month: '2026-10', returnedLoans: 4, overdueReturns: 1 },
      { month: '2026-11', returnedLoans: 2, overdueReturns: 1 }
    ],
    failures: [
      { month: '2026-10', failureDevices: 1 },
      { month: '2026-11', failureDevices: 2 }
    ]
  });

  assert.equal(result.totalDevices, 12);
  assert.deepEqual(result.monthly, [
    {
      month: '2026-10',
      days: 2,
      loans: 6,
      averageLoansPerDay: 3,
      failureDevices: 1,
      failureRate: 8.3,
      returnedLoans: 4,
      overdueReturns: 1,
      overdueRate: 25
    },
    {
      month: '2026-11',
      days: 2,
      loans: 4,
      averageLoansPerDay: 2,
      failureDevices: 2,
      failureRate: 16.7,
      returnedLoans: 2,
      overdueReturns: 1,
      overdueRate: 50
    }
  ]);
});

test('月別貸出分析は実績0の月も含み、分母のない率をnullにする', () => {
  const result = summarizeLendingActivity({
    from: '2026-01-01',
    to: '2026-03-31',
    deviceCount: 0,
    loans: [{ month: '2026-02', count: 28 }],
    returns: [],
    failures: []
  });

  assert.deepEqual(result.monthly.map(month => month.month), ['2026-01', '2026-02', '2026-03']);
  assert.deepEqual(result.monthly.map(month => month.days), [31, 28, 31]);
  assert.equal(result.monthly[0].averageLoansPerDay, 0);
  assert.equal(result.monthly[0].failureRate, null);
  assert.equal(result.monthly[1].averageLoansPerDay, 1);
  assert.equal(result.monthly[1].overdueRate, null);
});

test('月別貸出分析は不正な日付範囲を拒否する', () => {
  assert.throws(() => summarizeLendingActivity({
    from: '2026-02-30',
    to: '2026-03-01',
    loans: [],
    returns: [],
    failures: [],
    deviceCount: 12
  }), /集計期間/);
});
