'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { handleAnalyticsLogListRequest, PAGE_SIZE } = require('../lib/analytics-log-list-api');

const now = () => new Date('2026-11-12T10:00:00.000Z');
const records = {
  analytics: [
    { id: 'a1', ts: '2026-11-12T09:00:00.000Z', event: 'api_error', category: 'http_5xx', statusCode: 503 },
    { id: 'a2', ts: '2026-11-11T09:00:00.000Z', event: 'local_action', action: 'checkoutCommit', outcome: 'failure' }
  ],
  server: [
    { ts: '2026-11-12T08:00:00.000Z', level: 'エラー', msg: 'Database failed' },
    { ts: '2026-10-01T08:00:00.000Z', level: '情報', msg: 'outside range' }
  ]
};

function request(query = '', authenticated = true) {
  return {
    req: {},
    url: new URL(`/api/analytics/logs${query}`, 'http://localhost'),
    verifySession: () => authenticated,
    analyticsLog: { listEvents: async days => ({ from: '2026-11-06', to: '2026-11-12', events: records.analytics }) },
    readSystemLogs: async (from, to) => {
      assert.equal(from, '2026-11-06');
      assert.equal(to, '2026-11-12');
      return records.server;
    },
    now
  };
}

test('ログ一覧APIは管理者認証を必須にし、無認証時はログにアクセスしない', async () => {
  const options = request('?days=invalid', false);
  let read = false;
  options.analyticsLog.listEvents = async () => { read = true; };
  const result = await handleAnalyticsLogListRequest(options);
  assert.equal(result.status, 403);
  assert.equal(read, false);
});

test('技術ログ一覧APIは分析イベントとサーバーログを新しい順に統合する', async () => {
  const result = await handleAnalyticsLogListRequest(request('?days=7'));
  assert.equal(result.status, 200);
  assert.equal(result.body.pagination.total, 3);
  assert.deepEqual(result.body.logs.map(log => log.source), ['analytics', 'server', 'analytics']);
  assert.equal(result.body.logs[0].category, 'http_5xx');
  assert.equal(result.body.logs[2].event, 'local_action');
});

test('ログ一覧APIは種別・エラー・キーワードで絞り込み、ページを安全に分割する', async () => {
  const errors = await handleAnalyticsLogListRequest(request('?days=7&level=error'));
  assert.equal(errors.body.pagination.total, 3);
  assert.ok(errors.body.logs.every(log => ['analytics', 'server'].includes(log.source)));

  const originalAnalytics = records.analytics;
  records.analytics = Array.from({ length: PAGE_SIZE + 1 }, (_, index) => ({
    id: `page-${index}`,
    ts: new Date(Date.parse('2026-11-12T07:00:00.000Z') - index * 1000).toISOString(),
    event: 'server_started'
  }));
  try {
    const firstPage = await handleAnalyticsLogListRequest(request('?days=7&source=analytics'));
    const secondPage = await handleAnalyticsLogListRequest(request('?days=7&source=analytics&page=2'));
    assert.equal(firstPage.body.logs.length, PAGE_SIZE);
    assert.equal(secondPage.body.logs.length, 1);
    assert.equal(secondPage.body.pagination.page, 2);
  } finally {
    records.analytics = originalAnalytics;
  }
});

test('ログ一覧APIは不正な期間・条件を拒否する', async () => {
  for (const query of ['?days=8', '?days=7&days=30', '?source=private', '?source=audit', '?source=all&source=server', '?level=verbose', '?page=0']) {
    const result = await handleAnalyticsLogListRequest(request(query));
    assert.equal(result.status, 400, query);
  }
  for (const query of [
    '?from=2026-11-01',
    '?to=2026-11-01',
    '?from=2026-02-30&to=2026-03-01',
    '?from=2026-11-02&to=2026-11-01',
    '?from=2026-11-01&to=2026-11-02&fromTime=25:00',
    '?from=2026-11-01&to=2026-11-02&toTime=9:00',
    '?from=2026-11-01&to=2026-11-02&days=7',
    '?from=2024-01-01&to=2026-11-01',
    '?from=2026-11-01&from=2026-11-02&to=2026-11-03'
  ]) {
    const result = await handleAnalyticsLogListRequest(request(query));
    assert.equal(result.status, 400, query);
  }
});

