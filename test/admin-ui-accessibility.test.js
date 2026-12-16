'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const commonSource = fs.readFileSync(path.join(__dirname, '..', 'js', 'admin-ui-common.js'), 'utf8');

function extractFunction(name) {
  const start = commonSource.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} が見つかること`);
  const end = commonSource.indexOf('\nfunction ', start + 1);
  return commonSource.slice(start, end === -1 ? commonSource.length : end);
}

test('管理画面の日付は日本語表記で統一し、不正な日付を表示しない', () => {
  const context = {};
  vm.createContext(context);
  vm.runInContext([
    extractFunction('_dateForDisplay'),
    extractFunction('_formatJapaneseDate'),
    extractFunction('fmtDateTime'),
    extractFunction('fmtDate'),
    extractFunction('fmtMonthDay'),
    'globalThis.dateFormatters = { fmtDateTime, fmtDate, fmtMonthDay };'
  ].join('\n'), context);

  assert.equal(context.dateFormatters.fmtDate('2026-12-07'), '2026年12月7日');
  assert.equal(context.dateFormatters.fmtMonthDay('2026-12-07'), '12月7日');
  assert.equal(context.dateFormatters.fmtDate('2026-02-30'), '—');
  assert.equal(context.dateFormatters.fmtDateTime(new Date(2026, 11, 7, 9, 5)), '2026年12月7日 09:05');
});

class MockElement {
  constructor(document, name, focusable = false) {
    this.document = document;
    this.name = name;
    this.focusable = focusable;
    this.listeners = new Map();
    this.attributes = {};
    this.classes = new Set();
    this.isConnected = true;
    this.textContent = '';
    this.className = '';
    this.classList = {
      add: value => this.classes.add(value),
      remove: value => this.classes.delete(value)
    };
  }
  addEventListener(name, callback) { this.listeners.set(name, callback); }
  removeEventListener(name) { this.listeners.delete(name); }
  querySelector() { return this.dialog || null; }
  querySelectorAll() { return this.focusables || []; }
  contains(element) { return element === this || (this.focusables || []).includes(element); }
  closest() { return null; }
  getAttribute(name) { return this.attributes[name] ?? null; }
  hasAttribute(name) { return Object.hasOwn(this.attributes, name); }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  focus() { this.document.activeElement = this; }
}

function createDialogContext() {
  const document = {
    activeElement: null,
    elements: new Map(),
    listeners: new Map(),
    getElementById(id) { return this.elements.get(id) || null; },
    addEventListener(name, callback) { this.listeners.set(name, callback); },
    removeEventListener(name) { this.listeners.delete(name); }
  };
  const makeElement = (id, focusable = false) => {
    const element = new MockElement(document, id, focusable);
    document.elements.set(id, element);
    return element;
  };
  const opener = makeElement('opener', true);
  document.activeElement = opener;
  const confirmOverlay = makeElement('confirm-overlay');
  const confirmDialog = makeElement('confirm-dialog');
  const confirmCancel = makeElement('confirm-cancel-btn', true);
  const confirmOk = makeElement('confirm-ok-btn', true);
  confirmDialog.focusables = [confirmCancel, confirmOk];
  confirmOverlay.dialog = confirmDialog;
  makeElement('confirm-title');
  makeElement('confirm-message');
  const editOverlay = makeElement('edit-overlay');
  const editDialog = makeElement('edit-dialog');
  const editFirst = makeElement('edit-first', true);
  const editLast = makeElement('edit-last', true);
  editDialog.focusables = [editFirst, editLast];
  editOverlay.dialog = editDialog;

  const start = commonSource.indexOf('const _dialogStates = new WeakMap();');
  const end = commonSource.indexOf('\n/* ---------------- ボタンローディング', start);
  assert.ok(start >= 0 && end > start, 'ダイアログ制御を抽出できる');
  const context = { document, Promise, WeakMap };
  vm.createContext(context);
  vm.runInContext(
    `${commonSource.slice(start, end)}\nglobalThis.dialogApi = { showConfirm, openDialog, closeDialog };`,
    context
  );
  return { context, document, opener, confirmCancel, confirmOk, editFirst, editLast };
}

test('確認・編集ダイアログでTab移動を閉じ込め、閉じた後に元の操作へ戻す', async () => {
  const { context, document, opener, confirmCancel, confirmOk, editFirst, editLast } = createDialogContext();
  const resultPromise = context.dialogApi.showConfirm('確認', '続けますか？');

  assert.equal(document.activeElement, confirmOk, '確認時は実行ボタンに初期フォーカスする');
  let prevented = false;
  document.listeners.get('keydown')({
    key: 'Tab',
    shiftKey: false,
    preventDefault() { prevented = true; }
  });
  assert.equal(prevented, true);
  assert.equal(document.activeElement, confirmCancel, '末尾からTabで先頭へ戻る');

  document.listeners.get('keydown')({
    key: 'Tab',
    shiftKey: true,
    preventDefault() {}
  });
  assert.equal(document.activeElement, confirmOk, '先頭からShift+Tabで末尾へ戻る');
  document.listeners.get('keydown')({ key: 'Escape', preventDefault() {} });
  assert.equal(await resultPromise, false);
  assert.equal(document.activeElement, opener, '確認を閉じた後に元の操作へ戻す');

  context.dialogApi.openDialog('edit-overlay');
  assert.equal(document.activeElement, editFirst, '編集時は最初の入力欄にフォーカスする');
  document.elements.get('edit-overlay').listeners.get('keydown')({
    key: 'Tab',
    shiftKey: true,
    preventDefault() {}
  });
  assert.equal(document.activeElement, editLast, '編集ダイアログの先頭からShift+Tabで末尾へ戻る');
  context.dialogApi.closeDialog('edit-overlay');
  assert.equal(document.activeElement, opener, '編集を閉じた後に元の操作へ戻す');
}
);
