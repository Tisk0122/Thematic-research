'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'admin.js'), 'utf8');
const start = source.indexOf('async function submitLogin()');
const end = source.indexOf('\nasync function showLoginScreen()', start);
assert.ok(start !== -1 && end > start, 'submitLogin が見つかること');
const loginSource = source.slice(start, end);

function createLogin(fetch, bootAdminApp = async () => {}) {
  const errors = [];
  const toasts = [];
  const context = {
    ARDUINO_SERVER: 'http://localhost',
    PIN_MIN_LEN: 6,
    pinBuffer: '123456',
    loginBusy: false,
    sessionToken: '',
    SESSION_KEY: 'test-session',
    sessionStorage: { setItem() {} },
    fetch,
    syncLoginPasswordInput() {},
    renderPinDots() {},
    pinShakeError: message => errors.push(message),
    playLoginSuccess: async () => {},
    hideLoginScreen() {},
    bootAdminApp,
    showToast: (message, type) => toasts.push({ message, type }),
    console: { error() {} }
  };
  vm.runInNewContext(`${loginSource}\nglobalThis.login = submitLogin;`, context);
  return { context, errors, toasts };
}

test('non-JSON server errors are not misreported as an incorrect password', async () => {
  const { context, errors } = createLogin(async () => ({
    status: 503,
    json: async () => { throw new SyntaxError('invalid JSON'); }
  }));

  await context.login();

  assert.deepEqual(errors, ['サーバー内部でエラーが発生しました。時間をおいて再度お試しください。']);
});

test('a 401 login response without a body retains the incorrect-password message', async () => {
  const { context, errors } = createLogin(async () => ({
    status: 401,
    json: async () => { throw new SyntaxError('invalid JSON'); }
  }));

  await context.login();

  assert.deepEqual(errors, ['パスワードが違います']);
});

test('post-login initialization failures are not reported as network failures', async () => {
  const { context, errors, toasts } = createLogin(async () => ({
    status: 200,
    json: async () => ({ ok: true, token: 'session' })
  }), async () => { throw new Error('initialization failed'); });

  await context.login();

  assert.deepEqual(errors, []);
  assert.deepEqual(toasts, [{
    message: 'ログインしましたが管理画面の初期化に失敗しました。ページを再読み込みしてください。',
    type: 'error'
  }]);
});
