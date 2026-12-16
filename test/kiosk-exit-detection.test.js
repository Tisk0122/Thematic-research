'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const exitScript = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'exit-kiosk.sh'), 'utf8');
const startScript = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'start.sh'), 'utf8');
const kioskAutostartScript = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'kiosk-autostart.sh'), 'utf8');
const stopScript = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'stop.sh'), 'utf8');
const boardWatchScript = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'board-watch.sh'), 'utf8');

test('キオスク終了用のブラウザ検出は URL 引数を見て判定し、端末や過剰な部分一致を避ける', () => {
  assert.match(exitScript, /grep -Fq -- "\$target_url"/);
  assert.match(exitScript, /pgrep -x -- "\$browser"/);
  assert.doesNotMatch(exitScript, /pgrep -af -- "chromium\|chromium-browser\|google-chrome/);
  assert.doesNotMatch(exitScript, /app=http:\/\/localhost:\$\{PORT\}\//);
  assert.match(startScript, /pgrep -x -- "\$_browser"/);
  assert.match(startScript, /grep -Fq -- "\$\{URL\}"/);
  assert.match(kioskAutostartScript, /pgrep -x -- "\$_browser"/);
  assert.doesNotMatch(kioskAutostartScript, /pgrep -af -- "chromium\|chromium-browser\|google-chrome/);
  assert.match(stopScript, /grep -Eq -- "http:\/\/\(localhost\|127\\\\\.0\\\\\.0\\\\\.1\):\$\{PORT\}\/"/);
  assert.match(stopScript, /pgrep -u "\$\(id -u\)" -x -- "\$_browser"/);
  assert.match(stopScript, /if \[ "\$_wmctrl_available" -eq 0 \]; then[\s\S]*?grep -Eq/);
  assert.match(stopScript, /touch "\$\{PROJECT_DIR\}\/logs\/kiosk-exit-requested\.flag"/);
  assert.match(kioskAutostartScript, /停止要求を確認したため、キオスク画面を起動しません/);
  assert.match(boardWatchScript, /if ! curl -fsS --max-time 1 "http:\/\/localhost:\$\{PORT\}\/"/);
  assert.match(boardWatchScript, /サーバーの応答が確認できませんでした[\s\S]*ボード画面は起動しません/);
});

test('手動起動でも既存のアプリ制限を有効にし、復旧用ターミナルは維持する', () => {
  const appGuard = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'app-guard.sh'), 'utf8');
  assert.match(startScript, /APP_GUARD_ONCE=1 bash "\$\{PROJECT_DIR\}\/scripts\/app-guard\.sh" 0/);
  assert.doesNotMatch(startScript, /app-guard\.sh.*KIOSK_BROWSER_PID/);
  assert.match(appGuard, /case " \$KILL_NAMES " in/);
  assert.match(appGuard, /\*\*" \$comm "\*\*|KILL_NAMES/);
  assert.match(appGuard, /\[ "\$owner" = "\$MY_UID" \] \|\| continue/);
  assert.match(appGuard, /gnome-terminal\.\*/);
  assert.match(appGuard, /TERMINAL_RE=/);
  assert.match(appGuard, /pkill -u "\$MY_UID" -x "\$k"/);
  assert.match(stopScript, /wmctrl -lx/);
  assert.match(stopScript, /\*DeviceLendingKiosk\*\|\*DeviceLendingBoard\*/);
  assert.match(appGuard, /xdotool getwindowpid "\$active_hex"[\s\S]*?\[\[ "\$active_comm" =~ \^\(chromium\|chrome\|google-chrome\) \]\] && return 0/);
  assert.match(appGuard, /xprop -id "\$active_hex" WM_CLASS[\s\S]*?grep -Fqi -- 'DeviceLendingBoard'[\s\S]*?return 0/);
});
