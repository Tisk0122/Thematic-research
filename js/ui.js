'use strict';

let _navSeq = 0;
let _pendingPageTransition = null;
let _testModeScenario = { scenario: 'none', pageId: '' };
const _testScenarioStatusOverlays = {
  'daily-checkout-closed': 'daily-checkout-closed',
  maintenance: 'maintenance-overlay',
  'lending-suspended': 'lending-suspended-overlay',
  'arduino-disconnected': 'arduino-down-overlay'
};
let _sysSettings = {
  checkoutFields: 'all',
  classOptions: ['A', 'B', 'C', 'D', 'E', 'F'],
  returnVerify: true,
  idleTimeoutEnabled: true,
  idleTimeoutMinutes: 2,
  ecoModeEnabled: true,
  ecoModeIdleMinutes: 2,
  ecoModeScreenOffEnabled: true,
  ecoModeNightStart: '20:00',
  ecoModeNightEnd: '05:00',
  ecoModeScreenOffMinutes: 5,
  blThreshold: 1,
  blDuration: 1,
  blReoffense: 'double',
  returnDeadlineHour: 17,
  returnDeadlineMinute: 0,
  gracePeriodMinutes: 0,
  overdueGlobalSuspensionEnabled: true,
  overdueGlobalSuspensionDays: 7,
  logoutCameraCheckEnabled: true,
  lendingSuspended: false,
  lendingSuspendedUntil: '',
  overdueLendingSuspendedUntil: ''
};

let _adminTapQueue = Promise.resolve();
let _adminTriggerLockedUntil = 0;

async function _sendAdminTap(deviceId) {
  if (Date.now() < _adminTriggerLockedUntil) return;
  try {
    const res = await fetch('/api/admin-trigger', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tap: deviceId })
    });
    const data = await res.json();
    if (res.status === 429 || data.state === 'locked') {
      _adminTriggerLockedUntil = Date.now() + Number(data.lockMs || 60000);
      return;
    }
    if (data.state === 'match') showAdminPasswordDialog();
  } catch (error) {
    dlog('[AdminTrigger] タップ報告に失敗しました', error);
  }
}

function reportAdminTap(deviceId) {
  if (Date.now() < _adminTriggerLockedUntil) return;
  _adminTapQueue = _adminTapQueue.then(() => _sendAdminTap(deviceId));
}

function initAdminTrigger() {
  if (window.__adminTriggerBound) return;
  const grid = document.getElementById('door-status-grid');
  if (!grid) return;
  grid.addEventListener('click', event => {
    const tile = event.target.closest('[data-device-id]');
    if (!tile) return;
    reportAdminTap(tile.dataset.deviceId);
  });
  window.__adminTriggerBound = true;
}

function showAdminPasswordDialog() {
  location.href = 'admin.html';
}

function dlog(...args) {
  if (_sysSettings.enableDebugLogs === true) console.log(...args);
}

let _doorPollTimer = null;
let _doorPollTimeout = null;
let _doorEventSource = null;
let _doorPollGeneration = 0; // startDoorPolling の開始サイクルを識別する世代番号
let _doorNotOpenedTimer = null;
let _doorOpenWarningTimer = null;
const DOOR_OPEN_WARNING_MS = 30000;

const _connState = {
  server: true,       // ローカルNodeサーバー
  gas: true,          // GAS（インターネット）
  arduino: true,      // Arduinoシリアル
  serverUpdated: null,  // Date
  gasUpdated: null,
};

const CACHE_KEYS = {
  loans: 'cache_loans',
  failures: 'cache_failures',
  doorStatus: 'cache_door_status',
  doorConnected: 'cache_door_connected',
};
function _saveCache(key, data) {
  try { localStorage.setItem(key, JSON.stringify({ data, ts: Date.now() })); } catch (_) { }
}
function _loadCache(key) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed;
  } catch (_) { return null; }
}

function _setConnState(service, ok) {
  if (service === 'server') {
    _connState.server = ok;
    if (ok) _connState.serverUpdated = new Date();
  } else if (service === 'gas') {
    _connState.gas = ok;
    if (ok) _connState.gasUpdated = new Date();
  } else if (service === 'arduino') {
    _connState.arduino = !!ok;
    _updateArduinoDownScreen(!!ok);
  }
}

// Arduino（施錠装置）との接続が切れている間、キオスク画面全体を覆う
// 「システム停止画面」を表示する。解錠指示そのものが物理的に届かない
// 以上、貸出・返却の一部だけを止めても中途半端な状態を招くだけなので、
// 操作そのものを全面的に止め、原因（Arduino切断）をはっきり伝える。
// 進行中の無操作タイムアウト表示は意味が無いため、この画面を出す際に閉じる。
function _updateArduinoDownScreen(connected) {
  const overlay = document.getElementById('arduino-down-overlay');
  if (!overlay) return;

  // テストモードでは実際のArduino切断中でも動作確認を続けられるようにする
  // （「arduino-disconnected」シナリオの再現表示は従来どおり行う）。
  if ((!connected && _sysSettings.testMode !== true) || _testModeScenario.scenario === 'arduino-disconnected') {
    _setSystemStatusOverlay('arduino-down-overlay', true);
    document.body.classList.add('has-arduino-down-overlay');

    if (typeof hideIdleCountdown === 'function') hideIdleCountdown();
  } else {
    _setSystemStatusOverlay('arduino-down-overlay', false);
    document.body.classList.remove('has-arduino-down-overlay');
  }
}

function _setSystemStatusOverlay(id, active) {
  const overlay = document.getElementById(id);
  if (!overlay) return;
  overlay.dataset.realStatusActive = active ? 'true' : 'false';
  const simulated = typeof _sysSettings !== 'undefined' && _sysSettings.testMode === true
    && typeof _testScenarioStatusOverlays !== 'undefined'
    && typeof _testModeScenario !== 'undefined'
    && _testScenarioStatusOverlays[_testModeScenario.scenario] === id;
  overlay.dataset.statusActive = active || simulated ? 'true' : 'false';
  _syncSystemStatusBackground();
}

function _setTestScenarioPagesInert(inert) {
  document.querySelectorAll('.page').forEach(page => {
    if (inert) {
      if (!Object.prototype.hasOwnProperty.call(page.dataset, 'testScenarioInert')) {
        page.dataset.testScenarioInert = String(page.inert);
      }
      page.inert = true;
    } else if (Object.prototype.hasOwnProperty.call(page.dataset, 'testScenarioInert')) {
      page.inert = page.dataset.testScenarioInert === 'true';
      delete page.dataset.testScenarioInert;
    }
  });
}

function setTestModeScenario(value) {
  const allowedScenarios = new Set([
    'none', 'eco-mode', 'overdue', 'daily-checkout-closed', 'maintenance',
    'lending-suspended', 'arduino-disconnected', 'page-preview'
  ]);
  const pageIds = new Set([
    'top', 'checkout', 'checkout-confirm', 'checkout-door', 'checkout-warning',
    'restriction-notice', 'return-select', 'return-confirm', 'return-checklist',
    'logout-guide', 'logout-verify', 'damage-report', 'damage-teacher',
    'damage-no-teacher', 'return-door', 'return-done'
  ]);
  let next = value && allowedScenarios.has(value.scenario)
    ? { scenario: value.scenario, pageId: typeof value.pageId === 'string' ? value.pageId : '' }
    : { scenario: 'none', pageId: '' };
  if (_sysSettings.testMode !== true ||
      (next.scenario === 'page-preview' && !pageIds.has(next.pageId))) {
    next = { scenario: 'none', pageId: '' };
  }

  const previous = _testModeScenario;
  _testModeScenario = next;
  // 背面を操作不能にするのは「画面プレビュー」だけ。エコモードなどの実演シナリオは
  // 表示を確認したあとタップで通常操作（貸出・返却）に戻れる必要がある。
  _setTestScenarioPagesInert(next.scenario === 'page-preview');
  ['arduino-down-overlay', 'maintenance-overlay', 'lending-suspended-overlay', 'daily-checkout-closed']
    .forEach(id => {
      const overlay = document.getElementById(id);
      if (!overlay) return;
      const realActive = overlay.dataset.realStatusActive === 'true';
      const simulated = _sysSettings.testMode === true
        && _testScenarioStatusOverlays[next.scenario] === id;
      overlay.dataset.statusActive = realActive || simulated ? 'true' : 'false';
    });
  _syncSystemStatusBackground();

  const arduinoOverlayActive = document.getElementById('arduino-down-overlay')?.dataset.statusActive === 'true';
  document.body.classList.toggle('has-arduino-down-overlay', arduinoOverlayActive);
  if (window.EcoMode && next.scenario !== 'eco-mode') window.EcoMode.clearTestPreview();

  if (next.scenario === 'page-preview') {
    goTo(next.pageId, true);
  } else if (previous.scenario === 'page-preview') {
    goTo('top', true);
  } else if (next.scenario === 'eco-mode' && previous.scenario !== 'eco-mode') {
    goTo('top', true).then(() => {
      if (window.EcoMode) window.EcoMode.previewForTest();
    });
  } else if (next.scenario === 'eco-mode' && window.EcoMode) {
    window.EcoMode.previewForTest();
  }
}

function _syncSystemStatusBackground() {
  const priority = ['arduino-down-overlay', 'maintenance-overlay', 'lending-suspended-overlay', 'daily-checkout-closed'];
  const activeId = priority.find(id => {
    const overlay = document.getElementById(id);
    return overlay && overlay.dataset.statusActive === 'true';
  });
  for (const id of priority) {
    const overlay = document.getElementById(id);
    if (overlay) overlay.style.display = id === activeId ? 'flex' : 'none';
  }
  const isVisible = !!activeId;
  document.body.classList.toggle('has-system-status-overlay', isVisible);
}

function _isAnyConnected() {
  return _connState.server || _connState.gas;
}
function _isFullyConnected() {
  return _connState.server && (_sysSettings.testMode === true || _connState.gas);
}

function _cancelPendingPageTransition() {
  const pending = _pendingPageTransition;
  if (!pending) return [];
  clearTimeout(pending.timeout);
  clearTimeout(pending.leaveTimeout);
  pending.page.removeEventListener('transitionend', pending.onEnd);
  // キャンセル時は退場中ページの is-leaving を即時クリア
  if (pending.leavingPage) {
    pending.leavingPage.classList.remove('is-leaving');
  }
  _pendingPageTransition = null;
  return pending.waiters;
}

