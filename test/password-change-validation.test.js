'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { validatePasswordConfirmation } = require('../lib/password-validation');

const root = path.join(__dirname, '..');
const adminSource = fs.readFileSync(path.join(root, 'js', 'admin.js'), 'utf8');
const serverSource = fs.readFileSync(path.join(root, 'server.js'), 'utf8');

function extractFunction(source, signature, nextSignature) {
  const start = source.indexOf(signature);
  assert.notEqual(start, -1, `${signature} is present`);
  const end = source.indexOf(nextSignature, start);
  assert.notEqual(end, -1, `${nextSignature} is present`);
  return source.slice(start, end).trim();
}

function makeInput(id, value = '') {
  const classes = new Set();
  const attributes = new Map();
  const listeners = new Map();
  return {
    id,
    value,
    dataset: {},
    classList: {
      add: name => classes.add(name),
      remove: name => classes.delete(name),
      contains: name => classes.has(name)
    },
    setAttribute: (name, value) => attributes.set(name, value),
    removeAttribute: name => attributes.delete(name),
    getAttribute: name => attributes.get(name) || null,
    addEventListener(type, listener) { listeners.set(type, listener); },
    dispatch(type) { if (listeners.has(type)) listeners.get(type)({ target: this }); },
    focus() { this.focused = true; },
    scrollIntoView() { this.scrolled = true; }
  };
}

function makeErrorElement() {
  return {
    innerHTML: '',
    get textContent() { return this.innerHTML.replace(/<[^>]*>/g, ''); },
    set textContent(value) { this.innerHTML = String(value); }
  };
}

function makePasswordContext(values = {}) {
  const elements = {
    'pw-current-admin': makeInput('pw-current-admin', values.current || ''),
    'pw-new-admin': makeInput('pw-new-admin', values.next || ''),
    'pw-confirm-admin': makeInput('pw-confirm-admin', values.confirm || ''),
    'pw-current-admin-error': makeErrorElement(),
    'pw-new-admin-error': makeErrorElement(),
    'pw-confirm-admin-error': makeErrorElement(),
    'pw-admin-result': { textContent: '', style: {} }
  };
  const requests = [];
  const context = {
    PIN_MIN_LEN: 6,
    PIN_MAX_LEN: 12,
    escHtml: value => String(value).replace(/[&<>"']/g, char => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;'
    })[char]),
    document: { getElementById: id => elements[id] || null },
    validatePasswordChangeInputs: undefined,
    apiJson: async (url, options) => {
      requests.push({ url, options });
      return { message: 'パスワードを変更しました' };
    },
    postAudit: async () => {},
    console
  };
  const handler = extractFunction(
    adminSource,
    'async function changeAdminPassword(button)',
    '\n/* ============================================================\n   バックアップ'
  );
  const alertHelper = extractFunction(
    adminSource,
    'const ADMIN_ALERT_ICON =',
    '\n\nlet sessionToken = null;'
  );
  const validator = extractFunction(
    adminSource,
    'function validatePasswordChangeInputs(',
    '\nasync function requirePasswordChange'
  );
  const binder = extractFunction(
    adminSource,
    'function bindPasswordChangeFieldErrors()',
    '\nasync function changeAdminPassword'
  );
  vm.runInNewContext(`let passwordChangeBusy = false;\n${alertHelper}\n${validator}\n${binder}\n${handler}\nglobalThis.runChange = changeAdminPassword; globalThis.bindErrors = bindPasswordChangeFieldErrors;`, context);
  return { context, elements, requests };
}

test('パスワード変更フォームは確認不一致を送信前に確認欄へ示す', async () => {
  const { context, elements, requests } = makePasswordContext({
    current: '735657',
    next: '123456',
    confirm: '654321'
  });
  const button = { disabled: false, textContent: 'パスワードを変更', dataset: {} };

  await context.runChange(button);

  assert.equal(requests.length, 0);
  assert.equal(elements['pw-confirm-admin'].getAttribute('aria-invalid'), 'true');
  assert.equal(elements['pw-confirm-admin'].classList.contains('is-invalid'), true);
  assert.match(elements['pw-confirm-admin-error'].textContent, /2つのパスワードが一致しません/);
  assert.equal(elements['pw-confirm-admin'].focused, true);
  assert.equal(elements['pw-confirm-admin'].scrolled, true);
  assert.equal(button.disabled, false);
});

