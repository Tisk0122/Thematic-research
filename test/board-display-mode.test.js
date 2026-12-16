'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const watcher = require('node:fs').readFileSync(path.join(root, 'scripts', 'board-watch.sh'), 'utf8');
const bash = process.platform === 'win32'
  ? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe')
  : 'bash';
const bashAvailable = spawnSync(bash, ['--version'], { stdio: 'ignore' }).status === 0;

function runBash(body, input = '') {
  return execFileSync(bash, ['-c', `source scripts/lib-display-mode.sh\n${body}`], {
    cwd: root,
    encoding: 'utf8',
    input
  });
}

function runKioskBash(body) {
  return execFileSync(bash, ['-c', `source scripts/lib-kiosk-browser-args.sh\n${body}`], {
    cwd: root,
    encoding: 'utf8'
  });
}

function xrandrMock(outputs) {
  return `
XRANDR_CALLS=()
xrandr() {
  if [ "$1" = --query ]; then
    cat <<'XRANDR_OUTPUT'
${outputs}
XRANDR_OUTPUT
  else
    XRANDR_CALLS+=("$*")
  fi
}
`;
}

test('ボード状態APIの正常応答を確認し、壊れた応答を拒否する', { skip: !bashAvailable }, () => {
  assert.equal(runBash('validate_board_status', '{"ok":true,"settings":{}}'), 'available');
  assert.equal(runBash('validate_board_status', '{"ok":true,"settings":{"boardEnabled":false}}'), 'available');
  assert.throws(() => runBash('validate_board_status', '{"ok":false}'));
});

test('現在のメイン解像度が両画面で使える場合は解像度を保って複製する', { skip: !bashAvailable }, () => {
  const outputs = `Screen 0: minimum 8 x 8, current 3840 x 1080, maximum 32767 x 32767
HDMI-1 connected primary 1920x1080-1920+0 (normal left inverted right x axis y axis)
   1920x1080 60.00*+ 50.00
   1280x720 60.00
HDMI-2 connected (normal left inverted right x axis y axis)
   1920x1080 60.00+
   1280x720 60.00`;
  const output = runBash(`${xrandrMock(outputs)}
mirror_outputs HDMI-1 HDMI-2 1920x1080-1920+0
printf '%s\\n' "\${XRANDR_CALLS[@]}"`);
  assert.equal(output.trim(), '--output HDMI-1 --mode 1920x1080 --primary --output HDMI-2 --mode 1920x1080 --same-as HDMI-1');
});

test('接続済みでまだ有効化されていないサブ画面も検出する', { skip: !bashAvailable }, () => {
  const outputs = `Screen 0: minimum 8 x 8, current 1920 x 1080, maximum 32767 x 32767
HDMI-1 connected primary 1920x1080+0+0 (normal left inverted right x axis y axis)
HDMI-2 connected (normal left inverted right x axis y axis)
   1920x1080 60.00+
DP-1 disconnected (normal left inverted right x axis y axis)`;
  const output = runBash(`${xrandrMock(outputs)}
detected="$(list_display_outputs)"
printf '%s\\n' "$detected"
printf 'main=%s\\n' "$(pick_main_output "$detected")"
printf 'sub=%s\\n' "$(pick_sub_output "$detected" HDMI-1 | cut -f1)"`);
  assert.match(output, /HDMI-2\t0\t\n/);
  assert.match(output, /main=HDMI-1/);
  assert.match(output, /sub=HDMI-2/);
  assert.doesNotMatch(output, /DP-1/);
});

test('複数の接続出力では有効化済みサブ画面を優先する', { skip: !bashAvailable }, () => {
  const outputs = `DP-1\t0\t
HDMI-1\t1\t1920x1080+0+0
HDMI-2\t0\t1920x1080+1920+0`;
  const output = runBash(`pick_sub_output $'${outputs}' DP-1`);
  assert.equal(output, 'HDMI-1\t1\t1920x1080+0+0');
});

