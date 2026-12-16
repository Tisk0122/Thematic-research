'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const boardSource = fs.readFileSync(path.join(__dirname, '..', 'js', 'board.js'), 'utf8');
const boardHtml = fs.readFileSync(path.join(__dirname, '..', 'board.html'), 'utf8');
const boardStyles = fs.readFileSync(path.join(__dirname, '..', 'css', 'board.css'), 'utf8');
const adminHtml = fs.readFileSync(path.join(__dirname, '..', 'admin.html'), 'utf8');

class ElementStub {
  constructor() {
    this.children = [];
    this.attributes = {};
    this.style = {};
    this.textContent = '';
    this.classList = new ClassListStub();
  }
  replaceChildren(...children) { this.children = [...children]; }
  append(...children) { this.children.push(...children); }
  setAttribute(name, value) { this.attributes[name] = String(value); }
}

class ClassListStub {
  constructor() {
    this.values = new Set();
  }
  add(...names) { names.forEach(name => this.values.add(name)); }
  remove(...names) { names.forEach(name => this.values.delete(name)); }
  contains(name) { return this.values.has(name); }
  toggle(name, force) {
    const shouldAdd = force === undefined ? !this.contains(name) : force;
    if (shouldAdd) this.add(name);
    else this.remove(name);
    return shouldAdd;
  }
}

function createAnalyticsUi() {
  const elements = new Map();
  const document = {
    addEventListener() {},
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, new ElementStub());
      return elements.get(id);
    },
    createElement() { return new ElementStub(); }
  };
  const context = { document, Date, Number, Math };
  vm.createContext(context);
  vm.runInContext(
    `${boardSource}\nglobalThis.renderBoardAnalytics = renderBoardAnalytics;`,
    context
  );
  return { elements, renderBoardAnalytics: context.renderBoardAnalytics };
}

test('スライド遷移は自動切替時だけ横方向にアニメーションする', () => {
  const elements = new Map();
  const slides = ['overview', 'devices'].map(id => ({
    id,
    classList: new ClassListStub(),
    getAttribute(name) { return name === 'data-slide' ? id : null; }
  }));
  const document = {
    addEventListener() {},
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, new ElementStub());
      return elements.get(id);
    },
    querySelectorAll(selector) {
      assert.equal(selector, '.board-slide');
      return slides;
    }
  };
  const context = { document, Date, Number, Math };
  vm.createContext(context);
  vm.runInContext(
    `${boardSource}
      _slideDefs = ['overview', 'devices'];
      globalThis.showSlideForTest = showSlide;
      globalThis.nextSlideForTest = nextSlide;
      globalThis.previousSlideForTest = previousSlide;`,
    context
  );

  context.showSlideForTest(0, false);
  assert.equal(slides[0].classList.contains('is-active'), true);
  assert.equal(elements.get('board-slides').classList.contains('is-transitioning'), false);

  context.showSlideForTest(1, true);
  assert.equal(slides[0].classList.contains('is-active'), false);
  assert.equal(slides[0].classList.contains('is-leaving'), true);
  assert.equal(slides[1].classList.contains('is-active'), true);
  assert.equal(elements.get('board-slides').classList.contains('is-transitioning'), true);

  context.showSlideForTest(0, false);
  assert.equal(elements.get('board-slides').classList.contains('is-transitioning'), false);
  assert.match(boardStyles, /\.board-slides\.is-transitioning \.board-slide\s*\{[^}]*transition:\s*opacity 360ms[^}]*transform 360ms/s);
  assert.match(boardStyles, /@media \(prefers-reduced-motion:\s*reduce\)/);
  assert.match(boardHtml, /id="board-prev-slide"[^>]*aria-label="前の画面へ"/);
  assert.match(boardHtml, /id="board-next-slide"[^>]*aria-label="次の画面へ"/);
  assert.match(boardHtml, /id="board-slide-position"/);

  context.nextSlideForTest();
  assert.equal(slides[1].classList.contains('is-active'), true);
  assert.equal(elements.get('board-slide-position').textContent, '2 / 2');
  context.previousSlideForTest();
  assert.equal(slides[0].classList.contains('is-active'), true);
  context.previousSlideForTest();
  assert.equal(slides[1].classList.contains('is-active'), true);
});

