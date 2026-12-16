'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const adminJs = fs.readFileSync(path.join(root, 'js', 'admin.js'), 'utf8');
const adminHtml = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');

function extractFunction(name) {
  const start = adminJs.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} was not found`);
  const end = adminJs.indexOf('\n}', start);
  assert.notEqual(end, -1, `${name} end was not found`);
  return adminJs.slice(start, end + 2);
}

function createInput(value, mode) {
  return {
    value,
    dataset: { adminWidth: mode },
    selectionStart: value.length,
    selectionEnd: value.length,
    setSelectionRange(start, end) {
      this.selectionStart = start;
      this.selectionEnd = end;
    }
  };
}

test('半角指定フィールドは全角英数字・記号を半角にし、日本語は保持する', () => {
  const context = {};
  vm.createContext(context);
  vm.runInContext(`${extractFunction('normalizeAdminInputWidth')}\nglobalThis.normalize = normalizeAdminInputWidth;`, context);

  const email = createInput('Ｔｅｓｔ＠ｅｘａｍｐｌｅ．ｃｏｍ', 'ascii');
  assert.equal(context.normalize(email), true);
  assert.equal(email.value, 'Test@example.com');
  assert.equal(email.selectionStart, email.value.length);

  const digits = createInput('０１２３Ａ', 'digits');
  assert.equal(context.normalize(digits), true);
  assert.equal(digits.value, '0123Ａ');
  assert.equal(context.normalize(digits), false);

  const japanese = createInput('山田太郎', 'ascii');
  assert.equal(context.normalize(japanese), false);
  assert.equal(japanese.value, '山田太郎');
});

test('入力変換中は値を変更せず、確定時に全角英数字を半角へ変換する', () => {
  const listeners = {};
  const context = {
    window: {},
    document: {
      addEventListener(type, handler, capture) {
        listeners[`${type}:${capture}`] = handler;
      }
    }
  };
  vm.createContext(context);
  vm.runInContext([
    extractFunction('normalizeAdminInputWidth'),
    extractFunction('bindAdminInputWidthNormalization'),
    'bindAdminInputWidthNormalization();'
  ].join('\n\n'), context);

  const input = createInput('Ｔｅｓｔ', 'ascii');
  listeners['compositionstart:true']({ target: input });
  listeners['input:true']({ target: input, isComposing: false });
  assert.equal(input.value, 'Ｔｅｓｔ', 'IME composing state must guard input events even when isComposing is absent');
  listeners['input:true']({ target: input, isComposing: true });
  assert.equal(input.value, 'Ｔｅｓｔ');
  listeners['compositionend:true']({ target: input });
  assert.equal(input.value, 'Test');
});

test('メール・数字入力欄は適切な入力モードと半角変換を指定する', () => {
  for (const id of ['bl-input-email', 'eh-email', 'eu-email']) {
    const tag = adminHtml.match(new RegExp(`<input[^>]*id="${id}"[^>]*>`));
    assert.ok(tag, `${id} input exists`);
    assert.match(tag[0], /inputmode="email"/);
    assert.match(tag[0], /data-admin-width="ascii"/);
    assert.match(tag[0], /autocapitalize="off"/);
  }
  assert.match(adminHtml, /id="eh-attendance-number"[^>]*inputmode="numeric"[^>]*data-admin-width="digits"/);
  const numericInputs = [...adminHtml.matchAll(/<input\b[^>]*type="number"[^>]*>/g)].map(match => match[0]);
  assert.ok(numericInputs.length > 0);
  for (const input of numericInputs) assert.match(input, /data-admin-width="digits"/, input);
  assert.match(adminJs, /data-admin-width="ascii" class="input ep-template"/);
  assert.match(adminJs, /inputmode="numeric" data-admin-width="digits" class="input ep-length"/);
  assert.match(adminJs, /inputmode="numeric" data-admin-width="digits" style="width:100%;"/);
});
