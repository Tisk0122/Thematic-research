'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'admin.js'), 'utf8');
const start = source.indexOf('async function updateAdminPasswordTargetLen()');
const end = source.indexOf('\nfunction renderPinDots()', start);
const loaderSource = source.slice(start, end);
const screenStart = source.indexOf('async function showLoginScreen()');
const screenEnd = source.indexOf('\nfunction hideLoginScreen()', screenStart);
const screenSource = source.slice(screenStart, screenEnd);

function createHarness(fetch) {
  const warnings = [];
  const context = {
    ARDUINO_SERVER: 'http://localhost',
    PIN_MIN_LEN: 6,
    PIN_MAX_LEN: 12,
    adminPasswordTargetLen: 6,
    fetch,
    console: { warn: (...args) => warnings.push(args) }
  };
  vm.runInNewContext(`${loaderSource}\nglobalThis.loadLength = updateAdminPasswordTargetLen;`, context);
  return { context, warnings };
}

test('login password length is accepted only from a successful valid metadata response', async () => {
  const { context, warnings } = createHarness(async () => ({
    ok: true,
    json: async () => ({ adminPasswordLength: 8 })
  }));

  assert.equal(await context.loadLength(), true);
  assert.equal(context.adminPasswordTargetLen, 8);
  assert.equal(warnings.length, 0);
});

test('login password length lookup failures are reported without changing the existing limit', async () => {
  const { context, warnings } = createHarness(async () => ({ ok: false, status: 503 }));

  assert.equal(await context.loadLength(), false);
  assert.equal(context.adminPasswordTargetLen, 6);
  assert.equal(warnings.length, 1);
});

test('invalid password lengths do not replace the valid login input limit', async () => {
  const { context, warnings } = createHarness(async () => ({
    ok: true,
    json: async () => ({ adminPasswordLength: 0 })
  }));

  assert.equal(await context.loadLength(), false);
  assert.equal(context.adminPasswordTargetLen, 6);
  assert.equal(warnings.length, 1);
});

test('login screen explains when the password length setting could not be loaded', async () => {
  const error = { textContent: '' };
  const context = {
    document: {
      body: { dataset: {} },
      getElementById: id => id === 'login-error'
        ? error
        : id === 'login-screen'
          ? { classList: { add() {} } }
          : null,
      querySelector: () => null
    },
    pinBuffer: '123456',
    adminPasswordTargetLen: 6,
    syncLoginPasswordInput() {},
    updateAdminPasswordTargetLen: async () => false,
    renderPinDots() {}
  };
  vm.runInNewContext(`${screenSource}\nglobalThis.showLogin = showLoginScreen;`, context);

  await context.showLogin();

  assert.match(error.textContent, /設定を確認できませんでした/);
});
