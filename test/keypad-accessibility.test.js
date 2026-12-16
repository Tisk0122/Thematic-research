'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const appSource = fs.readFileSync(path.join(root, 'js', 'app.js'), 'utf8');
const adminHtml = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');

test('checkout name and email delete keys have accessible labels in every keypad layout', () => {
  for (const id of ['co-name-key-del', 'co-email-key-del']) {
    const buttons = [...appSource.matchAll(new RegExp(`<button[^>]*id="${id}"[^>]*>`, 'g'))];
    assert.ok(buttons.length > 0, `${id} button should exist`);
    for (const [button] of buttons) {
      assert.match(button, /aria-label="1文字削除"/, `${id} should describe its delete action`);
    }
  }
});

test('checkout name keypad does not render a space key in any layout', () => {
  const start = appSource.indexOf('function renderNameKeypad()');
  const end = appSource.indexOf('\nfunction appendNameChar(', start);
  assert.notEqual(start, -1, 'name keypad renderer should exist');
  assert.notEqual(end, -1, 'name keypad renderer should end before name input actions');
  const renderer = appSource.slice(start, end);

  assert.doesNotMatch(renderer, /スペース|class="[^"]*\bonkey-key--space\b|data-ch=" "/);
});

test('checkout kana keypad labels dakuten and handakuten as separate actions', () => {
  const start = appSource.indexOf('function renderNameKeypad()');
  const end = appSource.indexOf('\nfunction appendNameChar(', start);
  const renderer = appSource.slice(start, end);

  assert.match(renderer, /id="co-name-key-dakuten"[\s\S]*?濁点/);
  assert.match(renderer, /id="co-name-key-handakuten"[\s\S]*?半濁点/);
  assert.match(appSource, /function toggleNameHandakuten\(\)/);
});

test('checkout kana modifiers apply the selected dakuten mark directly', () => {
  const cyclesStart = appSource.indexOf('const KANA_DAKUTEN_CYCLES = {');
  const cyclesEnd = appSource.indexOf('\n};', cyclesStart) + 3;
  const modifierStart = appSource.indexOf('function _getDakutenChar(');
  const modifierEnd = appSource.indexOf('\n}', modifierStart) + 2;
  const context = { _nameKeyboardMode: 'hiragana' };
  vm.runInNewContext([
    appSource.slice(cyclesStart, cyclesEnd),
    appSource.slice(modifierStart, modifierEnd),
    'globalThis.getDakutenChar = _getDakutenChar;'
  ].join('\n'), context);

  assert.equal(context.getDakutenChar('は', 'dakuten'), 'ば');
  assert.equal(context.getDakutenChar('は', 'handakuten'), 'ぱ');
  assert.equal(context.getDakutenChar('ぱ', 'dakuten'), 'ば');
  assert.equal(context.getDakutenChar('か', 'handakuten'), null);
});

test('admin PIN keypad backspace key has an accessible label', () => {
  assert.match(adminHtml, /<button class="pin-key" data-key="back" aria-label="最後の数字を削除">/);
});
