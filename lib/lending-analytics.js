'use strict';

function isValidDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function safeCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function buildGradeClassUsageCsv(rows, range) {
  if (!Array.isArray(rows) || !range || !isValidDay(range.from) || !isValidDay(range.to) || range.from > range.to) {
    throw new Error('学年・学級別利用状況のCSVデータが正しくありません');
  }
  const headers = ['貸出月', '学年', '学級', '貸出件数', '利用者数（出席番号ベース）', '返却済件数', '延滞返却件数'];
  const lines = [
    ['集計期間', `${range.from} ～ ${range.to}`],
    [],
    headers,
    ...rows.map(row => [
      row.month,
      row.grade,
      row.className,
      row.checkoutCount,
      row.borrowerCount,
      row.returnedCount,
      row.overdueReturnCount
    ])
  ];
  return `\uFEFF${lines.map(line => line.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

function csvCell(value) {
  let text = value == null ? '' : String(value);
  if (/^[\s\u0000-\u001f]*[=+\-@]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

function summarizeLendingActivity({ from, to, loans, returns, failures, deviceCount }) {
  if (!isValidDay(from) || !isValidDay(to) || from > to) {
    throw new Error('貸出分析の集計期間が正しくありません');
  }
  if (!Array.isArray(loans) || !Array.isArray(returns) || !Array.isArray(failures)) {
    throw new Error('貸出分析の集計データが正しくありません');
  }

  const monthly = new Map();
  const start = new Date(`${from}T00:00:00.000Z`);
  const end = new Date(`${to}T00:00:00.000Z`);
  for (let cursor = start; cursor <= end;) {
    const month = cursor.toISOString().slice(0, 7);
    const monthStart = new Date(`${month}-01T00:00:00.000Z`);
    const nextMonth = new Date(Date.UTC(monthStart.getUTCFullYear(), monthStart.getUTCMonth() + 1, 1));
    const monthEnd = new Date(nextMonth.getTime() - 86400000);
    const rangeStart = start > monthStart ? start : monthStart;
    const rangeEnd = end < monthEnd ? end : monthEnd;
    const days = Math.floor((rangeEnd.getTime() - rangeStart.getTime()) / 86400000) + 1;
    monthly.set(month, {
      month,
      days,
      loans: 0,
      averageLoansPerDay: 0,
      failureDevices: 0,
      failureRate: null,
      returnedLoans: 0,
      overdueReturns: 0,
      overdueRate: null
    });
    cursor = nextMonth;
  }

  for (const row of loans) {
    const month = monthly.get(row.month);
    if (month) month.loans = safeCount(row.count);
  }
  for (const row of returns) {
    const month = monthly.get(row.month);
    if (month) {
      month.returnedLoans = safeCount(row.returnedLoans);
      month.overdueReturns = safeCount(row.overdueReturns);
    }
  }
  for (const row of failures) {
    const month = monthly.get(row.month);
    if (month) month.failureDevices = safeCount(row.failureDevices);
  }

  const totalDevices = safeCount(deviceCount);
  for (const month of monthly.values()) {
    month.averageLoansPerDay = Math.round((month.loans / month.days) * 100) / 100;
    month.failureRate = totalDevices > 0
      ? Math.round((month.failureDevices / totalDevices) * 1000) / 10
      : null;
    month.overdueRate = month.returnedLoans > 0
      ? Math.round((month.overdueReturns / month.returnedLoans) * 1000) / 10
      : null;
  }

  return { from, to, totalDevices, monthly: Array.from(monthly.values()) };
}

module.exports = { buildGradeClassUsageCsv, summarizeLendingActivity };