test('外部ディスプレイがprimaryでも、ノートPCの内蔵画面をメイン画面に選ぶ', { skip: !bashAvailable }, () => {
  const outputs = `Screen 0: minimum 8 x 8, current 4480 x 1440, maximum 32767 x 32767
HDMI-1 connected primary 2560x1440+0+0 (normal left inverted right x axis y axis)
eDP-1 connected 1920x1080+2560+0 (normal left inverted right x axis y axis)
   1920x1080 60.00*+`;
  const output = runBash(`${xrandrMock(outputs)}
detected="$(list_display_outputs)"
printf 'main=%s\\n' "$(pick_main_output "$detected")"
printf 'geom=%s\\n' "$(get_output_geometry "$detected" eDP-1)"`);
  assert.match(output, /main=eDP-1/);
  assert.match(output, /geom=1920x1080\+2560\+0/);
});

test('キオスク起動は --kiosk で内蔵画面の座標をChromiumへ渡す', { skip: !bashAvailable }, () => {
  const outputs = `Screen 0: minimum 8 x 8, current 4480 x 1440, maximum 32767 x 32767
HDMI-1 connected primary 2560x1440+0+0 (normal left inverted right x axis y axis)
eDP-1 connected 1920x1080+2560+0 (normal left inverted right x axis y axis)
   1920x1080 60.00*+`;
  const output = runKioskBash(`${xrandrMock(outputs)}
nohup() { "$@" & }
fake_browser() { printf 'BROWSER|%s\\n' "$*"; }
xdotool() { printf '0x1234\\n'; }
wmctrl() { printf 'WMCTRL|%s\\n' "$*"; }
kiosk_launch_browser_on_main fake_browser http://localhost:3000/ DeviceLendingKiosk
wait "$KIOSK_BROWSER_PID"`);
assert.match(output, /BROWSER\|.*--kiosk/);
assert.doesNotMatch(output, /--start-fullscreen/);
assert.match(output, /BROWSER\|.*--class=DeviceLendingKiosk.*--window-position=2560,0.*--window-size=1920,1080.*--app=http:\/\/localhost:3000\//);
  assert.match(output, /WMCTRL\|-i -r 0x1234 -e 0,2560,0,1920,1080/);
  assert.match(output, /WMCTRL\|-i -r 0x1234 -b add,fullscreen/);
  assert.match(output, /メイン画面（eDP-1/);
});

test('同じ解像度がない場合は最大の共通解像度で複製する', { skip: !bashAvailable }, () => {
  const outputs = `Screen 0: minimum 8 x 8, current 4480 x 1440, maximum 32767 x 32767
HDMI-1 connected primary 2560x1440+0+0 (normal left inverted right x axis y axis)
   2560x1440 60.00*+
   1920x1080 60.00
   1280x720 60.00
HDMI-2 connected 1920x1080+2560+0 (normal left inverted right x axis y axis)
   1920x1080 60.00*+
   1280x720 60.00`;
  const output = runBash(`${xrandrMock(outputs)}
mirror_outputs HDMI-1 HDMI-2 2560x1440+0+0
printf '%s\\n' "\${XRANDR_CALLS[@]}"`);
  assert.equal(output.trim(), '--output HDMI-1 --mode 1920x1080 --primary --output HDMI-2 --mode 1920x1080 --same-as HDMI-1');
});

test('対応する共通解像度がなければ現在の出力設定を変更しない', { skip: !bashAvailable }, () => {
  const outputs = `Screen 0: minimum 8 x 8, current 3200 x 1080, maximum 32767 x 32767
HDMI-1 connected primary 1920x1080+0+0 (normal left inverted right x axis y axis)
   1920x1080 60.00*+
HDMI-2 connected 1280x720+1920+0 (normal left inverted right x axis y axis)
   1280x720 60.00*+`;
  const result = spawnSync(bash, ['-c', `source scripts/lib-display-mode.sh
${xrandrMock(outputs)}
mirror_outputs HDMI-1 HDMI-2 1920x1080+0+0`], {
    cwd: root,
    encoding: 'utf8'
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /共通する複製解像度がありません/);
});

test('ボード有効時はサブ画面をメイン画面の右へ拡張する', { skip: !bashAvailable }, () => {
  const output = runBash(`${xrandrMock('')}
extend_outputs HDMI-1 HDMI-2
printf '%s\\n' "\${XRANDR_CALLS[@]}"`);
  assert.equal(output.trim(), '--output HDMI-1 --auto --primary --output HDMI-2 --auto --right-of HDMI-1');
});

test('複製から戻すときは記録した解像度とサブ画面の位置を復元する', { skip: !bashAvailable }, () => {
  const outputs = `Screen 0: minimum 8 x 8, current 2560 x 768, maximum 32767 x 32767
HDMI-1 connected primary 1366x768+0+0 (normal left inverted right x axis y axis)
   1366x768 60.00+
HDMI-2 connected 1280x720+1366+0 (normal left inverted right x axis y axis)
   1280x720 60.00+`;
  const output = runBash(`${xrandrMock(outputs)}
extend_outputs HDMI-1 HDMI-2 1366x768 1280x720 1366x0
printf '%s\\n' "\${XRANDR_CALLS[@]}"`);
  assert.equal(output.trim(), '--output HDMI-1 --mode 1366x768 --primary --output HDMI-2 --mode 1280x720 --pos 1366x0');
  assert.equal(runBash('geometry_position 1920x1080-1920+0'), '-1920x0');
});

test('ボード画面は検出したサブ画面の位置・解像度へ移動してから全画面化する', { skip: !bashAvailable }, () => {
  const output = runBash(`
wmctrl() { printf '%s\\n' "$*"; }
place_board_window 0x1234 1280x720+1366+0
`);
  assert.equal(
    output.trim(),
    '-i -r 0x1234 -b remove,fullscreen\n-i -r 0x1234 -e 0,1366,0,1280,720\n-i -r 0x1234 -b add,fullscreen'
  );
});

test('ボード画面の配置は負のデスクトップ座標も扱い、不正な解像度を拒否する', { skip: !bashAvailable }, () => {
  const output = runBash(`
wmctrl() { printf '%s\\n' "$*"; }
place_board_window 0x5678 1920x1080-1920-40
`);
  assert.match(output, /-e 0,-1920,-40,1920,1080/);
  assert.throws(() => runBash(`
wmctrl() { printf '%s\\n' "$*"; }
place_board_window 0x5678 invalid
`));
});

test('wmctrlだけが使える環境でもボードをサブ画面へ配置して全画面化する', { skip: !bashAvailable }, () => {
const output = runBash(`
wmctrl() { printf '%s\\n' "$*"; }
find_window_by_class() { printf '0x9876'; }
find_window_by_class DeviceLendingBoard
place_board_window 0x9876 1280x720+1366+0
`);
assert.match(output, /0x9876/);
assert.match(output, /-e 0,1366,0,1280,720/);
assert.match(output, /-b add,fullscreen/);
});

test('wmctrlの正しいWM_CLASS列からボードウィンドウを特定する', { skip: !bashAvailable }, () => {
  const output = runBash(`
xdotool() { return 1; }
wmctrl() {
  printf '%s\\n' \
    '0x001  0 host other.Class unrelated' \
    '0x002  0 host deviceLendingBoard.DeviceLendingBoard board'
}
find_window_by_class DeviceLendingBoard
`);
  assert.equal(output.trim(), '0x002');
});

test('wmctrlが失敗した場合はxdotoolでウィンドウを配置して全画面化する', { skip: !bashAvailable }, () => {
const output = runBash(`
wmctrl() { return 1; }
xdotool() { printf '%s\\n' "$*"; }
place_board_window 0x9876 1280x720+1366+0
`);
assert.match(output, /windowmove --sync 0x9876 1366 0/);
assert.match(output, /windowsize --sync 0x9876 1280 720/);
assert.match(output, /windowstate --add FULLSCREEN 0x9876/);
});

test('ボード起動はKiosk全画面化の前にサブ画面座標を指定し、起動後も再配置する', () => {
assert.match(watcher, /KIOSK_CHROME_ARGS_NO_KIOSK/);
assert.match(watcher, /--window-position="\$\{x\},\$\{y\}"/);
assert.match(watcher, /--window-size="\$\{w\},\$\{h\}"/);
assert.match(watcher, /command -v xdotool[\s\S]{0,80}command -v wmctrl/);
assert.match(watcher, /place_board_window "\$winid" "\$geom"/);
assert.match(watcher, /find_window_by_class "DeviceLendingBoard"/);
assert.match(watcher, /\[ "\$_board_geometry" != "\$geom" \]/);
assert.doesNotMatch(watcher, /windowactivate/);
});

test('監視処理はボード状態APIを確認し、拡張表示する', () => {
  assert.match(watcher, /\/api\/board-status/);
  assert.match(watcher, /refresh_board_status/);
  assert.doesNotMatch(watcher, /BOARD_ENABLED|貸出状況ボードがオフ/);
  assert.match(watcher, /if \[ -z "\$sub_geom" \] \|\| \[ "\$main_geom" = "\$sub_geom" \]; then[\s\S]*extend_outputs/);
  assert.match(watcher, /直前の表示モードを維持します/);
});

test('セットアップはボード監視を登録し、常時有効の表示を制御する', () => {
  const installer = require('node:fs').readFileSync(path.join(root, 'scripts', 'install.sh'), 'utf8');
  const template = require('node:fs').readFileSync(path.join(root, 'scripts', 'templates', 'board-watch-autostart.desktop.template'), 'utf8');
  const start = installer.indexOf('run_boardwatch() {');
  const end = installer.indexOf('\nrun_lockdown()', start);
  const setupFunction = installer.slice(start, end);
  assert.match(installer, /KIOSK_LIST=.*boardwatch/);
  assert.match(installer, /if is_sel "\$id"; then/);
  assert.doesNotMatch(installer, /\[ "\$id" = boardwatch \] && \[ "\$PROFILE" != dev \]/);
  assert.match(setupFunction, /nohup \/bin\/bash "\$\{PROJECT_DIR\}\/scripts\/board-watch\.sh"/);
  assert.match(setupFunction, /監視を開始しました/);
  assert.doesNotMatch(setupFunction, /__MODE__|DLS_BOARD_MODE|device-lending-board-mode/);
  assert.match(template, /Exec=\/bin\/bash "__DIR__\/scripts\/board-watch\.sh"/);
  assert.match(watcher, /貸出状況ボードを常時有効として画面表示を制御します/);
  assert.match(watcher, /監視プロセスを起動しました/);
  assert.match(watcher, /flock -n 9/);
  assert.match(watcher, /refresh_board_status/);
  assert.doesNotMatch(watcher, /BOARD_MODE=.*mirror|BOARD_MODE.*BOARD_ENABLED=false/);
});

test('起動時にボード状態APIを確認できない場合はディスプレイ構成を変更しない', () => {
  assert.match(watcher, /BOARD_STATUS_AVAILABLE=""/);
  assert.match(watcher, /if \[ "\$BOARD_STATUS_AVAILABLE" != available \]; then[\s\S]*現在のディスプレイ配置を維持します[\s\S]*continue/);
  assert.doesNotMatch(watcher, /refresh_board_mode/);
});

test('キオスク起動は内蔵またはprimaryメイン画面にウィンドウを明示配置して全画面化する', () => {
  const installer = require('node:fs').readFileSync(path.join(root, 'scripts', 'install.sh'), 'utf8');
  const kiosk = require('node:fs').readFileSync(path.join(root, 'scripts', 'kiosk-autostart.sh'), 'utf8');
  const browserArgs = require('node:fs').readFileSync(path.join(root, 'scripts', 'lib-kiosk-browser-args.sh'), 'utf8');
  const launcher = require('node:fs').readFileSync(path.join(root, 'scripts', 'start.sh'), 'utf8');
  const autokioskSetup = installer.slice(installer.indexOf('run_autokiosk() {'), installer.indexOf('\nrun_boardwatch()', installer.indexOf('run_autokiosk() {')));
  assert.match(browserArgs, /pick_main_output "\$outputs"/);
  assert.match(browserArgs, /--class="\$window_class"/);
  assert.match(browserArgs, /--window-position="\$\{x\},\$\{y\}"/);
  assert.match(browserArgs, /--window-size="\$\{width\},\$\{height\}"/);
  assert.match(browserArgs, /KIOSK_CHROME_ARGS=\([\s\S]*?--kiosk/);
  assert.doesNotMatch(browserArgs, /--start-fullscreen/);
  assert.match(browserArgs, /find_window_by_class "\$window_class"/);
  assert.match(browserArgs, /place_board_window "\$window_id" "\$geometry"/);
  assert.match(kiosk, /kiosk_launch_browser_on_main "\$BROWSER_BIN" "\$URL"/);
  assert.match(launcher, /kiosk_launch_browser_on_main "\$bin" "\$URL"/);
  assert.doesNotMatch(autokioskSetup, /gsettings set .*sleep-display|gsettings set .*idle-delay/);
  assert.match(kiosk, /sleep-display-ac 0/);
});
