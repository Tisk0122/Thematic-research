'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const script = fs.readFileSync(path.join(root, 'scripts', 'production-check.sh'), 'utf8');
const launcher = fs.readFileSync(path.join(root, 'dls.sh'), 'utf8');
const installer = fs.readFileSync(path.join(root, 'scripts', 'install.sh'), 'utf8');
const startScript = fs.readFileSync(path.join(root, 'scripts', 'start.sh'), 'utf8');
const runServerScript = fs.readFileSync(path.join(root, 'scripts', 'run-server.sh'), 'utf8');
const bash = process.platform === 'win32'
  ? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe')
  : 'bash';

test('本番診断はテストDBを一時領域へ分離し、全テストに時間制限を設ける', () => {
  assert.match(script, /mktemp -d .*dls-prod-check/);
  assert.match(script, /LOCAL_DB_PATH="\$\{_TEST_TMP_DIR\}\/app\.db"/);
  assert.match(script, /--test-concurrency=1/);
  assert.match(script, /600s/);
  assert.match(script, /準備中: 本番データから分離したテスト専用DB/);
  assert.match(script, /実行中: npm test/);
});

test('本番診断は共通ターミナルUIで段階・詳細な確認状況を表示する', () => {
  assert.match(script, /source "\$\{PROJECT_DIR\}\/scripts\/ui-lib\.sh"/);
  assert.match(script, /TOTAL_SECTIONS=5/);
  assert.match(script, /確認中 \(\$\{SHELL_COUNT\}本目\)/);
  assert.match(script, /確認中 \(\$\{JS_COUNT\}本目\)/);
  assert.match(script, /better-sqlite3 @serialport\/parser-readline serialport/);
  assert.match(script, /必須パッケージが未導入またはロード不能です/);
  assert.match(script, /npm ci による依存パッケージの修復が完了/);
  assert.match(script, /--kill-after=10s 900s/);
  assert.match(script, /必須パッケージが不足しています: \$\{MISSING_NODE_MODULES\[\*\]\}/);
  const repairComplete = script.indexOf('npm ci による依存パッケージの修復が完了');
  const reloadCheck = script.indexOf('MISSING_NODE_MODULES=()\n  for package in "${REQUIRED_NODE_MODULES[@]}"', repairComplete);
  assert.ok(reloadCheck > repairComplete, '修復後に必須パッケージを再ロード検証すること');
  assert.match(script, /成功 \$\{PASS_COUNT\}  \|  スキップ \$\{SKIP_COUNT\}/);
});

test('本番診断は人間向け表示を維持しつつ --json で結果を構造化する', () => {
  assert.match(script, /--json\) JSON_MODE=1/);
  assert.match(script, /exec > >\(tee[\s\S]* >&2\) 2>&1/);
  assert.match(script, /json_escape\(\) \{/);
  assert.match(script, /printf '\{"status"/);
  assert.match(script, /"results":\[/);
  assert.match(script, /RESULT_STATUSES\[\$index\]/);
  assert.match(script, /RESULT_MESSAGES\[\$index\]/);

  const start = script.indexOf('json_escape() {');
  const end = script.indexOf('\nemit_json()', start);
  const helper = script.slice(start, end);
  const input = 'quote" slash\\ newline\nnext';
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dls-json-escape-'));
  const runner = path.join(directory, 'escape.sh');
  try {
    fs.writeFileSync(runner, `${helper}\njson_escape "$1"\n`);
    const escaped = execFileSync(bash, [runner, input], { encoding: 'utf8' });
    assert.equal(escaped, 'quote\\" slash\\\\ newline\\nnext');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('依存パッケージの導入中にダウンロード状況を詳細ログへ表示する', () => {
  assert.match(installer, /依存パッケージを確認・ダウンロード中（npm ci）/);
  assert.match(installer, /npm --prefix="\$\{PROJECT_DIR\}" ci --progress=true --loglevel=info/);
});

test('本番診断の稼働確認はlocalhostへの読み取り専用GETだけを使う', () => {
  assert.match(script, /curl --silent --output \/dev\/null/);
  assert.match(script, /http:\/\/127\.0\.0\.1:\$\{PORT\}\/api\/devices/);
  assert.doesNotMatch(script, /curl[^'\n]*(--request|--data|--upload-file)/);
  assert.doesNotMatch(script, /api\/kiosk\/exit|arduino\/open|remoteSettingsSubmit/);
});

test('統合メニューとCLIから本番診断を実行できる', () => {
  assert.match(launcher, /test\)\s+do_test; exit \$\? ;;/);
  assert.match(launcher, /ui_opt "test"\s+"安全診断・全テスト"/);
  assert.match(launcher, /scripts\/production-check\.sh/);
});

test('サービス起動と直接起動の前に同期トークン/GAS認証チェックを実行する', () => {
  assert.match(runServerScript, /scripts\/startup-check\.js/);
  assert.match(startScript, /scripts\/startup-check\.js/);
  assert.match(installer, /ensure_config_env/);
  const preflight = fs.readFileSync(path.join(root, 'lib', 'startup-check.js'), 'utf8');
  assert.match(preflight, /action', 'getSettings'/);
  assert.match(preflight, /persistSyncToken/);
  assert.match(preflight, /gasAuth\.ok/);
});
