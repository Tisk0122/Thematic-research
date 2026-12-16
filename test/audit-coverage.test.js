'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const doorEvents = fs.readFileSync(path.join(root, 'lib', 'door-events.js'), 'utf8');

test('貸出・返却・認証・設定・バックアップ・録画の操作が監査ログに残る', () => {
  for (const pattern of [
    /_auditLocalAction\(action, params, result/,
    /case 'checkoutPrepare':/,
    /case 'checkoutCommit':/,
    /case 'returnVerify':/,
    /case 'returnComplete':/,
    /_audit\('ログイン'/,
    /_audit\('ログイン失敗'/,
    /_audit\('ログアウト'/,
    /_audit\('パスワード変更'/,
    /_audit\('設定変更'/,
    /_audit\('テストモード開始'/,
    /_audit\('テストモード終了'/,
    /_audit\(\s*'テストシナリオ'/,
    /_audit\('バックアップ'/,
    /_audit\('バックアップ復元'/,
    /_audit\('録画削除'/,
    /_audit\('操作ログ削除'/
  ]) {
    assert.match(server, pattern);
  }
});

test('扉の解錠・開放・開放時間・拒否を監査ログに残す', () => {
  assert.match(server, /_audit\(\s*'扉解錠'/);
  assert.match(server, /_audit\('解錠拒否'/);
  assert.match(server, /_audit\('解錠失敗'/);
  assert.match(server, /_doorEvents\.observe\(/);
  assert.match(server, /_doorEvents\.expectUnlock\(/);
  assert.match(doorEvents, /'物理解錠'/);
  assert.match(doorEvents, /解錠指示なし/);
});

test('テストモード中でも物理扉・認証・設定変更は強制的に証跡へ残す', () => {
  assert.match(server, /options\.force !== true && isTestModeEnabled\(\)/);
  assert.match(server, /const _doorEvents = createDoorEventRecorder\(\{\s*audit: \(action, detail, target\) => _audit\(action, detail, target, \{ force: true \}\)/);
  assert.match(server, /_audit\('設定変更'[\s\S]{0,200}\{ force: true \}/);
});

test('キオスクの貸出・返却は二重記録せず、管理画面の独自記録と重ならない', () => {
  assert.match(server, /CLIENT_AUDITED_ADMIN_ACTIONS/);
  assert.match(server, /sessionVerified && CLIENT_AUDITED_ADMIN_ACTIONS\.has\(action\)/);
});
