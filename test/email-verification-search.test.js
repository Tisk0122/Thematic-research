'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const gasSource = fs.readFileSync(path.join(root, 'gas', 'Code.gs'), 'utf8');
const adminSource = fs.readFileSync(path.join(root, 'js', 'admin.js'), 'utf8');
const htmlSource = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');

function extractFunction(source, name) {
  const match = new RegExp('^(?:async\\s+)?function\\s+' + name + '\\s*\\(', 'm').exec(source);
  assert.ok(match, `${name} がソースに見つかりません`);
  const rest = source.slice(match.index);
  const end = rest.indexOf('\n}');
  assert.notEqual(end, -1, `${name} の終端が見つかりません`);
  return rest.slice(0, end + 2);
}

function runSearch(rows, params) {
  const context = {
    Date,
    SHEET_EMAIL_VERIFY: 'メールアドレス検証',
    getSheet(name) {
      assert.equal(name, 'メールアドレス検証');
      return {
        getLastRow: () => rows.length + 1,
        getRange(firstRow, firstColumn, rowCount, columnCount) {
          assert.equal(firstRow, 2);
          assert.equal(firstColumn, 1);
          assert.equal(rowCount, rows.length);
          assert.equal(columnCount, 7);
          return { getValues: () => rows };
        }
      };
    },
    normalizeEmail: value => String(value || '').replace(/^'/, '').trim().toLowerCase()
  };
  vm.createContext(context);
  vm.runInContext(extractFunction(gasSource, 'getEmailVerifications'), context);
  return context.getEmailVerifications(params);
}

test('メール確認検索は氏名・メールの部分一致を大文字小文字を区別せず最新順に返す', () => {
  const rows = [
    [new Date('2026-01-01T10:00:00Z'), '貸出', '山田 太郎', "'TARO@example.com", '送信成功', '本物', ''],
    [new Date('2026-01-02T10:00:00Z'), '返却', '佐藤 花子', 'hanako@example.com', '送信失敗', '本物ではない', 'invalid'],
    [new Date('2026-01-03T10:00:00Z'), '貸出', '山田 次郎', 'jiro@example.com', '送信成功', '本物', '']
  ];

  const byName = runSearch(rows, { query: '山田', limit: 10 });
  assert.equal(byName.total, 2);
  assert.deepEqual(Array.from(byName.records, record => record.name), ['山田 次郎', '山田 太郎']);
  assert.equal(byName.records[0].recordedAt, '2026-01-03T10:00:00.000Z');
  assert.equal(byName.hasMore, false);

  const byEmail = runSearch(rows, { query: 'HANAKO@EXAMPLE', limit: 10 });
  assert.equal(byEmail.total, 1);
  assert.equal(byEmail.records[0].email, 'hanako@example.com');
});

test('メール確認検索は上限を適用し、続きの有無と総件数を返す', () => {
  const rows = Array.from({ length: 505 }, (_, i) => [
    new Date(Date.UTC(2026, 0, 1, 0, i)), '貸出', `生徒${i}`, `user${i}@example.com`,
    '送信成功', '本物', ''
  ]);
  const result = runSearch(rows, { limit: 2 });
  assert.equal(result.total, 505);
  assert.equal(result.records.length, 2);
  assert.equal(result.records[0].name, '生徒504');
  assert.equal(result.records[1].name, '生徒503');
  assert.equal(result.hasMore, true);

  const capped = runSearch(rows, { limit: 999 });
  assert.equal(capped.records.length, 500);
  assert.equal(capped.hasMore, true);
});

test('空のメール確認シートは空結果を返す', () => {
  const result = runSearch([], { query: 'example.com' });
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    success: true, records: [], total: 0, hasMore: false
  });
});

test('管理画面はメール確認を管理者向けに表示し、POSTで検索する', async () => {
  const calls = [];
  const input = { value: 'sample@example.com' };
  const summary = { textContent: '' };
  const context = {
    document: {
      activeElement: null,
      getElementById(id) {
        if (id === 'email-verification-search') return input;
        if (id === 'email-verification-summary') return summary;
        return null;
      }
    },
    apiJson: async (...args) => {
      calls.push(args);
      return { success: true, records: [], total: 0, hasMore: false };
    },
    renderEmailVerifications() {},
    window: { __adminImeComposing: false }
  };
  vm.createContext(context);
  vm.runInContext([
    extractFunction(adminSource, 'isAdminImeComposing'),
    extractFunction(adminSource, 'isViewTextFieldFocused'),
    extractFunction(adminSource, 'shouldDeferViewRender'),
    extractFunction(adminSource, 'loadEmailVerifications')
  ].join('\n\n'), context);
  await context.loadEmailVerifications();

  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], '/api/gas');
  assert.equal(calls[0][1].method, 'POST');
  assert.deepEqual(JSON.parse(calls[0][1].body), {
    action: 'getEmailVerifications', query: 'sample@example.com', limit: 200
  });
  assert.match(htmlSource, /data-view="email-verifications"/);
  assert.match(htmlSource, /メールボックスの存在・受信・本人の利用を保証するものではありません/);
});
