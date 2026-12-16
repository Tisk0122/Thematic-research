'use strict';
/*
 * 貸出状況ボード（board.html）のロジック。
 *
 * このページは HDMI 等で接続された拡張ディスプレイに、
 * scripts/board-watch.sh によって自動で開かれる「閲覧専用」の画面。
 * 生徒側の貸出・返却フロー（index.html / js/app.js）や管理画面
 * （admin.html / js/admin.js）とは完全に独立しており、
 * このファイルは /api/board-status を定期的に取得して描画するだけの
 * 単純なポーリング表示に徹する（書き込み系API呼び出しは一切行わない）。
 */

const POLL_INTERVAL_MS = 5000;
const ANALYTICS_POLL_INTERVAL_MS = 60 * 1000;
const DEFAULT_SLIDE_INTERVAL_SEC = 12;
const FETCH_TIMEOUT_MS = 4000;
const OFFLINE_BANNER_AFTER_MS = 12000; // 直近取得からこれだけ経ったら「切断中」表示
const LOAN_PAGE_SIZE = 8;
const FAILURE_PAGE_SIZE = 8;
const BLACKLIST_PAGE_SIZE = 8;

let _lastGoodAt = null;
let _consecutiveFailures = 0;
let _latestData = null;
let _analyticsRequestInFlight = false;
let _loanPage = 0;
let _failurePage = 0;
let _blacklistPage = 0;
let _todayActivityPage = 0;
const TODAY_ACTIVITY_PAGE_SIZE = 12;

let _slideDefs = []; // 現在表示すべきスライドID配列（データに応じて可変）
let _slideIndex = 0;
let _slideTimer = null;
let _slideProgressTimer = null;
let _slideStartedAt = 0;
let _slideIntervalSec = DEFAULT_SLIDE_INTERVAL_SEC;

const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------------
// 時計（データ取得とは独立に1秒ごとに更新する）
// ---------------------------------------------------------------------
function tickClock() {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  const timeEl = $('board-clock-time');
  if (timeEl) timeEl.textContent = `${hh}:${mm}:${ss}`;

  const days = ['日', '月', '火', '水', '木', '金', '土'];
  const dateEl = $('board-clock-date');
  if (dateEl) {
    dateEl.textContent = `${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日（${days[now.getDay()]}）`;
  }
  renderSyncCountdown();
}

// ---------------------------------------------------------------------
// データ取得
// ---------------------------------------------------------------------
async function fetchBoardStatus() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch('/api/board-status', { signal: controller.signal, cache: 'no-store' });
    clearTimeout(timer);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    if (!data || data.ok !== true) throw new Error(data && data.error || '不明なエラー');
    onFetchSuccess(data);
  } catch (e) {
    clearTimeout(timer);
    onFetchFailure(e);
  }
}

function onFetchSuccess(data) {
  _lastGoodAt = new Date();
  _consecutiveFailures = 0;
  _latestData = data;
  const testModeBadge = $('board-test-mode');
  if (testModeBadge) testModeBadge.hidden = !(data.settings && data.settings.testMode === true);
  setOfflineBannerVisible(false);
  $('board-boot').style.display = 'none';

  $('board-shell').style.display = 'flex';

  render(data);
  applySlideIntervalFromSettings(data);
}

function onFetchFailure(e) {
  _consecutiveFailures++;
  const sinceMs = _lastGoodAt ? (Date.now() - _lastGoodAt.getTime()) : null;
  // 初回起動でまだ一度も成功していない場合は起動オーバーレイのまま待つ
  if (!_lastGoodAt) return;
  if (sinceMs !== null && sinceMs > OFFLINE_BANNER_AFTER_MS) {
    setOfflineBannerVisible(true);
  }
}

function setOfflineBannerVisible(visible) {
  const el = $('board-offline-banner');
  if (!el) return;
  el.classList.toggle('is-visible', visible);
  if (visible) {
    const since = $('board-offline-since');
    if (since && _lastGoodAt) {
      const hh = String(_lastGoodAt.getHours()).padStart(2, '0');
      const mm = String(_lastGoodAt.getMinutes()).padStart(2, '0');
      const ss = String(_lastGoodAt.getSeconds()).padStart(2, '0');
      since.textContent = `${hh}:${mm}:${ss}`;
    }
  }
}

