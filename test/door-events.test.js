'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createDoorEventRecorder, DEFAULT_EXPECT_WINDOW_MS } = require('../lib/door-events');

function createHarness(start = 1_000_000) {
  let current = start;
  const writes = [];
  const recorder = createDoorEventRecorder({
    audit: (action, detail, target) => writes.push({ action, detail, target }),
    now: () => current,
    expectWindowMs: 30000
  });
  return {
    recorder,
    writes,
    advance: ms => { current += ms; },
    current: () => current
  };
}

test('解錠指示後の開放は「扉開放」として一度だけ記録する', () => {
  const { recorder, writes } = createHarness();
  recorder.observe('CB-01', 'closed', { initial: true });
  assert.equal(writes.length, 0);

  recorder.expectUnlock('CB-01');
  recorder.observe('CB-01', 'open', { openedAt: 1_000_000 });
  recorder.observe('CB-01', 'open', { openedAt: 1_000_000 });

  assert.equal(writes.length, 1);
  assert.equal(writes[0].action, '扉開放');
  assert.equal(writes[0].target, 'CB-01');
});

test('解錠指示のない開放は「物理解錠」として記録する', () => {
  const { recorder, writes } = createHarness();
  recorder.observe('CB-02', 'closed', { initial: true });
  recorder.observe('CB-02', 'open', { openedAt: 1_000_000 });

  assert.equal(writes.length, 1);
  assert.equal(writes[0].action, '物理解錠');
  assert.match(writes[0].detail, /解錠指示なし/);
  assert.match(writes[0].detail, /手動解錠/);
});

test('解錠指示から時間が経過した開放は手動解錠として扱う', () => {
  const { recorder, writes, advance } = createHarness();
  recorder.expectUnlock('CB-03');
  advance(DEFAULT_EXPECT_WINDOW_MS + 1000);
  recorder.observe('CB-03', 'open', { openedAt: 1_000_000 });

  assert.equal(writes.at(-1).action, '物理解錠');
});

test('扉が閉じたら開放時間つきで「扉閉鎖」を記録する', () => {
  const { recorder, writes, advance } = createHarness();
  recorder.observe('CB-04', 'closed', { initial: true });
  recorder.expectUnlock('CB-04');
  recorder.observe('CB-04', 'open', { openedAt: 1_000_000 });
  advance(12_000);
  recorder.observe('CB-04', 'closed', { openedAt: 1_000_000 });

  assert.equal(writes.at(-1).action, '扉閉鎖');
  assert.match(writes.at(-1).detail, /約12秒/);
});

test('起動時に開いていた扉は記録し、閉じていた扉は記録しない', () => {
  const openHarness = createHarness();
  openHarness.recorder.observe('CB-05', 'open', { initial: true });
  assert.equal(openHarness.writes.length, 1);
  assert.match(openHarness.writes[0].detail, /起動/);

  const closedHarness = createHarness();
  closedHarness.recorder.observe('CB-06', 'closed', { initial: true });
  assert.equal(closedHarness.writes.length, 0);
});

test('監査ログの書き込みに失敗しても扉監視は止めない', () => {
  const recorder = createDoorEventRecorder({ audit: () => { throw new Error('write failed'); } });
  assert.doesNotThrow(() => recorder.observe('CB-07', 'open', { openedAt: 1_000_000 }));
});
