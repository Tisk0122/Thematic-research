'use strict';

// スプレッドシート同期は「ローカルの写し」ではなく「消えない記録」であること。
// ローカルDB側で自動削除された行(期限切れブラックリスト・期限切れユーザー管理など)が、
// 次回の同期でシートから消えてしまわないことを検証する。
// あわせて、行数不足で書き込みが失敗してシートが空になる回帰も防ぐ。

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

function createSheet({ cols = 12, maxRows = 30, rows = [] } = {}) {
  const data = new Map();
  const put = (row, col, value) => {
    const key = `${row},${col}`;
    if (value === '' || value === null || value === undefined) data.delete(key);
    else data.set(key, value);
  };
  rows.forEach((row, index) => row.forEach((value, col) => put(index + 2, col + 1, value)));

  const sheet = {
    maxRows,
    insertCalls: [],
    getMaxRows: () => sheet.maxRows,
    insertRowsAfter: (after, count) => {
      sheet.insertCalls.push({ after, count });
      sheet.maxRows += count;
    },
    getLastRow: () => {
      let last = 1;
      for (const key of data.keys()) last = Math.max(last, Number(key.split(',')[0]));
      return last;
    },
    getLastColumn: () => cols,
    getRange: (row, col, numRows = 1, numCols = 1) => ({
      getValues: () => Array.from({ length: numRows }, (_, r) =>
        Array.from({ length: numCols }, (_, c) => {
          const value = data.get(`${row + r},${col + c}`);
          return value === undefined ? '' : value;
        })),
      setValues: values => {
        values.forEach((valueRow, r) => valueRow.forEach((value, c) => put(row + r, col + c, value)));
      },
      clearContent: () => {
        for (let r = 0; r < numRows; r++) {
          for (let c = 0; c < numCols; c++) data.delete(`${row + r},${col + c}`);
        }
      },
      setBackground: () => sheet,
      setFontColor: () => sheet,
      setFontWeight: () => sheet,
      setNumberFormat: () => sheet
    }),
    rows: () => {
      const last = sheet.getLastRow();
      return Array.from({ length: Math.max(0, last - 1) }, (_, r) =>
        Array.from({ length: cols }, (_, c) => {
          const value = data.get(`${r + 2},${c + 1}`);
          return value === undefined ? '' : value;
        }));
    }
  };
  return sheet;
}

// ── GAS の _replace〜Sheet が受け取る「ローカルDBの1行」 ──────────────

function historyRecord(id, status) {
  return {
    id,
    name: `name-${id}`,
    grade: '1',
    className: '1',
    attendanceNumber: '01',
    email: `${id}@example.com`,
    deviceId: 'CB-01',
    dob: '2000-01-01',
    checkoutTime: '2026-10-01T00:00:00.000Z',
    sessionId: `sess-${id}`,
    returnTime: '2026-10-02T00:00:00.000Z',
    status
  };
}

function historySheetRow(id, status) {
  return [
    id, `name-${id}`, '1', '1', "'01", `'${id}@example.com`, 'CB-01', '2000-01-01',
    new Date('2026-10-01T00:00:00.000Z'), `sess-${id}`, new Date('2026-10-02T00:00:00.000Z'), status
  ];
}

function activeSheetRow(id) {
  return historySheetRow(id, '貸出中').slice(0, 10);
}

function blacklistRecord(email, createdAt, reason) {
  return { email, name: `name-${email}`, reason, createdAt, expiry: '2026-01-31', violations: 1 };
}

function blacklistSheetRow(email, createdAt, reason) {
  return [`'${email}`, `name-${email}`, reason, new Date(createdAt), '2026-01-31', 1];
}

function userRecord(email, name, overdueCount) {
  return { email, name, overdueCount, penaltyCount: 0, restrictedUntil: '' };
}

function userSheetRow(email, name, overdueCount) {
  return [`'${email}`, name, overdueCount, 0, ''];
}

function failureRecord(deviceId, reportedAt, loanId) {
  return { deviceId, reportedAt, name: `name-${deviceId}`, email: `${deviceId}@example.com`, resolvedAt: '', status: '故障中', loanId };
}

function failureSheetRow(deviceId, reportedAt, loanId) {
  return [deviceId, new Date(reportedAt), `name-${deviceId}`, `'${deviceId}@example.com`, '', '故障中', loanId];
}