function createLoanUi() {
  const elements = new Map();
  const document = {
    addEventListener() {},
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, new ElementStub());
      return elements.get(id);
    }
  };
  const context = { document, Date, Number, Math };
  vm.createContext(context);
  vm.runInContext(
    `${boardSource}
      globalThis.setLatestBoardData = value => { _latestData = value; };
      globalThis.renderLoansForTest = renderLoans;
      globalThis.advanceLoansPageForTest = advanceLoansPage;
      globalThis.renderFailuresForTest = renderFailures;
      globalThis.advanceFailuresPageForTest = advanceFailuresPage;
      globalThis.renderBlacklistForTest = renderBlacklist;
      globalThis.advanceBlacklistPageForTest = advanceBlacklistPage;`,
    context
  );
  return { elements, context };
}

test('公開ボードは7日間の貸出実績だけを表示する', () => {
  const { elements, renderBoardAnalytics } = createAnalyticsUi();
  renderBoardAnalytics({
    from: '2025-01-01',
    to: '2025-01-07',
    generatedAt: '2025-01-07T12:34:00.000Z',
    lendingSummary: { loans: 14, returnedLoans: 9, overdueReturns: 3, overdueRate: 33.3 },
  });
  assert.equal(elements.get('analytics-status').textContent, '2025年1月1日 〜 2025年1月7日 の貸出実績');
  assert.equal(elements.get('analytics-lending-loans').textContent, '14件');
  assert.equal(elements.get('analytics-lending-returns').textContent, '9件');
  assert.equal(elements.get('analytics-lending-overdue-returns').textContent, '3件');
  assert.equal(elements.get('analytics-lending-overdue-rate').textContent, '33.3%');
  assert.match(elements.get('analytics-updated').textContent, /^集計更新 \d{2}:\d{2}$/);
  assert.match(boardHtml, /返却件数には、期間前に貸し出した端末の返却も含みます/);
});

test('貸出実績スライドは日付を検証し、無効な集計時刻は表示しない', () => {
  const { elements, renderBoardAnalytics } = createAnalyticsUi();
  renderBoardAnalytics({
    from: '<img src=x>',
    to: 'invalid',
    generatedAt: 'invalid',
    lendingSummary: { loans: 0, returnedLoans: 0, overdueReturns: 0, overdueRate: null }
  });
  assert.equal(elements.get('analytics-status').textContent, '過去7日間の貸出実績');
  assert.equal(elements.get('analytics-updated').textContent, '');
});

test('貸出状況ボードは同期までの残り時間を秒単位で表示し、最終確認時刻も示す', () => {
  const elements = new Map();
  const context = {
    document: {
      addEventListener() {},
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, { textContent: '' });
        return elements.get(id);
      }
    },
    Date,
    Number,
    Math
  };
  vm.createContext(context);
  vm.runInContext(
    `${boardSource}\nglobalThis.setBoardData = value => { _latestData = value; }; globalThis.renderSyncCountdown = renderSyncCountdown; globalThis.formatSyncCountdown = formatSyncCountdown;`,
    context
  );
  const now = Date.now();
  context.setBoardData({
    system: {
      spreadsheetSync: {
        enabled: true,
        running: false,
        nextRunAt: now + 65000,
        lastOkAt: new Date(now).toISOString()
      }
    }
  });
  context.renderSyncCountdown();

  assert.equal(elements.get('chip-sync-countdown').textContent, 'あと1分05秒');
  assert.match(elements.get('chip-sync-last').textContent, /^最終正常確認 \d{2}:\d{2}:\d{2}$/);
  assert.equal(context.formatSyncCountdown(null, now), '次回未定');
  assert.equal(context.formatSyncCountdown(now, now), '予定時刻経過');
});

