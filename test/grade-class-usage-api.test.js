'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  getUsageDateRange,
  handleGradeClassUsageRequest,
  writeGradeClassUsageCsv,
  writeGradeClassUsageSnapshots
} = require('../lib/grade-class-usage-api');

function request(pathname) {
  return { req: {}, url: new URL(pathname, 'http://localhost') };
}

test('利用状況の期間は許可された日数で今日を含む日付範囲になる', () => {
  const { url } = request('/api/usage/grade-class?days=30');
  assert.deepEqual(getUsageDateRange(url, new Date('2024-03-01T01:00:00.000Z')), {
    days: 30,
    from: '2024-02-01',
    to: '2024-03-01'
  });
  assert.equal(getUsageDateRange(request('/api/usage/grade-class').url, new Date('2024-03-01T01:00:00.000Z')).days, 365);
  for (const query of ['days=7', 'days=31', 'days=', 'days=30&days=90']) {
    assert.equal(getUsageDateRange(request(`/api/usage/grade-class?${query}`).url), null, query);
  }
});

test('利用状況APIは認証を期間検証より先に要求する', async () => {
  let summarized = false;
  const result = await handleGradeClassUsageRequest({
    ...request('/api/usage/grade-class?days=invalid'),
    method: 'GET',
    verifySession: () => false,
    lendingAnalytics: { summarizeByGradeClass: async () => { summarized = true; } }
  });
  assert.equal(result.status, 403);
  assert.equal(summarized, false);
});

test('不正な期間は集計を実行せず400で拒否する', async () => {
  let summarized = false;
  const result = await handleGradeClassUsageRequest({
    ...request('/api/usage/grade-class?days=31'),
    method: 'GET',
    verifySession: () => true,
    lendingAnalytics: { summarizeByGradeClass: async () => { summarized = true; } }
  });
  assert.equal(result.status, 400);
  assert.equal(result.body.code, 'INVALID_USAGE_RANGE');
  assert.equal(summarized, false);
});

test('利用状況APIはCSV保存のPOSTを受け付けない', async () => {
  const result = await handleGradeClassUsageRequest({
    ...request('/api/usage/grade-class?days=90'),
    method: 'POST',
    verifySession: () => true,
    lendingAnalytics: { summarizeByGradeClass: async () => assert.fail('POSTでは集計しない') }
  });
  assert.equal(result.status, 405);
});

test('自動CSV生成は30・90・365日分を保存し、個人情報を含めない', async () => {
  const rows = [{
    month: '2026-03',
    grade: '7年',
    className: '2組',
    checkoutCount: 4,
    borrowerCount: 3,
    returnedCount: 3,
    overdueReturnCount: 1,
    name: 'must not be exported',
    attendanceNumber: 'must not be exported'
  }];
  const writes = [];
  const result = await writeGradeClassUsageSnapshots({
    lendingAnalytics: { summarizeByGradeClass: async () => rows },
    externalRoot: 'usb-root',
    writeCsv: async args => {
      writes.push(args);
      return `usage-statistics/${args.filename}`;
    },
    now: new Date('2026-03-31T12:00:00.000Z')
  });
  assert.deepEqual(writes.map(write => write.filename), [
    'usage-by-grade-class-30d.csv',
    'usage-by-grade-class-90d.csv',
    'usage-by-grade-class-365d.csv'
  ]);
  assert.equal(result.length, 3);
  for (const write of writes) {
    assert.equal(write.externalRoot, 'usb-root');
    assert.match(write.content, /学年/);
    assert.match(write.content, /出席番号ベース/);
    assert.doesNotMatch(write.content, /must not be exported/);
  }
});

test('HTTPサーバーは認証付き読み取りAPIとCSV自動更新を接続する', () => {
  const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(serverSource, /handleGradeClassUsageRequest/);
  assert.match(serverSource, /url\.pathname === '\/api\/usage\/grade-class'/);
  assert.match(serverSource, /getOperationalLDB\(\)\.getGradeClassUsageSummary\(from, to\)/);
  assert.match(serverSource, /writeGradeClassUsageSnapshots/);
  assert.match(serverSource, /scheduleDailyGradeClassUsageRefresh\(\)/);
  assert.match(serverSource, /GRADE_CLASS_USAGE_REFRESH_ACTIONS\.has\(action\)/);
  assert.match(serverSource, /if \(!externalRoot \|\| isTestModeEnabled\(\)\) return;/);
});

test('CSV保存先を分析フォルダーに限定し、同じ期間のファイルを安全に更新する', async t => {
  const externalRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grade-class-csv-'));
  t.after(() => fs.rmSync(externalRoot, { recursive: true, force: true }));

  assert.equal(await writeGradeClassUsageCsv({
    externalRoot,
    filename: 'usage-by-grade-class-30d.csv',
    content: 'first'
  }), 'usage-statistics/usage-by-grade-class-30d.csv');
  assert.equal(await writeGradeClassUsageCsv({
    externalRoot,
    filename: 'usage-by-grade-class-30d.csv',
    content: 'updated'
  }), 'usage-statistics/usage-by-grade-class-30d.csv');
  assert.equal(
    fs.readFileSync(path.join(externalRoot, 'usage-statistics', 'usage-by-grade-class-30d.csv'), 'utf8'),
    'updated'
  );
  await assert.rejects(
    writeGradeClassUsageCsv({ externalRoot, filename: '..\\outside.csv', content: 'nope' }),
    /ファイル名/
  );
});
