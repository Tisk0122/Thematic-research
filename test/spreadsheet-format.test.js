'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'gas', 'Code.gs'), 'utf8');

function functionBody(name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} が見つかる`);
  const end = source.indexOf('\nfunction ', start + 1);
  return source.slice(start, end === -1 ? source.length : end);
}

test('すべての表示シートが共通の幅・折り返し・行高設定を使用する', () => {
  const standardStyle = functionBody('_applyStandardSheetStyle');
  assert.match(standardStyle, /\.setWrapStrategy\(SpreadsheetApp\.WrapStrategy\.CLIP\)/);
  assert.match(standardStyle, /\.setHorizontalAlignment\('center'\)/);
  assert.match(standardStyle, /setFontFamily\('Noto Sans JP, Arial, sans-serif'\)/);
  assert.match(standardStyle, /setRowHeight\(1,\s*46\)/);
  assert.match(standardStyle, /setRowHeights\(2,\s*lastRow\s*-\s*1,\s*34\)/);
  assert.match(standardStyle, /_fitSheetColumns\(sh,\s*totalCols\)/);
  assert.match(functionBody('_fitSheetColumns'), /sh\.autoResizeColumns\(1,\s*totalCols\)/);
  assert.match(functionBody('_fitSheetColumns'), /getDisplayValues\(\)/);
  assert.match(functionBody('_fitSheetColumns'), /_estimateSheetTextWidthPx/);
  assert.match(functionBody('_fitSheetColumns'), /SpreadsheetApp\.WrapStrategy\.WRAP/);
  assert.match(functionBody('_fitSheetColumns'), /sh\.autoResizeRows/);
  assert.doesNotMatch(source, /\.setWrap\(true\)|setRowHeightsForced/);

  for (const name of [
    '_formatHistorySheet',
    '_formatActiveSheet',
    '_formatBlacklistSheet',
    '_formatUsersSheet',
    '_formatEmailVerifySheet',
    '_formatFailuresSheet'
  ]) {
    assert.match(functionBody(name), /_applyStandardSheetStyle\(sh,\s*totalCols,\s*colWidths,\s*null,\s*false\)/, name);
  }

  assert.match(functionBody('_formatHistorySheet'), /const colWidths = \[280, 160, 80, 80, 100, 340, 100, 125, 170, 280, 170, 130\]/);
  assert.match(functionBody('_formatActiveSheet'), /const colWidths = \[280, 160, 80, 80, 100, 340, 100, 125, 170, 280\]/);
  assert.match(functionBody('_formatBlacklistSheet'), /const colWidths = \[340, 160, 440, 170, 170, 110\]/);
  assert.match(functionBody('_formatUsersSheet'), /const colWidths = \[340, 160, 120, 150, 200\]/);
  assert.match(functionBody('_formatEmailVerifySheet'), /const colWidths = \[170, 120, 160, 340, 180, 140, 440\]/);
  assert.match(functionBody('_formatFailuresSheet'), /const colWidths = \[100, 170, 160, 340, 170, 140, 280\]/);
});

test('日本語の幅を補正し、上限を超える内容は折り返して行高を調整する', () => {
  const context = {
    SpreadsheetApp: { WrapStrategy: { WRAP: 'WRAP' } },
    _SHEET_COLUMN_MIN_WIDTH_PX: 72,
    _SHEET_COLUMN_MAX_WIDTH_PX: 700,
    _SHEET_COLUMN_TEXT_PADDING_PX: 32,
    Array
  };
  vm.createContext(context);
  vm.runInContext(
    `${functionBody('_estimateSheetTextWidthPx')}\n${functionBody('_fitSheetColumns')}\nthis.fit = _fitSheetColumns;`,
    context
  );

  const calls = [];
  const values = [
    ['名前', '理由'],
    ['いのうえ とらい', '通常の理由'],
    ['やまだ', '長い理由'.repeat(100)]
  ];
  const widths = [50, 50];
  const sheet = {
    getLastRow: () => values.length,
    autoResizeColumns: (...args) => calls.push(['autoResizeColumns', ...args]),
    getRange: (...args) => ({
      getDisplayValues: () => values,
      setWrapStrategy: strategy => calls.push(['wrap', strategy, ...args])
    }),
    getColumnWidth: column => widths[column - 1],
    setColumnWidth: (column, width) => {
      widths[column - 1] = width;
      calls.push(['setColumnWidth', column, width]);
    },
    autoResizeRows: (...args) => calls.push(['autoResizeRows', ...args]),
    setRowHeight: (...args) => calls.push(['setRowHeight', ...args])
  };

  context.fit(sheet, 2);

  assert.ok(widths[0] > 72, '日本語の名前列を見出し幅より広くする');
  assert.equal(widths[1], 700, '長文列は読みやすさを保てる幅に制限する');
  assert.ok(calls.some(call => call[0] === 'wrap' && call[1] === 'WRAP'));
  assert.ok(calls.some(call => call[0] === 'autoResizeRows' && call[1] === 3 && call[2] === 1));
  assert.ok(calls.some(call => call[0] === 'setRowHeight' && call[1] === 1 && call[2] === 46));
});

test('リモート設定シートも共通書式を使い、再構築の対象になる', () => {
  assert.match(functionBody('_formatRemoteSettingsInputSheet'), /_applyStandardSheetStyle\(sh,\s*totalCols,/);
  assert.match(functionBody('_formatRemoteSettingsInputSheet'), /\[190, 140, 260, 320, 360, 420\]/);
  assert.match(functionBody('_formatRemoteSettingsRequestSheet'), /_applyStandardSheetStyle\(sh,\s*RS_REQ_COLS,[\s\S]*?,\s*10\)/);
  assert.match(functionBody('_formatRemoteSettingsRequestSheet'), /\[240, 170, 170, 320, 480, 300, 170, 190, 480, 170, 240, 130\]/);
  assert.match(functionBody('rebuildAllSheetFormats'), /_formatRemoteSettingsInputSheet\(remoteInput\)/);
  assert.match(functionBody('rebuildAllSheetFormats'), /_formatRemoteSettingsRequestSheet\(remoteRequests\)/);
  assert.match(functionBody('_rsCreateRequest'), /_rsFitColumns\(sh,\s*RS_REQ_COLS\)/);
  assert.match(functionBody('_rsSetState'), /_rsFitColumns\(sh,\s*RS_REQ_COLS\)/);
  assert.match(functionBody('_rsFitColumns'), /_fitSheetColumns\(sh,\s*totalCols\)/);
});

test('シートの用途ごとに配色を分け、状態を色でも識別できる', () => {
  const palette = functionBody('_sheetPalette');
  for (const [sheet, color] of [
    ['貸出記録', '#1e3a8a'],
    ['貸出中', '#166534'],
    ['ブラックリスト', '#991b1b'],
    ['ユーザー管理', '#334155'],
    ['故障一覧', '#9a3412'],
    ['メールアドレス検証', '#115e59'],
    ['リモート設定入力', '#155e75'],
    ['リモート設定依頼', '#5b21b6']
  ]) {
    assert.match(palette, new RegExp(`'${sheet}': \\{ header: '${color}'`));
  }

  assert.match(functionBody('_refreshHistoryRowStyles'), /status === '延滞返却'[\s\S]*?COLOR\.statusLate/);
  assert.match(functionBody('_refreshFailuresRowStyles'), /status === '故障中'[\s\S]*?#fff7ed/);
  assert.match(functionBody('_refreshUsersRowStyles'), /#fef3c7/);
  assert.match(functionBody('_refreshEmailVerifyRowStyles'), /送信成功[\s\S]*?#dcfce7[\s\S]*?送信失敗[\s\S]*?#fee2e2/);

  // バリデーションがシステム書き込み値を含む全ステータスを許容すること
  const histFormat = functionBody('_formatHistorySheet');
  assert.match(histFormat, /_setStatusValidation\(sh,\s*12,\s*\[/);
  assert.match(histFormat, /'延滞返却'/);
  assert.match(histFormat, /'返却済\(管理者による強制返却\)'/);
  assert.match(histFormat, /'準備中を管理者が解除'/);

  // setAllowInvalid(true) で書き込みを拒否しないこと（同期エラー防止）
  assert.match(functionBody('_setStatusValidation'), /setAllowInvalid\(true\)/);
});

test('管理者による強制返却・準備中解除は返却済みと同じ緑色で表示する', () => {
  const histStyle = functionBody('_refreshHistoryRowStyles');

  // '返却済(管理者による強制返却)' が '返却済' と同じ条件ブランチに含まれること
  assert.match(
    histStyle,
    /status === '返却済'\s*\|\|\s*status === '返却済\(管理者による強制返却\)'/
  );

  // '準備中を管理者が解除' も同じ返却済みブランチに含まれること
  assert.match(
    histStyle,
    /status === '返却済\(管理者による強制返却\)'\s*\|\|\s*status === '準備中を管理者が解除'/
  );

  // いずれも COLOR.statusReturn(緑)が適用され、青(statusLoan)には落ちないこと
  // ---- VM でスタイル分岐を実際に実行して確認 ----
  const context = {
    COLOR: {
      rowEven: '#f8fafc', rowOdd: '#ffffff',
      deviceBg: '#e2e8f0', deviceText: '#1e293b',
      statusReturn: '#16a34a', statusReturnText: '#ffffff',
      statusLate: '#dc2626', statusLateText: '#ffffff',
      statusLoan: '#1d4ed8', statusLoanText: '#ffffff',
      border: '#e2e8f0'
    },
    SpreadsheetApp: { BorderStyle: { SOLID: 'SOLID' } }
  };
  vm.createContext(context);
  vm.runInContext(functionBody('_refreshHistoryRowStyles') + '\nthis.fn = _refreshHistoryRowStyles;', context);

  const results = {};
  for (const status of ['返却済', '返却済(管理者による強制返却)', '準備中を管理者が解除', '延滞返却', '貸出中']) {
    let appliedBg = null;
    const sheet = {
      getLastRow: () => 2,
      getRange: (row, col, numRows, numCols) => ({
        getValues: () => [['id', 'name', '1', '1', '01', 'e@e.com', 'CB-01', '2000-01-01', new Date(), 'sess', new Date(), status]],
        setBackground: bg => { if (col === 12 && numRows === undefined) appliedBg = bg; return this; },
        setFontColor: () => ({ setFontWeight: () => {} }),
        setFontWeight: () => {},
        setBorder: () => {}
      })
    };
    // getRange(row, col) のシングルセル呼び出しを追跡
    const rangeCalls = [];
    sheet.getRange = (row, col, numRows, numCols) => {
      const isSingleStatusCell = (row === 2 && col === 12 && numRows === undefined);
      const obj = {
        getValues: () => [[
          'id', 'name', '1', '1', '01', 'e@e.com', 'CB-01', '2000-01-01', new Date(), 'sess', new Date(), status
        ]],
        setBackground: bg => {
          if (isSingleStatusCell) appliedBg = bg;
          return obj;
        },
        setFontColor: () => obj,
        setFontWeight: () => obj,
        setBorder: () => obj
      };
      return obj;
    };
    context.fn(sheet);
    results[status] = appliedBg;
  }

  assert.equal(results['返却済'], context.COLOR.statusReturn, '返却済 → 緑');
  assert.equal(results['返却済(管理者による強制返却)'], context.COLOR.statusReturn, '強制返却 → 緑');
  assert.equal(results['準備中を管理者が解除'], context.COLOR.statusReturn, '準備中解除 → 緑');
  assert.equal(results['延滞返却'], context.COLOR.statusLate, '延滞返却 → 赤');
  assert.equal(results['貸出中'], context.COLOR.statusLoan, '貸出中 → 青');
});