test('パスワード変更フォームは必須・長さ・数字形式を送信前に検証する', async (t) => {
  const cases = [
    { current: '', next: '123456', confirm: '123456', field: 'pw-current-admin', message: /現在のパスワードを入力/ },
    { current: '735657', next: '12345', confirm: '12345', field: 'pw-new-admin', message: /6桁以上/ },
    { current: '735657', next: '1234567890123', confirm: '1234567890123', field: 'pw-new-admin', message: /12桁以内/ },
    { current: '735657', next: '12abcd', confirm: '12abcd', field: 'pw-new-admin', message: /数字のみ/ },
    { current: '735657', next: '123456', confirm: '', field: 'pw-confirm-admin', message: /確認用パスワードを入力/ }
  ];
  for (const data of cases) {
    await t.test(data.message.toString(), async () => {
      const { context, elements, requests } = makePasswordContext(data);
      await context.runChange();
      assert.equal(requests.length, 0);
      assert.equal(elements[data.field].getAttribute('aria-invalid'), 'true');
      assert.match(elements[`${data.field}-error`].textContent, data.message);
    });
  }
});

test('一致したパスワードは確認値も含めて送信し、二重送信ガードを解除する', async () => {
  const { context, elements, requests } = makePasswordContext({
    current: '735657',
    next: '123456',
    confirm: '123456'
  });
  const button = { disabled: false, textContent: 'パスワードを変更', dataset: {} };

  await Promise.all([context.runChange(button), context.runChange(button)]);

  assert.equal(requests.length, 1);
  assert.deepEqual(JSON.parse(requests[0].options.body), {
    currentPassword: '735657',
    newPassword: '123456',
    confirmPassword: '123456'
  });
  assert.equal(elements['pw-admin-result'].textContent, 'パスワードを変更しました');
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, 'パスワードを変更');
});

test('入力を修正すると該当欄のエラー状態が解除される', () => {
  const { context, elements } = makePasswordContext();
  context.bindErrors();
  const confirmInput = elements['pw-confirm-admin'];
  confirmInput.classList.add('is-invalid');
  confirmInput.setAttribute('aria-invalid', 'true');
  elements['pw-confirm-admin-error'].textContent = '⚠ パスワードが一致しません。';

  confirmInput.dispatch('input');

  assert.equal(confirmInput.classList.contains('is-invalid'), false);
  assert.equal(confirmInput.getAttribute('aria-invalid'), null);
  assert.equal(elements['pw-confirm-admin-error'].textContent, '');
});

test('管理者パスワードAPIは確認値の不一致をHTTP 400と機械判定可能なコードで拒否する', () => {
  const result = validatePasswordConfirmation('123456', {
    newPassword: '123456',
    confirmPassword: '654321'
  });
  assert.equal(result.status, 400);
  assert.deepEqual(result.body, {
    ok: false,
    error: '2つのパスワードが一致しません。入力内容を確認してください。',
    code: 'PASSWORD_MISMATCH',
    field: 'confirmPassword'
  });
  assert.match(serverSource, /json\(res, confirmationError\.status, confirmationError\.body\)/);
  assert.match(serverSource, /設定ファイルに保存できなかったため、パスワードは変更されていません/);
});

test('旧APIクライアントの確認値省略は後方互換として許可する', () => {
  assert.equal(validatePasswordConfirmation('123456', { newPassword: '123456' }), null);
});

