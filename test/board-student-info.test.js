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
const adminCss = fs.readFileSync(path.join(root, 'css', 'admin-components.css'), 'utf8');
const serverSource = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const lendingSource = fs.readFileSync(path.join(root, 'local-db', 'lending.js'), 'utf8');

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} was not found`);
  const end = source.indexOf('\n}', start);
  assert.notEqual(end, -1, `${name} end was not found`);
  return source.slice(start, end + 2);
}

test('貸出状況ボードは学年・学級・出席番号を両方の貸出表示に出す', () => {
  const context = {};
  vm.runInNewContext(
    `${extractFunction(boardSource, 'formatClassName')}
     ${extractFunction(boardSource, 'formatStudentRecord')}
     ${extractFunction(boardSource, 'fmtElapsed')}
     ${extractFunction(boardSource, 'fmtCheckoutDateTime')}
     globalThis.format = formatStudentRecord;
     globalThis.elapsed = fmtElapsed;
     globalThis.checkoutDateTime = fmtCheckoutDateTime;`,
    context
  );
  assert.equal(context.format({
    grade: '2年生',
    className: 'B',
    attendanceNumber: '01'
  }), '2年生 ・ B級 ・ 01番');
  assert.equal(context.format({ className: '2' }), '2組');
  assert.equal(context.format({}), '学年・学級・出席番号未登録');
  assert.equal(context.elapsed('2026-03-04T00:00:00.000Z', new Date('2026-03-05T02:05:00.000Z')), '1日 2時間 5分');
  assert.equal(context.elapsed('invalid', new Date()), '-');
  assert.equal(context.checkoutDateTime(''), '日時不明');
  assert.match(context.checkoutDateTime('2026-03-04T05:06:00.000Z'), /^\d{4}年\d{1,2}月\d{1,2}日 \d{2}:\d{2}$/);

  assert.match(boardSource, /board-device-student-info/);
  assert.match(boardSource, /board-loan-student-info/);
  assert.match(boardSource, /board-device-loan-meta/);
  assert.match(boardSource, /fmtCheckoutDateTime\(device\.checkoutTime\)/);
  assert.match(boardSource, /fmtElapsed\(device\.checkoutTime, now\)/);
  assert.match(boardSource, /貸出 \$\{fmtCheckoutDateTime\(loan\.checkoutTime\)\}/);
  assert.match(boardSource, /class="board-loan-elapsed">経過 \$\{fmtElapsed\(loan\.checkoutTime,/);
  assert.match(boardSource, /escapeHtml\(formatStudentRecord\(device\)\)/);
  assert.match(boardSource, /escapeHtml\(formatStudentRecord\(loan\)\)/);
  assert.match(boardCss, /\.board-device-student-info\s*\{/);
  assert.match(boardCss, /\.board-loan-student-info\s*\{/);
  assert.match(boardCss, /\.board-device-loan-meta\s*\{/);
});

test('公開ボードAPIは貸出者の学年・学級・出席番号を含み、メールを含めない', () => {
  const start = serverSource.indexOf("if (method === 'GET' && url.pathname === '/api/board-status')");
  const end = serverSource.indexOf("if (method === 'GET' && url.pathname.startsWith('/api/docs/')", start);
  assert.ok(start !== -1 && end > start);
  const api = serverSource.slice(start, end);
  assert.match(api, /const showStudentDetails = settings\.boardShowStudentDetails !== false/);
  assert.match(api, /const showEventTimes = settings\.boardShowEventTimes !== false/);
  assert.match(api, /grade: showStudentDetails \? \(l\.grade \|\| ''\) : ''/);
  assert.match(api, /className: showStudentDetails \? \(l\.className \|\| ''\) : ''/);
  assert.match(api, /attendanceNumber: showStudentDetails \? \(l\.attendanceNumber \|\| ''\) : ''/);
  assert.match(api, /checkoutTime: showEventTimes \? \(l\.checkoutTime \|\| ''\) : ''/);
  assert.match(api, /grade: loan && showStudentDetails \? loan\.grade : ''/);
  assert.match(api, /className: loan && showStudentDetails \? loan\.className : ''/);
  assert.match(api, /attendanceNumber: loan && showStudentDetails \? loan\.attendanceNumber : ''/);
  assert.match(api, /checkoutTime: loan && showEventTimes \? loan\.checkoutTime : ''/);
  assert.match(api, /if \(settings\.boardShowBlacklist === true\)/);
  assert.match(api, /blacklist = blRows\.map\(row => \(\{ name: typeof row\.name === 'string' \? row\.name : '' \}\)\)/);
  assert.doesNotMatch(api, /email:/);
});

test('生徒の個人情報を表示するボード設定は既定で無効', () => {
  assert.match(lendingSource, /boardShowTodayActivity: false/);
  assert.match(lendingSource, /boardShowStudentDetails: false/);
});

test('管理画面はPC幅に応じて読みやすさを維持し、幅広画面を活用する', () => {
  assert.match(adminCss, /@media \(min-width: 761px\)/);
  assert.match(adminCss, /body \{ font-size: clamp\(14px/);
  assert.match(adminCss, /\.main-inner \{ width: 100%; max-width: 1600px/);
  assert.match(adminCss, /\.table \{ font-size: clamp\(13px/);
  assert.match(adminCss, /@media \(max-width: 1000px\) and \(min-width: 761px\)/);
});