function _finishPageTransition(pending) {
  if (_pendingPageTransition !== pending) return;
  _cancelPendingPageTransition();
  pending.waiters.forEach(resolve => resolve());
}

const IDLE_COUNTDOWN_SEC = 15; // カウントダウン表示時間
let _idleTimer = null;
let _idleCountdownInterval = null;

function goTo(name, _force) {
  if (_navLocked && !_force) {
    showFlash('top', 'error', '扉の操作が完了するまでお待ちください');
    return;
  }
  if (_force) _navLocked = false;

  if (name !== 'checkout-door' && isPageActive('checkout-door')
    && window._pendingCheckoutLoanId && window._pendingCheckoutSessionId
    && typeof gasCall === 'function') {
    const loanId = window._pendingCheckoutLoanId;
    const sessionId = window._pendingCheckoutSessionId;
    window._pendingCheckoutLoanId = null;
    window._pendingCheckoutSessionId = null;
    gasCall('checkoutCancel', { loanId, sessionId }).catch(e => {
      console.error('貸出予約を解除できませんでした:', e);
    });
  }
  _navSeq++;
  hideLoading();
  cancelAutoReturn();
  cancelRestrictionNoticeAutoReturn();
  cancelManualCompleteAutoReturn(); // ページ遷移時は「手動完了待ち」の自動復帰タイマーも解除
  stopDoorPolling(); // ページ遷移時は扉ポーリングを停止
  stopIdleTimer();   // 遷移時は一度タイマーを止める

  if (typeof CameraModule !== 'undefined' && CameraModule.abortIfOrphan) {
    CameraModule.abortIfOrphan(name);
  }

  if (typeof LogoutCheck !== 'undefined') {
    LogoutCheck.stop();
  }

  // ログアウト確認のカメラ・ポーリング・タイマー類を一括停止する。
  // これを怠るとページを離れた後もバックグラウンドでカメラ確認が走り続ける
  // （モデル読み込み待ちのポーリングが再開してカメラを起動してしまう）。
  if (typeof _cleanupLogoutSession === 'function') {
    _cleanupLogoutSession();
  }

  if (typeof closeLogoutExampleModal === 'function') {
    closeLogoutExampleModal();
  }

  const page = document.getElementById('page-' + name);
  if (!page) { console.error('Page not found: page-' + name); return; }

  const previousTransitionWaiters = _cancelPendingPageTransition();
  const currentPage = document.querySelector('.page.active');
  // CSS .page transition と合わせる（layout.css の transition 値と同期すること）
  const ENTER_MS = 220;
  const LEAVE_MS = 150;
  let resolveActivation;
  const activationPromise = new Promise(resolve => {
    resolveActivation = resolve;
  });
  const transitionWaiters = [...previousTransitionWaiters, resolveActivation];

  const _activate = () => {
    // active を全ページから外してから入場ページに付与する。
    // is-leaving のクリアはここでは行わない。leavingPage に付与した直後に
    // _activate() が呼ばれるため、ここで querySelectorAll('.page.is-leaving') を
    // 除去すると「付けたばかりの is-leaving を即削除」してしまい、
    // 退場フェードアウトが一切動かなくなる（同一イベントループ内で add→remove
    // するとブラウザは最終状態にジャンプするため）。
    // 前回の遷移で残った is-leaving は _cancelPendingPageTransition() で
    // 既にクリア済みなので、ここでの追加クリアは不要。
    document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
    page.classList.add('active');
    // 実際の縦スクロールコンテナは .page-inner（overflow-y:auto）。
    // .scroll-area は overflow:hidden でスクロールしないため、これだけを
    // リセットしても画面遷移時にスクロール位置が残っていた。
    const scrollArea = document.querySelector('.scroll-area');
    if (scrollArea) scrollArea.scrollTop = 0;
    const pageInner = page.querySelector('.page-inner');
    if (pageInner) pageInner.scrollTop = 0;
  };

  // 同じページへの遷移は即時処理。通常時はCSSで前後の画面を同時にクロスフェードする。
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!currentPage || currentPage === page || reduced) {
    _activate();
    transitionWaiters.forEach(resolve => resolve());
  } else {
    const leavingPage = currentPage;
    const pending = {
      page,
      leavingPage,
      waiters: transitionWaiters,
      timeout: null,
      leaveTimeout: null,
      onEnd: null
    };
    pending.onEnd = event => {
      if (event.target === page && event.propertyName === 'opacity') {
        _finishPageTransition(pending);
      }
    };
    _pendingPageTransition = pending;

    // 1. 退場ページに is-leaving を付けてフェードアウト開始
    leavingPage.classList.add('is-leaving');

    // 2. rAF で退場開始を1フレーム先行させ、入場を次フレームで開始する。
    //    同フレームで is-leaving 付与と _activate() を行うと、ブラウザが
    //    退場初動を描画できず最終状態にジャンプして残像・ガクつきが発生する。
    //    2重 rAF で paint を挟み、退場フェードの初動を確実に描画してから入場。
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (_pendingPageTransition !== pending) return;
        // 2. 入場ページをアクティブ化（退場フェードとクロスフェード）
        _activate();
        page.addEventListener('transitionend', pending.onEnd);
      });
    });

    // 3. 退場ページのクリーンアップ（退場アニメーション完了後）
    pending.leaveTimeout = setTimeout(() => {
      leavingPage.classList.remove('is-leaving');
    }, LEAVE_MS + 40);

    // 4. フォールバックタイムアウト（transitionend が発火しない場合）
    pending.timeout = setTimeout(() => {
      _finishPageTransition(pending);
    }, ENTER_MS + 80);
  }

  // applySettingsToUI() はページ遷移トランジション完了後に実行する。
  // 遷移開始直後に同期実行すると renderEmailPatterns() / renderClassOptions() の
  // innerHTML 書き換えや updateCheckoutSteps() の強制リフロー（void offsetWidth）が
  // CSSトランジション（220ms）と同一フレームで競合し、メインスレッド・GPUを奪い合って
  // アニメーションがカクつく原因になる。
  // activationPromise は transitionend またはフォールバックタイムアウトで解決されるため、
  // その後に実行すればトランジションの描画を妨げない。
  activationPromise.then(() => {
    if (typeof applySettingsToUI === 'function') {
      applySettingsToUI();
    }
  });

  if (name === 'top') {
    if (typeof resetCheckoutForm === 'function') {
      resetCheckoutForm({
        doc: document,
        resetDobPickerInput,
        resetGradeSelection,
        resetNameKeyboardMode,
      });
    }
    if (typeof resetDobPickerInput === 'function') {
      resetDobPickerInput('rc-dob');
    }
    if (typeof clearDoorTileHighlight === 'function') clearDoorTileHighlight();

    const _seq = _navSeq;
    Promise.resolve().then(() => {
      if (_seq === _navSeq) updateTopPageInBackground();
    });
  }

  startIdleTimer();

  if (name === 'return-select') loadReturnList();
  if (name === 'return-done') startAutoReturn();
  if (name === 'checkout-warning') startWarnAutoReturn();
  if (name === 'restriction-notice') startRestrictionNoticeAutoReturn();

  return activationPromise;
}

const RESTRICTION_NOTICE_AUTO_SEC = 20;
let _restrictionNoticeTimer = null;
let _restrictionNoticeTick = null;

function cancelRestrictionNoticeAutoReturn() {
  if (_restrictionNoticeTimer) {
    clearTimeout(_restrictionNoticeTimer);
    _restrictionNoticeTimer = null;
  }
  if (_restrictionNoticeTick) {
    clearInterval(_restrictionNoticeTick);
    _restrictionNoticeTick = null;
  }
  const bar = document.getElementById('restriction-notice-progress');
  if (bar) {
    bar.style.transition = 'none';
    bar.style.transform = 'scaleX(1)';
  }
}

function startRestrictionNoticeAutoReturn() {
  cancelRestrictionNoticeAutoReturn();
  const bar = document.getElementById('restriction-notice-progress');
  const label = document.getElementById('restriction-notice-timer-label');
  if (!bar || !label) return;

  const durationMs = RESTRICTION_NOTICE_AUTO_SEC * 1000;
  const deadline = Date.now() + durationMs;
  const updateCountdown = () => {
    const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    label.textContent = `${remaining}秒後にトップ画面へ戻ります`;
    if (remaining === 0 && _restrictionNoticeTick) {
      clearInterval(_restrictionNoticeTick);
      _restrictionNoticeTick = null;
    }
  };

  bar.style.transition = 'none';
  bar.style.transform = 'scaleX(1)';
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      bar.style.transition = `transform ${durationMs}ms linear`;
      bar.style.transform = 'scaleX(0)';
    });
  });
  updateCountdown();
  _restrictionNoticeTick = setInterval(updateCountdown, 250);
  _restrictionNoticeTimer = setTimeout(() => {
    _restrictionNoticeTimer = null;
    goTo('top', true);
  }, durationMs);
}

const LOADING_SHOW_DELAY_MS = 300;
let _loadingShowTimer = null;

function _startLoadingSafetyTimer(overlay) {
  if (window._loadingSafetyTimer) clearTimeout(window._loadingSafetyTimer);
  window._loadingSafetyTimer = setTimeout(() => {
    if (overlay.classList.contains('show')) {
      hideLoading();
      showFlash('top', 'error', 'ローディングがタイムアウトしました。もう一度お試しください');
    }
  }, 30000);
}

function showLoading(label, sub, type = 'default', progress = null) {
  stopIdleTimer(); // ローディング中はタイマーを停止

  const overlay = document.getElementById('loading-overlay');
  if (!overlay) return;

  if (label) { const el = document.getElementById('loading-label'); if (el) el.textContent = label; }
  if (sub !== undefined) { const el = document.getElementById('loading-sub'); if (el) el.textContent = sub; }

  const barEl = document.getElementById('loading-progress-bar');
  const pctEl = document.getElementById('loading-percentage');
  if (barEl && pctEl) {
    const p = Number(progress);
    if (progress === null || isNaN(p)) {
      barEl.style.width = '';
      barEl.classList.add('indeterminate');
      pctEl.textContent = '';
    } else {
      const val = Math.max(0, Math.min(100, p));
      barEl.classList.remove('indeterminate');
      barEl.style.width = val + '%';
      pctEl.textContent = Math.round(val) + '%';
    }
  }

  document.body.style.pointerEvents = 'none';

  if (overlay.classList.contains('show')) {
    _startLoadingSafetyTimer(overlay);
    return;
  }
  if (_loadingShowTimer) return;

  _loadingShowTimer = setTimeout(() => {
    _loadingShowTimer = null;
    overlay.classList.add('show');
    _startLoadingSafetyTimer(overlay);
  }, LOADING_SHOW_DELAY_MS);
}