test('APIエラーはHTTP状態・コード・対象フィールドを保持し、安全な既定メッセージを返す', async () => {
  const apiJsonSource = extractFunction(
    adminSource,
    'async function apiJson(path, options)',
    '\n/**\n * ローカルAPI'
  );
  let response = {
    ok: false,
    status: 400,
    json: async () => ({
      ok: false,
      error: '2つのパスワードが一致しません。入力内容を確認してください。',
      code: 'PASSWORD_MISMATCH',
      field: 'confirmPassword'
    })
  };
  const context = { apiFetch: async () => response, apiResponseTimeouts: new WeakMap() };
  vm.runInNewContext(`${apiJsonSource}\nglobalThis.callApiJson = apiJson;`, context);
  await assert.rejects(context.callApiJson('/api/change-admin-password'), error => {
    assert.equal(error.status, 400);
    assert.equal(error.code, 'PASSWORD_MISMATCH');
    assert.equal(error.field, 'confirmPassword');
    assert.match(error.message, /2つのパスワードが一致しません/);
    return true;
  });

  response = { ok: false, status: 500, json: async () => { throw new Error('not JSON'); } };
  await assert.rejects(context.callApiJson('/api/change-admin-password'), error => {
    assert.equal(error.status, 500);
    assert.match(error.message, /サーバー内部でエラー/);
    assert.doesNotMatch(error.message, /not JSON|stack/i);
    return true;
  });

  response = {
    ok: false,
    status: 500,
    json: async () => ({ ok: true, error: 'Error: C:\\private\\server.js:123 secret', code: 'UNEXPECTED' })
  };
  await assert.rejects(context.callApiJson('/api/change-admin-password'), error => {
    assert.match(error.message, /サーバー内部でエラー/);
    assert.doesNotMatch(error.message, /private|server\.js|secret/);
    return true;
  });

  response = { ok: true, status: 200, json: async () => { throw new Error('empty response'); } };
  await assert.rejects(context.callApiJson('/api/change-admin-password'), error => {
    assert.equal(error.status, 502);
    assert.equal(error.code, 'INVALID_RESPONSE');
    assert.match(error.message, /正しい形式の応答/);
    return true;
  });

  response = { ok: true, status: 204, json: async () => { throw new Error('no content'); } };
  assert.equal(await context.callApiJson('/api/change-admin-password'), null);

  response = {
    ok: false,
    status: 500,
    json: async () => ({ ok: false, error: 'internal details', code: 'PASSWORD_PERSISTENCE_FAILED' })
  };
  await assert.rejects(context.callApiJson('/api/change-admin-password'), error => {
    assert.match(error.message, /パスワードは変更されていません/);
    assert.doesNotMatch(error.message, /internal details/);
    return true;
  });
});

test('共通API通信層は400・401・403・404・408・409・413・415・429・5xxを分類する', async () => {
  const apiJsonSource = extractFunction(
    adminSource,
    'async function apiJson(path, options)',
    '\n/**\n * ローカルAPI'
  );
  const cases = [
    [400, /入力内容を確認/],
    [401, /もう一度ログイン/],
    [403, /権限がありません/],
    [404, /データが見つかりません/],
    [408, /処理に時間がかかっています/],
    [409, /データが更新されています/],
    [413, /大きすぎます/],
    [415, /形式のデータ/],
    [429, /操作が集中しています/],
    [500, /サーバー内部/],
    [502, /正常な応答/],
    [503, /一時的に利用できません/],
    [504, /タイムアウト/]
  ];
  let response;
  const context = { apiFetch: async () => response, apiResponseTimeouts: new WeakMap() };
  vm.runInNewContext(`${apiJsonSource}\nglobalThis.callApiJson = apiJson;`, context);

  for (const [status, message] of cases) {
    response = { ok: false, status, json: async () => null };
    await assert.rejects(context.callApiJson('/test'), error => {
      assert.equal(error.status, status);
      assert.equal(error.code, `HTTP_${status}`);
      assert.match(error.message, message);
      return true;
    });
  }
});

