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
  assert.notEqual(start, -1, `${name} が見つかりません`);
  const end = adminJs.indexOf('\n}', start);
  assert.notEqual(end, -1, `${name} の終端が見つかりません`);
  return adminJs.slice(start, end + 2);
}

test('管理者ログインは数字キーパッドに加えてキーボード入力を受け付ける', () => {
  const handlers = {};
  let focusCount = 0;
  const input = {
    value: '',
    dataset: { adminWidth: 'digits' },
    focus: () => { focusCount++; },
    addEventListener: (type, callback) => { handlers[`input:${type}`] = callback; }
  };
  const pad = { addEventListener: (type, callback) => { handlers[`pad:${type}`] = callback; } };
  const loginScreen = { classList: { contains: () => true } };
  const error = { textContent: '' };
  const document = {
    getElementById(id) {
      return {
        'login-password-input': input,
        'pin-pad': pad,
        'login-screen': loginScreen,
        'login-error': error
      }[id] || null;
    },
    addEventListener: (type, callback) => { handlers[`document:${type}`] = callback; }
  };
  let submitCount = 0;
  const context = {
    document,
    window: {},
    loginBusy: false,
    PIN_MIN_LEN: 6,
    setTimeout,
    renderPinDots() {},
    submitLogin() { submitCount++; }
  };
  vm.createContext(context);
  vm.runInContext([
    'let pinBuffer = "";',
    'let adminPasswordTargetLen = 8;',
    extractFunction('normalizeAdminInputWidth'),
    extractFunction('syncLoginPasswordInput'),
    extractFunction('checkAutoSubmitLogin'),
    extractFunction('initLoginKeypad'),
    'globalThis.start = initLoginKeypad;',
    'globalThis.getPinBuffer = () => pinBuffer;'
  ].join('\n\n'), context);
  context.start();

  const keypadButton = { dataset: { key: '1' } };
  handlers['pad:click']({ target: { closest: () => keypadButton } });
  assert.equal(input.value, '1');
  assert.equal(focusCount, 1, 'テンキーを押した後もパスワード欄にフォーカスを戻す');

  input.value = '12x34567890';
  handlers['input:input']({});
  assert.equal(input.value, '12345678', '入力は数字・設定済み桁数に制限される');
  assert.equal(context.getPinBuffer(), '12345678');
  assert.equal(submitCount, 1, '規定桁数でログインを送信する');

  input.value = '１２３４５６';
  handlers['input:input']({});
  assert.equal(input.value, '123456', '全角数字も半角に自動変換してログインに使う');
  assert.equal(context.getPinBuffer(), '123456');
  assert.equal(submitCount, 1);

  const loginInput = adminHtml.match(/<input type="password" id="login-password-input"[\s\S]*?>/);
  assert.ok(loginInput);
  assert.match(loginInput[0], /inputmode="numeric"/);
  assert.match(loginInput[0], /data-admin-width="digits"/);
  assert.match(loginInput[0], /maxlength="12"/);
  assert.match(loginInput[0], /autocomplete="off"/);
  assert.doesNotMatch(loginInput[0], /readonly|disabled/);
});
