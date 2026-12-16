'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const adminSource = fs.readFileSync(path.join(__dirname, '..', 'js', 'admin.js'), 'utf8');
const adminCommonSource = fs.readFileSync(path.join(__dirname, '..', 'js', 'admin-ui-common.js'), 'utf8');
const adminHtml = fs.readFileSync(path.join(__dirname, '..', 'admin.html'), 'utf8');
const adminStyles = [
  fs.readFileSync(path.join(__dirname, '..', 'css', 'admin-components.css'), 'utf8'),
  fs.readFileSync(path.join(__dirname, '..', 'css', 'admin-analytics.css'), 'utf8'),
  fs.readFileSync(path.join(__dirname, '..', 'css', 'admin-logs.css'), 'utf8')
].join('\n');

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} が見つかること`);
  const end = source.indexOf('\nfunction ', start + 1);
  return source.slice(start, end === -1 ? source.length : end);
}

class ElementStub {
  constructor() {
    this.children = [];
    this.style = { setProperty: (name, value) => { this.style[name] = value; } };
    this.attributes = {};
    this.classNames = new Set();
    this.classList = {
      add: name => this.classNames.add(name),
      remove: name => this.classNames.delete(name)
    };
    this.disabled = false;
    this._text = '';
  }
  append(...elements) { this.children.push(...elements); }
  replaceChildren(...elements) { this.children = [...elements]; this._text = ''; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  set textContent(value) { this._text = String(value); this.children = []; }
  get textContent() { return this._text; }
}

function analyticsUiContext() {
  const elements = new Map();
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, new ElementStub());
      return elements.get(id);
    },
    createElement() { return new ElementStub(); }
  };
  const start = adminSource.indexOf('let analyticsSummaryRequestId = 0;');
  const end = adminSource.indexOf('function renderBarChart(', start);
  assert.notEqual(start, -1, '分析UIロジックが見つかること');
  assert.notEqual(end, -1, '分析UIロジックの終端が見つかること');
  const context = {
    document, console, URLSearchParams, setTimeout, clearTimeout,
    fmtDate: value => {
      const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value || '');
      return match ? `${Number(match[1])}年${Number(match[2])}月${Number(match[3])}日` : '—';
    },
    fmtMonthDay: value => {
      const match = /^\d{4}-(\d{2})-(\d{2})$/.exec(value || '');
      return match ? `${Number(match[1])}月${Number(match[2])}日` : '—';
    }
  };
  vm.createContext(context);
  vm.runInContext(
    `${extractFunction(adminCommonSource, 'escHtml')}\n${adminSource.slice(start, end)}\nglobalThis.analyticsUi = { renderAnalyticsSummary, renderAnalyticsCompleteness, renderAnalyticsLogEntries };`,
    context
  );
  return { elements, analyticsUi: context.analyticsUi };
}

test('30日分の表をページ送りなしで表示し、最新の日付を先頭にする', () => {
  const { elements, analyticsUi } = analyticsUiContext();
  const daily = Array.from({ length: 30 }, (_, index) => {
    const day = new Date(Date.UTC(2025, 10, 9 + index)).toISOString().slice(0, 10);
    return { day, total: index, events: { api_error: index % 5 }, outcomes: { success: index }, errorCategories: {}, statusCodes: {} };
  });
  analyticsUi.renderAnalyticsSummary({
    total: 365,
    events: { local_action: 365 },
    outcomes: { success: 300, failure: 65 },
    errorCategories: {},
    statusCodes: {},
    daily
  });
  const body = elements.get('analytics-daily-body');
  assert.equal(body.children.length, 30);
  const latest = daily[daily.length - 1].day.split('-').map(Number);
  const earliest = daily[0].day.split('-').map(Number);
  assert.equal(body.children[0].children[0].textContent, `${latest[0]}年${latest[1]}月${latest[2]}日`);
  assert.equal(body.children[body.children.length - 1].children[0].textContent,
    `${earliest[0]}年${earliest[1]}月${earliest[2]}日`);
});

test('分析画面は欠落件数を警告し、不正な日付を安全な表示にする', () => {
  const { elements, analyticsUi } = analyticsUiContext();
  analyticsUi.renderAnalyticsCompleteness({
    localOnly: true,
    retentionDays: 30,
    droppedEvents: 2,
    pendingSpool: false,
    lastErrorCode: 'ANALYTICS_SPOOL_FULL'
  });
  assert.match(elements.get('analytics-completeness-status').textContent, /端末内部に最大30日・50MiB保存/);
  assert.match(elements.get('analytics-completeness-status').textContent, /USB\/SDには保存しません/);
  assert.match(elements.get('analytics-completeness-status').textContent, /記録できなかったイベントが 2 件/);
  analyticsUi.renderAnalyticsSummary({
    total: 1,
    events: { local_action: 1 },
    outcomes: {},
    errorCategories: {},
    statusCodes: {},
    daily: [{ day: 'not-a-date', total: 1, outcomes: {}, events: {}, errorCategories: {}, statusCodes: {} }]
  });
  assert.equal(elements.get('analytics-daily-body').children[0].children[0].textContent, '—');
  assert.equal(elements.get('analytics-daily-body').children[0].children.length, 5);
});

test('分析画面のJavaScriptが参照する主要要素をHTMLに用意する', () => {
  for (const id of [
    'analytics-summary-status',
    'analytics-completeness-status',
    'analytics-range',
    'analytics-summary-totals',
    'analytics-event-breakdown',
    'analytics-error-breakdown',
    'analytics-status-breakdown',
    'analytics-daily-chart',
    'analytics-daily-labels',
    'analytics-daily-body',
    'analytics-log-source',
    'analytics-log-level',
    'analytics-log-search',
    'analytics-log-status',
    'analytics-log-list',
    'analytics-log-page-label',
    'analytics-log-prev',
    'analytics-log-next'
  ]) {
    assert.match(adminHtml, new RegExp(`id="${id}"`), `${id} がHTMLに存在すること`);
  }
  assert.match(adminHtml, /id="analytics-summary-status"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(adminHtml, /<select id="analytics-range" class="select analytics-range-select"/);
  assert.match(adminHtml, /id="analytics-refresh-btn"/);
  assert.doesNotMatch(adminHtml, /analytics-page-(prev|next|label)|日別分析結果のページ操作/);
  const summaryRangeStart = adminHtml.indexOf('<select id="analytics-range"');
  const summaryRangeEnd = adminHtml.indexOf('</select>', summaryRangeStart);
  const summaryRange = adminHtml.slice(summaryRangeStart, summaryRangeEnd);
  assert.match(summaryRange, /value="7"/);
  assert.match(summaryRange, /value="30" selected/);
  assert.doesNotMatch(summaryRange, /value="90"|value="365"/);
  assert.match(adminStyles, /\.analytics-daily-bar\s*\{[^}]*background:\s*linear-gradient\([^;]*var\(--ok-strong\)/);
  assert.doesNotMatch(adminHtml, /analytics-monthly|貸出・故障・延滞の月別推移/);
  assert.match(adminHtml, /ログを検索・絞り込みできます。詳細な診断情報は必要なときだけ展開できます。/);
  assert.match(adminHtml, /使用統計/);
  assert.match(adminHtml, /詳細なシステム診断/);
  assert.match(adminHtml, /イベント内訳・エラー分類・日別推移を必要なときだけ確認できます。/);
  assert.doesNotMatch(adminHtml, /<option value="audit">操作履歴<\/option>/);
  assert.match(adminSource, /\/api\/analytics\/logs\?/);
});

test('使用統計は運用状態の重複カードを避け、保守ログを専用区分へ分ける', () => {
  const statsView = adminHtml.slice(
    adminHtml.indexOf('id="view-stats"'),
    adminHtml.indexOf('id="view-logs"')
  );
  const nav = adminHtml.slice(
    adminHtml.indexOf('<nav class="sidebar"'),
    adminHtml.indexOf('<main class="main"')
  );
  const loadStatsStart = adminSource.indexOf('async function loadStats(');
  const loadStatsEnd = adminSource.indexOf('\nlet analyticsSummaryRequestId', loadStatsStart);
  const loadStats = adminSource.slice(loadStatsStart, loadStatsEnd);

  assert.match(statsView, /延滞返却件数/);
  assert.match(statsView, /直近5,000件の履歴/);
  assert.doesNotMatch(statsView, /stats-failed-count|stats-bl-count/);
  assert.doesNotMatch(loadStats, /getFailures|getBlacklist/);
  assert.match(nav, /sidebar-section-label">統計・操作履歴<\/div>[\s\S]*data-view="audit"/);
  assert.match(nav, /sidebar-section-label">設定・保守<\/div>[\s\S]*data-view="logs"/);
  assert.ok(nav.indexOf('data-view="logs"') > nav.indexOf('sidebar-section-label">設定・保守</div>'));
});

test('ログ詳細一覧は各ログ系統を安全なテキストとして表示し、エラーを強調する', () => {
  const { elements, analyticsUi } = analyticsUiContext();
  const unsafeText = '<img src=x onerror=alert(1)>';
  analyticsUi.renderAnalyticsLogEntries({
    range: { from: '2026-11-06', to: '2026-11-12' },
    pagination: { page: 1, pageCount: 2, total: 51 },
    logs: [
      { source: 'analytics', event: 'api_error', timestamp: '2026-11-12T09:00:00.000Z', category: 'http_5xx', statusCode: 503 },
      { source: 'server', level: 'エラー', timestamp: '2026-11-12T08:00:00.000Z', message: unsafeText }
    ]
  });
  const rows = elements.get('analytics-log-list').children;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].children[1].textContent, 'エラー');
  assert.equal(rows[0].children[2].textContent, '分析');
  assert.match(rows[0].children[3].textContent, /HTTP 5xx/);
  assert.equal(rows[1].children[1].textContent, 'エラー');
  assert.equal(rows[1].children[2].textContent, 'サーバー');
  assert.equal(rows[1].children[3].textContent, unsafeText);
  assert.equal(rows[1].children[1].className, 'analytics-log-line-level is-error');
  assert.match(elements.get('analytics-log-status').textContent,
    /2026年11月6日.*2026年11月12日.*51件中 2件を表示/);
  assert.equal(elements.get('analytics-log-prev').disabled, true);
  assert.equal(elements.get('analytics-log-next').disabled, false);
});

test('使用統計を概況・貸出傾向のセクションに分け、システムログは独立した画面にまとめる', () => {
  for (const section of ['overview', 'trends']) {
    assert.match(adminHtml, new RegExp(`id="stats-section-${section}"`));
  }
  const statsView = adminHtml.slice(
    adminHtml.indexOf('id="view-stats"'),
    adminHtml.indexOf('id="view-logs"')
  );
  assert.match(statsView, /貸出の概況/);
  assert.match(statsView, /貸出の傾向/);
  assert.doesNotMatch(statsView, /stats-section-nav|href="#stats-section-(overview|trends)"/);
  assert.match(adminHtml, /時間帯と日ごとの利用を並べて/);
  assert.match(adminHtml, /id="stats-hourly-bars"/);
  assert.match(adminHtml, /id="stats-daily-bars"/);
  assert.match(adminHtml, /学年・学級別の利用状況/);
  assert.match(adminHtml, /id="grade-class-usage-range"/);
  assert.match(adminHtml, /id="grade-class-usage-body"/);
  assert.match(adminHtml, /氏名・メールアドレス・出席番号は含みません/);
  assert.match(adminHtml, /CSVはUSB\/SD接続時に自動作成/);
  assert.match(adminSource, /api\/usage\/grade-class\?days=/);
  assert.doesNotMatch(adminSource, /saveGradeClassUsageCsv/);
  assert.doesNotMatch(adminHtml, /USB\/SDにCSVを保存/);

  // ログ分析は「使用統計」から切り離し、サイドバーの専用画面から開く
  const statsStart = adminHtml.indexOf('id="view-stats"');
  const logsStart = adminHtml.indexOf('id="view-logs"');
  const remoteStart = adminHtml.indexOf('id="view-remote"');
  assert.ok(statsStart > -1 && logsStart > statsStart && remoteStart > logsStart);
  assert.doesNotMatch(adminHtml.slice(statsStart, logsStart), /id="stats-section-logs"/);
  assert.match(adminHtml, /data-view="logs"/);
  assert.match(adminHtml, /id="analytics-log-list"/);
  const logsView = adminHtml.slice(logsStart, remoteStart);
  const logListPosition = logsView.indexOf('analytics-log-explorer');
  const diagnosticsPosition = logsView.indexOf('id="analytics-summary-card"');
  assert.ok(logListPosition > -1 && diagnosticsPosition > logListPosition);
  assert.equal((logsView.match(/class="stats-section stats-section-logs"/g) || []).length, 2);
  assert.match(logsView, /stats-section-index" aria-hidden="true">01/);
  assert.match(logsView, /stats-section-index" aria-hidden="true">02/);
  assert.doesNotMatch(logsView, /class="stats-section-nav"/);
  assert.match(logsView, /<details class="analytics-diagnostics-disclosure"/);
  assert.match(logsView, /<div class="card analytics-card" id="analytics-summary-card">/);
  assert.match(adminStyles, /\.analytics-log-toolbar\s*\{[^}]*display:\s*grid;/);
  assert.match(adminStyles, /\.analytics-log-terminal\s*\{[^}]*overflow:\s*auto;/);
  assert.doesNotMatch(adminStyles, /\.analytics-log-terminal\s*\{[^}]*max-height:\s*560px/);
  assert.match(adminStyles, /@media \(max-width: 760px\) \{[\s\S]*?\.analytics-log-toolbar \{ grid-template-columns: repeat\(2,/);
  assert.match(adminStyles, /@media \(max-width: 520px\) \{[\s\S]*?\.analytics-log-toolbar \{ grid-template-columns: minmax\(0, 1fr\)/);
  assert.match(adminSource, /logs: \(\) => loadAnalyticsLogEntries\(\{ force: true \}\)/);
  assert.match(adminStyles, /\.stats-section\s*\{[^}]*border-bottom:\s*1px solid var\(--border-strong\)/);
  assert.match(adminStyles, /\.stats-trend-grid\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(adminStyles, /\.stats-trend-grid\s*\{[^}]*margin-top:\s*16px/);
  assert.match(adminStyles, /@media \(max-width: 760px\) \{[\s\S]*?\.stats-trend-grid \{ grid-template-columns: minmax\(0, 1fr\);/);
});
