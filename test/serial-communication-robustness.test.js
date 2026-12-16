'use strict';

// ============================================================
// Arduino通信の安定化（応答の取り違え・ログ洪水・1秒ブロック）に対する回帰テスト
// ============================================================

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  encodeCommand,
  encodeLegacyCommand,
  findPendingReplyIndex,
  parseTaggedReply,
  replyMatchesCommand
} = require('../lib/serial-protocol');

const ROOT = path.join(__dirname, '..');
const SERVER = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const BRIDGE = fs.readFileSync(path.join(ROOT, 'serial-bridge.js'), 'utf8');
const SKETCH = fs.readFileSync(path.join(ROOT, 'arduino_sketch', 'arduino_sketch.ino'), 'utf8');

test('serial-protocol: 全扉状態(d)はJSON応答だけを受け付ける', () => {
  assert.equal(replyMatchesCommand('d', '{"doors":{}}'), true);
  assert.equal(replyMatchesCommand('d', 'ok'), false);
  assert.equal(replyMatchesCommand('d', 'open'), false);
});

test('serial-protocol: 扉状態(s)はopen/closed/unknownを受け付ける', () => {
  assert.equal(replyMatchesCommand('s', 'open'), true);
  assert.equal(replyMatchesCommand('s', 'closed'), true);
  assert.equal(replyMatchesCommand('s', 'unknown'), true);
  assert.equal(replyMatchesCommand('s', '{"doors":{}}'), false);
  assert.equal(replyMatchesCommand('s', 'ok'), false);
});

test('serial-protocol: 解錠・設定(o/u)はok/errだけを受け付ける', () => {
  assert.equal(replyMatchesCommand('o3', 'ok'), true);
  assert.equal(replyMatchesCommand('o3', 'err'), true);
  assert.equal(replyMatchesCommand('u1000,1000', 'ok'), true);
  assert.equal(replyMatchesCommand('u1000,1000', '{"doors":{}}'), false);
  assert.equal(replyMatchesCommand('u1000,1000', 'open'), false);
});

test('serial-protocol: 未知のコマンドは従来どおり受け入れる', () => {
  assert.equal(replyMatchesCommand('x', 'anything'), true);
  assert.equal(replyMatchesCommand('', 'anything'), true);
  assert.equal(replyMatchesCommand('d', null), false);
});

test('serial-protocol: 応答IDで再送・次コマンド間の遅延応答を区別する', () => {
  const firstId = '0123456789abcdef01234567';
  const secondId = '89abcdef0123456701234567';
  assert.deepEqual(parseTaggedReply(`${firstId}|ok`), {
    requestId: firstId,
    message: 'ok'
  });
  assert.equal(parseTaggedReply('ok'), null);
  assert.equal(parseTaggedReply('short|ok'), null);
  const pending = [
    { cmd: 'o2', requestId: secondId },
    { cmd: 'o3', requestId: firstId }
  ];
  assert.equal(findPendingReplyIndex(pending, firstId, 'ok'), 1);
  assert.equal(findPendingReplyIndex(pending, 'fedcba9876543210fedcba98', 'ok'), -1);
  assert.equal(findPendingReplyIndex(pending, firstId, 'open'), -1);
  assert.equal(findPendingReplyIndex([{ cmd: 'o3' }], null, 'ok'), 0);
  assert.equal(findPendingReplyIndex([{ cmd: 'o3' }, { cmd: 'o2' }], null, 'ok'), -1);
});

test('serial-protocol: 要求ID付きコマンドのチェックサムをフレーム全体に付ける', () => {
  const id = '0123456789abcdef01234567';
  const frame = encodeCommand('o3', id);
  const body = `o3@${id}`;
  const checksum = [...body].reduce((sum, character) => sum + character.charCodeAt(0), 0) % 16;
  assert.equal(frame, `${body}:${checksum.toString(16).toUpperCase()}\n`);
  assert.throws(() => encodeCommand('o3', 'invalid'), TypeError);
});

test('serial-protocol: 旧スケッチ向けの未タグコマンドをチェックサム付きで作る', () => {
  assert.equal(encodeLegacyCommand('u1000,1000'), 'u1000,1000:3\n');
  assert.equal(encodeLegacyCommand('o3'), 'o3:2\n');
  assert.throws(() => encodeLegacyCommand(null), TypeError);
});

test('server: Arduino応答はタグ付きIDとコマンド種別の両方で照合する', () => {
  assert.ok(SERVER.includes('findPendingReplyIndex(_pendingCallbacks, responseId, finalMsg)'),
    '受信した応答IDで保留要求を特定すること');
  assert.ok(SERVER.includes('requestId,\n      resolve: line =>'),
    '保留要求に一意の要求IDを保持すること');
  assert.ok(SERVER.includes('encodeCommand(cmd, requestId)'),
    'Arduino送信コマンドに要求IDを含めること');
});

test('server: serial-bridgeの診断ログ(stderr)をサーバーログへ転送する', () => {
  assert.ok(SERVER.includes("stdio: ['ignore', 'ignore', 'pipe']"),
    'stderrを捨てずにpipeすること');
  assert.ok(SERVER.includes("child.stderr.on('data'"),
    'stderrの内容をログへ転送すること');
});

