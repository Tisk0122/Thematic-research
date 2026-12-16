'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const install = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'install.sh'), 'utf8');
const bash = process.platform === 'win32'
  ? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe')
  : 'bash';

test('事前チェックでNodeSourceへの接続を無条件に検査しない', () => {
  const prereqs = install.slice(
    install.indexOf('check_prereqs() {'),
    install.indexOf('\nget_node_version()')
  );
  assert.doesNotMatch(prereqs, /curl|deb\.nodesource\.com|ネットワークに接続できません/);
});

test('Node.js導入時だけ接続し、ダウンロードやパイプ処理の失敗を検出する', () => {
  const runNode = install.slice(
    install.indexOf('run_node() {'),
    install.indexOf('\nrun_syspkgs()')
  );
  assert.match(runNode, /Node\.js v\$\(node -v/);
  assert.match(runNode, /NodeSourceからNode\.js 26\.x の導入スクリプトを取得・実行中/);
  assert.match(runNode, /set -o pipefail; curl -fSL --show-error https:\/\/deb\.nodesource\.com\/setup_26\.x/);
  assert.match(runNode, /\$NODE_VER" -ge 26/);
  assert.match(runNode, /Node\.js 26以上を導入できませんでした/);
  assert.match(runNode, /DNS・プロキシ・時刻設定を確認してください/);
});

test('start.sh は CRLF の config.env を自動補正し、未作成時は config.env.example から作成する', () => {
  const start = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'start.sh'), 'utf8');
  assert.match(start, /normalize_config_env\(\)/);
  assert.match(start, /grep -q \$'\\r'/);
  assert.match(start, /cp "\$\{PROJECT_DIR\}\/config.env.example" "\$config_file"/);
});

test('config.envのGAS_URLが空ならconfig.env.exampleの値をウィザード初期値にする', () => {
  const cfgGet = install.slice(
    install.indexOf('read_config_value() {'),
    install.indexOf('\nload_wizard_defaults()')
  );
  assert.match(cfgGet, /read_config_value "\$CONFIG_FILE" "\$key"/);
  assert.match(cfgGet, /read_config_value "\$example_file" "\$key"/);
  assert.match(install, /W_GAS="\$\(cfg_get GAS_URL\)"/);
});