function buildContext(sheet) {
  const context = {
    SHEET_ACTIVE: '貸出中',
    SHEET_HISTORY: '貸出記録',
    SHEET_BLACKLIST: 'ブラックリスト',
    SHEET_USERS: 'ユーザー管理',
    SHEET_FAILURES: '故障一覧',
    getSheet: () => sheet,
    sheetSafeText: value => {
      const s = String(value == null ? '' : value);
      return /^[=+\-@]/.test(s) ? "'" + s : s;
    },
    _formatActiveSheet: () => {},
    _formatHistorySheet: () => {},
    _formatBlacklistSheet: () => {},
    _formatUsersSheet: () => {},
    _formatFailuresSheet: () => {},
    console
  };
  vm.createContext(context);
  [
    '_clearSheetRows', '_sheetCellSignature', '_rowIsBlank', '_sheetDateSignature',
    '_mergePreservedRows', '_historyRowKey', '_blacklistRowKey', '_usersRowKey', '_failureRowKey',
    '_writeSheetData',
    '_replaceActiveSheet', '_replaceHistorySheet', '_replaceBlacklistSheet',
    '_replaceUsersSheet', '_replaceFailuresSheet'
  ].forEach(name => vm.runInContext(extractFunction(name), context));
  return context;
}

// ── 貸出記録 ──────────────────────────────────────────────────────────

test('貸出記録: ローカルから消えた過去の行はスプレッドシートに残る', () => {
  const sheet = createSheet({
    rows: [historySheetRow('a', '返却済'), historySheetRow('b', '返却済')]
  });
  const context = buildContext(sheet);

  // ローカルには b, c だけが残っている(a はDBから消えた想定)
  context._replaceHistorySheet([historyRecord('c', '返却済'), historyRecord('b', '返却済')], false);

  assert.deepEqual(sheet.rows().map(row => row[0]), ['c', 'b', 'a']);
});

test('貸出記録: 同じ同期を繰り返しても過去の行は重複しない', () => {
  const sheet = createSheet({ rows: [historySheetRow('a', '返却済')] });
  const context = buildContext(sheet);
  const incoming = [historyRecord('b', '返却済')];

  context._replaceHistorySheet(incoming, false);
  context._replaceHistorySheet(incoming, false);
  context._replaceHistorySheet(incoming, false);

  assert.deepEqual(sheet.rows().map(row => row[0]), ['b', 'a']);
});

test('貸出記録: ローカルが空になっても過去の行は残る', () => {
  const sheet = createSheet({
    rows: [historySheetRow('a', '返却済'), historySheetRow('b', '返却済')]
  });
  const context = buildContext(sheet);

  context._replaceHistorySheet([], false);

  assert.deepEqual(sheet.rows().map(row => row[0]), ['a', 'b']);
});

test('貸出記録: データ初期化を指示したシートだけは完全置換する', () => {
  const sheet = createSheet({
    rows: [historySheetRow('a', '返却済'), historySheetRow('b', '返却済')]
  });
  const context = buildContext(sheet);

  context._replaceHistorySheet([historyRecord('c', '返却済')], true);

  assert.deepEqual(sheet.rows().map(row => row[0]), ['c']);
});

test('貸出記録: データ初期化で空にしたときは過去の行も消える', () => {
  const sheet = createSheet({ rows: [historySheetRow('a', '返却済')] });
  const context = buildContext(sheet);

  context._replaceHistorySheet([], true);

  assert.equal(sheet.rows().length, 0);
});

test('貸出記録: 同じ記録の更新は別行にせず、最新の内容で置き換える', () => {
  const sheet = createSheet({ rows: [historySheetRow('a', '貸出中')] });
  const context = buildContext(sheet);

  context._replaceHistorySheet([historyRecord('a', '返却済')], false);

  const rows = sheet.rows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0][0], 'a');
  assert.equal(rows[0][11], '返却済');
});

test('貸出記録: シート上に重複した同じ記録があっても1行に畳む', () => {
  const sheet = createSheet({
    rows: [historySheetRow('a', '返却済'), historySheetRow('a', '返却済')]
  });
  const context = buildContext(sheet);

  context._replaceHistorySheet([historyRecord('b', '返却済')], false);

  assert.deepEqual(sheet.rows().map(row => row[0]), ['b', 'a']);
});

