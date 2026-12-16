'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const adminHtml = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');
const adminJs = fs.readFileSync(path.join(root, 'js', 'admin.js'), 'utf8');
const boardHtml = fs.readFileSync(path.join(root, 'board.html'), 'utf8');
const boardJs = fs.readFileSync(path.join(root, 'js', 'board.js'), 'utf8');
const boardCss = fs.readFileSync(path.join(root, 'css', 'board.css'), 'utf8');
const serverJs = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const boardTodayActivities = require('../lib/board-today-activities');
const dbSource = fs.readFileSync(path.join(root, 'local-db', 'lending.js'), 'utf8');
const remoteSchema = fs.readFileSync(path.join(root, 'local-db', 'remote_settings.js'), 'utf8');
const gasSource = fs.readFileSync(path.join(root, 'gas', 'Code.gs'), 'utf8');

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} was not found`);
  const end = source.indexOf('\n}', start);
  assert.notEqual(end, -1, `${name} end was not found`);
  return source.slice(start, end + 2);
}

test('貸出状況ボードは常時有効で、廃止された有効設定を公開しない', () => {
  assert.doesNotMatch(adminHtml, /id="set-board-enabled"/);
  assert.doesNotMatch(adminJs, /boardEnabled:\s*document\.getElementById\('set-board-enabled'\)/);
  assert.match(adminHtml, /貸出状況ボードは設定画面へ戻れなくなることを防ぐため、常に有効です/);
  assert.doesNotMatch(dbSource, /merged\.boardEnabled\s*=/);
  assert.doesNotMatch(serverJs, /boardEnabled:\s*true,/);
  assert.doesNotMatch(boardHtml, /board-disabled/);
  assert.doesNotMatch(boardJs, /board-disabled|boardEnabled\s*!==\s*false/);
  assert.doesNotMatch(remoteSchema, /boardEnabled:/);
  assert.doesNotMatch(gasSource, /boardEnabled:\s*\{/);
});

test('貸出状況ボードの表示情報を管理画面から個別に設定し、保存する', () => {
  for (const id of [
    'set-board-show-today-activity',
    'set-board-show-student-details',
    'set-board-show-event-times',
    'set-board-show-blacklist'
  ]) {
    assert.match(adminHtml, new RegExp(`id="${id}"`));
  }
  const populate = adminJs.slice(
    adminJs.indexOf('function populateSettingsForm(s) {'),
    adminJs.indexOf('\nfunction collectSettingsPayload()', adminJs.indexOf('function populateSettingsForm(s) {'))
  );
  const collect = adminJs.slice(
    adminJs.indexOf('function collectSettingsPayload() {'),
    adminJs.indexOf('\nfunction ', adminJs.indexOf('function collectSettingsPayload() {') + 1)
  );
  assert.match(populate, /boardShowTodayActivity !== false/);
  assert.match(populate, /boardShowStudentDetails !== false/);
  assert.match(populate, /boardShowEventTimes !== false/);
  assert.match(collect, /boardShowTodayActivity:/);
  assert.match(collect, /boardShowStudentDetails:/);
  assert.match(collect, /boardShowEventTimes:/);
});

test('本日の貸出・返却APIは個人情報を限定して時系列データを返す', () => {
  const start = serverJs.indexOf("url.pathname === '/api/board-status'");
  const end = serverJs.indexOf("url.pathname.startsWith('/api/docs/')", start);
  assert.ok(start !== -1 && end > start);
  const api = serverJs.slice(start, end);
  assert.match(api, /buildBoardTodayActivities\(history, isSameDay\)/);
  assert.match(api, /activities: showTodayActivity \? todayActivities : \[\]/);
  assert.doesNotMatch(api, /email:|dob:|sessionId:/);
});

test('返却済み貸出の今日一覧は返却だけを表示し、貸出中だけ貸出表示を残す', () => {
  const today = '2026-11-17T09:00:00.000Z';
  const activities = boardTodayActivities.buildBoardTodayActivities([
    {
      status: '返却済',
      deviceId: 'CB-01',
      name: '返却済利用者',
      checkoutTime: today,
      returnTime: '2026-11-17T10:00:00.000Z'
    },
    {
      status: '貸出中',
      deviceId: 'CB-02',
      name: '貸出中利用者',
      checkoutTime: today,
      returnTime: ''
    }
  ], value => value.startsWith('2026-11-17'));

  assert.deepEqual(activities.map(activity => [activity.type, activity.deviceId]), [
    ['return', 'CB-01'],
    ['checkout', 'CB-02']
  ]);
});

test('本日の貸出・返却カードはデスクトップで4列、タブレットで3列に拡大する', () => {
  assert.match(boardCss, /@media \(min-width: 981px\) and \(min-height: 621px\)\s*\{\s*\.board-activity-grid\s*\{[^}]*grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\);[^}]*grid-auto-rows:\s*minmax\(clamp\(128px,\s*20vh,\s*220px\),\s*auto\)/s);
  assert.match(boardCss, /@media \(min-width: 641px\) and \(max-width: 980px\) and \(min-height: 621px\)\s*\{\s*\.board-activity-grid\s*\{[^}]*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)/s);
  assert.match(boardCss, /\.board-activity-name\s*\{\s*font-size:\s*clamp\(22px,\s*1\.5vw,\s*29px\)/);
});

test('本日の履歴は安全に描画され、件数が多い場合は順次ページ表示する', () => {
  const grid = {
    innerHTML: '',
    replaceChildren() { this.innerHTML = ''; }
  };
  const empty = { style: {} };
  const count = { textContent: '' };
  const context = {
    TODAY_ACTIVITY_PAGE_SIZE: 12,
    _todayActivityPage: 0,
    _latestData: null,
    $: id => ({
      'today-activity-grid': grid,
      'today-activity-empty': empty,
      'today-activity-count': count
    }[id]),
    formatStudentRecord: () => '2年生 ・ A組 ・ 01番',
    fmtCheckoutDateTime: () => '2026年11月12日 09:00',
    escapeHtml: value => String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
  };
  vm.createContext(context);
  vm.runInContext([
    extractFunction(boardJs, 'renderTodayActivity'),
    extractFunction(boardJs, 'advanceTodayActivityPage')
  ].join('\n\n'), context);

  const activities = Array.from({ length: 13 }, (_, index) => ({
    type: index === 0 ? 'return' : 'checkout',
    deviceId: `CB-${String(index + 1).padStart(2, '0')}`,
    name: index === 0 ? '<script>alert(1)</script>' : `利用者${index + 1}`,
    occurredAt: '2026-11-12T00:00:00.000Z',
    overdue: index === 0
  }));
  context._latestData = {
    settings: { boardShowStudentDetails: true, boardShowEventTimes: true },
    today: { checkouts: 12, returns: 1, lateReturns: 1, activities }
  };

  context.renderTodayActivity(context._latestData);
  assert.equal((grid.innerHTML.match(/<article /g) || []).length, 12);
  assert.match(grid.innerHTML, /&lt;script&gt;/);
  assert.match(grid.innerHTML, /延滞返却/);
  assert.match(grid.innerHTML, /2年生 ・ A組 ・ 01番/);
  assert.match(count.textContent, /1–12\/13件/);

  context.advanceTodayActivityPage();
  assert.equal((grid.innerHTML.match(/<article /g) || []).length, 1);
  assert.match(grid.innerHTML, /CB-13/);
  assert.match(count.textContent, /13–13\/13件/);

  context._latestData.settings.boardShowStudentDetails = false;
  context._latestData.settings.boardShowEventTimes = false;
  context._todayActivityPage = 0;
  context.renderTodayActivity(context._latestData);
  assert.doesNotMatch(grid.innerHTML, /board-activity-student|board-activity-time/);
});

