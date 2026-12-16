'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { createBoardAnalyticsApi } = require('../lib/board-analytics-api');

function mockLendingAnalytics() {
  return {
    calls: [],
    async summarize(from, to) {
      this.calls.push([from, to]);
      return {
        from,
        to,
        monthly: [
          { loans: 11, returnedLoans: 8, overdueReturns: 2 },
          { loans: 3, returnedLoans: 1, overdueReturns: 1 }
        ],
        privateData: 'must not leak'
      };
    }
  };
}

test('公開ボード用APIは貸出実績だけを返し、技術ログを参照しない', async () => {
  const lendingAnalytics = mockLendingAnalytics();
  const api = createBoardAnalyticsApi({
    lendingAnalytics,
    now: () => new Date('2025-01-07T12:00:00.000Z')
  });
  const result = await api.handleRequest();

  assert.equal(result.status, 200);
  assert.equal(result.body.from, '2025-01-01');
  assert.equal(result.body.to, '2025-01-07');
  assert.deepEqual(result.body.lendingSummary, {
    loans: 14,
    returnedLoans: 9,
    overdueReturns: 3,
    overdueRate: 33.3
  });
  assert.equal('summary' in result.body, false);
  assert.equal('loggingStatus' in result.body, false);
  assert.equal(JSON.stringify(result.body).includes('must not leak'), false);
  assert.deepEqual(lendingAnalytics.calls, [['2025-01-01', '2025-01-07']]);
});

test('公開ボード用APIは日本時間の暦日で過去7日間を集計する', async () => {
  const previousTimezone = process.env.TZ;
  process.env.TZ = 'Asia/Tokyo';
  try {
    const lendingAnalytics = mockLendingAnalytics();
    const api = createBoardAnalyticsApi({
      lendingAnalytics,
      now: () => new Date('2026-12-06T16:30:00.000Z')
    });
    const result = await api.handleRequest();

    assert.equal(result.body.from, '2026-12-01');
    assert.equal(result.body.to, '2026-12-07');
    assert.deepEqual(lendingAnalytics.calls, [['2026-12-01', '2026-12-07']]);
  } finally {
    if (previousTimezone === undefined) delete process.env.TZ;
    else process.env.TZ = previousTimezone;
  }
});

test('公開ボード用APIはTTL内で集計をキャッシュする', async () => {
  const lendingAnalytics = mockLendingAnalytics();
  let nowMs = 0;
  const api = createBoardAnalyticsApi({
    lendingAnalytics,
    now: () => new Date(nowMs),
    cacheTtlMs: 1000
  });

  await api.handleRequest();
  await api.handleRequest();
  assert.equal(lendingAnalytics.calls.length, 1);
  nowMs = 1001;
  await api.handleRequest();
  assert.equal(lendingAnalytics.calls.length, 2);
});

test('公開ボード用APIは同時リクエストで集計を共有する', async () => {
  const lendingAnalytics = mockLendingAnalytics();
  const api = createBoardAnalyticsApi({ lendingAnalytics });
  const results = await Promise.all([api.handleRequest(), api.handleRequest()]);
  assert.equal(lendingAnalytics.calls.length, 1);
  assert.equal(results[0].status, 200);
  assert.equal(results[1].status, 200);
});

test('集計に失敗した場合は内部情報を含まない明示的な500を返す', async () => {
  const logged = [];
  const api = createBoardAnalyticsApi({
    lendingAnalytics: {
      summarize: async () => { throw new Error('C:\\private\\analytics secret'); }
    },
    onError: error => logged.push(error.message)
  });
  const result = await api.handleRequest();
  assert.equal(result.status, 500);
  assert.equal(result.body.code, 'BOARD_ANALYTICS_READ_FAILED');
  assert.equal(JSON.stringify(result.body).includes('secret'), false);
  assert.deepEqual(logged, ['C:\\private\\analytics secret']);
});

test('HTTPサーバーは公開ボードAPIを貸出集計だけに接続する', () => {
  const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const start = serverSource.indexOf("url.pathname === '/api/board-analytics'");
  const end = serverSource.indexOf('handleRequest()', start);
  assert.ok(start !== -1 && end > start);
  assert.doesNotMatch(serverSource.slice(start, end), /analyticsLog/);
  assert.match(serverSource, /createBoardAnalyticsApi\(\{\s*lendingAnalytics:\s*\{\s*summarize: \(from, to\) => getOperationalLDB\(\)\.getLendingAnalyticsSummary\(from, to\)/s);
});
