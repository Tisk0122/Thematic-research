'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const adminHtml = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');
const adminSource = fs.readFileSync(path.join(root, 'js', 'admin.js'), 'utf8');
const dateFilterSource = fs.readFileSync(path.join(root, 'js', 'admin-date-filters.js'), 'utf8');
const cspBindingsPath = path.join(root, 'js', 'csp-bindings.js');
const cspBindings = fs.existsSync(cspBindingsPath) ? fs.readFileSync(cspBindingsPath, 'utf8') : null;
const dateFilterCss = fs.readFileSync(path.join(root, 'css', 'admin-flatpickr.css'), 'utf8');

const filterDateIds = [
  'active-date-from',
  'active-date-to',
  'history-date-from',
  'history-date-to',
  'rec-date-from',
  'rec-date-to',
  'analytics-log-from-date',
  'analytics-log-to-date'
];

class InputStub {
  constructor(id, value = '') {
    this.id = id;
    this.value = value;
    this.attributes = { 'aria-label': id };
    this.events = [];
    this.altInput = {
      attributes: {},
      setAttribute: (name, value) => { this.altInput.attributes[name] = value; }
    };
    this._flatpickr = {
      altInput: this.altInput,
      constraints: {},
      set: (name, value) => { this._flatpickr.constraints[name] = value; },
      setDate: (value) => { this.value = value instanceof Date ? formatDate(value) : value; },
      clear: () => { this.value = ''; }
    };
  }
  getAttribute(name) { return this.attributes[name] || null; }
  dispatchEvent(event) { this.events.push(event.type); }
}

