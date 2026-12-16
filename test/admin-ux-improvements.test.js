'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const commonJs = fs.readFileSync(path.join(root, 'js', 'admin-ui-common.js'), 'utf8');
const adminJs = fs.readFileSync(path.join(root, 'js', 'admin.js'), 'utf8');
const adminHtml = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');
const cspBindings = fs.readFileSync(path.join(root, 'js', 'csp-bindings.js'), 'utf8');
const adminCss = fs.readFileSync(path.join(root, 'css', 'admin-components.css'), 'utf8');

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} was not found`);
  const end = source.indexOf('\n}', start);
  assert.notEqual(end, -1, `${name} end was not found`);
  return source.slice(start, end + 2);
}

test('概要の要対応カードは件数を示し、適切な管理画面へ案内する', () => {
  const wrap = { innerHTML: '' };
  const context = {
    document: { getElementById: id => id === 'overview-action-items' ? wrap : null },
    escHtml: value => String(value)
  };
  vm.createContext(context);
  vm.runInContext(
    `${extractFunction(adminJs, 'renderOverviewActionItems')}\nglobalThis.render = renderOverviewActionItems;`,
    context
  );
  context.render(
    [{ overdue: true }, { isPrepared: true }],
    [{ resolvedAt: null }, { resolvedAt: '2026-01-01' }],
    ['01', '02']
  );
  assert.match(wrap.innerHTML, /延滞中の貸出/);
  assert.match(wrap.innerHTML, /1件の貸出が返却期限を過ぎています/);
  assert.match(wrap.innerHTML, /記録未確定の貸出/);
  assert.match(wrap.innerHTML, /故障端末/);
  assert.match(wrap.innerHTML, /data-goto="loans"/);
  assert.match(wrap.innerHTML, /data-goto="failures"/);

  context.render([], [], []);
  assert.match(wrap.innerHTML, /要対応の項目はありません/);
  context.render(null, null, null);
  assert.match(wrap.innerHTML, /要対応項目を確認できません/);
});

test('主要な一覧検索・絞り込み条件を画面セッション中に保存・復元する', () => {
  const start = commonJs.indexOf('const _FILTER_STORAGE_KEY');
  const end = commonJs.length;
  assert.ok(start !== -1 && end > start);
  const elements = new Map([
    ['active-search', { value: '01', closest: () => null }],
    ['active-status-filter', { value: 'overdue' }],
    ['active-date-from', { value: '2026-12-01' }],
    ['active-date-to', { value: '2026-12-07' }],
    ['history-search', { value: '山田', closest: () => null }],
    ['history-status-filter', { value: '返却済' }],
    ['history-date-field-filter', { value: 'return' }],
    ['history-date-from', { value: '2026-12-01' }],
    ['history-date-to', { value: '2026-12-07' }],
    ['fail-search', { value: '', closest: () => null }],
    ['fail-status-filter', { value: 'active' }],
    ['bl-search', { value: '', closest: () => null }],
    ['bl-status-filter', { value: 'limited' }],
    ['users-search', { value: 'test@example.com', closest: () => null }],
    ['users-status-filter', { value: 'restricted' }],
    ['audit-search-input', { value: 'delete', closest: () => null }]
  ]);
  const session = new Map();
  const context = {
    document: { getElementById: id => elements.get(id) || null },
    sessionStorage: {
      getItem: key => session.get(key) || null,
      setItem: (key, value) => session.set(key, value)
    },
    toggleSearchClear() {}
  };
  vm.createContext(context);
  vm.runInContext(`${commonJs.slice(start, end)}\nglobalThis.save = saveFilterState; globalThis.restore = restoreFilterState;`, context);

  for (const view of ['active', 'history', 'failures', 'blacklist', 'users', 'audit']) context.save(view);
  for (const element of elements.values()) element.value = '';
  for (const view of ['active', 'history', 'failures', 'blacklist', 'users', 'audit']) context.restore(view);
  assert.equal(elements.get('active-search').value, '01');
  assert.equal(elements.get('active-status-filter').value, 'overdue');
  assert.equal(elements.get('active-date-from').value, '2026-12-01');
  assert.equal(elements.get('active-date-to').value, '2026-12-07');
  assert.equal(elements.get('history-search').value, '山田');
  assert.equal(elements.get('history-status-filter').value, '返却済');
  assert.equal(elements.get('history-date-field-filter').value, 'return');
  assert.equal(elements.get('history-date-from').value, '2026-12-01');
  assert.equal(elements.get('history-date-to').value, '2026-12-07');
  assert.equal(elements.get('fail-status-filter').value, 'active');
  assert.equal(elements.get('bl-status-filter').value, 'limited');
  assert.equal(elements.get('users-search').value, 'test@example.com');
  assert.equal(elements.get('users-status-filter').value, 'restricted');
  assert.equal(elements.get('audit-search-input').value, 'delete');
});

test('旧形式で保存された単日条件は開始日と終了日の両方へ復元する', () => {
  const start = commonJs.indexOf('const _FILTER_STORAGE_KEY');
  const session = new Map([['admin_filter_state', JSON.stringify({
    active: { date: '2026-12-07' },
    history: { date: '2026-12-06' }
  })]]);
  const elements = new Map([
    ['active-date-from', { value: '' }],
    ['active-date-to', { value: '' }],
    ['history-date-from', { value: '' }],
    ['history-date-to', { value: '' }]
  ]);
  const context = {
    document: { getElementById: id => elements.get(id) || null },
    sessionStorage: { getItem: key => session.get(key) || null },
    toggleSearchClear() {}
  };
  vm.createContext(context);
  vm.runInContext(`${commonJs.slice(start)}\nglobalThis.restore = restoreFilterState;`, context);
  context.restore('active');
  context.restore('history');

  assert.equal(elements.get('active-date-from').value, '2026-12-07');
  assert.equal(elements.get('active-date-to').value, '2026-12-07');
  assert.equal(elements.get('history-date-from').value, '2026-12-06');
  assert.equal(elements.get('history-date-to').value, '2026-12-06');
});

test('設定検索は該当カードの場所へ案内し、保存失敗の再試行を表示する', () => {
  assert.match(adminHtml, /id="settings-search-results"[^>]*aria-live="polite"[^>]*hidden/);
  assert.match(adminJs, /function renderSettingsSearchResults\(matches, query\)/);
  assert.match(adminJs, /delete card\.dataset\.searchResultIndex/);
  assert.match(adminJs, /function focusSettingsSearchResult\(index\)/);
  assert.match(adminJs, /scrollIntoView\(\{ behavior: 'smooth', block: 'center' \}\)/);
  assert.match(adminJs, /const detail = String\(e && e\.message \|\| ''\)\.trim\(\);[\s\S]*updateSettingsSaveStatus\(detail\s*\?/);
  assert.match(adminHtml, /id="settings-save-retry"[^>]*data-csp-click-id="static-120"[^>]*hidden/);
  assert.match(cspBindings, /id: "static-120", event: "click", handler: function\(event\) \{ saveSettings\(\) \}/);
  assert.match(adminCss, /\.settings-search-result-list/);
  assert.match(adminCss, /\.is-search-target/);
});

test('一覧操作は既存の二段階確認と個別削除確認を維持する', () => {
  const clearStart = adminJs.indexOf('async function confirmClearData(target)');
  const clearEnd = adminJs.indexOf('\n/* ============================================================\n   故障端末管理', clearStart);
  assert.ok(clearStart !== -1 && clearEnd > clearStart);
  const clearData = adminJs.slice(clearStart, clearEnd);
  assert.match(clearData, /全履歴削除の最終確認/);
  assert.match(clearData, /安全バックアップ/);
  assert.match(clearData, /if \(!finalOk\) return/);
  assert.match(adminJs, /async function deleteHistoryEntry[\s\S]*showConfirm\('履歴を削除'/);
});
