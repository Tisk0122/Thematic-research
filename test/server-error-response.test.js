'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { PassThrough } = require('node:stream');

const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

function loadReadBody() {
  const start = server.indexOf('function readBody(');
  const end = server.indexOf('\nfunction setCors(', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const context = { Buffer };
  vm.runInNewContext(`${server.slice(start, end)}\nglobalThis.readBody = readBody;`, context);
  return context.readBody;
}

test('予期しないAPI例外はサーバーログに記録し、内部メッセージを応答に含めない', () => {
  const logIndex = server.lastIndexOf("slog('ERROR', (e && e.message) || e);");
  assert.notEqual(logIndex, -1, 'HTTPリクエスト共通の例外ログが存在すること');
  const catchBody = server.slice(logIndex, server.indexOf('\n  }\n});', logIndex));

  assert.match(catchBody, /e\.status === 413 \|\| e\.status === 504/);
  assert.match(catchBody, /サーバー内部でエラーが発生しました。時間をおいて再度お試しください。/);
  assert.match(catchBody, /GASから時間内に応答がありませんでした。/);
  assert.match(catchBody, /送信するデータが大きすぎます。/);
  assert.match(catchBody, /json\(res, status, \{/);
  assert.doesNotMatch(catchBody, /json\(res,\s*500,\s*\{[^}]*error:\s*e\.message/);
});

test('中断されたリクエストを収束させ、応答済み接続への二重応答を防ぐ', () => {
  assert.match(server, /req\.once\('aborted', rejectAborted\)/);
  assert.match(server, /e\.code === 'REQUEST_ABORTED'/);
  assert.match(server, /if \(res\.writableEnded \|\| res\.destroyed\) return;/);
  assert.match(server, /if \(res\.headersSent\) \{\s*res\.destroy\(\);/);
});

test('リクエスト本文の読み込み中断は専用エラーで終了する', async () => {
  const request = new PassThrough();
  const reading = loadReadBody()(request);

  request.emit('aborted');

  await assert.rejects(reading, error => error.code === 'REQUEST_ABORTED');
});

test('readBody は呼び出し元が指定した上限を超えた本文を413で拒否する', async () => {
  const request = new PassThrough();
  const reading = loadReadBody()(request, { limit: 64 });

  request.end(Buffer.alloc(100, 0x61));

  await assert.rejects(reading, error =>
    error.status === 413 && error.code === 'PAYLOAD_TOO_LARGE');
});

test('チャンク境界で分割されたUTF-8マルチバイト文字が文字化けしない', async () => {
  const readBody = loadReadBody();
  const request = new PassThrough();
  const reading = readBody(request);
  const bytes = Buffer.from('貸出テスト', 'utf8');

  // 3バイト文字の途中でチャンクを分割する（文字列連結実装では U+FFFD になる）。
  request.write(bytes.subarray(0, 2));
  request.write(bytes.subarray(2, 5));
  request.write(bytes.subarray(5, 8));
  request.end(bytes.subarray(8));

  assert.equal(await reading, '貸出テスト');
});