function formatDate(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function createDateFilterContext() {
  const inputs = new Map(filterDateIds.map(id => [id, new InputStub(id)]));
  const labels = filterDateIds.map(id => ({ htmlFor: id, textContent: id }));
  const pickerConfigs = [];
  const context = {
    console: { error() {} },
    Date,
    Event: class { constructor(type, options) { this.type = type; this.bubbles = options.bubbles; } },
    document: {
      querySelectorAll(selector) {
        return selector === '[data-filter-date-picker]' ? [...inputs.values()] : labels;
      },
      getElementById(id) { return inputs.get(id) || null; }
    },
    window: {}
  };
  context.window.flatpickr = (input, config) => {
    pickerConfigs.push(config);
    config.onReady([], input.value, input._flatpickr);
    return input._flatpickr;
  };
  context.window.flatpickr.l10ns = { ja: { firstDayOfWeek: 1 } };
  vm.createContext(context);
  vm.runInContext(dateFilterSource, context);
  return { context, inputs, labels, pickerConfigs };
}

test('フィルター日付欄は日本語Flatpickrで表示し、範囲の解除と日移動を同期する', () => {
  const { context, inputs, labels, pickerConfigs } = createDateFilterContext();

  assert.equal(pickerConfigs.length, filterDateIds.length);
  assert.ok(pickerConfigs.every(config =>
    config.locale.firstDayOfWeek === 1 &&
    config.dateFormat === 'Y-m-d' &&
    config.altFormat === 'Y年n月j日' &&
    config.ariaDateFormat === 'Y年n月j日' &&
    config.altInput === true &&
    config.disableMobile === true
  ));
  assert.equal(inputs.get('active-date-from').altInput.id, 'active-date-from-display');
  assert.equal(labels[0].htmlFor, 'active-date-from-display');
  assert.equal(inputs.get('rec-date-from').altInput.attributes['aria-label'], 'rec-date-from');

  inputs.get('active-date-from').value = '2026-03-08';
  inputs.get('active-date-to').value = '2026-03-10';
  context.window.stepAdminFilterDate('active-date-range', 1);
  assert.equal(inputs.get('active-date-from').value, '2026-03-09');
  assert.equal(inputs.get('active-date-to').value, '2026-03-11');
  assert.deepEqual(inputs.get('active-date-to').events, ['change']);

  inputs.get('history-date-from').value = '2026-03-08';
  inputs.get('history-date-to').value = '2026-03-10';
  context.window.stepAdminFilterDate('history-date-range', -1);
  assert.equal(inputs.get('history-date-from').value, '2026-03-07');
  assert.equal(inputs.get('history-date-to').value, '2026-03-09');

  inputs.get('rec-date-from').value = '2026-03-08';
  inputs.get('rec-date-to').value = '2026-03-10';
  context.window.stepAdminFilterDate('rec-date-range', -1);
  assert.equal(inputs.get('rec-date-from').value, '2026-03-07');
  assert.equal(inputs.get('rec-date-to').value, '2026-03-09');
  assert.deepEqual(inputs.get('rec-date-to').events, ['change']);

  const recFrom = inputs.get('rec-date-from');
  const recTo = inputs.get('rec-date-to');
  context.window.setAdminFilterDateValue(recFrom, '2026-03-07');
  assert.equal(formatDate(recTo._flatpickr.constraints.minDate), '2026-03-07');
  context.window.setAdminFilterDateValue(recTo, '2026-03-09');
  assert.equal(formatDate(recFrom._flatpickr.constraints.maxDate), '2026-03-09');

  const logFrom = inputs.get('analytics-log-from-date');
  const logTo = inputs.get('analytics-log-to-date');
  context.window.setAdminFilterDateValue(logFrom, '2026-12-01');
  assert.equal(formatDate(logTo._flatpickr.constraints.minDate), '2026-12-01');
  context.window.setAdminFilterDateValue(logTo, '2026-12-03');
  assert.equal(formatDate(logFrom._flatpickr.constraints.maxDate), '2026-12-03');
});

test('絞り込みにはFlatpickrと前日・翌日の操作を用意し、ライブラリはローカル配信する', t => {
  for (const id of filterDateIds) {
    assert.match(adminHtml, new RegExp(`id="${id}"[^>]*data-filter-date-picker|data-filter-date-picker[^>]*id="${id}"`));
  }
  for (const id of ['active-date-range', 'history-date-range', 'rec-date-range']) {
    assert.match(adminHtml, new RegExp(`data-filter-date-id="${id}" data-day-step="-1"`));
    assert.match(adminHtml, new RegExp(`data-filter-date-id="${id}" data-day-step="1"`));
  }
  assert.match(adminHtml, /js\/vendor\/flatpickr\/flatpickr\.min\.js/);
  assert.match(adminHtml, /js\/vendor\/flatpickr\/l10n\/ja\.js/);
  assert.match(adminHtml, /css\/vendor\/flatpickr\.min\.css/);
  if (cspBindings === null) {
    t.skip('元ZIPにjs/csp-bindings.jsが含まれていないため、CSPイベント紐付けは検証できません');
  } else {
    assert.match(cspBindings, /'step-admin-filter-date':[\s\S]*?window\.stepAdminFilterDate/);
  }
  assert.match(dateFilterCss, /\.flatpickr-current-month \.numInputWrapper::after\s*\{\s*content:\s*"年";/);
  assert.match(dateFilterCss, /\.flatpickr-current-month span\.cur-month\s*\{\s*order:\s*1;/);
  assert.match(dateFilterCss, /\.flatpickr-months \.flatpickr-prev-month svg,[\s\S]*?width:\s*17px;[\s\S]*?fill:\s*var\(--text\)\s*!important;/);
  assert.match(dateFilterCss, /\.flatpickr-months \.flatpickr-next-month:hover\s*\{[^}]*color:\s*var\(--ok-strong\)/);
  assert.match(dateFilterCss, /\.flatpickr-day:not\(\.flatpickr-disabled\):hover[\s\S]*?background:\s*var\(--ok-dim\);/);
  assert.match(dateFilterCss, /\.flatpickr-day:focus-visible[\s\S]*?outline:\s*2px solid var\(--focus\);/);
  assert.match(dateFilterCss, /\.flatpickr-day:focus:not\(:focus-visible\)[\s\S]*?background:\s*transparent;[\s\S]*?box-shadow:\s*none;/);
});

test('フィルターのクリア操作はFlatpickrの選択状態も解除する', () => {
  const input = new InputStub('active-date-from', '2026-12-03');
  let clearCalls = 0;
  input._flatpickr.clear = () => {
    clearCalls += 1;
    input.value = '';
  };
  const synced = [];
  const context = {
    window: { syncAdminFilterDateRange: id => synced.push(id) },
    document: { getElementById: id => id === input.id ? input : null }
  };
  vm.createContext(context);
  const start = adminSource.indexOf('function _resetFilterFields(');
  const end = adminSource.indexOf('\nfunction _setFilterPanelExpanded', start);
  assert.ok(start !== -1 && end > start);
  vm.runInContext(`${adminSource.slice(start, end)}\n_resetFilterFields(['active-date-from']);`, context);
  assert.equal(clearCalls, 1);
  assert.equal(input.value, '');
  assert.deepEqual(synced, ['active-date-from']);
});
