'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { handleAnalyticsSummaryRequest } = require('../lib/analytics-summary-api');

function request(url) {
  return { req: {}, url: new URL(url, 'http://localhost') };
}

test('分析APIは認証を期間検証より先に要求し、無認証時は集計しない', async () => {
  let summarized = false;
  const result = await handleAnalyticsSummaryRequest({
    ...request('/api/analytics/summary?days=invalid'),
    verifySession: () => false,
    analyticsLog: { summarize: async () => { summarized = true; } }
  });
  assert.equal(result.status, 403);
  assert.equal(result.body.ok, false);
  assert.equal(summarized, false);
});

test('分析APIは許可された期間と省略時の既定期間を返す', async () => {
  const calls = [];
  const dependencies = {
    verifySession: () => true,
    analyticsLog: {
      summarize: async days => {
        calls.push(days);
        return { days, from: '2026-11-02', to: '2026-11-08', total: 0, daily: [] };
      },
      status: async () => ({
        droppedEvents: 0,
        localOnly: true,
        lastErrorCode: '',
        pendingSpool: false,
        retentionDays: 30,
        localSpoolBytes: 0,
        sensitiveInternalPath: 'must not be returned'
      })
    }
  };
  for (const days of [7, 30]) {
    const result = await handleAnalyticsSummaryRequest({
      ...request(`/api/analytics/summary?days=${days}`),
      ...dependencies
    });
    assert.equal(result.status, 200);
    assert.equal(result.body.summary.days, days);
    assert.equal(result.body.loggingStatus.localOnly, true);
    assert.equal(result.body.loggingStatus.retentionDays, 30);
    assert.equal('lendingSummary' in result.body, false);
  }
  const defaultResult = await handleAnalyticsSummaryRequest({
    ...request('/api/analytics/summary'),
    ...dependencies
  });
  assert.equal(defaultResult.body.summary.days, 30);
  assert.deepEqual(calls, [7, 30, 30]);
  assert.equal('sensitiveInternalPath' in defaultResult.body.loggingStatus, false);
});

test('分析APIは不正・重複した期間指定を400で拒否し、集計を実行しない', async () => {
  let summarized = false;
  const analyticsLog = {
    summarize: async () => { summarized = true; },
    status: async () => ({})
  };
  for (const query of ['days=', 'days=8', 'days=07', 'days=7.0', 'days=90', 'days=365', 'days=7&days=30', 'days=7%20']) {
    const result = await handleAnalyticsSummaryRequest({
      ...request(`/api/analytics/summary?${query}`),
      verifySession: () => true,
      analyticsLog
    });
    assert.equal(result.status, 400, query);
    assert.equal(result.body.code, 'INVALID_ANALYTICS_RANGE');
  }
  assert.equal(summarized, false);
});

test('分析データ読込エラーは安全な500応答になり、内部例外は応答に漏らさない', async () => {
  const logged = [];
  const result = await handleAnalyticsSummaryRequest({
    ...request('/api/analytics/summary?days=30'),
    verifySession: () => true,
    analyticsLog: {
      summarize: async () => { throw new Error('C:\\private\\analytics.jsonl secret-token'); },
      status: async () => ({})
    },
    onError: error => logged.push(error.message)
  });
  assert.equal(result.status, 500);
  assert.equal(result.body.code, 'ANALYTICS_READ_FAILED');
  assert.equal(result.body.error.includes('secret-token'), false);
  assert.equal(logged.length, 1);
});

test('ログ記録側の例外が分析APIの応答を壊さない', async () => {
  const result = await handleAnalyticsSummaryRequest({
    ...request('/api/analytics/summary'),
    verifySession: () => true,
    analyticsLog: {
      summarize: async () => { throw new Error('read failed'); },
      status: async () => ({})
    },
    onError: () => { throw new Error('logger failed'); }
  });
  assert.equal(result.status, 500);
  assert.equal(result.body.code, 'ANALYTICS_READ_FAILED');
});

test('HTTPサーバーは認証付きの技術ログ分析APIを使用統計と独立して接続する', () => {
  const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const start = serverSource.indexOf("url.pathname === '/api/analytics/summary'");
  const end = serverSource.indexOf("url.pathname === '/api/usage/grade-class'", start);
  assert.ok(start !== -1 && end > start);
  const route = serverSource.slice(start, end);
  assert.match(route, /handleAnalyticsSummaryRequest\(\{[\s\S]{0,160}verifySession,[\s\S]{0,160}analyticsLog/);
  assert.doesNotMatch(route, /lendingAnalytics/);
});