test('既存GAS_URLが空・コメント・書式違いでも設定例で補完し、有効値は保持する', () => {
  const readStart = install.indexOf('read_config_value() {');
  const cfgEnd = install.indexOf('\nload_wizard_defaults()', readStart);
  const ensureStart = install.indexOf('ensure_config_env() {');
  const ensureEnd = install.indexOf('\nrun_config()', ensureStart);
  const helpers = `${install.slice(readStart, cfgEnd)}\n${install.slice(ensureStart, ensureEnd)}`;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dls-config-test-'));
  const config = path.join(directory, 'config.env');
  const example = path.join(directory, 'config.env.example');
  const runEnsure = () => execFileSync(
    bash,
    ['-c', `step_done() { :; }\nstep_warn() { printf '%s\\n' "$1" >&2; }\n${helpers}\nensure_config_env`, 'bash'],
    {
      encoding: 'utf8',
      env: { ...process.env, CONFIG_FILE: config, PROJECT_DIR: directory }
    }
  );
  const readGasUrl = () => execFileSync(
    bash,
    ['-c', `${install.slice(readStart, cfgEnd)}\ncfg_get GAS_URL`, 'bash'],
    { encoding: 'utf8', env: { ...process.env, CONFIG_FILE: config, PROJECT_DIR: directory } }
  );

  try {
    fs.writeFileSync(example, 'GAS_URL=https://example.test/macros/s/default/exec\n');
    fs.rmSync(config, { force: true });
    runEnsure();
    assert.equal(readGasUrl(), 'https://example.test/macros/s/default/exec');

    for (const emptyConfig of [
      'GAS_URL=\n',
      '# GAS_URL=https://old.test/macros/s/old/exec\n',
      '  export GAS_URL =   \r\n'
    ]) {
      fs.writeFileSync(config, emptyConfig);
      runEnsure();
      assert.equal(readGasUrl(), 'https://example.test/macros/s/default/exec');
      assert.equal((fs.readFileSync(config, 'utf8').match(/^GAS_URL=/gm) || []).length, 1);
    }

    fs.writeFileSync(config, 'GAS_URL=https://custom.test/macros/s/site/exec\n');
    runEnsure();
    assert.equal(readGasUrl(), 'https://custom.test/macros/s/site/exec');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('システムパッケージの確認に失敗したら実際の終了コードと診断ログを案内する', () => {
  const start = install.indexOf('run_syspkgs() {');
  const end = install.indexOf('\nrun_fonts()', start);
  const helper = install.slice(start, end);
  const output = execFileSync(
    bash,
    ['-c', [
      'run_step() { return 2; }',
      'step_done() { printf "DONE|%s\\n" "$1"; }',
      'step_error() { printf "ERROR|%s\\n" "$1"; }',
      'info() { printf "INFO|%s\\n" "$1"; }',
      'LOG_FILE=/tmp/install-test.log',
      helper,
      'run_syspkgs; printf "RESULT|%s\\n" "$?"'
    ].join('\n'), 'bash'],
    { encoding: 'utf8' }
  );
  assert.match(output, /ERROR\|システムパッケージの確認・準備に失敗しました（終了コード: 2）/);
  assert.match(output, /apt-get update または apt-get install の詳細と原因を診断ログで確認/);
  assert.match(output, /RESULT\|2/);
  assert.doesNotMatch(output, /DONE\|システムパッケージの準備完了/);
});

test('システムパッケージ失敗時は後続のインストール項目を実行しない', () => {
  assert.match(install, /syspkgs\) run_syspkgs \|\| exit \$\? ;;/);
});

test('npm ciの失敗時は終了コードを保ってセットアップを中断する', () => {
  const start = install.indexOf('run_npm() {');
  const end = install.indexOf('\nrun_perms()', start);
  const helper = install.slice(start, end);
  const result = spawnSync(
    bash,
    ['-c', [
      'run_step() { return 2; }',
      'step_done() { printf "DONE|%s\\n" "$1"; }',
      'step_error() { printf "ERROR|%s\\n" "$1"; }',
      'info() { printf "INFO|%s\\n" "$1"; }',
      'LOG_FILE=/tmp/install-test.log',
      helper,
      'run_npm'
    ].join('\n')],
    { encoding: 'utf8' }
  );
  assert.equal(result.status, 2);
  assert.match(result.stdout, /ERROR\|npm ci に失敗しました（終了コード: 2）/);
  assert.match(result.stdout, /ネイティブ依存関係のビルドエラーを診断ログで確認/);
});

test('npm依存関係の導入はプロジェクトを明示し、必須パッケージのロードまで検証する', () => {
  const start = install.indexOf('verify_npm_dependencies() {');
  const end = install.indexOf('\nrun_perms()', start);
  const npmSetup = install.slice(start, end);
  assert.match(npmSetup, /npm --prefix="\$\{PROJECT_DIR\}" ci/);
  assert.match(npmSetup, /require\.resolve\(process\.argv\[1\]\)/);
  assert.match(npmSetup, /better-sqlite3 @serialport\/parser-readline serialport/);
  assert.match(npmSetup, /npm ci は終了しましたが、必須パッケージをロードできません/);

  const result = spawnSync(
    bash,
    ['-c', [
      'node() { return 1; }',
      'step_error() { printf "ERROR|%s\\n" "$1"; }',
      'info() { printf "INFO|%s\\n" "$1"; }',
      'PROJECT_DIR=/tmp/dls-missing-modules',
      npmSetup,
      'verify_npm_dependencies'
    ].join('\n')],
    { encoding: 'utf8' }
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /better-sqlite3 @serialport\/parser-readline serialport/);
});

test('通信を使うインストール処理で応答時間と所要時間目安を表示する', () => {
  assert.match(install, /get_network_probe_url\(\)/);
  assert.match(install, /https:\/\/registry\.npmjs\.org\//);
  assert.match(install, /\/etc\/apt\/sources\.list\.d\/\*\.sources/);
  assert.match(install, /--connect-timeout 2 --max-time 3/);
  assert.ok(install.includes('next_probe_at=$((elapsed + 15))'));
  assert.match(install, /probe_status="HTTP \$\{probe_http\} \$\{probe_ms\}ms（平均 \$\{probe_average\}ms・\$\(get_http_response_hint "\$probe_http"\)）"/);
  assert.ok(install.includes("*npm\\ ci*) printf '約1〜5分'"));
  assert.match(install, /--write-out 'HTTP %\{time_total\} %\{http_code\}'/);
  assert.match(install, /所要時間の目安: \$\{estimate:-処理内容により変動\}/);
  assert.match(install, /hint="\$\{probe_status\}"/);
  assert.match(install, /probe_samples=\(\)/);
  assert.ok(install.includes('probe_failures=$((probe_failures + 1))'));
  assert.match(install, /probe_status="HTTP応答なし（連続\$\{probe_failures\}回）"/);
  assert.match(install, /\[\[ "\$probe_http" =~ \^\[23\]/);
  assert.match(install, /hint="HTTP応答要確認 \| \$\{probe_status\}"/);
  assert.match(install, /compact_hint="HTTP \$\{probe_http\} URL確認"/);
});

test('HTTP応答コードを通信成功・転送・URL異常・接続先異常に分類する', () => {
  const start = install.indexOf('get_http_response_hint() {');
  const end = install.indexOf('\nshow_step_failure_help()', start);
  const helper = install.slice(start, end);
  const classify = (status) => execFileSync(
    bash,
    ['-c', `${helper}\nget_http_response_hint "$1"`, 'bash', status],
    { encoding: 'utf8' }
  ).trim();
  assert.equal(classify('200'), '応答OK');
  assert.match(classify('302'), /転送応答/);
  assert.match(classify('404'), /URLまたはアクセス権/);
  assert.match(classify('503'), /接続先サーバー側/);
});

test('ステップ失敗時にログ内容に応じた次の確認事項を案内する', () => {
  const start = install.indexOf('show_step_failure_help() {');
  const end = install.indexOf('\n# --- 時間のかかるコマンドの実行ラッパー ---', start);
  const helper = install.slice(start, end);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dls-step-failure-'));
  const log = path.join(directory, 'install.log');
  try {
    const cases = [
      ['npm ERR! code ENOTFOUND\n', /ネットワーク・DNS・プロキシ/],
      ['No space left on device\n', /df -h/],
      ['Permission denied\n', /アクセス権限を確認/],
      ['Could not get lock /var/lib/dpkg/lock\n', /dpkg --configure -a/],
      ['E: Unable to locate package xdotool\n', /aptリポジトリまたはパッケージ情報/],
      ['npm ERR! code ERESOLVE\n', /package-lock\.json/],
      ['unknown failure\n', /tail -n 40/]
    ];
    for (const [logContent, expectedAdvice] of cases) {
      fs.writeFileSync(log, logContent);
      const output = execFileSync(
        bash,
        ['-c', `LOG_FILE="$1"\nstep_error() { printf '%s\\n' "$1"; }\ninfo() { printf '%s\\n' "$1"; }\n${helper}\nshow_step_failure_help "npm ci" 1 0`, 'bash', log],
        { encoding: 'utf8' }
      );
      assert.match(output, /npm ci に失敗しました（終了コード: 1）/);
      assert.match(output, expectedAdvice);
      assert.match(output, /失敗した処理のログ末尾:/);
      assert.ok(output.includes(logContent.trim()));
      assert.match(output, /診断ログ:/);
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('run_step自体が失敗理由・終了コード・次の操作を一緒に表示する', () => {
  const helperStart = install.indexOf('get_network_probe_url() {');
  const helperEnd = install.indexOf('\n# --- 事前チェック ---', helperStart);
  const functions = install.slice(helperStart, helperEnd);
  const runner = [
    'DLS_TEST_DIR="$(mktemp -d)"',
    'LOG_FILE="$DLS_TEST_DIR/install.log"',
    'CONFIG_FILE="$DLS_TEST_DIR/config.env"',
    'C_DIM= C_YELLOW= C_RESET= C_GRAY= C_GRAY_DIM=',
    'step_error() { printf "%s\\n" "$1"; }',
    'info() { printf "%s\\n" "$1"; }',
    'print_log_tail() { :; }',
    'ui_spin_clear() { :; }',
    'ui_rule() { printf "%*s" "$1" ""; }',
    'ui_spin_line() { :; }',
    functions,
    'run_step "依存パッケージ導入" -- bash -c "echo ENOTFOUND >&2; sleep 1; exit 7" npm ci || printf "STEP_RC|%s\\n" "$?"',
    'rm -rf -- "$DLS_TEST_DIR"'
  ].join('\n');
  const output = execFileSync(bash, [], {
    encoding: 'utf8',
    input: runner,
    env: { ...process.env, PROJECT_DIR: path.join(__dirname, '..') },
    timeout: 10000
  });
  assert.match(output, /依存パッケージ導入 に失敗しました（終了コード: 7）/);
  assert.match(output, /ネットワーク・DNS・プロキシ/);
  assert.match(output, /STEP_RC\|7/);
});

test('中断時の後片付けで端末状態・子プロセス・通信プロセスを復旧する', () => {
  const start = install.indexOf('terminate_step_process() {');
  const end = install.indexOf('\non_signal()', start);
  const helper = install.slice(start, end);
  const output = execFileSync(
    bash,
    ['-c', [
      'kill() { if [ "$1" = "-0" ]; then return 0; fi; printf "KILL|%s\\n" "$*"; }',
      'wait() { printf "WAIT|%s\\n" "$*"; }',
      'sleep() { :; }',
      'stty() { printf "STTY|%s\\n" "$*"; }',
      'ui_spin_clear() { printf "SPINNER_CLEARED\\n"; }',
      helper,
      'RUN_STEP_ACTIVE=1 RUN_STEP_CMD_PID=123 RUN_STEP_CMD_GROUP=1 RUN_STEP_PROBE_PID=456 RUN_STEP_PROBE_FILE="$1/probe" RUN_STEP_OLD_STTY=saved RUN_STEP_VIEW_MODE=log',
      'touch "$RUN_STEP_PROBE_FILE"',
      'cleanup_active_step',
      'printf "STATE|%s|%s|%s\\n" "$RUN_STEP_ACTIVE" "$RUN_STEP_CMD_PID" "$RUN_STEP_PROBE_PID"',
      'test ! -e "$1/probe"'
    ].join('\n'), 'bash', os.tmpdir()],
    { encoding: 'utf8' }
  );
  assert.match(output, /STTY\|saved/);
  assert.match(output, /KILL\|-TERM -- -123/);
  assert.match(output, /KILL\|-TERM 456/);
  assert.match(output, /KILL\|-KILL 456/);
  assert.match(output, /SPINNER_CLEARED/);
  assert.match(output, /STATE\|0\|\|/);
  assert.match(install, /trap 'on_signal INT' INT/);
  assert.match(install, /trap 'on_signal TERM' TERM/);
  assert.match(install, /trap 'on_signal HUP' HUP/);
  assert.match(install, /RUN_STEP_CMD_GROUP/);
  assert.match(install, /kill -TERM -- "-\$\{pid\}"/);
});

test('run_stepのログは設定値と資格情報らしい値を伏せ、終了コードを保持する', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dls-redact-'));
  const config = path.join(directory, 'config.env');
  const runner = path.join(__dirname, '..', 'scripts', 'run-redacted.sh');
  try {
    fs.writeFileSync(config, 'ADMIN_PW=admin-secret-value\nGAS_URL=https://example.test/run?key=gas-secret-value\n');
    const result = spawnSync(bash, [
      runner,
      config,
      bash,
      '-c',
      'printf "ADMIN_PW=admin-secret-value GAS=https://example.test/run?key=gas-secret-value password=literal-password ambient-secret-value\\nPROGRESS: 40%%\\rPROGRESS: 80%%"; exit 7'
    ], {
      encoding: 'utf8',
      env: { ...process.env, CUSTOM_CREDENTIAL: 'ambient-secret-value' }
    });
    assert.equal(result.status, 7);
    const output = `${result.stdout}${result.stderr}`;
    assert.doesNotMatch(output, /admin-secret-value|gas-secret-value|literal-password|ambient-secret-value/);
    assert.match(output, /ADMIN_PW=\[REDACTED\]/);
    assert.match(output, /password=\[REDACTED\]/i);
    assert.match(output, /PROGRESS: 40%[\r\n]PROGRESS: 80%/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('Linuxで実行する出力マスキング用スクリプトはLF改行を保つ', () => {
  for (const relative of ['scripts/run-redacted.sh', 'scripts/redact-output.sh']) {
    const contents = fs.readFileSync(path.join(__dirname, '..', relative), 'utf8');
    assert.doesNotMatch(contents, /\r/, `${relative} must not contain CR characters`);
  }
});

test('TERM割り込みは終了コードを返し、実行中処理を止めて中断案内を出す', () => {
  const cleanupStart = install.indexOf('terminate_step_process() {');
  const signalEnd = install.indexOf('\non_exit()', cleanupStart);
  const handlers = install.slice(cleanupStart, signalEnd);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dls-interrupt-'));
  const probe = path.join(directory, 'probe');
  let failure;
  try {
    try {
      execFileSync(bash, [
        '-c',
        [
          'step_warn() { printf "%s\\n" "$1"; }',
          'info() { printf "%s\\n" "$1"; }',
          'ui_spin_clear() { :; }',
          handlers,
          'trap \'on_signal TERM\' TERM',
          'sleep 30 &',
          'RUN_STEP_ACTIVE=1 RUN_STEP_CMD_PID=$! RUN_STEP_CMD_GROUP=0 RUN_STEP_PROBE_PID="" RUN_STEP_PROBE_FILE="$1/probe" RUN_STEP_OLD_STTY="" RUN_STEP_VIEW_MODE=spinner',
          'touch "$RUN_STEP_PROBE_FILE"',
          'kill -TERM $$'
        ].join('\n'),
        'bash',
        directory
      ], { encoding: 'utf8', timeout: 5000 });
    } catch (error) {
      failure = error;
    }
    assert.ok(failure, 'TERM handler exits the setup process');
    assert.equal(failure.status, 143);
    const output = (failure.output || []).filter(Boolean).join('');
    assert.match(output, /セットアップを中断しました（TERM）/);
    assert.match(output, /変更済みの項目は元に戻していません/);
    assert.equal(fs.existsSync(probe), false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('aptの進捗率から残り時間を推定し、進捗不明時は数値を捏造しない', () => {
  assert.match(install, /--show-progress/);
  assert.doesNotMatch(install, /apt-get [^\n]*-qq/);
  assert.match(install, /get_apt_progress_percent\(\)/);
  assert.match(install, /get_progress_eta_seconds\(\)/);
  assert.match(install, /残り時間は算出不可/);
});

test('aptのCR更新ログは詳細表示で逐次行として出力する', () => {
  const start = install.indexOf('print_log_bytes_from_offset() {');
  const end = install.indexOf('\nget_progress_eta_seconds()', start);
  const helper = install.slice(start, end);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dls-cr-log-'));
  const log = path.join(directory, 'install.log');
  try {
    fs.writeFileSync(log, 'Progress: [ 10%]\r');
    const initialBytes = fs.statSync(log).size;
    fs.appendFileSync(log, 'Progress: [ 55%]\r');
    const output = execFileSync(
      bash,
      ['-c', `LOG_FILE="$1"\nC_GRAY= I_PIPE='|'\n${helper}\nprintf 'OFFSET|%s\\n' "$(wc -c < "$LOG_FILE")"\nprint_log_bytes_from_offset 0`, 'bash', log],
      { encoding: 'utf8' }
    );
    assert.match(output, /Progress: \[ 10%\]/);
    assert.match(output, /Progress: \[ 55%\]/);
    assert.ok(initialBytes > 0);

    fs.appendFileSync(log, 'Progress: [ 100%]\r');
    const laterOutput = execFileSync(
      bash,
      ['-c', `LOG_FILE="$1"\nC_GRAY= I_PIPE='|'\n${helper}\nprint_log_bytes_from_offset "$2"`, 'bash', log, String(initialBytes + 'Progress: [ 55%]\r'.length)],
      { encoding: 'utf8' }
    );
    assert.match(laterOutput, /Progress: \[ 100%\]/);
    assert.doesNotMatch(laterOutput, /Progress: \[ 10%\]/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('狭いターミナルでは動的な詳細表示を短縮する', () => {
  assert.match(install, /terminal_width="\$\(tput cols/);
  assert.match(install, /\[ "\$terminal_width" -lt 72 \]/);
  assert.match(install, /2\[0-9\]\[0-9\]\) compact_hint="HTTP \$\{probe_http\} OK \$\{probe_ms\}ms"/);
  assert.match(install, /4\[0-9\]\[0-9\]\) compact_hint="HTTP \$\{probe_http\} URL確認"/);
  assert.match(install, /status_refresh_at=-1/);
  assert.match(install, /if \[ "\$elapsed" -ne "\$status_refresh_at" \]; then[\s\S]*?get_apt_progress_percent/);
});

test('セットアップログを実行ごとに保存し、過去ログを10件に制限する', () => {
  const start = install.indexOf('rotate_install_logs() {');
  const end = install.indexOf('\n# --- 実行中ステップの中断・後片付け ---', start);
  const helper = install.slice(start, end);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dls-log-rotate-'));
  const log = path.join(directory, 'install.log');
  try {
    fs.writeFileSync(log, 'previous run\n');
    for (let index = 0; index < 10; index++) {
      const date = String(index).padStart(2, '0');
      fs.writeFileSync(path.join(directory, `install-20200101-0000${date}-1.log`), `archive ${index}\n`);
    }
    const output = execFileSync(
      bash,
      ['-c', `step_error() { printf '%s\\n' "$1" >&2; }\nstep_done() { printf '%s\\n' "$1"; }\nLOG_DIR="$1"\nLOG_FILE="$1/install.log"\n${helper}\nrotate_install_logs`, 'bash', directory],
      { encoding: 'utf8' }
    );
    const archives = fs.readdirSync(directory).filter((name) => /^install-.*\.log$/.test(name));
    assert.match(output, /前回のログを保存しました/);
    assert.equal(fs.readFileSync(log, 'utf8'), '');
    assert.equal(archives.length, 10);
    assert.ok(archives.some((name) => fs.readFileSync(path.join(directory, name), 'utf8') === 'previous run\n'));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('事前チェックは空き容量・書き込み権限・apt/dpkg実行状況を外部通信なしで確認する', () => {
  const start = install.indexOf('check_local_preflight() {');
  const end = install.indexOf('\ncheck_prereqs()', start);
  const helper = install.slice(start, end);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dls-preflight-'));
  const logs = path.join(directory, 'logs');
  fs.mkdirSync(logs);
  const runPreflight = (busy) => execFileSync(
    bash,
    ['-c', [
      'step_error() { printf "ERROR|%s\\n" "$1"; }',
      'step_warn() { printf "WARN|%s\\n" "$1"; }',
      'info() { printf "INFO|%s\\n" "$1"; }',
      'df() { if [ "$1" = "-Pk" ]; then printf "Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev/test 1000000 1000 900000 1%% /test\\n"; else printf "Filesystem Size Used Avail Use%% Mounted\\n/dev/test 10G 1G 9G 1%% /test\\n"; fi; }',
      'pgrep() { [ "$2" = "apt-get" ] && [ "$BUSY" = "yes" ]; }',
      helper,
      'PROJECT_DIR="$1" LOG_DIR="$2" BUSY="$3"',
      'check_local_preflight; printf "RESULT|%s\\n" "$?"'
    ].join('\n'), 'bash', directory, logs, busy],
    { encoding: 'utf8' }
  );
  try {
    const clearOutput = runPreflight('no');
    assert.match(clearOutput, /INFO\|空き容量:/);
    assert.match(clearOutput, /RESULT\|0/);

    const busyOutput = runPreflight('yes');
    assert.match(busyOutput, /パッケージ管理プロセス（apt-get）/);
    assert.match(busyOutput, /RESULT\|1/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('aptのログ進捗をCR更新にも対応して読み取り、妥当な範囲だけETAを計算する', () => {
  const start = install.indexOf('get_apt_progress_percent() {');
  const end = install.indexOf('\n# --- 時間のかかるコマンドの実行ラッパー ---', start);
  const helpers = install.slice(start, end);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dls-apt-progress-'));
  const log = path.join(directory, 'apt.log');
  const runHelper = (body) => execFileSync(
    bash,
    ['-c', `${helpers}\n${body}`, 'bash'],
    {
      encoding: 'utf8',
      env: { ...process.env, LOG_FILE: log }
    }
  ).trim();

  try {
    fs.writeFileSync(log, 'Progress: [ 25%]\rProgress: [ 40%]\r');
    assert.equal(runHelper('get_apt_progress_percent'), '40');
    assert.equal(runHelper('get_progress_eta_seconds 60 40'), '90');
    assert.equal(runHelper('get_progress_eta_seconds 60 0'), '');
    assert.equal(runHelper('get_progress_eta_seconds 60 100'), '');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('長時間の通信処理でHTTP応答の平均と狭幅レイアウトを実際に表示する', () => {
  const helperStart = install.indexOf('get_network_probe_url() {');
  const helperEnd = install.indexOf('\n# --- 時間のかかるコマンドの実行ラッパー ---', helperStart);
  const runStart = helperEnd + '\n# --- 時間のかかるコマンドの実行ラッパー ---'.length;
  const runEnd = install.indexOf('\n# --- 事前チェック ---', runStart);
  const functions = install.slice(helperStart, runEnd);
  const runner = [
    'exec 2>&1',
    'COLUMNS=48',
    'DLS_TEST_DIR="$(mktemp -d)"',
    'export DLS_TEST_DIR',
    'LOG_FILE="$DLS_TEST_DIR/install.log"',
    'CONFIG_FILE="$DLS_TEST_DIR/config.env"',
    'C_DIM= C_YELLOW= C_RESET= C_GRAY= C_GRAY_DIM=',
    'step_error() { printf "%s\\n" "$1"; }',
    'info() { printf "%s\\n" "$1"; }',
    'print_log_tail() { :; }',
    'ui_spin_clear() { :; }',
    'ui_rule() { printf "%*s" "$1" ""; }',
    'ui_spin_line() { printf "SPIN|%s|%s|%s|%s\\n" "$@"; }',
    'curl() { printf "HTTP 0.025 200"; }',
    'tput() { printf "48"; }',
    'export -f curl tput',
    functions,
    'get_apt_progress_percent() { printf ""; printf "APT_POLL\\n" >&2; }',
    'run_step "依存パッケージ取得 https://registry.npmjs.org/" -- bash -c "sleep 5" "npm ci" https://registry.npmjs.org/package.tgz',
    'rm -rf -- "$DLS_TEST_DIR"'
  ].join('\n');

  execFileSync(bash, ['-n'], { input: runner, encoding: 'utf8' });
  const output = execFileSync(bash, [], {
    encoding: 'utf8',
    input: runner,
    env: { ...process.env, PROJECT_DIR: path.join(__dirname, '..') },
    timeout: 30000
  });
  assert.match(output, /SPIN\|処理中\|[0-9]+\|[0-9]+\|HTTP 200 OK 25ms/);
  assert.match(output, /所要時間の目安: 約1〜5分/);
  const aptPolls = (output.match(/APT_POLL/g) || []).length;
  assert.ok(aptPolls >= 1, 'apt progress is polled');
  assert.ok(aptPolls <= 7, 'apt log is not parsed every animation frame');
});

test('NodeSourceコマンドとnpmから実際の通信確認先を選ぶ', () => {
  const start = install.indexOf('get_network_probe_url() {');
  const end = install.indexOf('\n# --- 時間のかかるコマンドの実行ラッパー ---', start);
  const helpers = install.slice(start, end);
  const getUrl = (args) => execFileSync(bash, [
    '-c',
    `${helpers}\nget_network_probe_url "$@"`,
    'probe',
    ...args
  ], { encoding: 'utf8' }).trim();
  const nodeSourceUrl = getUrl(['curl', '-fSL', 'https://deb.nodesource.com/setup_26.x', '|', 'sudo', 'bash']);
  const npmUrl = getUrl(['npm', 'ci']);
  assert.equal(nodeSourceUrl, 'https://deb.nodesource.com/');
  assert.equal(npmUrl, 'https://registry.npmjs.org/');
});

test('セットアップはconfig.envが無ければconfig.env.example全体をコピーする', () => {
  assert.match(install, /ensure_config_env\(\)[\s\S]*?if \[ ! -f "\$CONFIG_FILE" \][\s\S]*?cp "\$example" "\$CONFIG_FILE"/);
});

test('既存config.envにGAS_URLが無いか空なら設定例のGAS_URLを補う', () => {
  assert.match(install, /template_gas="\$\(read_config_value "\$example" GAS_URL\)"/);
  assert.match(install, /existing_gas="\$\(read_config_value "\$CONFIG_FILE" GAS_URL\)"/);
  assert.match(install, /if \[ -n "\$\{existing_gas\/\/\[\[:space:\]\]\/\}" \]/);
  assert.match(install, /END \{ print "GAS_URL=" gas_url \}/);
  assert.match(install, /chmod 600 "\$tmp"[\s\S]*?mv "\$tmp" "\$CONFIG_FILE"/);
});

test('サーバー起動前にconfig.envを確定する', () => {
  const setup = install.slice(install.indexOf('show_plan\nrun_time_reliability'));
  assert.match(setup, /if ! ensure_config_env; then[\s\S]*?exit 1[\s\S]*?fi\nensure_manual_server_timezone/);
  assert.ok(setup.indexOf('ensure_config_env') < setup.indexOf('for id in "${ORDER[@]}"'));
  assert.match(install, /apply_config_env\n\s+ensure_config_env \|\| return 1/);
  assert.match(install, /if ! run_wizard; then[\s\S]*?exit 1/);
});
