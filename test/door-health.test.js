'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { DOOR_OPEN_CONFIRMATION_TIMEOUT_MS, createDoorHealthTracker } = require('../door-health');
const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

function extractFunction(source, name) {
  const match = new RegExp('^function\\s+' + name + '\\s*\\(', 'm').exec(source);
  assert.ok(match, `${name} が見つかりません`);
  const end = source.indexOf('\n}', match.index);
  assert.notEqual(end, -1, `${name} の終端が見つかりません`);
  return source.slice(match.index, end + 2);
}

function createFakeTimers() {
  const timers = new Map();
  let nextId = 0;

  return {
    timers,
    setTimeoutFn(callback, delay) {
      const timer = { id: ++nextId, callback, delay, unref() {} };
      timers.set(timer.id, timer);
      return timer;
    },
    clearTimeoutFn(timer) {
      timers.delete(timer.id);
    },
    async runNext() {
      const [id, timer] = timers.entries().next().value || [];
      if (!timer) return;
      timers.delete(id);
      await timer.callback();
    }
  };
}

test('解錠応答後も扉センサーが開放を確認できなければ異常として記録する', async () => {
  const clock = createFakeTimers();
  const changes = [];
  const tracker = createDoorHealthTracker({
    readDoorState: async () => 'closed',
    onChange: () => changes.push(true),
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    now: () => Date.parse('2026-11-20T00:00:00.000Z')
  });

  tracker.expectOpen('CB-01');
  assert.equal(clock.timers.values().next().value.delay, DOOR_OPEN_CONFIRMATION_TIMEOUT_MS);
  await clock.runNext();

  assert.deepEqual(tracker.getIssues(), [{
    deviceId: 'CB-01',
    reason: '解錠後15秒以内に扉が開いたことを確認できませんでした',
    detectedAt: '2026-11-20T00:00:00.000Z'
  }]);
  assert.equal(changes.length, 1);
});

test('実際の開扉を検知したら保留中の確認と同じ扉の異常を解除する', () => {
  const clock = createFakeTimers();
  const tracker = createDoorHealthTracker({
    readDoorState: async () => 'closed',
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn
  });

  tracker.recordFailure('CB-01', 'Arduinoの応答タイムアウト');
  tracker.expectOpen('CB-01');
  tracker.observeDoorState('CB-01', 'open');

  assert.deepEqual(tracker.getIssues(), []);
  assert.equal(clock.timers.size, 0);
});

test('開放確認の状態取得中に開扉イベントが来ても古い結果で異常を再登録しない', async () => {
  const clock = createFakeTimers();
  let resolveDoorState;
  const tracker = createDoorHealthTracker({
    readDoorState: () => new Promise(resolve => { resolveDoorState = resolve; }),
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn
  });

  tracker.expectOpen('CB-01');
  const checking = clock.runNext();
  tracker.observeDoorState('CB-01', 'open');
  resolveDoorState('closed');
  await checking;

  assert.deepEqual(tracker.getIssues(), []);
});

test('扉ごとに異常を分離し、状態確認に失敗した場合も異常を記録する', async () => {
  const clock = createFakeTimers();
  const tracker = createDoorHealthTracker({
    readDoorState: async () => { throw new Error('状態取得エラー'); },
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn
  });

  tracker.recordFailure('CB-02', '解錠拒否');
  tracker.expectOpen('CB-01');
  await clock.runNext();
  tracker.observeDoorState('CB-01', 'closed');

  assert.deepEqual(tracker.getIssues().map(issue => [issue.deviceId, issue.reason]), [
    ['CB-02', '解錠拒否'],
    ['CB-01', '解錠後の扉状態を確認できませんでした: 状態取得エラー']
  ]);
});

test('保存済みの扉異常は再起動後も残り、実際の開扉で解除される', () => {
  const savedIssues = [{
    deviceId: 'CB-01',
    reason: 'Arduinoの応答タイムアウト',
    detectedAt: '2026-11-20T00:00:00.000Z'
  }];
  const changes = [];
  const tracker = createDoorHealthTracker({
    readDoorState: async () => 'closed',
    initialIssues: savedIssues,
    onChange: issues => changes.push(issues)
  });

  assert.deepEqual(tracker.getIssues(), savedIssues);
  tracker.observeDoorState('CB-01', 'open');

  assert.deepEqual(tracker.getIssues(), []);
  assert.deepEqual(changes, [[]]);
});

test('扉異常の永続ファイルは有効な端末の状態だけを復元する', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'door-health-state-'));
  const statePath = path.join(tempDir, 'door-health.json');
  const context = {
    fs,
    process: { pid: 12345 },
    DOOR_HEALTH_FILE: statePath,
    ALL_DEVICES: ['CB-01'],
    slog() {}
  };

  try {
    vm.runInNewContext(
      `${extractFunction(serverSource, '_readDoorHealthIssues')}\n` +
      `${extractFunction(serverSource, '_persistDoorHealthIssues')}\n` +
      'globalThis.readIssues = _readDoorHealthIssues;\n' +
      'globalThis.persistIssues = _persistDoorHealthIssues;',
      context
    );

    const saved = [{
      deviceId: 'CB-01',
      reason: '扉が開きませんでした',
      detectedAt: '2026-11-20T00:00:00.000Z'
    }];
    context.persistIssues(saved);
    assert.deepEqual(JSON.parse(JSON.stringify(context.readIssues())), saved);

    context.persistIssues([...saved, {
      deviceId: 'unknown',
      reason: '不明な端末',
      detectedAt: '2026-11-20T00:00:00.000Z'
    }]);
    assert.deepEqual(JSON.parse(JSON.stringify(context.readIssues())), saved);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
