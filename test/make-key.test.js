'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'usb', 'make-key.html'), 'utf8');
const manageKeysHtml = fs.readFileSync(path.join(root, 'usb', 'manage-keys.html'), 'utf8');
const consoleHtml = fs.readFileSync(path.join(root, 'usb', 'remote-settings.html'), 'utf8');
const gas = fs.readFileSync(path.join(root, 'gas', 'Code.gs'), 'utf8');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const inlineScript = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g)).pop()[1];
const consoleScript = Array.from(consoleHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)).pop()[1];

function createElement() {
  const classes = new Set();
  const listeners = {};
  const attributes = {};
  const children = [];
  return {
    value: '',
    textContent: '',
    innerHTML: '',
    disabled: false,
    className: '',
    style: {},
    selected: false,
    handlers: listeners,
    children,
    parentNode: null,
    get firstChild() { return children[0] || null; },
    appendChild(child) { children.push(child); child.parentNode = this; return child; },
    removeChild(child) {
      const index = children.indexOf(child);
      if (index !== -1) children.splice(index, 1);
      child.parentNode = null;
      return child;
    },
    classList: {
      add(...names) { names.forEach((name) => classes.add(name)); },
      remove(...names) { names.forEach((name) => classes.delete(name)); },
      contains(name) { return classes.has(name); },
      toggle(name, force) {
        if (force === undefined ? !classes.has(name) : force) classes.add(name);
        else classes.delete(name);
      }
    },
    addEventListener(name, handler) { listeners[name] = handler; },
    setAttribute(name, value) { attributes[name] = value; },
    removeAttribute(name) { delete attributes[name]; },
    getAttribute(name) { return attributes[name] || (name === 'data-tab' ? 'issue' : ''); },
    querySelector() { return { textContent: '' }; },
    select() { this.selected = true; },
    focus() {},
    scrollIntoView() {},
    click() {}
  };
}

function createHarness() {
  const elements = new Map();
  const rootAttributes = {};
  const scripts = [];
  const head = {
    appendChild(script) { scripts.push(script); script.parentNode = this; return script; },
    removeChild(script) {
      const index = scripts.indexOf(script);
      if (index !== -1) scripts.splice(index, 1);
      script.parentNode = null;
      return script;
    }
  };
  const window = { addEventListener() {} };
  const getElementById = (id) => {
    if (!elements.has(id)) elements.set(id, createElement());
    return elements.get(id);
  };
  rootAttributes['data-theme'] = 'dark';
  const buttons = Array.from({ length: 3 }, createElement);
  const panes = Array.from({ length: 3 }, createElement);
  const context = {
    AbortController,
    Blob,
    URL,
    document: {
      documentElement: {
        setAttribute(name, value) { rootAttributes[name] = value; },
        getAttribute(name) { return rootAttributes[name] || ''; }
      },
      activeElement: createElement(),
      contains() { return true; },
      head,
      getElementById,
      querySelectorAll(selector) {
        return selector === '.tab-btn' ? buttons : panes;
      },
      createElement,
      createElementNS() { return createElement(); }
    },
    navigator: {},
    localStorage: { setItem() {} },
    window,
    setTimeout,
    clearTimeout
  };
  vm.runInNewContext(inlineScript, context);
  return { elements, getElementById, rootAttributes, scripts, window };
}