function hideLoading(expectedLabel) {
  const labelEl = document.getElementById('loading-label');
  if (expectedLabel && labelEl && labelEl.textContent !== expectedLabel) return;
  if (_loadingShowTimer) {
    clearTimeout(_loadingShowTimer);
    _loadingShowTimer = null;
  }
  if (window._loadingSafetyTimer) { clearTimeout(window._loadingSafetyTimer); window._loadingSafetyTimer = null; }
  const overlay = document.getElementById('loading-overlay');
  if (overlay) overlay.classList.remove('show');
  document.body.style.pointerEvents = '';

  startIdleTimer();
}

function showFlash(_page, type, msg) {
  showToast(msg, type === 'success' ? 'success' : (type === 'error' ? 'error' : 'info'));
  // エラー時は、現在表示中のページカード（.page-inner）を軽くシェイクして、
  // トーストの文字だけでなく画面の動きでも「うまくいかなかった」ことを伝える。
  if (type === 'error') {
    const activePage = document.querySelector('.page.active .page-inner') || document.querySelector('.page.active');
    if (activePage) _shakeElement(activePage);
  }
}

function startClock() {
  if (window._clockInterval) clearInterval(window._clockInterval);
  const el = document.getElementById('header-clock');
  if (!el) return;
  const update = () => {
    const now = new Date();
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    const hh = String(now.getHours()).padStart(2, '0');
    const min = String(now.getMinutes()).padStart(2, '0');
    const ss = String(now.getSeconds()).padStart(2, '0');
    el.textContent = mm + '/' + dd + '  ' + hh + ':' + min + ':' + ss;
  };
  update();
  window._clockInterval = setInterval(update, 1_000);
}

const AUTO_RETURN_SEC = 8;
let _autoReturnTimer = null;
let _autoReturnTick = null;

function startAutoReturn() {
  cancelAutoReturn();
  const fill = document.getElementById('auto-return-fill');
  const label = document.getElementById('auto-return-label');
  if (!fill || !label) return;

  fill.style.transition = 'none';
  fill.style.transform = 'scaleX(1)';

  let remaining = AUTO_RETURN_SEC;
  label.textContent = remaining + '秒後に自動でトップへ戻ります';

  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      fill.style.transition = `transform ${AUTO_RETURN_SEC * 1000}ms linear`;
      fill.style.transform = 'scaleX(0)';
    });
  });

  _autoReturnTick = setInterval(() => {
    remaining--;
    if (remaining > 0) label.textContent = remaining + '秒後に自動でトップへ戻ります';
    else clearInterval(_autoReturnTick);
  }, 1000);

  _autoReturnTimer = setTimeout(() => { goTo('top'); }, AUTO_RETURN_SEC * 1000);
}

function cancelAutoReturn() {
  if (_autoReturnTimer) { clearTimeout(_autoReturnTimer); _autoReturnTimer = null; }
  if (_autoReturnTick) { clearInterval(_autoReturnTick); _autoReturnTick = null; }
  const fill = document.getElementById('auto-return-fill');
  if (fill) { fill.style.transition = 'none'; fill.style.transform = 'scaleX(1)'; }
}

// 延滞・ブラックリストの案内文は情報量が多いため20秒確保する。
// 画面をタッチ/クリックしている間はカウントを一時停止し、
// 放したら再開する（読んでいる途中に消えるのを防ぐ）。
const WARN_AUTO_SEC = 20;
let _warnAutoTimer  = null;
let _warnAutoTick   = null;
let _warnPaused     = false;
let _warnRemaining  = WARN_AUTO_SEC;
let _warnBarStartedAt = null;
let _warnBarRemainingMs = null;

function _warnPause() {
  if (_warnPaused) return;
  _warnPaused = true;
  if (_warnAutoTimer) { clearTimeout(_warnAutoTimer); _warnAutoTimer = null; }
  if (_warnAutoTick)  { clearInterval(_warnAutoTick);  _warnAutoTick  = null; }
  // プログレスバーをその場で止める
  const bar = document.getElementById('warn-progress-bar');
  if (bar) {
    const elapsed = _warnBarStartedAt ? (Date.now() - _warnBarStartedAt) : 0;
    _warnBarRemainingMs = Math.max(0, (_warnBarRemainingMs || WARN_AUTO_SEC * 1000) - elapsed);
    bar.style.transition = 'none';
    const scale = _warnBarRemainingMs / (WARN_AUTO_SEC * 1000);
    bar.style.transform = `scaleX(${scale})`;
  }
  const label = document.getElementById('warn-timer-label');
  if (label) label.textContent = '（タッチ中は停止）';
}

function _warnResume() {
  if (!_warnPaused) return;
  _warnPaused = false;
  const bar   = document.getElementById('warn-progress-bar');
  const label = document.getElementById('warn-timer-label');
  if (!bar || !label) return;

  const remainingMs = _warnBarRemainingMs || 0;
  _warnBarStartedAt = Date.now();
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      bar.style.transition = `transform ${remainingMs}ms linear`;
      bar.style.transform  = 'scaleX(0)';
    });
  });

  label.textContent = _warnRemaining + '秒後にトップへ戻ります';
  _warnAutoTick = setInterval(() => {
    _warnRemaining--;
    if (_warnRemaining > 0) label.textContent = _warnRemaining + '秒後にトップへ戻ります';
    else clearInterval(_warnAutoTick);
  }, 1000);

  _warnAutoTimer = setTimeout(() => { goTo('top'); }, remainingMs);
}

function _warnAttachPauseListeners() {
  const page = document.getElementById('page-checkout-warning');
  if (!page) return;
  page.addEventListener('pointerdown', _warnPause,  { passive: true });
  page.addEventListener('pointerup',   _warnResume, { passive: true });
  page.addEventListener('pointerleave',_warnResume, { passive: true });
}

function _warnDetachPauseListeners() {
  const page = document.getElementById('page-checkout-warning');
  if (!page) return;
  page.removeEventListener('pointerdown', _warnPause);
  page.removeEventListener('pointerup',   _warnResume);
  page.removeEventListener('pointerleave',_warnResume);
}

function startWarnAutoReturn() {
  cancelWarnAutoReturn();
  const bar   = document.getElementById('warn-progress-bar');
  const label = document.getElementById('warn-timer-label');
  if (!bar || !label) return;

  if (window._checkoutRecordingSavePending === true) {
    label.textContent = '本人確認録画の保存を確認しています…';
    return;
  }

  _warnPaused          = false;
  _warnRemaining       = WARN_AUTO_SEC;
  _warnBarRemainingMs  = WARN_AUTO_SEC * 1000;
  _warnBarStartedAt    = Date.now();

  bar.style.transition = 'none';
  bar.style.transform  = 'scaleX(1)';
  label.textContent    = _warnRemaining + '秒後にトップへ戻ります';

  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      bar.style.transition = `transform ${WARN_AUTO_SEC * 1000}ms linear`;
      bar.style.transform  = 'scaleX(0)';
    });
  });

  _warnAutoTick = setInterval(() => {
    _warnRemaining--;
    if (_warnRemaining > 0) label.textContent = _warnRemaining + '秒後にトップへ戻ります';
    else clearInterval(_warnAutoTick);
  }, 1000);

  _warnAutoTimer = setTimeout(() => { goTo('top'); }, WARN_AUTO_SEC * 1000);
  _warnAttachPauseListeners();
}

function cancelWarnAutoReturn() {
  _warnDetachPauseListeners();
  if (_warnAutoTimer) { clearTimeout(_warnAutoTimer);  _warnAutoTimer = null; }
  if (_warnAutoTick)  { clearInterval(_warnAutoTick);  _warnAutoTick  = null; }
  _warnPaused = false;
  const bar = document.getElementById('warn-progress-bar');
  if (bar) { bar.style.transition = 'none'; bar.style.transform = 'scaleX(1)'; }
}

// 「手動で完了する」ボタンが表示された状態（扉が閉まったことを検知できない、
// またはロック装置に接続できない場合）で、生徒がその場を離れてしまうと、
// 画面が固定されたままになり次の利用者がキオスクを使えなくなる。
// これを防ぐため、ボタン表示から一定時間操作がなければ自動的にトップへ戻す。
// なお、貸出・返却の記録（active_loans等）自体はこの時点で既にDBに保持されて
// おり、トップに戻っても消えない。放置された記録は管理画面の「貸出・履歴」
// タブから「強制返却」等で管理者が事後的に解消できる。
const MANUAL_COMPLETE_AUTO_RETURN_SEC = 240; // 4分
let _manualCompleteAutoTimer = null;
let _manualCompleteAutoTick = null;

function startManualCompleteAutoReturn(kind) {
  cancelManualCompleteAutoReturn();
  const hint = document.getElementById(`${kind}-manual-auto-hint`);
  if (!hint) return;

  let remaining = MANUAL_COMPLETE_AUTO_RETURN_SEC;
  const render = () => {
    const min = Math.floor(remaining / 60);
    const sec = remaining % 60;
    hint.textContent = `このまま操作がない場合、あと${min}分${sec}秒でトップ画面に戻ります（記録は保持されます）`;
  };
  render();

  _manualCompleteAutoTick = setInterval(() => {
    remaining--;
    if (remaining > 0) render();
    else clearInterval(_manualCompleteAutoTick);
  }, 1000);

  _manualCompleteAutoTimer = setTimeout(() => {
    dlog(`[ManualComplete] ${MANUAL_COMPLETE_AUTO_RETURN_SEC}秒間操作がなかったため、トップへ自動的に戻ります`);
    if (typeof deferDoorCompletion === 'function') deferDoorCompletion();
    else goTo('top', true);
  }, MANUAL_COMPLETE_AUTO_RETURN_SEC * 1000);
}

function cancelManualCompleteAutoReturn() {
  if (_manualCompleteAutoTimer) { clearTimeout(_manualCompleteAutoTimer); _manualCompleteAutoTimer = null; }
  if (_manualCompleteAutoTick) { clearInterval(_manualCompleteAutoTick); _manualCompleteAutoTick = null; }
}

window.addEventListener('online', () => {
  dlog('[Network] オンライン復帰');
  showFlash('checkout', 'success', 'インターネットに接続されました');
  showFlash('return-select', 'success', 'インターネットに接続されました');
  if (isPageActive('top')) updateTopPageInBackground();
  if (typeof _retryPendingReturns === 'function') _retryPendingReturns();
});

