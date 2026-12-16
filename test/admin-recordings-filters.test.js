'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const adminSource = fs.readFileSync(path.join(root, 'js', 'admin.js'), 'utf8');
const adminHtml = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');
const adminCommon = fs.readFileSync(path.join(root, 'js', 'admin-ui-common.js'), 'utf8');
const cspBindings = fs.readFileSync(path.join(root, 'js', 'csp-bindings.js'), 'utf8');

function extractFunction(source, name) {
  const match = new RegExp('^function\\s+' + name + '\\s*\\(', 'm').exec(source);
  assert.ok(match, `${name} が見つかりません`);
  const lines = source.slice(match.index).split('\n');
  const extracted = [];
  for (const line of lines) {
    extracted.push(line);
    if (line === '}') break;
  }
  return extracted.join('\n');
}

class ElementStub {
  constructor() {
    this.value = '';
    this.textContent = '';
    this.innerHTML = '';
    this.style = {};
    this.dataset = {};
    this.attributes = {};
    this.hidden = false;
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  removeAttribute(name) { delete this.attributes[name]; }
  getAttribute(name) { return this.attributes[name] || null; }
  querySelector() { return null; }
}

function recordingsContext() {
  const elements = new Map();
  const context = {
    console,
    document: {
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, new ElementStub());
        return elements.get(id);
      }
    },
    _recordingsCache: [],
    ADMIN_TRASH_ICON: '',
    saveFilterState() {},
    _syncStudentFilterOptions() {},
    _paginate: (key, list) => ({
      rows: list, page: 1, totalPages: 1, start: 0, total: list.length
    }),
    _renderPager() {}
  };
  const filterToggle = context.document.getElementById('rec-filter-toggle');
  filterToggle.id = 'rec-filter-toggle';
  filterToggle.setAttribute('aria-controls', 'rec-filter-panel');
  filterToggle.setAttribute('aria-expanded', 'false');
  vm.createContext(context);
  const start = adminSource.indexOf('function _recordingFilterRecords()');
  const end = adminSource.indexOf('function playRecording(', start);
  assert.ok(start !== -1 && end > start, '録画一覧のフィルター実装が見つかりません');
  vm.runInContext([
    extractFunction(adminCommon, 'escHtml'),
    extractFunction(adminCommon, '_dateForDisplay'),
    extractFunction(adminCommon, '_formatJapaneseDate'),
    extractFunction(adminCommon, 'fmtDateTime'),
    extractFunction(adminCommon, 'fmtBytes'),
    extractFunction(adminSource, '_localDateValue'),
    extractFunction(adminSource, '_localDateOf'),
    extractFunction(adminSource, '_matchesDateRange'),
    extractFunction(adminSource, '_validateFilterDateRange'),
    extractFunction(adminSource, '_formatClassName'),
    extractFunction(adminSource, '_filterElementValue'),
    extractFunction(adminSource, '_setFilterPanelExpanded'),
    extractFunction(adminSource, 'toggleFilterPanel'),
    extractFunction(adminSource, '_syncFilterToolbarUi'),
    adminSource.slice(start, end),
    'globalThis.recordingApi = { applyRecordingFilter, _recordingType, toggleFilterPanel };'
  ].join('\n\n'), context);
  return { context, elements, api: context.recordingApi };
}

function recording(meta, sessionId) {
  return {
    sessionId,
    createdAt: meta.timestamp || '2026-11-12T09:00:00.000Z',
    meta: Object.assign({ kind: 'checkout', timestamp: '2026-11-12T09:00:00.000Z' }, meta),
    streams: { cam: { size: 1024 } }
  };
}