test('Make Key page script parses and contains no emoji characters', () => {
  assert.doesNotThrow(() => new vm.Script(inlineScript));
  assert.doesNotThrow(() => new vm.Script(consoleScript));
  assert.doesNotThrow(() => new vm.Script(gas));
  assert.doesNotMatch(html, /\p{Extended_Pictographic}/u);
  assert.doesNotMatch(consoleHtml, /\p{Extended_Pictographic}/u);
  assert.doesNotMatch(inlineScript, /\bfetch\s*\(/);
  assert.match(html, /script-src 'unsafe-inline' https:\/\/script\.google\.com https:\/\/script\.googleusercontent\.com/);
  assert.match(manageKeysHtml, /script\.referrerPolicy = 'no-referrer'/);
});

test('both standalone pages provide persistent light and dark mode controls', () => {
  const harness = createHarness(async () => ({ text: async () => '' }));
  harness.getElementById('theme-toggle').handlers.click();

  assert.equal(harness.rootAttributes['data-theme'], 'light');
  assert.match(html, /id="theme-toggle"/);
  assert.match(consoleHtml, /id="theme-toggle"/);
  assert.match(html, /localStorage\.getItem\('admin-theme'\)/);
  assert.match(consoleHtml, /localStorage\.getItem\('admin-theme'\)/);
  for (const page of [html, consoleHtml]) {
    assert.match(page, /\.theme-toggle svg \{ display: none;/);
    assert.match(page, /#theme-icon-sun \{ display: block;/);
    assert.match(page, /\[data-theme="dark"\] \.theme-toggle #theme-icon-moon \{ display: block;/);
  }
});

test('USBリモート設定画面のGAS URLは初期値なしで、設定ファイルから読み込める', () => {
  const gasUrlInput = /<input id="gas-url"([^>]*)>/.exec(consoleHtml);
  assert.ok(gasUrlInput, 'GAS URL入力欄がある');
  assert.doesNotMatch(gasUrlInput[1], /\bvalue\s*=/, 'URLをHTMLの初期値として埋め込まない');
  assert.match(consoleScript, /\$\('gas-url'\)\.value = typeof j\.gasUrl === 'string' \? j\.gasUrl\.trim\(\) : ''/);
});

test('remote console documents the request lifecycle and renders custom admin-style selects', () => {
  assert.match(consoleHtml, /処理フローとデータの扱い/);
  assert.match(consoleHtml, /設定ファイルをローカルで読込/);
  assert.match(consoleHtml, /GASでキーを照合/);
  assert.match(consoleHtml, /変更依頼を検証・記録/);
  assert.match(consoleHtml, /教室PCが取得して反映/);
  assert.match(consoleScript, /function enhanceAdminSelect\(select\)/);
  assert.match(consoleScript, /role: 'combobox'/);
  assert.match(consoleScript, /role: 'listbox'/);
  assert.match(consoleScript, /event\.key === 'ArrowDown'/);
});

test('remote console confirmation dialog is centered within the viewport', () => {
  const dialogStyle = consoleHtml.match(/dialog \{([^}]*)\}/)[1];
  assert.match(dialogStyle, /position:\s*fixed/);
  assert.match(dialogStyle, /inset:\s*0/);
  assert.match(dialogStyle, /margin:\s*auto/);
  assert.match(dialogStyle, /max-height:\s*calc\(100vh - 24px\)/);
});

test('remote console refresh controls use a padded, rounded refresh SVG', () => {
  const refreshButton = consoleHtml.match(/<button id="refresh-btn"[\s\S]*?<\/button>/)[0];
  const resetButton = consoleHtml.match(/<button id="reset-btn"[\s\S]*?<\/button>/)[0];
  for (const button of [refreshButton, resetButton]) {
    assert.match(button, /viewBox="0 0 24 24"/);
    assert.match(button, /stroke-linecap="round"/);
    assert.match(button, /stroke-linejoin="round"/);
    assert.match(button, /M20 11a8\.1 8\.1 0 0 0-15\.5-2M4 4v5h5/);
  }
});

test('remote console shows operation progress and records only safe communication metadata', () => {
  assert.match(consoleHtml, /id="operation-overlay"/);
  assert.match(consoleHtml, /id="comm-log-connect"/);
  assert.match(consoleHtml, /id="comm-log-list"/);
  assert.match(consoleScript, /function recordCommunication\(action, status, message, result\)/);
  assert.match(consoleScript, /function call\(action, extra, options\)/);
  assert.match(consoleScript, /recordCommunication\(action, success \? 'ok' : 'error'/);
  assert.match(consoleScript, /silent: !full/);
  assert.doesNotMatch(consoleScript, /recordCommunication\([^)]*(?:conn\.key|extra|body|token)/);
});

test('remote console supports remaining settings through the restricted JSONP transport', () => {
  assert.match(consoleScript, /def\.type === 'emailList'/);
  assert.match(consoleScript, /def\.type === 'intList'/);
  assert.match(consoleScript, /def\.type === 'patternList'/);
  assert.match(consoleScript, /設定済み（値は非表示）/);
  assert.match(consoleHtml, /<meta name="referrer" content="no-referrer">/);
  assert.match(consoleHtml, /script-src 'unsafe-inline' https:\/\/script\.google\.com https:\/\/script\.googleusercontent\.com/);
  assert.match(consoleHtml, /id="frame-warning"/);
  assert.match(consoleScript, /window\.self !== window\.top/);
  assert.match(consoleScript, /script\.onload = function \(\)/);
  assert.match(consoleScript, /JSONP応答がありません/);
  assert.match(consoleScript, /script\.onerror = function \(\)/);
  assert.match(consoleScript, /DNS・ネットワーク・CSPまたはデプロイを確認/);
  assert.match(consoleScript, /function createPatternListEditor\(def, current, sourceInput\)/);
  assert.match(consoleScript, /function createDoorDurationEditor\(def, current, sourceInput\)/);
  assert.match(consoleScript, /各時間を'.*秒で入力してください/);
  assert.match(consoleScript, /教室PCとの最終同期は/);
  assert.doesNotMatch(consoleScript, /JSON配列として入力してください/);
  assert.match(consoleHtml, /<link rel="icon" href="data:,">/);
});

test('online issuance sends a no-referrer JSONP request and clears the token after generating the JSON', async () => {
  const key = `rsk_${'a'.repeat(64)}`;
  const harness = createHarness();
  harness.getElementById('issue-url').value = 'https://script.google.com/macros/s/deployment/exec';
  harness.getElementById('sync-token').value = 'admin-sync-token-value';
  harness.getElementById('issue-label').value = 'Test User';

  harness.getElementById('issue-btn').handlers.click();
  assert.equal(harness.scripts.length, 1);
  const script = harness.scripts[0];
  const requestUrl = new URL(script.src);
  assert.equal(requestUrl.origin, 'https://script.google.com');
  assert.equal(requestUrl.pathname, '/macros/s/deployment/exec');
  assert.equal(script.referrerPolicy, 'no-referrer');
  const request = JSON.parse(requestUrl.searchParams.get('body'));
  assert.match(requestUrl.searchParams.get('_'), /^\d+_1$/);
  assert.deepEqual(JSON.parse(JSON.stringify(request)), {
    action: 'issueRemoteOperatorKey',
    token: 'admin-sync-token-value',
    label: 'Test User'
  });
  const callback = requestUrl.searchParams.get('callback');
  harness.window[callback]({
    success: true,
    connection: { key, label: 'Test User' }
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(harness.scripts.length, 0);
  assert.equal(harness.getElementById('sync-token').value, '');
  assert.deepEqual(JSON.parse(harness.getElementById('issued-json-output').value), {
    gasUrl: 'https://script.google.com/macros/s/deployment/exec',
    key,
    label: 'Test User'
  });
  assert.equal(harness.getElementById('issued-output-area').classList.contains('visible'), true);
  const activity = harness.getElementById('activity-list').children
    .flatMap((row) => row.children.map((cell) => cell.textContent)).join(' ');
  assert.match(activity, /ISSUE_KEY/);
  assert.match(activity, /発行リクエストを送信/);
  assert.doesNotMatch(activity, /admin-sync-token-value|Test User|rsk_/);
});

test('online issuance surfaces GAS authorization failures returned through JSONP', async () => {
  const harness = createHarness();
  harness.getElementById('issue-url').value = 'https://script.google.com/macros/s/deployment/exec';
  harness.getElementById('sync-token').value = 'admin-sync-token-value';
  harness.getElementById('issue-label').value = 'Test User';

  harness.getElementById('issue-btn').handlers.click();
  const callback = new URL(harness.scripts[0].src).searchParams.get('callback');
  harness.window[callback]({ success: false, message: '同期トークンが一致しません' });
  await new Promise((resolve) => setImmediate(resolve));

  assert.match(harness.getElementById('issue-status').textContent, /同期トークンが一致しません/);
  assert.equal(harness.getElementById('sync-token').value, '');
});

test('GAS protects the online key-issuance action with normal sync-token authorization', () => {
  assert.match(gas, /case 'issueRemoteOperatorKey': return issueRemoteOperatorKeyApi\(params\);/);
  assert.match(gas, /result = _authorizeRequest\(action, params\) \|\| dispatch\(action, params\);/);
  assert.match(gas, /if \(action === 'issueRemoteOperatorKey'\) \{\s*return createJsonResponse\(\{ success: false, message: 'キー発行にはPOSTまたは認証付きJSONPを使用してください。' \}\);/);
  assert.match(gas, /function createJsonpResponse\(callback, data\)/);
  assert.match(gas, /function issueRemoteOperatorKeyApi\(params\) \{[\s\S]*?issueRemoteOperatorKey\(params && params\.label, true\)/);
  assert.doesNotMatch(gas.match(/const RS_OPERATOR_ACTIONS = \[[^\]]+\];/)[0], /issueRemoteOperatorKey/);
});

test('GAS JSONP restricts callbacks and GET actions, and authenticates key issuance', () => {
  const doGet = gas.match(/function doGet\(e\) \{[\s\S]*?\n\}/)[0];
  const calls = [];
  const context = {
    RS_OPERATOR_ACTIONS: ['remoteSettingsSubmit', 'remoteSettingsStatus', 'remoteSettingsCancel'],
    createJsonResponse: (data) => ({ type: 'json', data }),
    createJsonpResponse: (callback, data) => ({ type: 'jsonp', callback, data }),
    _authorizeRequest: (action, params) => {
      calls.push(['authorize', action, params.token]);
      return params.token === 'valid-admin-token' ? null : { success: false, message: 'unauthorized' };
    },
    dispatch: (action, params) => {
      calls.push(['dispatch', action, params.key || '']);
      return { success: true, action };
    }
  };
  new vm.Script(doGet).runInNewContext(context);
  const get = (callback, body) => context.doGet({
    parameter: { callback, body: JSON.stringify(body) }
  });

  assert.equal(get('_callback1', { action: 'remoteSettingsStatus', key: 'teacher-key' }).data.action, 'remoteSettingsStatus');
  assert.deepEqual(get('_callback2', { action: 'issueRemoteOperatorKey', token: 'invalid-token' }).data, {
    success: false,
    message: 'unauthorized'
  });
  assert.equal(get('_callback3', { action: 'issueRemoteOperatorKey', token: 'valid-admin-token' }).data.success, true);
  assert.deepEqual(JSON.parse(JSON.stringify(get('_callback4', { action: 'syncFromLocal', token: 'valid-admin-token' }).data)), {
    success: false,
    message: 'JSONP では許可されていないアクションです。'
  });
  assert.equal(get('x);alert(1)//', { action: 'remoteSettingsStatus' }).type, 'json');
  assert.deepEqual(calls, [
    ['dispatch', 'remoteSettingsStatus', 'teacher-key'],
    ['authorize', 'issueRemoteOperatorKey', 'invalid-token'],
    ['authorize', 'issueRemoteOperatorKey', 'valid-admin-token'],
    ['dispatch', 'issueRemoteOperatorKey', '']
  ]);
});

test('GAS remote status includes the settings timestamp without reading an undefined remote variable', () => {
  const currentSettings = gas.match(/function _rsCurrentSettings\(remoteSettings\) \{[\s\S]*?\n\}/)[0];
  const status = gas.match(/function remoteSettingsStatus\(params\) \{[\s\S]*?\n\}/)[0];
  const remoteSettings = {
    success: true,
    settings: { maintenanceMode: false },
    updatedAt: '2026-10-14T00:00:00.000Z'
  };
  const context = {
    getRemoteSettings: () => remoteSettings,
    _rsValidDateOnly: () => false,
    Utilities: { sleep() {}, formatDate() { return ''; } },
    Session: { getScriptTimeZone() { return 'UTC'; } },
    _rsVerifyOperator: () => 'Test Operator',
    RS_SCHEMA: { maintenanceMode: { type: 'bool' } },
    _rsWireFromSetting: (definition, value) => value,
    _rsRequestSheet: () => ({}),
    _rsReadRequests: () => [],
    _rsParse: JSON.parse,
    RS_COL: { json: 1, id: 2, by: 3, note: 4, summary: 5, state: 6, stateLabel: 7, decidedAt: 8, result: 9 },
    _rsLoadPolicy: () => ({ mode: 'approve' }),
    RS_MAX_OUTSTANDING: 20,
    RS_VALID_DAYS: 7
  };
  vm.runInNewContext(`${currentSettings}\n${status}`, context);

  const result = context.remoteSettingsStatus({ key: 'valid-operator-key' });
  assert.equal(result.success, true);
  assert.equal(result.syncedAt, remoteSettings.updatedAt);
  assert.equal(result.current.maintenanceMode, false);
});

test('GAS doPost rejects invalid sync tokens before dispatching key issuance', () => {
  const dispatch = gas.match(/function dispatch\(action, params\) \{[\s\S]*?\n\}/)[0];
  const doPost = gas.match(/function doPost\(e\) \{[\s\S]*?\n\}/)[0];
  const calls = [];
  const context = {
    RS_OPERATOR_ACTIONS: [],
    createJsonResponse: (result) => result,
    _authorizeRequest: (action, params) => {
      calls.push(['authorize', action, params.token]);
      return params.token === 'valid-admin-token' ? null : { success: false, message: 'unauthorized' };
    },
    issueRemoteOperatorKeyApi: (params) => {
      calls.push(['issue', params.label]);
      return { success: true };
    }
  };
  new vm.Script(`${dispatch}\n${doPost}`).runInNewContext(context);
  const post = (token) => context.doPost({
    postData: {
      type: 'text/plain;charset=utf-8',
      contents: JSON.stringify({ action: 'issueRemoteOperatorKey', token, label: 'Test User' })
    },
    parameter: {}
  });

  assert.deepEqual(JSON.parse(JSON.stringify(post('invalid-token'))), {
    success: false,
    message: 'unauthorized'
  });
  assert.deepEqual(JSON.parse(JSON.stringify(post('valid-admin-token'))), { success: true });
  assert.deepEqual(calls, [
    ['authorize', 'issueRemoteOperatorKey', 'invalid-token'],
    ['authorize', 'issueRemoteOperatorKey', 'valid-admin-token'],
    ['issue', 'Test User']
  ]);
});

test('site serves only explicitly allowed nested USB management pages', () => {
  const extensionSet = server.match(/const _SERVABLE_STATIC_EXTS = new Set\([^;]+;/)[0];
  const staticPathCheck = server.match(/function _isServableStaticPath\(p\) \{[\s\S]*?\n\}/)[0];
  const isServable = new vm.Script(`${extensionSet}\n${staticPathCheck}\n_isServableStaticPath`)
    .runInNewContext({ path });

  assert.equal(isServable('/usb/make-key.html'), true);
  assert.equal(isServable('/usb/manage-keys.html'), true);
  assert.equal(isServable('/usb/remote-settings.html'), false);
  assert.equal(isServable('/usb/remote-settings-key.json'), false);
});

test('USBキー管理ページは接続トークンを保存せず、キー情報を安全に管理する', () => {
  const scripts = Array.from(manageKeysHtml.matchAll(/<script>([\s\S]*?)<\/script>/g));
  assert.equal(scripts.length, 1);
  assert.doesNotThrow(() => new vm.Script(scripts[0][1]));
  assert.match(manageKeysHtml, /id="sync-token" type="password"/);
  assert.match(manageKeysHtml, /id="revoke-all-button"/);
  assert.match(scripts[0][1], /listRemoteOperatorKeys/);
  assert.match(scripts[0][1], /revokeRemoteOperatorKey/);
  assert.match(scripts[0][1], /revokeAllRemoteOperatorKeys/);
  assert.doesNotMatch(scripts[0][1], /localStorage|sessionStorage/);
  assert.match(manageKeysHtml, /name="referrer" content="no-referrer"/);
  assert.match(manageKeysHtml, /発行日時/);
  assert.match(manageKeysHtml, /キー本体や照合用ハッシュは表示しません/);
});

test('GASキー管理JSONPは管理者トークンを検証し、管理アクションだけを許可する', () => {
  const doGet = gas.match(/function doGet\(e\) \{[\s\S]*?\n\}/)[0];
  const actions = [
    'listRemoteOperatorKeys',
    'revokeRemoteOperatorKey',
    'revokeAllRemoteOperatorKeys'
  ];
  const calls = [];
  const context = {
    RS_OPERATOR_ACTIONS: [],
    createJsonResponse: data => ({ type: 'json', data }),
    createJsonpResponse: (callback, data) => ({ type: 'jsonp', callback, data }),
    _authorizeRequest: (action, params) => params.token === 'admin-token'
      ? null
      : { success: false, message: 'unauthorized' },
    dispatch: action => {
      calls.push(action);
      return { success: true, action };
    }
  };
  new vm.Script(doGet).runInNewContext(context);
  for (const action of actions) {
    const invoke = token => context.doGet({
      parameter: {
        callback: 'callback1',
        body: JSON.stringify({ action, token })
      }
    });
    assert.deepEqual(invoke('invalid').data, { success: false, message: 'unauthorized' });
    assert.deepEqual(invoke('admin-token').data, { success: true, action });
  }
  assert.deepEqual(calls, actions);
});
