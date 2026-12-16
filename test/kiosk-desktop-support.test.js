'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), 'utf8');
const installer = read('scripts/install.sh');
const desktopSetup = read('scripts/apply-desktop-lockdown.sh');
const kioskStartup = read('scripts/kiosk-autostart.sh');
const manualStartup = read('scripts/start.sh');

test('desktop setup leaves panels and recovery shortcuts intact', () => {
  assert.match(desktopSetup, /\*Cinnamon\*|\*cinnamon\*/);
  assert.doesNotMatch(desktopSetup, /gsettings set org\.cinnamon enabled-applets "\[\]"/);
  assert.doesNotMatch(desktopSetup, /disable-command-line true|DontVTSwitch/);
  assert.match(desktopSetup, /gsettings reset org\.cinnamon enabled-applets/);
  assert.match(desktopSetup, /case "\$\{_VALUE\}" in "\[\]"|"@as \[\]"/);
});

test('installer provides Xfce exit shortcut and never installs VT lockdown', () => {
  assert.match(installer, /XFCE\*.*Xfce\*.*xfce\*/s);
  assert.match(installer, /xfconf-query -c xfce4-keyboard-shortcuts/);
  assert.match(installer, /sudo rm -f \/etc\/X11\/xorg\.conf\.d\/50-kiosk-no-vtswitch\.conf/);
  assert.doesNotMatch(installer, /cp '\$\{TPL_DIR\}\/50-kiosk-no-vtswitch\.conf'/);
});

test('kiosk startup does not repeatedly close desktop applications', () => {
  assert.match(kioskStartup, /復旧手段として常に利用できる状態/);
  assert.doesNotMatch(kioskStartup, /pkill -x nemo/);
});

test('手動起動と自動起動でDPMS用の表示セッション環境を登録する', () => {
  for (const script of [kioskStartup, manualStartup]) {
    assert.match(script, /systemctl --user import-environment "\$\{DISPLAY_ENV_VARS\[@\]\}"/);
    assert.match(script, /DISPLAY XAUTHORITY XDG_SESSION_TYPE/);
  }
});

test('app guard excludes terminal and recovery shells from forced closure', () => {
  const appGuard = read('scripts/app-guard.sh');
  assert.match(appGuard, /TERMINAL_RE/);
  assert.match(appGuard, /xfce4-terminal|gnome-terminal|xterm/);
  assert.doesNotMatch(appGuard, /KILL_NAMES='.*xterm.*gnome-terminal.*xfce4-terminal/s);
});