test('録画一覧は学年・学級・日付・種別・キーワードで絞り込める', () => {
  const { context, elements, api } = recordingsContext();
  context._recordingsCache = [
    recording({ name: '佐藤 花', email: 'hanako@example.test', grade: '2年', className: '1', attendanceNumber: '3', deviceId: 'CB-01' }, 's1'),
    recording({ name: '佐藤 花', email: 'hanako2@example.test', grade: '3年', className: '2', attendanceNumber: '5', deviceId: 'CB-02' }, 's2'),
    recording({ name: '鈴木 一郎', email: 'ichiro@example.test', grade: '2年', className: '1', attendanceNumber: '7', deviceId: 'CB-03', kind: 'return' }, 's3')
  ];

  const el = id => context.document.getElementById(id);
  el('rec-search').value = '佐藤';
  el('rec-grade-filter').value = '2年';
  el('rec-class-filter').value = '1';
  el('rec-date-from').value = '2026-11-12';
  el('rec-date-to').value = '2026-11-12';
  api.applyRecordingFilter(true);

  const html = elements.get('rec-table-body').innerHTML;
  assert.match(html, /佐藤 花/);
  assert.match(html, /2年 ・ 1組 ・ 3番/);
  assert.doesNotMatch(html, /hanako2@example\.test/);
  assert.doesNotMatch(html, /鈴木 一郎/);
  assert.equal(elements.get('rec-filter-count').textContent, '1 / 3 件');

  el('rec-search').value = '';
  el('rec-grade-filter').value = '';
  el('rec-class-filter').value = '';
  el('rec-type-filter').value = 'return';
  api.applyRecordingFilter(true);
  assert.match(elements.get('rec-table-body').innerHTML, /鈴木 一郎/);
  assert.doesNotMatch(elements.get('rec-table-body').innerHTML, /佐藤 花/);
});

test('履歴は貸出日と返却日を選んで期間検索でき、未返却行は返却日検索から除外する', () => {
  const elements = new Map();
  const emptyText = new ElementStub();
  const context = {
    console,
    document: {
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, new ElementStub());
        return elements.get(id);
      }
    },
    _historyCache: [
      { id: 'a', deviceId: 'CB-01', name: '佐藤 花', checkoutTime: '2026-11-10T09:00:00', returnTime: '2026-11-12T10:00:00', status: '返却済' },
      { id: 'b', deviceId: 'CB-02', name: '鈴木 一郎', checkoutTime: '2026-11-12T09:00:00', returnTime: '2026-11-12T11:00:00', status: '返却済' },
      { id: 'c', deviceId: 'CB-03', name: '高橋 次郎', checkoutTime: '2026-11-12T09:00:00', returnTime: '', status: '貸出中' }
    ],
    saveFilterState() {},
    _paginate: (_key, rows) => ({ rows, page: 1, totalPages: 1, start: 0, total: rows.length }),
    _renderPager() {},
    fmtDateTime: value => value || '—',
    _studentRecordLabel: () => '',
    ADMIN_TRASH_ICON: '',
    _historyStatusChip: () => ''
  };
  const toggle = context.document.getElementById('history-filter-toggle');
  toggle.setAttribute('aria-controls', 'history-filter-panel');
  toggle.setAttribute('aria-expanded', 'false');
  context.document.getElementById('history-empty').querySelector = () => emptyText;
  vm.createContext(context);
  const start = adminSource.indexOf('function applyHistoryFilter(');
  const end = adminSource.indexOf('async function forceReturnLoan(', start);
  assert.ok(start !== -1 && end > start, '履歴フィルター実装が見つかりません');
  vm.runInContext([
    extractFunction(adminCommon, 'escHtml'),
    extractFunction(adminSource, '_localDateValue'),
    extractFunction(adminSource, '_localDateOf'),
    extractFunction(adminSource, '_matchesDateRange'),
    extractFunction(adminSource, '_filterElementValue'),
    extractFunction(adminSource, '_validateFilterDateRange'),
    extractFunction(adminSource, '_setFilterPanelExpanded'),
    extractFunction(adminSource, '_syncFilterToolbarUi'),
    adminSource.slice(start, end),
    'globalThis.applyHistoryFilter = applyHistoryFilter;'
  ].join('\n\n'), context);

  const el = id => context.document.getElementById(id);
  el('history-date-field-filter').value = 'return';
  el('history-date-from').value = '2026-11-12';
  el('history-date-to').value = '2026-11-12';
  context.applyHistoryFilter(true);
  assert.match(el('history-table-body').innerHTML, /CB-01/);
  assert.match(el('history-table-body').innerHTML, /CB-02/);
  assert.doesNotMatch(el('history-table-body').innerHTML, /CB-03/);
  assert.equal(el('history-filter-count').textContent, '2 / 3 件');

  el('history-date-field-filter').value = 'checkout';
  context.applyHistoryFilter(true);
  assert.doesNotMatch(el('history-table-body').innerHTML, /CB-01/);
  assert.match(el('history-table-body').innerHTML, /CB-02/);
  assert.match(el('history-table-body').innerHTML, /CB-03/);

  el('history-date-from').value = '2026-11-13';
  context.applyHistoryFilter(true);
  assert.equal(el('history-table-body').innerHTML, '');
  assert.equal(el('history-date-range-error').hidden, false);
  assert.equal(el('history-date-from').attributes['aria-invalid'], 'true');
});

