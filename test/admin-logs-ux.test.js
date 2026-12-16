'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');
const adminSource = fs.readFileSync(path.join(root, 'js', 'admin.js'), 'utf8');
const logCss = fs.readFileSync(path.join(root, 'css', 'admin-logs.css'), 'utf8');
const componentCss = fs.readFileSync(path.join(root, 'css', 'admin-components.css'), 'utf8');
const dateCss = fs.readFileSync(path.join(root, 'css', 'admin-flatpickr.css'), 'utf8');
const dateJs = fs.readFileSync(path.join(root, 'js', 'admin-date-filters.js'), 'utf8');

class ElementStub {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
    this.attributes = {};
    this.className = '';
    this.textContent = '';
    this.disabled = false;
    this.dateTime = '';
  }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = [...children]; }
  setAttribute(name, value) { this.attributes[name] = value; }
}

function createRenderContext() {
  const elements = new Map([
    'analytics-log-list',
    'analytics-log-status',
    'analytics-log-page-label',
    'analytics-log-prev',
    'analytics-log-next',
    'analytics-log-stat-total',
    'analytics-log-stat-error',
    'analytics-log-stat-warning',
    'analytics-log-stat-info',
    'analytics-log-line-count'
  ].map(id => [id, new ElementStub('div')]));
  const document = {
    getElementById(id) { return elements.get(id) || null; },
    createElement(tagName) { return new ElementStub(tagName); }
  };
  const sourceStart = adminSource.indexOf('let analyticsSummaryRequestId = 0;');
  const sourceEnd = adminSource.indexOf('async function loadAnalyticsLogEntries(options) {', sourceStart);
  assert.ok(sourceStart >= 0 && sourceEnd > sourceStart, 'ログ描画関数を抽出できる');
  const context = {
    document, Date, Map, Number, String, Object,
    fmtDate: value => {
      const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value || '');
      return match ? `${Number(match[1])}年${Number(match[2])}月${Number(match[3])}日` : '—';
    }
  };
  vm.createContext(context);
  vm.runInContext(adminSource.slice(sourceStart, sourceEnd), context);
  return { context, elements };
}

test('システムログはターミナル形式の簡潔なログ行として描画され、件数を集計する', () => {
  const { context, elements } = createRenderContext();
  const list = elements.get('analytics-log-list');
  const status = elements.get('analytics-log-status');
  const pageLabel = elements.get('analytics-log-page-label');
  const previous = elements.get('analytics-log-prev');
  const next = elements.get('analytics-log-next');

  context.renderAnalyticsLogEntries({
    logs: [
      {
        timestamp: new Date(2026, 11, 3, 9, 5, 2).getTime(),
        source: 'analytics', level: 'ERROR', event: 'api_error',
        category: 'timeout', outcome: 'failure', message: '応答待ちがタイムアウト'
      },
      {
        timestamp: new Date(2026, 11, 3, 9, 4, 1).getTime(),
        source: 'server', level: 'WARN', message: '保存領域の残量が少なくなっています'
      }
    ],
    pagination: { total: 18, page: 1, pageCount: 2 },
    range: { from: '2026-12-03', to: '2026-12-03', fromTime: '00:00', toTime: '23:59' }
  });

  assert.equal(list.children.length, 2, 'ログ1件につきターミナル行1件');
  assert.equal(list.children[0].className, 'analytics-log-line is-error');
  assert.equal(list.children[1].className, 'analytics-log-line is-warning');
  assert.equal(list.children[0].children[1].textContent, 'エラー');
  assert.equal(list.children[0].children[2].textContent, '分析');
  assert.match(list.children[0].children[3].textContent, /APIエラー.*タイムアウト/);
  assert.equal(list.children[1].children[1].textContent, '警告');
  assert.equal(list.children[1].children[2].textContent, 'サーバー');
  assert.equal(list.children[1].children[3].textContent, '保存領域の残量が少なくなっています');
  assert.match(status.textContent, /2026年12月3日.*18件/);
  assert.equal(pageLabel.textContent, '1 / 2ページ');
  assert.equal(previous.disabled, true);
  assert.equal(next.disabled, false);
  assert.equal(elements.get('analytics-log-stat-total').textContent, '18');
  assert.equal(elements.get('analytics-log-stat-error').textContent, '1');
  assert.equal(elements.get('analytics-log-stat-warning').textContent, '1');
  assert.equal(elements.get('analytics-log-stat-info').textContent, '0');
  assert.equal(elements.get('analytics-log-line-count').textContent, '2行');
  assert.match(list.children[0].children[0].textContent, /2026年12月3日 09:05:02/);
});