// ---------------------------------------------------------------------
// 描画
// ---------------------------------------------------------------------
function fmtTime(iso) {
  if (!iso) return '--:--';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '--:--';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function fmtElapsed(iso, now) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '-';
  const diffMin = Math.max(0, Math.floor((now.getTime() - d.getTime()) / 60000));
  if (diffMin < 60) return `${diffMin}分`;
  const days = Math.floor(diffMin / 1440);
  const h = Math.floor((diffMin % 1440) / 60);
  const m = diffMin % 60;
  if (days > 0) return `${days}日${h > 0 ? ` ${h}時間` : ''}${m > 0 ? ` ${m}分` : ''}`;
  return `${h}時間${m > 0 ? m + '分' : ''}`;
}

function fmtCheckoutDateTime(iso) {
  if (!iso) return '日時不明';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '日時不明';
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function fmtDueDateTime(iso) {
  if (!iso) return '日時不明';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '日時不明';
  return `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// 貸出休止の再開予定。日付のみ（YYYY-MM-DD）と日時（ISO）の両方に対応する。
function fmtOperatingUntil(value) {
  if (!value) return '';
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (dateOnly) {
    const year = Number(dateOnly[1]), month = Number(dateOnly[2]), day = Number(dateOnly[3]);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return '';
    date.setUTCDate(date.getUTCDate() + 1);
    return `${date.getUTCFullYear()}年${date.getUTCMonth() + 1}月${date.getUTCDate()}日`;
  }
  const d = new Date(value);
  if (isNaN(d.getTime())) return '';
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// 管理者の設定（メンテナンスモード／貸出休止）をヘッダー直下に表示する。
// どちらでもない通常時は帯自体を出さない。
function renderOperatingModes(data) {
  const operating = data.operating || {};
  const notices = $('board-mode-notices');
  if (!notices) return;
  const maintenance = operating.maintenanceMode === true;
  const suspended = operating.lendingSuspended === true;
  notices.hidden = !maintenance && !suspended;

  const maintenanceEl = $('board-mode-maintenance');
  if (maintenanceEl) maintenanceEl.hidden = !maintenance;

  const suspendedEl = $('board-mode-suspended');
  if (suspendedEl) suspendedEl.hidden = !suspended;

  const untilEl = $('board-mode-suspended-until');
  if (untilEl) {
    const until = suspended ? fmtOperatingUntil(operating.lendingSuspendedUntil) : '';
    untilEl.hidden = !until;
    untilEl.textContent = until ? `再開予定 ${until}` : '';
  }
}

function fmtDateShort(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

function fmtDateOnly(iso) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
  if (!match) return '';
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return '';
  return `${year}年${month}月${day}日`;
}

function formatClassName(className) {
  const value = String(className || '');
  const suffix = /^\d+$/.test(value) ? '組' : (/^[A-Za-z]+$/.test(value) ? '級' : '組');
  return value + suffix;
}

function formatStudentRecord(record) {
  const parts = [];
  if (record.grade) parts.push(record.grade);
  if (record.className) parts.push(formatClassName(record.className));
  if (record.attendanceNumber) parts.push(`${record.attendanceNumber}番`);
  return parts.join(' ・ ') || '学年・学級・出席番号未登録';
}

function render(data) {
  const now = new Date(data.serverTime || Date.now());
  const settings = data.settings || {};
  const showStudentDetails = settings.boardShowStudentDetails !== false;
  const showEventTimes = settings.boardShowEventTimes !== false;

  // --- 状態チップ ---
  setChip('chip-arduino', data.system && data.system.arduinoConnected, '施錠装置 接続中', '施錠装置 未接続');
  const syncOk = data.system && data.system.syncOk && !data.system.syncBlockedEmpty;
  setChip('chip-sync', syncOk, '正常', '要確認', 'chip-sync-state');
  renderSyncCountdown();
  renderOperatingModes(data);

  // --- 概観タイル ---
  const devices = data.devices || { total: 12, inUse: 0, available: 12, broken: 0 };
  $('tile-total-devices').textContent = devices.total ?? 12;
  $('tile-inuse').textContent = devices.inUse ?? 0;
  $('tile-available').textContent = Math.max(0, devices.available ?? 0);

  const overdueCount = (data.loans || []).filter(l => l.overdue).length;
  $('tile-overdue').textContent = overdueCount;
  $('tile-overdue-card').classList.toggle('is-zero', overdueCount === 0);

  const brokenCount = devices.broken ?? (data.failures || []).length;
  $('tile-broken').textContent = brokenCount;
  $('tile-broken-card').classList.toggle('is-zero', brokenCount === 0);
  const brokenDevices = $('tile-broken-devices');
  if (brokenDevices) {
    const failedIds = (data.failures || []).map(failure => failure.deviceId).filter(Boolean);
    brokenDevices.hidden = brokenCount === 0;
    brokenDevices.textContent = brokenCount === 0
      ? ''
      : failedIds.length > 0
        ? `対象 ${failedIds.slice(0, 3).map(escapeHtml).join('・')}${failedIds.length > 3 ? ` ほか${failedIds.length - 3}台` : ''}`
        : '対象端末を確認してください';
  }

  $('ov-today-checkouts').textContent = (data.today && data.today.checkouts) ?? 0;
  $('ov-today-returns').textContent = (data.today && data.today.returns) ?? 0;
  const lateCount = (data.today && data.today.lateReturns) || 0;
  $('ov-today-late').textContent = lateCount;
  $('ov-today-late-wrap').style.opacity = lateCount > 0 ? '1' : '0.45';

  // --- 端末ごとの利用・故障状態 ---
  const deviceList = Array.isArray(data.deviceList) ? data.deviceList : [];
  $('devices-count-sub').textContent = `${deviceList.length}台`;
  const devicesGrid = $('devices-grid');
  const devicesEmpty = $('devices-empty');
  if (deviceList.length === 0) {
    devicesGrid.innerHTML = '';
    devicesGrid.style.display = 'none';
    devicesEmpty.style.display = 'flex';
  } else {
    devicesGrid.style.display = 'grid';
    devicesEmpty.style.display = 'none';
    devicesGrid.innerHTML = deviceList.map(device => {
      const isBroken = !!device.broken;
      const isInUse = !!device.inUse;
      const className = isBroken ? 'is-broken' : (isInUse ? 'is-in-use' : 'is-available');
      const status = isBroken
        ? '故障中'
        : (isInUse ? '貸出中' : '貸出可能');
      const borrowerName = isInUse && device.borrowerName
        ? escapeHtml(device.borrowerName)
        : (isInUse ? '氏名未登録' : '—');
      const studentRecord = isInUse && showStudentDetails
        ? escapeHtml(formatStudentRecord(device))
        : '';
      return `
        <div class="board-device-card ${className}${device.overdue ? ' is-overdue' : ''}">
          <div class="board-device-card-top">
            <span class="board-device-id">${escapeHtml(device.deviceId || '-')}</span>
            ${device.overdue ? '<span class="board-device-overdue">延滞</span>' : ''}
          </div>
          <div class="board-device-status">${status}</div>
          <div class="board-device-borrower${isInUse ? '' : ' is-empty'}">
            <span class="board-device-borrower-label">${isBroken && isInUse ? '貸出中' : '貸出者'}</span>
            <strong class="board-device-borrower-name">${borrowerName}</strong>
            ${studentRecord ? `<span class="board-device-student-info">${studentRecord}</span>` : ''}
            ${isInUse ? `
              <div class="board-device-loan-meta">
                ${showEventTimes ? `<span>貸出日時</span><strong>${fmtCheckoutDateTime(device.checkoutTime)}</strong>
                <span>経過</span><strong>${fmtElapsed(device.checkoutTime, now)}</strong>` : ''}
              </div>` : ''}
          </div>
        </div>
      `;
    }).join('');
  }

  // --- 貸出中一覧 ---
  renderLoans(data);

  renderTodayActivity(data);

  // --- 故障端末 ---
  renderFailures(data);

  renderBlacklist(data);

  $('board-updated-at').textContent = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;

  updateSlideAvailability(data);
}

function renderLoans(data) {
  const loans = data.loans || [];
  const pageCount = Math.max(1, Math.ceil(loans.length / LOAN_PAGE_SIZE));
  const pageSize = Math.ceil(loans.length / pageCount);
  _loanPage %= pageCount;
  const start = _loanPage * pageSize;
  const page = loans.slice(start, start + pageSize);
  const settings = data.settings || {};
  const showStudentDetails = settings.boardShowStudentDetails !== false;
  const showEventTimes = settings.boardShowEventTimes !== false;
  const loansGrid = $('loans-grid');
  const loansEmpty = $('loans-empty');

  $('loans-count-sub').textContent = loans.length > 0
    ? `${loans.length}台${pageCount > 1 ? ` ・ ${_loanPage + 1}/${pageCount}ページ` : ''}`
    : '';
  if (loans.length === 0) {
    loansGrid.innerHTML = '';
    loansGrid.style.display = 'none';
    loansEmpty.style.display = 'flex';
    return;
  }

  loansGrid.style.display = 'grid';
  loansEmpty.style.display = 'none';
  loansGrid.innerHTML = page.map(loan => `
    <div class="board-loan-card ${loan.overdue ? 'is-overdue' : ''}">
      <div class="board-loan-card-top">
        <span class="board-loan-device">${escapeHtml(loan.deviceId || '-')}</span>
        ${loan.overdue ? '<span class="board-loan-badge">延滞</span>' : ''}
      </div>
      <div class="board-loan-name">${escapeHtml(loan.name || '氏名未登録')}</div>
      ${showStudentDetails ? `<div class="board-loan-student-info">${escapeHtml(formatStudentRecord(loan))}</div>` : ''}
      ${showEventTimes ? `<div class="board-loan-meta">
        <span>貸出 ${fmtCheckoutDateTime(loan.checkoutTime)}</span>
        <span class="board-loan-elapsed">経過 ${fmtElapsed(loan.checkoutTime, new Date(data.serverTime || Date.now()))}</span>
        <span class="${loan.overdue ? 'is-overdue-text' : ''}">期限 ${loan.dueTime ? fmtDueDateTime(loan.dueTime) : '-'}</span>
      </div>` : ''}
    </div>
  `).join('');
}

function advanceLoansPage() {
  if (!_latestData) return;
  const pageCount = Math.ceil((_latestData.loans || []).length / LOAN_PAGE_SIZE);
  if (pageCount <= 1) return;
  _loanPage = (_loanPage + 1) % pageCount;
  renderLoans(_latestData);
}

function renderFailures(data) {
  const failures = data.failures || [];
  const pageCount = Math.max(1, Math.ceil(failures.length / FAILURE_PAGE_SIZE));
  const pageSize = Math.ceil(failures.length / pageCount);
  _failurePage %= pageCount;
  const start = _failurePage * pageSize;
  const page = failures.slice(start, start + pageSize);
  $('failures-count-sub').textContent = `${failures.length}台${failures.length > 0 && pageCount > 1 ? ` ・ ${_failurePage + 1}/${pageCount}ページ` : ''}`;
  const failuresGrid = $('failures-grid');
  const failuresEmpty = $('failures-empty');
  failuresGrid.innerHTML = page.map(failure => `
    <div class="board-fail-card">
      <div class="board-fail-device">${escapeHtml(failure.deviceId || '-')}</div>
      <div class="board-fail-meta">報告日 ${fmtDateShort(failure.reportedAt)} ${fmtTime(failure.reportedAt)}</div>
    </div>
  `).join('');
  failuresGrid.style.display = failures.length === 0 ? 'none' : 'grid';
  failuresEmpty.style.display = failures.length === 0 ? 'flex' : 'none';
}

function renderBlacklist(data) {
  const people = Array.isArray(data.blacklist) ? data.blacklist : [];
  const total = Number.isSafeInteger(data.blacklistCount) && data.blacklistCount >= 0
    ? data.blacklistCount
    : people.length;
  const pageCount = Math.max(1, Math.ceil(people.length / BLACKLIST_PAGE_SIZE));
  _blacklistPage %= pageCount;
  const start = _blacklistPage * BLACKLIST_PAGE_SIZE;
  const page = people.slice(start, start + BLACKLIST_PAGE_SIZE);
  const count = $('blacklist-count-sub');
  const grid = $('blacklist-grid');
  const empty = $('blacklist-empty');

  count.textContent = `${total}人${pageCount > 1 ? ` ・ ${_blacklistPage + 1}/${pageCount}ページ` : ''}`;
  grid.innerHTML = page.map(person => {
    const name = person && typeof person.name === 'string' ? person.name.trim() : '';
    return `
      <article class="board-blacklist-card">
        <span class="board-blacklist-label">貸出制限中</span>
        <strong class="board-blacklist-name">${escapeHtml(name || '氏名未登録')}</strong>
      </article>
    `;
  }).join('');
  grid.classList.toggle('is-sparse', page.length > 0 && page.length <= 2);
  grid.classList.toggle('is-single', page.length === 1);
  grid.style.display = page.length > 0 ? 'grid' : 'none';
  empty.style.display = page.length > 0 ? 'none' : 'flex';
  empty.textContent = total > 0
    ? '利用者名を取得できません。管理画面で確認してください'
    : '現在、貸出制限中の利用者はいません';
}

function advanceBlacklistPage() {
  if (!_latestData) return;
  const pageCount = Math.ceil((Array.isArray(_latestData.blacklist) ? _latestData.blacklist.length : 0) / BLACKLIST_PAGE_SIZE);
  if (pageCount <= 1) return;
  _blacklistPage = (_blacklistPage + 1) % pageCount;
  renderBlacklist(_latestData);
}

function advanceFailuresPage() {
  if (!_latestData) return;
  const pageCount = Math.ceil((_latestData.failures || []).length / FAILURE_PAGE_SIZE);
  if (pageCount <= 1) return;
  _failurePage = (_failurePage + 1) % pageCount;
  renderFailures(_latestData);
}

function renderTodayActivity(data) {
  const today = data && data.today ? data.today : {};
  const activities = Array.isArray(today.activities) ? today.activities : [];
  const settings = data && data.settings ? data.settings : {};
  const showStudentDetails = settings.boardShowStudentDetails !== false;
  const showEventTimes = settings.boardShowEventTimes !== false;
  const grid = $('today-activity-grid');
  const empty = $('today-activity-empty');
  const count = $('today-activity-count');
  if (!grid || !empty || !count) return;

  if (activities.length === 0) {
    grid.replaceChildren();
    empty.style.display = 'flex';
    count.textContent = `貸出 ${today.checkouts || 0}件 ・ 返却 ${today.returns || 0}件`;
    _todayActivityPage = 0;
    return;
  }

  empty.style.display = 'none';
  const pageCount = Math.ceil(activities.length / TODAY_ACTIVITY_PAGE_SIZE);
  _todayActivityPage %= pageCount;
  const start = _todayActivityPage * TODAY_ACTIVITY_PAGE_SIZE;
  const page = activities.slice(start, start + TODAY_ACTIVITY_PAGE_SIZE);
  const end = start + page.length;
  count.textContent = `貸出 ${today.checkouts || 0}件 ・ 返却 ${today.returns || 0}件 ・ 延滞返却 ${today.lateReturns || 0}件 ・ ${start + 1}–${end}/${activities.length}件`;
  grid.innerHTML = page.map(activity => {
    const returned = activity.type === 'return';
    const eventLabel = returned
      ? (activity.overdue ? '延滞返却' : '返却済み')
      : '貸出';
    const studentDetails = showStudentDetails
      ? `<span class="board-activity-student">${escapeHtml(formatStudentRecord(activity))}</span>`
      : '';
    const eventTime = showEventTimes
      ? `<time class="board-activity-time">${fmtCheckoutDateTime(activity.occurredAt)}</time>`
      : '';
    return `
      <article class="board-activity-card${returned ? ' is-return' : ''}${activity.overdue ? ' is-overdue' : ''}">
        <div class="board-activity-card-top">
          <span class="board-activity-type">${eventLabel}</span>
          <strong class="board-activity-device">${escapeHtml(activity.deviceId || '-')}</strong>
        </div>
        <strong class="board-activity-name">${escapeHtml(activity.name || '氏名未登録')}</strong>
        ${studentDetails}
        ${eventTime}
      </article>
    `;
  }).join('');
}

function advanceTodayActivityPage() {
  const activities = _latestData && _latestData.today && Array.isArray(_latestData.today.activities)
    ? _latestData.today.activities
    : [];
  const pageCount = Math.ceil(activities.length / TODAY_ACTIVITY_PAGE_SIZE);
  if (pageCount <= 1) return;
  _todayActivityPage = (_todayActivityPage + 1) % pageCount;
  renderTodayActivity(_latestData);
}

async function fetchBoardAnalytics() {
  if (_latestData && _latestData.settings && _latestData.settings.testMode === true) {
    const status = $('analytics-status');
    if (status) status.textContent = 'テストモード中は貸出実績を表示しません。';
    return;
  }
  if (_analyticsRequestInFlight) return;
  _analyticsRequestInFlight = true;
  const status = $('analytics-status');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch('/api/board-analytics', { signal: controller.signal, cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    if (!data || data.ok !== true || !data.lendingSummary) throw new Error('Invalid lending summary response');
    renderBoardAnalytics(data);
  } catch (_) {
    if (status) status.textContent = '過去7日間の貸出実績を取得できません。現在の貸出状況は表示を継続しています。';
  } finally {
    clearTimeout(timer);
    _analyticsRequestInFlight = false;
  }
}

function renderBoardAnalytics(data) {
  const lending = data.lendingSummary;
  const from = fmtDateOnly(data.from);
  const to = fmtDateOnly(data.to);
  $('analytics-status').textContent = from && to
    ? `${from} 〜 ${to} の貸出実績`
    : '過去7日間の貸出実績';
  $('analytics-lending-loans').textContent = `${Number.isSafeInteger(lending.loans) && lending.loans >= 0 ? lending.loans : 0}件`;
  $('analytics-lending-returns').textContent = `${Number.isSafeInteger(lending.returnedLoans) && lending.returnedLoans >= 0 ? lending.returnedLoans : 0}件`;
  $('analytics-lending-overdue-returns').textContent = `${Number.isSafeInteger(lending.overdueReturns) && lending.overdueReturns >= 0 ? lending.overdueReturns : 0}件`;
  $('analytics-lending-overdue-rate').textContent = Number.isFinite(lending.overdueRate) && lending.overdueRate >= 0
    ? `${lending.overdueRate}%`
    : '-';
  const generatedAt = new Date(data.generatedAt);
  $('analytics-updated').textContent = Number.isNaN(generatedAt.getTime())
    ? ''
    : `集計更新 ${fmtTime(data.generatedAt)}`;
}

function formatSyncCountdown(nextRunAt, now = Date.now()) {
  if (nextRunAt === null || nextRunAt === undefined || nextRunAt === '') return '次回未定';
  const target = typeof nextRunAt === 'string' ? Date.parse(nextRunAt) : Number(nextRunAt);
  if (!Number.isFinite(target)) return '次回未定';
  if (target <= now) return '予定時刻経過';
  const remainingSec = Math.ceil((target - now) / 1000);
  if (remainingSec >= 3600) {
    const hours = Math.floor(remainingSec / 3600);
    const minutes = Math.floor((remainingSec % 3600) / 60);
    return `あと${hours}時間${minutes}分`;
  }
  const minutes = Math.floor(remainingSec / 60);
  const seconds = remainingSec % 60;
  return minutes > 0 ? `あと${minutes}分${String(seconds).padStart(2, '0')}秒` : `あと${seconds}秒`;
}

function renderSyncCountdown() {
  const countdown = $('chip-sync-countdown');
  if (!countdown) return;
  const sync = _latestData && _latestData.system && _latestData.system.spreadsheetSync;
  if (!sync || !sync.enabled) {
    countdown.textContent = '同期設定なし';
  } else if (sync.running) {
    countdown.textContent = '同期中…';
  } else {
    countdown.textContent = formatSyncCountdown(sync.nextRunAt);
  }
  const last = $('chip-sync-last');
  if (last) {
    if (sync && sync.lastOkAt) {
      const lastAt = new Date(sync.lastOkAt);
      const time = Number.isNaN(lastAt.getTime())
        ? '--:--:--'
        : `${String(lastAt.getHours()).padStart(2, '0')}:${String(lastAt.getMinutes()).padStart(2, '0')}:${String(lastAt.getSeconds()).padStart(2, '0')}`;
      last.textContent = `最終正常確認 ${time}`;
    } else {
      last.textContent = '最終正常確認 記録なし';
    }
  }
}

function setChip(id, ok, okText, warnText, labelId) {
  const el = $(id);
  if (!el) return;
  el.classList.toggle('is-ok', !!ok);
  el.classList.toggle('is-warn', !ok);
  const label = labelId ? $(labelId) : el.querySelector('.board-chip-label');
  if (label) label.textContent = ok ? okText : warnText;
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ---------------------------------------------------------------------
// スライドショー制御
// ---------------------------------------------------------------------
function updateSlideAvailability(data) {
  const defs = ['overview', 'devices', 'loans'];
  if (data.settings && data.settings.boardShowTodayActivity !== false) defs.push('today-activity');
  if (!(data.settings && data.settings.testMode === true)) defs.push('analytics');
  if ((data.failures || []).length > 0) defs.push('failures');
  const blacklistCount = data.blacklistCount ?? (Array.isArray(data.blacklist) ? data.blacklist.length : 0);
  if (data.settings && data.settings.boardShowBlacklist && blacklistCount > 0) defs.push('blacklist');

  const changed = JSON.stringify(defs) !== JSON.stringify(_slideDefs);
  _slideDefs = defs;
  renderDots();

  if (changed) {
    if (_slideIndex >= _slideDefs.length) _slideIndex = 0;
    showSlide(_slideIndex, false);
    resetSlideProgress();
  }
}

function renderDots() {
  const wrap = $('board-dots');
  if (wrap) {
    wrap.innerHTML = _slideDefs.map((_, i) =>
      `<span class="board-dot-indicator ${i === _slideIndex ? 'is-active' : ''}"></span>`
    ).join('');
  }
  const position = $('board-slide-position');
  if (position) {
    position.textContent = _slideDefs.length > 0
      ? `${_slideIndex + 1} / ${_slideDefs.length}`
      : '-- / --';
  }
  const canNavigate = _slideDefs.length > 1;
  const previousButton = $('board-prev-slide');
  const nextButton = $('board-next-slide');
  if (previousButton) previousButton.disabled = !canNavigate;
  if (nextButton) nextButton.disabled = !canNavigate;
  updateSlideProgress();
}

function showSlide(index, animate) {
  const sections = document.querySelectorAll('.board-slide');
  let activeSection = null;
  let targetSection = null;

  sections.forEach(sec => {
    if (sec.classList.contains('is-active')) activeSection = sec;
    if (sec.getAttribute('data-slide') === _slideDefs[index]) targetSection = sec;
  });

  const shouldAnimate = Boolean(animate && activeSection && targetSection && activeSection !== targetSection);
  const slides = $('board-slides');
  if (slides) slides.classList.toggle('is-transitioning', shouldAnimate);

  sections.forEach(sec => {
    const id = sec.getAttribute('data-slide');
    const shouldShow = _slideDefs[index] === id;
    if (shouldShow) {
      sec.classList.add('is-active');
      sec.classList.remove('is-leaving');
    } else {
      if (sec.classList.contains('is-active')) sec.classList.add('is-leaving');
      sec.classList.remove('is-active');
    }
  });
  renderDots();
}

function nextSlide() {
  if (_slideDefs.length <= 1) {
    updateSlideProgress();
    return;
  }
  _slideIndex = (_slideIndex + 1) % _slideDefs.length;
  showSlide(_slideIndex, true);
  resetSlideProgress();
}

function previousSlide() {
  if (_slideDefs.length <= 1) {
    updateSlideProgress();
    return;
  }
  _slideIndex = (_slideIndex - 1 + _slideDefs.length) % _slideDefs.length;
  showSlide(_slideIndex, true);
  resetSlideProgress();
}

function navigateManually(direction) {
  if (_slideDefs.length <= 1) return;
  if (direction < 0) previousSlide();
  else nextSlide();
  startSlideshow();
}

function applySlideIntervalFromSettings(data) {
  const sec = (data.settings && data.settings.boardSlideIntervalSec) || DEFAULT_SLIDE_INTERVAL_SEC;
  if (sec === _slideIntervalSec && _slideTimer) return; // 変更なしなら張り直さない
  _slideIntervalSec = sec;
  startSlideshow();
}

function startSlideshow() {
  stopSlideshow();
  const intervalMs = Math.max(3, _slideIntervalSec) * 1000;
  resetSlideProgress();
  _slideTimer = setInterval(nextSlide, intervalMs);
  _slideProgressTimer = setInterval(updateSlideProgress, 100);
}
function stopSlideshow() {
  if (_slideTimer) { clearInterval(_slideTimer); _slideTimer = null; }
  if (_slideProgressTimer) { clearInterval(_slideProgressTimer); _slideProgressTimer = null; }
  _slideStartedAt = 0;
  const progress = $('board-slide-progress');
  const fill = $('board-slide-progress-fill');
  if (progress) {
    progress.hidden = true;
    progress.setAttribute('aria-valuenow', '0');
  }
  if (fill) fill.style.width = '0%';
}

function resetSlideProgress() {
  _slideStartedAt = Date.now();
  updateSlideProgress();
}

function updateSlideProgress() {
  const progress = $('board-slide-progress');
  const fill = $('board-slide-progress-fill');
  if (!progress || !fill) return;
  if (_slideDefs.length <= 1 || !_slideStartedAt) {
    progress.hidden = true;
    progress.setAttribute('aria-valuenow', '0');
    fill.style.width = '0%';
    return;
  }
  const intervalMs = Math.max(3, _slideIntervalSec) * 1000;
  const percent = Math.min(100, Math.max(0, ((Date.now() - _slideStartedAt) / intervalMs) * 100));
  progress.hidden = false;
  progress.setAttribute('aria-valuenow', String(Math.floor(percent)));
  fill.style.width = `${percent}%`;
}

// ---------------------------------------------------------------------
// 起動
// ---------------------------------------------------------------------
function init() {
  tickClock();
  setInterval(tickClock, 1000);

  $('board-prev-slide').addEventListener('click', () => navigateManually(-1));
  $('board-next-slide').addEventListener('click', () => navigateManually(1));
  showSlide(0, false);
  fetchBoardStatus();
  setInterval(fetchBoardStatus, POLL_INTERVAL_MS);
  fetchBoardAnalytics();
  setInterval(fetchBoardAnalytics, ANALYTICS_POLL_INTERVAL_MS);
  setInterval(advanceLoansPage, 5000);
  setInterval(advanceFailuresPage, 5000);
  setInterval(advanceBlacklistPage, 5000);
  setInterval(advanceTodayActivityPage, 5000);
}

document.addEventListener('DOMContentLoaded', init);