'use strict';

// ローカルで「全履歴削除」をしたときだけ、貸出記録シートを完全置換する。
// 通常の同期は過去の行を残す(マージ)ため、その指示の保存・解除・
// 失敗時の保持を検証する。指示は再起動で失われないよう DB に保存する。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

process.env.LOCAL_DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sync-history-replace-')), 'test.db');
const db = require('../local-db/db');
const LDB = require('../local-db/lending');
const { createSyncJob, requestHistoryReplace, isHistoryReplacePending } = require('../local-db/sync');
const quiet = { warn() {}, error() {}, log() {} };

test.after(() => {
  db.close();
  fs.rmSync(path.dirname(process.env.LOCAL_DB_PATH), { recursive: true, force: true });
});

// 同期対象が空にならないよう1件だけ履歴を入れておく
// (空ガードの判定に引っかからないようにするため)。
db.prepare(`
  INSERT INTO history (id, name, device_id, checkout_time, status)
  VALUES ('h1', 'A', 'CB-01', '2026-01-01T00:00:00.000Z', '返却済')
`).run();

function stub(getReply) {
  return new Promise(resolve => {
    const state = { calls: 0, bodies: [] };
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', chunk => { raw += chunk; });
      req.on('end', () => {
        state.calls++;
        state.bodies.push(raw ? JSON.parse(raw) : null);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(getReply()));
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({
      server,
      state,
      url: `http://127.0.0.1:${server.address().port}/`
    }));
  });
}

test('通常の同期は replaceHistory を送らない', async () => {
  const s = await stub(() => ({ success: true }));
  const job = createSyncJob({ gasUrl: s.url, token: 't', logger: quiet });

  await job.runOnce({ force: true });

  assert.equal(Object.hasOwn(s.state.bodies[0], 'replaceHistory'), false);
  assert.equal(isHistoryReplacePending(), false);
  s.server.close();
});

test('指示は保存され、再起動相当の新しいジョブでも送られ、成功後に解除される', async () => {
  const s = await stub(() => ({ success: true }));

  requestHistoryReplace();
  assert.equal(isHistoryReplacePending(), true, '指示はDBに保存される');

  // 再起動相当: 新しいジョブでもDBから指示を読み直す
  const job = createSyncJob({ gasUrl: s.url, token: 't', logger: quiet });
  const sent = await job.runOnce();
  assert.equal(sent.success, true);
  assert.equal(s.state.bodies[0].replaceHistory, true);
  assert.equal(isHistoryReplacePending(), false, '成功したら解除する');

  // 変更なしの次回は送信しない
  const skipped = await job.runOnce();
  assert.equal(skipped.skipped, true);
  assert.equal(s.state.calls, 1);
  s.server.close();
});

test('送信に失敗したら指示を保持し、次回も送る', async () => {
  let reply = { success: false, message: 'NG' };
  const s = await stub(() => reply);
  const job = createSyncJob({ gasUrl: s.url, token: 't', logger: quiet });

  requestHistoryReplace();
  await job.runOnce({ force: true });
  assert.equal(s.state.bodies[0].replaceHistory, true);
  assert.equal(isHistoryReplacePending(), true, '失敗時は指示を残す');

  reply = { success: true };
  await job.runOnce({ force: true });
  assert.equal(s.state.bodies[1].replaceHistory, true);
  assert.equal(isHistoryReplacePending(), false);

  await job.runOnce({ force: true });
  assert.equal(Object.hasOwn(s.state.bodies[2], 'replaceHistory'), false);
  s.server.close();
});

test('全履歴削除と空同期ガード解除・完全置換指示を同一トランザクションで行う', () => {
  db.prepare(`
    INSERT INTO sync_state (id, last_nonempty_count, empty_sync_blocked, pending_history_replace)
    VALUES (1, 10, 1, 0)
    ON CONFLICT(id) DO UPDATE SET
      last_nonempty_count = 10,
      empty_sync_blocked = 1,
      pending_history_replace = 0
  `).run();

  const result = LDB.clearData({ passcode: 'authenticated', target: 'history' });
  assert.equal(result.success, true);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM history').get().count, 0);
  assert.deepEqual(
    db.prepare('SELECT last_nonempty_count, empty_sync_blocked, pending_history_replace FROM sync_state WHERE id = 1').get(),
    { last_nonempty_count: 0, empty_sync_blocked: 0, pending_history_replace: 1 }
  );
});
