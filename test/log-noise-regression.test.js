'use strict';

// 警告ログの間引きと、扉の開閉・解錠が監査ログに残ることを確認する。
// 実際のログ出力先には触れず、server.js / ジョブ内の関数定義だけを評価する。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const remoteSettingsJob = fs.readFileSync(path.join(root, 'local-db', 'remote_settings_job.js'), 'utf8');
const syncJob = fs.readFileSync(path.join(root, 'local-db', 'sync.js'), 'utf8');

function loadThrottle(source, mapName, functionName, closingIndent = '') {
  const mapDecl = new RegExp(`const ${mapName} = new Map\\(\\);`).exec(source);
  const fnDecl = new RegExp(`function ${functionName}\\([\\s\\S]*?\\n${closingIndent}\\}`).exec(source);
  assert.ok(mapDecl && fnDecl, `${mapName} と ${functionName} の定義が見つからない`);
  const messages = [];
  let now = 0;
  const context = {
    Date: { now: () => now },
    Map,
    logger: { warn: message => messages.push(message) },
    slog: (...args) => messages.push(args.join(' '))
  };
  vm.createContext(context);
  vm.runInContext(`${mapDecl[0]}\n${fnDecl[0]}`, context);
  return {
    messages,
    setNow: value => { now = value; },
    run: (...args) => vm.runInContext(`${functionName}(${args.map(a => JSON.stringify(a)).join(', ')})`, context)
  };
}

test('server.js の警告は同一キーを間引き、抑制件数を次回に添える', () => {
  const throttle = loadThrottle(server, '_logThrottleState', 'slogThrottled');

  throttle.run('WARN', 'arduino-port-not-found', 'Arduinoポートが見つかりません', 1000);
  throttle.run('WARN', 'arduino-port-not-found', 'Arduinoポートが見つかりません', 1000);
  throttle.run('WARN', 'arduino-port-not-found', 'Arduinoポートが見つかりません', 1000);
  assert.equal(throttle.messages.length, 1);

  throttle.setNow(1001);
  throttle.run('WARN', 'arduino-port-not-found', 'Arduinoポートが見つかりません', 1000);
  assert.equal(throttle.messages.length, 2);
  assert.match(throttle.messages[1], /同種のログを2件抑制しました/);
});

test('別のキーの警告は抑制しない', () => {
  const throttle = loadThrottle(server, '_logThrottleState', 'slogThrottled');

  throttle.run('WARN', 'gas-delay', 'GAS応答が遅延しました', 1000);
  throttle.run('WARN', 'door-status-refresh-failed', '扉状態の取得に失敗しました', 1000);
  assert.equal(throttle.messages.length, 2);
});

test('扉の開閉は状態が変わったときだけ監査ログへ記録する', () => {
  const changeAt = server.indexOf("'door_change'");
  assert.ok(changeAt > 0, '扉センサー処理が見つからない');
  const sensorBlock = server.slice(changeAt - 1200, changeAt + 200);
  assert.match(sensorBlock, /_doorCache\[deviceId\] !== state/);
  assert.match(sensorBlock, /_doorEvents\.observe\(deviceId, state/);
});

test('解錠成功時は扉解錠として監査ログに残し、直後の開放を手動解錠と誤認しない', () => {
  const unlockAt = server.indexOf("'扉解錠'");
  assert.ok(unlockAt > 0, '扉解錠の監査ログが無い');
  const around = server.slice(unlockAt - 800, unlockAt + 400);
  assert.match(around, /_doorHealth\.expectOpen\(deviceId\)/);
  assert.match(around, /_doorEvents\.expectUnlock\(deviceId\)/);
  assert.match(around, /isAdmin \? '管理画面' : '貸出・返却'/);
});

test('remote-settings の頻発警告は固定キーで間引く', () => {
  const throttle = loadThrottle(remoteSettingsJob, 'warnState', 'warnThrottled', '  ');
  throttle.run('remote-snapshot-failed', 'スナップショット失敗', 1000);
  throttle.run('remote-snapshot-failed', 'スナップショット失敗', 1000);
  assert.equal(throttle.messages.length, 1);
  throttle.setNow(1001);
  throttle.run('remote-snapshot-failed', 'スナップショット失敗', 1000);
  assert.match(throttle.messages[1], /同種の警告を1件抑制しました/);

  for (const key of [
    'remote-snapshot-failed',
    'remote-audit-failed',
    'remote-auto-apply-failed',
    'remote-invalid-request',
    'remote-skipped-request',
    'remote-notify-failed',
    'remote-force-rerun-failed'
  ]) {
    assert.match(remoteSettingsJob, new RegExp(`warnThrottled\\('${key}'`), `${key} が間引き対象になっていない`);
  }
});

test('同期中のリモート設定警告も固定キーで間引く', () => {
  const throttle = loadThrottle(syncJob, 'rsWarnState', 'warnThrottled', '  ');
  throttle.run('sync-rs-payload', 'リモート設定の取得に失敗', 1000);
  throttle.run('sync-rs-payload', 'リモート設定の取得に失敗', 1000);
  assert.equal(throttle.messages.length, 1);

  assert.match(syncJob, /warnThrottled\('sync-rs-payload'/);
  assert.match(syncJob, /warnThrottled\('sync-rs-response'/);
});
