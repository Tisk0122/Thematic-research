'use strict';

// ローカルDBが誤って空になったときに、スプレッドシートの既存データを
// 消してしまわないためのガード(空同期の中断)の回帰テスト。
// シート側は過去の行を残すマージ方式だが、事故時は送信自体を止める。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

process.env.LOCAL_DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sync-guard-')), 'test.db');
const db = require('../local-db/db');
const { createSyncJob, getSyncStatus, resetEmptyGuard } = require('../local-db/sync');
const quiet = { warn() {}, error() {}, log() {} };

function stub() {
  return new Promise(resolve => {
    const state = { calls: 0 };
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        state.calls++;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true }));
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({
      server,
      state,
      url: `http://127.0.0.1:${server.address().port}/`
    }));
  });
}

test('主要データが全て空になったら同期を中断し、GASを呼ばない', async () => {
  // 直前まで実データがあった状態を作る
  db.prepare(`
    INSERT INTO sync_state (id, last_nonempty_count) VALUES (1, 5)
    ON CONFLICT(id) DO UPDATE SET last_nonempty_count = 5, empty_sync_blocked = 0
  `).run();

  const s = await stub();
  const job = createSyncJob({ gasUrl: s.url, token: 't', logger: quiet });

  const result = await job.runOnce({ force: true });

  assert.equal(result.success, false);
  assert.equal(result.blocked, true);
  assert.match(result.message, /全て空/);
  assert.equal(s.state.calls, 0, '空のスナップショットを送らない');
  assert.equal(getSyncStatus().empty_sync_blocked, 1);
  s.server.close();
});

test('データ初期化でガードを解除したら同期を再開する', async () => {
  resetEmptyGuard();
  assert.equal(getSyncStatus().empty_sync_blocked, 0);

  const s = await stub();
  const job = createSyncJob({ gasUrl: s.url, token: 't', logger: quiet });

  const result = await job.runOnce({ force: true });

  assert.equal(result.success, true);
  assert.equal(s.state.calls, 1);
  assert.equal(getSyncStatus().empty_sync_blocked, 0);
  s.server.close();
});