test('録画の詳細条件とクリア操作は適用状況に合わせて表示する', () => {
  const { context, api } = recordingsContext();
  const el = id => context.document.getElementById(id);

  api.applyRecordingFilter(true);
  assert.equal(el('rec-filter-clear').hidden, true);
  assert.equal(el('rec-filter-panel').hidden, true);
  assert.equal(el('rec-filter-toggle').getAttribute('aria-expanded'), 'false');

  api.toggleFilterPanel(el('rec-filter-toggle'));
  assert.equal(el('rec-filter-panel').hidden, false);
  assert.equal(el('rec-filter-toggle').getAttribute('aria-expanded'), 'true');
  el('rec-grade-filter').value = '2年';
  api.applyRecordingFilter(true);
  assert.equal(el('rec-filter-clear').hidden, false);
  assert.equal(el('rec-filter-panel').hidden, false);
  assert.equal(el('rec-filter-toggle-state').textContent, '適用中');

  api.toggleFilterPanel(el('rec-filter-toggle'));
  el('rec-search').value = '佐藤';
  api.applyRecordingFilter(true);
  assert.equal(el('rec-filter-panel').hidden, true, '基本条件を変更しても閉じた詳細条件を勝手に開かない');
  assert.equal(el('rec-filter-toggle-state').textContent, '適用中');

  el('rec-grade-filter').value = '';
  el('rec-search').value = '';
  api.applyRecordingFilter(true);
  assert.equal(el('rec-filter-clear').hidden, true);
  assert.equal(el('rec-filter-toggle-state').textContent, '');
});

test('保存済みの詳細条件がある場合は詳細条件を開いて表示する', () => {
  const { context, api } = recordingsContext();
  const el = id => context.document.getElementById(id);
  el('rec-grade-filter').value = '2年';

  api.applyRecordingFilter(true);

  assert.equal(el('rec-filter-panel').hidden, false);
  assert.equal(el('rec-filter-toggle').getAttribute('aria-expanded'), 'true');
  assert.equal(el('rec-filter-toggle-state').textContent, '適用中');
});

test('履歴・録画の絞り込みコントロールにイベントが配線されている', () => {
  for (const id of ['static-178', 'static-179', 'static-180', 'static-181', 'static-192']) {
    assert.match(cspBindings, new RegExp(`id: "${id}"`), `${id} の履歴フィルターが未配線`);
  }
  for (const id of ['static-186', 'static-187', 'static-188', 'static-189', 'static-190', 'static-191']) {
    assert.match(cspBindings, new RegExp(`id: "${id}"`), `${id} の録画フィルターが未配線`);
  }
  assert.match(cspBindings, /onHistoryGradeChange\(\)/);
  assert.match(cspBindings, /clearHistoryFilters\(\)/);
  assert.match(cspBindings, /onRecGradeChange\(\)/);
  assert.match(cspBindings, /clearRecordingFilters\(\)/);
  assert.match(cspBindings, /'toggle-filter-panel': \{ event: 'click', run: element => window\.toggleFilterPanel\(element\) \}/);
  assert.match(adminSource, /function applyRecordingFilter\(/);
  assert.match(adminSource, /_renderPager\('recordings'/);
});

test('録画メタデータに学年・学級・出席番号を保存し、同名者を区別できる', () => {
  const appSource = fs.readFileSync(path.join(root, 'js', 'app.js'), 'utf8');
  const checkoutSave = appSource.slice(
    appSource.indexOf('async function _saveCheckoutRecording('),
    appSource.indexOf('\nfunction ', appSource.indexOf('async function _saveCheckoutRecording('))
  );
  assert.match(checkoutSave, /grade: student\.grade/);
  assert.match(checkoutSave, /className: student\.className/);
  assert.match(checkoutSave, /attendanceNumber: student\.attendanceNumber/);
  assert.match(appSource, /stopAndSaveRecording\(\{[\s\S]*?kind: 'return'[\s\S]*?grade: loan\.grade/);
});

test('操作ログのアクション表示に絵文字を使わない', () => {
  const start = adminSource.indexOf('const AUDIT_ACTION_STYLE');
  const end = adminSource.indexOf('function _auditActionStyle', start);
  const block = adminSource.slice(start, end);
  assert.doesNotMatch(block, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
  assert.doesNotMatch(adminSource, /st\.icon/);
  assert.match(adminHtml, /id="audit-list"/);
});
