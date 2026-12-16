'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'gas', 'Code.gs'), 'utf8');

function extractFunction(name) {
  const match = new RegExp('^function\\s+' + name + '\\s*\\(', 'm').exec(SOURCE);
  assert.ok(match, `${name} が gas/Code.gs に見つかりません`);
  const lines = SOURCE.slice(match.index).split('\n');
  const extracted = [];
  for (const line of lines) {
    extracted.push(line);
    if (line === '}') break;
  }
  return extracted.join('\n');
}

function createSheet() {
  const cells = {};
  let lastRow = 1;
  return {
    cells,
    getLastRow: () => lastRow,
    getMaxRows: () => 20,
    insertRowsAfter: () => {},
    appendRow: row => {
      row.forEach((value, index) => { cells[`1,${index + 1}`] = value; });
      lastRow = 1;
    },
    getRange: (row, col) => ({
      setValues: values => {
        values.forEach((valueRow, rowIndex) => {
          valueRow.forEach((value, colIndex) => {
            cells[`${row + rowIndex},${col + colIndex}`] = value;
          });
        });
        lastRow = Math.max(lastRow, row + values.length - 1);
      }
    })
  };
}

test('GAS同期状態シートは成功日時・試行日時・結果・エラーを記録する', () => {
  const sheet = createSheet();
  const store = new Map();
  let formatted = '2026/11/30 10:00:00';
  const context = {
    SHEET_SYNC_STATUS: '同期状態',
    SYNC_STATUS_LAST_SUCCESS_KEY: 'SYNC_STATUS_LAST_SUCCESS',
    SYNC_STATUS_LAST_ATTEMPT_KEY: 'SYNC_STATUS_LAST_ATTEMPT',
    SYNC_STATUS_LAST_RESULT_KEY: 'SYNC_STATUS_LAST_RESULT',
    SYNC_STATUS_LAST_ERROR_KEY: 'SYNC_STATUS_LAST_ERROR',
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: key => (store.has(key) ? store.get(key) : null),
        setProperty: (key, value) => { store.set(key, String(value)); }
      })
    },
    Session: { getScriptTimeZone: () => 'Asia/Tokyo' },
    Utilities: { formatDate: () => formatted },
    getSheet: () => sheet,
    console: { warn: () => {}, log: () => {}, error: () => {} }
  };
  vm.createContext(context);
  vm.runInContext(extractFunction('_recordSyncStatus'), context);

  context._recordSyncStatus('success', '');
  assert.equal(sheet.cells['2,1'], '最終成功日時');
  assert.equal(sheet.cells['2,2'], '2026/11/30 10:00:00');
  assert.equal(sheet.cells['3,2'], '2026/11/30 10:00:00');
  assert.equal(sheet.cells['4,2'], '成功');
  assert.equal(sheet.cells['5,2'], '');
  assert.equal(store.get('SYNC_STATUS_LAST_SUCCESS'), '2026/11/30 10:00:00');
  assert.equal(store.get('SYNC_STATUS_LAST_ERROR'), '');

  formatted = '2026/11/30 10:05:00';
  context._recordSyncStatus('failure', 'GASがHTTP 503を返しました');
  assert.equal(sheet.cells['2,2'], '2026/11/30 10:00:00', '失敗時も最終成功日時を保持する');
  assert.equal(sheet.cells['3,2'], '2026/11/30 10:05:00');
  assert.equal(sheet.cells['4,2'], '失敗');
  assert.equal(sheet.cells['5,2'], 'GASがHTTP 503を返しました');
  assert.equal(store.get('SYNC_STATUS_LAST_SUCCESS'), '2026/11/30 10:00:00');
  assert.equal(store.get('SYNC_STATUS_LAST_ERROR'), 'GASがHTTP 503を返しました');
});

test('syncFromLocalは成功・失敗の両方で同期状態を更新する', () => {
  assert.match(SOURCE, /_recordSyncStatus\('success', ''\)/);
  assert.match(SOURCE, /_recordSyncStatus\('failure', message\)/);
  assert.match(SOURCE, /_recordSyncStatus\('failure', e && e\.message/);
  assert.match(SOURCE, /SHEET_SYNC_STATUS/);
  assert.match(SOURCE, /SHEET_SYNC_STATUS,\n  \];/);
  assert.match(SOURCE, /name === SHEET_SYNC_STATUS/);
});
