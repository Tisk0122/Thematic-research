'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const adminHtml = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');
const adminJs = fs.readFileSync(path.join(root, 'js', 'admin.js'), 'utf8');
const cspBindings = fs.readFileSync(path.join(root, 'js', 'csp-bindings.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(root, 'js', 'app.js'), 'utf8');
const localLendingSource = fs.readFileSync(path.join(root, 'local-db', 'lending.js'), 'utf8');
const gasSource = fs.readFileSync(path.join(root, 'gas', 'Code.gs'), 'utf8');

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} was not found`);
  const end = source.indexOf('\n}', start);
  assert.notEqual(end, -1, `${name} end was not found`);
  return source.slice(start, end + 2);
}

test('管理者の履歴編集画面は学年・学級・出席番号を表示して読み書きする', () => {
  for (const id of ['eh-grade', 'eh-class-name', 'eh-attendance-number']) {
    assert.match(adminHtml, new RegExp(`id="${id}"`));
    assert.match(adminJs, new RegExp(`getElementById\\('${id}'\\)`));
  }
  assert.match(adminJs, /grade:\s*document\.getElementById\('eh-grade'\)\.value\.trim\(\)/);
  assert.match(adminJs, /className:\s*document\.getElementById\('eh-class-name'\)\.value\.trim\(\)/);
  assert.match(adminJs, /attendanceNumber:\s*document\.getElementById\('eh-attendance-number'\)\.value\.trim\(\)/);
  assert.match(adminHtml, /<th>学年・学級・出席番号<\/th>/);
  assert.match(adminJs, /record\.attendanceNumber/);
  assert.match(adminJs, /l\.grade, l\.className, l\.attendanceNumber/);
  assert.match(adminJs, /h\.grade, h\.className, h\.attendanceNumber/);
  assert.doesNotMatch(adminHtml, /CSVエクスポート/);
  assert.doesNotMatch(cspBindings, /exportTableCsv/);
  assert.match(indexHtml, /id="co-confirm-student-info"/);
  assert.match(indexHtml, /<span class="checkout-identity-label">学年・学級・出席番号<\/span>/);
  assert.match(appJs, /\$\{_checkoutData\.grade\}・\$\{formatClassName\(_checkoutData\.className\)\}・\$\{_checkoutData\.attendanceNumber\}番/);
  assert.match(adminJs, /function _formatClassName\(className\)/);
  const context = {};
  vm.runInNewContext(
    `${extractFunction(adminJs, '_formatClassName')}
     ${extractFunction(adminJs, '_studentRecordLabel')}
     globalThis.studentLabel = _studentRecordLabel;`,
    context
  );
  assert.equal(context.studentLabel({ className: '2' }), '2組');
  assert.equal(context.studentLabel({ className: 'B' }), 'B級');

  const appContext = {};
  vm.runInNewContext(
    `${extractFunction(appJs, 'formatClassName')} globalThis.format = formatClassName;`,
    appContext
  );
  assert.equal(appContext.format('3'), '3組');
  assert.equal(appContext.format('C'), 'C級');
});

test('ローカルDBの履歴編集は生徒情報を保存し、出席番号を2桁化する', () => {
  let updateArgs;
  const row = {
    name: '旧氏名',
    email: 'old@example.test',
    device_id: 'CB-01',
    dob: '',
    grade: '1年生',
    class_name: 'A',
    attendance_number: '03',
    checkout_time: '2025-01-01T00:00:00.000Z',
    return_time: '2025-01-02T00:00:00.000Z',
    status: '返却済'
  };
  const context = {
    db: {
      prepare(sql) {
        if (sql.includes('FROM active_loans')) return { get: () => undefined };
        if (sql.includes('FROM history')) return { get: () => row };
        if (sql.includes('UPDATE history')) return { run: (...args) => { updateArgs = args; } };
        throw new Error(`Unexpected SQL: ${sql}`);
      }
    },
    normalizeEmail: value => String(value || '').trim().toLowerCase(),
    normalizeDob: value => value || ''
  };
  vm.runInNewContext(
    `${extractFunction(localLendingSource, 'editHistoryEntry')}\nglobalThis.edit = editHistoryEntry;`,
    context
  );

  assert.equal(context.edit({
    id: 'history-1',
    grade: '2年生',
    className: 'B',
    attendanceNumber: '1'
  }).success, true);
  assert.equal(updateArgs[4], '2年生');
  assert.equal(updateArgs[5], 'B');
  assert.equal(updateArgs[6], '01');
});

test('GASの履歴編集は生徒情報を列位置どおり更新し、出席番号を文字列で保持する', () => {
  const values = [['id'], ['history-1']];
  const written = new Map();
  const formats = [];
  const sheet = {
    getDataRange: () => ({ getValues: () => values }),
    getRange(row, column) {
      return {
        setNumberFormat(format) {
          formats.push([row, column, format]);
          return this;
        },
        setValue(value) {
          written.set(column, value);
          return this;
        }
      };
    }
  };
  const context = {
    verifyPasscodeWithLockout: () => ({ ok: true }),
    getSheet: () => sheet,
    SHEET_HISTORY: '貸出記録',
    normalizeEmail: value => String(value || '').trim().toLowerCase()
  };
  vm.runInNewContext(
    `${extractFunction(gasSource, 'editHistoryEntry')}\nglobalThis.edit = editHistoryEntry;`,
    context
  );

  const result = context.edit({
    id: 'history-1',
    grade: '2年生',
    className: 'B',
    attendanceNumber: '1'
  });
  assert.equal(result.success, true);
  assert.equal(written.get(3), '2年生');
  assert.equal(written.get(4), 'B');
  assert.equal(written.get(5), "'01");
  assert.deepEqual(formats, [[2, 5, '@']]);

  written.clear();
  const invalid = context.edit({ id: 'history-1', grade: '3年生', attendanceNumber: '100' });
  assert.equal(invalid.success, false);
  assert.equal(written.size, 0);
});