test('共通API通信層は切断とタイムアウトを利用者向けの日本語に分類する', async () => {
  const apiFetchSource = extractFunction(
    adminSource,
    'async function apiFetch(path, options)',
    '\nasync function apiJson'
  );
  const context = {
    sessionToken: null,
    ARDUINO_SERVER: 'http://localhost',
    fetch: async () => { throw new TypeError('fetch failed'); },
    AbortController,
    setTimeout,
    clearTimeout,
    handleSessionExpired() {}
  };
  vm.runInNewContext(`${apiFetchSource}\nglobalThis.callApiFetch = apiFetch;`, context);
  await assert.rejects(context.callApiFetch('/test'), error => {
    assert.equal(error.code, 'NETWORK_ERROR');
    assert.match(error.message, /サーバーに接続できません/);
    return true;
  });

  test('セッション失効判定でレスポンス本文を消費せず、後続処理でも読める', async () => {
    const apiFetchSource = extractFunction(
      adminSource,
      'async function apiFetch(path, options)',
      '\nasync function apiJson'
    );
    let expiredCount = 0;
    const body = { error: '認証されていません' };
    const response = {
      status: 401,
      ok: false,
      clone() { return { json: async () => body }; },
      json: async () => body
    };
    const context = {
      sessionToken: 'test-token',
      ARDUINO_SERVER: 'http://localhost',
      fetch: async () => response,
      AbortController,
      setTimeout,
      clearTimeout,
      handleSessionExpired() { expiredCount++; }
    };
    vm.runInNewContext(`${apiFetchSource}\nglobalThis.callApiFetch = apiFetch;`, context);

    const result = await context.callApiFetch('/protected');
    assert.equal(expiredCount, 1);
    assert.deepEqual(await result.json(), body);
  });

  context.fetch = (_, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => {
      const error = new Error('aborted');
      error.name = 'AbortError';
      reject(error);
    }, { once: true });
  });
  await assert.rejects(context.callApiFetch('/test', { timeoutMs: 5 }), error => {
    assert.equal(error.code, 'REQUEST_TIMEOUT');
    assert.match(error.message, /応答が1秒以内に返りませんでした/);
    return true;
  });
});

test('外部API通信層は不正JSON・外部障害・書き込み結果不明を区別する', async () => {
  const apiSource = fs.readFileSync(path.join(root, 'js', 'api.js'), 'utf8');
  const fetchWithRetrySource = extractFunction(
    apiSource,
    'async function fetchWithRetry(url, options = {}, maxRetries = 3)',
    '\n// 個人情報（氏名・メールアドレス・生年月日など）'
  );
  const context = {
    AbortController,
    SyntaxError,
    fetch: async () => ({ ok: true, json: async () => { throw new SyntaxError('invalid JSON'); } }),
    setTimeout,
    clearTimeout,
    console: { warn() {} }
  };
  vm.runInNewContext(`${fetchWithRetrySource}\nglobalThis.callFetchWithRetry = fetchWithRetry;`, context);

  await assert.rejects(context.callFetchWithRetry('/external', {}, 0), error => {
    assert.equal(error.status, 502);
    assert.equal(error.code, 'INVALID_RESPONSE');
    assert.match(error.message, /正しい形式の応答/);
    return true;
  });

  context.fetch = async () => ({
    ok: false,
    status: 503,
    clone() {
      return { json: async () => ({ error: 'internal upstream detail' }) };
    }
  });
  await assert.rejects(context.callFetchWithRetry('/external', {}, 0), error => {
    assert.equal(error.status, 503);
    assert.equal(error.code, 'HTTP_503');
    assert.match(error.message, /外部サービスを現在利用できません/);
    assert.doesNotMatch(error.message, /internal upstream detail/);
    return true;
  });

  context.fetch = async () => { throw new TypeError('connection reset'); };
  await assert.rejects(context.callFetchWithRetry('/external', { method: 'POST' }, 0), error => {
    assert.equal(error.uncertain, true);
    assert.match(error.message, /処理済みの可能性があります/);
    return true;
  });
});
