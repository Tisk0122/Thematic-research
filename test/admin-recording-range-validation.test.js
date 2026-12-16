'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');
const admin = fs.readFileSync(path.join(root, 'js', 'admin.js'), 'utf8');
const components = fs.readFileSync(path.join(root, 'css', 'admin-components.css'), 'utf8');
const rangeBlock = admin.slice(admin.indexOf('function applyRecordingFilter(resetPage) {'), admin.indexOf('function playRecording('));

test('録画日付範囲の逆転は明示的なエラーとして通知する', () => {
  assert.match(rangeBlock, /_validateFilterDateRange\(from, to, 'rec-date-range-error'/);
  const validation = admin.slice(admin.indexOf('function _validateFilterDateRange('), admin.indexOf('function _resetFilterFields('));
  assert.match(validation, /from > to/);
  assert.match(validation, /開始日は終了日以前の日付を指定してください/);
  assert.match(validation, /aria-invalid/);
  assert.match(rangeBlock, /const list = invalidDateRange \? \[\] : _recordingsCache\.filter/);
  assert.match(html, /id="rec-date-range-error" role="status" aria-live="polite" hidden/);
  assert.match(components, /\.filter-range-error\s*\{/);
});

test('開始日と終了日のFlatpickr制約は両方向で同期する', () => {
  const dateFilter = fs.readFileSync(path.join(root, 'js', 'admin-date-filters.js'), 'utf8');
  assert.match(dateFilter, /toPicker\.set\('minDate', fromDate \|\| null\)/);
  assert.match(dateFilter, /fromPicker\.set\('maxDate', toDate \|\| null\)/);
  assert.match(dateFilter, /analytics-log-from-date/);
  assert.match(dateFilter, /analytics-log-to-date/);
});