test('ログが0件の場合はターミナル内に空状態を表示して統計を0にする', () => {
  const { context, elements } = createRenderContext();
  context.renderAnalyticsLogEntries({
    logs: [],
    pagination: { total: 0, page: 1, pageCount: 0 },
    range: { from: '2026-12-03', to: '2026-12-03' }
  });
  const list = elements.get('analytics-log-list');
  assert.equal(list.children.length, 1);
  assert.equal(list.children[0].className, 'analytics-log-empty');
  assert.match(list.children[0].textContent, /条件に一致するログはありません/);
  assert.equal(elements.get('analytics-log-page-label').textContent, '0 / 0ページ');
  assert.equal(elements.get('analytics-log-stat-total').textContent, '0');
  assert.equal(elements.get('analytics-log-stat-error').textContent, '0');
  assert.equal(elements.get('analytics-log-line-count').textContent, '0行');
});

test('ターミナル画面の絞り込み・更新・ページ操作の既存IDとCSP属性を維持する', () => {
  for (const id of [
    'analytics-log-period', 'analytics-log-source', 'analytics-log-level',
    'analytics-log-search', 'analytics-log-search-btn', 'analytics-logs-refresh-btn',
    'analytics-log-custom-apply', 'analytics-log-prev', 'analytics-log-next'
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `${id} が存在する`);
  }
  assert.match(html, /id="analytics-log-period"[^>]*data-csp-change-id/);
  assert.match(html, /id="analytics-log-source"[^>]*data-csp-change-id/);
  assert.match(html, /id="analytics-log-level"[^>]*data-csp-change-id/);
  assert.match(html, /id="analytics-log-search-btn"[^>]*data-csp-click-id/);
  assert.match(html, /id="analytics-logs-refresh-btn"[^>]*data-csp-click-id/);
  assert.match(html, /id="analytics-log-prev"[^>]*data-csp-click-id/);
  assert.match(html, /id="analytics-log-next"[^>]*data-csp-click-id/);
});

test('期間指定の日付と時刻は開始・終了のペアに分かれ、ラベルが関連付けられている', () => {
  assert.match(html, /id="analytics-log-from-date"[^>]*data-filter-date-picker/);
  assert.match(html, /id="analytics-log-to-date"[^>]*data-filter-date-picker/);
  assert.match(html, /for="analytics-log-from-date"/);
  assert.match(html, /for="analytics-log-to-date"/);
  assert.match(html, /analytics-log-datetime-group[\s\S]*?開始日時[\s\S]*?analytics-log-from-date[\s\S]*?analytics-log-from-time/);
  assert.match(html, /analytics-log-datetime-group[\s\S]*?終了日時[\s\S]*?analytics-log-to-date[\s\S]*?analytics-log-to-time/);
  assert.match(html, /id="analytics-log-list"[^>]*role="list"/);
  assert.doesNotMatch(html, /id="analytics-log-list"[^>]*aria-live=/);
  assert.match(html, /id="analytics-log-status" role="status" aria-live="polite"/);
  assert.match(html, /analytics-log-console-topbar/);
  assert.match(html, /analytics-log-stat-total/);
  assert.match(html, /analytics-log-stat-error/);
  assert.doesNotMatch(html, /id="analytics-log-body"|analytics-log-table/);
  assert.match(html, /css\/admin-logs\.css/);
});