window.addEventListener('offline', () => {
  console.warn('[Network] オフライン');
  showFlash('checkout', 'error', 'オフラインになりました。一部の機能が制限されます。');
  showFlash('return-select', 'error', 'オフラインになりました。一部の機能が制限されます。');
});

function showLoanSkeleton(container, count) {
  const n = count || 4;
  container.innerHTML = Array(n).fill(0).map(() => `
    <div class="loan-skeleton">
      <div class="skel skel-badge"></div>
      <div style="flex:1">
        <div class="skel skel-line"></div>
        <div class="skel skel-line sm"></div>
      </div>
    </div>
  `).join('');
}

function _fmtTime(date) {
  if (!date) return '';
  const h = String(date.getHours()).padStart(2, '0');
  const m = String(date.getMinutes()).padStart(2, '0');
  return h + ':' + m;
}

// 貸出可能な台数（総数 − 貸出中 − 故障中）。バナー・貸出ボタン・goToCheckout で共通利用する。
function _getAvailableDeviceCount() {
  const total = (typeof ALL_DEVICES !== 'undefined') ? ALL_DEVICES.length : 12;
  const inUse = (typeof store !== 'undefined' && store.loans) ? store.loans.length : 0;
  const failed = (typeof store !== 'undefined' && store.failures) ? store.failures.filter(f => f.status === '故障中').length : 0;
  return Math.max(0, total - inUse - failed);
}

function _getDailyCheckoutCutoffMessage(now = new Date()) {
  if (_sysSettings.testMode === true) return '';
  const hour = Number.isFinite(_sysSettings.returnDeadlineHour) ? _sysSettings.returnDeadlineHour : 17;
  const minute = Number.isFinite(_sysSettings.returnDeadlineMinute) ? _sysSettings.returnDeadlineMinute : 0;
  const deadlineMinutes = Math.min(23, Math.max(0, hour)) * 60 + Math.min(59, Math.max(0, minute));
  if (now.getHours() * 60 + now.getMinutes() < deadlineMinutes) return '';
  return '本日の貸出受付時間は終了しました。';
}

function _updateDailyCheckoutNotice(now = new Date()) {
  const notice = document.getElementById('daily-checkout-closed');
  if (!notice) return;
  const cutoffReached = _sysSettings.testMode !== true && !!_getDailyCheckoutCutoffMessage(now);
  const loansFresh = typeof store !== 'undefined' && Number.isFinite(store.loansFreshAt)
    && store.loansFreshAt > 0 && Date.now() - store.loansFreshAt <= 45000;
  const allReturned = loansFresh && Array.isArray(store.loans) && store.loans.length === 0;
  _setSystemStatusOverlay('daily-checkout-closed', cutoffReached && allReturned);
}

function updateStatusBanner() {
  const banner = document.getElementById('status-banner');
  const dotEl = document.getElementById('status-dot');
  const textEl = document.getElementById('status-text');
  if (!banner || !textEl) return;

  const online = navigator.onLine !== false;
  const anyConnected = _isAnyConnected();

  const total = (typeof ALL_DEVICES !== 'undefined') ? ALL_DEVICES.length : 12;
  const inUse = (typeof store !== 'undefined' && store.loans) ? store.loans.length : 0;
  const failed = (typeof store !== 'undefined' && store.failures) ? store.failures.filter(f => f.status === '故障中').length : 0;
  const avail = total - inUse - failed;
  const now = new Date();
  const timeStr = _fmtTime(now);
  const loansFresh = typeof store !== 'undefined' && Number.isFinite(store.loansFreshAt)
    && store.loansFreshAt > 0 && Date.now() - store.loansFreshAt <= 45000;
  const cutoffReached = !!_getDailyCheckoutCutoffMessage(now);
  const dailyClosed = loansFresh && inUse === 0 && cutoffReached;

  if (!online) {
    if (dotEl) { dotEl.style.background = 'var(--gray-400)'; dotEl.style.animation = 'none'; }
    const cached = _loadCache(CACHE_KEYS.loans);
    const cacheTime = cached ? _fmtTime(new Date(cached.ts)) : '';
    const availText = cacheTime
      ? `<strong>${avail} 台</strong> が貸出可能（キャッシュ: ${cacheTime} 時点）`
      : '<strong>オフライン</strong>';
    textEl.innerHTML = `${availText}<span class="status-sync-time" style="color:var(--red)">接続なし</span>`;
  } else if (typeof _isGasOnCooldown === 'function' && _isGasOnCooldown()) {
    if (dotEl) { dotEl.style.background = 'var(--orange)'; dotEl.style.animation = 'none'; }
    const remainSec = Math.max(0, Math.ceil((_gasCooldownUntil - Date.now()) / 1000));
    textEl.innerHTML = `<strong>スプレッドシート連携を一時停止中</strong>（通信エラーが続いたため。貸出・返却は利用できます）<span class="status-sync-time" style="color:var(--orange)">あと約${remainSec}秒</span>`;
  } else if (!anyConnected) {
    if (dotEl) { dotEl.style.background = 'var(--orange)'; dotEl.style.animation = 'none'; }
    const cached = _loadCache(CACHE_KEYS.loans);
    const cacheTime = cached ? _fmtTime(new Date(cached.ts)) : '';
    const availText = cacheTime
      ? `<strong>${avail} 台</strong>（キャッシュ: ${cacheTime} 時点）`
      : '<strong>サーバーに接続できません</strong>';
    textEl.innerHTML = `${availText}<span class="status-sync-time" style="color:var(--orange)">未接続</span>`;
  } else if (dailyClosed) {
    if (dotEl) { dotEl.style.background = 'var(--green)'; dotEl.style.animation = 'none'; }
    const failText = failed > 0 ? ` / 故障 ${failed}` : '';
    textEl.innerHTML = `<strong>本日の貸出・返却は終了しました</strong><span class="status-sync-time">貸出中 0${failText} / ${total} 台・${escHtml(timeStr)} 更新</span>`;
  } else if (cutoffReached) {
    if (dotEl) { dotEl.style.background = 'var(--green)'; dotEl.style.animation = 'none'; }
    const failText = failed > 0 ? ` / 故障 ${failed}` : '';
    textEl.innerHTML = `<strong>本日の貸出受付は終了しました</strong><span class="status-sync-time">貸出中 ${inUse}${failText} / ${total} 台・返却は通常どおり利用できます・${escHtml(timeStr)} 更新</span>`;
  } else if (avail <= 0) {
    if (dotEl) { dotEl.style.background = 'var(--red)'; dotEl.style.animation = 'none'; }
    const failText = failed > 0 ? ` / 故障 ${failed}` : '';
    textEl.innerHTML = `<strong>貸出可能なし</strong>（貸出中 ${inUse}${failText} / ${total} 台）<span class="status-sync-time">${escHtml(timeStr)} 更新</span>`;
  } else {
    if (dotEl) { dotEl.style.background = 'var(--green)'; dotEl.style.animation = ''; }
    const failText = failed > 0 ? ` / 故障 ${failed}` : '';
    textEl.innerHTML = `<strong>${avail} 台</strong> が貸出可能（貸出中 ${inUse}${failText} / ${total} 台）<span class="status-sync-time">${escHtml(timeStr)} 更新</span>`;
  }
  // 台数が変わったら貸出ボタンの有効/無効（空き0台）も同期する
  if (typeof _updateActionCards === 'function') _updateActionCards();
  _updateDailyCheckoutNotice(now);
}

function _updateActionCards() {
  const online = navigator.onLine !== false;
  const serverOk = _connState.server;
  const gasOk = _connState.gas;
  const arduinoOk = _connState.arduino !== false; // 未確定(true)の間は塞き止めない
  const testMode = _sysSettings.testMode === true;
  const canOperate = (online || testMode) && serverOk && (testMode || gasOk);

  const maint = !!_sysSettings.maintenanceMode;
  const susp = typeof _isLendingSuspensionActive === 'function'
    ? _isLendingSuspensionActive()
    : !!_sysSettings.lendingSuspended;
  const cutoffMessage = _sysSettings.testMode === true ? '' : _getDailyCheckoutCutoffMessage();
  const cutoffClosed = !!cutoffMessage;

  const checkoutCard = document.getElementById('action-checkout');
  const returnCard = document.getElementById('action-return');
  const checkoutBadge = document.getElementById('suspended-badge');
  const returnBadge = document.getElementById('return-suspended-badge');

  // Arduino切断時は全画面の停止ダイアログを出すため、背面の返却操作も
  // 無効状態にして、画面表示と支援技術に伝わる操作可否を一致させる。
  // 個別の解錠失敗時に使う手動完了フローはArduino接続中に引き続き利用できる。
  // 空き0台のときも貸出は始められない（入力・録画に進んでから失敗するのを防ぐ）。
  // テストモードは「貸出休止中」「メンテナンス中」「本日の受付終了」「Arduino切断」
  // といった運用状態でも動作確認できる必要があるため、これらでは操作を塞がない。
  const effectiveMaint = testMode ? false : maint;
  const effectiveSusp = testMode ? false : susp;
  const effectiveCutoff = testMode ? false : cutoffClosed;
  const effectiveArduinoOk = testMode ? true : arduinoOk;

  const noStock = canOperate && !effectiveSusp && !effectiveMaint && !effectiveCutoff
    && effectiveArduinoOk && _getAvailableDeviceCount() <= 0;
  const checkoutDisabled = !canOperate || effectiveSusp || effectiveMaint || effectiveCutoff
    || !effectiveArduinoOk || noStock;
  const returnDisabled = !canOperate || effectiveMaint || !effectiveArduinoOk;

  if (checkoutCard) {
    checkoutCard.classList.toggle('disabled', checkoutDisabled);
    checkoutCard.disabled = checkoutDisabled;
    _setActionCardBadge(checkoutBadge, canOperate, effectiveMaint, effectiveSusp, '貸出休止中', !effectiveArduinoOk, noStock, effectiveCutoff);
  }

  if (returnCard) {
    returnCard.classList.toggle('disabled', returnDisabled);
    returnCard.disabled = returnDisabled;
    _setActionCardBadge(returnBadge, canOperate, effectiveMaint, false, '返却休止中', false, false);
  }
}

