'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

process.env.LOCAL_DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sy-')), 'test.db');
const db = require('../local-db/db');
const { createSyncJob, gatherSnapshot } = require('../local-db/sync');
const quiet = { warn() {}, error() {}, log() {} };

function stub(getReply) {
  return new Promise(resolve => {
    const state = { calls: 0 };
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        state.calls++;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(getReply()));
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, state, url: `http://127.0.0.1:${server.address().port}/` }));
  });
}

test('変更がなければ2回目はGASを呼ばず、force指定なら必ず送る', async () => {
  const s = await stub(() => ({ success: true }));
  const job = createSyncJob({ gasUrl: s.url, token: 't', logger: quiet });
  assert.equal((await job.runOnce()).success, true);
  assert.equal(s.state.calls, 1);
  const again = await job.runOnce();
  assert.equal(again.success, true);
  assert.equal(again.skipped, true);
  assert.equal(s.state.calls, 1);
  await job.runOnce({ force: true });
  assert.equal(s.state.calls, 2);
  s.server.close();
});

test('失敗後はバックオフ中GASを呼ばず、forceなら呼ぶ', async () => {
  const s = await stub(() => ({ success: false, message: 'NG' }));
  const job = createSyncJob({ gasUrl: s.url, token: 't', logger: quiet });
  assert.equal((await job.runOnce()).success, false);
  assert.equal(s.state.calls, 1);
  const r = await job.runOnce();
  assert.equal(r.skipped, true);
  assert.equal(s.state.calls, 1);
  await job.runOnce({ force: true });
  assert.equal(s.state.calls, 2);
  s.server.close();
});

test('同期の分析コールバックは結果区分だけを通知し、応答本文を渡さない', async () => {
  const s = await stub(() => ({ success: false, message: 'private upstream detail' }));
  const events = [];
  const job = createSyncJob({
    gasUrl: s.url,
    token: 't',
    logger: quiet,
    onResult: event => events.push(event)
  });
  await job.runOnce();
  assert.deepEqual(events, [{ trigger: 'scheduled', outcome: 'failure' }]);
  assert.equal(JSON.stringify(events).includes('private upstream detail'), false);
  s.server.close();
});

test('次回同期予定は変更直後のデバウンス実行を定期実行より優先する', () => {
  const job = createSyncJob({
    gasUrl: 'https://example.invalid/exec',
    token: 't',
    intervalMs: 60000,
    logger: quiet
  });
  const before = Date.now();
  assert.deepEqual(job.getSchedule(), {
    enabled: true,
    intervalMs: 60000,
    nextRunAt: null,
    running: false
  });

  job.requestSync();
  const scheduled = job.getSchedule();
  assert.ok(scheduled.nextRunAt >= before + 4900);
  assert.ok(scheduled.nextRunAt <= before + 5100);
  job.stop();
  assert.equal(job.getSchedule().nextRunAt, null);
});

test('同期が未設定なら次回同期予定を返さない', () => {
  const job = createSyncJob({ intervalMs: 60000, logger: quiet });
  assert.deepEqual(job.getSchedule(), {
    enabled: false,
    intervalMs: 60000,
    nextRunAt: null,
    running: false
  });
});

test('同期スナップショットは壊れた運用設定を正常な空値に変換しない', () => {
  db.prepare('INSERT INTO settings (id, data_json) VALUES (1, ?)').run('[]');
  assert.throws(() => gatherSnapshot(), /JSONオブジェクトではありません/);
});
