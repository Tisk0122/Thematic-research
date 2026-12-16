'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const ADMIN = fs.readFileSync(path.join(__dirname, '..', 'js', 'admin.js'), 'utf8');
const SELECT = fs.readFileSync(path.join(__dirname, '..', 'js', 'admin-select.js'), 'utf8');

function extractBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `source block found: ${startMarker}`);
  return source.slice(start, end);
}

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

function migrationContext(apiJson) {
  const elements = new Map();
  const document = {
    visibilityState: 'visible',
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, {
        style: {},
        textContent: '',
        className: '',
        setAttribute() {}
      });
      return elements.get(id);
    },
    addEventListener() {}
  };
  const context = {
    document,
    window: {},
    apiJson,
    applyStorageStatusEverywhere() {},
    renderMigrationProgress() {},
    renderMigrateFloatProgress() {},
    showToast() {},
    console: { warn() {} },
    setInterval() { return 1; },
    clearInterval() {},
    Date,
    Number,
    Math
  };
  vm.createContext(context);
  vm.runInContext(
    extractBetween(ADMIN, 'let migrateFloatTimer = null;', '\nfunction _recordingFilterRecords()'),
    context
  );
  return { context, elements };
}

test('録画画面と共通進捗表示は同じ移行状況APIリクエストを共有する', async () => {
  const pending = deferred();
  let requests = 0;
  let cardRenders = 0;
  let floatRenders = 0;
  const { context } = migrationContext(() => {
    requests++;
    return pending.promise;
  });
  context.renderMigrationProgress = () => { cardRenders++; };
  context.renderMigrateFloatProgress = () => { floatRenders++; };

  const first = context.pollMigrationStatus();
  await context.pollStorageStatus();
  await context.pollMigrateFloat();
  assert.equal(requests, 1, '同時実行中の追加pollは通信を増やさない');

  pending.resolve({ externalStorage: false, migration: { running: true, total: 5, done: 2 } });
  await first;
  assert.equal(cardRenders, 1, '録画画面向け表示を1回更新する');
  assert.equal(floatRenders, 1, '全画面共通表示を1回更新する');
});

test('ヘルス確認中に届いたSSE更新は捨てず、完了後に1回だけ再取得する', async () => {
  const firstResponse = deferred();
  let requests = 0;
  const context = {
    document: { visibilityState: 'visible' },
    healthStatusRefreshInFlight: false,
    healthStatusRefreshQueued: false,
    lastHealthStatusRefreshAt: 0,
    sessionToken: 'active-session',
    apiJson: () => (++requests === 1 ? firstResponse.promise : Promise.resolve({ warnings: [], healthy: true })),
    renderHealthBanners() {},
    updateHealthTiles() {},
    setTopbarStatus() {},
    updateHealthTilesUnavailable() {},
    console: { error() {} },
    Date,
    Promise
  };
  vm.createContext(context);
  vm.runInContext(
    extractBetween(ADMIN, 'async function refreshHealthStatus() {', '\nfunction renderHealthBanners'),
    context
  );

  const first = context.refreshHealthStatus();
  await context.refreshHealthStatus();
  assert.equal(requests, 1, '取得中の呼び出しは重複リクエストにならない');
  firstResponse.resolve({ warnings: [], healthy: true });
  await first;
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(requests, 2, '進行中に届いた更新を完了後に1回反映する');
});

test('非表示タブでは移行状況APIを呼ばず、表示復帰後に再取得できる', async () => {
  let requests = 0;
  const { context } = migrationContext(async () => {
    requests++;
    return { externalStorage: false, migration: null };
  });
  context.document.visibilityState = 'hidden';
  await context.pollMigrationStatus();
  assert.equal(requests, 0);

  context.document.visibilityState = 'visible';
  await context.pollMigrationStatus();
  assert.equal(requests, 1);
});

test('SSE接続中はヘルス確認を30秒間隔に抑え、切断時は6秒pollへ戻す', () => {
  const liveBlock = extractBetween(ADMIN, 'function startOverviewLiveUpdates() {', '\n/* ============================================================\n   表示中のビューを自動更新');
  let timerCallback;
  let healthCalls = 0;
  class MockEventSource {
    constructor() { this.onopen = null; this.onerror = null; this.onmessage = null; }
    close() {}
  }
  const context = {
    overviewSSE: null,
    overviewSSEConnected: false,
    overviewPollTimer: null,
    lastHealthStatusRefreshAt: Date.now(),
    HEALTH_SSE_SAFETY_POLL_MS: 30000,
    EventSource: MockEventSource,
    ARDUINO_SERVER: 'http://localhost',
    document: {
      visibilityState: 'visible',
      getElementById: () => ({ classList: { contains: () => false } })
    },
    setInterval: callback => { timerCallback = callback; return 1; },
    clearInterval() {},
    refreshHealthStatus: () => { healthCalls++; },
    loadOverview: () => Promise.resolve(),
    fetchAllDoorStatus() {},
    pollStorageStatus() {},
    console: { error() {}, warn() {} },
    Date
  };
  vm.createContext(context);
  vm.runInContext(liveBlock, context);
  context.startOverviewLiveUpdates();
  context.overviewSSE.onopen();
  timerCallback();
  assert.equal(healthCalls, 0, 'SSE接続直後は短い間隔で重複取得しない');

  context.lastHealthStatusRefreshAt = Date.now() - 31000;
  timerCallback();
  assert.equal(healthCalls, 1, 'SSE接続中も30秒を超えたら安全確認する');

  context.overviewSSE.onerror();
  timerCallback();
  assert.equal(healthCalls, 2, 'SSE切断時は短いpollへフォールバックする');
});

test('カスタムセレクトは読み上げ名・選択状態・無効項目・文字入力検索を扱う', () => {
  assert.match(SELECT, /setAttribute\('role', 'combobox'\)/);
  assert.match(SELECT, /associatedLabel/);
  assert.match(SELECT, /aria-selected', i === select\.selectedIndex \? 'true' : 'false'/);
  assert.match(SELECT, /function findEnabledIndex\(/);
  assert.match(SELECT, /typeaheadBuffer/);
  assert.match(SELECT, /select\.form\.addEventListener\('reset'/);
  assert.match(ADMIN, /MIGRATION_STATUS_POLL_INTERVAL_MS = 3000/);
  assert.match(ADMIN, /const safeLength = Number\.isInteger\(parsedLength\)/);
  assert.match(ADMIN, /count\(status\.lastError\.attempts\)/);
  assert.match(SELECT, /attributeFilter: \['disabled', 'selected', 'label', 'required'/);
});