function _setActionCardBadge(badgeEl, canOperate, maint, susp, suspendedLabel, arduinoDisconnected, noStock, cutoffClosed = false) {
  if (!badgeEl) return;
  if (!canOperate) {
    badgeEl.textContent = '接続できません';
    badgeEl.style.display = 'block';
  } else if (maint) {
    badgeEl.textContent = 'メンテナンス中';
    badgeEl.style.display = 'block';
  } else if (susp) {
    badgeEl.textContent = suspendedLabel;
    badgeEl.style.display = 'block';
  } else if (cutoffClosed) {
    badgeEl.textContent = '本日の貸出終了';
    badgeEl.style.display = 'block';
  } else if (arduinoDisconnected) {
    badgeEl.textContent = '現在ご利用できません（施錠装置の接続待ち）';
    badgeEl.style.display = 'block';
  } else if (noStock) {
    badgeEl.textContent = '貸出可能なし（返却待ち）';
    badgeEl.style.display = 'block';
  } else {
    badgeEl.style.display = 'none';
  }
}


async function sendArduinoCommand(action, deviceId, loanId, { purpose = 'checkout', retry = 0 } = {}) {
  if (action !== 'open') return { ok: false, arduinoConnected: false };
  const t0 = Date.now();

  const activePage = document.querySelector('.page.active')?.id || '';
  const textId = activePage.includes('checkout') ? 'checkout-door-wait-text' : 'return-door-wait-text';
  const textEl = document.getElementById(textId);
  if (textEl) textEl.textContent = '解錠しています...';

  if (!loanId) {
    console.warn('[Arduino] loanIdが指定されていないため解錠できません');
    if (textEl) textEl.textContent = '解錠に失敗しました。もう一度お試しください';
    return { ok: false, arduinoConnected: true };
  }

  try {
    await localCall('/arduino/authorize', {
      method: 'POST',
      body: JSON.stringify({ loanId, deviceId, purpose }),
    });
  } catch (authErr) {
    console.warn(`[Arduino] 解錠許可取得失敗: ${authErr.message}`);
    if (textEl) textEl.textContent = '解錠許可の取得に失敗しました。もう一度お試しください';
    // サーバーから connected フィールド付きの応答が返っていればそれを信頼する。
    // 応答自体が得られなかった（ネットワーク断・タイムアウト等）場合のみ、
    // HTTPステータスの有無から「サーバーに到達できたか」を推測する。
    const connected = authErr.body && typeof authErr.body.connected === 'boolean'
      ? authErr.body.connected
      : typeof authErr.status === 'number';
    return { ok: false, arduinoConnected: connected, error: authErr.message };
  }

  try {
    const openResult = await localCall('/arduino/open', {
      method: 'POST',
      body: JSON.stringify({ deviceId }),
    });
    if (openResult && openResult.uncertain === true) {
      const reason = openResult.error || 'Arduinoから解錠応答が届きませんでした';
      if (textEl) textEl.textContent = '解錠の応答を確認できません。扉の開閉を確認しています...';
      return {
        ok: false,
        arduinoConnected: openResult.connected !== false,
        uncertain: true,
        error: reason
      };
    }
    if (openResult && openResult.ok === false) {
      const error = new Error(openResult.error || '解錠に失敗しました');
      error.body = openResult;
      error.status = 502;
      throw error;
    }
    dlog(`[Arduino] 解錠成功: ${deviceId} (${Date.now() - t0}ms)`);
    if (textEl) textEl.textContent = '解錠されました。扉を開けてください';
    return { ok: true, arduinoConnected: true };
  } catch (e) {
    // /arduino/open はサーバーに到達できた場合、成功時のみ200を返し、
    // 失敗時は常に非2xxステータス + JSONボディ({ok:false, error, connected})を
    // 返す実装になっている。fetchWithRetry はエラー時にそのJSONを e.body に
    // 保持しているので、ここで実際の接続状況・失敗理由を正確に判定する。
    const connected = e.body && typeof e.body.connected === 'boolean'
      ? e.body.connected
      : typeof e.status === 'number'; // ステータス付き応答＝サーバーには到達できている
    const reason = (e.body && e.body.error) || e.message;
    const uncertain = e.uncertain === true || (e.body && e.body.uncertain === true);
    console.warn(`[Arduino] 解錠失敗: ${reason} (接続: ${connected})`);
    if (connected && retry === 0 && /err|拒否|使用中|busy/i.test(reason)) {
      if (textEl) textEl.textContent = 'ロックの復帰を待って再試行しています...';
      await new Promise(resolve => setTimeout(resolve, 1200));
      return sendArduinoCommand(action, deviceId, loanId, { purpose, retry: retry + 1 });
    }
    if (textEl) {
      textEl.textContent = uncertain
        ? '解錠の応答を確認できません。扉の開閉を確認しています...'
        : connected
          ? '解錠に失敗しました。もう一度お試しください'
          : '接続できませんでした。手動で操作してください';
    }
    return { ok: false, arduinoConnected: connected, uncertain, error: reason };
  }
}

let _doorWaitStartTime = null;