test('貸出記録: 空行(書式だけの行)は過去の記録として残さない', () => {
  // 13列目にだけメモがある行は、貸出記録の12列としては空行。
  const sheet = createSheet({
    cols: 13,
    rows: [historySheetRow('a', '返却済'), [...new Array(12).fill(''), 'メモ']]
  });
  const context = buildContext(sheet);

  context._replaceHistorySheet([historyRecord('b', '返却済')], false);

  assert.deepEqual(sheet.rows().map(row => row[0]), ['b', 'a']);
});

// ── 貸出中 ────────────────────────────────────────────────────────────

test('貸出中: 返却済みになった行は残さない(今の状態だけを映す)', () => {
  const sheet = createSheet({ cols: 10, rows: [activeSheetRow('a')] });
  const context = buildContext(sheet);

  context._replaceActiveSheet([]);

  assert.equal(sheet.rows().length, 0);
});

// ── ブラックリスト ────────────────────────────────────────────────────

test('ブラックリスト: 期限切れでローカルから消えた行もシートに残る', () => {
  const sheet = createSheet({
    cols: 6,
    rows: [
      blacklistSheetRow('old@example.com', '2026-01-01T00:00:00.000Z', '期限切れ'),
      blacklistSheetRow('keep@example.com', '2026-01-02T00:00:00.000Z', '継続中')
    ]
  });
  const context = buildContext(sheet);

  // ローカルでは期限切れの old@example.com が自動削除され、keep だけが残る
  context._replaceBlacklistSheet([
    blacklistRecord('keep@example.com', '2026-01-02T00:00:00.000Z', '継続中')
  ]);

  const emails = sheet.rows().map(row => String(row[0]).replace(/^'/, ''));
  assert.deepEqual(emails, ['keep@example.com', 'old@example.com']);
  assert.equal(sheet.rows()[1][2], '期限切れ');
});

test('ブラックリスト: 同じ人の再登録(登録日時が違う)は別の記録として残す', () => {
  const sheet = createSheet({
    cols: 6,
    rows: [blacklistSheetRow('a@example.com', '2026-01-01T00:00:00.000Z', '1回目')]
  });
  const context = buildContext(sheet);

  context._replaceBlacklistSheet([
    blacklistRecord('a@example.com', '2026-06-01T00:00:00.000Z', '2回目')
  ]);

  const rows = sheet.rows();
  assert.equal(rows.length, 2);
  assert.equal(rows[0][2], '2回目');
  assert.equal(rows[1][2], '1回目');
});

// ── ユーザー管理 ──────────────────────────────────────────────────────

test('ユーザー管理: 期限切れでローカルから消えた行もシートに残る', () => {
  const sheet = createSheet({
    cols: 5,
    rows: [
      userSheetRow('old@example.com', 'old', 1),
      userSheetRow('keep@example.com', 'keep', 0)
    ]
  });
  const context = buildContext(sheet);

  context._replaceUsersSheet([userRecord('keep@example.com', 'keep', 1)]);

  const emails = sheet.rows().map(row => String(row[0]).replace(/^'/, ''));
  assert.deepEqual(emails, ['keep@example.com', 'old@example.com']);
});

test('ユーザー管理: 延滞回数の更新は同じ行に反映し、行を増やさない', () => {
  const sheet = createSheet({ cols: 5, rows: [userSheetRow('a@example.com', 'a', 1)] });
  const context = buildContext(sheet);

  context._replaceUsersSheet([userRecord('a@example.com', 'a', 2)]);

  const rows = sheet.rows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0][2], 2);
});

// ── 故障一覧 ──────────────────────────────────────────────────────────

test('故障一覧: ローカルから消えた過去の故障記録もシートに残る', () => {
  const sheet = createSheet({
    cols: 7,
    rows: [failureSheetRow('CB-01', '2026-05-01T00:00:00.000Z', 'loan-1')]
  });
  const context = buildContext(sheet);

  context._replaceFailuresSheet([
    failureRecord('CB-02', '2026-06-01T00:00:00.000Z', 'loan-2')
  ]);

  assert.deepEqual(sheet.rows().map(row => row[0]), ['CB-02', 'CB-01']);
});

test('故障一覧: 同じ故障の状態更新は行を増やさない', () => {
  const sheet = createSheet({
    cols: 7,
    rows: [failureSheetRow('CB-01', '2026-05-01T00:00:00.000Z', 'loan-1')]
  });
  const context = buildContext(sheet);
  const resolved = failureRecord('CB-01', '2026-05-01T00:00:00.000Z', 'loan-1');
  resolved.status = '完了';
  resolved.resolvedAt = '2026-05-02T00:00:00.000Z';

  context._replaceFailuresSheet([resolved]);

  const rows = sheet.rows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0][5], '完了');
});