test('ボード時計は秒まで表示し、日付と時計の右端を揃える', () => {
  const elements = new Map();
  class FixedDate extends Date {
    constructor(...args) {
      super(...(args.length ? args : [2026, 10, 16, 8, 9, 7]));
    }
  }
  const context = {
    document: {
      addEventListener() {},
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, { textContent: '' });
        return elements.get(id);
      }
    },
    Date: FixedDate,
    Number,
    Math
  };
  vm.createContext(context);
  vm.runInContext(
    `${boardSource}\nglobalThis.renderSyncCountdown = () => {}; globalThis.tickClockForTest = tickClock;`,
    context
  );
  context.tickClockForTest();

  assert.equal(elements.get('board-clock-time').textContent, '08:09:07');
  assert.equal(elements.get('board-clock-date').textContent, '2026年11月16日（月）');
  assert.match(boardStyles, /\.board-clock\s*\{[^}]*align-items:\s*flex-end;[^}]*width:\s*max-content/s);
  assert.match(boardHtml, /id="board-clock-time">--:--:--<\/div>/);
});

test('ボードHTMLは貸出実績だけを表示し、技術ログ指標を公開しない', () => {
  for (const id of [
    'analytics-status',
    'analytics-lending-loans',
    'analytics-lending-returns',
    'analytics-lending-overdue-returns',
    'analytics-lending-overdue-rate',
    'analytics-updated'
  ]) {
    assert.match(boardHtml, new RegExp(`id="${id}"`));
  }
  assert.match(boardHtml, /data-slide="analytics"/);
  assert.match(boardHtml, /貸出実績/);
  assert.doesNotMatch(boardHtml, /システムログ|analytics-(total|success|failure|api-errors|trend)/);
  assert.doesNotMatch(boardSource, /analytics-(total|success|failure|api-errors|trend)|loggingStatus|api_error/);
  assert.match(boardSource, /fetch\('\/api\/board-analytics'/);
  assert.match(boardHtml, /id="chip-sync-countdown"/);
  assert.match(boardHtml, /id="chip-sync-last"/);
  assert.match(boardHtml, /id="chip-sync-state"/);
  assert.match(boardHtml, /id="board-slide-progress"/);
  assert.match(boardHtml, /id="board-slide-progress-fill"/);
  assert.match(boardHtml, /aria-label="次の画面まで"/);
});

test('ボードは利用者名を安全に表示し、メールアドレスを表示しない', () => {
  assert.match(boardSource, /escapeHtml\(loan\.name \|\| '氏名未登録'\)/);
  assert.match(boardSource, /escapeHtml\(device\.borrowerName\)/);
  assert.match(boardHtml, /氏名・学年・学級・出席番号を表示。メールアドレスは表示しない/);
  assert.match(adminHtml, /貸出制限中の利用者名を表示する/);
  assert.match(adminHtml, /本日の貸出・返却者と端末を表示する/);
  assert.match(adminHtml, /貸出制限中の氏名は上の設定が有効な場合のみ表示し/);
  assert.match(boardHtml, /本日の貸出・返却/);
});

test('ボードのヘッダー・見出し・状態チップは添付デザインの視認性を保つ', () => {
  assert.match(boardStyles, /\.board-brand-text\s*\{[^}]*font-size:\s*clamp\(22px,\s*1\.8vw,\s*28px\)/s);
  assert.match(boardStyles, /\.board-clock-time\s*\{[^}]*font-size:\s*clamp\(40px,\s*3\.2vw,\s*52px\)/s);
  assert.match(boardStyles, /\.board-slide-title\s*\{[^}]*font-size:\s*clamp\(30px,\s*2\.4vw,\s*40px\)/s);
  assert.match(boardStyles, /\.board-chip\s*\{[^}]*border-radius:\s*var\(--r-full\)/s);
  assert.match(boardStyles, /\.board-sync-copy\s*\{[^}]*flex-direction:\s*row/s);
  assert.match(boardStyles, /\.board-sync-last\s*\{[^}]*display:\s*none/s);
  assert.match(boardStyles, /\.board-chip\s*\{[^}]*font-size:\s*clamp\(16px,\s*1\.15vw,\s*20px\)/s);
  assert.match(boardStyles, /\.board-slide-progress-fill\s*\{[^}]*transition:\s*width\s+100ms/s);
  assert.match(boardStyles, /\.board-sync-copy\s*\{[^}]*align-items:\s*center/s);
  assert.match(boardStyles, /\.board-sync-state\s*\{[^}]*border-radius:\s*var\(--r-full\)/s);
  assert.doesNotMatch(boardStyles, /\.board-analytics-(trend|day|bar)/);
  assert.match(boardStyles, /\.board-tile::before\s*\{/);
  assert.match(boardStyles, /\.board-device-card\s*\{[^}]*box-shadow:\s*var\(--shadow-sm\)/s);
  assert.match(boardStyles, /\.board-device-status\s*\{[^}]*border-radius:\s*var\(--r-full\)/s);
  assert.match(boardStyles, /\.board-device-borrower-name\s*\{/);
  assert.match(boardSource, /board-device-borrower\$\{isInUse \? '' : ' is-empty'\}/);
  assert.match(boardSource, /board-device-student-info/);
  assert.match(boardStyles, /\.board-device-grid\s*\{[^}]*grid-auto-rows:\s*minmax\(0,\s*1fr\);\s*align-content:\s*stretch/s);
  assert.match(boardStyles, /\.board-device-card\s*\{[^}]*grid-template-rows:\s*auto minmax\(0,\s*1fr\) auto/s);
  assert.match(boardStyles, /\.board-device-borrower\.is-empty\s*\{\s*visibility:\s*hidden/s);
  assert.match(boardStyles, /\.board-sync-copy > \*\s*\{[^}]*align-items:\s*center/s);
  assert.match(boardSource, /setInterval\(updateSlideProgress,\s*100\)/);
});

test('端末一覧は横長の4列で並び、故障状態を周囲と揃えつつ識別できる', () => {
  assert.match(boardStyles, /@media\s*\(min-width:\s*981px\)\s*\{[\s\S]*?\.board-device-grid\s*\{\s*grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(boardStyles, /\.board-device-status\s*\{[^}]*grid-column:\s*2;[\s\S]*?font-size:\s*clamp\(17px,\s*1\.05vw,\s*22px\)/);
  assert.match(boardStyles, /\.board-device-card\.is-broken\s*\{[^}]*border-left:\s*5px solid #ee858b;[^}]*background:\s*linear-gradient/s);
  assert.match(boardStyles, /\.board-device-card\.is-broken \.board-device-status\s*\{[^}]*padding:\s*7px 11px;[^}]*background:\s*#4a2c34;[^}]*font-size:\s*clamp\(17px,\s*1\.05vw,\s*22px\)/s);
});

test('貸出中一覧をページ間で均等に分け、件数が減っても空ページに残さない', () => {
  const { elements, context } = createLoanUi();
  const loans = Array.from({ length: 13 }, (_, index) => ({
    deviceId: `CB-${String(index + 1).padStart(2, '0')}`,
    name: `利用者${index + 1}`,
    grade: '2年',
    className: '1',
    attendanceNumber: String(index + 1),
    checkoutTime: '2026-11-16T00:00:00.000Z',
    dueTime: '2026-11-16T09:00:00.000Z',
    overdue: false
  }));
  const data = {
    serverTime: '2026-11-16T08:00:00.000Z',
    settings: { boardShowStudentDetails: true, boardShowEventTimes: true },
    loans
  };

  context.setLatestBoardData(data);
  context.renderLoansForTest(data);
  assert.match(elements.get('loans-count-sub').textContent, /13台 ・ 1\/2ページ/);
  assert.match(elements.get('loans-grid').innerHTML, /CB-01/);
  assert.match(elements.get('loans-grid').innerHTML, /期限 \d{1,2}月\d{1,2}日 \d{2}:\d{2}/);
  assert.match(elements.get('loans-grid').innerHTML, /CB-07/);
  assert.doesNotMatch(elements.get('loans-grid').innerHTML, /CB-08/);

  context.advanceLoansPageForTest();
  assert.match(elements.get('loans-count-sub').textContent, /13台 ・ 2\/2ページ/);
  assert.match(elements.get('loans-grid').innerHTML, /CB-08/);
  assert.match(elements.get('loans-grid').innerHTML, /CB-13/);

  data.loans = loans.slice(0, 2);
  context.renderLoansForTest(data);
  assert.match(elements.get('loans-count-sub').textContent, /2台$/);
  assert.match(elements.get('loans-grid').innerHTML, /CB-01/);
  assert.doesNotMatch(elements.get('loans-grid').innerHTML, /CB-08/);
});

test('故障端末をページ間で均等に分け、件数とページを明示する', () => {
  const { elements, context } = createLoanUi();
  const failures = Array.from({ length: 12 }, (_, index) => ({
    deviceId: `CB-${String(index + 1).padStart(2, '0')}`,
    reportedAt: `2026-11-16T0${index}:00:00.000Z`
  }));
  const data = { failures };

  context.setLatestBoardData(data);
  context.renderFailuresForTest(data);
  assert.match(elements.get('failures-count-sub').textContent, /12台 ・ 1\/2ページ/);
  assert.match(elements.get('failures-grid').innerHTML, /CB-06/);
  assert.doesNotMatch(elements.get('failures-grid').innerHTML, /CB-07/);

  context.advanceFailuresPageForTest();
  assert.match(elements.get('failures-count-sub').textContent, /12台 ・ 2\/2ページ/);
  assert.match(elements.get('failures-grid').innerHTML, /CB-07/);
  assert.match(elements.get('failures-grid').innerHTML, /CB-12/);
});

test('故障端末が0台なら空のカード領域を隠し、0台と案内を表示する', () => {
  const { elements, context } = createLoanUi();
  context.renderFailuresForTest({ failures: [] });
  assert.equal(elements.get('failures-count-sub').textContent, '0台');
  assert.equal(elements.get('failures-grid').innerHTML, '');
  assert.equal(elements.get('failures-grid').style.display, 'none');
  assert.equal(elements.get('failures-empty').style.display, 'flex');
});

test('貸出制限中の利用者は名前だけを大きなカードで安全にページ表示する', () => {
  assert.match(boardStyles, /\.board-blacklist-grid\.is-sparse\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);[^}]*grid-auto-rows:\s*minmax\(clamp\(300px,\s*48vh,\s*520px\),\s*auto\)/s);
  assert.match(boardStyles, /@media \(max-width: 640px\)\s*\{\s*\.board-blacklist-grid\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);[^}]*grid-auto-rows:\s*minmax\(100px,\s*auto\)/s);
  const { elements, context } = createLoanUi();
  const people = Array.from({ length: 9 }, (_, index) => ({
    name: index === 0 ? '<script>alert(1)</script>' : `利用者${index + 1}`,
    email: `user${index + 1}@example.test`,
    reason: '管理情報'
  }));
  const data = { blacklistCount: 9, blacklist: people };
  context.setLatestBoardData(data);
  context.renderBlacklistForTest(data);

  const grid = elements.get('blacklist-grid');
  assert.equal((grid.innerHTML.match(/<article /g) || []).length, 8);
  assert.match(elements.get('blacklist-count-sub').textContent, /9人 ・ 1\/2ページ/);
  assert.match(grid.innerHTML, /&lt;script&gt;/);
  assert.doesNotMatch(grid.innerHTML, /example\.test|管理情報/);

  context.advanceBlacklistPageForTest();
  assert.equal((grid.innerHTML.match(/<article /g) || []).length, 1);
  assert.match(grid.innerHTML, /利用者9/);
  assert.match(elements.get('blacklist-count-sub').textContent, /2\/2ページ/);

  context.renderBlacklistForTest({ blacklistCount: 0, blacklist: [] });
  assert.equal(elements.get('blacklist-count-sub').textContent, '0人');
  assert.equal(grid.style.display, 'none');
  assert.match(elements.get('blacklist-empty').textContent, /現在、貸出制限中の利用者はいません/);
});

test('故障端末スライドは画面サイズに応じて大きなカードで表示する', () => {
  assert.match(boardStyles, /@media \(min-width: 981px\) and \(min-height: 621px\)\s*\{\s*\.board-slide\[data-slide="failures"\] \.board-loans-grid\s*\{[^}]*grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\);[^}]*grid-auto-rows:\s*minmax\(clamp\(190px,\s*26vh,\s*280px\),\s*auto\)/s);
  assert.match(boardStyles, /@media \(min-width: 641px\) and \(max-width: 980px\) and \(min-height: 621px\)\s*\{\s*\.board-slide\[data-slide="failures"\] \.board-loans-grid\s*\{[^}]*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\);[^}]*grid-auto-rows:\s*minmax\(clamp\(120px,\s*17vh,\s*160px\),\s*auto\)/s);
  assert.match(boardStyles, /\.board-slide\[data-slide="failures"\] \.board-fail-device\s*\{[^}]*font-size:\s*clamp\(34px,\s*2\.2vw,\s*44px\)/s);
  assert.match(boardStyles, /\.board-slide\[data-slide="failures"\] \.board-fail-meta\s*\{[^}]*font-size:\s*clamp\(20px,\s*1\.25vw,\s*25px\)/s);
});

test('接続警告はヘッダーに重ならず、概要の故障カードは対象端末を表示する場所を持つ', () => {
  const headerIndex = boardHtml.indexOf('<header class="board-header">');
  const offlineIndex = boardHtml.indexOf('<div class="board-offline-banner"');
  assert.ok(offlineIndex > headerIndex, '接続警告はヘッダーの後に配置すること');
  assert.match(boardHtml, /id="tile-broken-devices"/);
  assert.match(boardSource, /対象端末を確認してください/);
  assert.match(boardStyles, /\.board-slide\[data-slide="overview"\] \.board-tiles\s*\{[^}]*grid-auto-rows:\s*clamp\(150px,\s*20vh,\s*240px\)/s);
  assert.match(boardStyles, /@media \(min-width: 981px\) and \(max-width: 1100px\)/);
  assert.match(boardStyles, /@media \(min-width: 1101px\)\s*\{\s*\.board-loans-grid\s*\{\s*grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\)/);
});

test('サブモニターボードはスクロールせず、カードと分析を画面内に収める', () => {
  assert.match(boardStyles, /@media\s*\(max-width:\s*1100px\)/);
  assert.match(boardStyles, /@media\s*\(max-width:\s*980px\)/);
  assert.match(boardStyles, /@media\s*\(max-width:\s*420px\)/);
  assert.match(boardStyles, /@media\s*\(max-height:\s*620px\)/);
  assert.match(boardStyles, /@media\s*\(max-height:\s*800px\)\s*and\s*\(min-width:\s*641px\)/);
  assert.match(boardStyles, /@media\s*\(max-height:\s*420px\)/);
  assert.match(boardStyles, /@media\s*\(orientation:\s*portrait\)/);
  assert.match(boardStyles, /@media\s*\(min-width:\s*1600px\)\s*and\s*\(min-height:\s*900px\)/);
  assert.match(boardStyles, /\.board-slide\s*\{[^}]*position:\s*absolute/s);
  assert.match(boardStyles, /\.board-slide\.is-active\s*\{[^}]*overflow:\s*hidden/s);
  assert.match(boardStyles, /\.board-loans-grid\s*\{\s*overflow:\s*hidden;\s*\}/);
  assert.match(boardStyles, /\.board-activity-grid\s*\{[^}]*overflow-y:\s*auto/s);
  assert.match(boardStyles, /\.board-device-grid\s*\{[^}]*grid-auto-rows:\s*minmax\(0,\s*1fr\)/s);
  assert.match(boardStyles, /\.board-loans-grid,\s*\.board-activity-grid\s*\{[^}]*grid-auto-rows:\s*auto/s);
  assert.match(boardStyles, /grid-template-columns:\s*repeat\(auto-fit,\s*minmax\(min\(100%,\s*210px\),\s*1fr\)\)/);
});