function startDoorPolling(onClosed, onTimeout, deviceId = null, onNotOpened = null) {
  stopDoorPolling();

  // 扉イラストを初期状態（閉扉・機器なし）にリセットしてから開扉待ちを開始する
  ['checkout-door-illust', 'return-door-illust'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.classList.remove('is-open', 'show-device', 'pulse-ok');
  });

  _doorWaitStartTime = Date.now();
  let closedStartTime = null;
  let hasOpened = false; // 一度扉が開いたかどうかのフラグ
  let _settled = false; // この開始サイクルで完了(閉確認/タイムアウト)済みか
  // 外部から stopDoorPolling() が呼ばれた場合(手動完了・画面遷移など)も、
  // 通信中の poll や再接続待ちのSSEが古い開始サイクルとして再開・完了処理しないよう世代で無効化する
  const _myGen = ++_doorPollGeneration;
  const _isStale = () => _settled || _myGen !== _doorPollGeneration;
  const REQUIRED_CLOSED_MS = 2000; // 2.0秒間継続（確実な検知のため）
  let lastFreshStatusAt = 0;
  let unlockLoadingDismissed = false;

  function resetCloseConfirmation() {
    closedStartTime = null;
    const activePage = document.querySelector('.page.active')?.id || '';
    const progId = activePage.includes('checkout') ? 'checkout-door-progress' : 'return-door-progress';
    const progEl = document.getElementById(progId);
    if (progEl) {
      progEl.classList.add('indeterminate');
      progEl.style.width = '0%';
    }
  }

  // onClosed/onTimeout はこのサイクルで一度だけ実行する。
  // SSE と200msポーリングが並行して動作するため、両方が閉扉を観測すると
  // onClosed が二重に発火して checkoutCommit 等が重複実行されていた。
  // また、進行中の非同期ポーリングが停止後に再帰タイマーを再生成して
  // ゾンビ化する事態も防ぐ。
  function _finish() {
    if (_settled) return;
    _settled = true;
    stopDoorPolling();
  }

  let reconnectScheduled = false;
  function scheduleSseReconnect() {
    if (_isStale() || reconnectScheduled) return;
    reconnectScheduled = true;
    setTimeout(() => {
      reconnectScheduled = false;
      connectSse();
    }, 3000);
  }

  function connectSse() {
    if (_isStale() || !window.EventSource) return;
    let eventSource;
    try {
      eventSource = new EventSource(`${ARDUINO_SERVER}/arduino/stream`);
    } catch (error) {
      _doorEventSource = null;
      console.warn('SSEの接続を開始できません。ポーリングを継続して再接続します:', error);
      scheduleSseReconnect();
      return;
    }

    _doorEventSource = eventSource;
    eventSource.onmessage = e => {
      if (_isStale()) return;
      try {
        const data = JSON.parse(e.data);
        if (data.type === 'door_change'
            && (data.state === 'open' || data.state === 'closed')
            && (!deviceId || data.deviceId === deviceId)) {
          dlog(`[SSE] Door change detected: ${data.deviceId} -> ${data.state}`);
          processDoorState(data.state === 'closed');
        }
      } catch (error) {
        console.error('SSE Error:', error);
      }
    };
    eventSource.onerror = () => {
      eventSource.close();
      if (_doorEventSource === eventSource) _doorEventSource = null;
      if (_isStale()) return;
      console.warn('SSE connection lost. Reconnecting in 3s...');
      scheduleSseReconnect();
    };
  }

  if (window.EventSource) connectSse();

  if (onNotOpened) {
    _doorNotOpenedTimer = setTimeout(() => {
      if (!hasOpened) {
        const active = document.querySelector('.page.active')?.id || '';
        if (active === 'page-checkout-door' || active === 'page-return-door') {
          console.warn('[DoorPoll] 15秒間扉が開かれませんでした');
          onNotOpened();
        } else {
          dlog('[DoorPoll] notOpenedTimer skipped; active page changed:', active);
        }
      }
    }, 15000);
  }

  _doorPollTimeout = setTimeout(() => {
    _finish();
    console.warn('[DoorPoll] タイムアウト');
    if (onTimeout) onTimeout();
  }, DOOR_CLOSE_TIMEOUT_MS);

  function getDoorWarningEl() {
    const activePage = document.querySelector('.page.active')?.id || '';
    const warnId = activePage.includes('checkout') ? 'checkout-door-open-warning' : 'return-door-open-warning';
    return document.getElementById(warnId);
  }

  function processDoorState(isCurrentlyClosed, openedAtMs) {
    if (_isStale()) return false;
    const activePage = document.querySelector('.page.active')?.id || '';
    const isDoorPage = activePage === 'page-checkout-door' || activePage === 'page-return-door';
    if (!isDoorPage) {
      closedStartTime = null;
      hasOpened = false;
      return false;
    }
    // 扉状態は最大1秒キャッシュのため、開けてすぐ閉めた場合に「開」を
    // 取り逃すことがある。その場合に閉扉を「まだ開けていない」と誤判定して
    // 返却が記録されないまま終わるのを防ぐため、サーバーが記録した
    // 「最後に開いた時刻」も根拠にする。
    if (!hasOpened && Number.isFinite(openedAtMs) && openedAtMs >= _doorWaitStartTime - 1000) {
      hasOpened = true;
    }
    const isCheckout = activePage.includes('checkout');
    const progId = isCheckout ? 'checkout-door-progress' : 'return-door-progress';
    const textId = isCheckout ? 'checkout-door-wait-text' : 'return-door-wait-text';
    const progEl = document.getElementById(progId);
    const textEl = document.getElementById(textId);
    const warnEl = getDoorWarningEl();
    const illustEl = document.getElementById(isCheckout ? 'checkout-door-illust' : 'return-door-illust');

    if (isCurrentlyClosed === null) {
      resetCloseConfirmation();
      if (textEl) textEl.textContent = '扉の状態を確認できません。接続を確認しています...';
      return false;
    }

    if (!isCurrentlyClosed) {
      const justOpened = !hasOpened;
      hasOpened = true;
      closedStartTime = null;
      if (!unlockLoadingDismissed) {
        unlockLoadingDismissed = true;
        hideLoading('解錠中...');
      }
      if (progEl) {
        progEl.classList.remove('indeterminate');
        progEl.style.width = '0%';
      }
      if (textEl) {
        textEl.textContent = isCheckout
          ? '扉が開いています。取り出したら閉めてください'
          : '扉が開いています。入れたら閉めてください';
      }
      if (illustEl && justOpened) {
        illustEl.classList.remove('pulse-ok');
        illustEl.classList.add('is-open');
        if (isCheckout) {
          // 貸出: 扉が開いたらChromebookがそこにある演出
          setTimeout(() => illustEl.classList.add('show-device'), 320);
        }
      }
      if (!_doorOpenWarningTimer) {
        _doorOpenWarningTimer = setTimeout(() => {
          _doorOpenWarningTimer = null;
          if (warnEl) warnEl.style.display = 'flex';
        }, DOOR_OPEN_WARNING_MS);
      }
    } else {
      if (!hasOpened) {
        if (progEl) progEl.classList.add('indeterminate');
        if (textEl) {
          const waitedMs = Date.now() - _doorWaitStartTime;
          textEl.textContent = waitedMs > 20000
            ? 'ゆっくりで大丈夫です。準備ができたら扉を開けてください'
            : '扉が開くのを待っています...';
        }
      } else {
        if (progEl) progEl.classList.remove('indeterminate');
        const now = Date.now();
        if (closedStartTime === null) {
          closedStartTime = now;
        }

        const elapsed = now - closedStartTime;
        const pct = Math.min(100, (elapsed / REQUIRED_CLOSED_MS) * 100);
        if (progEl) progEl.style.width = pct + '%';
        if (textEl) textEl.textContent = '扉が閉まりました。安全を確認しています...';

        if (elapsed >= REQUIRED_CLOSED_MS) {
          _finish();
          if (progEl) progEl.style.width = '100%';
          showLoading(
            isCheckout ? '貸出を記録しています...' : '返却を記録しています...',
            '扉が閉じたことを確認しました'
          );
          if (illustEl) {
            illustEl.classList.remove('is-open');
            illustEl.classList.add('pulse-ok');
            // 貸出: 取り出されたので機器を消す / 返却: 収納されたので機器を表示する
            if (isCheckout) illustEl.classList.remove('show-device');
            else illustEl.classList.add('show-device');
          }
          if (typeof onClosed === 'function') {
            Promise.resolve()
              .then(() => onClosed())
              .catch((err) => {
                console.error('[DoorPoll] close callback failed:', err);
              });
          }
          return true; // 終了
        }
      }
      if (warnEl) warnEl.style.display = 'none';
      if (_doorOpenWarningTimer) { clearTimeout(_doorOpenWarningTimer); _doorOpenWarningTimer = null; }
    }
    return false;
  }

  let _pollFailCount = 0;
  const POLL_FAIL_WARN_THRESHOLD = 10; // 200ms間隔 × 10 ≒ 2秒 通信できなければ表示

  async function poll() {
    try {
      let isCurrentlyClosed = false;
      let connected = true;
      let openedAtMs = NaN;
      if (deviceId) {
        const now = Date.now();
        const refreshStatus = now - lastFreshStatusAt >= 1000;
        if (refreshStatus) lastFreshStatusAt = now;
        const data = await localCall(`/arduino/status/all${refreshStatus ? '?refresh=1' : ''}`);
        connected = !!data.connected;
        if (data.connected) {
          const doorState = data.doors && data.doors[deviceId];
          isCurrentlyClosed = doorState === 'closed' ? true : doorState === 'open' ? false : null;
          if (data.openedAt && data.openedAt[deviceId]) {
            openedAtMs = Number(data.openedAt[deviceId]);
          }
        }
      } else {
        const data = await localCall('/arduino/status');
        connected = !!data.connected;
        if (data.connected) {
          isCurrentlyClosed = data.raw === 'closed' ? true : data.raw === 'open' ? false : null;
        }
      }

      _pollFailCount = 0;

      const activePage = document.querySelector('.page.active')?.id || '';
      const isDoorPage = activePage === 'page-checkout-door' || activePage === 'page-return-door';
      if (!isDoorPage) {
        if (!_isStale()) {
          closedStartTime = null;
          hasOpened = false;
          _finish();
        }
        return;
      }

      if (!connected) {
        resetCloseConfirmation();
        const textEl = document.getElementById(
          activePage.includes('checkout')
            ? 'checkout-door-wait-text' : 'return-door-wait-text'
        );
        if (textEl) textEl.textContent = 'ロック機器と通信できません。接続を確認しています...';
      } else if (processDoorState(isCurrentlyClosed, openedAtMs)) {
        return;
      }

    } catch (e) {
      dlog('[DoorPoll] 通信エラー（継続）:', e.message);
      // センサー確認できない時間があれば、連続閉扉を証明できないため確認をやり直す。
      resetCloseConfirmation();
      _pollFailCount++;

      if (_pollFailCount >= POLL_FAIL_WARN_THRESHOLD) {
        const textEl = document.getElementById(
          (document.querySelector('.page.active')?.id || '').includes('checkout')
            ? 'checkout-door-wait-text' : 'return-door-wait-text'
        );
        if (textEl) textEl.textContent = 'サーバーとの通信が不安定です。しばらくお待ちください...（自動で再試行しています）';
      }
    }
    if (_isStale()) return;
    _doorPollTimer = setTimeout(poll, DOOR_POLL_INTERVAL_MS);
  }

  _doorPollTimer = setTimeout(poll, DOOR_POLL_INTERVAL_MS);
}

function stopDoorPolling() {
  _doorPollGeneration++;
  if (_doorPollTimer) { clearTimeout(_doorPollTimer); _doorPollTimer = null; }
  if (_doorPollTimeout) { clearTimeout(_doorPollTimeout); _doorPollTimeout = null; }
  if (_doorNotOpenedTimer) { clearTimeout(_doorNotOpenedTimer); _doorNotOpenedTimer = null; }
  if (_doorOpenWarningTimer) { clearTimeout(_doorOpenWarningTimer); _doorOpenWarningTimer = null; }
  if (_doorEventSource) { _doorEventSource.close(); _doorEventSource = null; }
  if (typeof _clearDoorHelpEscalation === 'function') _clearDoorHelpEscalation();
  ['checkout-door-progress', 'return-door-progress'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.classList.remove('indeterminate');
  });
  ['checkout-door-open-warning', 'return-door-open-warning'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.style.display = 'none';
  });
}


// バグ修正: 以前はグローバルな _dialogAlertHandler / _dialogConfirmOkHandler を
// 都度上書きしていたため、
//  1) 前のダイアログの Promise が resolve されないまま残る（await した呼び出し元が
//     永遠にハングする）
//  2) alert 表示中に confirm を呼ぶと、同じ .dialog-buttons / OKボタンを共有している
//     ため、前のダイアログのハンドラが剥がれて二重表示になる
// という不具合があった。#custom-dialog は単一の overlay なので、ダイアログ要求を
// ミューテックスで直列化し、前のダイアログが閉じられるまで次を待たせる。
let _customDialogPending = null; // Promise | null（表示待ち/表示中を直列化）

function _enqueueDialog(startDialog) {
  const prev = _customDialogPending;
  const run = (prev ? prev.catch(error => {
    console.error('[Dialog] 直前のダイアログ処理に失敗しました:', error);
  }) : Promise.resolve())
    .then(() => startDialog())
    .catch(error => {
      console.error('[Dialog] 表示処理に失敗しました:', error);
    });
  const pending = run.finally(() => {
    if (_customDialogPending === pending) _customDialogPending = null;
  });
  _customDialogPending = pending;
  return run;
}

function showCustomAlert(title, message, options = {}) {
  return _enqueueDialog(() => new Promise((resolve) => {
    const overlay = document.getElementById('custom-dialog');
    if (!overlay) { resolve(); return; }
    const titleEl = document.getElementById('dialog-title');
    const msgEl = document.getElementById('dialog-msg');
    const btnArea = overlay.querySelector('.dialog-buttons');
    const okBtn = document.getElementById('dialog-ok-btn');
    const canBtn = document.getElementById('dialog-cancel-btn');

    titleEl.textContent = title;
    msgEl.textContent = message;
    btnArea.classList.add('alert');
    canBtn.style.display = 'none';
    overlay.style.display = 'flex';

    let timer = null;
    let closed = false;
    const handler = () => {
      if (closed) return;
      closed = true;
      okBtn.removeEventListener('click', handler);
      if (timer !== null) clearTimeout(timer);
      canBtn.style.display = '';
      overlay.style.display = 'none';
      btnArea.classList.remove('alert');
      resolve();
    };
    okBtn.addEventListener('click', handler);
    const autoCloseMs = Number(options && options.autoCloseMs);
    if (Number.isFinite(autoCloseMs) && autoCloseMs > 0) timer = setTimeout(handler, autoCloseMs);
  }));
}

function showCustomConfirm(title, message) {
  return _enqueueDialog(() => new Promise((resolve) => {
    const overlay = document.getElementById('custom-dialog');
    if (!overlay) { resolve(false); return; }
    const titleEl = document.getElementById('dialog-title');
    const msgEl = document.getElementById('dialog-msg');
    const btnArea = overlay.querySelector('.dialog-buttons');
    const okBtn = document.getElementById('dialog-ok-btn');
    const canBtn = document.getElementById('dialog-cancel-btn');

    titleEl.textContent = title;
    msgEl.textContent = message;
    btnArea.classList.remove('alert');
    canBtn.style.display = '';
    overlay.style.display = 'flex';

    const cleanup = () => {
      okBtn.removeEventListener('click', okHandler);
      canBtn.removeEventListener('click', cancelHandler);
      overlay.style.display = 'none';
    };
    const okHandler = () => { cleanup(); resolve(true); };
    const cancelHandler = () => { cleanup(); resolve(false); };

    okBtn.addEventListener('click', okHandler);
    canBtn.addEventListener('click', cancelHandler);
  }));
}