test('ログ用CSSを分離しても貸出停止設定のスタイルを維持する', () => {
  assert.match(componentCss, /\.global-suspension-panel\s*\{/);
  assert.match(componentCss, /\.global-suspension-status\.is-active\s*\{/);
  assert.match(componentCss, /\.global-suspension-actions\s*\{/);
});

test('Flatpickrの日付配列はライブラリ標準の7列レイアウトを維持する', () => {
  assert.doesNotMatch(dateCss, /\.flatpickr-weekdaycontainer\s*\{[^}]*width:\s*100%\s*!important/);
  assert.doesNotMatch(dateCss, /\.dayContainer\s*\{[^}]*display:\s*flex/);
  assert.doesNotMatch(dateCss, /\.flatpickr-day\s*\{[^}]*flex:\s*0 0 14\.2857143%/);
  assert.match(dateCss, /width:\s*330px/);
  assert.match(dateCss, /padding:\s*9px 10px 10px/);
});

test('日付ピッカーの幅はFlatpickr標準グリッドに合わせ、画面端では外枠だけを調整する', () => {
  assert.match(dateCss, /@media \(max-width: 350px\)/);
  assert.match(dateCss, /width:\s*310px/);
  assert.match(dateCss, /\.flatpickr-day\s*\{[\s\S]*?height:\s*38px/);
  assert.doesNotMatch(dateCss, /calc\(\(100vw - 68px\) \/ 7\)/);
  assert.match(dateJs, /position:\s*'auto'/);
  assert.match(dateJs, /animate:\s*false/);
  assert.match(dateJs, /aria-haspopup',\s*'dialog'/);
});

test('ログ出力は暗色ターミナル・等幅フォント・画面幅対応の行レイアウトで表示する', () => {
  assert.match(logCss, /\.analytics-log-terminal\s*\{[\s\S]*?background:\s*var\(--terminal-bg\)/);
  assert.match(logCss, /font-family:\s*var\(--font-mono\)/);
  assert.match(logCss, /\.analytics-log-line\s*\{[\s\S]*?grid-template-columns:/);
  assert.match(logCss, /\.analytics-log-line-level\.is-error/);
  assert.match(logCss, /\.analytics-log-line-level\.is-warning/);
  assert.match(logCss, /@media \(max-width: 760px\)/);
  assert.match(logCss, /@media \(max-width: 520px\)/);
  assert.match(logCss, /data-admin-text-size-expanded="true"/);
  assert.doesNotMatch(logCss, /analytics-log-day-heading|analytics-log-entry-header/);
});

test('Flatpickrは日本語設定で初期化し、表示用入力欄にもラベルを引き継ぐ', () => {
  const input = {
    id: 'analytics-log-from-date',
    value: '',
    attributes: { 'aria-label': '開始日' },
    _flatpickr: null,
    getAttribute(name) { return this.attributes[name] || null; }
  };
  const label = { htmlFor: input.id, textContent: '日付' };
  const altInput = {
    attributes: {},
    setAttribute(name, value) { this.attributes[name] = value; }
  };
  const calendarContainer = { id: '', attributes: {}, setAttribute(name, value) { this.attributes[name] = value; } };
  input._flatpickr = { altInput, calendarContainer, setDate() {} };
  let capturedConfig;
  const flatpickr = (_element, config) => {
    capturedConfig = config;
    config.onReady([], '', input._flatpickr);
    return input._flatpickr;
  };
  flatpickr.l10ns = { ja: { firstDayOfWeek: 1 } };
  const context = {
    console: { error() {} },
    Date,
    Event,
    document: {
      querySelectorAll(selector) {
        if (selector === '[data-filter-date-picker]') return [input];
        if (selector === 'label[for]') return [label];
        return [];
      },
      getElementById() { return null; }
    },
    window: { flatpickr }
  };
  vm.createContext(context);
  vm.runInContext(dateJs, context);

  assert.equal(capturedConfig.locale.firstDayOfWeek, 1);
  assert.equal(capturedConfig.dateFormat, 'Y-m-d');
  assert.equal(capturedConfig.altFormat, 'Y年n月j日');
  assert.equal(capturedConfig.position, 'auto');
  assert.equal(capturedConfig.disableMobile, true);
  assert.equal(label.htmlFor, 'analytics-log-from-date-display');
  assert.equal(altInput.id, 'analytics-log-from-date-display');
  assert.equal(altInput.attributes['aria-label'], '開始日');
  assert.equal(altInput.attributes['aria-haspopup'], 'dialog');
  assert.equal(altInput.attributes['aria-controls'], 'analytics-log-from-date-calendar');
  assert.equal(altInput.attributes['aria-expanded'], 'false');
  capturedConfig.onOpen([], '', input._flatpickr);
  assert.equal(altInput.attributes['aria-expanded'], 'true');
  capturedConfig.onClose([], '', input._flatpickr);
  assert.equal(altInput.attributes['aria-expanded'], 'false');
  assert.equal(calendarContainer.attributes.role, 'dialog');
  assert.equal(calendarContainer.attributes['aria-label'], '開始日を選択');
  assert.equal(altInput.inputMode, 'none');
});


test('詳細な診断情報は展開するまで読み込まず、HTML標準のdetailsで開閉する', () => {
  assert.match(html, /<details class="analytics-diagnostics-disclosure" id="analytics-diagnostics-details">/);
  assert.match(html, /<summary class="stats-section-heading analytics-diagnostics-summary"/);
  assert.match(html, /詳細を展開すると診断データを読み込みます。/);
  assert.match(adminSource, /bindAnalyticsDiagnosticsDisclosure\(\);/);
  assert.match(adminSource, /if \(!details\.open \|\| analyticsDiagnosticsLoaded \|\| analyticsDiagnosticsLoading\) return;/);
  assert.match(adminSource, /logs:\s*\(\) => loadAnalyticsLogEntries\(\{ force: true \}\)/);
  assert.doesNotMatch(adminSource.slice(adminSource.indexOf('async function loadAnalyticsSummary()'), adminSource.indexOf('function clearAnalyticsSummary()')), /loadAnalyticsLogEntries/);
});

test('ログの診断詳細を閉じたままでも、通常ログの検索・更新UIが存在する', () => {
  const detailsStart = html.indexOf('<details class="analytics-diagnostics-disclosure"');
  const detailsEnd = html.indexOf('</details>', detailsStart);
  assert.ok(detailsStart > 0 && detailsEnd > detailsStart);
  const detailsBlock = html.slice(detailsStart, detailsEnd);
  assert.match(detailsBlock, /analytics-daily-chart/);
  const logStart = html.indexOf('id="view-logs"');
  const logEnd = html.indexOf('<!-- ============ リモート設定', logStart);
  const logView = html.slice(logStart, logEnd);
  assert.match(logView, /id="analytics-log-list"/);
  assert.match(logView, /id="analytics-log-search"/);
  assert.match(logView, /id="analytics-log-range-error"/);
});

test('ログ取得失敗・不正な期間では前回の統計値やページ情報を残さない', () => {
  const { context, elements } = createRenderContext();
  const start = adminSource.indexOf('function resetAnalyticsLogResults(emptyMessage) {');
  const end = adminSource.indexOf('async function loadAnalyticsLogEntries(options) {', start);
  assert.ok(start >= 0 && end > start);
  vm.runInContext(adminSource.slice(start, end), context);
  for (const id of ['analytics-log-stat-total', 'analytics-log-stat-error', 'analytics-log-stat-warning', 'analytics-log-stat-info']) {
    elements.get(id).textContent = '88';
  }
  elements.get('analytics-log-page-label').textContent = '3 / 8ページ';
  elements.get('analytics-log-prev').disabled = false;
  elements.get('analytics-log-next').disabled = false;
  context.resetAnalyticsLogResults('期間指定を確認してください。');
  for (const id of ['analytics-log-stat-total', 'analytics-log-stat-error', 'analytics-log-stat-warning', 'analytics-log-stat-info']) {
    assert.equal(elements.get(id).textContent, '0');
  }
  assert.equal(elements.get('analytics-log-page-label').textContent, '0 / 0ページ');
  assert.equal(elements.get('analytics-log-prev').disabled, true);
  assert.equal(elements.get('analytics-log-next').disabled, true);
  assert.equal(elements.get('analytics-log-list').children[0].textContent, '期間指定を確認してください。');
});
