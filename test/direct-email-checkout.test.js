'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'js', 'app.js'), 'utf8');
function extractFunction(name) {
  const match = new RegExp('^function\\s+' + name + '\\s*\\(', 'm').exec(SOURCE);
  assert.ok(match, `${name} が js/app.js に見つかりません`);
  const lines = SOURCE.slice(match.index).split('\n');
  const functionLines = [];
  for (const line of lines) {
    functionLines.push(line);
    if (line === '}') break;
  }
  return functionLines.join('\n');
}

function makeInput() {
  const attributes = new Set(['readonly', 'pattern']);
  return {
    attributes,
    removeAttribute(name) { attributes.delete(name); },
    setAttribute(name) { attributes.add(name); },
    hasAttribute(name) { return attributes.has(name); },
  };
}

test('直接メール入力モードでは生年月日の入力を求めない', () => {
  const context = { _sysSettings: {} };
  vm.runInNewContext(
    `${extractFunction('_computeCheckoutSteps')}\nglobalThis.compute = _computeCheckoutSteps;`,
    context
  );

  context._sysSettings = {
    checkoutFields: 'email_dob_manual',
    returnVerify: false,
    emailPatterns: [{}, {}, {}],
  };
  assert.deepEqual(Array.from(context.compute()), ['email']);
});

test('CSVなしモードはメール入力欄を直接入力に切り替える', () => {
  const input = makeInput();
  input.style = {};
  const pad = { style: {} };
  const prefix = { textContent: 'prefix' };
  const suffix = { textContent: 'suffix' };
  const removedClasses = [];
  const elements = new Map([
    ['co-email-part', input],
    ['co-email-keypad', pad],
    ['co-email-prefix', prefix],
    ['co-email-suffix', suffix],
  ]);
  const context = {
    _sysSettings: { checkoutFields: 'email_dob_manual' },
    _selectedEmailPattern: null,
    document: {
      getElementById(id) { return elements.get(id) || null; },
      querySelector(selector) {
        assert.equal(selector, '.email-input-group');
        return { classList: { remove(name) { removedClasses.push(name); } } };
      },
    },
    updateEmailHint() {},
  };
  vm.runInNewContext(
    `${extractFunction('configureCheckoutEmailInput')}\nglobalThis.configure = configureCheckoutEmailInput;`,
    context
  );

  context.configure();

  assert.equal(input.type, 'email');
  assert.equal(input.inputMode, 'email');
  assert.equal(input.maxLength, 254);
  assert.equal(input.hasAttribute('readonly'), false);
  assert.equal(input.hasAttribute('pattern'), false);
  assert.equal(pad.style.display, 'none');
  assert.equal(prefix.textContent, '');
  assert.equal(suffix.textContent, '');
  assert.deepEqual(removedClasses, ['email-input-group--full']);
});

test('CSVなしモードはメール欄の入力を数値だけに制限しない', () => {
  const handlers = [];
  const input = {
    value: 'student.name+1@example.jp',
    addEventListener(type, handler) {
      assert.equal(type, 'input');
      handlers.push(handler);
    },
  };
  const context = {
    _sysSettings: { checkoutFields: 'email_dob_manual' },
    document: { getElementById() { return input; } },
    _updateEmailKeypadCaret() {
      assert.fail('直接入力モードでは数字キーパッド用の処理を呼ばない');
    },
  };
  vm.runInNewContext(
    `${extractFunction('initEmailPartInput')}\nglobalThis.init = initEmailPartInput;`,
    context
  );

  context.init();
  handlers[0]();
  assert.equal(input.value, 'student.name+1@example.jp');
});

test('CSVなしモードではメールアドレス形式を検証する', () => {
  const errors = [];
  const input = { value: '' };
  const context = {
    _sysSettings: { checkoutFields: 'email_dob_manual' },
    _selectedEmailPattern: null,
    document: { getElementById() { return input; } },
    vibrate() {},
    showFlash(...args) { errors.push(args); },
  };
  vm.runInNewContext(
    `${extractFunction('validateCheckoutStep')}\nglobalThis.validate = validateCheckoutStep;`,
    context
  );

  assert.equal(context.validate('email'), false);
  assert.equal(errors.at(-1)[2], 'メールアドレスを入力してください');
  input.value = 'not-an-email';
  assert.equal(context.validate('email'), false);
  assert.equal(errors.at(-1)[2], '正しいメールアドレスを入力してください');
  input.value = 'student@example.jp';
  assert.equal(context.validate('email'), true);
});