// ── 書き込み基盤(行数不足で空シートになる回帰の防止) ──────────────────

test('行数が足りないシートでも行を増やして全件書き込む', () => {
  const sheet = createSheet({ cols: 1, maxRows: 3 });
  const context = buildContext(sheet);

  context._writeSheetData(sheet, [['a'], ['b'], ['c'], ['d'], ['e']], 1);

  assert.deepEqual(sheet.rows().map(row => row[0]), ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(sheet.insertCalls, [{ after: 3, count: 3 }]);
});

test('前回より行が減ったときは、余った末尾の行を残さない', () => {
  const sheet = createSheet({ cols: 1, rows: [['a'], ['b'], ['c'], ['d']] });
  const context = buildContext(sheet);

  context._writeSheetData(sheet, [['x'], ['y']], 1);

  assert.deepEqual(sheet.rows().map(row => row[0]), ['x', 'y']);
});

test('2000行を超える履歴も分割して全件書き込む', () => {
  const sheet = createSheet({ cols: 1, maxRows: 10 });
  const context = buildContext(sheet);
  const values = Array.from({ length: 2001 }, (_, index) => [`id-${index}`]);

  context._writeSheetData(sheet, values, 1);

  const rows = sheet.rows();
  assert.equal(rows.length, 2001);
  assert.equal(rows[0][0], 'id-0');
  assert.equal(rows[2000][0], 'id-2000');
});

// ── 配線(syncFromLocal が実際にシート更新へ渡す値) ──────────────────────

function buildSyncFromLocalContext({ tokenMatches = true } = {}) {
  const calls = { history: [], others: 0 };
  const context = {
    _currentSyncToken: () => 'token',
    _normalizeToken: value => String(value == null ? '' : value),
    _timingSafeStringEqual: () => tokenMatches,
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    _replaceActiveSheet: () => { calls.others++; },
    _replaceHistorySheet: (rows, replaceAll) => { calls.history.push(replaceAll); },
    _replaceBlacklistSheet: () => { calls.others++; },
    _replaceUsersSheet: () => { calls.others++; },
    _replaceFailuresSheet: () => { calls.others++; },
    _recordSyncStatus: () => {},
    console
  };
  vm.createContext(context);
  vm.runInContext(extractFunction('syncFromLocal'), context);
  return { context, calls };
}

test('syncFromLocal は replaceHistory が true のときだけ貸出記録を完全置換する', () => {
  const { context, calls } = buildSyncFromLocalContext();
  const base = {
    token: 'token', active: [], history: [{ id: 'a' }],
    blacklist: [], users: [], failures: []
  };

  assert.equal(context.syncFromLocal(base).success, true);
  assert.equal(context.syncFromLocal(Object.assign({}, base, { replaceHistory: true })).success, true);

  assert.deepEqual(calls.history, [false, true]);
});

test('syncFromLocal はトークン不一致ならシートを一切更新しない', () => {
  const { context, calls } = buildSyncFromLocalContext({ tokenMatches: false });

  const result = context.syncFromLocal({ token: 'wrong', history: [{ id: 'a' }] });

  assert.equal(result.success, false);
  assert.deepEqual(calls.history, []);
  assert.equal(calls.others, 0);
});

// ── deleteHistoryEntry: GAS 側から手動削除 → 次の同期でも行が残る ──────

function buildDeleteContext() {
  // deleteHistoryEntry が使う getSheet・verifyPasscodeWithLockout をスタブ化する。
  let sheetData = null; // テスト側から差し替えられる
  const context = {
    SHEET_HISTORY: '貸出記録',
    getSheet: name => {
      if (name === '貸出記録') return sheetData;
      throw new Error(`unexpected sheet: ${name}`);
    },
    verifyPasscodeWithLockout: () => ({ ok: true }),
    console
  };
  vm.createContext(context);
  vm.runInContext(extractFunction('deleteHistoryEntry'), context);
  return { context, setSheet: sh => { sheetData = sh; } };
}

test('deleteHistoryEntry: GAS 側で手動削除した行は次の通常同期後もシートに残る', () => {
  // deleteHistoryEntry は getDataRange() を使うため、フル互換のシートスタブを用意する。
  // createSheet の代わりに独自スタブを組み立てる。
  const rawRows = [
    // ヘッダー行（index 0 = sheet row 1）
    ['記録ID', '名前', '学年', '学級', '出席番号', 'メール', '端末', '生年月日', '貸出日時', 'セッション', '返却日時', '状態'],
    // データ行
    historySheetRow('a', '返却済'),
    historySheetRow('b', '返却済'),
    historySheetRow('c', '返却済')
  ];

  const stubSheet = {
    getDataRange: () => ({
      getValues: () => rawRows.map(r => [...r])
    }),
    deleteRow: rowNum => {
      rawRows.splice(rowNum - 1, 1); // rowNum は 1-based
    }
  };

  // ① GAS deleteHistoryEntry で b を削除する。
  const { context: delCtx, setSheet } = buildDeleteContext();
  setSheet(stubSheet);
  const delResult = delCtx.deleteHistoryEntry({ passcode: '1234', id: 'b' });
  assert.equal(delResult.success, true, 'deleteHistoryEntry が成功する');

  // ② 削除後のシート: a, c だけが残っていることを確認。
  assert.deepEqual(
    rawRows.slice(1).map(r => r[0]),
    ['a', 'c'],
    'deleteHistoryEntry 後のシートに b が存在しない'
  );

  // ③ 削除後のシート状態を createSheet で再現する。
  const sheetAfterDelete = createSheet({
    rows: [
      historySheetRow('a', '返却済'),
      // b は削除済み
      historySheetRow('c', '返却済')
    ]
  });

  // ④ ローカルDB からは a, b, c が全員送られてくる（ローカルはまだ b を持っている）。
  const syncCtx = buildContext(sheetAfterDelete);
  syncCtx._replaceHistorySheet([
    historyRecord('a', '返却済'),
    historyRecord('b', '返却済'),
    historyRecord('c', '返却済')
  ], false);

  // ⑤ 通常同期後: b はローカルから届くので a, b, c の3行がシートに揃う。
  assert.deepEqual(
    sheetAfterDelete.rows().map(row => row[0]),
    ['a', 'b', 'c'],
    'ローカルから b が届いた場合、同期後にシートに b が存在する'
  );
});

test('deleteHistoryEntry: GAS 側で削除しローカルにも存在しない行は、次の同期後もシートには戻らない', () => {
  // ① GAS のシートに a, b の2行がある。
  const sheetAfterDelete = createSheet({
    rows: [
      historySheetRow('a', '返却済')
      // b は GAS 側で削除済み、かつローカルからも来ない
    ]
  });

  // ② ローカルDB は a だけを送信（b はローカルにも存在しない）。
  const syncCtx = buildContext(sheetAfterDelete);
  syncCtx._replaceHistorySheet([historyRecord('a', '返却済')], false);

  // ③ 通常同期後: a だけが残り、b は戻らない。
  assert.deepEqual(
    sheetAfterDelete.rows().map(row => row[0]),
    ['a'],
    'ローカルにも存在しない行はシートに現れない'
  );
});

test('deleteHistoryEntry: clearData (replaceAll: true) でシート上の孤立行も完全削除できる', () => {
  // ① GAS のシートに a, b の2行がある（b はローカルからは来ない孤立行）。
  const sheet = createSheet({
    rows: [
      historySheetRow('a', '返却済'),
      historySheetRow('b', '返却済') // ローカルには存在しない孤立行
    ]
  });

  // ② replaceAll: true で同期（全削除）。ローカルは a だけ送信。
  const syncCtx = buildContext(sheet);
  syncCtx._replaceHistorySheet([historyRecord('a', '返却済')], true);

  // ③ 完全置換後: a だけが残り、b も消える。
  assert.deepEqual(
    sheet.rows().map(row => row[0]),
    ['a'],
    'replaceAll: true のとき孤立行も削除される'
  );
});