function vibrate(pattern) {
  try { if (navigator.vibrate) navigator.vibrate(pattern); } catch (_) { }
}

// 要素に「クラス付与→アニメーション終了で除去」を安全に行う共通ヘルパー。
// 短いアニメーションを何度も連続で再トリガーできるよう、既存のクラスを
// 一度剥がしてから reflow を挟んで付け直す（同じクラス名のままだと
// ブラウザがアニメーションを再開してくれないため）。
function _retriggerAnimation(el, className) {
  if (!el) return;
  el.classList.remove(className);
  // eslint-disable-next-line no-unused-expressions
  void el.offsetWidth; // reflowを強制してアニメーションを再始動可能にする
  el.classList.add(className);
}

// エラー発生時などに要素を軽くシェイクさせる。入力欄のクリアやエラー表示など、
// 「操作が失敗した／内容が変わった」ことを画面の動きとしても伝えるために使う。
function _shakeElement(el) {
  if (!el) return;
  _retriggerAnimation(el, 'shake-on-error');
  el.addEventListener('animationend', () => el.classList.remove('shake-on-error'), { once: true });
}

// 扉閉め完了ステップ（checkout-door-step3-num / return-door-step3-num）の
// 「3」という数字を、チェックマークへふわっとモーフィングさせる。
// 以前は className を 'step-num done' にして textContent を「完了」という
// 文字列に変えるだけだったが、他の完了表現（done-icon等）と揃え、
// チェックマークの描画アニメーションで完了を視覚的に伝える。
function _markStepDone(el) {
  if (!el) return;
  el.className = 'step-num done is-morphing';
  el.innerHTML = `<svg class="step-check-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"><path class="step-check-path" d="M20 6L9 17l-5-5"/></svg>`;
  el.addEventListener('animationend', () => el.classList.remove('is-morphing'), { once: true });
}


let _toastSeq = 0;
const TOAST_MAX_VISIBLE = 3;

function showToast(msg, type) {
  const container = document.getElementById('toast-container');
  if (!container) return;
  const kind = (type === 'error' || type === 'success') ? type : 'info';

  const duration = kind === 'error' ? 4600 : 3200;

  const existing = container.querySelectorAll('.toast-item');
  if (existing.length >= TOAST_MAX_VISIBLE) {
    _dismissToast(existing[0]);
  }

  const el = document.createElement('div');
  el.className = `toast-item ${kind}`;
  el.setAttribute('role', 'status');
  el.id = `toast-${++_toastSeq}`;
  el.innerHTML = `
    <span class="toast-dot"></span>
    <span class="toast-msg"></span>
  `;
  el.querySelector('.toast-msg').textContent = msg;
  container.appendChild(el);

  requestAnimationFrame(() => {
    requestAnimationFrame(() => el.classList.add('show'));
  });

  const timer = setTimeout(() => _dismissToast(el), duration);
  el._toastTimer = timer;

  el.addEventListener('click', () => _dismissToast(el));
}

function _dismissToast(el) {
  if (!el || el._dismissing) return;
  el._dismissing = true;
  clearTimeout(el._toastTimer);
  el.classList.remove('show');
  el.classList.add('hide');
  const remove = () => el.remove();
  el.addEventListener('transitionend', remove, { once: true });
  setTimeout(remove, 320); // transitionendが発火しない場合のフォールバック
}

function escHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  const mo = d.getMonth() + 1;
  const da = d.getDate();
  const h = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mo}/${da} ${h}:${mi}`;
}

function setBtnLoading(btn, label) {
  if (!btn) return;
  btn.disabled = true;
  btn._origHTML = btn.innerHTML;
  btn.innerHTML = `<span class="spinner"></span>${label || '処理中...'}`;
}

function resetBtn(btn, html) {
  if (!btn) return;
  btn.disabled = false;
  btn.innerHTML = html || btn._origHTML || '';
}

// ============================================================
// 端末番号の表示（即時反映）
// door-checkout-num / door-return-num に使う。
// 値が変わったときだけ即時反映する。
function flipDeviceNum(el, newText) {
  if (!el) return;
  const text = String(newText == null ? '' : newText);
  if (el.textContent === text) return;
  el.textContent = text;
  el.dataset.flipValue = text;
}

// 生年月日入力（数字キーパッド直接入力方式）
// ------------------------------------------------------------
// 以前はドラムロール（縦スクロールのホイールピッカー）だったが、
// 画面タップのみのキオスク運用に合わせて、学籍番号入力と同じ
// 「数字キーパッドで8桁（YYYYMMDD）を直接入力」方式に統一する。
// idPrefixには 'co-dob' または 'rc-dob' を渡す想定。
const _dobInputs = {};

function _dobFormatDisplay(digits) {
  // 入力途中でも読みやすいよう、桁数に応じて YYYY年MM月DD日 の形に区切って表示する。
  const y = digits.slice(0, 4), m = digits.slice(4, 6), d = digits.slice(6, 8);
  let out = y;
  if (digits.length > 4) out += '/' + m;
  if (digits.length > 6) out += '/' + d;
  return out;
}

function initDobPicker(idPrefix) {
  if (_dobInputs[idPrefix]) return;
  const inputEl = document.getElementById(`${idPrefix}-part`);
  if (!inputEl) return;
  _dobInputs[idPrefix] = { digits: '' };
  inputEl.value = '';
}

function _dobRefreshDisplay(idPrefix) {
  const state = _dobInputs[idPrefix];
  const inputEl = document.getElementById(`${idPrefix}-part`);
  if (!state || !inputEl) return;
  inputEl.value = _dobFormatDisplay(state.digits);
  const group = document.getElementById(`${idPrefix}-input-group`);
  if (group) group.classList.toggle('dob-input-group--full', state.digits.length >= 8);
}

function appendDobDigit(idPrefix, ch) {
  const state = _dobInputs[idPrefix];
  if (!state) return;
  if (state.digits.length >= 8) { vibrate(15); return; }
  state.digits += ch;
  _dobRefreshDisplay(idPrefix);
  vibrate(8);
  // 8桁入力完了時、貸出ボタンを視覚的にフォーカスして操作を促す
  if (state.digits.length === 8) {
    const checkoutBtn = document.getElementById('checkout-btn');
    if (checkoutBtn) {
      setTimeout(() => checkoutBtn.focus(), 100);
    }
  }
}

function deleteDobDigit(idPrefix) {
  const state = _dobInputs[idPrefix];
  if (!state || !state.digits) return;
  state.digits = state.digits.slice(0, -1);
  _dobRefreshDisplay(idPrefix);
  vibrate(8);
}

function clearDobInput(idPrefix) {
  const state = _dobInputs[idPrefix];
  if (!state || !state.digits) return;
  state.digits = '';
  _dobRefreshDisplay(idPrefix);
  vibrate([10, 20, 10]);
}

function initDobKeypad(idPrefix) {
  const pad = document.getElementById(`${idPrefix}-keypad`);
  if (!pad || pad.dataset.bound) return;
  pad.dataset.bound = '1';
  pad.innerHTML = `
    <div class="onkey-row">
      <button type="button" class="onkey-key" data-ch="1">1</button>
      <button type="button" class="onkey-key" data-ch="2">2</button>
      <button type="button" class="onkey-key" data-ch="3">3</button>
    </div>
    <div class="onkey-row">
      <button type="button" class="onkey-key" data-ch="4">4</button>
      <button type="button" class="onkey-key" data-ch="5">5</button>
      <button type="button" class="onkey-key" data-ch="6">6</button>
    </div>
    <div class="onkey-row">
      <button type="button" class="onkey-key" data-ch="7">7</button>
      <button type="button" class="onkey-key" data-ch="8">8</button>
      <button type="button" class="onkey-key" data-ch="9">9</button>
    </div>
    <div class="onkey-row">
      <button type="button" class="onkey-key onkey-key--ghost" data-action="clear">全消去</button>
      <button type="button" class="onkey-key" data-ch="0">0</button>
      <button type="button" class="onkey-key" data-action="del">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M21 4H8l-7 8 7 8h13a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2z"/><line x1="18" y1="9" x2="12" y2="15"/><line x1="12" y1="9" x2="18" y2="15"/>
        </svg>
      </button>
    </div>
  `;
  pad.addEventListener('click', e => {
    const keyBtn = e.target.closest('.onkey-key');
    if (!keyBtn) return;
    if (keyBtn.dataset.action === 'del') { deleteDobDigit(idPrefix); return; }
    if (keyBtn.dataset.action === 'clear') { clearDobInput(idPrefix); return; }
    const ch = keyBtn.dataset.ch;
    if (ch !== undefined) appendDobDigit(idPrefix, ch);
  });
}

function resetDobPickerInput(idPrefix) {
  const state = _dobInputs[idPrefix];
  if (!state) return;
  state.digits = '';
  _dobRefreshDisplay(idPrefix);
}

// digitsが妥当な日付（実在する年月日）かどうかを検証する。
// ドラムロール時代は候補自体が存在する日にしか選べなかったため、
// 直接入力になったことでここでの検証が必要になった。
function _dobDigitsToValue(digits) {
  if (digits.length !== 8) return '';
  const y = parseInt(digits.slice(0, 4), 10);
  const m = parseInt(digits.slice(4, 6), 10);
  const d = parseInt(digits.slice(6, 8), 10);
  if (!y || m < 1 || m > 12 || d < 1 || d > 31) return '';
  const daysInMonth = new Date(y, m, 0).getDate();
  if (d > daysInMonth) return '';
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function getDobValue(idPrefix) {
  const state = _dobInputs[idPrefix];
  if (!state) return '';
  return _dobDigitsToValue(state.digits);
}



// 返却フロー（本人確認〜扉）は、生徒が画面を操作せずに端末を掲げたり棚へ戻したり
// する時間が長い。ここで無操作タイムアウトが働くと、返却が記録されないまま
// トップへ戻ってしまうため、返却フロー全体を対象外にする。
const NO_IDLE_TIMEOUT_PAGES = [
  'top', 'logout-guide', 'logout-verify', 'return-done',
  'checkout-warning', 'checkout-door', 'return-door',
  'return-confirm', 'return-checklist', 'damage-report', 'damage-teacher', 'damage-no-teacher'
];

// このシステムは index.html（生徒用キオスク画面）と admin.html（管理者画面）の
// 両方から js/ui.js を読み込んでいる。以下で定義する「利用者向け無操作タイマー」
// （設定した時間の経過後にトップ画面へ戻す機能）は、生徒がキオスクを
// 操作放棄した場合のためのものであり、管理者が設定画面やデータ一覧を確認して
// いる間に誤発火してはならない。
// admin.html には index.html にある #page-top 等のページ要素が存在しないため、
// これまでは無操作タイマーが管理者画面上でも誤って動作し続け、最終的に
// goTo('top') を呼び出して（index.html専用の要素が無いため）不整合な状態や
// ReferenceError の原因にもなっていた。
// <body data-page="admin"> / <body data-page="kiosk"> を見て、管理者画面では
// この関数群を確実に無効化する。管理者専用の別系統のセキュリティタイマー
// （admin.js の ADMIN_IDLE_LOCK_MS）はここでは一切変更しない。
function _isAdminPage() {
  return document.body && document.body.dataset.page === 'admin';
}

function startIdleTimer() {
  stopIdleTimer();
  if (_isAdminPage()) return;
  // 録画中のページは設定に関係なく無操作監視を行う
  // （貸出を途中で放棄したユーザーの録画データが残り続けるのを防ぐため。
  //   カウントダウンはタップで継続できるため、操作中のユーザーには影響しない）
  const recActive = (typeof CameraModule !== 'undefined') && CameraModule.isRecording && CameraModule.isRecording();
  if (_sysSettings.idleTimeoutEnabled !== true && !recActive) return;

  if (NO_IDLE_TIMEOUT_PAGES.some(p => isPageActive(p))) return;

  const timeoutMinutes = Number.isFinite(_sysSettings.idleTimeoutMinutes)
    ? Math.min(60, Math.max(1, _sysSettings.idleTimeoutMinutes))
    : 2;
  const timeoutMs = timeoutMinutes * 60 * 1000;
  const countdownMs = Math.min(IDLE_COUNTDOWN_SEC * 1000, timeoutMs);
  _idleStartTime = Date.now();
  _idleTimer = setTimeout(() => {
    showIdleCountdown(countdownMs / 1000);
  }, timeoutMs - countdownMs);
}

function stopIdleTimer() {
  if (_idleTimer) { clearTimeout(_idleTimer); _idleTimer = null; }
  _idleStartTime = null;
  hideIdleCountdown();
}

let _idleStartTime = null;

function resetIdleTimer() {
  if (document.getElementById('loading-overlay')?.classList.contains('show')) return;
  startIdleTimer();
}

function isPageActive(name) {
  const el = document.getElementById('page-' + name);
  return el && el.classList.contains('active');
}

function showIdleCountdown(countdownSeconds = IDLE_COUNTDOWN_SEC) {
  let remaining = countdownSeconds;
  const existing = document.getElementById('idle-overlay');
  if (existing) existing.remove();
  let overlay = document.createElement('div');
  overlay.id = 'idle-overlay';
  overlay.innerHTML = `
      <div class="idle-bg"></div>
      <div class="idle-content">
        <div class="idle-ring-wrap">
          <svg class="idle-ring-svg" viewBox="0 0 120 120">
            <circle class="idle-ring-track" cx="60" cy="60" r="52"/>
            <circle class="idle-ring-bar" id="idle-ring-bar" cx="60" cy="60" r="52"/>
          </svg>
          <div class="idle-count-wrap">
            <span class="idle-count-num" id="idle-count">${remaining}</span>
          </div>
        </div>
        <div class="idle-title">操作が止まっています</div>
        <div class="idle-msg">画面をタップすると続けられます</div>
        <div class="idle-sub">タップがなければトップ画面に戻ります</div>
      </div>
    `;
  document.body.appendChild(overlay);

  if (!document.getElementById('idle-style')) {
    const s = document.createElement('style');
    s.id = 'idle-style';
    s.textContent = `
        #idle-overlay {
          position: fixed; inset: 0; z-index: 9999;
          display: flex; align-items: center; justify-content: center;
          opacity: 0; pointer-events: none;
          transition: opacity 400ms cubic-bezier(0.4,0,0.2,1);
          will-change: opacity;
        }
        #idle-overlay.show {
          opacity: 1; pointer-events: auto;
        }
        .idle-bg {
          position: absolute; inset: 0;
          background: radial-gradient(ellipse at center,
            rgba(15,23,42,0.72) 0%,
            rgba(7,10,24,0.85) 100%);
          backdrop-filter: blur(12px) saturate(120%);
          -webkit-backdrop-filter: blur(12px) saturate(120%);
        }
        .idle-content {
          position: relative; z-index: 1;
          display: flex; flex-direction: column;
          align-items: center; gap: 20px;
          padding: 40px 32px;
          text-align: center;
          animation: idle-content-in 500ms cubic-bezier(0.2,1,0.2,1) both;
        }
        @keyframes idle-content-in {
          from { opacity:0; transform: scale(0.88) translateY(24px); }
          to   { opacity:1; transform: scale(1) translateY(0); }
        }
        .idle-ring-wrap {
          position: relative;
          width: 160px; height: 160px;
          flex-shrink: 0;
        }
        .idle-ring-svg {
          width: 160px; height: 160px;
          transform: rotate(-90deg);
        }
        .idle-ring-track {
          fill: none;
          stroke: rgba(255,255,255,0.08);
          stroke-width: 8;
        }
        .idle-ring-bar {
          fill: none;
          stroke: url(#idle-gradient);
          stroke-width: 8;
          stroke-linecap: round;
          stroke-dasharray: 326.7;
          stroke-dashoffset: 0;
          transition: stroke-dashoffset 1s linear;
          will-change: stroke-dashoffset;
        }
        .idle-count-wrap {
          position: absolute; inset: 0;
          display: flex; align-items: center; justify-content: center;
        }
        .idle-count-num {
          font-size: 56px; font-weight: 900;
          color: white; letter-spacing: -0.04em;
          font-variant-numeric: tabular-nums;
          line-height: 1;
        }
        .idle-title {
          font-size: 22px; font-weight: 800;
          color: white; letter-spacing: -0.02em;
          line-height: 1.2;
        }
        .idle-msg {
          font-size: 17px; font-weight: 600;
          color: rgba(255,255,255,0.65);
          line-height: 1.4;
          background: rgba(255,255,255,0.08);
          border: 1px solid rgba(255,255,255,0.12);
          border-radius: 100px;
          padding: 12px 28px;
        }
        .idle-sub {
          font-size: 13px; font-weight: 500;
          color: rgba(255,255,255,0.3);
          line-height: 1.5;
        }
      `;
    document.head.appendChild(s);
  }

  const svgDef = overlay.querySelector('.idle-ring-svg');
  svgDef.insertAdjacentHTML('afterbegin', `
      <defs>
        <linearGradient id="idle-gradient" x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stop-color="#60a5fa"/>
          <stop offset="100%" stop-color="#3b82f6"/>
        </linearGradient>
      </defs>
    `);

  const tapHandler = (e) => {
    e.stopPropagation();
    hideIdleCountdown();
    startIdleTimer();
  };
  overlay.addEventListener('click', tapHandler, { once: true });
  overlay.addEventListener('touchstart', tapHandler, { once: true, passive: true });

  overlay.classList.add('show');
  const countEl = document.getElementById('idle-count');
  const barEl = document.getElementById('idle-ring-bar');
  const CIRCUMFERENCE = 326.7;

  if (countEl) countEl.textContent = remaining;
  if (barEl) {
    barEl.style.transition = 'none';
    barEl.style.strokeDashoffset = '0';
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        barEl.style.transition = `stroke-dashoffset ${countdownSeconds}s linear`;
        barEl.style.strokeDashoffset = CIRCUMFERENCE;
      });
    });
  }

  _idleCountdownInterval = setInterval(() => {
    remaining--;
    const el = document.getElementById('idle-count');
    if (el) el.textContent = remaining;
    if (remaining <= 0) {
      clearInterval(_idleCountdownInterval);
      _idleCountdownInterval = null;
      overlay.classList.remove('show');
      goTo('top');
    }
  }, 1000);
}

function hideIdleCountdown() {
  const overlay = document.getElementById('idle-overlay');
  if (overlay) {
    overlay.classList.remove('show');
    // 遷移終了後にオーバーレイ要素を完全に削除（メモリリーク防止）
    setTimeout(() => overlay.remove(), 400);
  }
  if (_idleCountdownInterval) {
    clearInterval(_idleCountdownInterval);
    _idleCountdownInterval = null;
  }
}

['pointerdown', 'pointermove', 'mousedown', 'touchstart', 'keydown', 'input', 'change', 'click', 'wheel'].forEach(ev => {
  window.addEventListener(ev, (e) => {
    if (document.getElementById('idle-overlay')?.classList.contains('show')) {
      hideIdleCountdown();
    }
    resetIdleTimer();
  }, { passive: true });
});

window.addEventListener('error', e => {
  console.error('[GlobalError]', e.message, e.filename, e.lineno);
  fetch(`${ARDUINO_SERVER}/logs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      level: 'ERROR',
      msg: `[JS] ${e.message} at ${e.filename}:${e.lineno}`,
      stack: e.error ? e.error.stack : null,
      ua: navigator.userAgent
    })
  }).catch(() => { });
});

window.addEventListener('unhandledrejection', e => {
  console.error('[UnhandledPromise]', e.reason);
  fetch(`${ARDUINO_SERVER}/logs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      level: 'ERROR',
      msg: `[Promise] ${e.reason}`,
      stack: e.reason instanceof Error ? e.reason.stack : null,
      ua: navigator.userAgent
    })
  }).catch(() => { });
});

window.addEventListener('DOMContentLoaded', () => {
  if (typeof _retryPendingReturns === 'function') {
    _retryPendingReturns().catch(error => console.error('[PendingReturn] 初回再送に失敗しました:', error));
  }
  initKeyboardAwareScroll();
});

/**
 * オンスクリーンキーボード対策：
 * Chromebookのタッチキーボードが下から出てくると、入力欄がその下に隠れて
 * 何を入力しているか見えなくなることがある。フォーム部品にフォーカスが
 * 当たったら、キーボードのせり上がりアニメーションが落ち着くのを少し待ってから
 * その要素を画面中央付近までスクロールして見えるようにする。
 */
function initKeyboardAwareScroll() {
  const FOCUSABLE_SELECTOR = 'input, select, textarea';
  document.addEventListener('focusin', (e) => {
    const el = e.target;
    if (!el || !el.matches || !el.matches(FOCUSABLE_SELECTOR)) return;
    setTimeout(() => {
      try {
        el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      } catch (_) {
        el.scrollIntoView();
      }
    }, 300);
  }, true);
}
