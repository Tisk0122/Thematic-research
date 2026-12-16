'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const boardHtml = fs.readFileSync(path.join(root, 'board.html'), 'utf8');
const adminHtml = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');
const adminJs = fs.readFileSync(path.join(root, 'js', 'admin.js'), 'utf8');
const adminStartup = fs.readFileSync(path.join(root, 'js', 'admin-startup.js'), 'utf8');
const cspBindings = fs.readFileSync(path.join(root, 'js', 'csp-bindings.js'), 'utf8');
const adminBaseCss = fs.readFileSync(path.join(root, 'css', 'admin-base.css'), 'utf8');
const adminLoginCss = fs.readFileSync(path.join(root, 'css', 'admin-login.css'), 'utf8');
const boardCss = fs.readFileSync(path.join(root, 'css', 'board.css'), 'utf8');
const kioskHtml = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const kioskJs = fs.readFileSync(path.join(root, 'js', 'ui.js'), 'utf8');
const serverJs = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const guide = fs.readFileSync(path.join(root, 'GUIDE.md'), 'utf8');

test('貸出状況ボードから拡張ディスプレイ内で管理画面へ移動できる', () => {
  assert.match(boardHtml, /class="board-admin-link" href="admin\.html"/);
  const boardAdminLink = boardHtml.match(/<a class="board-admin-link"[\s\S]*?<\/a>/);
  assert.ok(boardAdminLink);
  assert.doesNotMatch(boardAdminLink[0], /<svg/);
  assert.match(boardCss, /@media \(min-width: 1101px\) and \(max-width: 1500px\)/);
  assert.match(boardCss, /\.board-admin-link \{ min-height: 42px/);
  assert.match(boardHtml, />管理画面<\/span>/);
  // 管理画面から戻る先は常に貸出状況ボード（キオスク画面ではない）。
  assert.match(adminHtml, /class="icon-btn topbar-board-return"[\s\S]*?貸出状況ボードへ戻る/);
  assert.doesNotMatch(adminHtml, /topbar-logout|data-csp-click-id="static-44"/);
  assert.doesNotMatch(cspBindings, /id: "static-44"/);
  assert.doesNotMatch(adminHtml, /キオスク画面へ戻る/);
  assert.doesNotMatch(adminStartup, /index\.html/);
  assert.match(adminHtml, /<body data-page="admin" data-auth-state="checking">/);
  assert.match(adminLoginCss, /body\[data-auth-state="checking"\] \.shell,[\s\S]*?visibility:\s*hidden;/);
  assert.match(adminJs, /async function showLoginScreen\(\) \{\s*document\.body\.dataset\.authState = 'login';/);
  assert.match(adminJs, /function hideLoginScreen\(\) \{\s*document\.getElementById\('login-screen'\)\.classList\.remove\('is-open'\);\s*document\.body\.dataset\.authState = 'authenticated';/);
  assert.doesNotMatch(adminJs, /exitFullscreenButton\.style\.display = 'none'/);
  assert.match(adminHtml, /id="btn-exit-fullscreen"[\s\S]*?<span>全画面終了<\/span>/);
  const loginScreen = adminHtml.split('<!-- ============ ログイン画面 ============ -->')[1]
    .split('<!-- ============ 共通確認ダイアログ ============ -->')[0];
  assert.match(loginScreen, /class="login-board-return"[\s\S]*?貸出状況ボードへ戻る/);
  assert.doesNotMatch(loginScreen, /全画面を終了|exitAdministratorFullscreen/);
  assert.match(adminStartup, /function returnToBoardFromLogin\(\) \{\s*location\.href = 'board\.html';\s*\}/);
  assert.match(adminHtml, /id="btn-exit-fullscreen" data-csp-click-id="static-43"/);
  assert.match(cspBindings, /id: "static-43", event: "click", handler: function\(event\) \{ exitAdministratorFullscreen\(\) \}/);
  assert.match(adminBaseCss, /\.topbar-exit-fullscreen\s*\{/);
  assert.match(adminLoginCss, /\.login-board-return\s*\{/);
  const exitStart = serverJs.indexOf("if (method === 'POST' && url.pathname === '/api/kiosk/exit')");
  const exitEnd = serverJs.indexOf("if (method === 'POST' && url.pathname === '/api/change-admin-password')", exitStart);
  assert.ok(exitStart !== -1 && exitEnd > exitStart);
  assert.match(serverJs.slice(exitStart, exitEnd), /if \(!verifySession\(req\)\)/);
  assert.match(adminStartup, /function returnToBoardFromAdmin\(\) \{[\s\S]*?logoutAdmin\(\{ redirectTo: 'board\.html' \}\);/);
  assert.match(cspBindings, /id: "static-45", event: "click", handler: function\(event\) \{ returnToBoardFromAdmin\(\) \}/);
  assert.match(adminJs, /document\.addEventListener\('keydown'/);
  assert.match(adminJs, /if \(\/\^\[0-9\]\$\/\.test\(e\.key\)\)/);
});

test('キオスク画面からの隠しタップ管理者ログイン経路を使える', () => {
  assert.doesNotMatch(kioskHtml, /showAdminPasswordDialog|管理者の方はこちら/);
  assert.match(kioskJs, /initAdminTrigger\(|\/api\/admin-trigger|reportAdminTap/);
  assert.match(serverJs, /\/api\/admin-trigger|ADMIN_DEVICE_SEQUENCE|admin_trigger_(?:failed|locked|matched)/);
});

test('管理画面の案内は貸出状況ボードからの利用を説明する', () => {
  assert.match(guide, /拡張ディスプレイの「貸出状況ボード」右上にある\*\*管理画面\*\*/);
  assert.match(guide, /貸出状況ボードへ戻る/);
});