test('ログ一覧APIは開始・終了日と時刻で同じ日の中を絞り込む', async () => {
  const local = new Date(2026, 10, 12, 10, 30);
  const ymd = `${local.getFullYear()}-${String(local.getMonth() + 1).padStart(2, '0')}-${String(local.getDate()).padStart(2, '0')}`;
  const hm = `${String(local.getHours()).padStart(2, '0')}:${String(local.getMinutes()).padStart(2, '0')}`;
  const options = request();
  options.readSystemLogs = async () => [];
  options.analyticsLog = {
    listEventsRange: async () => ({
      events: [{ id: 'custom', ts: local.toISOString(), event: 'server_started' }]
    })
  };
  options.url = new URL(`/api/analytics/logs?source=analytics&from=${ymd}&to=${ymd}&fromTime=${hm}&toTime=${hm}`, 'http://localhost');

  const result = await handleAnalyticsLogListRequest(options);
  assert.equal(result.status, 200);
  assert.equal(result.body.pagination.total, 1);
  assert.equal(result.body.range.from, ymd);
  assert.equal(result.body.range.to, ymd);
  assert.equal(result.body.range.fromTime, hm);
  assert.equal(result.body.range.toTime, hm);
});

test('ログ一覧APIはカスタム期間をミリ秒で分析ログへ渡す', async () => {
  let passed = null;
  const options = request('?source=analytics&from=2026-11-11&to=2026-11-11');
  options.readSystemLogs = async () => [];
  options.analyticsLog = {
    listEventsRange: async (fromMs, toMs) => {
      passed = { fromMs, toMs };
      return { events: records.analytics };
    }
  };

  const result = await handleAnalyticsLogListRequest(options);
  assert.equal(result.status, 200);
  assert.equal(passed.fromMs, new Date(2026, 10, 11, 0, 0, 0, 0).getTime());
  assert.equal(passed.toMs, new Date(2026, 10, 11, 23, 59, 59, 999).getTime());
  assert.equal(result.body.pagination.total, 1);
});

test('ログ一覧APIは警告・情報レベルのみの絞り込みに対応する', async () => {
  const original = records.server;
  records.server = [
    { ts: '2026-11-12T08:30:00.000Z', level: 'WARN', msg: 'ディスク容量が少なくなっています' },
    { ts: '2026-11-12T08:00:00.000Z', level: 'INFO', msg: '定期同期が完了しました' }
  ];
  try {
    const warns = await handleAnalyticsLogListRequest(request('?days=7&source=server&level=warn'));
    assert.equal(warns.body.pagination.total, 1);
    assert.match(warns.body.logs[0].msg, /容量/);

    const infos = await handleAnalyticsLogListRequest(request('?days=7&source=server&level=info'));
    assert.equal(infos.body.pagination.total, 1);
    assert.match(infos.body.logs[0].msg, /同期/);
  } finally {
    records.server = original;
  }
});

test('ログ取得エラーは安全な500を返し、内部情報を応答に含めない', async () => {
  const logged = [];
  const options = request();
  options.readSystemLogs = async () => { throw new Error('C:\\private\\server.jsonl token'); };
  options.onError = error => logged.push(error.message);
  const result = await handleAnalyticsLogListRequest(options);
  assert.equal(result.status, 500);
  assert.equal(result.body.code, 'ANALYTICS_LOGS_READ_FAILED');
  assert.doesNotMatch(JSON.stringify(result.body), /private|token/);
  assert.equal(logged.length, 1);
});

test('ログ一覧APIはサーバールートから管理者認証付きで接続される', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const start = source.indexOf("method === 'GET' && url.pathname === '/api/analytics/logs'");
  const end = source.indexOf("url.pathname === '/api/board-analytics'", start);
  assert.ok(start !== -1 && end > start);
  const route = source.slice(start, end);
  assert.match(route, /handleAnalyticsLogListRequest/);
  assert.match(route, /verifySession/);
  assert.match(route, /readSystemLogs/);
  assert.doesNotMatch(route, /readAuditLogs/);
});
