'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const adminHtml = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');
const adminSource = fs.readFileSync(path.join(root, 'js', 'admin.js'), 'utf8');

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

test('貸出中一覧と履歴は共通の日付範囲で絞り込み、履歴では返却日を選べる', () => {
  for (const id of ['active-date-from', 'active-date-to', 'history-date-from', 'history-date-to']) {
    assert.match(adminHtml, new RegExp(`<input type="date" id="${id}"`), `${id} の日付入力を表示する`);
    assert.match(adminHtml, new RegExp(`id="${id}"[^>]*data-filter-date-picker`), `${id} をカレンダー選択にする`);
  }
  assert.match(adminHtml, /id="history-date-field-filter"[\s\S]*?<option value="">貸出日<\/option>[\s\S]*?<option value="return">返却日<\/option>/);

  assert.match(extractFunction(adminSource, 'applyActiveFilter'),
    /_matchesDateRange\(l\.checkoutTime, from, to\)/, '貸出中一覧は貸出日の範囲で絞り込む');
  assert.match(extractFunction(adminSource, 'applyHistoryFilter'),
    /_matchesDateRange\(h\[dateField\], from, to\)/, '貸出履歴は選択した貸出日または返却日の範囲で絞り込む');
});

test('貸出日の判定は端末のローカル日付で一致させる', () => {
  const context = {};
  vm.createContext(context);
  vm.runInContext([
    extractFunction(adminSource, '_localDateValue'),
    extractFunction(adminSource, '_localDateOf'),
    extractFunction(adminSource, '_matchesExactDate'),
    'globalThis.matchesExactDate = _matchesExactDate;'
  ].join('\n\n'), context);

  const selectedDay = new Date(2026, 5, 2, 12);
  const sameDayStart = new Date(2026, 5, 2, 0, 1);
  const sameDayEnd = new Date(2026, 5, 2, 23, 59);
  const nextDay = new Date(2026, 5, 3, 0, 1);
  const dayValue = `${selectedDay.getFullYear()}-${String(selectedDay.getMonth() + 1).padStart(2, '0')}-${String(selectedDay.getDate()).padStart(2, '0')}`;

  assert.equal(context.matchesExactDate(sameDayStart.toISOString(), dayValue), true);
  assert.equal(context.matchesExactDate(sameDayEnd.toISOString(), dayValue), true);
  assert.equal(context.matchesExactDate(nextDay.toISOString(), dayValue), false);
  assert.equal(context.matchesExactDate('invalid-date', dayValue), false);
  assert.equal(context.matchesExactDate('invalid-date', ''), true);
});
