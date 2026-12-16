'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const uiLib = path.join(root, 'scripts', 'ui-lib.sh');
const bash = process.platform === 'win32'
  ? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe')
  : 'bash';

test('共通UIはASCII表示幅を正しく制限する', () => {
  const output = execFileSync(bash, [
    '-c',
    'source "$1"; printf "WIDTH=%s\\nTRIM=%s\\n" "$(ui_text_width "abcdefgh")" "$(ui_trim_width "abcdefgh" 5)"',
    'bash',
    uiLib
  ], { encoding: 'utf8' });
  assert.match(output, /WIDTH=8/);
  assert.match(output, /TRIM=abcde/);
});

test('共通UIは日本語の表示幅で文字列を切り詰める', {
  skip: process.platform === 'win32'
}, () => {
  const output = execFileSync(bash, [
    '-c',
    'source "$1"; printf "WIDTH=%s\\nTRIM=%s\\n" "$(ui_text_width "貸出管理")" "$(ui_trim_width "貸出管理" 5)"',
    'bash',
    uiLib
  ], { encoding: 'utf8' });
  assert.match(output, /WIDTH=8/);
  assert.match(output, /TRIM=貸出/);
});

test('非TTY選択は番号入力にフォールバックする', () => {
  const output = execFileSync(bash, [
    '-c',
    'source "$1"; ui_clean_opts; ui_opt first "最初の選択"; ui_opt second "次の選択"; ui_picker single "確認" "" 0 ""; printf "RESULT=%s\\n" "$UI_RESULT"',
    'bash',
    uiLib
  ], { encoding: 'utf8', input: '2\n' });
  assert.match(output, /RESULT=second/);
});

test('矢印キー移動は選択行だけを更新し、毎回メニュー全体を描き直さない', () => {
  const output = execFileSync(bash, [
    '-c',
    [
      'source "$1"',
      'ui_is_tty() { return 0; }',
      'stty() { [ "$1" = "-g" ] && printf "fake-terminal-state"; return 0; }',
      'ui_update_dimensions() { UI_COLS=80; UI_LINES=24; }',
      'ui_picker_render() { printf "FULL\\n"; UI_PICKER_DRAWN_LINES=$((${6} + 4)); }',
      'ui_picker_refresh_option() { printf "ROW:%s\\n" "$5"; }',
      'ui_read_key() { local key; IFS= read -r -n 1 key; case "$key" in d) UI_KEY=down ;; e) UI_KEY=enter ;; esac; }',
      'ui_clean_opts; ui_opt first "最初"; ui_opt second "次"; ui_opt third "最後"',
      'ui_picker single "確認" "" 0 ""; printf "RESULT=%s\\n" "$UI_RESULT"'
    ].join('\n'),
    'bash',
    uiLib
  ], { encoding: 'utf8', input: 'dde' });
  assert.equal((output.match(/FULL/g) || []).length, 1);
  assert.deepEqual([...output.matchAll(/ROW:(\d+)/g)].map((match) => Number(match[1])), [0, 1, 1, 2]);
  assert.match(output, /RESULT=third/);
});

