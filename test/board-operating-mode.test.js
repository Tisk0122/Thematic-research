'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const boardSource = fs.readFileSync(path.join(root, 'js', 'board.js'), 'utf8');
const boardHtml = fs.readFileSync(path.join(root, 'board.html'), 'utf8');
const boardCss = fs.readFileSync(path.join(root, 'css', 'board.css'), 'utf8');
const serverSource = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const fullscreenSource = fs.readFileSync(path.join(root, 'js', 'fullscreen.js'), 'utf8');
const adminSource = fs.readFileSync(path.join(root, 'js', 'admin.js'), 'utf8');

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} was not found`);
  const end = source.indexOf('\n}', start);
  assert.notEqual(end, -1, `${name} end was not found`);
  return source.slice(start, end + 2);
}

function loadBoardHelpers() {
  const elements = new Map();
  const make = id => ({ id, hidden: false, textContent: '' });
  for (const id of ['board-mode-notices', 'board-mode-maintenance', 'board-mode-suspended', 'board-mode-suspended-until']) {
    elements.set(id, make(id));
  }
  const context = {
    elements,
    $: id => elements.get(id) || null,
    Date,
    Number,
    String,
    isNaN
  };
  vm.runInNewContext(
    `${extractFunction(boardSource, 'fmtOperatingUntil')}
     ${extractFunction(boardSource, 'renderOperatingModes')}
     globalThis.fmt = fmtOperatingUntil;
     globalThis.render = renderOperatingModes;`,
    context
  );
  return context;
}

test('ボードは貸出休止・メンテナンス状態をヘッダー直下に表示する', () => {
  assert.match(boardHtml, /id="board-mode-notices"/);
  assert.match(boardHtml, /id="board-mode-maintenance"/);
  assert.match(boardHtml, /メンテナンスモード/);
  assert.match(boardHtml, /id="board-mode-suspended"/);
  assert.match(boardHtml, /貸出休止中/);
  assert.match(boardHtml, /id="board-mode-suspended-until"/);
  assert.match(boardCss, /\.board-mode-notice\.is-maintenance\s*\{/);
  assert.match(boardCss, /\.board-mode-notice\.is-suspended\s*\{/);

  const context = loadBoardHelpers();
  const els = context.elements;

  context.render({ operating: { maintenanceMode: false, lendingSuspended: false } });
  assert.equal(els.get('board-mode-notices').hidden, true);

  context.render({
    operating: {
      maintenanceMode: true,
      lendingSuspended: true,
      lendingSuspendedUntil: '2026-12-05'
    }
  });
  assert.equal(els.get('board-mode-notices').hidden, false);
  assert.equal(els.get('board-mode-maintenance').hidden, false);
  assert.equal(els.get('board-mode-suspended').hidden, false);
  assert.equal(els.get('board-mode-suspended-until').hidden, false);
  assert.equal(els.get('board-mode-suspended-until').textContent, '再開予定 2026年12月6日');

  const dateTimeValue = new Date(2026, 11, 5, 8, 30).toISOString();
  const dateTime = new Date(dateTimeValue);
  context.render({ operating: { lendingSuspended: true, lendingSuspendedUntil: dateTimeValue } });
  assert.equal(els.get('board-mode-maintenance').hidden, true);
  assert.equal(
    els.get('board-mode-suspended-until').textContent,
    `再開予定 ${dateTime.getFullYear()}年${dateTime.getMonth() + 1}月${dateTime.getDate()}日 08:30`
  );

  context.render({ operating: { lendingSuspended: true, lendingSuspendedUntil: '' } });
  assert.equal(els.get('board-mode-suspended-until').hidden, true);
});

test('日付のみの休止終了日は含まれるため、再開予定に翌日を表示する', () => {
  const context = loadBoardHelpers();
  assert.equal(context.fmt('2026-12-07'), '2026年12月8日');
  assert.equal(context.fmt('2026-12-31'), '2027年1月1日');
  assert.equal(context.fmt('2028-02-29'), '2028年3月1日');
  assert.equal(context.fmt('2026-02-30'), '');
});

test('貸出状況ボードの日付はスラッシュを使わず月日で表示する', () => {
  const context = {};
  vm.runInNewContext(extractFunction(boardSource, 'fmtDateShort'), context);
  assert.equal(context.fmtDateShort(new Date(2026, 11, 7).toISOString()), '12月7日');
  assert.equal(context.fmtDateShort('invalid'), '');
});

test('公開ボードAPIは実際に有効な貸出休止・メンテナンス状態を返す', () => {
  const start = serverSource.indexOf("if (method === 'GET' && url.pathname === '/api/board-status')");
  const end = serverSource.indexOf("if (method === 'GET' && url.pathname.startsWith('/api/docs/')", start);
  assert.ok(start !== -1 && end > start);
  const api = serverSource.slice(start, end);
  assert.match(api, /operating:\s*\{/);
  assert.match(api, /maintenanceMode: settings\.maintenanceMode === true/);
  assert.match(api, /lendingSuspended: manualSuspended \|\| automaticSuspended/);
  assert.match(api, /manualSuspended/);
  assert.match(api, /automaticSuspended/);
  assert.match(api, /lendingSuspendedUntil: effectiveSuspendedUntil/);
  assert.match(api, /settings\.lendingSuspended === true/);
  assert.match(api, /overdueLendingSuspendedUntil/);
});

test('管理画面とボードの遷移でページ側の全画面を解除しない', () => {
  // ウィンドウがすでに全画面なら Fullscreen API を重ねない。
  assert.match(fullscreenSource, /function isWindowFullscreen\(\)/);
  assert.match(fullscreenSource, /if \(isWindowFullscreen\(\)\) return;/);
  // 一度解除したら以後は再入しない、という旧挙動を残さない。
  assert.doesNotMatch(fullscreenSource, /_adminUserLeftFullscreen/);
  assert.match(fullscreenSource, /scheduleFullscreenRecovery\(\);/);
  // 「全画面終了」でキオスクを閉じる処理中だけは再入を止める。
  assert.match(fullscreenSource, /__kioskAllowFullscreenExit === true/);
  assert.match(adminSource, /window\.__kioskAllowFullscreenExit = true/);
  // ボード側でも全画面維持ロジックを読み込む。
  assert.match(boardHtml, /<script src="js\/fullscreen\.js"><\/script>\s*<script src="js\/board\.js"><\/script>/);
});
