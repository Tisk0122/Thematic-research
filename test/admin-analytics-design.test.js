'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');
const css = fs.readFileSync(path.join(root, 'css', 'admin-analytics.css'), 'utf8');
const admin = fs.readFileSync(path.join(root, 'js', 'admin.js'), 'utf8');

class ElementStub {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
    this.attributes = {};
    this.style = {
      values: {},
      setProperty(name, value) { this.values[name] = value; }
    };
    this.className = '';
    this.textContent = '';
    this.title = '';
    this.colSpan = 1;
  }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = [...children]; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
}

function createRenderContext() {
  const ids = [
    'analytics-daily-chart',
    'analytics-daily-axis',
    'analytics-daily-labels',
    'analytics-daily-insights',
    'analytics-daily-record-count',
    'analytics-daily-body'
  ];
  const elements = new Map(ids.map(id => [id, new ElementStub('div')]));
  const document = {
    getElementById(id) { return elements.get(id) || null; },
    createElement(tagName) { return new ElementStub(tagName); }
  };
  const start = admin.indexOf('function analyticsCount(value) {');
  const end = admin.indexOf('function renderBarChart(barsId, labelsId, detailId, data) {', start);
  assert.ok(start >= 0 && end > start, '日別分析の描画関数を抽出できる');
  const context = {
    document,
    Number,
    String,
    Array,
    Math,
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
  vm.runInContext(admin.slice(start, end), context);
  return { context, elements };
}

function makeDailyData() {
  const data = [];
  const start = new Date(2026, 10, 4);
  for (let i = 0; i < 30; i += 1) {
    const day = new Date(start);
    day.setDate(start.getDate() + i);
    const iso = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
    const active = iso === '2026-12-02';
    data.push({
      day: iso,
      total: active ? 7 : 0,
      outcomes: { success: active ? 4 : 0, failure: 0 },
      events: { api_error: 0 }
    });
  }
  return data;
}

test('日別分析は期間サマリー・縦軸・最大7個の日付ラベルを描画する', () => {
  const { context, elements } = createRenderContext();
  context.renderAnalyticsDaily(makeDailyData());

  const chart = elements.get('analytics-daily-chart');
  const axis = elements.get('analytics-daily-axis');
  const labels = elements.get('analytics-daily-labels');
  const insights = elements.get('analytics-daily-insights');

  assert.equal(chart.children.length, 30, '日数分の棒グラフ列を描画する');
  assert.equal(axis.children.length, 5, '縦軸を5段階で表示する');
  assert.deepEqual(axis.children.map(node => node.textContent), ['8', '6', '4', '2', '0']);
  assert.equal(labels.children.length, 30, '日付ラベルは棒と同じ列位置を持つ');
  assert.equal(labels.children.filter(node => node.textContent).length, 7, '30日間でもラベルは最大7個に抑える');
  assert.equal(labels.children[0].textContent, '11月4日');
  assert.equal(labels.children[29].textContent, '12月3日');
  assert.equal(chart.children[28].children.length, 2, 'イベントがある日は件数ラベルを付ける');
  assert.equal(chart.children[28].children[1].textContent, '7');
  assert.equal(chart.children[28].style.values['--bar-height'], '87.5%');
  assert.match(chart.attributes['aria-label'], /合計7件、最多7件/);
  assert.equal(insights.children.length, 4, '4種類の期間サマリーを表示する');
  assert.deepEqual(insights.children.map(item => item.children[0].textContent), [
    '合計イベント', '日平均', '最多イベント', '記録あり'
  ]);
  assert.equal(insights.children[0].children[1].textContent, '7件');
  assert.equal(insights.children[1].children[1].textContent, '0.2件');
  assert.equal(insights.children[2].children[2].textContent, '2026年12月2日');
  assert.equal(elements.get('analytics-daily-record-count').textContent, '30日分');
});

test('日別詳細表は最新日を先頭に全日分を表示し、数値と割合を分ける', () => {
  const { context, elements } = createRenderContext();
  context.renderAnalyticsDaily(makeDailyData());
  const body = elements.get('analytics-daily-body');
  assert.equal(body.children.length, 30);
  assert.equal(body.children[0].children[0].textContent, '2026年12月3日');
  assert.equal(body.children[1].children[0].textContent, '2026年12月2日');
  assert.equal(body.children[1].children[1].textContent, '7');
  assert.equal(body.children[1].children[2].children[0].textContent, '4');
  assert.equal(body.children[1].children[2].children[1].textContent, '57%');
  assert.equal(body.children[1].children.length, 5, '各行は5列で構成する');
});

test('日別データがない場合は明示的な空状態を表示する', () => {
  const { context, elements } = createRenderContext();
  context.renderAnalyticsDaily([]);
  assert.match(elements.get('analytics-daily-chart').children[0].textContent, /日別データはありません/);
  const body = elements.get('analytics-daily-body');
  assert.equal(body.children.length, 1);
  assert.equal(body.children[0].children[0].colSpan, 5);
  assert.match(body.children[0].children[0].textContent, /日別データはありません/);
  assert.equal(elements.get('analytics-daily-record-count').textContent, '0日分');
});

test('日別テーブルは全幅・固定列幅・固定ヘッダーで構成する', () => {
  assert.match(html, /id="analytics-daily-axis"/);
  assert.match(html, /id="analytics-daily-insights"/);
  assert.match(html, /id="analytics-daily-record-count"/);
  assert.match(html, /<table class="table analytics-daily-table">/);
  const tableStart = html.indexOf('<table class="table analytics-daily-table">');
  const tableEnd = html.indexOf('</table>', tableStart);
  const tableMarkup = html.slice(tableStart, tableEnd);
  const widths = [...tableMarkup.matchAll(/<col class="col-w-(\d+)">/g)].map(([, width]) => Number(width));
  assert.deepEqual(widths, [22, 17, 21, 20, 20]);
  assert.equal(widths.reduce((sum, width) => sum + width, 0), 100);
  assert.match(css, /\.analytics-daily-table\s*\{[^}]*width:\s*100%;[^}]*table-layout:\s*fixed;/s);
  assert.match(css, /\.analytics-daily-table thead th\s*\{[^}]*position:\s*sticky;/s);
  assert.match(css, /\.analytics-table-wrap\s*\{[^}]*max-height:\s*430px;/s);
  assert.match(css, /@media\s*\(max-width:\s*760px\)[\s\S]*?\.analytics-daily-table\s*\{\s*min-width:\s*610px;/);
});
