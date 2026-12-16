'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { handleAuditWriteRequest } = require('../lib/audit-write-api');

test('監査ログAPIは不正JSONやオブジェクト以外の本文を400で拒否する', async () => {
  let writes = 0;
  const options = { writeAuditLog: async () => { writes++; } };

  for (const body of ['{', 'null', '[]', '"text"']) {
    const result = await handleAuditWriteRequest({ ...options, body });
    assert.equal(result.status, 400, body);
    assert.equal(result.body.ok, false);
  }
  assert.equal(writes, 0);
});

test('監査ログ保存失敗はログに記録し、安全な500応答を返す', async () => {
  const logged = [];
  const result = await handleAuditWriteRequest({
    body: JSON.stringify({ action: 'checkout', detail: 'loan' }),
    writeAuditLog: async () => { throw new Error('C:\\private\\audit.jsonl'); },
    onError: error => logged.push(error.message)
  });

  assert.equal(result.status, 500);
  assert.equal(result.body.ok, false);
  assert.doesNotMatch(JSON.stringify(result.body), /private/);
  assert.deepEqual(logged, ['C:\\private\\audit.jsonl']);
});

test('監査ログ保存成功は200を返す', async () => {
  let entry;
  const result = await handleAuditWriteRequest({
    body: JSON.stringify({ action: 'checkout', detail: 'loan', target: 'CB-01' }),
    writeAuditLog: async (...args) => { entry = args; }
  });

  assert.equal(result.status, 200);
  assert.deepEqual(entry, ['checkout', 'loan', 'CB-01']);
});

test('HTTPサーバーは監査ログAPIを専用ハンドラーへ接続する', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const start = source.indexOf("method === 'POST' && url.pathname === '/api/audit'");
  const end = source.indexOf("url.pathname === '/api/remote-settings'", start);
  assert.ok(start !== -1 && end > start);
  const route = source.slice(start, end);
  assert.match(route, /handleAuditWriteRequest/);
  assert.match(route, /status, result\.body/);
});