test('serial-bridge: VID不明でもLinuxのArduinoシリアルパスを候補にする', () => {
  const start = BRIDGE.indexOf('function isArduinoLike(');
  const end = BRIDGE.indexOf('\nasync function detectPort()', start);
  assert.ok(start !== -1 && end > start);
  const context = {
    KNOWN_ARDUINO_VIDS: ['2341', '2a03', '1b4e', '1a86', '10c4', '0403', '303a', '2886', '1b4f']
  };
  require('node:vm').runInNewContext(
    `${BRIDGE.slice(start, end)}\nglobalThis.isArduinoLike = isArduinoLike;`,
    context
  );
  assert.equal(context.isArduinoLike({ path: '/dev/ttyACM0', vendorId: null }), true);
  assert.equal(context.isArduinoLike({ path: '/dev/ttyUSB0', vendorId: '' }), true);
  assert.equal(context.isArduinoLike({ path: '/dev/ttyAMA0', vendorId: null }), true);
  assert.equal(context.isArduinoLike({ path: '/dev/ttyS0', vendorId: null }), false);
});

test('serial-bridge: COMポートは排他ロックを使わず開く', () => {
  assert.match(BRIDGE, /baudRate: BAUD, autoOpen: false, lock: false/);
});

test('server/bridge: WindowsのCOM受信を壊さない制御ファイルで書込みを渡す', () => {
  assert.match(SERVER, /fs\.appendFileSync\(_serialControlFile, JSON\.stringify\(message\) \+ '\\n'\)/);
  assert.match(BRIDGE, /fs\.readFileSync\(CONTROL_FILE, 'utf8'\)/);
  assert.match(BRIDGE, /@serial-bridge-json:/);
});

test('server: 同一の再試行警告は抑制し、抑制件数を次回に報告する', () => {
  assert.ok(SERVER.includes('const SERIAL_RETRY_LOG_INTERVAL_MS = 60 * 1000;'),
    '抑制間隔を定義すること');
  assert.ok(SERVER.includes('_logSerialRetry(cmd, attempt, retries, e);'),
    '再試行時は専用ログ関数を使うこと');
  assert.ok(SERVER.includes('同種の警告を${suppressed}件抑制しました'),
    '抑制した件数を失わないこと');
  const resets = SERVER.match(/_serialRetryLog = \{ key: '', at: 0, suppressed: 0 \};/g) || [];
  assert.ok(resets.length >= 2, '再接続時に抑制状態をリセットすること');
});

test('server: 切断中は無意味な再試行をしない', () => {
  assert.ok(SERVER.includes('if (!_serialReady && !allowNotReady) break;'),
    '接続断時は再試行せず即座に終了すること');
});

test('server: 起動は固定待ちではなくArduinoのREADY信号を確認してから設定を送る', () => {
  assert.match(SERVER, /const startupReady = new Promise\(resolve => \{\s*_serialStartupReadyWaiter/);
  assert.match(SERVER, /const ready = await startupReady;/);
  assert.match(SERVER, /_armSerialStartupTimeout\(myGeneration\)/);
  assert.match(SERVER, /SERIAL_STARTUP_TIMEOUT_MS = 15000/);
  assert.match(SERVER, /pushDoorUnlockDurationsToArduino\(\{ allowNotReady: true, retries: 0 \}\)/);
  assert.match(SERVER, /trimmed\.startsWith\('\[READY\]'\)/);
  assert.match(SERVER, /trimmed === '\[READY\] コマンド待機中\.\.\.'/);
  assert.match(SERVER, /\? 'legacy'/);
  assert.match(SKETCH, /Serial\.println\(F\("\[READY\] コマンド待機中\.\.\."\)\)/);
});

test('server: 旧スケッチの未タグ応答を保留要求へ照合する', () => {
  assert.match(SERVER, /encodeLegacyCommand\(cmd\)/);
  assert.match(SERVER, /findPendingReplyIndex\(_pendingCallbacks, null, finalMsg\)/);
  assert.match(SKETCH, /sendWithChecksum\(String msg\)/);
  assert.match(SKETCH, /applyUnlockDurations\(cmd\.substring\(1\)\)/);
});

test('arduino: MCP未応答でもsetupを止めず、loopから再初期化する', () => {
  assert.doesNotMatch(SKETCH, /while \(!initOk\)/);
  assert.match(SKETCH, /initializeMcp\(i\);/);
  assert.match(SKETCH, /retryUnavailableMcps\(\);/);
  assert.match(SKETCH, /Serial\.println\(F\("\[READY\] コマンド待機中\.\.\."\)\)/);
  assert.match(SKETCH, /READY_BEACON_INTERVAL_MS = 2000/);
  assert.match(SKETCH, /millis\(\) - lastReadyBeaconAt >= READY_BEACON_INTERVAL_MS/);
});

test('server/bridge: 書き込み失敗は対応する保留要求を即時失敗させる', () => {
  assert.match(BRIDGE, /requestIdMatch = \/@\(\[a-f0-9\]\{24\}\):\[a-f0-9\]/i);
  assert.match(BRIDGE, /type: 'write_error',\s*requestId/);
  assert.match(SERVER, /const pendingIndex = _pendingCallbacks\.findIndex\(entry => entry\.requestId === msg\.requestId\)/);
  assert.match(SERVER, /error\.code = 'ARDUINO_WRITE_ERROR';\s*error\.uncertain = true;/);
});

test('server: 待機中の扉状態照会より解錠を優先し、解錠同士の順序は保つ', () => {
  const start = SERVER.indexOf('function serialSendRecv(');
  const end = SERVER.indexOf('\nasync function getAllDoorStatus(', start);
  assert.ok(start !== -1 && end > start, 'シリアルキュー投入処理が見つかること');

  const queue = [];
  const context = {
    _serialQueue: queue,
    _processSerialQueue() {}
  };
  require('node:vm').runInNewContext(
    `${SERVER.slice(start, end)}\nglobalThis.enqueue = serialSendRecv;`,
    context
  );
  context.enqueue('d');
  context.enqueue('o1');
  context.enqueue('o2');
  context.enqueue('u1000,1000');

  assert.deepEqual(queue.map(entry => entry.cmd), ['o1', 'o2', 'd', 'u1000,1000']);
});

