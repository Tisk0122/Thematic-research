'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const commonSource = fs.readFileSync(path.join(root, 'js', 'admin-ui-common.js'), 'utf8');

function extractFunction(name) {
  const match = new RegExp('^(?:async\\s+)?function\\s+' + name + '\\s*\\(', 'm').exec(commonSource);
  assert.ok(match, `${name} が js/admin-ui-common.js に見つかりません`);
  const lines = commonSource.slice(match.index).split('\n');
  const extracted = [];
  for (const line of lines) {
    extracted.push(line);
    if (line === '}') break;
  }
  return extracted.join('\n');
}

function makeButton() {
  const classes = new Set();
  return {
    disabled: false,
    innerHTML: '<svg aria-hidden="true"></svg>更新',
    dataset: {},
    classList: {
      add: name => classes.add(name),
      remove: name => classes.delete(name),
      contains: name => classes.has(name),
    },
  };
}

function createLoadingContext() {
  const context = {};
  vm.createContext(context);
  vm.runInContext([
    extractFunction('setBtnLoading'),
    extractFunction('resetBtn'),
    extractFunction('runWithBtnLoading'),
  ].join('\n\n'), context);
  return context;
}

function deferred() {
  let resolve;
  const promise = new Promise(res => { resolve = res; });
  return { promise, resolve };
}

test('更新中はラベルとボタン内容を保ったままスピナー状態になり、完了後に戻る', async () => {
  const context = createLoadingContext();
  const button = makeButton();
  const originalHtml = button.innerHTML;
  const task = deferred();

  const pending = context.runWithBtnLoading(button, () => task.promise);
  assert.equal(button.classList.contains('btn-loading'), true);
  assert.equal(button.disabled, true);
  assert.equal(button.innerHTML, originalHtml);

  task.resolve('done');
  assert.equal(await pending, 'done');
  assert.equal(button.classList.contains('btn-loading'), false);
  assert.equal(button.disabled, false);
  assert.equal(button.innerHTML, originalHtml);
});

test('更新処理が失敗してもスピナーとdisabled状態を必ず解除する', async () => {
  const context = createLoadingContext();
  const button = makeButton();

  await assert.rejects(
    context.runWithBtnLoading(button, async () => { throw new Error('request failed'); }),
    /request failed/
  );
  assert.equal(button.classList.contains('btn-loading'), false);
  assert.equal(button.disabled, false);
});

test('主要な一覧更新ボタンは共通の寸法非変更ローディングを使う', () => {
  const bindings = fs.readFileSync(path.join(root, 'js', 'csp-bindings.js'), 'utf8');
  for (const id of ['static-61', 'static-71', 'static-73', 'static-80', 'static-88', 'static-92', 'static-96', 'static-125']) {
    const binding = new RegExp(`\\{ id: "${id}", event: "click", handler: ([^\\n]+)`).exec(bindings);
    assert.ok(binding, `${id} のクリック処理が存在すること`);
    assert.match(binding[1], /runWithBtnLoading/);
  }

  const styles = fs.readFileSync(path.join(root, 'css', 'admin-components.css'), 'utf8');
  const loadingRule = /\.btn-loading::after\s*\{([^}]+)\}/.exec(styles);
  assert.ok(loadingRule);
  assert.match(loadingRule[1], /position:\s*absolute/);

  const loginStyles = fs.readFileSync(path.join(root, 'css', 'admin-login.css'), 'utf8');
  assert.match(loginStyles, /\.auth-pending-spinner\s*\{[^}]*animation:/s);
  const adminHtml = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');
  assert.match(adminHtml, /id="admin-auth-pending"[\s\S]*?class="auth-pending-spinner" aria-hidden="true"/);
});
