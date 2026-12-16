'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const syncSource = fs.readFileSync(path.join(root, 'local-db', 'sync.js'), 'utf8');
const gasSource = fs.readFileSync(path.join(root, 'gas', 'Code.gs'), 'utf8');

function extractFunction(source, name) {
  const match = new RegExp('^function\\s+' + name + '\\s*\\(', 'm').exec(source);
  assert.ok(match, `${name} was not found`);
  const end = source.indexOf('\n}', match.index);
  assert.notEqual(end, -1, `${name} end was not found`);
  return source.slice(match.index, end + 2);
}

test('同期スナップショットは通常の貸出APIにDOBを含めず、確定履歴から貸出中シート用DOBを付与する', () => {
  const db = {
    prepare(sql) {
      if (sql.includes('FROM blacklist')) return { all: () => [] };
      if (sql.includes('FROM users')) return { all: () => [] };
      throw new Error(`Unexpected SQL: ${sql}`);
    }
  };
  const lending = {
    getLoans: () => ({
      success: true,
      loans: [
        { id: 'loan-1', name: '生徒', email: 'student@example.test', deviceId: 'CB-01', isPrepared: false },
        { id: 'pending', name: '準備中', deviceId: 'CB-02', isPrepared: true }
      ]
    }),
    getHistory: () => ({
      history: [{ id: 'loan-1', dob: '2012-03-04' }]
    }),
    getFailures: () => ({ failures: [] }),
    getSettings: () => ({ success: true, settings: {} })
  };
  const context = {
    db,
    require: (name) => {
      assert.equal(name, './lending');
      return lending;
    }
  };
  vm.runInNewContext(`${extractFunction(syncSource, 'gatherSnapshot')}\nglobalThis.gather = gatherSnapshot;`, context);

  const snapshot = context.gather();
  assert.equal(snapshot.active.length, 1);
  assert.equal(snapshot.active[0].dob, '2012-03-04');
  assert.equal(snapshot.history[0].dob, '2012-03-04');
  assert.equal(Object.hasOwn(lending.getLoans().loans[0], 'dob'), false);
});

test('GASは同期された貸出中レコードの生徒情報・生年月日を列順に書き込む', () => {
  let written;
  const sheet = {
    getRange: () => ({ setValues: (values) => { written = values; } })
  };
  const context = {
    SHEET_ACTIVE: '貸出中',
    getSheet: () => sheet,
    // 実際の書き込みは _writeSheetData が担うため、ここでは受け取った行を記録する。
    _writeSheetData: (sh, values) => { written = values; },
    _formatActiveSheet: () => {},
    sheetSafeText: (value) => value
  };
  vm.runInNewContext(`${extractFunction(gasSource, '_replaceActiveSheet')}\nglobalThis.replaceActive = _replaceActiveSheet;`, context);

  context.replaceActive([{
    id: 'loan-1',
    name: '生徒',
    grade: '2年生',
    className: 'B',
    attendanceNumber: '01',
    email: 'student@example.test',
    deviceId: 'CB-01',
    dob: '2012-03-04',
    checkoutTime: '2026-10-13T01:00:00.000Z',
    sessionId: 'session-1'
  }]);

  assert.equal(written[0][2], '2年生');
  assert.equal(written[0][3], 'B');
  assert.equal(written[0][4], "'01");
  assert.equal(written[0][5], "'student@example.test");
  assert.equal(written[0][7], '2012-03-04');
});