test('PTYの端末幅変更でメニューを再描画し、選択操作を継続する', {
  skip: process.platform !== 'linux' || spawnSync('python3', ['--version']).status !== 0
}, () => {
  const python = String.raw`
import fcntl, os, pty, select, signal, struct, sys, termios, time
ui = sys.argv[1]
pid, fd = pty.fork()
if pid == 0:
    code = 'source "$1"; ui_clean_opts; ui_opt first "貸出記録の確認"; ui_opt second "返却端末の設定"; ui_opt third "通信状態の検査"; ui_picker single "端末メニュー" "" 0 ""; printf "RESULT=%s\\n" "$UI_RESULT"'
    os.execv('/bin/bash', ['/bin/bash', '-c', code, 'bash', ui])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 18, 48, 0, 0))
output = b''
deadline = time.time() + 4
while '端末メニュー'.encode('utf-8') not in output and time.time() < deadline:
    ready, _, _ = select.select([fd], [], [], 0.1)
    if ready:
        try:
            output += os.read(fd, 4096)
        except OSError:
            break
if '端末メニュー'.encode('utf-8') not in output:
    os.kill(pid, signal.SIGKILL)
    raise SystemExit('initial menu was not rendered')
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 12, 30, 0, 0))
os.kill(pid, signal.SIGWINCH)
deadline = time.time() + 5
while output.count('端末メニュー'.encode('utf-8')) < 2 and time.time() < deadline:
    ready, _, _ = select.select([fd], [], [], 0.1)
    if ready:
        try:
            output += os.read(fd, 4096)
        except OSError:
            break
if output.count('端末メニュー'.encode('utf-8')) < 2:
    os.kill(pid, signal.SIGKILL)
    raise SystemExit('menu was not redrawn after resize')
os.write(fd, b'\x1b[B\r')
deadline = time.time() + 4
while b'RESULT=second' not in output and time.time() < deadline:
    ready, _, _ = select.select([fd], [], [], 0.1)
    if ready:
        try:
            output += os.read(fd, 4096)
        except OSError:
            break
_, status = os.waitpid(pid, 0)
if not os.WIFEXITED(status) or os.WEXITSTATUS(status) != 0:
    raise SystemExit('menu exited unsuccessfully')
text = output.decode('utf-8', errors='replace')
if text.count('端末メニュー') < 2:
    raise SystemExit('menu did not redraw after resize')
if 'RESULT=second' not in text:
    raise SystemExit('menu did not preserve the selection after resize')
`;
  execFileSync('python3', ['-c', python, uiLib], { timeout: 15000 });
});

test('PTYでSIGINTを受けても元の端末入力状態を復元する', {
  skip: process.platform !== 'linux' || spawnSync('python3', ['--version']).status !== 0
}, () => {
  const python = String.raw`
import fcntl, os, pty, select, signal, struct, sys, termios, time
ui = sys.argv[1]
pid, fd = pty.fork()
if pid == 0:
    code = """initial=$(stty -g)
trap '[ "$(stty -g)" = "$initial" ] && printf "TTY_RESTORED\\n"; exit 130' INT
source "$1"
ui_clean_opts
ui_opt first "貸出記録の確認"
ui_picker single "端末メニュー" "" 0 ""
"""
    os.execv('/bin/bash', ['/bin/bash', '-c', code, 'bash', ui])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 18, 48, 0, 0))
output = b''
deadline = time.time() + 4
while '端末メニュー'.encode('utf-8') not in output and time.time() < deadline:
    ready, _, _ = select.select([fd], [], [], 0.1)
    if ready:
        try:
            output += os.read(fd, 4096)
        except OSError:
            break
if '端末メニュー'.encode('utf-8') not in output:
    os.kill(pid, 9)
    os.waitpid(pid, 0)
    raise SystemExit('initial menu was not rendered')
os.kill(pid, signal.SIGINT)
deadline = time.time() + 8
while b'TTY_RESTORED' not in output and time.time() < deadline:
    ready, _, _ = select.select([fd], [], [], 0.1)
    if ready:
        try:
            output += os.read(fd, 4096)
        except OSError:
            break
text = output.decode('utf-8', errors='replace')
status = None
deadline = time.time() + 4
while time.time() < deadline:
    child, child_status = os.waitpid(pid, os.WNOHANG)
    if child == pid:
        status = child_status
        break
    time.sleep(0.05)
if status is None:
    os.kill(pid, 9)
    os.waitpid(pid, 0)
    raise SystemExit('menu did not exit after SIGINT: ' + text[-1000:])
if 'TTY_RESTORED' not in text or not os.WIFEXITED(status) or os.WEXITSTATUS(status) != 130:
    raise SystemExit('interrupt did not restore terminal state: ' + text[-1000:])
`;
  execFileSync('python3', ['-c', python, uiLib], { timeout: 20000 });
});