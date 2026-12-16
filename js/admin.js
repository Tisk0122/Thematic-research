'use strict';
/* ============================================================
   端末貸出管理システム — 管理者パネル ロジック
   ============================================================ */

// ARDUINO_SERVER は config.js で既に定義されている（window.location.origin）。
const SESSION_KEY = 'admin_session_token';
const ADMIN_TRASH_ICON = '<svg class="admin-action-icon lucide lucide-trash-2" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#admin-icon-trash" /></svg>';
const ADMIN_ALERT_ICON = '<svg class="lucide lucide-triangle-alert" aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" /><path d="M12 9v4" /><path d="M12 17h.01" /></svg>';

function setAdminFieldError(fieldError, message) {
  if (!fieldError) return;
  fieldError.innerHTML = `${ADMIN_ALERT_ICON}<span>${escHtml(message)}</span>`;
}

function normalizeAdminInputWidth(input) {
  if (!input || !input.dataset || !input.dataset.adminWidth) return false;
  const mode = input.dataset.adminWidth;
  const original = input.value;
  const normalized = mode === 'digits'
    ? original.replace(/[０-９]/g, character => String.fromCharCode(character.charCodeAt(0) - 0xFEE0))
    : mode === 'ascii'
      ? original.replace(/[！-～]/g, character => String.fromCharCode(character.charCodeAt(0) - 0xFEE0)).replace(/\u3000/g, ' ')
      : original;
  if (normalized === original) return false;

  const start = input.selectionStart;
  const end = input.selectionEnd;
  input.value = normalized;
  if (typeof start === 'number' && typeof end === 'number' && input.setSelectionRange) {
    const changedBeforeStart = original.slice(0, start).length - normalized.slice(0, start).length;
    const changedBeforeEnd = original.slice(0, end).length - normalized.slice(0, end).length;
    input.setSelectionRange(start - changedBeforeStart, end - changedBeforeEnd);
  }
  return true;
}

function bindAdminInputWidthNormalization() {
  if (window.__adminInputWidthBound) return;
  document.addEventListener('compositionstart', () => {
    window.__adminImeComposing = true;
  }, true);
  document.addEventListener('input', event => {
    if (event.isComposing || window.__adminImeComposing) return;
    normalizeAdminInputWidth(event.target);
  }, true);
  document.addEventListener('compositionend', event => {
    window.__adminImeComposing = false;
    const input = event.target;
    if (!normalizeAdminInputWidth(input)) return;
    if (input && input.id === 'login-password-input') {
      setTimeout(() => input.dispatchEvent(new Event('input', { bubbles: true })), 0);
    }
  }, true);
  window.__adminInputWidthBound = true;
}

async function handleTestModeChange() {
  const input = document.getElementById('set-test-mode');
  const enable = input.checked;
  if (enable === _testModeSavedValue) return;
  const confirmed = await showConfirm(
    enable ? 'テストモードを開始' : 'テストモードを終了',
    enable
      ? 'テスト中の貸出では実際に扉が解錠されます。貸出・返却記録と録画は一時保存され、終了時に削除されます。スプレッドシート・メール・操作監査記録には送信しません。開始しますか？'
      : 'テスト中の貸出中記録と録画をすべて削除します。実際に貸し出した端末は、終了前に返却してください。削除したデータは復元できません。終了しますか？',
    { okLabel: enable ? '開始する' : '削除して終了', danger: !enable }
  );
  if (!confirmed) {
    input.checked = _testModeSavedValue;
    updateTestModeScenarioControls();
    return;
  }
  updateTestModeScenarioControls();
  markSettingsDirty();
}

let sessionToken = null;
try { sessionToken = sessionStorage.getItem(SESSION_KEY); } catch (e) { }

let doorPollTimer = null;
let doorPollEnabled = false;
let overviewSSE = null;
let overviewSSEConnected = false;
let overviewPollTimer = null;
let healthStatusRefreshInFlight = false;
let healthStatusRefreshQueued = false;
let lastHealthStatusRefreshAt = 0;
const HEALTH_SSE_SAFETY_POLL_MS = 30000;
let adminIdleTimer = null;
const ADMIN_IDLE_LOCK_MS = 5 * 60 * 1000;

/* ============================================================
   API層
   すべての書き込み操作はPOSTで送信する（GETのクエリ文字列に
   個人情報を載せない）。認証トークンも常にAuthorizationヘッダーで
   送り、URLには決して含めない。
   ============================================================ */

const apiResponseTimeouts = new WeakMap();

async function apiFetch(path, options) {
  options = options || {};
  const headers = Object.assign({ 'Content-Type': 'application/json' }, options.headers || {});
  if (sessionToken) headers['Authorization'] = 'Bearer ' + sessionToken;

  // options.timeoutMs を渡した呼び出しだけ、AbortController で一定時間
  // 経過したら中断する。
  // これが無いと、サーバーの処理が応答しないまま fetch が解決しない
  // ことがあり、呼び出し側のUIが-loading のまま戻らないまま固まる。
  // timeoutMs を渡さない呼び出しは従来どおり無期限で待つ
  // (DB復元のように数分かかる処理を、タイムアウトで切断しないため)。
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 0;
  const fetchOptions = Object.assign({}, options, { headers });
  delete fetchOptions.timeoutMs;

  let timer = null;
  let controller = null;
  let timedOut = false;
  if (timeoutMs && !fetchOptions.signal) {
    controller = new AbortController();
    fetchOptions.signal = controller.signal;
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }

  let res;
  try {
    res = await fetch(ARDUINO_SERVER + path, fetchOptions);
    if (timer) {
      apiResponseTimeouts.set(res, { timer, didTimeout: () => timedOut });
      timer = null;
    }
  } catch (e) {
    if (e && e.name === 'AbortError' && timer) {
      const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
      const err = new Error(`サーバーの応答が${seconds}秒以内に返りませんでした。時間をおいて、もう一度お試しください。`);
      err.timeout = true;
      err.code = 'REQUEST_TIMEOUT';
      throw err;
    }
    if (e && e.name === 'AbortError') throw e;
    const err = new Error('サーバーに接続できません。ネットワーク接続を確認して、もう一度お試しください。');
    err.code = 'NETWORK_ERROR';
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (res.status === 401 || res.status === 403) {
    const body = await res.clone().json().catch(() => ({}));
    if (body && (body.error === '認証されていません' || body.error === '認証が必要です')) {
      handleSessionExpired();
    }
  }
  return res;
}

async function apiJson(path, options) {
  const res = await apiFetch(path, options);
  const timeout = apiResponseTimeouts.get(res);
  let body;
  let parseError = null;
  let timedOut = false;
  try {
    body = await res.json();
  } catch (e) {
    body = null;
    parseError = e;
    timedOut = !!(timeout && timeout.didTimeout());
  } finally {
    if (timeout) {
      clearTimeout(timeout.timer);
      apiResponseTimeouts.delete(res);
    }
  }
  if (timedOut) {
    const err = new Error('サーバーの応答が指定時間以内に完了しませんでした。時間をおいて、もう一度お試しください。');
    err.status = 504;
    err.code = 'REQUEST_TIMEOUT';
    err.timeout = true;
    err.cause = parseError;
    throw err;
  }
  if (res.ok && res.status !== 204 && parseError) {
    const err = new Error('サーバーから正しい形式の応答を受け取れませんでした。時間をおいて再度お試しください。');
    err.status = 502;
    err.code = 'INVALID_RESPONSE';
    err.cause = parseError;
    throw err;
  }
  if (!res.ok) {
    const statusMessages = {
      400: '入力内容を確認してください。',
      401: 'ログイン情報が確認できません。もう一度ログインしてください。',
      403: 'この操作を実行する権限がありません。',
      404: '対象のデータが見つかりません。画面を更新して再度お試しください。',
      409: 'データが更新されています。最新の情報を取得して再度お試しください。',
      408: '処理に時間がかかっています。時間をおいて再度お試しください。',
      413: '送信するデータが大きすぎます。',
      415: 'この形式のデータは受け付けられません。',
      429: '操作が集中しています。少し時間をおいて再度お試しください。',
      500: 'サーバー内部でエラーが発生しました。時間をおいて再度お試しください。',
      502: '接続先から正常な応答がありません。時間をおいて再度お試しください。',
      503: 'サービスを一時的に利用できません。しばらくしてから再度お試しください。',
      504: '接続先の応答がタイムアウトしました。時間をおいて再度お試しください。'
    };
    const safeServerMessages = {
      PASSWORD_PERSISTENCE_FAILED: '設定ファイルに保存できなかったため、パスワードは変更されていません。',
      SETTINGS_IMPORT_BACKUP_FAILED: '事前バックアップを作成できなかったため、設定は変更されていません。',
      SETTINGS_IMPORT_FAILED: '設定をインポートできませんでした。変更前の状態へ復元しました。',
      SETTINGS_IMPORT_PARTIAL: '設定の復元に失敗し、一部の設定が変更された可能性があります。画面を再読み込みして状態を確認してください。',
      SETTINGS_BACKUP_FAILED: '設定バックアップを作成できませんでした。時間をおいて再度お試しください。',
      SETTINGS_UPDATE_FAILED: '設定を保存できませんでした。時間をおいて再度お試しください。',
      SETTINGS_UPDATE_PARTIAL: '設定の保存に失敗し、一部の設定が変更された可能性があります。画面を再読み込みして状態を確認してください。',
      ASSET_UPLOAD_CLEANUP_FAILED: 'アップロード失敗後の一時ファイル整理にも失敗しました。管理者に連絡してください。'
    };
    const isServerError = res.status >= 500;
    const msg = (isServerError && body && safeServerMessages[body.code])
      || (!isServerError && body && typeof body.error === 'string' && body.error)
      || (!isServerError && body && typeof body.message === 'string' && body.message)
      || statusMessages[res.status]
      || `リクエストを完了できませんでした（HTTP ${res.status}）。`;
    const err = new Error(msg);
    err.body = body;
    err.status = res.status;
    err.code = body && typeof body.code === 'string' ? body.code : `HTTP_${res.status}`;
    err.field = body && typeof body.field === 'string' ? body.field : '';
    throw err;
  }
  return body;
}

/**
 * ローカルAPI (/api/gas) を呼び出す。
 * 書き込みを伴うアクションは常にPOST、参照のみは常にGETで送る。
 * どちらもURLクエリに個人情報を載せることはない
* (書き込みはbody、読み取りはactionパラメータのみ)。
  */
// GAS_WRITE_ACTIONS は config.js で定義済み

async function gasAction(action, params) {
  params = params || {};
  if (GAS_WRITE_ACTIONS.has(action)) {
    return apiJson('/api/gas', {
      method: 'POST',
      body: JSON.stringify(Object.assign({ action }, params))
    });
  }
  const qs = new URLSearchParams(Object.assign({ action }, params)).toString();
  return apiJson('/api/gas?' + qs, { method: 'GET' });
}

function clearAdminBackgroundTasks() {
  if (window.__navBadgeTimer) { clearInterval(window.__navBadgeTimer); window.__navBadgeTimer = null; }
  if (adminIdleTimer) { clearTimeout(adminIdleTimer); adminIdleTimer = null; }
  if (doorPollTimer) { clearInterval(doorPollTimer); doorPollTimer = null; }
  if (overviewSSE) { try { overviewSSE.close(); } catch (e) { } overviewSSE = null; }
  overviewSSEConnected = false;
  if (overviewPollTimer) { clearInterval(overviewPollTimer); overviewPollTimer = null; }
  if (viewRefreshTimer) { clearInterval(viewRefreshTimer); viewRefreshTimer = null; }
  if (migrateFloatTimer) { clearInterval(migrateFloatTimer); migrateFloatTimer = null; }
  _clearSpreadsheetSyncRefreshTimers();
  // ログアウト/セッション失効時は「同期中」的表示を解除し、
  // 再度ログインした後にすぐ押せる状態へ戻す。
  _spreadsheetSyncRunning = false;
  applySpreadsheetSyncButtonState();
}

function hardenPasswordInputs(root = document) {
  if (!root) return;
  const fields = [];
  if (root.matches && root.matches('input[type="password"]')) fields.push(root);
  if (root.querySelectorAll) fields.push(...root.querySelectorAll('input[type="password"]'));

  const securityAttributes = {
    autocomplete: 'off',
    autocapitalize: 'off',
    autocorrect: 'off',
    spellcheck: 'false',
    'data-1p-ignore': 'true',
    'data-lpignore': 'true',
    'aria-autocomplete': 'none',
    name: ''
  };
  fields.forEach((field) => {
    if (!(field instanceof HTMLElement)) return;
    Object.entries(securityAttributes).forEach(([name, value]) => {
      if (field.getAttribute(name) !== value) field.setAttribute(name, value);
    });
  });
}

function handleSessionExpired() {
  sessionToken = null;
  try {
    // バグ修正: SESSION_KEY('admin_session_token') だけ消していたため、
    // js/ui.js の管理者手動解錠ダイアログが保存する 'admin_token'
    // （js/api.js の localCall が参照する）が残り、キオスク側で
    // 管理者権限のトークンが意図せず残留し続けていた。
    sessionStorage.removeItem(SESSION_KEY);
    sessionStorage.removeItem('admin_token');
  } catch (e) { }
  // セッション失効時もログアウトと同様にバックグラウンドのタイマー/SSEを
  // 停止する（以前は放置され、401/403を返すAPIを呼び続けてトーストが
  // 繰り返し表示されることがあった）。
  clearAdminBackgroundTasks();
  showLoginScreen();
  showToast('セッションの有効期限が切れました。再度ログインしてください。', 'error');
}

// 貸出状況ボードへ戻るときは、管理者セッションをサーバー側でも終了する。
async function logoutAdmin(options = {}) {
  const redirectTo = options.redirectTo;
  const returningToBoard = redirectTo === 'board.html';
  const title = returningToBoard ? '貸出状況ボードへ戻る' : 'ログアウト';
  const message = returningToBoard
    ? '管理者セッションを終了して、貸出状況ボードへ戻ります。よろしいですか？'
    : '管理画面からログアウトします。よろしいですか？';
  const okLabel = returningToBoard ? 'ボードへ戻る' : 'ログアウトする';
  const ok = await showConfirm(title, message, { okLabel, danger: false });
  if (!ok) return;
  try {
    const res = await apiFetch('/admin/logout', { method: 'POST' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  }
  catch (e) {
    console.error('管理者セッションの終了に失敗しました:', e);
    showToast('ログアウトできませんでした。通信状態を確認して、もう一度お試しください。', 'error');
    return;
  }
  sessionToken = null;
  try {
    sessionStorage.removeItem(SESSION_KEY);
    sessionStorage.removeItem('admin_token');
  } catch (e) { }
  clearAdminBackgroundTasks();
  if (redirectTo) {
    location.href = redirectTo;
    return;
  }
  showLoginScreen();
}

// 全画面から抜け出すための明示的な終了（トップバーの「全画面を終了」ボタン）。
// Chromium の --kiosk ウィンドウはページ側の Fullscreen API では解除できない
// ため、管理者セッション認証済みのサーバー API (/api/kiosk/exit) を経由して
// キオスク用ブラウザを閉じ、デスクトップを表示させる（サーバー・データは停止しない）。
// 加えて、万一ページレベル(HTML5)の全画面になっている環境向けに
// document.exitFullscreen() も直接試す。
async function exitAdministratorFullscreen() {
  const ok = await showConfirm('全画面を終了', 'キオスク用ブラウザを閉じてデスクトップを表示します。サーバーと保存データは停止・削除されません。よろしいですか？', { okLabel: '終了する', danger: false });
  if (!ok) return;

  try {
    const res = await apiFetch('/api/kiosk/exit', { method: 'POST' });
    if (!res.ok) {
      showToast(res.status === 403
        ? '管理者ログイン後に全画面を終了できます'
        : 'キオスク画面を終了できませんでした', 'error');
      return;
    }
    showToast('ブラウザを終了しています（サーバーとデータは停止しません）');
  } catch (e) {
    showToast('キオスク画面を終了できませんでした: ' + e.message, 'error');
  }

  // 保険: ページレベル(HTML5)の全画面になっている場合は直接解除する。
  // fullscreen.js が直後に再全画面化しないよう、明示的な終了中であることを伝える。
  window.__kioskAllowFullscreenExit = true;
  try { if (document.exitFullscreen) document.exitFullscreen(); } catch (e) { }
}

/* ============================================================
   ログイン画面
   パスワードは6〜12桁を許容する。保存済みパスワードの桁数を取得し、
   その桁数に達した時点で自動送信するため、6桁を超えるパスワードも
   途中で誤送信しない。
   ============================================================ */
const PIN_MAX_LEN = 12;
const PIN_MIN_LEN = 6;
let pinBuffer = '';
let loginBusy = false;
let adminPasswordTargetLen = 6;

async function updateAdminPasswordTargetLen() {
  try {
    const response = await fetch(ARDUINO_SERVER + '/settings/meta');
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const metadata = await response.json();
    const length = metadata && metadata.adminPasswordLength;
    if (!Number.isInteger(length) || length < PIN_MIN_LEN || length > PIN_MAX_LEN) {
      throw new Error('管理者パスワードの桁数が不正です');
    }
    adminPasswordTargetLen = length;
    return true;
  } catch (error) {
    console.warn('管理者パスワードの桁数を取得できません:', error);
    return false;
  }
}

function renderPinDots() {
  const wrap = document.getElementById('pin-dots');
  const targetLen = adminPasswordTargetLen || PIN_MIN_LEN;
  wrap.innerHTML = '';
  for (let i = 0; i < targetLen; i++) {
    const dot = document.createElement('span');
    // 直前に打った1桁だけ「ポン」と弾むアニメーションを付ける（それ以前の桁は静止させる）
    const isNew = i === pinBuffer.length - 1;
    dot.className = 'pin-dot' + (i < pinBuffer.length ? ' is-filled' : '') + (isNew ? ' is-new' : '');
    wrap.appendChild(dot);
  }
}

function syncLoginPasswordInput() {
  const input = document.getElementById('login-password-input');
  if (input) input.value = pinBuffer;
}

function checkAutoSubmitLogin() {
  if (pinBuffer.length === adminPasswordTargetLen && !loginBusy) {
    submitLogin();
  }
}

function pinShakeError(message) {
  const wrap = document.getElementById('pin-dots');
  const mark = document.getElementById('login-mark');
  wrap.classList.add('is-shake');
  if (mark) mark.classList.add('is-error');
  document.querySelectorAll('.pin-dot').forEach(d => d.classList.add('is-error'));
  document.getElementById('login-error').textContent = message || 'パスワードが違います';
  setTimeout(() => {
    wrap.classList.remove('is-shake');
    if (mark) mark.classList.remove('is-error');
  }, 450);
}

/* 認証成功時：鍵が開く→ドットが波打つ→パネルがふわっと退場、の順で見せてから
   実際の管理画面表示に進む。演出はダミーではなく、成功が確定した後にのみ
   呼ばれるため、実処理の完了を待たせるようなことはしない。 */
function playLoginSuccess() {
  return new Promise((resolve) => {
    const mark = document.getElementById('login-mark');
    const dots = document.getElementById('pin-dots');
    const panel = document.querySelector('.login-panel');
    const sub = document.getElementById('login-sub');
    if (mark) mark.classList.add('is-success');
    if (dots) dots.classList.add('is-success');
    if (sub) sub.textContent = 'ログインしました';
    document.getElementById('login-error').textContent = '';
    const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const holdMs = reduceMotion ? 80 : 520;
    setTimeout(() => {
      if (panel) panel.classList.add('is-leaving');
      setTimeout(resolve, reduceMotion ? 0 : 230);
    }, holdMs);
  });
}

function initLoginKeypad() {
  const pad = document.getElementById('pin-pad');
  const passwordInput = document.getElementById('login-password-input');
  passwordInput.addEventListener('input', event => {
    if (event.isComposing || window.__adminImeComposing) return;
    normalizeAdminInputWidth(passwordInput);
    const value = passwordInput.value.replace(/\D/g, '').slice(0, adminPasswordTargetLen);
    if (passwordInput.value !== value) passwordInput.value = value;
    pinBuffer = value;
    document.getElementById('login-error').textContent = '';
    renderPinDots();
    checkAutoSubmitLogin();
  });
  pad.addEventListener('click', (e) => {
    const btn = e.target.closest('.pin-key');
    if (!btn || loginBusy) return;
    const key = btn.dataset.key;
    if (key === 'clear') {
      pinBuffer = '';
      if (passwordInput) passwordInput.value = '';
    } else if (key === 'back') {
      pinBuffer = pinBuffer.slice(0, -1);
    } else if (/^[0-9]$/.test(key)) {
      if (pinBuffer.length < adminPasswordTargetLen) pinBuffer += key;
    }
    syncLoginPasswordInput();
    if (passwordInput) passwordInput.focus({ preventScroll: true });
    document.getElementById('login-error').textContent = '';
    renderPinDots();
    checkAutoSubmitLogin();
  });

  document.addEventListener('keydown', (e) => {
    if (!document.getElementById('login-screen').classList.contains('is-open') || loginBusy) return;
    if (e.target === passwordInput) {
      if (e.key === 'Enter' && pinBuffer.length >= PIN_MIN_LEN) submitLogin();
      return;
    }
    if (/^[0-9]$/.test(e.key)) {
      if (pinBuffer.length < adminPasswordTargetLen) pinBuffer += e.key;
      syncLoginPasswordInput();
      document.getElementById('login-error').textContent = '';
      renderPinDots();
      checkAutoSubmitLogin();
    } else if (e.key === 'Backspace') {
      pinBuffer = pinBuffer.slice(0, -1);
      syncLoginPasswordInput();
      renderPinDots();
    } else if (e.key === 'Enter' && pinBuffer.length >= PIN_MIN_LEN) {
      submitLogin();
    }
  });

  renderPinDots();
}

async function submitLogin() {
  if (pinBuffer.length < PIN_MIN_LEN || loginBusy) return;
  loginBusy = true;
  let authenticated = false;
  try {
    const res = await fetch(ARDUINO_SERVER + '/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: pinBuffer })
    });
    const body = await res.json().catch(() => null);
    if (body && body.ok && body.token) {
      authenticated = true;
      sessionToken = body.token;
      try { sessionStorage.setItem(SESSION_KEY, sessionToken); } catch (e) { }
      pinBuffer = '';
      syncLoginPasswordInput();
      await playLoginSuccess();
      hideLoginScreen();
      await bootAdminApp();
    } else if (body && body.code === 'SETUP_REQUIRED') {
      pinBuffer = '';
      syncLoginPasswordInput();
      renderPinDots();
      await showInitialPasswordSetup();
    } else {
      pinBuffer = '';
      syncLoginPasswordInput();
      renderPinDots();
      const fallbackError = res.status >= 500
        ? 'サーバー内部でエラーが発生しました。時間をおいて再度お試しください。'
        : res.status === 401
          ? 'パスワードが違います'
          : res.status >= 400
            ? `ログイン処理に失敗しました（HTTP ${res.status}）。`
            : 'サーバーから正しい形式の応答を取得できませんでした';
      pinShakeError(body && body.error ? body.error : fallbackError);
    }
  } catch (e) {
    if (authenticated) {
      console.error('ログイン後の管理画面初期化に失敗しました:', e);
      showToast('ログインしましたが管理画面の初期化に失敗しました。ページを再読み込みしてください。', 'error');
    } else {
      pinShakeError('サーバーに接続できません');
    }
  } finally {
    loginBusy = false;
    renderPinDots();
  }
}

async function showLoginScreen() {
  document.body.dataset.authState = 'login';
  document.getElementById('login-screen').classList.add('is-open');
  pinBuffer = '';
  syncLoginPasswordInput();
  const passwordLengthLoaded = await updateAdminPasswordTargetLen();
  renderPinDots();
  document.getElementById('login-error').textContent = passwordLengthLoaded
    ? ''
    : '管理者パスワードの設定を確認できませんでした。サーバー接続を確認して再読み込みしてください。';
  // 前回のログイン成功演出の跡（開いた鍵・退場アニメーション等）を必ずリセットする
  const mark = document.getElementById('login-mark');
  const dots = document.getElementById('pin-dots');
  const panel = document.querySelector('.login-panel');
  const sub = document.getElementById('login-sub');
  if (mark) mark.classList.remove('is-success', 'is-error');
  if (dots) dots.classList.remove('is-success');
  if (panel) panel.classList.remove('is-leaving');
  if (sub) sub.textContent = `パスワードを入力してください（${adminPasswordTargetLen}桁）`;
}
function hideLoginScreen() {
  document.getElementById('login-screen').classList.remove('is-open');
  document.body.dataset.authState = 'authenticated';
}

async function verifyExistingSession() {
  if (!sessionToken) return false;
  try {
    const res = await apiFetch('/api/security-status');
    return res.ok;
  } catch (e) {
    return false;
  }
}

/* ============================================================
   ビュー切り替え
   バグ修正: 「設定画面で何か入力欄にフォーカスがあるだけ」では
   離脱確認を出さない。実際に値が変更された場合のみ確認する。
   ============================================================ */
let settingsDirty = false;
let settingsSnapshot = null;
let settingsSaveTimer = null;
let settingsSavePromise = null;
// 全体の貸出休止は「手動休止」と「延滞による自動停止」の2つの期限を持つ。
// 自動停止の期限はサーバーが延滞処理で更新するため、画面から明示的に
// 変更したときだけ差分として保存する。
let _globalSuspensionAutoUntil = '';
let _overdueSuspensionEdit = null;
const SETTINGS_SAVE_DEBOUNCE_MS = 500;
const VIEW_LOADERS = {
  overview: loadOverview,
  loans: () => loadLoansData(false),
  recordings: loadRecordings,
  failures: loadFailures,
  blacklist: loadBlacklist,
  users: loadUsers,
  'email-verifications': loadEmailVerifications,
  arduino: loadArduinoView,
  settings: loadSettingsView,
  gas: loadBackupsView,
  stats: loadStats,
  logs: () => loadAnalyticsLogEntries({ force: true }),
  audit: loadAuditLog,
  remote: () => loadRemoteSettingsView(),
  docs: loadDocsView
};

async function showView(id, opts) {
  opts = opts || {};
  const settingsView = document.getElementById('view-settings');
  if (!opts.force && settingsView.classList.contains('active') && id !== 'settings' &&
      (settingsDirty || settingsSavePromise)) {
    await flushPendingSettingsSave();
    if (settingsDirty) {
      const ok = await showConfirm('設定を保存できませんでした', '入力内容に不備があるか、保存に失敗しています。移動すると設定変更は破棄されます。移動してもよろしいですか？', { okLabel: '破棄して移動' });
      if (!ok) return;
    }
  }

  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  document.querySelectorAll('.nav-btn[data-view]').forEach(b => b.classList.remove('active'));
  const view = document.getElementById('view-' + id);
  if (!view) return;
  view.classList.add('active');
  const navBtn = document.querySelector(`.nav-btn[data-view="${id}"]`);
  if (navBtn) navBtn.classList.add('active');

  document.getElementById('main-scroll').scrollTop = 0;
  document.getElementById('view-header-title').textContent = view.dataset.title || '';
  document.getElementById('view-header-desc').textContent = view.dataset.desc || '';

  if (id !== 'arduino' && doorPollEnabled) toggleDoorPoll(false);
  if (id !== 'recordings') stopStoragePoll();

  const loader = VIEW_LOADERS[id];
  if (loader) {
    try { await loader(); } catch (e) { console.error(e); showToast('データの読み込みに失敗しました: ' + e.message, 'error'); }
  }
}

/* ============================================================
   起動処理
   ============================================================ */
function bindPasswordTouchKeypad(root, focusFirstInput = false) {
  const keypad = root.querySelector('.password-touch-keypad');
  const targetLabel = keypad?.querySelector('[data-keypad-target]');
  if (!keypad || !targetLabel) return;

  let activeInput = root.querySelector('[data-touch-keypad-input]');
  const selectInput = (input) => {
    activeInput = input;
    targetLabel.textContent = `入力先: ${input.dataset.keypadLabel}`;
  };

  root.addEventListener('focusin', (event) => {
    if (event.target.matches('[data-touch-keypad-input]')) selectInput(event.target);
  });
  keypad.addEventListener('click', (event) => {
    const button = event.target.closest('[data-keypad-key]');
    if (!button || !activeInput) return;

    const key = button.dataset.keypadKey;
    if (/^\d$/.test(key)) {
      if (activeInput.maxLength < 0 || activeInput.value.length < activeInput.maxLength) {
        activeInput.value += key;
      }
    } else if (key === 'backspace') {
      activeInput.value = activeInput.value.slice(0, -1);
    } else if (key === 'clear') {
      activeInput.value = '';
    }

    activeInput.dispatchEvent(new Event('input', { bubbles: true }));
    activeInput.focus({ preventScroll: true });
  });

  if (focusFirstInput) activeInput?.focus({ preventScroll: true });
}

function validatePasswordChangeInputs(currentPassword, newPassword, confirmPassword) {
  if (!currentPassword) {
    return { field: 'currentPassword', message: '現在のパスワードを入力してください。' };
  }
  if (newPassword.length < PIN_MIN_LEN) {
    return { field: 'newPassword', message: `新しいパスワードは${PIN_MIN_LEN}桁以上で入力してください。` };
  }
  if (newPassword.length > PIN_MAX_LEN) {
    return { field: 'newPassword', message: `新しいパスワードは${PIN_MAX_LEN}桁以内で入力してください。` };
  }
  if (!/^\d+$/.test(newPassword)) {
    return { field: 'newPassword', message: '新しいパスワードは数字のみで入力してください。' };
  }
  if (!confirmPassword) {
    return { field: 'confirmPassword', message: '確認用パスワードを入力してください。' };
  }
  if (newPassword !== confirmPassword) {
    return { field: 'confirmPassword', message: '2つのパスワードが一致しません。入力内容を確認してください。' };
  }
  return null;
}

function validateInitialPasswordInputs(newPassword, confirmPassword) {
  if (newPassword.length < PIN_MIN_LEN) {
    return { field: 'newPassword', message: `パスワードは${PIN_MIN_LEN}桁以上で入力してください。` };
  }
  if (newPassword.length > PIN_MAX_LEN) {
    return { field: 'newPassword', message: `パスワードは${PIN_MAX_LEN}桁以内で入力してください。` };
  }
  if (!/^\d+$/.test(newPassword)) {
    return { field: 'newPassword', message: 'パスワードは数字のみで入力してください。' };
  }
  if (newPassword === '735657') {
    return { field: 'newPassword', message: 'この番号は初期値のため使用できません。別の番号を設定してください。' };
  }
  if (!confirmPassword) {
    return { field: 'confirmPassword', message: '確認用パスワードを入力してください。' };
  }
  if (newPassword !== confirmPassword) {
    return { field: 'confirmPassword', message: '2つのパスワードが一致しません。入力内容を確認してください。' };
  }
  return null;
}

async function checkInitialPasswordSetupRequired() {
  try {
    const res = await fetch(ARDUINO_SERVER + '/api/setup-status', { cache: 'no-store' });
    if (!res.ok) return false;
    const status = await res.json();
    return !!(status && status.setupRequired === true);
  } catch (e) {
    console.warn('初回パスワード設定の状態を取得できません:', e);
    return false;
  }
}

// 初回起動時は、ログインより先に管理者パスワードを必ず設定させる。
// 以前は既定値のままログインできてしまい、その値を知る第三者が
// パスワードを変更して管理者を締め出せた。現在はサーバー側でも
// 未設定中のログインを拒否するため、ここで設定するまで管理画面は使えない。
async function showInitialPasswordSetup() {
  if (document.getElementById('initial-password-setup')) return;
  document.body.dataset.authState = 'login';
  document.getElementById('login-screen').classList.add('is-open');

  const overlay = document.createElement('div');
  overlay.className = 'initial-password-overlay';
  overlay.id = 'initial-password-setup';
  overlay.innerHTML = `
    <form id="initial-setup-form" class="initial-password-panel" role="dialog" aria-modal="true" aria-labelledby="initial-setup-title">
      <h2 id="initial-setup-title">初期パスワードを設定してください</h2>
      <p>この管理画面で使うパスワードを決めてください（数字6〜12桁）。設定はこの1回だけです。</p>
      <label>新しいパスワード（数字6〜12桁）<input class="input" id="initial-setup-new" data-touch-keypad-input data-keypad-label="新しいパスワード" data-admin-width="digits" type="password" inputmode="none" autocomplete="new-password" minlength="6" maxlength="12" required aria-describedby="initial-setup-new-error"><span id="initial-setup-new-error" class="password-field-error" aria-live="polite"></span></label>
      <label>新しいパスワード（確認）<input class="input" id="initial-setup-confirm" data-touch-keypad-input data-keypad-label="パスワードの確認" data-admin-width="digits" type="password" inputmode="none" autocomplete="new-password" minlength="6" maxlength="12" required aria-describedby="initial-setup-confirm-error"><span id="initial-setup-confirm-error" class="password-field-error" aria-live="polite"></span></label>
      <div class="password-touch-keypad" role="group" aria-label="数字パッド">
        <div class="password-touch-keypad-status" data-keypad-target aria-live="polite"></div>
        <div class="password-touch-keypad-grid">
          <button type="button" class="password-touch-key" data-keypad-key="1">1</button>
          <button type="button" class="password-touch-key" data-keypad-key="2">2</button>
          <button type="button" class="password-touch-key" data-keypad-key="3">3</button>
          <button type="button" class="password-touch-key" data-keypad-key="4">4</button>
          <button type="button" class="password-touch-key" data-keypad-key="5">5</button>
          <button type="button" class="password-touch-key" data-keypad-key="6">6</button>
          <button type="button" class="password-touch-key" data-keypad-key="7">7</button>
          <button type="button" class="password-touch-key" data-keypad-key="8">8</button>
          <button type="button" class="password-touch-key" data-keypad-key="9">9</button>
          <button type="button" class="password-touch-key password-touch-key-action" data-keypad-key="clear">全消去</button>
          <button type="button" class="password-touch-key" data-keypad-key="0">0</button>
          <button type="button" class="password-touch-key password-touch-key-action" data-keypad-key="backspace">1文字削除</button>
        </div>
      </div>
      <div id="initial-setup-error" class="initial-password-error" role="alert" aria-live="assertive"></div>
      <div class="initial-password-actions">
        <button class="btn btn-primary" type="submit">設定してログインへ</button>
      </div>
    </form>`;
  document.body.appendChild(overlay);
  hardenPasswordInputs(overlay);
  bindPasswordTouchKeypad(overlay, true);

  const form = overlay.querySelector('#initial-setup-form');
  const nextInput = overlay.querySelector('#initial-setup-new');
  const confirmInput = overlay.querySelector('#initial-setup-confirm');
  const formError = overlay.querySelector('#initial-setup-error');
  const submitButton = form.querySelector('[type="submit"]');
  const fieldInputs = { newPassword: nextInput, confirmPassword: confirmInput };
  let submitting = false;

  const clearFieldError = (input) => {
    const errorEl = overlay.querySelector(`#${input.id}-error`);
    input.classList.remove('is-invalid');
    input.removeAttribute('aria-invalid');
    if (errorEl) errorEl.textContent = '';
  };
  [nextInput, confirmInput].forEach((input) => {
    input.addEventListener('input', () => {
      clearFieldError(input);
      if (input === nextInput) clearFieldError(confirmInput);
      formError.textContent = '';
    });
  });

  const showFieldError = (field, message) => {
    const input = fieldInputs[field];
    if (!input) {
      formError.textContent = message;
      return;
    }
    const fieldError = overlay.querySelector(`#${input.id}-error`);
    input.classList.add('is-invalid');
    input.setAttribute('aria-invalid', 'true');
    setAdminFieldError(fieldError, message);
    input.focus();
    input.scrollIntoView({ block: 'center', behavior: 'smooth' });
  };

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submitting) return;
    const next = nextInput.value;
    const confirm = confirmInput.value;
    formError.textContent = '';
    const validation = validateInitialPasswordInputs(next, confirm);
    if (validation) {
      showFieldError(validation.field, validation.message);
      return;
    }

    submitting = true;
    submitButton.disabled = true;
    submitButton.textContent = '設定しています…';
    try {
      const res = await fetch(ARDUINO_SERVER + '/api/setup-admin-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ newPassword: next, confirmPassword: confirm })
      });
      const body = await res.json().catch(() => null);
      if (body && body.ok) {
        overlay.remove();
        adminPasswordTargetLen = next.length;
        await showLoginScreen();
        document.getElementById('login-error').textContent = 'パスワードを設定しました。新しいパスワードでログインしてください。';
        return;
      }
      if (body && body.code === 'ALREADY_CONFIGURED') {
        overlay.remove();
        await showLoginScreen();
        showToast('管理者パスワードは設定済みです。ログインしてください。');
        return;
      }
      const message = (body && body.error) || `パスワードを設定できませんでした（HTTP ${res.status}）。`;
      if (body && body.field) showFieldError(body.field, message);
      else formError.textContent = message;
    } catch (e) {
      formError.textContent = 'サーバーに接続できませんでした。接続を確認して再度お試しください。';
    } finally {
      submitting = false;
      if (submitButton.isConnected) {
        submitButton.disabled = false;
        submitButton.textContent = '設定してログインへ';
      }
    }
  });
}

async function requirePasswordChange() {
  const status = await apiJson('/api/security-status');
  if (!status.adminPasswordIsDefault) return false;

  const overlay = document.createElement('div');
  overlay.className = 'initial-password-overlay';
  overlay.innerHTML = `
    <form id="initial-password-form" class="initial-password-panel" role="dialog" aria-modal="true" aria-labelledby="initial-password-title">
      <h2 id="initial-password-title">初期パスワードを変更してください</h2>
      <p>安全のため、初期パスワードは早めに変更してください。</p>
      <label>現在のパスワード<input class="input" id="initial-password-current" data-touch-keypad-input data-keypad-label="現在のパスワード" data-admin-width="digits" type="password" inputmode="none" autocomplete="current-password" maxlength="12" required aria-describedby="initial-password-current-error"><span id="initial-password-current-error" class="password-field-error" aria-live="polite"></span></label>
      <label>新しいパスワード（数字6〜12桁）<input class="input" id="initial-password-new" data-touch-keypad-input data-keypad-label="新しいパスワード" data-admin-width="digits" type="password" inputmode="none" autocomplete="new-password" minlength="6" maxlength="12" required aria-describedby="initial-password-new-error"><span id="initial-password-new-error" class="password-field-error" aria-live="polite"></span></label>
      <label>新しいパスワード（確認）<input class="input" id="initial-password-confirm" data-touch-keypad-input data-keypad-label="パスワードの確認" data-admin-width="digits" type="password" inputmode="none" autocomplete="new-password" minlength="6" maxlength="12" required aria-describedby="initial-password-confirm-error"><span id="initial-password-confirm-error" class="password-field-error" aria-live="polite"></span></label>
      <div class="password-touch-keypad" role="group" aria-label="数字パッド">
        <div class="password-touch-keypad-status" data-keypad-target aria-live="polite"></div>
        <div class="password-touch-keypad-grid">
          <button type="button" class="password-touch-key" data-keypad-key="1">1</button>
          <button type="button" class="password-touch-key" data-keypad-key="2">2</button>
          <button type="button" class="password-touch-key" data-keypad-key="3">3</button>
          <button type="button" class="password-touch-key" data-keypad-key="4">4</button>
          <button type="button" class="password-touch-key" data-keypad-key="5">5</button>
          <button type="button" class="password-touch-key" data-keypad-key="6">6</button>
          <button type="button" class="password-touch-key" data-keypad-key="7">7</button>
          <button type="button" class="password-touch-key" data-keypad-key="8">8</button>
          <button type="button" class="password-touch-key" data-keypad-key="9">9</button>
          <button type="button" class="password-touch-key password-touch-key-action" data-keypad-key="clear">全消去</button>
          <button type="button" class="password-touch-key" data-keypad-key="0">0</button>
          <button type="button" class="password-touch-key password-touch-key-action" data-keypad-key="backspace">1文字削除</button>
        </div>
      </div>
      <div id="initial-password-error" class="initial-password-error" role="alert" aria-live="assertive"></div>
      <div class="initial-password-actions">
        <button class="btn btn-primary" type="submit">変更して続行</button>
      </div>
    </form>`;
  document.body.appendChild(overlay);
  hardenPasswordInputs(overlay);
  bindPasswordTouchKeypad(overlay, true);
  const form = overlay.querySelector('#initial-password-form');
  const currentInput = overlay.querySelector('#initial-password-current');
  const nextInput = overlay.querySelector('#initial-password-new');
  const confirmInput = overlay.querySelector('#initial-password-confirm');
  const formError = overlay.querySelector('#initial-password-error');
  const submitButton = form.querySelector('[type="submit"]');
  let submitting = false;
  const fieldInputs = {
    currentPassword: currentInput,
    newPassword: nextInput,
    confirmPassword: confirmInput
  };
  const clearFieldError = (input) => {
    const errorEl = overlay.querySelector(`#${input.id}-error`);
    input.classList.remove('is-invalid');
    input.removeAttribute('aria-invalid');
    if (errorEl) errorEl.textContent = '';
  };
  [currentInput, nextInput, confirmInput].forEach((input) => {
    input.addEventListener('input', () => {
      clearFieldError(input);
      if (input === nextInput) clearFieldError(confirmInput);
      formError.textContent = '';
    });
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submitting) return;
    const current = currentInput.value;
    const next = nextInput.value;
    const confirm = confirmInput.value;
    const error = formError;
    error.textContent = '';
    const validation = validatePasswordChangeInputs(current, next, confirm);
    if (validation) {
      const input = fieldInputs[validation.field];
      if (input) {
        const fieldError = overlay.querySelector(`#${input.id}-error`);
        input.classList.add('is-invalid');
        input.setAttribute('aria-invalid', 'true');
        setAdminFieldError(fieldError, validation.message);
        input.focus();
        input.scrollIntoView({ block: 'center', behavior: 'smooth' });
      } else {
        error.textContent = validation.message;
      }
      return;
    }
    submitting = true;
    submitButton.disabled = true;
    submitButton.textContent = '変更しています…';
    try {
      await apiJson('/api/change-admin-password', {
        method: 'POST',
        body: JSON.stringify({ currentPassword: current, newPassword: next, confirmPassword: confirm })
      });
      overlay.remove();
      sessionToken = null;
      try {
        sessionStorage.removeItem(SESSION_KEY);
        sessionStorage.removeItem('admin_token');
      } catch (e) { }
      showLoginScreen();
      showToast('パスワードを変更しました。新しいパスワードでログインしてください。');
    } catch (e) {
      const field = e.field || (e.code === 'PASSWORD_MISMATCH' ? 'confirmPassword' : '');
      const input = fieldInputs[field];
      if (input) {
        const fieldError = overlay.querySelector(`#${input.id}-error`);
        input.classList.add('is-invalid');
        input.setAttribute('aria-invalid', 'true');
        setAdminFieldError(fieldError, e.message);
        input.focus();
        input.scrollIntoView({ block: 'center', behavior: 'smooth' });
      } else {
        error.textContent = e.message || 'パスワードを変更できませんでした。入力内容を確認してください。';
      }
    } finally {
      submitting = false;
      if (submitButton.isConnected) {
        submitButton.disabled = false;
        submitButton.textContent = '変更して続行';
      }
    }
  });

  // 初期パスワードの間は true を返して bootAdminApp を止める。
  // 以前は「後で続行」でスキップでき、またここで false を返していたため
  // オーバーレイ表示中も背後の管理画面が起動したままで、ガイドに書かれた
  // 「初期パスワードのままでは管理画面は利用できません」が実装と食い違って
  // いた(GUIDE.md L32 の記述と不一致)。
  return true;
}

async function bootAdminApp() {
  if (await requirePasswordChange()) return;
  startAdminIdleLock();
  initSettingsCategories();
  await Promise.all([
    refreshHealthStatus(),
    loadOverview()
  ]);
  setupClickableTiles();
  refreshNavBadges();
  if (window.__navBadgeTimer) clearInterval(window.__navBadgeTimer);
  window.__navBadgeTimer = setInterval(() => {
    if (document.visibilityState !== 'hidden') refreshNavBadges();
  }, 30000);
  startOverviewLiveUpdates();
  startViewAutoRefresh();
  startMigrateFloatMonitor();
}

function startAdminIdleLock() {
  if (!sessionToken) return;
  const reset = () => {
    if (adminIdleTimer) clearTimeout(adminIdleTimer);
    adminIdleTimer = setTimeout(async () => {
      try {
        const res = await apiFetch('/admin/logout', { method: 'POST' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      }
      catch (e) { console.error('管理者の自動ログアウトに失敗しました:', e); }
      sessionToken = null;
      try {
        sessionStorage.removeItem(SESSION_KEY);
        sessionStorage.removeItem('admin_token');
      } catch (e) { }
      clearAdminBackgroundTasks();
      showLoginScreen();
      showToast('無操作のため管理画面をロックしました。再度ログインしてください。');
    }, ADMIN_IDLE_LOCK_MS);
  };
  if (!window.__adminIdleLockBound) {
    ['pointerdown', 'keydown', 'input', 'change', 'touchstart'].forEach(type =>
      document.addEventListener(type, () => {
        if (sessionToken) reset();
      }, { passive: true })
    );
    window.__adminIdleLockBound = true;
  }
  reset();
}

function bindAnalyticsDiagnosticsDisclosure() {
  const details = document.getElementById('analytics-diagnostics-details');
  if (!details || details.dataset.analyticsDisclosureBound === 'true') return;
  details.addEventListener('toggle', async () => {
    if (!details.open || analyticsDiagnosticsLoaded || analyticsDiagnosticsLoading) return;
    analyticsDiagnosticsLoading = true;
    try {
      analyticsDiagnosticsLoaded = await loadAnalyticsSummary();
    } finally {
      analyticsDiagnosticsLoading = false;
    }
  });
  details.dataset.analyticsDisclosureBound = 'true';
}

async function initAdmin() {
  bindAnalyticsDiagnosticsDisclosure();
  initAdminTextSize();
  hardenPasswordInputs();
  bindAdminInputWidthNormalization();
  bindPasswordChangeFieldErrors();
  // 動的に生成するパスワード設定フォームは、DOMへ追加した直後に
  // hardenPasswordInputs(overlay) を呼び出す。document.body 全体を監視して
  // すべてのパスワード欄を再走査する MutationObserver は不要。
  initLoginKeypad();
  bindPasswordTouchKeypad(document.getElementById('admin-password-card'));
  if (await checkInitialPasswordSetupRequired()) {
    await showInitialPasswordSetup();
    return;
  }
  const valid = await verifyExistingSession();
  if (valid) {
    hideLoginScreen();
    await bootAdminApp();
  } else {
    sessionToken = null;
    try {
      sessionStorage.removeItem(SESSION_KEY);
      sessionStorage.removeItem('admin_token');
    } catch (e) { }
    showLoginScreen();
  }
}
document.addEventListener('DOMContentLoaded', initAdmin);

/* ============================================================
   接続状況・ヘルスチェック
   ============================================================ */
function setTopbarStatus(state, text) {
  const dot = document.getElementById('topbar-conn-dot');
  const label = document.getElementById('topbar-conn-text');
  dot.className = 'topbar-status-dot' + (state ? ' is-' + state : '');
  label.textContent = text;
}

async function refreshHealthStatus() {
  // 非表示タブでは定期通信を増やさない。復帰時に最新状態を再取得する。
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  if (healthStatusRefreshInFlight) {
    // SSE通知が取得中に届いた場合は捨てず、完了後に1回だけ追いかける。
    healthStatusRefreshQueued = true;
    return;
  }
  healthStatusRefreshInFlight = true;
  try {
    const body = await apiJson('/api/health-status');
    const warnings = body.warnings || [];
    renderHealthBanners(warnings, body.healthy);
    updateHealthTiles(warnings);
    const hasDanger = warnings.some(w => w.level === 'danger');
    const arduinoDisconnected = warnings.some(w => w.code === 'arduino_disconnected');
    const hasWarn = warnings.some(w => w.level === 'warning');
    if (hasDanger) setTopbarStatus('danger', '要対応の項目があります');
    else if (arduinoDisconnected) setTopbarStatus('warn', '施錠装置が未接続です');
    else if (hasWarn) setTopbarStatus('warn', '確認事項があります');
    else setTopbarStatus('ok', '正常に稼働中');
  } catch (e) {
    console.error('システム状態の取得に失敗しました:', e);
    const wrap = document.getElementById('health-banners');
    wrap.innerHTML = `<div class="banner banner-danger"><svg class="banner-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg><div><div class="banner-title">システム状態を確認できません</div>サーバーとの接続を確認してください。</div></div>`;
    updateHealthTilesUnavailable();
    setTopbarStatus('danger', 'サーバーに接続できません');
  } finally {
    lastHealthStatusRefreshAt = Date.now();
    healthStatusRefreshInFlight = false;
    if (healthStatusRefreshQueued) {
      healthStatusRefreshQueued = false;
      if (sessionToken && document.visibilityState !== 'hidden') {
        Promise.resolve().then(refreshHealthStatus);
      }
    }
  }
}

function renderHealthBanners(warnings, healthy) {
  const wrap = document.getElementById('health-banners');
  const visibleWarnings = warnings;
  if (!visibleWarnings.length) {
    if (healthy === false) {
      wrap.innerHTML = `<div class="banner banner-warn"><svg class="banner-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg><div><div class="banner-title">周辺機器の確認が必要です</div>扉・鍵の状態を確認してください。延滞・故障などの貸出状況は、下のカードから確認できます。</div></div>`;
      return;
    }
    wrap.innerHTML = `<div class="banner banner-ok"><svg class="banner-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M20 6 9 17l-5-5"/></svg><div><div class="banner-title">システム機能は正常です</div>延滞・故障などの貸出状況は、下のカードから確認してください。</div></div>`;
    return;
  }
  wrap.innerHTML = visibleWarnings.map(w => {
    const cls = w.level === 'danger' ? 'banner-danger' : (w.level === 'warning' ? 'banner-warn' : '');
    const style = w.level === 'info' ? 'background:var(--surface-sunken);border-color:var(--border);color:var(--text-sub);' : '';
    const icon = w.level === 'info'
      ? '<circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>'
      : '<path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>';
    const view = healthCodeToView(w.code);
    const gotoAttr = view ? ` data-goto="${view}" role="button" tabindex="0"` : '';
    const action = view
      ? '<div class="text-dim health-banner-action">詳細を確認 <svg class="lucide lucide-arrow-right" aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14" /><path d="m12 5 7 7-7 7" /></svg></div>'
      : '';
    return `<div class="banner ${cls}${view ? ' clickable' : ''}" style="${style}"${gotoAttr}><svg class="banner-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">${icon}</svg><div>${escHtml(w.message)}${action}</div></div>`;
  }).join('');
}

/* 警告コード → 遷移先ビュー */
const HEALTH_VIEW_MAP = {
  default_admin_password: 'settings',
  gas_configuration: 'gas',
  time_unsynchronized: 'settings',
  camera_unavailable: 'settings',
  sync_blocked_empty: 'settings',
  sync_failing: 'settings',
  backup_stale: 'gas',
  arduino_disconnected: 'arduino',
  door_unlock_failed: 'arduino',
  notifications_disabled: 'settings',
  notifications_need_sync: 'settings'
};
function healthCodeToView(code) {
  return HEALTH_VIEW_MAP[code] || null;
}

/* ============================================================
   クリックで対象ビューへ遷移（data-goto 属性の委譲）
   ============================================================ */
document.addEventListener('click', (e) => {
  const el = e.target && e.target.closest ? e.target.closest('[data-goto]') : null;
  if (!el) return;
  const view = el.getAttribute('data-goto');
  if (view) showView(view);
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const t = e.target;
  if (!t || !t.closest) return;
  const el = t.closest('[data-goto]');
  if (!el) return;
  e.preventDefault();
  const view = el.getAttribute('data-goto');
  if (view) showView(view);
});

/* 概要・統計タイルにクリック遷移を設定 */
function setupClickableTiles() {
  const map = {
    'stat-arduino': 'arduino',
    'stat-loaned': 'loans',
    'stat-overdue-loans': 'loans',
    'stat-failures': 'failures',
    'stats-today-loans': 'loans',
    'stats-week-loans': 'loans',
    'stats-month-loans': 'loans',
  };
  Object.keys(map).forEach((id) => {
    const inner = document.getElementById(id);
    if (!inner) return;
    const tile = inner.closest('.tile');
    if (tile && !tile.getAttribute('data-goto')) {
      tile.setAttribute('data-goto', map[id]);
      tile.classList.add('clickable');
      tile.setAttribute('role', 'button');
      tile.setAttribute('tabindex', '0');
    }
  });
}

function updateHealthTiles(warnings) {
  const serverOk = true; // health-statusが取得できた時点でサーバーは応答している
  document.getElementById('stat-server').textContent = serverOk ? '稼働中' : '停止中';
  document.getElementById('stat-server').style.color = serverOk ? 'var(--ok-strong)' : 'var(--danger-strong)';
  document.getElementById('stat-server-sub').textContent = serverOk ? '応答しています' : '応答がありません';
  document.getElementById('tile-server-icon').style.background = serverOk ? 'var(--ok-dim)' : 'var(--danger-dim)';
  document.getElementById('tile-server-icon').style.color = serverOk ? 'var(--ok-strong)' : 'var(--danger-strong)';

  const arduinoWarn = warnings.find(w => w.code === 'arduino_disconnected');
  const doorUnlockFailure = warnings.find(w => w.code === 'door_unlock_failed');
  const arduinoOk = !arduinoWarn && !doorUnlockFailure;
  const arduinoLabel = arduinoWarn ? '未接続' : doorUnlockFailure ? '要確認' : '接続済み';
  const arduinoDetail = arduinoWarn
    ? '扉の自動解錠は行われません'
    : doorUnlockFailure
      ? '扉の開放を確認できていません'
      : '扉の自動解錠が有効です';
  document.getElementById('stat-arduino').textContent = arduinoLabel;
  document.getElementById('stat-arduino').style.color = arduinoOk ? 'var(--ok-strong)' : 'var(--warn-strong)';
  document.getElementById('stat-arduino-sub').textContent = arduinoDetail;
  document.getElementById('tile-arduino-icon').style.background = arduinoOk ? 'var(--ok-dim)' : 'var(--warn-dim)';
  document.getElementById('tile-arduino-icon').style.color = arduinoOk ? 'var(--ok-strong)' : 'var(--warn-strong)';
}

function updateHealthTilesUnavailable() {
  const neutral = 'var(--text-dim)';
  document.getElementById('stat-server').textContent = '確認不可';
  document.getElementById('stat-server').style.color = neutral;
  document.getElementById('stat-server-sub').textContent = '状態を取得できません';
  document.getElementById('tile-server-icon').style.background = 'var(--surface-sunken)';
  document.getElementById('tile-server-icon').style.color = neutral;
  document.getElementById('stat-arduino').textContent = '確認不可';
  document.getElementById('stat-arduino').style.color = neutral;
  document.getElementById('stat-arduino-sub').textContent = '状態を取得できません';
  document.getElementById('tile-arduino-icon').style.background = 'var(--surface-sunken)';
  document.getElementById('tile-arduino-icon').style.color = neutral;
}

/* ============================================================
   概要画面
   ============================================================ */
let _overviewLoading = false; // 二重取得防止（SSEイベントと定期更新が同時に走っても一度に1本だけ）
function _setOverviewUpdating(on) {
  const btn = document.getElementById('overview-refresh-btn');
  if (on) setBtnLoading(btn);
  else resetBtn(btn);
}
function _setBtnUpdating(btnId, on) {
  const btn = document.getElementById(btnId);
  if (on) setBtnLoading(btn);
  else resetBtn(btn);
}
function _setOverviewSkeletons() {
  ['stat-loaned', 'stat-overdue-loans', 'stat-total-devices', 'stat-failures', 'stat-next-device'].forEach(id => {
    const el = document.getElementById(id);
    if (el && (el.textContent === '--' || el.textContent === '—')) {
      el.innerHTML = '<span class="skeleton">&nbsp;&nbsp;&nbsp;</span>';
    }
  });
}
function renderNextDeviceCandidate(result) {
  const deviceEl = document.getElementById('stat-next-device');
  const noteEl = document.getElementById('stat-next-device-note');
  if (!deviceEl || !noteEl) return;

  if (!result || result.status !== 'fulfilled') {
    deviceEl.textContent = '—';
    noteEl.textContent = '候補を取得できません';
    return;
  }

  const candidate = result.value;
  if (candidate && candidate.success && typeof candidate.deviceId === 'string' && candidate.deviceId) {
    deviceEl.textContent = candidate.deviceId;
    noteEl.textContent = '現時点の候補です。貸出状況で変わります';
    return;
  }

  if (candidate && candidate.success === false && candidate.message === '空き端末がありません') {
    deviceEl.textContent = 'なし';
    noteEl.textContent = '貸出可能な端末はありません';
    return;
  }

  deviceEl.textContent = '—';
  noteEl.textContent = '候補を取得できません';
}
async function loadOverview() {
  if (_overviewLoading) return;
  _overviewLoading = true;
  _setOverviewUpdating(true);
  _setOverviewSkeletons();
  try {
    const [loansResult, failuresResult, devicesResult, nextDeviceResult] = await Promise.allSettled([
      gasAction('getLoans'),
      gasAction('getFailures'),
      apiJson('/api/devices'),
      gasAction('getAvailableDevice')
    ]);
    renderNextDeviceCandidate(nextDeviceResult);
    const loans = loansResult.status === 'fulfilled' && Array.isArray(loansResult.value && loansResult.value.loans)
      ? loansResult.value.loans : null;
    const failures = failuresResult.status === 'fulfilled' && Array.isArray(failuresResult.value && failuresResult.value.failures)
      ? failuresResult.value.failures.filter(f => !f.resolvedAt && !f.resolved_at) : null;
    const allDeviceIds = devicesResult.status === 'fulfilled' && Array.isArray(devicesResult.value && devicesResult.value.devices)
      ? devicesResult.value.devices : null;
    const unavailable = [];
    if (!loans) unavailable.push('貸出情報');
    if (!failures) unavailable.push('故障情報');
    if (!allDeviceIds) unavailable.push('端末情報');

    const updEl = document.getElementById('overview-updated');
    if (updEl) updEl.textContent = '最終確認: ' + fmtDateTime(new Date().toISOString());

    document.getElementById('stat-loaned').textContent = loans ? loans.length : '—';
    document.getElementById('stat-total-devices').textContent = allDeviceIds ? allDeviceIds.length : '—';
    document.getElementById('stat-failures').textContent = failures ? failures.length : '—';
    const overdueCount = loans ? loans.filter(l => l.overdue).length : null;
    const overdueEl = document.getElementById('stat-overdue-loans');
    if (overdueEl) {
      overdueEl.textContent = overdueCount === null ? '—' : overdueCount;
      overdueEl.style.color = overdueCount > 0 ? 'var(--overdue-solid)' : '';
    }
    renderOverviewActionItems(loans, failures, allDeviceIds);

    const statusEl = document.getElementById('overview-data-status');
    if (unavailable.length) {
      statusEl.style.display = 'flex';
      statusEl.innerHTML = `<div><div class="banner-title">概要データを取得できません</div>${escHtml(unavailable.join('・'))}の取得に失敗したため、端末別の状態は表示していません。</div><button class="btn btn-ghost btn-sm" data-csp-action="load-overview">再試行</button>`;
      document.getElementById('overview-device-grid').innerHTML = `<div class="empty-state" style="grid-column:1/-1;"><span class="empty-state-text">一部のデータを取得できないため、端末別の状態を表示できません。</span></div>`;
      return;
    }
    statusEl.style.display = 'none';
    statusEl.textContent = '';

    const failedIds = new Set(failures.map(f => f.deviceId || f.device_id));
    const loanByDevice = {};
    loans.forEach(l => { loanByDevice[l.deviceId] = l; });

    const grid = document.getElementById('overview-device-grid');
    if (!allDeviceIds.length) {
      grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1;"><span class="empty-state-text">登録された端末はありません</span></div>`;
      return;
    }
    grid.innerHTML = allDeviceIds.map(id => {
      const failed = failedIds.has(id);
      const loan = loanByDevice[id];
      let cls = 'door-tile--closed', label = '貸出可能', sub = '', mark = '';
      if (failed) { cls = 'door-tile--broken'; label = '故障中'; }
      else if (loan) {
        cls = 'door-tile--loaned' + (loan.overdue ? ' door-tile--overdue' : '');
        label = '貸出中';
        // 管理画面（管理者認証済み）では運用上、氏名を確認できるようにする。
        // 認証なしで見える画面（キオスクTOP・ボード）には氏名を出さない。
        sub = escHtml(loan.name || '');
        if (loan.overdue) mark = '<span class="door-tile-overdue-mark">延滞</span>';
      }
      const stateColor = failed ? 'var(--danger-strong)' : (loan ? 'var(--inuse-strong)' : 'var(--ok-strong)');
      return `<div class="door-tile ${cls}">
        ${mark}
        <div class="door-tile-id">${escHtml(id)}</div>
        <div class="door-tile-state" style="color:${stateColor}">${label}</div>
        ${sub ? `<div class="door-tile-sub">${sub}</div>` : ''}
      </div>`;
    }).join('');
  } catch (e) {
    console.error('概要情報の取得に失敗しました:', e);
    renderNextDeviceCandidate(null);
    renderOverviewActionItems(null, null, null);
    document.getElementById('stat-loaned').textContent = '—';
    document.getElementById('stat-total-devices').textContent = '—';
    document.getElementById('stat-failures').textContent = '—';
    document.getElementById('stat-overdue-loans').textContent = '—';
    document.getElementById('stat-overdue-loans').style.color = 'var(--text-dim)';
    const statusEl = document.getElementById('overview-data-status');
    statusEl.style.display = 'flex';
    statusEl.innerHTML = `<div><div class="banner-title">概要データを取得できません</div>再試行するか、サーバーとの接続を確認してください。</div><button class="btn btn-ghost btn-sm" data-csp-action="load-overview">再試行</button>`;
    document.getElementById('overview-device-grid').innerHTML = `<div class="empty-state" style="grid-column:1/-1;"><span class="empty-state-text">データを取得できないため、端末別の状態を表示できません。</span></div>`;
  } finally {
    _overviewLoading = false;
    _setOverviewUpdating(false);
  }
}

function renderOverviewActionItems(loans, failures, devices) {
  const wrap = document.getElementById('overview-action-items');
  if (!wrap) return;
  const actions = [];
  if (loans) {
    const overdue = loans.filter(loan => loan.overdue).length;
    const prepared = loans.filter(loan => loan.isPrepared).length;
    // 本人確認まで進んだのに返却が確定していない＝返却手続きが途中で
    // 終わった可能性が高い。放置すると「貸出中のまま」になるため必ず知らせる。
    const returnPending = loans.filter(loan => loan.returnVerifiedAt && !loan.isPrepared).length;
    if (overdue) actions.push({ view: 'loans', level: 'danger', title: '延滞中の貸出', detail: `${overdue}件の貸出が返却期限を過ぎています。` });
    if (returnPending) actions.push({ view: 'loans', level: 'danger', title: '返却が記録されていない可能性', detail: `${returnPending}件が本人確認まで進んだまま返却未確定です。端末の所在を確認し、必要なら強制返却してください。` });
    if (prepared) actions.push({ view: 'loans', level: 'warn', title: '記録未確定の貸出', detail: `${prepared}件の貸出処理を確認してください。` });
  }
  if (failures) {
    const activeFailures = failures.filter(failure => !(failure.resolvedAt || failure.resolved_at)).length;
    if (activeFailures) actions.push({ view: 'failures', level: 'warn', title: '故障端末', detail: `${activeFailures}台が故障中として登録されています。` });
  }

  const allDataAvailable = Array.isArray(loans) && Array.isArray(failures) && Array.isArray(devices);
  if (!actions.length && allDataAvailable) {
    wrap.innerHTML = '<div class="overview-action-empty"><span class="overview-action-dot" aria-hidden="true"></span>貸出・故障に要対応の項目はありません</div>';
    return;
  }
  if (!actions.length) {
    wrap.innerHTML = '<div class="overview-action-empty is-unavailable">要対応項目を確認できません。接続状況とデータ取得の警告を確認してください。</div>';
    return;
  }
  wrap.innerHTML = actions.map(action => `
    <button type="button" class="overview-action-card is-${action.level}" data-goto="${action.view}">
      <span class="overview-action-copy">
        <strong>${escHtml(action.title)}</strong>
        <span>${escHtml(action.detail)}</span>
      </span>
      <span class="overview-action-link">確認する <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14" /><path d="m12 5 7 7-7 7" /></svg></span>
    </button>`).join('');
}

function startOverviewLiveUpdates() {
  // SSEが使えればイベントで即時反映し、接続中は安全確認用の低頻度pollにする。
  // 切断・未対応時は従来どおり短い間隔でヘルス状態を確認する。
  try {
    if (overviewSSE) overviewSSE.close();
    overviewSSEConnected = false;
    overviewSSE = new EventSource(ARDUINO_SERVER + '/arduino/stream');
    overviewSSE.onopen = () => { overviewSSEConnected = true; };
    overviewSSE.onmessage = (e) => {
      if (document.visibilityState !== 'hidden') {
        if (document.getElementById('view-overview').classList.contains('active')) loadOverview();
        if (document.getElementById('view-arduino').classList.contains('active')) fetchAllDoorStatus();
      }

      // Arduinoの接続・切断・再接続、保存先変更はイベントを受けた時点で反映。
      try {
        const data = JSON.parse(e.data);
        if (data && (data.type === 'arduino_status' || data.type === 'door_health_status')) {
          refreshHealthStatus();
        } else if (data && data.type === 'storage_status') {
          pollStorageStatus();
        }
      } catch (error) {
        console.warn('管理画面のSSEイベントを解析できません:', error);
      }
    };
    overviewSSE.onerror = () => { overviewSSEConnected = false; };
  } catch (e) {
    overviewSSEConnected = false;
    overviewSSE = null;
  }

  if (overviewPollTimer) clearInterval(overviewPollTimer);
  overviewPollTimer = setInterval(() => {
    if (document.visibilityState === 'hidden') return;
    // SSE接続中は30秒に1回だけ整合性確認。切断時は6秒でfallback。
    if (!overviewSSEConnected || Date.now() - lastHealthStatusRefreshAt >= HEALTH_SSE_SAFETY_POLL_MS) {
      refreshHealthStatus();
    }
    if (!document.getElementById('view-overview').classList.contains('active')) return;
    loadOverview().catch((e) => console.error('概要の定期更新に失敗しました:', e));
  }, 6000);
}

/* ============================================================
   表示中のビューを自動更新（リアルタイム反映）
   overview は上記の SSE + 定期ポーリングで更新されるため対象外。
   settings(編集中の入力が消えないように)・docs(静的)・
   arduino(SSE・扉の自動更新で対応)も対象外。
   ============================================================ */
const VIEW_AUTO_REFRESH_IDS = ['loans', 'recordings', 'failures', 'blacklist', 'users', 'stats', 'gas', 'audit'];
// リアルタイム反映のため6秒ごとに自動更新する。各ビューのデータは
// ローカルDB（LOCAL_READ_ACTIONS）由来のため、GASへの転送負荷は増えない。
const VIEW_AUTO_REFRESH_INTERVAL = 6000;
// 直近の操作からこの時間だけは自動更新をスキップして編集中の内容を守る
const VIEW_REFRESH_IDLE_MS = 5000;
let viewRefreshTimer = null;
let _viewLastActionAt = {};

function isAdminImeComposing() {
  return !!window.__adminImeComposing;
}

function isImeCompositionEvent(event) {
  return !!(event && (event.isComposing || event.keyCode === 229 || isAdminImeComposing()));
}

function isViewTextFieldFocused(view) {
  const active = document.activeElement;
  if (!active) return false;
  if (active.isContentEditable || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT') return true;
  if (active.tagName !== 'INPUT') return false;
  return !['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit'].includes(active.type);
}

function shouldDeferViewRender(view) {
  return isAdminImeComposing() || isViewTextFieldFocused(view);
}

// ビュー内でユーザーが操作(入力・選択・クリック)したら最終操作時刻を記録。
// 直近 VIEW_REFRESH_IDLE_MS の間に操作があったビューは自動更新をスキップし、
// 編集中や一括選択中の内容を壊さないようにする。
const VIEW_ACTIVITY_EVENTS = ['pointerdown', 'input', 'change', 'keydown', 'click'];

function startViewAutoRefresh() {
  if (viewRefreshTimer) clearInterval(viewRefreshTimer);

  // 各ビューでの操作を監視（イベント委譲で一元管理）
  if (!window.__viewActivityBound) {
    VIEW_ACTIVITY_EVENTS.forEach((type) => {
      document.addEventListener(type, (ev) => {
        const view = ev.target && ev.target.closest ? ev.target.closest('.view') : null;
        if (view && view.id) _viewLastActionAt[view.id.replace('view-', '')] = Date.now();
      });
    });
    document.addEventListener('compositionstart', (event) => {
      window.__adminImeComposing = true;
      const view = event.target && event.target.closest ? event.target.closest('#view-settings') : null;
      if (view && view.classList.contains('active') && settingsDirty) {
        clearTimeout(settingsSaveTimer);
        settingsSaveTimer = null;
        updateSettingsSaveStatus('日本語入力中…', 'pending');
      }
    }, true);
    document.addEventListener('compositionend', (event) => {
      window.__adminImeComposing = false;
      const view = event.target && event.target.closest ? event.target.closest('#view-settings') : null;
      if (view && view.classList.contains('active')) markSettingsDirty();
    }, true);
    window.__viewActivityBound = true;
  }

  viewRefreshTimer = setInterval(() => {
    if (document.visibilityState === 'hidden') return;
    const now = Date.now();
    for (const id of VIEW_AUTO_REFRESH_IDS) {
      const view = document.getElementById('view-' + id);
      if (!view || !view.classList.contains('active')) continue;
      if (shouldDeferViewRender(view)) continue;
      if ((_viewLastActionAt[id] || 0) > now - VIEW_REFRESH_IDLE_MS) continue; // 操作中はスキップ
      const loader = VIEW_LOADERS[id];
      if (!loader) continue;
      loader().catch((e) => console.error('自動更新に失敗しました: ' + id, e));
    }
  }, VIEW_AUTO_REFRESH_INTERVAL);
}

/* ============================================================
   ページ送り（履歴・ブラックリスト・延滞/ペナルティ共通）
   大量データでも縦に伸び続けないよう、1ページ PAGE_SIZE 件ずつ表示する。
   ============================================================ */
const PAGE_SIZE = 25;
const _pageState = {};

function _paginate(key, list, resetPage) {
  if (resetPage) _pageState[key] = 1;
  const totalPages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
  let page = Math.min(Math.max(1, _pageState[key] || 1), totalPages);
  _pageState[key] = page;
  const start = (page - 1) * PAGE_SIZE;
  return { rows: list.slice(start, start + PAGE_SIZE), page, totalPages, start, total: list.length };
}

function _renderPager(key, info, rerender) {
  const el = document.getElementById(key + '-pager');
  if (!el) return;
  el.style.display = 'flex';
  if (info.totalPages <= 1) {
    el.style.visibility = 'hidden';
    el.setAttribute('aria-hidden', 'true');
    el.innerHTML = '';
    return;
  }
  el.style.display = 'flex';
  el.style.visibility = 'visible';
  el.setAttribute('aria-hidden', 'false');
  const from = info.start + 1, to = info.start + info.rows.length;
  el.innerHTML = `
    <span class="pager-info">${info.total} 件中 ${from}–${to} 件を表示</span>
    <span class="pager-controls">
      <button class="btn btn-ghost btn-sm" data-pg="prev" ${info.page <= 1 ? 'disabled' : ''}>前へ</button>
      <span class="pager-page">${info.page} / ${info.totalPages}</span>
      <button class="btn btn-ghost btn-sm" data-pg="next" ${info.page >= info.totalPages ? 'disabled' : ''}>次へ</button>
    </span>`;
  el.querySelector('[data-pg="prev"]').onclick = () => { _pageState[key] = info.page - 1; rerender(); };
  el.querySelector('[data-pg="next"]').onclick = () => { _pageState[key] = info.page + 1; rerender(); };
}

/* ============================================================
   貸出・履歴
   ============================================================ */
let _activeLoansCache = [];
let _historyCache = [];

async function loadLoansData(forceRefresh) {
  try {
    const [loansRes, historyRes] = await Promise.all([
      gasAction('getLoans'),
      gasAction('getHistory')
    ]);
    if (shouldDeferViewRender(document.getElementById('view-loans'))) return;
    _activeLoansCache = (loansRes && loansRes.loans) || [];
    // バグ修正: 供給元(server.js / GAS)はどちらも「新しい順」で履歴を返すため、
    // ここで再度 reverse() すると古い順に戻り、slice(0,300) が最古300件だけを
    // 掴んで最新の記録が画面に表示されなくなっていた。反転せず新しい順のまま持つ。
    _historyCache = ((historyRes && historyRes.history) || []).slice();
    document.getElementById('loans-stat-active').textContent = _activeLoansCache.length;
    document.getElementById('loans-stat-history').textContent = _historyCache.length;
    document.getElementById('loans-cache-time').textContent = '最終更新: ' + fmtDateTime(new Date().toISOString());
    _syncStudentFilterOptions('active-grade-filter', 'active-class-filter', _activeLoansCache);
    _syncStudentFilterOptions('history-grade-filter', 'history-class-filter', _historyCache);
    restoreFilterState('active');
    restoreFilterState('history');
    // 学年の復元後に学級の候補を絞り直す（別学年の学級が残らないように）。
    _syncStudentFilterOptions('active-grade-filter', 'active-class-filter', _activeLoansCache);
    _syncStudentFilterOptions('history-grade-filter', 'history-class-filter', _historyCache);
    applyActiveFilter();
    applyHistoryFilter();
    _updateLoansBadges();
  } catch (e) {
    showToast('貸出データの取得に失敗しました: ' + e.message, 'error');
  }
}

function _updateLoansBadges() {
  const overdueCount = _activeLoansCache.filter(l => l.overdue).length;
  const preparedCount = _activeLoansCache.filter(l => l.isPrepared).length;
  _setNavBadge('badge-overdue', overdueCount);
  _setNavBadge('badge-prepared', preparedCount);
}

function _elapsedTimeLabel(checkoutTime) {
  const d = new Date(checkoutTime);
  if (isNaN(d.getTime())) return '—';
  const mins = Math.max(0, Math.floor((Date.now() - d.getTime()) / 60000));
  if (mins < 60) return `${mins}分経過`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}時間経過`;
  return `${Math.floor(hrs / 24)}日経過`;
}

function _formatClassName(className) {
  const value = String(className || '');
  const suffix = /^\d+$/.test(value) ? '組' : (/^[A-Za-z]+$/.test(value) ? '級' : '組');
  return value + suffix;
}

function _studentRecordLabel(record) {
  const parts = [];
  if (record.grade) parts.push(record.grade);
  if (record.className) parts.push(_formatClassName(record.className));
  if (record.attendanceNumber) parts.push(`${record.attendanceNumber}番`);
  return parts.join(' ・ ') || '—';
}

function _filterElementValue(id) {
  const element = document.getElementById(id);
  return element ? String(element.value || '') : '';
}

function _uniqueFilterValues(records, key) {
  const values = new Set();
  records.forEach(record => {
    const value = String((record && record[key]) || '').trim();
    if (value) values.add(value);
  });
  return Array.from(values).sort((a, b) => a.localeCompare(b, 'ja', { numeric: true }));
}

function _fillFilterSelect(element, values, placeholder, labelFn) {
  if (!element) return;
  const current = element.value || '';
  element.innerHTML = `<option value="">${escHtml(placeholder)}</option>` + values.map(value =>
    `<option value="${escHtml(value)}">${escHtml(labelFn ? labelFn(value) : value)}</option>`).join('');
  element.value = values.includes(current) ? current : '';
}

// 学年を選ぶと学級の候補をその学年に絞り込む。学年をまたいだ同名者の
// 取り違えを減らすため、検索条件は常に学年・学級・日付の組み合わせで使える。
function _syncStudentFilterOptions(gradeId, classId, records) {
  const gradeEl = document.getElementById(gradeId);
  const classEl = document.getElementById(classId);
  if (!gradeEl || !classEl) return;
  _fillFilterSelect(gradeEl, _uniqueFilterValues(records, 'grade'), 'すべての学年');
  const grade = gradeEl.value || '';
  const scoped = grade ? records.filter(record => String(record.grade || '') === grade) : records;
  _fillFilterSelect(classEl, _uniqueFilterValues(scoped, 'className'), 'すべての学級', _formatClassName);
}

function _localDateOf(timestamp) {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '';
  return _localDateValue(date);
}

function _matchesDateRange(timestamp, from, to) {
  const day = _localDateOf(timestamp);
  if (!day) return !from && !to;
  return (!from || day >= from) && (!to || day <= to);
}

function _matchesExactDate(timestamp, date) {
  return !date || _localDateOf(timestamp) === date;
}

function _validateFilterDateRange(from, to, errorId, inputIds) {
  const invalid = !!(from && to && from > to);
  const errorEl = document.getElementById(errorId);
  if (errorEl) {
    errorEl.hidden = !invalid;
    errorEl.textContent = invalid ? '開始日は終了日以前の日付を指定してください。' : '';
  }
  inputIds.forEach(id => {
    const input = document.getElementById(id);
    const visibleInput = input && input._flatpickr && input._flatpickr.altInput
      ? input._flatpickr.altInput : input;
    if (!visibleInput) return;
    if (invalid) visibleInput.setAttribute('aria-invalid', 'true');
    else visibleInput.removeAttribute('aria-invalid');
  });
  return invalid;
}

function _resetFilterFields(ids) {
  ids.forEach(id => {
    const element = document.getElementById(id);
    if (!element) return;
    if (element._flatpickr) element._flatpickr.clear(false);
    else element.value = '';
  });
  if (typeof window !== 'undefined' && typeof window.syncAdminFilterDateRange === 'function') {
    ids.forEach(id => window.syncAdminFilterDateRange(id));
  }
}

function _setFilterPanelExpanded(toggle, panel, expanded) {
  if (!toggle || !panel) {
    console.error('Filter panel control is missing:', toggle && toggle.id, panel && panel.id);
    return;
  }
  toggle.setAttribute('aria-expanded', String(expanded));
  panel.hidden = !expanded;
}

function toggleFilterPanel(toggle) {
  const panelId = toggle.getAttribute('aria-controls');
  const panel = panelId ? document.getElementById(panelId) : null;
  _setFilterPanelExpanded(toggle, panel, toggle.getAttribute('aria-expanded') !== 'true');
}

function _syncFilterToolbarUi(clearButtonId, toggleId, panelId, filterIds, advancedFilterIds) {
  const hasValue = id => _filterElementValue(id).trim() !== '';
  const hasActiveFilter = filterIds.some(hasValue);
  const hasAdvancedFilter = advancedFilterIds.some(hasValue);
  const clearButton = document.getElementById(clearButtonId);
  const toggle = document.getElementById(toggleId);
  const panel = document.getElementById(panelId);
  const advancedState = document.getElementById(`${toggleId}-state`);

  if (clearButton) clearButton.hidden = !hasActiveFilter;
  if (advancedState) advancedState.textContent = hasAdvancedFilter ? '適用中' : '';
  if (toggle && !toggle.dataset.filterStateInitialized) {
    _setFilterPanelExpanded(toggle, panel, hasAdvancedFilter);
    toggle.dataset.filterStateInitialized = 'true';
  }
}

function applyActiveFilter() {
  saveFilterState('active');
  _syncFilterToolbarUi(
    'active-filter-clear',
    'active-filter-toggle',
    'active-filter-panel',
    ['active-search', 'active-status-filter', 'active-grade-filter', 'active-class-filter', 'active-date-from', 'active-date-to'],
    ['active-grade-filter', 'active-class-filter']
  );
  const q = (document.getElementById('active-search').value || '').trim().toLowerCase();
  const body = document.getElementById('active-table-body');
  const activeStatus = (document.getElementById('active-status-filter') || {}).value || '';
  const grade = _filterElementValue('active-grade-filter');
  const className = _filterElementValue('active-class-filter');
  const from = _filterElementValue('active-date-from');
  const to = _filterElementValue('active-date-to');
  const invalidDateRange = _validateFilterDateRange(from, to, 'active-date-range-error', [
    'active-date-from', 'active-date-to'
  ]);
  const list = invalidDateRange ? [] : _activeLoansCache.filter(l => {
    if (activeStatus === 'overdue' && !l.overdue) return false;
    if (activeStatus === 'normal' && l.overdue) return false;
    if (grade && String(l.grade || '') !== grade) return false;
    if (className && String(l.className || '') !== className) return false;
    if (!_matchesDateRange(l.checkoutTime, from, to)) return false;
    if (!q) return true;
    return [l.deviceId, l.name, l.email, l.grade, l.className, l.attendanceNumber]
      .some(v => (v || '').toLowerCase().includes(q));
  });
  document.getElementById('active-filter-count').textContent = invalidDateRange
    ? '期間指定を確認してください' : `${list.length} / ${_activeLoansCache.length} 件`;
  document.getElementById('active-empty').style.display = list.length ? 'none' : 'flex';
  document.getElementById('active-empty-text').textContent = invalidDateRange
    ? '開始日は終了日以前の日付を指定してください'
    : _activeLoansCache.length ? '条件に一致する貸出がありません' : '現在貸出中の端末はありません';

  body.innerHTML = list.map(l => `
    <tr>
      <td class="mono">${escHtml(l.deviceId)}</td>
      <td><div class="student-cell"><span class="student-cell-name student-cell-name--loan"><span class="student-cell-name-text">${escHtml(l.name)}</span>${l.overdue ? '<span class="chip chip-overdue">延滞</span>' : ''}${l.isPrepared ? '<span class="chip chip-warn">貸出処理中・記録未確定</span>' : ''}${l.returnVerifiedAt && !l.isPrepared ? '<span class="chip chip-warn">返却手続き中・記録未確定</span>' : ''}</span></div></td>
      <td class="text-sub">${escHtml(_studentRecordLabel(l))}</td>
      <td class="text-sub">${escHtml(l.email || 'メール未登録')}</td>
      <td>${fmtDateTime(l.checkoutTime)}</td>
      <td class="text-sub">${_elapsedTimeLabel(l.checkoutTime)}</td>
      <td style="text-align:right">
        <button class="btn btn-danger btn-sm" data-csp-action="force-return-loan" data-loan-id="${escHtml(l.id)}">強制返却</button>
        ${l.isPrepared && l.unlockAuthorized ? `<button class="btn btn-primary btn-sm" data-csp-action="complete-prepared-checkout" data-loan-id="${escHtml(l.id)}">貸出記録を確定</button>` : ''}
      </td>
    </tr>`).join('');
}

function onActiveGradeChange() {
  _syncStudentFilterOptions('active-grade-filter', 'active-class-filter', _activeLoansCache);
  applyActiveFilter();
}

function clearActiveFilters() {
  _resetFilterFields([
    'active-search', 'active-status-filter', 'active-grade-filter',
    'active-class-filter', 'active-date-from', 'active-date-to'
  ]);
  _syncStudentFilterOptions('active-grade-filter', 'active-class-filter', _activeLoansCache);
  _setFilterPanelExpanded(
    document.getElementById('active-filter-toggle'),
    document.getElementById('active-filter-panel'),
    false
  );
  applyActiveFilter();
}

function onHistoryGradeChange() {
  _syncStudentFilterOptions('history-grade-filter', 'history-class-filter', _historyCache);
  applyHistoryFilter(true);
}

function clearHistoryFilters() {
  _resetFilterFields([
    'history-search', 'history-status-filter', 'history-grade-filter',
    'history-class-filter', 'history-date-field-filter', 'history-date-from', 'history-date-to'
  ]);
  _syncStudentFilterOptions('history-grade-filter', 'history-class-filter', _historyCache);
  _setFilterPanelExpanded(
    document.getElementById('history-filter-toggle'),
    document.getElementById('history-filter-panel'),
    false
  );
  applyHistoryFilter(true);
}

function _historyStatusChip(status) {
  if (status === '延滞返却') return `<span class="chip chip-warn"><span class="chip-dot"></span>延滞返却</span>`;
  if (status === '返却済') return `<span class="chip chip-ok"><span class="chip-dot"></span>返却済</span>`;
  return `<span class="chip chip-inuse"><span class="chip-dot"></span>貸出中</span>`;
}

function applyHistoryFilter(resetPage) {
  saveFilterState('history');
  _syncFilterToolbarUi(
    'history-filter-clear',
    'history-filter-toggle',
    'history-filter-panel',
    ['history-search', 'history-status-filter', 'history-grade-filter', 'history-class-filter', 'history-date-field-filter', 'history-date-from', 'history-date-to'],
    ['history-grade-filter', 'history-class-filter']
  );
  const q = (document.getElementById('history-search').value || '').trim().toLowerCase();
  const statusFilter = document.getElementById('history-status-filter').value;
  const grade = _filterElementValue('history-grade-filter');
  const className = _filterElementValue('history-class-filter');
  const dateField = _filterElementValue('history-date-field-filter') === 'return' ? 'returnTime' : 'checkoutTime';
  const from = _filterElementValue('history-date-from');
  const to = _filterElementValue('history-date-to');
  const invalidDateRange = _validateFilterDateRange(from, to, 'history-date-range-error', [
    'history-date-from', 'history-date-to'
  ]);
  const body = document.getElementById('history-table-body');
  const list = invalidDateRange ? [] : _historyCache.filter(h => {
    if (statusFilter && h.status !== statusFilter) return false;
    if (grade && String(h.grade || '') !== grade) return false;
    if (className && String(h.className || '') !== className) return false;
    if (!_matchesDateRange(h[dateField], from, to)) return false;
    if (!q) return true;
    return [h.deviceId, h.name, h.email, h.grade, h.className, h.attendanceNumber]
      .some(v => (v || '').toLowerCase().includes(q));
  });
  const pg = _paginate('history', list, resetPage);
  document.getElementById('history-filter-count').textContent = invalidDateRange
    ? '期間指定を確認してください' : `${list.length} / ${_historyCache.length} 件`;
  const historyEmpty = document.getElementById('history-empty');
  historyEmpty.style.display = list.length ? 'none' : 'flex';
  const historyEmptyText = historyEmpty.querySelector('.empty-state-text');
  if (historyEmptyText) {
    historyEmptyText.textContent = invalidDateRange
      ? '開始日は終了日以前の日付を指定してください'
      : _historyCache.length ? '条件に一致する履歴がありません' : '履歴がありません';
  }
  _renderPager('history', pg, () => applyHistoryFilter());

  body.innerHTML = pg.rows.map(h => `
    <tr>
      <td class="mono">${escHtml(h.deviceId)}</td>
      <td><div class="student-cell"><span class="student-cell-name">${escHtml(h.name)}</span><span class="student-cell-email">${escHtml(h.email || 'メール未登録')}</span></div></td>
      <td class="text-sub">${escHtml(_studentRecordLabel(h))}</td>
      <td>${_historyStatusChip(h.status)}</td>
      <td class="text-sub">${fmtDateTime(h.checkoutTime)}</td>
      <td class="text-sub">${h.returnTime ? fmtDateTime(h.returnTime) : '—'}</td>
      <td>
        <div class="table-actions">
          <button class="icon-btn" data-csp-action="edit-history" data-history-id="${escHtml(h.id)}" aria-label="履歴を編集" title="編集"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg></button>
          <button class="icon-btn" style="color:var(--danger-strong);" data-csp-action="delete-history" data-history-id="${escHtml(h.id)}" aria-label="履歴を削除" title="削除">${ADMIN_TRASH_ICON}</button>
        </div>
      </td>
    </tr>`).join('');
}

async function forceReturnLoan(id, deviceId, name, btn) {
  const ok = await showConfirm('強制返却の確認', `${deviceId}（${name}）を記録上で返却済みにします。実物が棚に戻っていない場合、貸出状況と記録が食い違います。まず実物の所在を確認してください。`, { okLabel: '次へ' });
  if (!ok) return;
  const verified = await showConfirm('最終確認', '端末の実物が戻っている、または管理責任者が所在を確認した場合に限り実行してください。', { okLabel: '強制返却を実行' });
  if (!verified) return;
  setBtnLoading(btn);
  try {
    await gasAction('forceReturnLoan', { id });
    await postAudit('強制返却', `${deviceId} (${name})`);
    showToast('強制返却しました');
    await loadLoansData(true);
    loadOverview();
  } catch (e) {
    showToast('強制返却に失敗しました: ' + e.message, 'error');
  } finally {
    resetBtn(btn);
  }
}

function forceReturnLoanById(id, btn) {
  const loan = _activeLoansCache.find(x => x.id === id);
  if (loan) return forceReturnLoan(loan.id, loan.deviceId, loan.name || '', btn);
}

async function completePreparedCheckoutById(id, btn) {
  const loan = _activeLoansCache.find(item => item.id === id && item.isPrepared && item.unlockAuthorized);
  if (!loan) return;
  const confirmed = await showConfirm(
    '未確定の貸出を復旧',
    `${loan.deviceId} は解錠を試みた後、貸出記録が未確定です。実物が生徒へ渡っていることを確認してから貸出記録を確定してください。`,
    { okLabel: '実物を確認して確定する' }
  );
  if (!confirmed) return;
  setBtnLoading(btn);
  try {
    await gasAction('checkoutCommit', { loanId: loan.id, adminRecovery: true });
    await postAudit('貸出復旧', `${loan.deviceId} (${loan.name})`);
    showToast('貸出記録を確定しました');
    await loadLoansData(true);
    loadOverview();
  } catch (e) {
    showToast('貸出記録の復旧に失敗しました: ' + e.message, 'error');
  } finally {
    resetBtn(btn);
  }
}

async function deleteHistoryEntry(id, btn) {
  const ok = await showConfirm('履歴を削除', 'この履歴を削除します。この操作は取り消せません。', { okLabel: '削除する' });
  if (!ok) return;
  setBtnLoading(btn);
  try {
    await gasAction('deleteHistoryEntry', { id });
    await postAudit('履歴削除', id);
    showToast('履歴を削除しました');
    await loadLoansData(true);
  } catch (e) {
    showToast('削除に失敗しました: ' + e.message, 'error');
  } finally {
    resetBtn(btn);
  }
}

function openEditHistory(h) {
  document.getElementById('eh-id').value = h.id;
  document.getElementById('eh-name').value = h.name || '';
  document.getElementById('eh-grade').value = h.grade || '';
  document.getElementById('eh-class-name').value = h.className || '';
  document.getElementById('eh-attendance-number').value = h.attendanceNumber || '';
  document.getElementById('eh-email').value = h.email || '';
  document.getElementById('eh-device').value = h.deviceId || '';
  document.getElementById('eh-status').value = h.status || '貸出中';
  openDialog('edit-history-overlay');
}

function openEditHistoryById(id) {
  const h = _historyCache.find(x => x.id === id);
  if (h) openEditHistory(h);
}

async function submitEditHistory(btn) {
  const id = document.getElementById('eh-id').value;
  setBtnLoading(btn);
  try {
    await gasAction('editHistoryEntry', {
      id,
      name: document.getElementById('eh-name').value.trim(),
      grade: document.getElementById('eh-grade').value.trim(),
      className: document.getElementById('eh-class-name').value.trim(),
      attendanceNumber: document.getElementById('eh-attendance-number').value.trim(),
      email: document.getElementById('eh-email').value.trim(),
      deviceId: document.getElementById('eh-device').value.trim(),
      status: document.getElementById('eh-status').value
    });
    await postAudit('履歴編集', id);
    showToast('履歴を更新しました');
    closeDialog('edit-history-overlay');
    await loadLoansData(true);
  } catch (e) {
    showToast('更新に失敗しました: ' + e.message, 'error');
  } finally {
    resetBtn(btn);
  }
}

async function confirmClearData(target) {
  const label = target === 'active' ? '貸出中データ' : '全履歴';
  const ok = await showConfirm(`${label}を削除`, `${label}をすべて削除します。この操作は取り消せません。\n※ 貸出中の記録が1件でもあると削除できません。`, { okLabel: target === 'history' ? '次へ' : '削除する' });
  if (!ok) return;
  if (target === 'history') {
    const finalOk = await showConfirm(
      '全履歴削除の最終確認',
      '実行前にサーバーがDBの安全バックアップを作成します。バックアップ作成に失敗した場合は削除されません。それでも全履歴を削除しますか？',
      { okLabel: 'バックアップ後に削除', danger: true }
    );
    if (!finalOk) return;
  }
  try {
    await gasAction('clearData', { target });
    await postAudit('データ初期化', `${label} をクリア`);
    showToast(`${label}を削除しました`);
    loadLoansData(true);
    loadOverview();
  } catch (e) {
    showToast('削除に失敗しました: ' + e.message, 'error');
  }
}

/* ============================================================
   故障端末管理
   ============================================================ */
let _failuresCache = [];

async function loadFailures() {
  try {
    const [failRes, devicesRes] = await Promise.all([
      gasAction('getFailures'),
      apiJson('/api/devices').catch(error => {
        showToast('端末一覧の取得に失敗しました: ' + error.message, 'error');
        return { devices: [] };
      })
    ]);
    if (shouldDeferViewRender(document.getElementById('view-failures'))) return;
    _failuresCache = (failRes && failRes.failures) || [];
    restoreFilterState('failures');

    const select = document.getElementById('fail-input-device');
    const devices = (devicesRes && devicesRes.devices) || [];
    select.innerHTML = devices.map(id => `<option value="${escHtml(id)}">${escHtml(id)}</option>`).join('');

    applyFailuresFilter();
    updateFailuresBadge();
  } catch (e) {
    showToast('故障情報の取得に失敗しました: ' + e.message, 'error');
  }
}

function _setNavBadge(id, count) {
  const badge = document.getElementById(id);
  if (!badge) return;
  if (count > 0) { badge.style.display = 'block'; badge.textContent = count > 99 ? '99+' : count; }
  else { badge.style.display = 'none'; }
}

function updateFailuresBadge() {
  const activeCount = _failuresCache.filter(f => !(f.resolvedAt || f.resolved_at)).length;
  _setNavBadge('badge-failures', activeCount);
}

// 要対応件数のバッジ（故障端末・ブラックリスト・延滞/ペナルティ）をまとめて更新する。
// どのビューを開いていても、サイドバーでは常に最新の件数が見えるようにする。
function updateNavBadges() {
  _setNavBadge('badge-blacklist', _blacklistCache.length);
  _setNavBadge('badge-users', _usersCache.filter(_isRestrictedNow).length);
}

async function refreshNavBadges() {
  try {
    const [bl, us, fl, ln] = await Promise.all([
      gasAction('getBlacklist').catch(() => null),
      gasAction('getUsers').catch(() => null),
      gasAction('getFailures').catch(() => null),
      gasAction('getLoans').catch(() => null)
    ]);
    if (bl && bl.blacklist) _blacklistCache = bl.blacklist;
    if (us && us.users) _usersCache = us.users;
    if (fl && fl.failures) _failuresCache = fl.failures;
    if (ln && ln.loans) {
      // キャッシュがある場合はバッジのみ更新（画面描画は伴わない）
      const loans = ln.loans;
      _setNavBadge('badge-overdue', loans.filter(l => l.overdue).length);
      _setNavBadge('badge-prepared', loans.filter(l => l.isPrepared).length);
    }
    updateFailuresBadge();
    updateNavBadges();
    if (typeof refreshRemoteSettingsBadge === 'function') refreshRemoteSettingsBadge();
  } catch (e) { /* バッジは補助表示のため失敗しても無視 */ }
}

function applyFailuresFilter() {
  saveFilterState('failures');
  const q = (document.getElementById('fail-search').value || '').trim().toLowerCase();
  const statusFilter = document.getElementById('fail-status-filter').value;
  const body = document.getElementById('fail-table-body');
  const list = _failuresCache.filter(f => {
    const resolved = !!(f.resolvedAt || f.resolved_at);
    if (statusFilter === 'active' && resolved) return false;
    if (statusFilter === 'resolved' && !resolved) return false;
    if (!q) return true;
    return [f.deviceId, f.name, f.email].some(v => (v || '').toLowerCase().includes(q));
  });
  document.getElementById('fail-filter-count').textContent = `${list.length} / ${_failuresCache.length} 件`;
  document.getElementById('fail-empty').style.display = list.length ? 'none' : 'flex';
  document.getElementById('fail-empty-text').textContent = _failuresCache.length ? '条件に一致する故障記録がありません' : '現在故障中の端末はありません';

  body.innerHTML = list.map(f => {
    const resolved = !!(f.resolvedAt || f.resolved_at);
    return `<tr>
      <td class="mono">${escHtml(f.deviceId)}</td>
      <td>${resolved ? '<span class="chip chip-ok"><span class="chip-dot"></span>修理済</span>' : '<span class="chip chip-danger"><span class="chip-dot"></span>故障中</span>'}</td>
      <td>${escHtml(f.name || '—')}</td>
      <td class="text-sub">${escHtml(f.email || '—')}</td>
      <td class="text-sub">${fmtDateTime(f.reportedAt || f.reported_at)}</td>
      <td class="text-sub">${resolved ? fmtDateTime(f.resolvedAt || f.resolved_at) : '—'}</td>
      <td style="text-align:right">
        ${resolved ? '' : `<button class="btn btn-primary btn-sm" data-csp-action="resolve-failure" data-device-id="${escHtml(f.deviceId)}">修理完了</button>`}
      </td>
    </tr>`;
  }).join('');
}

async function addFailureManual(btn) {
  const deviceId = document.getElementById('fail-input-device').value;
  if (!deviceId) { showToast('対象端末を選択してください', 'error'); return; }
  const ok = await showConfirm('故障として登録', `${deviceId} を故障中として登録します。登録後も現在の貸出記録は残り、端末は返却されるまで貸出中のままです。`, { okLabel: '故障を登録する' });
  if (!ok) return;
  setBtnLoading(btn);
  try {
    await gasAction('addFailure', { deviceId, name: '管理者', email: 'admin' });
    // バグ修正: 旧実装では故障の新規登録だけ監査ログに記録されず、
    // 解除だけ記録される不整合があった。登録時も必ず記録する。
    await postAudit('故障登録', `${deviceId} を故障として登録`);
    showToast(`${deviceId} を故障として登録しました`);
    await loadFailures();
    loadOverview();
  } catch (e) {
    showToast('登録に失敗しました: ' + e.message, 'error');
  } finally {
    resetBtn(btn);
  }
}

async function resolveFailure(deviceId, btn) {
  const ok = await showConfirm('修理完了にする', `${deviceId} を修理完了として、貸出可能な状態に戻します。`, { okLabel: '修理完了にする', danger: false });
  if (!ok) return;
  setBtnLoading(btn);
  try {
    await gasAction('resolveFailure', { deviceId });
    await postAudit('故障解除', `${deviceId} の故障状態を解除`);
    showToast(`${deviceId} を修理完了にしました`);
    await loadFailures();
    loadOverview();
  } catch (e) {
    showToast('処理に失敗しました: ' + e.message, 'error');
  } finally {
    resetBtn(btn);
  }
}

/* ============================================================
   ブラックリスト管理
   ============================================================ */
let _blacklistCache = [];

async function loadBlacklist() {
  try {
    const res = await gasAction('getBlacklist');
    if (shouldDeferViewRender(document.getElementById('view-blacklist'))) return;
    _blacklistCache = (res && res.blacklist) || [];
    restoreFilterState('blacklist');
    renderBlacklist();
  } catch (e) {
    showToast('ブラックリストの取得に失敗しました: ' + e.message, 'error');
  }
}

function renderBlacklist(resetPage) {
  saveFilterState('blacklist');
  const body = document.getElementById('bl-table-body');
  const q = ((document.getElementById('bl-search') || {}).value || '').trim().toLowerCase();
  const kind = (document.getElementById('bl-status-filter') || {}).value || '';
  const list = _blacklistCache.filter(b => {
    if (kind === 'permanent' && b.expiry !== 'PERMANENT') return false;
    if (kind === 'limited' && b.expiry === 'PERMANENT') return false;
    if (!q) return true;
    return [b.name, b.email, b.reason].some(v => (v || '').toLowerCase().includes(q));
  });
  const pg = _paginate('bl', list, resetPage);
  const cnt = document.getElementById('bl-filter-count');
  if (cnt) cnt.textContent = `${list.length} / ${_blacklistCache.length} 件`;
  document.getElementById('bl-empty').style.display = list.length ? 'none' : 'flex';
  const emptyText = document.getElementById('bl-empty-text');
  if (emptyText) emptyText.textContent = _blacklistCache.length ? '条件に一致する利用者がいません' : '現在ブラックリストに登録された利用者はいません';
  _renderPager('bl', pg, () => renderBlacklist());
  updateNavBadges();
  body.innerHTML = pg.rows.map(b => `
    <tr>
      <td>${escHtml(b.name)}</td>
      <td class="text-sub">${escHtml(b.email)}</td>
      <td class="text-sub">${escHtml(b.reason || '—')}</td>
      <td class="text-sub">${fmtDate(b.createdAt)}</td>
      <td class="text-sub">${b.expiry === 'PERMANENT' ? '<span class="chip chip-danger"><span class="chip-dot"></span>永久</span>' : (b.expiry ? fmtDate(b.expiry) : '—')}</td>
      <td style="text-align:right"><button class="btn btn-ghost btn-sm" data-csp-action="remove-blacklist" data-row-id="${escHtml(b.rowId)}">解除</button></td>
    </tr>`).join('');
}

async function addBlacklist(btn) {
  const email = document.getElementById('bl-input-email').value.trim();
  const name = document.getElementById('bl-input-name').value.trim();
  const reason = document.getElementById('bl-input-reason').value.trim();
  if (!email || !name) { showToast('メールアドレスと氏名を入力してください', 'error'); return; }
  const ok = await showConfirm('ブラックリストに登録', `${name}（${email}）を貸出制限対象として登録します。`, { okLabel: '登録する' });
  if (!ok) return;
  setBtnLoading(btn);
  try {
    await gasAction('addBlacklist', { email, name, reason });
    await postAudit('BL追加', `${name} (${email})`, reason);
    showToast('ブラックリストに登録しました');
    document.getElementById('bl-input-email').value = '';
    document.getElementById('bl-input-name').value = '';
    document.getElementById('bl-input-reason').value = '';
    await loadBlacklist();
  } catch (e) {
    showToast('登録に失敗しました: ' + e.message, 'error');
  } finally {
    resetBtn(btn);
  }
}

async function removeBlacklist(rowId, btn) {
  const record = _blacklistCache.find(item => String(item.rowId) === String(rowId));
  if (!record) return;
  const ok = await showConfirm('ブラックリストを解除', `${record.name}（${record.email || 'メールアドレス未登録'}）の貸出制限を解除します。`, { okLabel: '解除する', danger: false });
  if (!ok) return;
  setBtnLoading(btn);
  try {
    await gasAction('removeBlacklist', { rowId: record.rowId });
    await postAudit('BL削除', `${record.name} (${record.email})`);
    showToast('解除しました');
    await loadBlacklist();
  } catch (e) {
    showToast('解除に失敗しました: ' + e.message, 'error');
  } finally {
    resetBtn(btn);
  }
}

function removeBlacklistById(rowId, btn) {
  removeBlacklist(rowId, btn);
}

/* ============================================================
   延滞・ペナルティ（ユーザー管理）
   ============================================================ */
let _usersCache = [];

async function loadUsers() {
  try {
    const res = await gasAction('getUsers');
    if (shouldDeferViewRender(document.getElementById('view-users'))) return;
    _usersCache = (res && res.users) || [];
    restoreFilterState('users');
    renderUsers();
  } catch (e) {
    showToast('利用者データの取得に失敗しました: ' + e.message, 'error');
  }
}

function _isRestrictedNow(u) {
  if (!u.restrictedUntil) return false;
  const t = new Date(u.restrictedUntil).getTime();
  return !isNaN(t) && t > Date.now();
}

function renderUsers(resetPage) {
  saveFilterState('users');
  const body = document.getElementById('users-table-body');
  const q = ((document.getElementById('users-search') || {}).value || '').trim().toLowerCase();
  const kind = (document.getElementById('users-status-filter') || {}).value || '';
  const list = _usersCache.filter(u => {
    if (kind === 'overdue' && !(u.overdueCount > 0)) return false;
    if (kind === 'penalty' && !(u.penaltyCount > 0)) return false;
    if (kind === 'restricted' && !_isRestrictedNow(u)) return false;
    if (!q) return true;
    return [u.name, u.email].some(v => (v || '').toLowerCase().includes(q));
  });
  const pg = _paginate('users', list, resetPage);
  const cnt = document.getElementById('users-filter-count');
  if (cnt) cnt.textContent = `${list.length} / ${_usersCache.length} 件`;
  document.getElementById('users-empty').style.display = list.length ? 'none' : 'flex';
  const emptyText = document.getElementById('users-empty-text');
  if (emptyText) emptyText.textContent = _usersCache.length ? '条件に一致する記録がありません' : '記録がありません';
  _renderPager('users', pg, () => renderUsers());
  updateNavBadges();
  body.innerHTML = pg.rows.map(u => `
    <tr>
      <td>${escHtml(u.name)}</td>
      <td class="text-sub">${escHtml(u.email)}</td>
      <td>${u.overdueCount > 0 ? `<span class="chip chip-warn"><span class="chip-dot"></span>${u.overdueCount}回</span>` : '0回'}</td>
      <td>${u.penaltyCount > 0 ? `<span class="chip chip-danger"><span class="chip-dot"></span>${u.penaltyCount}回</span>` : '0回'}</td>
      <td class="text-sub">${u.restrictedUntil ? fmtDate(u.restrictedUntil) : '—'}</td>
      <td>
        <div class="table-actions">
          <button class="icon-btn" data-csp-action="edit-user" data-row-id="${escHtml(u.rowId)}" aria-label="利用者記録を編集" title="編集"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg></button>
          <button class="icon-btn" style="color:var(--danger-strong);" data-csp-action="delete-user" data-row-id="${escHtml(u.rowId)}" aria-label="利用者記録を削除" title="削除">${ADMIN_TRASH_ICON}</button>
        </div>
      </td>
    </tr>`).join('');
}

/* ============================================================
   生徒本人宛メール送信記録
   ============================================================ */
let _emailVerificationCache = [];
let _emailVerificationTotal = 0;
let _emailVerificationHasMore = false;
let _emailVerificationLoadError = '';

async function loadEmailVerifications(query) {
  const search = document.getElementById('email-verification-search');
  const summary = document.getElementById('email-verification-summary');
  const normalizedQuery = String(query === undefined ? (search && search.value) || '' : query).trim();
  if (summary) summary.textContent = 'GAS・スプレッドシートから記録を取得しています…';
  try {
    const res = await apiJson('/api/gas', {
      method: 'POST',
      body: JSON.stringify({ action: 'getEmailVerifications', query: normalizedQuery, limit: 200 })
    });
    if (shouldDeferViewRender(document.getElementById('view-email-verifications'))) return;
    if (!res || res.success !== true || !Array.isArray(res.records) ||
        !Number.isSafeInteger(res.total) || res.total < 0) {
      throw new Error(res && res.message || 'メール確認記録の応答形式が正しくありません');
    }
    _emailVerificationCache = res.records;
    _emailVerificationTotal = res.total;
    _emailVerificationHasMore = !!res.hasMore;
    _emailVerificationLoadError = '';
    renderEmailVerifications(true);
    if (summary) {
      const scope = normalizedQuery ? `「${normalizedQuery}」の検索結果` : '最新の記録';
      summary.textContent = `${scope}: ${res.total}件中${res.records.length}件を表示${res.hasMore ? '（新しい順・最大200件）' : ''}`;
    }
  } catch (e) {
    _emailVerificationCache = [];
    _emailVerificationTotal = 0;
    _emailVerificationHasMore = false;
    _emailVerificationLoadError = e.message;
    renderEmailVerifications(true);
    if (summary) summary.textContent = '記録を取得できませんでした';
    showToast('メール確認記録の取得に失敗しました: ' + e.message, 'error');
  }
}

function searchEmailVerifications(event) {
  if (event) event.preventDefault();
  return loadEmailVerifications();
}

function renderEmailVerifications(resetPage) {
  const body = document.getElementById('email-verification-table-body');
  const empty = document.getElementById('email-verification-empty');
  const emptyText = document.getElementById('email-verification-empty-text');
  if (!body || !empty) return;
  const kind = (document.getElementById('email-verification-status') || {}).value || '';
  const records = _emailVerificationCache.filter(record => {
    if (kind === 'success') return record.result === '送信成功';
    if (kind === 'failure') return record.result === '送信失敗';
    return true;
  });
  const pg = _paginate('email-verifications', records, resetPage);
  const count = document.getElementById('email-verification-count');
  if (count) count.textContent = `${records.length}件表示 / ${_emailVerificationTotal}件`;
  empty.style.display = records.length ? 'none' : 'flex';
  if (emptyText) {
    emptyText.textContent = _emailVerificationLoadError
      ? `記録を取得できませんでした: ${_emailVerificationLoadError}`
      : _emailVerificationTotal > 0
        ? '条件に一致する送信記録がありません'
        : '確認メールの記録がありません。送信確認が有効な場合に記録されます。';
  }
  body.innerHTML = pg.rows.map(record => {
    const succeeded = record.result === '送信成功';
    const timestamp = record.recordedAt && !isNaN(new Date(record.recordedAt).getTime())
      ? fmtDateTime(record.recordedAt)
      : '日時不明';
    return `
      <tr>
        <td>${escHtml(timestamp)}</td>
        <td>${escHtml(record.kind || '—')}</td>
        <td>${escHtml(record.name || '—')}</td>
        <td class="text-sub">${escHtml(record.email || '—')}</td>
        <td><span class="chip ${succeeded ? 'chip-ok' : 'chip-danger'}"><span class="chip-dot"></span>${escHtml(record.result || '不明')}</span></td>
        <td>${escHtml(record.judgment || '—')}</td>
        <td class="text-sub">${escHtml(record.reason || '—')}</td>
      </tr>`;
  }).join('');
  _renderPager('email-verifications', pg, () => renderEmailVerifications());
}

function openEditUser(u) {
  document.getElementById('eu-rowid').value = u.rowId;
  document.getElementById('eu-name').value = u.name || '';
  document.getElementById('eu-email').value = u.email || '';
  document.getElementById('eu-overdue').value = u.overdueCount || 0;
  document.getElementById('eu-penalty').value = u.penaltyCount || 0;
  document.getElementById('eu-restricted').value = u.restrictedUntil ? u.restrictedUntil.slice(0, 10) : '';
  openDialog('edit-user-overlay');
}

function openEditUserById(rowId) {
  const u = _usersCache.find(x => String(x.rowId) === String(rowId));
  if (u) openEditUser(u);
}

function deleteUserRecordById(rowId, btn) {
  const u = _usersCache.find(x => String(x.rowId) === String(rowId));
  deleteUserRecord(rowId, (u && u.name) || '', btn);
}

async function submitEditUser(btn) {
  const rowId = document.getElementById('eu-rowid').value;
  const name = document.getElementById('eu-name').value;
  const email = document.getElementById('eu-email').value;
  setBtnLoading(btn);
  try {
    await gasAction('updateUser', {
      rowId,
      overdueCount: Number(document.getElementById('eu-overdue').value) || 0,
      penaltyCount: Number(document.getElementById('eu-penalty').value) || 0,
      restrictedUntil: document.getElementById('eu-restricted').value || ''
    });
    await postAudit('延滞情報編集', `${name} (${email})`);
    showToast('更新しました');
    closeDialog('edit-user-overlay');
    await loadUsers();
  } catch (e) {
    showToast('更新に失敗しました: ' + e.message, 'error');
  } finally {
    resetBtn(btn);
  }
}

async function deleteUserRecord(rowId, name, btn) {
  const ok = await showConfirm('記録を削除', `${name} の延滞・ペナルティ記録を削除します。`, { okLabel: '削除する' });
  if (!ok) return;
  setBtnLoading(btn);
  try {
    await gasAction('deleteUser', { rowId });
    await postAudit('延滞情報削除', name);
    showToast('削除しました');
    await loadUsers();
  } catch (e) {
    showToast('削除に失敗しました: ' + e.message, 'error');
  } finally {
    resetBtn(btn);
  }
}

/* ============================================================
   録画データ管理
   ============================================================ */
let _recordingsCache = [];

async function loadRecordings() {
  try {
    const [recRes, storageRes] = await Promise.all([
      apiJson('/recordings'),
      apiJson('/recordings/storage-status').catch(() => null)
    ]);
    if (shouldDeferViewRender(document.getElementById('view-recordings'))) return;
    _recordingsCache = (recRes && recRes.recordings) || [];
    _syncStudentFilterOptions('rec-grade-filter', 'rec-class-filter', _recordingFilterRecords());
    restoreFilterState('recordings');
    _syncStudentFilterOptions('rec-grade-filter', 'rec-class-filter', _recordingFilterRecords());
    applyRecordingFilter();
    if (storageRes) renderStorageStatus(storageRes);
    startStoragePoll(); // 共通監視の最新状態を録画画面にも即時反映
  } catch (e) {
    showToast('録画データの取得に失敗しました: ' + e.message, 'error');
  }
}

// どの管理画面タブにいても保存先の表示（内部/外部ストレージ・移行待ち件数）が
// 常に最新・一致した状態になるよう、storage-status系のAPIを取得したら
// 存在する全ての表示箇所へまとめて反映する。タブごとに個別取得すると
// 「開いた時点のスナップショットのまま古くなる」「タブ間で表示がずれる」
// 問題が起きるため、この関数を唯一の反映ロジックとする。
function applyStorageStatusEverywhere(s) {
  if (!s) return;
  // 録画データタブ
  if (document.getElementById('storage-status-body')) renderStorageStatus(s);
  // バックアップタブ
  const backupLabel = document.getElementById('backup-storage-label');
  if (backupLabel) {
    const loc = s.location || (s.externalStorage ? '外部ストレージ（USB / SD）' : '内部ストレージ');
    backupLabel.textContent = `バックアップの保存先: ${loc}`;
  }
  const backupPending = document.getElementById('backup-storage-pending');
  if (backupPending) backupPending.innerHTML = pendingMigrationHtml(s);
}

// 管理画面の「USB/SDを再確認」ボタン。サーバー側の保存先再検出
// (refreshStorageTarget) を実行させ、その結果を全表示箇所へ即時反映する。
// 通常は30秒ごとの自動検出とudevイベントで済むため、主に「差し込んだのに
// 反映されない」「抜いたのに表示が変わらない」時に使う導線。
async function rescanStorage(btn) {
  if (btn) setBtnLoading(btn);
  try {
    const s = await apiJson('/storage/rescan', { method: 'POST' });
    applyStorageStatusEverywhere(s);
    if (s && typeof s.migration === 'object') renderMigrationProgress(s.migration);
    // 直後のポーリングで同じ切替を二重報告しないよう、通知状態を同期させる
    _lastStorageExternal = s ? !!s.externalStorage : _lastStorageExternal;
    showToast(
      s && s.externalStorage
        ? 'USB / SD を再確認しました。外部ストレージに保存しています'
        : 'USB / SD を検出できませんでした。内部ストレージに保存しています'
    );
  } catch (e) {
    showToast('ストレージの再確認に失敗しました: ' + e.message, 'error');
  } finally {
    if (btn) resetBtn(btn);
  }
}

function renderStorageStatus(s) {
  const el = document.getElementById('storage-status-body');
  if (!s || typeof s.freeBytes !== 'number') { el.textContent = '保存容量の情報を取得できませんでした'; return; }
  const usedPct = s.totalBytes ? Math.round(((s.totalBytes - s.freeBytes) / s.totalBytes) * 100) : null;
  const chip = s.externalStorage
    ? `<span class="chip" style="background:var(--ok-dim);color:var(--ok-strong);border:1px solid var(--ok-border);">外部USB / SD</span>`
    : `<span class="chip chip-neutral">内部ストレージ</span>`;
  const analytics = s.analytics || {};
  const analyticsPolicy = analytics.localOnly
    ? '保守用技術ログは端末内部に最大30日・50MiB保存し、USB/SDには保存しません。'
    : '保守用技術ログの保存先を確認できませんでした。';
  const allocation = s.storageAllocation;
  const allocationText = allocation ? (() => {
    const piece = (label, item) => `${label} ${typeof item.usedBytes === 'number' ? fmtBytes(item.usedBytes) : '不明'} / 目安 ${fmtBytes(item.targetBytes)}`;
    return `<div class="text-dim">容量配分の目安（使用上限ではありません）: ${piece('録画', allocation.recordings)}・${piece('DB/設定バックアップ', allocation.backups)}・安全余裕 ${fmtBytes(allocation.reservedBytes)}・その他 ${fmtBytes(allocation.otherTargetBytes)}</div>`;
  })() : '';
  el.innerHTML = `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">${chip}<span>保存先: ${escHtml(s.location || (s.externalStorage ? '外部ストレージ' : '内部ストレージ'))}</span><span class="text-dim">・</span><span>空き容量: ${fmtBytes(s.freeBytes)}${s.totalBytes ? ` / ${fmtBytes(s.totalBytes)}（使用率 ${usedPct}%）` : ''}</span></div><div class="text-dim" role="status" aria-live="polite">${analyticsPolicy}</div>${allocationText}${pendingMigrationHtml(s)}`;
  renderStorageDetectionHint();
}

// 内部ストレージのままだと、認識されなかった理由が画面から分からないため、
// 「USB を挿したのに反応しない」状態のまま操作が止まってしまいます。
// そこで、却下された理由と、その場で復旧する手段を表示します。
async function renderStorageDetectionHint() {
  const el = document.getElementById('storage-detection-hint');
  if (!el) return;
  let d;
  try {
    d = await apiJson('/storage/diagnostics', { timeoutMs: 15000 });
  } catch (e) {
    el.innerHTML = '';
    return;
  }
  if (!d || d.usingExternal) { el.innerHTML = ''; return; }

  const rows = (d.candidates || []).filter(r => r.isCandidateRoot && r.dirValid);
  if (!rows.length) {
    el.innerHTML = '<div class="field-hint">USB/SD を挿してください。'
      + '挿入すると、サーバーが自動でマウントと保存先マーカーの設置を試みて、'
      + '検出できしだい自動で保存先として採用します（最大10秒ほどかかります）。'
      + 'それでも検出されない場合は、ディスクのファイルシステムを確認してください。</div>';
    return;
  }

  const items = rows.map(r => {
    const reasons = [];
    if (r.markerRequired && !r.markerFound) reasons.push('保存先マーカー(.device-lending-storage)が未設置（書き込み可能なら自動設置されます）');
    if (r.mountPointRequired && r.isMountPoint === false) reasons.push('マウントされていません（リムーバブル媒体なら自動マウントを試みます）');
    if (!r.writable) reasons.push('書き込みできません(読み取り専用)');
    if (!reasons.length) reasons.push('検出条件を満たしています');
    const canMark = r.markerRequired && !r.markerFound && r.writable;
    // パスには引用符や山括弧が含まれ得るため、属性として埋め込む前に必ず
    // エスケープする（エスケープすると属性値はブラウザ側で復元され、
    // JSON 文字列としてそのまま解釈される）。
    const arg = escHtml(JSON.stringify(r.root));
    const btn = canMark
      ? '<button class="btn btn-ghost btn-sm" style="margin-left:8px;"'
        + ' data-csp-action="mark-storage-root" data-root="' + arg + '">このドライブを使用</button>'
      : '';
    return '<li style="margin:4px 0;"><code>' + escHtml(r.root) + '</code> — '
      + escHtml(reasons.join(' / ')) + btn + '</li>';
  }).join('');

  el.innerHTML = '<div class="field-hint" style="margin-top:8px;">'
    + '<strong>外部ストレージが検出されていません</strong>'
    + '<ul style="margin:6px 0 0 0;padding-left:18px;">' + items + '</ul></div>';
}

async function markStorageRoot(btn, root) {
  if (typeof root !== 'string' || !root) { showToast('指定先が不正です', 'error'); return; }
  if (!confirm(`「${root}」をデータの保存先として指定しますか？\nこのドライブに録画とバックアップが保存されます。`)) return;
  setBtnLoading(btn);
  try {
    await apiJson('/storage/mark', { method: 'POST', body: JSON.stringify({ root }), timeoutMs: 30000 });
    showToast('保存先として指定しました');
    applyStorageStatusEverywhere(await apiJson('/recordings/storage-status', { timeoutMs: 20000 }));
  } catch (e) {
    showToast('指定に失敗しました: ' + e.message, 'error');
  } finally {
    resetBtn(btn);
  }
}

// 「内部ストレージに一時保存されたまま、まだ外部USB/SDへ移り切っていない
// データが何件あるか」を見える化する小さな注記。外部ストレージ未使用時や
// 移行待ちが0件のときは何も表示しない(平常時に余計な情報を増やさないため)。
// 通常は30秒以内の監視サイクルで自動的に0件へ戻るため、常時表示され続ける
// 場合はUSBの空き容量・ファイルシステム(FAT32等)を確認するよう案内する。
function pendingMigrationHtml(s) {
  const p = s && s.pendingMigration;
  if (!s.externalStorage || !p || !p.total) return '';
  const parts = [];
  if (p.recordings) parts.push(`録画 ${p.recordings}件`);
  if (p.dbBackups) parts.push(`DBバックアップ ${p.dbBackups}件`);
  if (p.settingsBackups) parts.push(`設定バックアップ ${p.settingsBackups}件`);
  return `<div class="field-hint" style="margin-top:6px;">
    <span class="chip" style="background:var(--warn-dim);color:var(--warn-strong);border:1px solid var(--warn-border);">外部へ移行待ち</span>
    ${escHtml(parts.join('・'))}は内部ストレージにあり、外部USB/SDへの移行待ちです。書き込み中のデータは完了後に自動で再試行します。長時間残る場合はUSBの空き容量をご確認ください。
  </div>`;
}

/* ============================================================
   外部USB/SDへの移行進捗のライブ表示
   ------------------------------------------------------------
   サーバー側の移行処理(_migrateInternalToExternal)と保存先の切替を、
   /recordings/migration-status を2.5秒ごとに一度だけ取得し、録画タブの
   進捗カードと全画面共通の浮遊表示へ同じレスポンスを配信する。画面切替で
   pollerを増やさず、ブラウザが非表示の間は通信を休止して復帰時に再取得する。
   ============================================================ */
let migrateFloatTimer = null;
let migrationStatusPollInFlight = false;
let migrationStatusLastSuccessAt = 0;
let migrationStatusFailureReported = false;
let _lastStorageExternal = null;
let _lastMigrateRunning = null;
const MIGRATION_STATUS_STALE_MS = 10 * 1000;
const MIGRATION_STATUS_POLL_INTERVAL_MS = 3000;

// 録画タブと画面下部の進捗表示は、同じAPIレスポンスを共有する。
// 以前の2秒/3秒の別pollerによる二重取得・二重反映・通知競合を防ぐ。
async function pollMigrationStatus() {
  if (migrationStatusPollInFlight) return;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  migrationStatusPollInFlight = true;
  try {
    const s = await apiJson('/recordings/migration-status', { timeoutMs: 8000 });
    migrationStatusLastSuccessAt = Date.now();
    migrationStatusFailureReported = false;
    applyStorageStatusEverywhere(s);
    renderMigrationProgress(s && s.migration);
    renderMigrateFloatProgress(s);

    // 保存先変更・移行完了通知は一元管理し、二重通知を防ぐ。
    if (s.externalStorage !== _lastStorageExternal) {
      if (_lastStorageExternal !== null) {
        showToast(
          s.externalStorage
            ? '外部USB / SD を検出しました。保存先を外部ストレージに切り替えました'
            : '外部USB / SD が取り外されました。内部ストレージに保存しています',
          s.externalStorage ? 'success' : 'info'
        );
      }
      _lastStorageExternal = s.externalStorage;
    }
    const m = s && s.migration;
    if (m && _lastMigrateRunning === true && m.running === false && m.summary) {
      showToast('外部ストレージへの移行が完了しました: ' + m.summary, m.failed ? 'warn' : 'success');
    }
    _lastMigrateRunning = m ? m.running : null;
  } catch (e) {
    if (!migrationStatusLastSuccessAt || Date.now() - migrationStatusLastSuccessAt >= MIGRATION_STATUS_STALE_MS) {
      renderMigrationProgress(null);
      const floatEl = document.getElementById('migrate-float');
      if (floatEl) floatEl.style.display = 'none';
      if (!migrationStatusFailureReported) {
        console.warn('USB/SDへの移行状況を取得できないため、古い進捗表示を隠しました:', e);
        migrationStatusFailureReported = true;
      }
    }
  } finally {
    migrationStatusPollInFlight = false;
  }
}

// 既存の呼び出し元との互換性を維持し、どちらも同じ共有pollerへ集約。
function pollStorageStatus() { return pollMigrationStatus(); }
function pollMigrateFloat() { return pollMigrationStatus(); }

function startStoragePoll() {
  // 全画面共通pollerが稼働中。録画画面を開いた直後だけ即時更新する。
  return pollMigrationStatus();
}

function stopStoragePoll() {
  // 移行状況は画面下部の共通表示にも必要なため、タブ移動では停止しない。
}

// 移行中の進捗バーを描画する。完了後は短時間だけ要約を表示する。
function renderMigrationProgress(m) {
  const card = document.getElementById('storage-progress-card');
  if (!card) return;
  const total = Number(m && m.total);
  const finishedAge = Date.now() - Number(m && m.finishedAt);
  const fresh = m && total > 0 && (
    m.running === true ||
    (m.running === false && m.summary && finishedAge >= 0 && finishedAge < 4000)
  );
  card.style.visibility = fresh ? 'visible' : 'hidden';
  card.setAttribute('aria-hidden', fresh ? 'false' : 'true');
  if (!fresh) return;

  const title = document.getElementById('storage-progress-title');
  const detail = document.getElementById('storage-progress-detail');
  const current = document.getElementById('storage-progress-current');
  const meta = document.getElementById('storage-progress-meta');
  const done = document.getElementById('storage-progress-done');
  const bar = document.getElementById('storage-progress-bar');

  if (m.running === true) {
    title.textContent = m.phase === 'prep' ? '移行対象を確認中' : '外部ストレージへ移行中';
    detail.textContent = m.phaseLabel || '';
    current.textContent = m.current
      ? (m.currentKind === 'recording' ? `処理中: 録画 ${m.current}` : `処理中: バックアップ ${m.current}`)
      : '';
    current.style.color = '';
    const pct = Math.min(100, Math.round((m.done / total) * 100));
    bar.style.width = pct + '%';
    meta.textContent = `${m.done} / ${total} 件を確認済み`;
    done.textContent = `スキップ ${m.skipped}件${m.failed ? ` ・ 失敗 ${m.failed}件` : ''}`;
  } else {
    title.textContent = m.failed ? '移行は一部失敗しました' : '移行が完了しました';
    detail.textContent = '';
    current.textContent = '';
    bar.style.width = '100%';
    meta.textContent = m.summary || '';
    done.textContent = '';
  }
}

function renderMigrateFloatProgress(s) {
  const floatEl = document.getElementById('migrate-float');
  if (!floatEl) return;
  const m = s && s.migration;
  const total = Number(m && m.total);
  const finishedAge = Date.now() - Number(m && m.finishedAt);
  const justFinished = m && m.running === false && m.summary
    && finishedAge >= 0 && finishedAge < 4000;
  if (!m || !total || !(m.running === true || justFinished)) {
    floatEl.style.display = 'none';
    return;
  }

  floatEl.style.display = '';
  const status = document.getElementById('migrate-float-status');
  status.textContent = m.running
    ? (m.phase === 'prep' ? '確認中' : '移行中')
    : (m.failed ? '一部失敗' : '完了');
  status.className = m.running ? 'chip chip-warn' : (m.failed ? 'chip chip-danger' : 'chip chip-ok');
  document.getElementById('migrate-float-detail').textContent = m.running ? (m.phaseLabel || '') : '';
  document.getElementById('migrate-float-current').textContent = m.running && m.current
    ? `処理中: ${m.currentKind === 'recording' ? '録画 ' : 'バックアップ '}${m.current}`
    : (m.running ? '' : (m.summary || ''));
  const pct = m.running ? Math.min(100, Math.round((m.done / total) * 100)) : 100;
  document.getElementById('migrate-float-bar').style.width = m.running ? pct + '%' : '100%';
  document.getElementById('migrate-float-meta').textContent = m.running ? `${m.done} / ${total} 件を確認済み` : '';
}

function startMigrateFloatMonitor() {
  if (migrateFloatTimer) return;
  pollMigrationStatus();
  migrateFloatTimer = setInterval(pollMigrationStatus, MIGRATION_STATUS_POLL_INTERVAL_MS);
  if (!window.__adminVisibilityRefreshBound) {
    document.addEventListener('visibilitychange', () => {
      if (!sessionToken || document.visibilityState === 'hidden') return;
      refreshHealthStatus();
      pollMigrationStatus();
      const arduinoView = document.getElementById('view-arduino');
      if (arduinoView && arduinoView.classList.contains('active')) fetchAllDoorStatus();
    });
    window.__adminVisibilityRefreshBound = true;
  }
}

function _recordingFilterRecords() {
  return _recordingsCache.map(recording => ({
    grade: recording.meta && recording.meta.grade,
    className: recording.meta && recording.meta.className
  }));
}

function _recordingType(recording) {
  const meta = recording.meta || {};
  if (meta.kind === 'checkout') return { key: 'checkout', label: '貸出' };
  if (meta.kind === 'return') return { key: 'return', label: '返却' };
  const text = `${meta.reason || ''} ${meta.action || ''}`;
  if (/checkout/i.test(text)) return { key: 'checkout', label: '貸出' };
  if (/return/i.test(text)) return { key: 'return', label: '返却' };
  return { key: 'other', label: '記録' };
}

function _recordingTimestamp(recording) {
  const meta = recording.meta || {};
  return meta.timestamp || meta.savedAt || meta.startedAt || recording.createdAt || '';
}

function _recordingStudentLabel(meta) {
  const parts = [];
  if (meta.grade) parts.push(meta.grade);
  if (meta.className) parts.push(_formatClassName(meta.className));
  if (meta.attendanceNumber) parts.push(`${meta.attendanceNumber}番`);
  return parts.join(' ・ ');
}

function onRecGradeChange() {
  _syncStudentFilterOptions('rec-grade-filter', 'rec-class-filter', _recordingFilterRecords());
  applyRecordingFilter(true);
}

function clearRecordingFilters() {
  _resetFilterFields([
    'rec-search', 'rec-grade-filter', 'rec-class-filter',
    'rec-date-from', 'rec-date-to', 'rec-type-filter'
  ]);
  _syncStudentFilterOptions('rec-grade-filter', 'rec-class-filter', _recordingFilterRecords());
  _setFilterPanelExpanded(
    document.getElementById('rec-filter-toggle'),
    document.getElementById('rec-filter-panel'),
    false
  );
  applyRecordingFilter(true);
}

function applyRecordingFilter(resetPage) {
  saveFilterState('recordings');
  const body = document.getElementById('rec-table-body');
  const empty = document.getElementById('rec-empty');
  const count = document.getElementById('rec-filter-count');
  if (!body) return;
  _syncFilterToolbarUi(
    'rec-filter-clear',
    'rec-filter-toggle',
    'rec-filter-panel',
    ['rec-search', 'rec-grade-filter', 'rec-class-filter', 'rec-date-from', 'rec-date-to', 'rec-type-filter'],
    ['rec-grade-filter', 'rec-class-filter', 'rec-type-filter']
  );
  const q = (document.getElementById('rec-search').value || '').trim().toLowerCase();
  const grade = _filterElementValue('rec-grade-filter');
  const className = _filterElementValue('rec-class-filter');
  const from = _filterElementValue('rec-date-from');
  const to = _filterElementValue('rec-date-to');
  const typeFilter = _filterElementValue('rec-type-filter');
  const invalidDateRange = _validateFilterDateRange(from, to, 'rec-date-range-error', [
    'rec-date-from', 'rec-date-to'
  ]);

  const list = invalidDateRange ? [] : _recordingsCache.filter(recording => {
    const meta = recording.meta || {};
    if (typeFilter && _recordingType(recording).key !== typeFilter) return false;
    if (grade && String(meta.grade || '') !== grade) return false;
    if (className && String(meta.className || '') !== className) return false;
    if (!_matchesDateRange(_recordingTimestamp(recording), from, to)) return false;
    if (!q) return true;
    return [meta.name, meta.email, meta.deviceId, meta.grade, meta.className,
      meta.attendanceNumber, recording.sessionId]
      .some(value => String(value || '').toLowerCase().includes(q));
  });

  const pg = _paginate('recordings', list, resetPage);
  if (count) count.textContent = invalidDateRange
    ? '期間指定を確認してください'
    : `${list.length} / ${_recordingsCache.length} 件`;
  if (empty) {
    empty.style.display = list.length ? 'none' : 'flex';
    const emptyText = empty.querySelector('.empty-state-text');
    if (emptyText) {
      emptyText.textContent = invalidDateRange
        ? '開始日は終了日以前の日付を指定してください'
        : _recordingsCache.length
          ? '条件に一致する録画データがありません' : '録画データがありません';
    }
  }
  _renderPager('recordings', pg, () => applyRecordingFilter());

  body.innerHTML = pg.rows.map(recording => {
    const meta = recording.meta || {};
    const type = _recordingType(recording);
    const student = _recordingStudentLabel(meta);
    const size = recording.streams && recording.streams.cam ? recording.streams.cam.size : 0;
    return `<tr>
      <td class="text-sub">${fmtDateTime(_recordingTimestamp(recording))}</td>
      <td><span class="chip ${type.key === 'checkout' ? 'chip-ok' : type.key === 'return' ? 'chip-inuse' : 'chip-neutral'}"><span class="chip-dot" aria-hidden="true"></span>${escHtml(type.label)}</span></td>
      <td><div class="student-cell"><span class="student-cell-name">${escHtml(meta.name || '—')}</span>${student ? `<span class="student-cell-meta">${escHtml(student)}</span>` : ''}<span class="student-cell-email">${escHtml(meta.email || recording.sessionId || '')}</span></div></td>
      <td class="mono">${escHtml(meta.deviceId || '—')}</td>
      <td class="text-sub">${size ? fmtBytes(size) : '—'}</td>
      <td style="text-align:right">
        <button class="btn btn-ghost btn-sm" data-csp-action="play-recording" data-session-id="${escHtml(recording.sessionId)}">再生</button>
        <button class="btn btn-danger btn-sm" data-csp-action="delete-recording" data-session-id="${escHtml(recording.sessionId)}">${ADMIN_TRASH_ICON}削除</button>
      </td>
    </tr>`;
  }).join('');
}

function playRecording(sessionId) {
  // 動画は <video src> で読み込むため、ブラウザの仕様上トークンを
  // Authorizationヘッダーではなくクエリパラメータで渡さざるを得ない。
  // 別タブを開かず、ダッシュボード内のダイアログで再生することで
  // リンクが他所にコピーされるリスクを下げる。
  const url = `${ARDUINO_SERVER}/recording/${encodeURIComponent(sessionId)}?token=${encodeURIComponent(sessionToken || '')}`;
  const video = document.getElementById('video-player-el');
  const status = document.getElementById('video-player-status');

  status.style.display = 'none';
  status.classList.remove('is-error');
  video.style.display = '';
  video.pause();
  video.removeAttribute('src');
  video.load();

  const onError = () => {
    video.style.display = 'none';
    status.textContent = '録画データを再生できませんでした。データが破損しているか、期限切れの可能性があります。';
    status.classList.add('is-error');
    status.style.display = '';
  };
  video.onerror = onError;

  video.src = url;
  openDialog('video-player-overlay');
  video.play().catch(() => { /* 自動再生に失敗しても再生ボタンから再生可能なため無視 */ });
}

function closeVideoPlayer() {
  const video = document.getElementById('video-player-el');
  video.pause();
  video.removeAttribute('src');
  video.onerror = null;
  video.load();
  closeDialog('video-player-overlay');
}

async function deleteRecording(sessionId, btn) {
  const ok = await showConfirm('録画データを削除', 'この録画データを完全に削除します。この操作は取り消せません。', { okLabel: '削除する' });
  if (!ok) return;
  setBtnLoading(btn);
  try {
    await apiJson('/recording', {
      method: 'DELETE',
      body: JSON.stringify({ sessionId, reason: 'admin' })
    });
    showToast('削除しました');
    await loadRecordings();
  } catch (e) {
    showToast('削除に失敗しました: ' + e.message, 'error');
  } finally {
    resetBtn(btn);
  }
}

function showMaintenanceDialog() {
  openDialog('maintenance-overlay');
}

async function submitMaintenance(btn) {
  const days = Number(document.getElementById('maint-days').value) || 30;
  setBtnLoading(btn);
  try {
    const res = await apiJson(`/recordings/old?days=${days}`, { method: 'DELETE' });
    showToast(`${(res && res.deletedCount) || 0} 件の録画データを削除しました`);
    closeDialog('maintenance-overlay');
    await loadRecordings();
  } catch (e) {
    showToast('削除に失敗しました: ' + e.message, 'error');
  } finally {
    resetBtn(btn);
  }
}

/* ============================================================
   扉・鍵の状態（Arduino）
   改善: 旧実装には手動解錠の導線が一切なく、扉が開かない
   緊急時に管理者がその場で対処する手段がなかった。
   サーバー側の /arduino/open は管理者セッションがあれば
   任意のdeviceIdを解錠できる実装だったため、UIを追加する。
   ============================================================ */
let _doorActionsAvailable = false;

async function loadArduinoView() {
  await fetchAllDoorStatus();
  // 実運用では扉の開閉状態を即時に把握したいため、既定で1秒ごとの
  // 自動更新を有効にする（ボタンでいつでも手動更新に戻せる）。
  // 他のタブへ移動すると showView() 側で自動停止する。
  if (!doorPollEnabled) toggleDoorPoll(true);
}

function setDoorConnectionStatus(available, reason = 'offline') {
  _doorActionsAvailable = available;

  const allDoorsButton = document.getElementById('btn-open-all-doors');
  const hasConfiguredDevices = Array.isArray(ALL_DEVICES) && ALL_DEVICES.length > 0;
  if (allDoorsButton) {
    allDoorsButton.disabled = !available || !hasConfiguredDevices;
    allDoorsButton.title = !available
      ? '施錠装置に接続し、扉情報を取得すると利用できます'
      : hasConfiguredDevices
        ? 'すべての扉を1台ずつ順番に解錠します'
        : '端末情報を読み込めないため利用できません';
  }

  const connectionSub = document.getElementById('door-connection-sub');
  const notice = document.getElementById('door-connection-notice');
  const noticeTitle = document.getElementById('door-connection-notice-title');
  const noticeDetail = document.getElementById('door-connection-notice-detail');
  if (available) {
    connectionSub.textContent = 'Arduinoに接続されています';
    notice.hidden = true;
    return;
  }

  const messages = reason === 'error'
    ? {
        subtitle: '接続状態を確認できません',
        title: '扉の状態を確認できません',
        detail: '状態の取得に失敗しました。自動更新で再試行しています。'
      }
    : reason === 'no-doors'
      ? {
          subtitle: '扉情報がありません',
          title: '扉情報を取得できません',
          detail: '接続は確認できましたが、対象の扉が見つかりません。端末設定を確認してください。'
        }
      : {
          subtitle: 'Arduino未接続',
          title: '施錠装置に接続されていません',
          detail: '扉の状態を取得できず、解錠操作は無効です。USB接続とArduinoの電源を確認してください。'
        };
  connectionSub.textContent = messages.subtitle;
  noticeTitle.textContent = messages.title;
  noticeDetail.textContent = messages.detail;
  notice.hidden = false;
}

async function fetchAllDoorStatus() {
  if (document.visibilityState === 'hidden') return;
  const grid = document.getElementById('admin-door-grid');
  try {
    const res = await apiJson('/arduino/status/all');
    const doors = res.doors || {};
    const entries = Object.entries(doors);
    const actionsAvailable = res.connected === true && entries.length > 0;
    const reason = res.connected === true ? 'no-doors' : 'offline';
    setDoorConnectionStatus(actionsAvailable, reason);
    document.getElementById('door-last-update').textContent =
      `${fmtDateTime(new Date().toISOString())}${actionsAvailable ? '' : '（操作不可）'}`;

    if (!entries.length) {
      grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1;"><span class="empty-state-text">端末情報がありません</span></div>`;
      return;
    }
    grid.innerHTML = entries.map(([id, state]) => {
      // state: サーバーからは Arduino の生の文字列 'open' / 'closed' がそのまま
      // 届く（null=未取得/不明）。以前は真偽値(true/false)と比較していたため、
      // 実際には一致せず常に「状態不明」と表示されてしまっていた。
      let cls = 'door-tile--unknown', label = '状態不明';
      if (actionsAvailable && state === 'open') { cls = 'door-tile--open'; label = '開いています'; }
      else if (actionsAvailable && state === 'closed') { cls = 'door-tile--closed'; label = '閉じています'; }
      const unlockButton = actionsAvailable
        ? `<button class="door-tile-unlock-btn" data-csp-action="manual-unlock-door" data-device-id="${escHtml(id)}">手動解錠</button>`
        : '';
      return `<div class="door-tile ${cls}">
        <div class="door-tile-id">${escHtml(id)}</div>
        <div class="door-tile-state">${label}</div>
        ${unlockButton}
      </div>`;
    }).join('');
  } catch (e) {
    setDoorConnectionStatus(false, 'error');
    document.getElementById('door-last-update').textContent = '取得に失敗しました';
    grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1;"><span class="empty-state-text">状態を取得できませんでした</span></div>`;
  }
}

async function manualUnlockDoor(deviceId, btn) {
  if (!_doorActionsAvailable) {
    showToast('施錠装置に接続されていないため解錠できません', 'error');
    return;
  }
  const ok = await showConfirm('手動で解錠', `${deviceId} を今すぐ解錠します。生徒の操作を経ないため、貸出・返却の記録は変わりません。実際に何が起きているか確認したうえで実行してください。`, { okLabel: '解錠する' });
  if (!ok) return;
  if (!_doorActionsAvailable) {
    showToast('施錠装置に接続されていないため解錠できません', 'error');
    return;
  }
  setBtnLoading(btn);
  try {
    await apiJson('/arduino/open', { method: 'POST', body: JSON.stringify({ deviceId }) });
    await postAudit('手動解錠', `${deviceId} を管理画面から手動解錠`);
    showToast(`${deviceId} を解錠しました`);
    setTimeout(fetchAllDoorStatus, 800);
  } catch (e) {
    showToast('解錠に失敗しました: ' + e.message, 'error');
  } finally {
    resetBtn(btn);
    btn.disabled = !_doorActionsAvailable;
  }
}

async function openAllDoors(btn) {
  if (!_doorActionsAvailable) {
    showToast('施錠装置に接続されていないため解錠できません', 'error');
    return;
  }
  if (!Array.isArray(ALL_DEVICES) || !ALL_DEVICES.length) {
    showToast('端末情報が読み込まれていません', 'error');
    return;
  }

  const ok = await showConfirm(
    'すべての扉を解錠',
    `全${ALL_DEVICES.length}台の扉を1つずつ順番に解錠します。電力の関係で一括解錠はできません。処理中は操作をしないでください。`,
    { okLabel: '解錠開始' }
  );
  if (!ok) return;
  if (!_doorActionsAvailable) {
    showToast('施錠装置に接続されていないため解錠できません', 'error');
    return;
  }

  const badge = document.getElementById('door-poll-badge');
  const prevBadgeText = badge.textContent;
  const prevBtnHtml = btn.innerHTML;
  btn.disabled = true;
  badge.textContent = '解錠処理中...';

  let successCount = 0;
  let failCount = 0;

  try {
    for (let i = 0; i < ALL_DEVICES.length; i++) {
      const deviceId = ALL_DEVICES[i];
      badge.textContent = `解錠中... ${i + 1}/${ALL_DEVICES.length}`;
      btn.innerHTML = `解錠中... ${i + 1}/${ALL_DEVICES.length}`;

      try {
        await apiJson('/arduino/open', { method: 'POST', body: JSON.stringify({ deviceId }) });
        successCount++;
      } catch (e) {
        failCount++;
      }

      if (i < ALL_DEVICES.length - 1) {
        await new Promise(r => setTimeout(r, 1500));
      }
    }

    showToast(failCount
      ? `解錠が一部失敗しました（成功: ${successCount}台、失敗: ${failCount}台）`
      : `すべての扉を解錠しました（成功: ${successCount}台）`, failCount ? 'error' : undefined);
    setTimeout(fetchAllDoorStatus, 800);
  } catch (e) {
    showToast('解錠処理中にエラーが発生しました: ' + e.message, 'error');
  } finally {
    void postAudit('全扉一括解錠',
      `${failCount ? '一部失敗' : '完了'}（成功: ${successCount}台、失敗: ${failCount}台）`);
    btn.innerHTML = prevBtnHtml;
    btn.disabled = !_doorActionsAvailable;
    badge.textContent = prevBadgeText;
  }
}

function toggleDoorPoll(forceState) {
  doorPollEnabled = typeof forceState === 'boolean' ? forceState : !doorPollEnabled;
  const btn = document.getElementById('btn-door-poll');
  const badge = document.getElementById('door-poll-badge');
  if (doorPollTimer) { clearInterval(doorPollTimer); doorPollTimer = null; }
  if (doorPollEnabled) {
    btn.textContent = '自動更新を停止';
    badge.textContent = '1秒ごとに自動更新中';
    doorPollTimer = setInterval(fetchAllDoorStatus, 1000);
  } else {
    btn.textContent = '自動更新を開始';
    badge.textContent = '手動更新';
  }
}

/* ============================================================
   運用設定
   ============================================================ */
let _emailPatterns = [];
let _teacherReportTimes = [];
let _testModeSavedValue = false;

function updateTestModeScenarioControls() {
  const modeInput = document.getElementById('set-test-mode');
  const scenarioSelect = document.getElementById('test-mode-scenario');
  const pageField = document.getElementById('test-mode-page-preview-field');
  const applyButton = document.getElementById('test-mode-scenario-apply');
  if (!modeInput || !scenarioSelect || !pageField || !applyButton) return;

  const enabled = _testModeSavedValue && modeInput.checked;
  scenarioSelect.disabled = !enabled;
  document.getElementById('test-mode-page-preview').disabled = !enabled;
  applyButton.disabled = !enabled;
  pageField.hidden = scenarioSelect.value !== 'page-preview';
  const status = document.getElementById('test-mode-scenario-status');
  if (status && !enabled) {
    status.textContent = modeInput.checked
      ? 'テストモードの保存後に設定できます。'
      : 'テストモードを有効にして保存すると設定できます。';
  }
}

async function loadTestModeScenario() {
  const scenarioSelect = document.getElementById('test-mode-scenario');
  const pageSelect = document.getElementById('test-mode-page-preview');
  const status = document.getElementById('test-mode-scenario-status');
  if (!_testModeSavedValue || !scenarioSelect || !pageSelect || !status) {
    if (scenarioSelect) scenarioSelect.value = 'none';
    updateTestModeScenarioControls();
    return;
  }
  try {
    const state = await apiJson('/test-mode/scenario');
    scenarioSelect.value = state.scenario || 'none';
    if (state.pageId) pageSelect.value = state.pageId;
    status.textContent = state.scenario === 'none'
      ? '適用中：通常表示'
      : `適用中：${scenarioSelect.selectedOptions[0]?.textContent || state.scenario}`;
    updateTestModeScenarioControls();
  } catch (error) {
    status.textContent = `シナリオを読み込めませんでした: ${error.message}`;
    showToast(`テストシナリオの読み込みに失敗しました: ${error.message}`, 'error');
  }
}

async function applyTestModeScenario() {
  const scenarioSelect = document.getElementById('test-mode-scenario');
  const pageSelect = document.getElementById('test-mode-page-preview');
  const status = document.getElementById('test-mode-scenario-status');
  const button = document.getElementById('test-mode-scenario-apply');
  if (!scenarioSelect || !pageSelect || !status || !button ||
      !_testModeSavedValue || !document.getElementById('set-test-mode').checked) return;

  const scenario = scenarioSelect.value;
  const payload = {
    scenario,
    ...(scenario === 'page-preview' ? { pageId: pageSelect.value } : {})
  };
  button.disabled = true;
  status.textContent = 'シナリオを適用しています…';
  try {
    const result = await apiJson('/test-mode/scenario', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    status.textContent = result.scenario === 'none'
      ? '適用中：通常表示'
      : `適用中：${scenarioSelect.selectedOptions[0]?.textContent || result.scenario}`;
    showToast('テストシナリオをキオスク画面に適用しました', 'success');
  } catch (error) {
    status.textContent = `適用できませんでした: ${error.message}`;
    showToast(`テストシナリオの適用に失敗しました: ${error.message}`, 'error');
  } finally {
    updateTestModeScenarioControls();
  }
}

function updateSettingsUI() {
  const checkedRadio = document.querySelector('input[name="set-checkout-fields"]:checked');
  const checkoutFields = checkedRadio ? checkedRadio.value : 'all';
  const checkedVerifyMethod = document.querySelector('input[name="set-return-verify-method"]:checked');
  const returnVerifyMethod = checkedVerifyMethod ? checkedVerifyMethod.value : 'dob';
  const verifyCheck = document.getElementById('set-return-verify');
  const verifyText = document.getElementById('text-return-verify');
  const verifyHint = document.getElementById('hint-return-verify');
  const verifyDetail = document.getElementById('hint-return-verify-detail');

  verifyCheck.disabled = false;
  verifyText.style.opacity = '1';
  verifyHint.style.display = 'none';

  document.getElementById('email-dob-instruction').style.display = (checkoutFields === 'email_dob') ? 'flex' : 'none';
  document.getElementById('email-manual-instruction').style.display =
    (checkoutFields === 'email_dob_manual') ? 'flex' : 'none';
  if (verifyDetail) {
    verifyDetail.textContent = returnVerifyMethod === 'dob'
      ? '生年月日方式では貸出時に生年月日を記録し、返却時に照合します。'
      : '学生情報・メール方式では貸出時に入力した学年・学級・出席番号・メールアドレスを、返却時に再入力された情報と照合します。';
  }

  const notifyOn = document.getElementById('set-notify-email-enabled').checked;
  document.getElementById('set-notify-email-address').disabled = !notifyOn;
  ['set-notify-on-failure', 'set-notify-on-blacklist', 'set-notify-on-overdue'].forEach(id => {
    document.getElementById(id).disabled = !notifyOn;
  });
  document.getElementById('notify-email-trigger-hint').textContent = notifyOn
    ? '保存すると、延滞チェック用の15分ごとのトリガーが自動的に設定されます。'
    : '';

  const teacherOn = document.getElementById('set-teacher-report-enabled').checked;
  document.getElementById('set-teacher-report-address').disabled = !teacherOn;
  document.querySelectorAll('#teacher-report-times-list input, #teacher-report-times-list button')
    .forEach(el => { el.disabled = !teacherOn; });

  const globalOverdueSuspensionOn = document.getElementById('set-overdue-global-suspension-enabled').checked;
  document.getElementById('set-overdue-global-suspension-days').disabled = !globalOverdueSuspensionOn;
  document.getElementById('overdue-global-suspension-days-field').style.opacity =
    globalOverdueSuspensionOn ? '1' : '0.5';

  updateTestModeScenarioControls();
  markSettingsDirty();
}

function markSettingsDirty() {
  if (settingsSnapshot === null) return;
  settingsDirty = JSON.stringify(collectSettingsPayload()) !== settingsSnapshot;
  if (!settingsDirty) {
    if (settingsSavePromise) {
      updateSettingsSaveStatus('設定を保存しています…', 'saving');
      return;
    }
    clearTimeout(settingsSaveTimer);
    settingsSaveTimer = null;
    updateSettingsSaveStatus('すべて保存済み', 'saved');
    return;
  }
  if (isAdminImeComposing()) {
    clearTimeout(settingsSaveTimer);
    settingsSaveTimer = null;
    updateSettingsSaveStatus('日本語入力中…', 'pending');
    return;
  }
  updateSettingsSaveStatus('変更を自動保存します…', 'pending');
  scheduleSettingsSave();
}

function updateSettingsSaveStatus(message, state) {
  const status = document.getElementById('settings-save-status');
  if (!status) return;
  status.textContent = message;
  status.dataset.state = state;
  const retry = document.getElementById('settings-save-retry');
  if (retry) retry.hidden = state !== 'failed';
}

function scheduleSettingsSave(delay) {
  clearTimeout(settingsSaveTimer);
  settingsSaveTimer = setTimeout(() => {
    settingsSaveTimer = null;
    saveSettings();
  }, Number.isFinite(delay) ? delay : SETTINGS_SAVE_DEBOUNCE_MS);
}

async function flushPendingSettingsSave() {
  clearTimeout(settingsSaveTimer);
  settingsSaveTimer = null;
  if (settingsSavePromise) await settingsSavePromise;
  clearTimeout(settingsSaveTimer);
  settingsSaveTimer = null;
  if (settingsDirty) await saveSettings();
}

function setSettingsLoading(on) {
  const view = document.getElementById('view-settings');
  if (!view) return;
  view.classList.toggle('is-loading', !!on);
}

const SETTINGS_CATEGORY_LABELS = {
  teacher: '先生向け',
  advanced: '高度な設定',
  developer: '開発者向け',
  common: '共通'
};
const SETTINGS_GROUP_CATEGORIES = {
  rules: 'advanced',
  mail: 'teacher',
  board: 'advanced',
  devices: 'advanced',
  maintenance: 'developer'
};
let activeSettingsCategory = 'teacher';

function getSettingsCardCategory(card) {
  if (card.dataset.settingsCategory) return card.dataset.settingsCategory;
  const group = card.closest('.settings-group');
  return group ? (SETTINGS_GROUP_CATEGORIES[group.dataset.settingsGroup] || 'advanced') : 'common';
}

function setSettingsCategory(category) {
  if (!Object.prototype.hasOwnProperty.call(SETTINGS_CATEGORY_LABELS, category) || category === 'common') return;
  activeSettingsCategory = category;
  document.querySelectorAll('[data-settings-category-tab]').forEach(button => {
    const active = button.dataset.settingsCategoryTab === category;
    button.setAttribute('aria-pressed', String(active));
  });
}

function initSettingsCategories() {
  setSettingsCategory('teacher');
  filterSettings('');
}

document.addEventListener('click', event => {
  const button = event.target.closest?.('[data-settings-category-tab]');
  if (!button) return;
  const input = document.getElementById('settings-search');
  if (input) input.value = '';
  setSettingsCategory(button.dataset.settingsCategoryTab);
  filterSettings('');
});

function filterSettings(query) {
  const q = String(query == null ? '' : query).trim().toLowerCase();
  const searchWrap = document.querySelector('.settings-search');
  if (searchWrap) searchWrap.classList.toggle('has-query', q.length > 0);
  const matchedCards = [];
  const cards = [...document.querySelectorAll('#view-settings .card')];
  document.querySelectorAll('#view-settings .settings-group').forEach(g => {
    let groupHas = false;
    g.querySelectorAll('.settings-group-body-inner > .card').forEach(card => {
      const textMatch = !q || (card.textContent || '').toLowerCase().includes(q);
      const categoryMatch = !!q || getSettingsCardCategory(card) === activeSettingsCategory;
      const match = textMatch && categoryMatch;
      card.classList.toggle('is-filtered-out', !textMatch);
      card.classList.toggle('is-category-hidden', !categoryMatch);
      if (match) {
        groupHas = true;
        if (q) matchedCards.push({ card, group: g });
      }
    });
    g.hidden = !groupHas;
  });
  cards.filter(card => !card.closest('.settings-group')).forEach(card => {
    const textMatch = !q || (card.textContent || '').toLowerCase().includes(q);
    const category = getSettingsCardCategory(card);
    const categoryMatch = !!q || category === 'common' || category === activeSettingsCategory;
    card.classList.toggle('is-filtered-out', !textMatch);
    card.classList.toggle('is-category-hidden', !categoryMatch);
    if (textMatch && categoryMatch) {
      if (q) matchedCards.push({ card, group: null });
    }
  });
  const anyMatch = cards.some(card => !card.classList.contains('is-filtered-out') && !card.classList.contains('is-category-hidden'));
  renderSettingsSearchResults(matchedCards, q);
  const empty = document.getElementById('settings-no-results');
  if (empty) {
    empty.style.display = (q && !anyMatch) ? '' : 'none';
    if (q && !anyMatch) {
      const qEl = document.getElementById('settings-no-results-query');
      if (qEl) qEl.textContent = q;
    }
  }
}

function renderSettingsSearchResults(matches, query) {
  const results = document.getElementById('settings-search-results');
  if (!results) return;
  document.querySelectorAll('#view-settings .card').forEach(card => {
    delete card.dataset.searchResultIndex;
  });
  results.hidden = !query;
  if (!query) {
    results.innerHTML = '';
    return;
  }
  if (!matches.length) {
    results.innerHTML = '<div class="settings-search-summary">該当する設定はありません</div>';
    return;
  }
  results.innerHTML = `<div class="settings-search-summary">${matches.length}件の設定が見つかりました。項目名を選ぶと位置を表示します。</div>
    <div class="settings-search-result-list">${matches.map(({ card, group }, index) => {
      card.dataset.searchResultIndex = String(index);
      const title = card.querySelector('.card-title')?.textContent?.trim() || '設定項目';
      const groupTitle = group?.querySelector('.settings-group-title')?.textContent?.trim() || '';
      const categoryTitle = SETTINGS_CATEGORY_LABELS[getSettingsCardCategory(card)] || '設定';
      return `<button type="button" class="settings-search-result" data-settings-result="${index}">
          <span class="settings-search-result-group">${escHtml(categoryTitle)}${groupTitle ? ` · ${escHtml(groupTitle)}` : ''}</span>
        <span class="settings-search-result-title">${escHtml(title)}</span>
      </button>`;
    }).join('')}</div>`;
  results.querySelectorAll('[data-settings-result]').forEach(button => {
    button.addEventListener('click', () => focusSettingsSearchResult(Number(button.dataset.settingsResult)));
  });
}

function focusSettingsSearchResult(index) {
  const card = document.querySelector(`#view-settings .card[data-search-result-index="${index}"]`);
  if (!card) return;
  setSettingsCategory(getSettingsCardCategory(card));
  filterSettings(document.getElementById('settings-search')?.value || '');
  card.classList.remove('is-search-target');
  requestAnimationFrame(() => {
    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    card.classList.add('is-search-target');
    setTimeout(() => card.classList.remove('is-search-target'), 1800);
  });
}

function clearSettingsSearch() {
  const input = document.getElementById('settings-search');
  if (input) { input.value = ''; filterSettings(''); input.focus(); }
}

function validateSettingsPayload(payload) {
  clearSettingsInvalid();
  const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const okEmailList = v => String(v || '').split(',').map(s => s.trim()).filter(Boolean).every(e => emailRe.test(e));
  const invalids = [];
  if (payload.notifyEmailEnabled && !okEmailList(payload.notifyEmailAddress)) {
    invalids.push(['set-notify-email-address', '即時アラートの通知先メールアドレスを入力してください（例: teacher@g.miyazaki-c.ed.jp）']);
  }
  if (payload.teacherReportEnabled && !okEmailList(payload.teacherReportAddress)) {
    invalids.push(['set-teacher-report-address', '定期レポートの送信先メールアドレスを入力してください（例: teachers@g.miyazaki-c.ed.jp）']);
  }
  if (payload.maintenanceMode && payload.lendingSuspended) {
    invalids.push(['set-maintenance-mode', 'システムメンテナンスと貸出休止は同時に有効にできません']);
  }
  if (payload.lendingSuspended && payload.lendingSuspendedUntil) {
    const today = new Date();
    const todayValue = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    const until = payload.lendingSuspendedUntil;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(until) || until < todayValue) {
      invalids.push(['set-lending-suspended-until', '貸出を休止する場合は、今日以降の終了日を指定してください']);
    }
  }
  invalids.forEach(([id, msg]) => {
    const el = document.getElementById(id);
    if (el) { el.classList.add('is-invalid'); el.title = msg; }
  });
  return invalids;
}

function handleOperatingModeChange(mode) {
  const maintenance = document.getElementById('set-maintenance-mode');
  const suspension = document.getElementById('set-lending-suspended');
  if (mode === 'maintenance' && maintenance.checked) suspension.checked = false;
  if (mode === 'suspension' && suspension.checked) maintenance.checked = false;
  markSettingsDirty();
}

function clearSettingsInvalid() {
  document.querySelectorAll('#view-settings .input.is-invalid, #view-settings .switch input.is-invalid').forEach(el => {
    el.classList.remove('is-invalid');
    el.title = '';
  });
}

function renderEmailPatterns() {
  const wrap = document.getElementById('email-patterns-list');
  wrap.innerHTML = _emailPatterns.map((p, i) => {
    const parsedLength = Number(p.length);
    const safeLength = Number.isInteger(parsedLength) ? Math.min(10, Math.max(1, parsedLength)) : 4;
    return `
    <div class="row" style="background:var(--surface-sunken);padding:12px;border-radius:var(--r-md);align-items:flex-end;" data-idx="${i}">
      <div class="field" style="max-width:110px;"><span class="field-label">表示名</span><input type="text" class="input ep-label" value="${escHtml(p.label)}" data-csp-action="collect-email-patterns"></div>
      <div class="field" style="flex:2;"><span class="field-label">テンプレート（{{input}}が入力箇所）</span><input type="text" inputmode="text" autocapitalize="off" spellcheck="false" data-admin-width="ascii" class="input ep-template" value="${escHtml(p.template)}" data-csp-action="collect-email-patterns"></div>
      <div class="field" style="max-width:75px;"><span class="field-label">桁数</span><input type="number" inputmode="numeric" data-admin-width="digits" class="input ep-length" min="1" max="10" value="${safeLength}" data-csp-action="collect-email-patterns"></div>
      <button class="icon-btn" style="color:var(--danger-strong);" data-csp-action="remove-email-pattern" data-index="${i}" aria-label="削除" title="削除">${ADMIN_TRASH_ICON}</button>
    </div>`;
  }).join('');
}
function collectEmailPatterns() {
  document.querySelectorAll('#email-patterns-list > div').forEach((row, i) => {
    _emailPatterns[i] = {
      label: row.querySelector('.ep-label').value,
      template: row.querySelector('.ep-template').value,
      length: Number(row.querySelector('.ep-length').value) || 4,
      inputType: 'digits'
    };
  });
}
function addEmailPatternUI() {
  _emailPatterns.push({ label: '新しいパターン', template: '{{input}}@example.com', length: 4, inputType: 'digits' });
  renderEmailPatterns();
  markSettingsDirty();
}
function removeEmailPattern(i) {
  _emailPatterns.splice(i, 1);
  renderEmailPatterns();
  markSettingsDirty();
}

// 生徒本人宛メール(貸出確認・返却確認)の送信状況を、運用設定タブに表示する。
// このメールはスプレッドシート同期と共通のGAS連携(GAS_URL/SYNC_TOKEN)を使って
// GoogleアカウントのMailApp経由で送信されるため、SMTPの個別設定は不要。
// 「通知トグルはONなのにメールが届かない」の主因になりがちな、GAS連携未設定/
// 送信エラー等に管理者が気づけるようにするため。
function renderEmailStatusBox(status) {
  const box = document.getElementById('email-status-box');
  if (!box) return;
  if (!status) { box.innerHTML = ''; return; }

  if (!status.gasConfigured) {
    box.innerHTML = `
      <div style="color:var(--text-sub,#64748b);font-weight:700;">スプレッドシート連携が未設定です</div>
      <div style="margin-top:4px;">生徒本人宛メールは、スプレッドシート同期と共通のGoogle Apps Script連携を使って送信されます。
      「同期」タブでスプレッドシート連携が有効になっているかご確認ください。
      上記のON/OFF設定は保存されますが、連携が有効になるまでメールは送信されません。</div>`;
    return;
  }

  const count = value => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
  };
  const parts = [`送信済み ${count(status.sent)} 件`, `送信待ち ${count(status.pending)} 件`];
  if (count(status.failing)) parts.push(`うち失敗中 ${count(status.failing)} 件`);
  let html = `<div style="color:var(--text-sub,#64748b);">送信方式: Google Apps Script経由（スプレッドシート同期と共通）／ ${parts.join(' ・ ')}</div>`;

  if (status.lastError) {
    html += `
      <div style="margin-top:6px;color:var(--danger-strong,#b91c1c);font-weight:700;"><svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;margin-right:4px;"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>直近の送信エラー（${count(status.lastError.attempts)}回失敗・${escHtml(status.lastError.kind === 'checkout' ? '貸出確認' : '返却確認')}）</div>
      <div style="margin-top:2px;font-family:monospace;font-size:11.5px;white-space:pre-wrap;word-break:break-all;">${escHtml(status.lastError.message)}</div>
      <div style="margin-top:4px;">「同期」タブでスプレッドシート同期自体が成功しているかご確認ください。同期が失敗している場合、原因は多くの場合こちらと共通です。</div>`;
  }
  box.innerHTML = html;
}

function renderTeacherReportTimes() {
  const wrap = document.getElementById('teacher-report-times-list');
  const disabled = !document.getElementById('set-teacher-report-enabled').checked;
  wrap.innerHTML = _teacherReportTimes.map((t, i) => `
    <div class="flex-row">
      <input type="time" class="input" style="width:140px;" value="${escHtml(t)}" ${disabled ? 'disabled' : ''} data-csp-action="set-teacher-report-time" data-index="${i}">
      <button class="icon-btn" style="color:var(--danger-strong);" ${disabled ? 'disabled' : ''} data-csp-action="remove-teacher-report-time" data-index="${i}" aria-label="削除">
        ${ADMIN_TRASH_ICON}
      </button>
    </div>`).join('');
}
function setTeacherReportTimeFromInput(input) {
  const index = Number(input.dataset.index);
  if (!Number.isInteger(index) || index < 0 || index >= _teacherReportTimes.length) {
    console.error('送信時刻の入力先が不正です');
    return;
  }
  _teacherReportTimes[index] = input.value;
  markSettingsDirty();
}
function addTeacherReportTimeUI() {
  if (_teacherReportTimes.length >= 6) { showToast('送信時刻は最大6件までです', 'error'); return; }
  _teacherReportTimes.push('07:30');
  renderTeacherReportTimes();
  markSettingsDirty();
}
function removeTeacherReportTime(i) {
  _teacherReportTimes.splice(i, 1);
  renderTeacherReportTimes();
  markSettingsDirty();
}

function _localDateValue(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function _endOfLocalDayIso(dateValue) {
  const [year, month, day] = dateValue.split('-').map(Number);
  return new Date(year, month - 1, day, 23, 59, 59, 999).toISOString();
}

function _untilToDateValue(until) {
  if (!until) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(until)) return until;
  const date = new Date(until);
  if (Number.isNaN(date.getTime())) return '';
  return _localDateValue(date);
}

function _formatGlobalSuspensionResume(until) {
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(until || '');
  if (dateOnly) {
    const year = Number(dateOnly[1]), month = Number(dateOnly[2]), day = Number(dateOnly[3]);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
      return '期限を確認してください';
    }
    date.setUTCDate(date.getUTCDate() + 1);
    return `${date.getUTCFullYear()}年${date.getUTCMonth() + 1}月${date.getUTCDate()}日 00:00`;
  }
  return fmtDateTime(until);
}

// 画面の入力値から、実際に効いている全体休止の期限を求める。
// 手動休止と自動停止のうち、より遅い期限を「再開予定」として表示する。
function _globalSuspensionFromForm() {
  const manualOn = document.getElementById('set-lending-suspended')?.checked === true;
  const manualUntil = document.getElementById('set-lending-suspended-until')?.value || '';
  const today = _localDateValue();
  const manualActive = manualOn && (!manualUntil || manualUntil >= today);
  const autoUntil = _overdueSuspensionEdit !== null ? _overdueSuspensionEdit : _globalSuspensionAutoUntil;
  const autoEnd = Date.parse(autoUntil || '');
  const autoActive = Number.isFinite(autoEnd) && autoEnd > Date.now();
  if (!manualActive && !autoActive) {
    return { active: false, until: '', unlimited: false, dateValue: '' };
  }
  let until = '';
  if (manualActive && autoActive) {
    const manualEnd = manualUntil ? new Date(`${manualUntil}T23:59:59.999`).getTime() : Infinity;
    until = manualEnd >= autoEnd ? manualUntil : autoUntil;
  } else if (manualActive) {
    until = manualUntil;
  } else {
    until = autoUntil;
  }
  return { active: true, until, unlimited: !until, dateValue: _untilToDateValue(until) };
}

function updateGlobalSuspensionStatus() {
  const status = document.getElementById('global-suspension-status');
  const dateInput = document.getElementById('set-global-suspension-until');
  if (!status) return;
  const state = _globalSuspensionFromForm();
  status.classList.toggle('is-active', state.active);
  if (!state.active) {
    status.textContent = '現在: 通常（全体の貸出休止はありません）';
  } else if (state.unlimited) {
    status.textContent = '現在: 全体の貸出休止中（解除予定なし・無期限）';
  } else {
    const until = _formatGlobalSuspensionResume(state.until);
    status.textContent = `現在: 全体の貸出休止中（再開予定: ${until}）`;
  }
  if (dateInput && state.active && state.dateValue && document.activeElement !== dateInput) {
    dateInput.value = state.dateValue;
  }
}

// 手動休止と延滞の自動停止をまとめて、指定日までに変更する。
function applyGlobalSuspensionUntil() {
  const input = document.getElementById('set-global-suspension-until');
  const dateValue = input ? input.value : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateValue)) {
    showToast('全体の休止終了日を選択してください', 'error');
    return;
  }
  if (dateValue < _localDateValue()) {
    showToast('終了日は今日以降を指定してください。すぐ解除する場合は「全体の休止を今すぐ解除」を押してください。', 'error');
    return;
  }
  const maintenance = document.getElementById('set-maintenance-mode');
  if (maintenance) maintenance.checked = false;
  document.getElementById('set-lending-suspended').checked = true;
  document.getElementById('set-lending-suspended-until').value = dateValue;
  const overdueEnabled = document.getElementById('set-overdue-global-suspension-enabled');
  if (overdueEnabled) overdueEnabled.checked = true;
  _overdueSuspensionEdit = _endOfLocalDayIso(dateValue);
  updateGlobalSuspensionStatus();
  updateSettingsUI();
  showToast(`全体の貸出休止を ${fmtDate(dateValue)} までに設定しました`, 'success');
}

// 手動休止と延滞の自動停止を両方とも解除する（黒リストの個人制限は残す）。
function clearGlobalSuspension() {
  document.getElementById('set-lending-suspended').checked = false;
  document.getElementById('set-lending-suspended-until').value = '';
  const globalSuspensionDate = document.getElementById('set-global-suspension-until');
  if (globalSuspensionDate) globalSuspensionDate.value = '';
  _overdueSuspensionEdit = '';
  updateGlobalSuspensionStatus();
  updateSettingsUI();
  showToast('全体の貸出休止を解除しました（ブラックリストの個人制限は継続します）', 'success');
}

function populateSettingsForm(s) {
  _emailPatterns = (s.emailPatterns || []).map(p => Object.assign({}, p));
  renderEmailPatterns();
  document.getElementById('set-class-options').value = (s.classOptions || ['A', 'B', 'C', 'D', 'E', 'F']).join(', ');
  const radio = document.querySelector(`input[name="set-checkout-fields"][value="${s.checkoutFields || 'all'}"]`);
  if (radio) radio.checked = true;
  document.getElementById('set-return-verify').checked = !!s.returnVerify;
  const verifyMethodRadio = document.querySelector(
    `input[name="set-return-verify-method"][value="${s.returnVerifyMethod || 'dob'}"]`
  );
  if (verifyMethodRadio) verifyMethodRadio.checked = true;
  document.getElementById('set-logout-camera-check').checked = s.logoutCameraCheckEnabled !== false;
  document.getElementById('set-idle-timeout').checked = !!s.idleTimeoutEnabled;
  document.getElementById('set-idle-timeout-minutes').value = s.idleTimeoutMinutes ?? 2;
  document.getElementById('set-eco-mode-enabled').checked = s.ecoModeEnabled !== false;
  document.getElementById('set-eco-mode-idle-minutes').value = s.ecoModeIdleMinutes ?? 2;
  document.getElementById('set-eco-mode-screen-off-enabled').checked = s.ecoModeScreenOffEnabled !== false;
  document.getElementById('set-eco-mode-screen-off-minutes').value = s.ecoModeScreenOffMinutes ?? 5;
  document.getElementById('set-eco-mode-night-start').value = s.ecoModeNightStart || '20:00';
  document.getElementById('set-eco-mode-night-end').value = s.ecoModeNightEnd || '05:00';
  document.getElementById('set-bl-threshold').value = s.blThreshold ?? 1;
  document.getElementById('set-bl-duration').value = s.blDuration ?? 1;
  const reoffRadio = document.querySelector(`input[name="set-bl-reoffense"][value="${s.blReoffense || 'double'}"]`);
  if (reoffRadio) reoffRadio.checked = true;
  document.getElementById('set-debug-logs').checked = !!s.enableDebugLogs;
  document.getElementById('set-maintenance-mode').checked = !!s.maintenanceMode;
  _testModeSavedValue = s.testMode === true;
  document.getElementById('set-test-mode').checked = _testModeSavedValue;
  document.getElementById('set-lending-suspended').checked = !!s.lendingSuspended && !s.maintenanceMode;
  document.getElementById('set-lending-suspended-until').value = s.lendingSuspendedUntil || '';
  document.getElementById('set-overdue-global-suspension-enabled').checked =
    s.overdueGlobalSuspensionEnabled !== false;
  document.getElementById('set-overdue-global-suspension-days').value = s.overdueGlobalSuspensionDays ?? 7;
  _globalSuspensionAutoUntil = typeof s.overdueLendingSuspendedUntil === 'string'
    ? s.overdueLendingSuspendedUntil : '';
  _overdueSuspensionEdit = null;
  const globalSuspensionDate = document.getElementById('set-global-suspension-until');
  if (globalSuspensionDate) globalSuspensionDate.value = '';
  updateGlobalSuspensionStatus();
  document.getElementById('set-deadline-hour').value = s.returnDeadlineHour ?? 17;
  document.getElementById('set-deadline-minute').value = s.returnDeadlineMinute ?? 0;
  document.getElementById('set-grace-period').value = s.gracePeriodMinutes ?? 0;
  document.getElementById('set-device-rest-minutes').value = s.deviceRestMinutes ?? 30;
  document.getElementById('set-notify-email-enabled').checked = !!s.notifyEmailEnabled;
  document.getElementById('set-notify-email-address').value = s.notifyEmailAddress || '';
  document.getElementById('set-notify-on-failure').checked = !!s.notifyOnFailure;
  document.getElementById('set-notify-on-blacklist').checked = !!s.notifyOnBlacklist;
  document.getElementById('set-notify-on-overdue').checked = !!s.notifyOnOverdue;
  document.getElementById('set-teacher-report-enabled').checked = !!s.teacherReportEnabled;
  document.getElementById('set-teacher-report-address').value = s.teacherReportAddress || '';
  _teacherReportTimes = (s.teacherReportTimes || []).slice();
  renderTeacherReportTimes();
  document.getElementById('set-notify-user-on-checkout').checked = !!s.notifyUserOnCheckout;
  document.getElementById('set-notify-user-on-return').checked = !!s.notifyUserOnReturn;
  renderEmailStatusBox(s.emailStatus);
  document.getElementById('set-board-slide-interval').value = s.boardSlideIntervalSec ?? 8;
  document.getElementById('set-board-show-today-activity').checked = s.boardShowTodayActivity !== false;
  document.getElementById('set-board-show-student-details').checked = s.boardShowStudentDetails !== false;
  document.getElementById('set-board-show-event-times').checked = s.boardShowEventTimes !== false;
  document.getElementById('set-board-show-blacklist').checked = !!s.boardShowBlacklist;
  document.getElementById('set-recording-retention-enabled').checked = !!s.recordingRetentionEnabled;
  document.getElementById('set-recording-retention-days').value = s.recordingRetentionDays ?? 21;
  const DEFAULT_DOOR_UNLOCK_DURATIONS = [1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000];
  const durations = (s.doorUnlockDurations && s.doorUnlockDurations.length === 12)
    ? s.doorUnlockDurations
    : DEFAULT_DOOR_UNLOCK_DURATIONS;
  const grid = document.getElementById('door-unlock-durations-grid');
  if (grid) {
    grid.innerHTML = durations.map((ms, i) => `
      <div class="field" style="width:110px;">
        <span class="field-label">CB-${String(i + 1).padStart(2, '0')}</span>
        <input type="number" class="input" inputmode="numeric" data-admin-width="digits" style="width:100%;" min="100" max="15000" step="50"
               value="${Number(ms) || DEFAULT_DOOR_UNLOCK_DURATIONS[i]}" id="set-door-unlock-${i + 1}" data-csp-action="mark-settings-dirty">
      </div>`).join('');
  }
  updateSettingsUI();
  loadTestModeScenario();
}

function collectSettingsPayload() {
  collectEmailPatterns();
  const checkedRadio = document.querySelector('input[name="set-checkout-fields"]:checked');
  const reoffRadio = document.querySelector('input[name="set-bl-reoffense"]:checked');
  const clampInt = (value, min, max, fallback) => {
    const n = parseInt(value, 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  };
  const classOptions = document.getElementById('set-class-options').value
    .split(/[,\n、]/).map(value => value.trim()).filter(Boolean);
  return {
    emailPatterns: _emailPatterns,
    classOptions,
    checkoutFields: checkedRadio ? checkedRadio.value : 'all',
    returnVerify: document.getElementById('set-return-verify').checked,
    returnVerifyMethod: document.querySelector('input[name="set-return-verify-method"]:checked')?.value || 'dob',
    logoutCameraCheckEnabled: document.getElementById('set-logout-camera-check').checked,
    idleTimeoutEnabled: document.getElementById('set-idle-timeout').checked,
    idleTimeoutMinutes: clampInt(document.getElementById('set-idle-timeout-minutes').value, 1, 60, 2),
    ecoModeEnabled: document.getElementById('set-eco-mode-enabled').checked,
    ecoModeIdleMinutes: clampInt(document.getElementById('set-eco-mode-idle-minutes').value, 1, 30, 2),
    ecoModeScreenOffEnabled: document.getElementById('set-eco-mode-screen-off-enabled').checked,
    ecoModeScreenOffMinutes: clampInt(
      document.getElementById('set-eco-mode-screen-off-minutes').value, 1, 60, 5
    ),
    ecoModeNightStart: document.getElementById('set-eco-mode-night-start').value || '20:00',
    ecoModeNightEnd: document.getElementById('set-eco-mode-night-end').value || '05:00',
    blThreshold: clampInt(document.getElementById('set-bl-threshold').value, 1, 10, 3),
    blDuration: clampInt(document.getElementById('set-bl-duration').value, 1, 12, 1),
    blReoffense: reoffRadio ? reoffRadio.value : 'double',
    enableDebugLogs: document.getElementById('set-debug-logs').checked,
    maintenanceMode: document.getElementById('set-maintenance-mode').checked,
    testMode: document.getElementById('set-test-mode').checked,
    lendingSuspended: document.getElementById('set-lending-suspended').checked,
    lendingSuspendedUntil: document.getElementById('set-lending-suspended-until').value,
    overdueGlobalSuspensionEnabled: document.getElementById('set-overdue-global-suspension-enabled').checked,
    overdueGlobalSuspensionDays: clampInt(document.getElementById('set-overdue-global-suspension-days').value, 1, 365, 7),
    ...(_overdueSuspensionEdit !== null
      ? { overdueLendingSuspendedUntil: _overdueSuspensionEdit } : {}),
    returnDeadlineHour: clampInt(document.getElementById('set-deadline-hour').value, 0, 23, 17),
    returnDeadlineMinute: clampInt(document.getElementById('set-deadline-minute').value, 0, 59, 0),
    gracePeriodMinutes: clampInt(document.getElementById('set-grace-period').value, 0, 60, 0),
    deviceRestMinutes: clampInt(document.getElementById('set-device-rest-minutes').value, 0, 240, 30),
    notifyEmailEnabled: document.getElementById('set-notify-email-enabled').checked,
    notifyEmailAddress: document.getElementById('set-notify-email-address').value.trim(),
    notifyOnFailure: document.getElementById('set-notify-on-failure').checked,
    notifyOnBlacklist: document.getElementById('set-notify-on-blacklist').checked,
    notifyOnOverdue: document.getElementById('set-notify-on-overdue').checked,
    teacherReportEnabled: document.getElementById('set-teacher-report-enabled').checked,
    teacherReportAddress: document.getElementById('set-teacher-report-address').value.trim(),
    teacherReportTimes: _teacherReportTimes,
    notifyUserOnCheckout: document.getElementById('set-notify-user-on-checkout').checked,
    notifyUserOnReturn: document.getElementById('set-notify-user-on-return').checked,
    boardSlideIntervalSec: clampInt(document.getElementById('set-board-slide-interval').value, 3, 60, 8),
    boardShowTodayActivity: document.getElementById('set-board-show-today-activity').checked,
    boardShowStudentDetails: document.getElementById('set-board-show-student-details').checked,
    boardShowEventTimes: document.getElementById('set-board-show-event-times').checked,
    boardShowBlacklist: document.getElementById('set-board-show-blacklist').checked,
    recordingRetentionEnabled: document.getElementById('set-recording-retention-enabled').checked,
    recordingRetentionDays: Number(document.getElementById('set-recording-retention-days').value) || 21,
    doorUnlockDurations: Array.from({ length: 12 }, (_, i) =>
      clampInt(document.getElementById('set-door-unlock-' + (i + 1)).value, 100, 15000, 1000))
  };
}

// 「全扉に一括適用」ボタン: 個別入力欄すべてに同じ値を反映する
function applyDoorUnlockAll() {
  const raw = document.getElementById('set-door-unlock-all').value;
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n)) { showToast('100〜15000 の数値を入力してください', 'error'); return; }
  const clamped = Math.min(15000, Math.max(100, n));
  for (let i = 1; i <= 12; i++) {
    document.getElementById('set-door-unlock-' + i).value = clamped;
  }
  markSettingsDirty();
  showToast(`全扉の解錠時間を ${clamped}ms に設定しました`);
}

async function loadSettingsView() {
  const view = document.getElementById('view-settings');
  if (shouldDeferViewRender(view)) {
    updateSettingsSaveStatus('入力中のため設定の再読み込みを保留しました', 'pending');
    return;
  }
  clearTimeout(settingsSaveTimer);
  settingsSaveTimer = null;
  settingsSnapshot = null;
  settingsDirty = false;
  updateSettingsSaveStatus('設定を読み込んでいます…', 'loading');
  setSettingsLoading(true);
  try {
    const res = await gasAction('getSettings');
    if (shouldDeferViewRender(view)) {
      updateSettingsSaveStatus('入力中のため設定の再読み込みを保留しました', 'pending');
      return;
    }
    populateSettingsForm(res.settings || {});
    settingsSnapshot = JSON.stringify(collectSettingsPayload());
    settingsDirty = false;
    updateSettingsSaveStatus('変更は自動で保存されます', 'saved');
  } catch (e) {
    updateSettingsSaveStatus('設定を読み込めませんでした', 'error');
    showToast('設定の取得に失敗しました: ' + e.message, 'error');
  } finally {
    setSettingsLoading(false);
  }
  loadCloudSyncStatus();
}

async function loadCloudSyncStatus() {
  const dot = document.getElementById('cloud-sync-dot');
  const text = document.getElementById('cloud-sync-text');
  _setBtnUpdating('cloud-sync-refresh', true);
  text.textContent = '設定の保存状況を確認中…';
  dot.style.background = 'var(--text-dim)';
  try {
    const res = await apiJson('/settings/meta');
    if (res.offline) {
      dot.style.background = 'var(--warn-strong)';
      text.textContent = 'オフライン · 前回取得した設定で運用中';
    } else if (!res.updatedAt) {
      dot.style.background = 'var(--text-dim)';
      text.textContent = '未保存 · 既定値で運用中';
    } else {
      dot.style.background = 'var(--ok-strong)';
      text.textContent = `この端末に保存済み · ${fmtDateTime(res.updatedAt)} · ${res.updatedBy || '不明'}`;
    }
  } catch (e) {
    dot.style.background = 'var(--danger-strong)';
    text.textContent = `保存状況を取得できません: ${e.message}`;
  } finally {
    _setBtnUpdating('cloud-sync-refresh', false);
  }
}

async function saveSettings() {
  if (settingsSavePromise) return settingsSavePromise;
  const saveTask = saveSettingsNow();
  settingsSavePromise = saveTask;
  try {
    await saveTask;
  } finally {
    if (settingsSavePromise === saveTask) settingsSavePromise = null;
  }
}

async function saveSettingsNow() {
  const view = document.getElementById('view-settings');
  if (settingsSnapshot === null ||
      (view && view.classList.contains('is-loading'))) return;
  if (isAdminImeComposing()) {
    updateSettingsSaveStatus('日本語入力中…', 'pending');
    return;
  }
  const payload = collectSettingsPayload();
  if (JSON.stringify(payload) === settingsSnapshot) {
    settingsDirty = false;
    updateSettingsSaveStatus('すべて保存済み', 'saved');
    return;
  }
  const invalids = validateSettingsPayload(payload);
  if (invalids.length) {
    settingsDirty = true;
    const labels = invalids.map(([id]) => {
      const input = document.getElementById(id);
      return input && input.closest('.field')?.querySelector('.field-label')?.textContent.trim();
    }).filter(Boolean);
    updateSettingsSaveStatus(labels.length
      ? `入力内容を確認してください（${invalids.length}項目）: ${labels.join('、')}`
      : `入力内容を確認してください（${invalids.length}項目）`, 'error');
    return;
  }
  settingsDirty = true;
  updateSettingsSaveStatus('設定を保存しています…', 'saving');
  let saved = false;
  try {
    await apiJson('/settings', { method: 'POST', body: JSON.stringify(payload) });
    await postAudit('設定変更', 'システム設定を更新しました');
    if (payload.overdueLendingSuspendedUntil !== undefined) {
      _globalSuspensionAutoUntil = payload.overdueLendingSuspendedUntil;
    }
    _overdueSuspensionEdit = null;
    settingsSnapshot = JSON.stringify(collectSettingsPayload());
    _testModeSavedValue = payload.testMode === true;
    saved = true;
    loadCloudSyncStatus();
  } catch (e) {
    const detail = String(e && e.message || '').trim();
    updateSettingsSaveStatus(detail
      ? `保存失敗: ${detail.slice(0, 100)}`
      : '保存に失敗しました。再試行してください', 'failed');
    showToast('保存に失敗しました: ' + e.message, 'error');
  } finally {
    updateTestModeScenarioControls();
    if (saved) await loadTestModeScenario();
    settingsDirty = JSON.stringify(collectSettingsPayload()) !== settingsSnapshot;
    if (settingsDirty) {
      updateSettingsSaveStatus(saved ? '変更を自動保存します…' : '保存に失敗しました。再試行してください', saved ? 'pending' : 'failed');
      if (saved) scheduleSettingsSave();
    } else if (saved) {
      updateSettingsSaveStatus('すべて保存済み', 'saved');
    }
  }
}

async function importSettings(evt) {
  const file = evt.target.files[0];
  if (!file) return;
  // バグ修正: 旧実装は確認ダイアログなしで即座に全設定を上書きしていた。
  // 他の破壊的操作（データ削除等）と同様に確認を挟む。
  const ok = await showConfirm('設定を復元', `「${file.name}」の内容で現在の設定をすべて上書きします。この操作は取り消せません。`, { okLabel: '復元する' });
  if (!ok) { evt.target.value = ''; return; }
  try {
    const text = await file.text();
    const json = JSON.parse(text);
    await apiJson('/api/settings/import', { method: 'POST', body: JSON.stringify(json) });
    await postAudit('設定復元', `${file.name} から設定を復元しました`);
    showToast('設定を復元しました');
    await loadSettingsView();
  } catch (e) {
    showToast('復元に失敗しました: ' + e.message, 'error');
  } finally {
    evt.target.value = '';
  }
}

/* ============================================================
   設定(JSON)バックアップの一覧選択による復元
   バグ修正: 旧実装はファイル選択(input[type=file])しかなく、
   「いつの・どんな内容のバックアップか」が選ぶ前に分からなかった。
   サーバー側に保存されている設定バックアップを一覧表示し、
   中身を確認してから選べるダイアログに変更する。
   ============================================================ */
let _settingsBackupsCache = [];

function summarizeSettingsBackupContent(c) {
  if (!c || typeof c !== 'object') return ['内容を読み取れませんでした'];
  const yn = (v) => (v ? '有効' : '無効');
  const items = [];
  const checkoutFieldLabels = {
    all: 'すべて',
    name: '名前のみ',
    email_dob: 'メールアドレス',
    email_dob_manual: 'メールアドレス直接入力',
  };
  items.push(`貸出時の入力項目: ${checkoutFieldLabels[c.checkoutFields] || c.checkoutFields || '—'}`);
  items.push(`返却時の本人確認: ${yn(c.returnVerify)}`);
  if (c.logoutCameraCheckEnabled !== undefined) {
    items.push(`返却時のログアウト確認（カメラ自動）: ${yn(c.logoutCameraCheckEnabled)}`);
  }
  if (c.blThreshold !== undefined || c.blDuration !== undefined) {
    items.push(`ブラックリスト基準: ${c.blThreshold ?? '—'}回で${c.blDuration ?? '—'}か月停止`);
  }
  items.push(`故障・延滞などの通知メール: ${yn(c.notifyEmailEnabled)}${c.notifyEmailEnabled && c.notifyEmailAddress ? `（${c.notifyEmailAddress}）` : ''}`);
  items.push(`先生向け定期レポート: ${yn(c.teacherReportEnabled)}`);
  items.push(`録画の自動削除: ${c.recordingRetentionEnabled ? `${c.recordingRetentionDays ?? '—'}日で削除` : '無効'}`);
  return items;
}

async function openSettingsRestoreDialog() {
  openDialog('settings-restore-overlay');
  const listEl = document.getElementById('settings-restore-list');
  const confirmBtn = document.getElementById('settings-restore-confirm-btn');
  confirmBtn.disabled = true;
  listEl.innerHTML = `<p class="text-sub" style="padding:8px 2px;">読み込み中...</p>`;
  try {
    const res = await apiJson('/api/settings/backups');
    _settingsBackupsCache = (res && res.backups) || [];
    if (!_settingsBackupsCache.length) {
      listEl.innerHTML = `<p class="text-sub" style="padding:8px 2px;">保存されているバックアップがまだありません。「今すぐバックアップを保存」を押すか、下のリンクからファイルで復元してください。</p>`;
      return;
    }
    listEl.innerHTML = _settingsBackupsCache.map((b, idx) => {
      const kindBadge = b.kind === 'manual'
        ? '<span class="chip" style="background:var(--surface-sunken);color:var(--text);">手動</span>'
        : (b.kind === 'auto' ? '<span class="chip chip-neutral">自動</span>' : '');
      const locBadge = b.location === 'internal'
        ? '<span class="chip" style="background:var(--warn-dim);color:var(--warn-strong);border:1px solid var(--warn-border);" title="外部USB/SDへまだ移行できていません。しばらくすると自動的に移行されます。">内部・移行待ち</span>'
        : '';
      const summary = summarizeSettingsBackupContent(b.content);
      const raw = escHtml(JSON.stringify(b.content, null, 2));
      return `
      <label class="radio-card" style="align-items:flex-start;">
        <input type="radio" name="settings-restore-pick" value="${idx}" data-csp-action="enable-settings-restore">
        <div style="flex:1;min-width:0;">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            ${kindBadge}${locBadge}
            <span class="radio-card-title">${fmtDateTime(b.createdAt)}</span>
            <span class="text-sub" style="font-size:11.5px;">（${fmtBytes(b.sizeBytes)}）</span>
          </div>
          <ul style="margin:6px 0 0;padding-left:18px;font-size:11.5px;color:var(--text-sub);line-height:1.65;">
            ${summary.map(s => `<li>${escHtml(s)}</li>`).join('')}
          </ul>
          <button type="button" class="btn btn-ghost btn-sm" style="margin-top:6px;" data-csp-action="toggle-backup-json">JSONの詳細を見る</button>
          <pre style="display:none;margin-top:6px;max-height:220px;overflow:auto;font-size:11px;background:var(--surface-sunken);padding:8px;border-radius:var(--r-md);white-space:pre-wrap;word-break:break-all;">${raw}</pre>
        </div>
      </label>`;
    }).join('');
  } catch (e) {
    listEl.innerHTML = `<p class="text-sub" style="padding:8px 2px;">バックアップ一覧の取得に失敗しました: ${escHtml(e.message)}</p>`;
  }
}

async function restoreSelectedSettingsBackup(btn) {
  const picked = document.querySelector('input[name="settings-restore-pick"]:checked');
  if (!picked) return;
  const backup = _settingsBackupsCache[Number(picked.value)];
  if (!backup || !backup.content) {
    showToast('バックアップの内容を読み取れませんでした', 'error');
    return;
  }
  const ok = await showConfirm('設定を復元', `「${fmtDateTime(backup.createdAt)}」時点のバックアップの内容で、現在の設定をすべて上書きします。この操作は取り消せません。`, { okLabel: '復元する' });
  if (!ok) return;
  setBtnLoading(btn);
  try {
    await apiJson('/api/settings/import', { method: 'POST', body: JSON.stringify(backup.content) });
    await postAudit('設定復元', `バックアップ(${fmtDateTime(backup.createdAt)} / ${backup.name})から設定を復元しました`);
    showToast('設定を復元しました');
    closeDialog('settings-restore-overlay');
    await loadSettingsView();
  } catch (e) {
    showToast('復元に失敗しました: ' + e.message, 'error');
  } finally {
    resetBtn(btn);
  }
}

async function runSettingsBackupNow(btn) {
  setBtnLoading(btn);
  try {
    const result = await apiJson('/api/settings/backups/run', { method: 'POST' });
    await postAudit('バックアップ', '設定のバックアップを手動作成しました');
    showToast(result.warning || '設定のバックアップを保存しました', result.warning ? 'error' : undefined);
  } catch (e) {
    showToast('バックアップの保存に失敗しました: ' + e.message, 'error');
  } finally {
    resetBtn(btn);
  }
}

async function sendTestEmailUI(type, btn) {
  const resultEl = document.getElementById(`test-email-result-${type}`);
  setBtnLoading(btn);
  resultEl.textContent = '';
  try {
    const payload = collectSettingsPayload();
    const res = await apiJson('/api/gas', {
      method: 'POST',
      body: JSON.stringify({ action: 'sendTestEmail', type, settings: payload })
    });
    resultEl.textContent = (res && res.message) || '送信しました';
    resultEl.style.color = 'var(--ok-strong)';
  } catch (e) {
    resultEl.textContent = '送信に失敗しました: ' + e.message;
    resultEl.style.color = 'var(--danger-strong)';
  } finally {
    resetBtn(btn);
  }
}

/* ---------------- パスワード変更 ---------------- */
let passwordChangeBusy = false;
function bindPasswordChangeFieldErrors() {
  const inputs = [
    document.getElementById('pw-current-admin'),
    document.getElementById('pw-new-admin'),
    document.getElementById('pw-confirm-admin')
  ].filter(Boolean);
  const clearError = (input) => {
    input.classList.remove('is-invalid');
    input.removeAttribute('aria-invalid');
    const errorEl = document.getElementById(`${input.id}-error`);
    if (errorEl) errorEl.textContent = '';
  };
  inputs.forEach((input) => input.addEventListener('input', () => {
    clearError(input);
    if (input.id === 'pw-new-admin') clearError(document.getElementById('pw-confirm-admin'));
    const resultEl = document.getElementById('pw-admin-result');
    if (resultEl) resultEl.textContent = '';
  }));
}

async function changeAdminPassword(button) {
  if (passwordChangeBusy) return;
  const currentInput = document.getElementById('pw-current-admin');
  const nextInput = document.getElementById('pw-new-admin');
  const confirmInput = document.getElementById('pw-confirm-admin');
  const current = currentInput.value;
  const next = nextInput.value;
  const confirm = confirmInput.value;
  const resultEl = document.getElementById('pw-admin-result');
  resultEl.textContent = '';
  const inputs = {
    currentPassword: currentInput,
    newPassword: nextInput,
    confirmPassword: confirmInput
  };
  const clearError = (input) => {
    input.classList.remove('is-invalid');
    input.removeAttribute('aria-invalid');
    const errorEl = document.getElementById(`${input.id}-error`);
    if (errorEl) errorEl.textContent = '';
  };
  Object.values(inputs).forEach(input => clearError(input));

  const validation = validatePasswordChangeInputs(current, next, confirm);
  if (validation) {
    const input = inputs[validation.field];
    input.classList.add('is-invalid');
    input.setAttribute('aria-invalid', 'true');
    const fieldError = document.getElementById(`${input.id}-error`);
    if (fieldError) {
      setAdminFieldError(fieldError, validation.message);
      resultEl.textContent = '';
    } else {
      resultEl.textContent = validation.message;
    }
    resultEl.style.color = 'var(--danger-strong)';
    input.focus();
    input.scrollIntoView({ block: 'center', behavior: 'smooth' });
    return;
  }

  passwordChangeBusy = true;
  if (button) {
    button.disabled = true;
    button.dataset.originalText = button.textContent;
    button.textContent = '変更しています…';
  }
  try {
    const res = await apiJson('/api/change-admin-password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword: current, newPassword: next, confirmPassword: confirm })
    });
    await postAudit('パスワード変更', '管理者パスワードを変更しました');
    resultEl.textContent = (res && res.message) || 'パスワードを変更しました';
    resultEl.style.color = 'var(--ok-strong)';
    document.getElementById('pw-current-admin').value = '';
    document.getElementById('pw-new-admin').value = '';
    document.getElementById('pw-confirm-admin').value = '';
  } catch (e) {
    const field = e.field || (e.code === 'PASSWORD_MISMATCH' ? 'confirmPassword' : '');
    const input = inputs[field];
    if (input) {
      input.classList.add('is-invalid');
      input.setAttribute('aria-invalid', 'true');
      const fieldError = document.getElementById(`${input.id}-error`);
      setAdminFieldError(fieldError, e.message);
      input.focus();
      input.scrollIntoView({ block: 'center', behavior: 'smooth' });
    } else {
      resultEl.textContent = e.message || 'パスワードを変更できませんでした。時間をおいて再度お試しください。';
    }
    resultEl.style.color = 'var(--danger-strong)';
  } finally {
    passwordChangeBusy = false;
    if (button) {
      button.disabled = false;
      button.textContent = button.dataset.originalText || 'パスワードを変更';
    }
  }
}

/* ============================================================
   バックアップ・データ管理
   ============================================================ */
async function loadBackupsView() {
  // 整合性の確認は読み取り専用のため、一覧の取得と並行して自動で行う
  // (結果はボタンで再確認もできる)
  runIntegrityCheck(document.getElementById('integrity-check-btn'));
  try {
    const [res, storageRes, syncStatus] = await Promise.all([
      apiJson('/backups'),
      apiJson('/recordings/storage-status').catch(() => null),
      apiJson('/api/sync-status').catch(() => null)
    ]);
    if (shouldDeferViewRender(document.getElementById('view-gas'))) return;
    renderSpreadsheetSyncStatus(syncStatus);
    if (storageRes) {
      applyStorageStatusEverywhere(storageRes);
    } else {
      const storageLabel = document.getElementById('backup-storage-label');
      if (storageLabel) storageLabel.textContent = 'バックアップの保存先: 取得できませんでした';
    }
    const backups = (res && res.backups) || [];
    const body = document.getElementById('backup-table-body');
    if (!backups.length) {
      body.innerHTML = `<tr><td colspan="3" class="table-empty-cell">まだバックアップがありません</td></tr>`;
      return;
    }
    body.innerHTML = backups.map(b => {
      const kindBadge = b.kind === 'manual'
        ? '<span class="chip" style="background:var(--surface-sunken);color:var(--text);">手動</span>'
        : (b.kind === 'auto' ? '<span class="chip chip-neutral">自動</span>' : '');
      const locBadge = b.location === 'internal'
        ? '<span class="chip" style="background:var(--warn-dim);color:var(--warn-strong);border:1px solid var(--warn-border);" title="外部USB/SDへまだ移行できていません。しばらくすると自動的に移行されます。">内部・移行待ち</span>'
        : '';
      const display = b.name;
      const loc = escHtml(b.location || '');
      return `
      <tr>
        <td><div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">${kindBadge}${locBadge}${escHtml(display)}</div></td>
        <td class="text-sub">${fmtBytes(b.sizeBytes)}</td>
        <td style="text-align:right">
          <button class="btn btn-ghost btn-sm" data-csp-action="inspect-backup" data-backup-name="${escHtml(b.name)}" data-location="${loc}">内容を見る</button>
          <button class="btn btn-warn-solid btn-sm" data-csp-action="restore-backup" data-backup-name="${escHtml(b.name)}" data-location="${loc}">復元</button>
          <button class="btn btn-danger btn-sm" data-csp-action="delete-backup" data-backup-name="${escHtml(b.name)}" data-location="${loc}">${ADMIN_TRASH_ICON}削除</button>
        </td>
      </tr>`;
    }).join('');
  } catch (e) {
    showToast('バックアップ一覧の取得に失敗しました: ' + e.message, 'error');
  }
}

// 「今すぐ同期」ボタンの状態は、ここで一元管理する。
//
// 以前は setBtnLoading / resetBtn と renderSpreadsheetSyncStatus が
// それぞれ独立に disabled を書き換えていたため、次の競合が起こり得た。
//   - 実行中に隣の「状態を更新」を押すと renderSpreadsheetSyncStatus が
//     disabled を false に戻し、応答前の二重送信が可能になる
//   - resetBtn が disabled を無条件に false にするため、
//     同期が無効な状態でもボタンが押せてしまう
// _spreadsheetSyncRunning と _lastSpreadsheetSyncStatus を
// 唯一の情報源とし、applySpreadsheetSyncButtonState() が
// 常に正しい状態を描画する。
let _spreadsheetSyncRunning = false;
let _lastSpreadsheetSyncStatus = null;
let _spreadsheetSyncRefreshTimers = [];
// 手動同期が失敗した理由。直後の状態再取得で上書きされて消えると、
// 失敗原因がトーストの表示時間だけしか残らないため保持する。
let _spreadsheetSyncManualError = '';

// サーバー側で実行中の同期が終わるまで、状態表示だけを自動で追従させる
// ためのタイマー。ログアウト/セッション失効時に必ず破棄する
// (破棄しないと、ログアウト後に未認証アクセスが飛んで
//  ログイン画面がせり上がる)。
function _clearSpreadsheetSyncRefreshTimers() {
  for (const t of _spreadsheetSyncRefreshTimers) clearTimeout(t);
  _spreadsheetSyncRefreshTimers = [];
}
function scheduleSpreadsheetSyncStatusRefresh() {
  _clearSpreadsheetSyncRefreshTimers();
  // 手動同期はサーバーが即時受付(202)で返し、実行はバックグラウンドで
  // 完了する。GAS側が遅いこともあるため、最長2分半まで状態を追従させる。
  for (const ms of [3000, 8000, 15000, 30000, 60000, 90000, 150000]) {
    _spreadsheetSyncRefreshTimers.push(setTimeout(() => {
      if (_spreadsheetSyncRunning || !sessionToken) return;
      loadSpreadsheetSyncStatus();
    }, ms));
  }
}

// GASへの同期はプロパティ件数次第で数十秒〜数分かかるため長めに取る。
const SPREADSHEET_SYNC_TIMEOUT_MS = 120000;

// 何があってもボタンを「操作不能のまま」で終わらせない最終保険。
const SPREADSHEET_SYNC_WATCHDOG_MS = SPREADSHEET_SYNC_TIMEOUT_MS + 5000;

function applySpreadsheetSyncButtonState() {
  const btn = document.getElementById('spreadsheet-sync-now-btn');
  if (!btn) return;
  if (_spreadsheetSyncRunning) {
    btn.disabled = true;
    return;
  }
  // 状態が取得できていないときは、押して試せるようにする。
  // 「理由不明のまま押せない」状態を作ると、画面の再読み込みまで
  // 復帰できなくなるため。
  if (_lastSpreadsheetSyncStatus && _lastSpreadsheetSyncStatus.enabled === false) {
    btn.disabled = true;
    return;
  }
  btn.disabled = false;
}

// GASエラーメッセージから原因種別を推定して日本語ラベルを返す。
// 表示はあくまで「ヒント」として扱い、原文は別途 errorEl に表示する。
function _classifySyncError(msg) {
  if (!msg) return '';
  const m = String(msg);
  if (/タイムアウト|timeout|AbortError/i.test(m))
    return 'タイムアウト — GASの応答が遅すぎます';
  if (/HTTP 404/.test(m))
    return 'GAS未発見 (404) — デプロイURLが古いか削除されています';
  if (/HTTP 401|HTTP 403|認証|Unauthorized|Forbidden/i.test(m))
    return '認証エラー — SYNC_TOKENが一致していないか、GASの権限設定を確認してください';
  if (/HTTP 429|rate.?limit|quota/i.test(m))
    return 'レート制限 — GASの呼び出し上限を超えています。しばらく待ってください';
  if (/HTTP 5[0-9]{2}/.test(m))
    return 'サーバーエラー — GAS側で内部エラーが発生しています';
  if (/HTTP [0-9]/.test(m))
    return 'HTTPエラー — GASへの通信に失敗しました';
  if (/fetch|ECONNREFUSED|ENOTFOUND|network|ネットワーク/i.test(m))
    return 'ネットワークエラー — サーバーからGASへ到達できません';
  if (/JSON|parse|解析/i.test(m))
    return 'レスポンス解析エラー — GASの返答が不正な形式です';
  if (/GAS_URL|SYNC_TOKEN|設定/i.test(m))
    return '設定エラー — GAS_URLまたはSYNC_TOKENを確認してください';
  return '同期エラー';
}

function renderSpreadsheetSyncStatus(status) {
  const statusEl = document.getElementById('spreadsheet-sync-status');
  const detailEl = document.getElementById('spreadsheet-sync-detail');
  const errorPanel = document.getElementById('spreadsheet-sync-error-panel');
  const errorKindEl = document.getElementById('spreadsheet-sync-error-kind');
  const errorEl = document.getElementById('spreadsheet-sync-error');
  const errorAtEl = document.getElementById('spreadsheet-sync-error-at');
  _lastSpreadsheetSyncStatus = status || null;
  applySpreadsheetSyncButtonState();
  if (!statusEl || !detailEl) return;

  // エラーパネルは初期非表示にしてから必要な場合だけ表示する
  if (errorPanel) errorPanel.style.display = 'none';

  if (!status) {
    statusEl.textContent = '同期状態を取得できませんでした';
    detailEl.textContent = 'サーバーとの接続を確認して、状態を更新してください。';
    if (_spreadsheetSyncManualError && errorPanel) {
      _showSyncErrorPanel(errorPanel, errorKindEl, errorEl, errorAtEl, _spreadsheetSyncManualError, null);
    }
    return;
  }

  if (!status.enabled) {
    statusEl.textContent = 'スプレッドシート連携は無効です';
    detailEl.textContent = status.configurationError || 'GAS_URLとSYNC_TOKENを設定してサーバーを再起動すると、同期できます。';
  } else if (status.blockedEmpty) {
    statusEl.textContent = '安全のため同期を停止しています';
    detailEl.textContent = `最後に正常同期した時点では${status.lastNonemptyCount || 0}件のデータがありました。データ初期化が意図的でない場合は、導入担当者に確認してください。`;
  } else if (status.consecutiveFailures > 0) {
    statusEl.textContent = `同期エラー（連続 ${status.consecutiveFailures} 回失敗）`;
    detailEl.textContent = status.lastOkAt
      ? `最終成功: ${fmtDateTime(status.lastOkAt)}`
      : 'この端末からの同期成功記録はありません。';
  } else {
    statusEl.textContent = '同期は正常です';
    detailEl.textContent = status.lastOkAt
      ? `最終成功: ${fmtDateTime(status.lastOkAt)}`
      : 'まだ同期成功の記録がありません。';
  }

  // エラーパネル: 手動エラー優先、なければサーバー記録
  const errorMsg = _spreadsheetSyncManualError || status.lastError || '';
  const errorAt = _spreadsheetSyncManualError ? null : (status.lastErrorAt || null);
  if (errorMsg && errorPanel) {
    _showSyncErrorPanel(errorPanel, errorKindEl, errorEl, errorAtEl, errorMsg, errorAt);
  }
}

function _showSyncErrorPanel(panel, kindEl, msgEl, atEl, msg, at) {
  panel.style.display = 'flex';
  if (kindEl) kindEl.textContent = _classifySyncError(msg);
  if (msgEl) msgEl.textContent = msg;
  if (atEl) atEl.textContent = at ? `最終エラー日時: ${fmtDateTime(at)}` : '';
}

async function clearSyncError(btn) {
  if (!confirm('GAS同期のエラー記録（連続失敗カウント・エラーメッセージ）をリセットしますか？\n次回の定期同期または手動同期まで、実際の状態は反映されません。')) return;
  setBtnLoading(btn);
  try {
    await apiJson('/api/sync-reset-error', { method: 'POST' });
    _spreadsheetSyncManualError = '';
    showToast('同期エラー記録をリセットしました');
    await loadSpreadsheetSyncStatus();
  } catch (e) {
    showToast('リセットに失敗しました: ' + e.message, 'error');
  } finally {
    resetBtn(btn);
  }
}

async function loadSpreadsheetSyncStatus() {
  const statusEl = document.getElementById('spreadsheet-sync-status');
  if (statusEl) statusEl.textContent = '同期状態を確認中...';
  try {
    const status = await apiJson('/api/sync-status', { timeoutMs: 20000 });
    renderSpreadsheetSyncStatus(status);
  } catch (e) {
    renderSpreadsheetSyncStatus(null);
    showToast('同期状態の取得に失敗しました: ' + e.message, 'error');
  }
}

async function runManualSpreadsheetSync(btn) {
  if (_spreadsheetSyncRunning) return;

  const statusEl = document.getElementById('spreadsheet-sync-status');
  const detailEl = document.getElementById('spreadsheet-sync-detail');
  const errorPanel = document.getElementById('spreadsheet-sync-error-panel');

  // サーバー側は受付のみを即座に返し、同期実行はバックグラウンドで行う。
  // そのためボタンのローディングは受付応答と同時に必ず解除され、
  // GASの応答遅延で「回転したまま戻らない」ことは起きない。
  // 実行結果は scheduleSpreadsheetSyncStatusRefresh() の自動更新で表示に追従する。
  _spreadsheetSyncRunning = true;
  _spreadsheetSyncManualError = '';
  setBtnLoading(btn);
  applySpreadsheetSyncButtonState();
  if (statusEl) statusEl.textContent = 'スプレッドシートへ同期を依頼しました...';
  if (detailEl) detailEl.textContent = '同期の結果はこの画面に自動で反映されます。';
  if (errorPanel) errorPanel.style.display = 'none';

  // 最終保険: 万一 fetch が解決しない場合でもローディングを解除する。
  // (通常は server.js が即時応答するため、ここに到達するのは通信異常時のみ)
  const watchdog = setTimeout(() => {
    if (!_spreadsheetSyncRunning) return;
    console.warn('[sync] 手動同期の応答待ちが上限を超えたため、ボタンの状態を解除します');
    _spreadsheetSyncRunning = false;
    // resetBtn() で表示そのものを戻す(ラベルが透明のまま残るのを防ぐ)。
    resetBtn(btn);
    applySpreadsheetSyncButtonState();
  }, SPREADSHEET_SYNC_WATCHDOG_MS);

  try {
    const result = await apiJson('/api/sync-now', { method: 'POST', timeoutMs: SPREADSHEET_SYNC_TIMEOUT_MS });
    await postAudit('手動同期', 'スプレッドシートへの同期を実行しました');
    showToast(result.message || '同期を開始しました');
    // 受付成功。実行結果は自動更新で追従する。
    scheduleSpreadsheetSyncStatusRefresh();
    await loadSpreadsheetSyncStatus();
  } catch (e) {
    _spreadsheetSyncManualError = e.message;
    showToast('スプレッドシート同期に失敗しました: ' + e.message, 'error');
    // サーバー側の最新状態を取得してから、手動エラーを _spreadsheetSyncManualError
    // 経由で renderSpreadsheetSyncStatus に渡して表示する。
    // (直接エラーパネルに書くと loadSpreadsheetSyncStatus で上書きされるため)
    await loadSpreadsheetSyncStatus();
    if (statusEl) statusEl.textContent = '手動同期に失敗しました';
    if (detailEl) detailEl.textContent = '設定とGASの状態を確認してから、もう一度お試しください。';
  } finally {
    clearTimeout(watchdog);
    _spreadsheetSyncRunning = false;
    resetBtn(btn);
    // resetBtn は disabled を無条件に false にするため、
    // 最後に状態から算出した値を適用し直す。
    applySpreadsheetSyncButtonState();
  }
}

/* ============================================================
   データ整合性の確認と修復(view-gas「バックアップ」タブ)

   確認(GET /api/integrity)は読み取り専用、修復(POST /api/integrity/repair)は
   サーバー側(local-db/integrity.js)が既存コードと同一の処理だけを実行する。
   ここでは表示と実行の受け渡しだけを担当し、判定はサーバーに一元化する。
   ============================================================ */
let _integrityRunning = false;
const _INTEGRITY_ICONS = {
  ok: '<svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 4 4L19 6"/></svg>',
  warn: '<svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="13"/><circle cx="12" cy="18" r="1"/></svg>',
  error: '<svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
  skip: '<svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><line x1="5" y1="12" x2="19" y2="12"/></svg>'
};
const _INTEGRITY_COLORS = {
  ok: 'var(--ok-strong)',
  warn: 'var(--warn-strong)',
  error: 'var(--danger-strong)',
  skip: 'var(--text-sub)'
};

function _integrityCheckRow(c) {
  const icon = _INTEGRITY_ICONS[c.status] || _INTEGRITY_ICONS.skip;
  const color = _INTEGRITY_COLORS[c.status] || 'var(--text-sub)';
  const countChip = c.count > 0
    ? ` <span class="chip chip-neutral">${c.count}件</span>`
    : '';
  const samples = (c.samples || [])
    .map(s => Object.values(s).join(' / ')).join('、');
  const hint = (c.status !== 'ok' && c.hint)
    ? `<div class="field-hint" style="margin:2px 0 0;">対処: ${escHtml(c.hint)}</div>`
    : '';
  const autoFix = (c.fixable && c.count > 0)
    ? `<div class="field-hint" style="margin:2px 0 0;color:var(--ok-strong);">「問題を修復」で自動修正できます</div>`
    : '';
  const sampleLine = samples
    ? `<div class="field-hint" style="margin:2px 0 0;">対象: ${escHtml(samples)}</div>`
    : '';
  return `
    <div style="display:flex;gap:10px;align-items:flex-start;padding:10px 12px;background:var(--surface-sunken);border-radius:var(--r-md);">
      <span aria-hidden="true"
        style="flex:none;width:20px;height:20px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:800;color:#fff;background:${color};">${icon}</span>
      <div style="flex:1;min-width:0;">
        <div style="font-weight:700;font-size:13px;">${escHtml(c.label || '')}${countChip}</div>
        <div class="field-hint" style="margin:2px 0 0;">${escHtml(c.message || '')}</div>
        ${autoFix}${hint}${sampleLine}
      </div>
    </div>`;
}

function renderIntegrityResult(res) {
  const statusEl = document.getElementById('integrity-status');
  const resultEl = document.getElementById('integrity-result');
  const repairBtn = document.getElementById('integrity-repair-btn');
  if (!statusEl || !resultEl || !repairBtn) return;

  const summary = res.summary || {};
  const problems = summary.problemCount || 0;
  const checkedAt = res.checkedAt ? new Date(res.checkedAt) : new Date();
  const when = fmtDateTime(checkedAt);
  if (problems === 0) {
    statusEl.textContent = `問題は見つかりませんでした（${when}に確認）`;
    statusEl.style.color = 'var(--ok-strong)';
  } else {
    statusEl.textContent =
      `警告 ${summary.warn || 0} 件・エラー ${summary.error || 0} 件（${when}に確認）`;
    statusEl.style.color = (summary.error || 0) > 0 ? 'var(--danger-strong)' : 'var(--warn-strong)';
  }
  // 自動修復できる問題があるときだけ修復ボタンを有効にする
  repairBtn.disabled = !(summary.fixable > 0);
  resultEl.innerHTML = (res.checks || []).map(_integrityCheckRow).join('');
}

async function runIntegrityCheck(btn) {
  if (_integrityRunning) return;
  _integrityRunning = true;
  const statusEl = document.getElementById('integrity-status');
  const resultEl = document.getElementById('integrity-result');
  const repairBtn = document.getElementById('integrity-repair-btn');
  if (btn) setBtnLoading(btn);
  if (repairBtn) repairBtn.disabled = true;
  if (statusEl) {
    statusEl.textContent = '整合性を確認しています...';
    statusEl.style.color = 'var(--text-sub)';
  }
  try {
    const res = await apiJson('/api/integrity');
    renderIntegrityResult(res);
  } catch (e) {
    if (statusEl) {
      statusEl.textContent = '確認に失敗しました: ' + e.message;
      statusEl.style.color = 'var(--danger-strong)';
    }
    if (resultEl) resultEl.innerHTML = '';
    showToast('整合性の確認に失敗しました: ' + e.message, 'error');
  } finally {
    _integrityRunning = false;
    if (btn) resetBtn(btn);
  }
}

async function runIntegrityRepair(btn) {
  if (_integrityRunning) return;
  const ok = await showConfirm(
    'データ整合性の修復',
    '自動で直すことができる問題だけを修正します。何が修正されているかは、修復後に一覧で確認できます。判断が要される項目は修正せず、対処方法の表示のまま残します。継れますか。',
    { okLabel: '修復する' }
  );
  if (!ok) return;

  _integrityRunning = true;
  const msgEl = document.getElementById('integrity-repair-msg');
  const checkBtn = document.getElementById('integrity-check-btn');
  if (btn) setBtnLoading(btn);
  if (checkBtn) checkBtn.disabled = true;
  if (msgEl) {
    msgEl.textContent = '修復しています...';
    msgEl.style.color = 'var(--text-sub)';
  }
  try {
    const res = await apiJson('/api/integrity/repair', { method: 'POST' });
    const actions = res.actions || [];
    const summary = actions.length > 0
      ? actions.map(a => `${a.label}: ${a.fixed}件`).join(' / ')
      : '自動修復できる問題はありませんでした';
    await postAudit('データ整合性の修復', summary);
    renderIntegrityResult(res);
    if (msgEl) {
      msgEl.textContent = actions.length > 0 ? `修復しました — ${summary}` : summary;
      msgEl.style.color = actions.length > 0 ? 'var(--ok-strong)' : 'var(--text-sub)';
    }
    showToast(actions.length > 0
      ? '整合性の修復が完了しました'
      : '自動修復できる問題はありませんでした');
  } catch (e) {
    if (msgEl) {
      msgEl.textContent = '修復に失敗しました: ' + e.message;
      msgEl.style.color = 'var(--danger-strong)';
    }
    showToast('修復に失敗しました: ' + e.message, 'error');
  } finally {
    _integrityRunning = false;
    if (btn) resetBtn(btn);
    if (checkBtn) checkBtn.disabled = false;
  }
}

async function runManualBackup() {
  const msgEl = document.getElementById('backup-status-msg');
  msgEl.textContent = 'バックアップを作成しています...';
  try {
    const res = await apiJson('/backups/run', { method: 'POST' });
    await postAudit('バックアップ', `手動バックアップを作成: ${res.filename || ''}`);
    msgEl.textContent = 'バックアップを作成しました';
    msgEl.style.color = 'var(--ok-strong)';
    await loadBackupsView();
  } catch (e) {
    msgEl.textContent = '作成に失敗しました: ' + e.message;
    msgEl.style.color = 'var(--danger-strong)';
  }
}

async function restoreDatabaseBackup(name, location, btn) {
  const firstConfirm = await showConfirm(
    'データベースを復元',
    `「${name}」の内容で現在のデータベース全体を置き換えます。復元後、復元時点より新しい記録は失われます。復元前のDBは自動バックアップされます。続けますか？`,
    { okLabel: '次へ進む' }
  );
  if (!firstConfirm) return;

  const secondConfirm = await showConfirm(
    '復元してサーバーを再起動',
    '現在と選択したバックアップの両方に貸出中・準備中の記録がない場合のみ実行できます。復元中は操作できず、サーバーが再起動します。実行しますか？',
    { okLabel: '復元して再起動' }
  );
  if (!secondConfirm) return;

  setBtnLoading(btn);
  const msgEl = document.getElementById('backup-status-msg');
  msgEl.textContent = '復元前バックアップとデータベースを検証しています...';
  msgEl.style.color = 'var(--text-sub)';
  try {
    const result = await apiJson('/backups/restore', {
      method: 'POST',
      body: JSON.stringify({ name, location })
    });
    msgEl.textContent = `復元前の退避先: ${result.safetyBackupFilename || 'バックアップ一覧を確認してください'}。サーバーを再起動しています...`;
    msgEl.style.color = 'var(--warn-strong)';
    showToast('データベースを復元しました。サーバーの再起動を待っています。');
    setTimeout(() => window.location.reload(), 5000);
  } catch (e) {
    msgEl.textContent = `復元できませんでした: ${e.message}`;
    msgEl.style.color = 'var(--danger-strong)';
    showToast('データベースを復元できませんでした: ' + e.message, 'error');
  } finally {
    resetBtn(btn);
  }
}

async function deleteBackup(name, location, btn) {
  const ok = await showConfirm('バックアップを削除', `「${name}」を削除します。この操作は取り消せません。`, { okLabel: '削除する' });
  if (!ok) return;
  setBtnLoading(btn);
  try {
    const qs = '?name=' + encodeURIComponent(name) + (location ? '&location=' + encodeURIComponent(location) : '');
    await apiJson('/backups' + qs, { method: 'DELETE' });
    await postAudit('バックアップ', `バックアップを削除: ${name}`);
    showToast('削除しました');
    await loadBackupsView();
  } catch (e) {
    showToast('削除に失敗しました: ' + e.message, 'error');
  } finally {
    resetBtn(btn);
  }
}

/* ============================================================
   DBバックアップ(.db)の中身を確認する
   ------------------------------------------------------------
   バックアップファイルを読み取り専用で開き、各テーブルの件数と
   代表的なテーブルの直近レコードをプレビュー表示する。
   稼働中のapp.dbには一切触れない。
   ============================================================ */
function _dbBackupPreviewTable(rows, columns) {
  if (!rows || !rows.length) {
    return '<p class="text-sub" style="font-size:12px;">データがありません</p>';
  }
  const head = columns.map(c => `<th>${escHtml(c.label)}</th>`).join('');
  const body = rows.map(r => {
    const cells = columns.map(c => {
      let v = r[c.key];
      if (c.type === 'datetime' && v) v = fmtDateTime(v);
      if (v === undefined || v === null || v === '') v = c.emptyText || '—';
      return `<td>${escHtml(String(v))}</td>`;
    }).join('');
    return `<tr>${cells}</tr>`;
  }).join('');
  return `<table class="table" style="font-size:12px;"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

async function inspectBackupUI(name, location, btn) {
  openDialog('db-backup-inspect-overlay');
  document.getElementById('db-backup-inspect-title').textContent = `バックアップの中身: ${name}`;
  const bodyEl = document.getElementById('db-backup-inspect-body');
  bodyEl.innerHTML = '<p class="text-sub">読み込み中...</p>';
  if (btn) setBtnLoading(btn);
  try {
    const qs = '?name=' + encodeURIComponent(name) + (location ? '&location=' + encodeURIComponent(location) : '');
    const res = await apiJson('/backups/inspect' + qs);
    const c = res.counts || {};
    const s = res.settings;
    const p = res.preview || {};

    const countChip = (label, value) => `
      <div style="background:var(--surface-sunken);border-radius:var(--r-md);padding:8px 12px;min-width:120px;">
        <div class="text-sub" style="font-size:11.5px;">${escHtml(label)}</div>
        <div style="font-size:18px;font-weight:600;">${value === null || value === undefined ? '—' : value}${typeof value === 'number' ? '件' : ''}</div>
      </div>`;

    const countsHtml = `
      <div style="display:flex;flex-wrap:wrap;gap:8px;">
        ${countChip('貸出中', c.activeLoans)}
        ${countChip('貸出履歴（累計）', c.history)}
        ${countChip('ブラックリスト', c.blacklist)}
        ${countChip('ユーザー管理', c.users)}
        ${countChip('故障中', c.failuresOpen)}
        ${countChip('故障履歴（累計）', c.failuresTotal)}
        ${countChip('メール送信待ち', c.emailQueuePending)}
        ${countChip('メール送信済み', c.emailQueueSent)}
      </div>
      <p class="text-sub" style="font-size:12px;margin-top:8px;">設定の最終更新: ${s && s.updatedAt ? fmtDateTime(s.updatedAt) : '不明'}${s && s.updatedBy ? `（${escHtml(s.updatedBy)}）` : ''}</p>
    `;

    const activeLoansTable = _dbBackupPreviewTable(p.activeLoans, [
      { key: 'name', label: '氏名' }, { key: 'device_id', label: '端末番号' },
      { key: 'email', label: 'メール' }, { key: 'checkout_time', label: '貸出日時', type: 'datetime' }
    ]);
    const historyTable = _dbBackupPreviewTable(p.history, [
      { key: 'name', label: '氏名' }, { key: 'device_id', label: '端末番号' },
      { key: 'checkout_time', label: '貸出日時', type: 'datetime' },
      { key: 'return_time', label: '返却日時', type: 'datetime', emptyText: '未返却' },
      { key: 'status', label: '状態' }
    ]);
    const blacklistTable = _dbBackupPreviewTable(p.blacklist, [
      { key: 'name', label: '氏名' }, { key: 'email', label: 'メール' }, { key: 'reason', label: '理由' },
      { key: 'created_at', label: '登録日時', type: 'datetime' }, { key: 'expiry', label: '期限', emptyText: '無期限' }
    ]);
    const failuresTable = _dbBackupPreviewTable(p.failuresOpen, [
      { key: 'device_id', label: '端末番号' }, { key: 'name', label: '報告者' },
      { key: 'reported_at', label: '報告日時', type: 'datetime' }, { key: 'status', label: '状態' }
    ]);

    bodyEl.innerHTML = `
      ${countsHtml}
      <details style="margin-top:10px;"><summary style="cursor:pointer;font-weight:600;font-size:13px;">貸出中（最新10件）</summary><div style="margin-top:6px;">${activeLoansTable}</div></details>
      <details style="margin-top:10px;"><summary style="cursor:pointer;font-weight:600;font-size:13px;">貸出履歴（最新10件）</summary><div style="margin-top:6px;">${historyTable}</div></details>
      <details style="margin-top:10px;"><summary style="cursor:pointer;font-weight:600;font-size:13px;">ブラックリスト（最新10件）</summary><div style="margin-top:6px;">${blacklistTable}</div></details>
      <details style="margin-top:10px;"><summary style="cursor:pointer;font-weight:600;font-size:13px;">故障中（最新10件）</summary><div style="margin-top:6px;">${failuresTable}</div></details>
    `;
  } catch (e) {
    bodyEl.innerHTML = `<p class="text-sub">中身の取得に失敗しました: ${escHtml(e.message)}</p>`;
  } finally {
    if (btn) resetBtn(btn);
  }
}

/* ============================================================
   使用統計
   ※履歴が多い場合の重さについては将来的な改善課題として
   サーバー側に集計エンドポイントを設けることが望ましい。
   ここではクライアント集計件数に上限を設けて過負荷を避ける。
   ============================================================ */
let gradeClassUsageRequestId = 0;

async function loadGradeClassUsage() {
  const status = document.getElementById('grade-class-usage-status');
  const body = document.getElementById('grade-class-usage-body');
  const range = document.getElementById('grade-class-usage-range');
  if (!status || !body || !range) return;

  const requestId = ++gradeClassUsageRequestId;
  status.textContent = '学年・学級別の利用状況を集計しています。';
  try {
    const days = range.value;
    if (!['30', '90', '365'].includes(days)) {
      throw new Error('集計期間を選び直してください。');
    }
    const result = await apiJson(`/api/usage/grade-class?days=${encodeURIComponent(days)}`);
    if (!result || result.ok !== true || !Array.isArray(result.rows) ||
        typeof result.from !== 'string' || typeof result.to !== 'string') {
      throw new Error('集計結果を正しく読み込めませんでした。');
    }
    if (requestId !== gradeClassUsageRequestId || range.value !== days) return;
    if (shouldDeferViewRender(document.getElementById('view-stats'))) return;

    body.replaceChildren();
    if (result.rows.length === 0) {
      const row = document.createElement('tr');
      const cell = document.createElement('td');
      cell.colSpan = 7;
      cell.textContent = 'この期間に貸出記録はありません。';
      row.appendChild(cell);
      body.appendChild(row);
    } else {
      for (const item of result.rows) {
        const row = document.createElement('tr');
        const month = /^(\d{4})-(\d{2})$/.exec(String(item.month || ''));
        const values = [
          month ? `${Number(month[1])}年${Number(month[2])}月` : item.month,
          item.grade,
          item.className,
          item.checkoutCount,
          item.borrowerCount,
          item.returnedCount,
          item.overdueReturnCount
        ];
        for (const value of values) {
          const cell = document.createElement('td');
          cell.textContent = value == null ? '' : String(value);
          row.appendChild(cell);
        }
        body.appendChild(row);
      }
    }
    status.textContent = `${fmtDate(result.from)} ～ ${fmtDate(result.to)} の集計（${result.rows.length}区分）。利用者数は出席番号の登録がある利用者を月・学年・学級ごとに重複なく数えています。`;
  } catch (error) {
    if (requestId !== gradeClassUsageRequestId) return;
    body.replaceChildren();
    status.textContent = `学年・学級別の利用状況を取得できませんでした: ${error.message}`;
  }
}

async function loadStats() {
  loadGradeClassUsage();
  try {
    const res = await gasAction('getHistory');
    if (shouldDeferViewRender(document.getElementById('view-stats'))) return;
    const all = (res && res.history) || [];
    const history = all.slice(-5000); // 過負荷防止のため直近5000件に制限

    const now = new Date();
    const todayStr = now.toDateString();
    const weekAgo = new Date(now.getTime() - 7 * 86400000);
    const monthAgo = new Date(now.getTime() - 30 * 86400000);

    let todayCount = 0, weekCount = 0, monthCount = 0;
    const hourly = new Array(24).fill(0);
    const dailyMap = {};

    history.forEach(h => {
      const d = new Date(h.checkoutTime);
      if (isNaN(d.getTime())) return;
      if (d.toDateString() === todayStr) todayCount++;
      if (d >= weekAgo) weekCount++;
      if (d >= monthAgo) {
        monthCount++;
        hourly[d.getHours()]++;
      }
      const dayKey = _localDateInputValue(d);
      dailyMap[dayKey] = (dailyMap[dayKey] || 0) + 1;
    });

    document.getElementById('stats-today-loans').textContent = todayCount;
    document.getElementById('stats-week-loans').textContent = weekCount;
    document.getElementById('stats-month-loans').textContent = monthCount;

    document.getElementById('stats-overdue-count').textContent = history.filter(h => h.status === '延滞返却').length;

    renderBarChart('stats-hourly-bars', 'stats-hourly-labels', 'stats-hourly-detail', hourly.map((v, i) => ({
      label: i % 3 === 0 ? String(i) : '',
      detailLabel: `${i}時`,
      value: v
    })));

    const days = [];
    for (let i = 13; i >= 0; i--) {
      const d = new Date(now);
      d.setDate(now.getDate() - i);
      const key = _localDateInputValue(d);
      days.push({ label: `${d.getMonth() + 1}月${d.getDate()}日`, value: dailyMap[key] || 0 });
    }
    renderBarChart('stats-daily-bars', 'stats-daily-labels', 'stats-daily-detail', days);
  } catch (e) {
    showToast('統計の取得に失敗しました: ' + e.message, 'error');
  }
}

let analyticsSummaryRequestId = 0;
let analyticsLogRequestId = 0;
let analyticsDiagnosticsLoaded = false;
let analyticsDiagnosticsLoading = false;
let analyticsLogPage = 1;
let analyticsLogLastLoadedAt = 0;
let analyticsLogLastRange = '';
const ANALYTICS_EVENT_LABELS = {
  server_started: 'サーバー起動',
  storage_target_changed: '保存先変更',
  recording_finalized: '録画確定',
  recording_pruned: '録画整理',
  local_action: 'ローカル操作',
  backup_completed: 'バックアップ',
  sync_completed: '同期',
  api_error: 'APIエラー',
  storage_capacity: '保存容量',
  analytics_spool_migrated: '分析ログ移行'
};
const ANALYTICS_ERROR_LABELS = {
  http_4xx: 'HTTP 4xx',
  http_5xx: 'HTTP 5xx',
  timeout: 'タイムアウト',
  network: '通信エラー',
  invalid_response: '応答形式エラー',
  internal: 'サーバー内部エラー',
  storage: '保存エラー',
  unknown: 'その他'
};

const ANALYTICS_LOG_SOURCE_LABELS = {
  server: 'サーバー',
  analytics: '分析イベント'
};
// サーバー側が英語キーで記録する古い操作ログも日本語で表示する。
const ANALYTICS_LOG_FIELD_LABELS = {
  action: '操作',
  outcome: '結果',
  component: '機能',
  category: 'エラー分類',
  statusCode: 'HTTP',
  trigger: '実行方法',
  retryCount: '再試行',
  kind: '種別',
  reason: '理由',
  target: '保存先',
  level: '容量状態',
  count: '件数',
  sizeBytes: 'サイズ',
  freeBytes: '空き容量',
  totalBytes: '総容量'
};
const ANALYTICS_LOG_VALUE_LABELS = {
  success: '成功',
  failure: '失敗',
  skipped: 'スキップ',
  queued: '待機中',
  auto: '自動',
  manual: '手動',
  scheduled: '定期実行',
  network: '通信エラー',
  timeout: 'タイムアウト',
  invalid_response: '応答形式エラー',
  http_4xx: 'HTTP 4xx',
  http_5xx: 'HTTP 5xx',
  internal: 'サーバー内部',
  local_api: 'ローカルAPI',
  recording: '録画',
  backup: 'バックアップ',
  sync: '同期',
  storage: '保存領域',
  external: '外部ストレージ',
  normal: '正常',
  warning: '警告',
  critical: '危険',
  paused: '停止中',
  retention: '保持期限',
  capacity: '容量上限',
  orphan: '孤立データ'
};

function analyticsLogStatusLabel(level, entry) {
  const normalizedLevel = String(level || '').trim().toUpperCase();
  if (normalizedLevel === 'ERROR' || normalizedLevel === 'FATAL' || level === 'エラー') return 'エラー';
  if (normalizedLevel === 'WARN' || normalizedLevel === 'WARNING' || level === '警告') return '警告';
  if (entry && (entry.event === 'api_error' || entry.outcome === 'failure')) return 'エラー';
  if (entry && (entry.outcome === 'warning' || entry.level === 'warning')) return '警告';
  const text = [entry && entry.message, entry && entry.detail, entry && entry.action].filter(Boolean).join(' ');
  if (/警告|warning|warn/i.test(text)) return '警告';
  return /エラー|失敗|error|failed/i.test(text) ? 'エラー' : '情報';
}

function _localDateInputValue(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

/* 日付グループ用ユーティリティ（操作ログ・システムログで共用） */
function _auditDateGroup(ts) {
  if (!ts) return '日時不明';
  const d = new Date(ts);
  if (isNaN(d)) return '日時不明';
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
  const day = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  if (day.getTime() === today.getTime()) return '今日';
  if (day.getTime() === yesterday.getTime()) return '昨日';
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

// ログ一覧の期間指定を組み立てる。ログの集計期間（analytics-range）とは独立して、
// 「今日」「昨日」「直近N日」「日付・時刻の指定」を選べるようにする。
function analyticsLogPeriodParams() {
  const periodEl = document.getElementById('analytics-log-period');
  const period = periodEl ? periodEl.value : '30';
  if (period === 'custom') {
    return {
      from: (document.getElementById('analytics-log-from-date')?.value || '').trim(),
      to: (document.getElementById('analytics-log-to-date')?.value || '').trim(),
      fromTime: (document.getElementById('analytics-log-from-time')?.value || '').trim(),
      toTime: (document.getElementById('analytics-log-to-time')?.value || '').trim()
    };
  }
  if (period === 'today' || period === 'yesterday') {
    const date = new Date();
    if (period === 'yesterday') date.setDate(date.getDate() - 1);
    const value = _localDateInputValue(date);
    return { from: value, to: value };
  }
  return { days: period };
}

function onAnalyticsLogPeriodChange() {
  const periodEl = document.getElementById('analytics-log-period');
  const customWrap = document.getElementById('analytics-log-custom');
  const custom = !!periodEl && periodEl.value === 'custom';
  if (customWrap) customWrap.hidden = !custom;
  if (custom) {
    const fromEl = document.getElementById('analytics-log-from-date');
    const toEl = document.getElementById('analytics-log-to-date');
    if (fromEl && toEl && !fromEl.value && !toEl.value) {
      const today = new Date();
      const fromValue = _localDateInputValue(new Date(today.getTime() - 6 * 86400000));
      const toValue = _localDateInputValue(today);
      if (window.setAdminFilterDateValue) {
        window.setAdminFilterDateValue(fromEl, fromValue);
        window.setAdminFilterDateValue(toEl, toValue);
      } else {
        fromEl.value = fromValue;
        toEl.value = toValue;
      }
    }
  }
  loadAnalyticsLogEntries({ resetPage: true, force: true });
}

function analyticsLogCompactMessage(entry) {
  const rawMessage = String(entry.message || entry.msg || entry.raw || '').trim();
  if (entry.source === 'server') {
    return (rawMessage || String(entry.detail || 'メッセージなし')).slice(0, 4000);
  }

  const eventLabel = entry.event
    ? (ANALYTICS_EVENT_LABELS[entry.event] || String(entry.event))
    : '';
  const actionLabel = entry.action
    ? `操作: ${ANALYTICS_LOG_VALUE_LABELS[entry.action] || entry.action}`
    : '';
  const categoryLabel = entry.category
    ? (ANALYTICS_ERROR_LABELS[entry.category] || String(entry.category))
    : '';
  const heading = eventLabel || actionLabel || categoryLabel || '分析イベント';
  const extras = [];
  if (categoryLabel && categoryLabel !== heading) extras.push(categoryLabel);
  if (entry.outcome) extras.push(ANALYTICS_LOG_VALUE_LABELS[entry.outcome] || String(entry.outcome));
  if (entry.statusCode !== undefined && entry.statusCode !== null && entry.statusCode !== '') {
    extras.push(`HTTP ${entry.statusCode}`);
  }
  const detail = String(entry.detail || rawMessage || '').trim();
  const summary = [heading, ...extras].join(' / ');
  return (detail && detail !== heading && !summary.includes(detail)
    ? `${summary} — ${detail}`
    : summary).slice(0, 4000);
}

function renderAnalyticsLogEntries(result) {
  const list = document.getElementById('analytics-log-list');
  const status = document.getElementById('analytics-log-status');
  const pageLabel = document.getElementById('analytics-log-page-label');
  const previous = document.getElementById('analytics-log-prev');
  const next = document.getElementById('analytics-log-next');
  if (!list || !status || !pageLabel || !previous || !next) return;

  list.replaceChildren();
  list.setAttribute('aria-busy', 'false');
  const logs = Array.isArray(result.logs) ? result.logs : [];
  const counts = { error: 0, warning: 0, info: 0 };
  if (logs.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'analytics-log-empty';
    empty.setAttribute('role', 'status');
    empty.textContent = '条件に一致するログはありません。期間・種別・重要度を変更して再検索してください。';
    list.append(empty);
  }

  logs.forEach(entry => {
    const statusLabel = analyticsLogStatusLabel(entry.level, entry);
    const severity = statusLabel === 'エラー' ? 'error'
      : statusLabel === '警告' ? 'warning' : 'info';
    counts[severity] += 1;

    const item = document.createElement('div');
    item.className = `analytics-log-line is-${severity}`;
    item.setAttribute('role', 'listitem');

    const timestamp = document.createElement('time');
    timestamp.className = 'analytics-log-line-time';
    const parsedDate = new Date(entry.timestamp);
    if (Number.isNaN(parsedDate.getTime())) {
      timestamp.textContent = '日時不明';
    } else {
      const pad = value => String(value).padStart(2, '0');
      const dateText = `${parsedDate.getFullYear()}年${parsedDate.getMonth() + 1}月${parsedDate.getDate()}日`;
      const timeText = `${pad(parsedDate.getHours())}:${pad(parsedDate.getMinutes())}:${pad(parsedDate.getSeconds())}`;
      timestamp.dateTime = parsedDate.toISOString();
      timestamp.textContent = `${dateText} ${timeText}`;
    }

    const level = document.createElement('span');
    level.className = `analytics-log-line-level is-${severity}`;
    level.textContent = severity === 'error' ? 'エラー' : severity === 'warning' ? '警告' : '情報';

    const source = document.createElement('span');
    source.className = 'analytics-log-line-source';
    source.textContent = entry.source === 'server' ? 'サーバー' : entry.source === 'analytics' ? '分析' : 'その他';

    const message = document.createElement('span');
    message.className = 'analytics-log-line-message';
    message.textContent = analyticsLogCompactMessage(entry);

    item.append(timestamp, level, source, message);
    list.append(item);
  });

  const pagination = result.pagination;
  const range = result.range;
  const formatRangeDate = value => value ? fmtDate(value) : '日付不明';
  const fromTime = range.fromTime && range.fromTime !== '00:00' ? ` ${range.fromTime}` : '';
  const toTime = range.toTime && range.toTime !== '23:59' ? ` ${range.toTime}` : '';
  const pageCountLabel = pagination.pageCount > 0 ? `${pagination.page} / ${pagination.pageCount}ページ` : '0 / 0ページ';
  status.textContent = `${formatRangeDate(range.from)}${fromTime} – ${formatRangeDate(range.to)}${toTime}　|　${pagination.total.toLocaleString('ja-JP')}件中 ${logs.length.toLocaleString('ja-JP')}件を表示（${pageCountLabel}）`;
  pageLabel.textContent = pageCountLabel;
  previous.disabled = pagination.page <= 1;
  next.disabled = pagination.page >= pagination.pageCount;

  const statValues = {
    'analytics-log-stat-total': pagination.total,
    'analytics-log-stat-error': counts.error,
    'analytics-log-stat-warning': counts.warning,
    'analytics-log-stat-info': counts.info,
    'analytics-log-line-count': `${logs.length.toLocaleString('ja-JP')}行`
  };
  Object.entries(statValues).forEach(([id, value]) => {
    const target = document.getElementById(id);
    if (target) target.textContent = typeof value === 'number' ? value.toLocaleString('ja-JP') : value;
  });
}

function setAnalyticsLogRangeValidation(message) {
  const error = document.getElementById('analytics-log-range-error');
  const invalid = Boolean(message);
  if (error) {
    error.hidden = !invalid;
    error.textContent = message || '';
  }
  [
    'analytics-log-from-date', 'analytics-log-to-date',
    'analytics-log-from-time', 'analytics-log-to-time'
  ].forEach(id => {
    const input = document.getElementById(id);
    if (input) input.setAttribute('aria-invalid', String(invalid));
    if (input && input._flatpickr && input._flatpickr.altInput) {
      input._flatpickr.altInput.setAttribute('aria-invalid', String(invalid));
    }
  });
}

function resetAnalyticsLogResults(emptyMessage) {
  const list = document.getElementById('analytics-log-list');
  if (list) {
    list.replaceChildren();
    list.setAttribute('aria-busy', 'false');
    if (emptyMessage) {
      const empty = document.createElement('div');
      empty.className = 'analytics-log-empty';
      empty.setAttribute('role', 'status');
      empty.textContent = emptyMessage;
      list.append(empty);
    }
  }
  const values = {
    'analytics-log-stat-total': '0',
    'analytics-log-stat-error': '0',
    'analytics-log-stat-warning': '0',
    'analytics-log-stat-info': '0',
    'analytics-log-line-count': '0行',
    'analytics-log-page-label': '0 / 0ページ'
  };
  Object.entries(values).forEach(([id, value]) => {
    const target = document.getElementById(id);
    if (target) target.textContent = value;
  });
  const previous = document.getElementById('analytics-log-prev');
  const next = document.getElementById('analytics-log-next');
  if (previous) previous.disabled = true;
  if (next) next.disabled = true;
}

async function loadAnalyticsLogEntries(options) {
  options = options || {};
  const status = document.getElementById('analytics-log-status');
  const refresh = document.getElementById('analytics-logs-refresh-btn');
  const sourceEl = document.getElementById('analytics-log-source');
  const levelEl = document.getElementById('analytics-log-level');
  const searchEl = document.getElementById('analytics-log-search');
  if (!status || !sourceEl || !levelEl || !searchEl) return;

  const period = analyticsLogPeriodParams();
  const customWrap = document.getElementById('analytics-log-custom');
  if (customWrap) customWrap.hidden = period.from === undefined;
  if (period.from === undefined) setAnalyticsLogRangeValidation('');

  if (period.from !== undefined) {
    if (!period.from || !period.to) {
      ++analyticsLogRequestId;
      analyticsLogLastLoadedAt = 0;
      resetBtn(refresh);
      const message = '開始日と終了日を指定してください。';
      status.textContent = message;
      status.classList.add('is-error');
      setAnalyticsLogRangeValidation(message);
      resetAnalyticsLogResults(message);
      return;
    }
    if (period.from > period.to || (period.from === period.to
      && period.fromTime && period.toTime && period.fromTime > period.toTime)) {
      ++analyticsLogRequestId;
      analyticsLogLastLoadedAt = 0;
      resetBtn(refresh);
      const message = '開始日時は終了日時より前にしてください。';
      status.textContent = message;
      status.classList.add('is-error');
      setAnalyticsLogRangeValidation(message);
      resetAnalyticsLogResults(message);
      return;
    }
  }

  setAnalyticsLogRangeValidation('');
  const filterKey = JSON.stringify({
    period,
    source: sourceEl.value,
    level: levelEl.value,
    q: searchEl.value.trim()
  });
  const rangeChanged = analyticsLogLastRange !== filterKey;
  if (options.resetPage || rangeChanged) analyticsLogPage = 1;
  if (!options.force && !rangeChanged && Date.now() - analyticsLogLastLoadedAt < 30000) return;

  const requestId = ++analyticsLogRequestId;
  analyticsLogLastLoadedAt = Date.now();
  analyticsLogLastRange = filterKey;
  setBtnLoading(refresh);
  status.textContent = 'ログ一覧を読み込んでいます…';
  status.classList.remove('is-error');
  const logList = document.getElementById('analytics-log-list');
  if (logList) logList.setAttribute('aria-busy', 'true');
  const params = new URLSearchParams({
    page: String(analyticsLogPage),
    source: sourceEl.value,
    level: levelEl.value,
    q: searchEl.value.trim()
  });
  if (period.from !== undefined) {
    params.set('from', period.from);
    params.set('to', period.to);
    if (period.fromTime) params.set('fromTime', period.fromTime);
    if (period.toTime) params.set('toTime', period.toTime);
  } else {
    params.set('days', period.days);
  }
  try {
    const result = await apiJson(`/api/analytics/logs?${params.toString()}`, { timeoutMs: 20000 });
    if (requestId !== analyticsLogRequestId) return;
    if (!result || !Array.isArray(result.logs) || !result.pagination || !result.range
      || !Number.isSafeInteger(result.pagination.total) || !Number.isSafeInteger(result.pagination.pageCount)) {
      throw new Error('ログ一覧の形式が正しくありません。');
    }
    analyticsLogPage = result.pagination.page;
    renderAnalyticsLogEntries(result);
  } catch (error) {
    if (requestId !== analyticsLogRequestId) return;
    analyticsLogLastLoadedAt = 0;
    status.textContent = error && error.message
      ? `ログ一覧の取得に失敗しました: ${error.message}`
      : 'ログ一覧の取得に失敗しました。時間をおいて再度お試しください。';
    status.classList.add('is-error');
    resetAnalyticsLogResults('ログを取得できませんでした。条件を見直すか、更新を試してください。');
  } finally {
    if (requestId === analyticsLogRequestId) resetBtn(refresh);
  }
}

function changeAnalyticsLogPage(delta) {
  const page = analyticsLogPage + delta;
  if (page < 1) return;
  analyticsLogPage = page;
  loadAnalyticsLogEntries({ force: true });
}

async function loadAnalyticsSummary() {
  const status = document.getElementById('analytics-summary-status');
  const range = document.getElementById('analytics-range');
  const refresh = document.getElementById('analytics-refresh-btn');
  const summaryCard = document.getElementById('analytics-summary-card');
  if (!status || !range) return false;

  const requestId = ++analyticsSummaryRequestId;
  if (summaryCard) summaryCard.setAttribute('aria-busy', 'true');
  range.disabled = true;
  setBtnLoading(refresh);
  status.textContent = '分析データを読み込んでいます…';
  status.style.color = '';

  try {
    const result = await apiJson(`/api/analytics/summary?days=${encodeURIComponent(range.value)}`, { timeoutMs: 15000 });
    if (requestId !== analyticsSummaryRequestId) return;
    if (!result || !result.summary || !Array.isArray(result.summary.daily)) {
      throw new Error('分析データの形式が正しくありません。');
    }
    renderAnalyticsSummary(result.summary);
    renderAnalyticsCompleteness(result.loggingStatus);
    status.textContent = result.summary.total
      ? `${result.summary.from} 〜 ${result.summary.to} の分析結果`
      : 'この期間に表示できる分析データはありません。';
    analyticsDiagnosticsLoaded = true;
    return true;
  } catch (error) {
    if (requestId !== analyticsSummaryRequestId) return;
    status.textContent = error && error.message
      ? error.message
      : '分析データを読み込めませんでした。時間をおいて再度お試しください。';
    status.style.color = 'var(--danger-strong)';
    analyticsDiagnosticsLoaded = false;
    clearAnalyticsSummary();
    return false;
  } finally {
    if (requestId === analyticsSummaryRequestId) {
      range.disabled = false;
      resetBtn(refresh);
      if (summaryCard) summaryCard.setAttribute('aria-busy', 'false');
    }
  }
}

function clearAnalyticsSummary() {
  for (const id of ['analytics-summary-totals', 'analytics-event-breakdown', 'analytics-error-breakdown', 'analytics-status-breakdown', 'analytics-daily-chart', 'analytics-daily-axis', 'analytics-daily-labels', 'analytics-daily-insights', 'analytics-daily-body']) {
    const element = document.getElementById(id);
    if (element) element.replaceChildren();
  }
  const recordCount = document.getElementById('analytics-daily-record-count');
  if (recordCount) recordCount.textContent = '— 日分';
  const completeness = document.getElementById('analytics-completeness-status');
  if (completeness) completeness.textContent = '記録状況を取得できませんでした。分析値が不完全な可能性があります。';
}

function analyticsCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function renderAnalyticsSummary(summary) {
  const totals = document.getElementById('analytics-summary-totals');
  totals.replaceChildren();
  const totalEvents = analyticsCount(summary.total);
  const successCount = analyticsCount(summary.outcomes && summary.outcomes.success);
  const failureCount = analyticsCount(summary.outcomes && summary.outcomes.failure);
  const apiErrorCount = analyticsCount(summary.events && summary.events.api_error);
  [
    ['全イベント', totalEvents],
    ['操作成功', successCount],
    ['操作失敗', failureCount],
    ['APIエラー', apiErrorCount]
  ].forEach(([label, count]) => {
    const tile = document.createElement('div');
    tile.className = 'tile';
    const title = document.createElement('span');
    title.className = 'tile-label';
    title.textContent = label;
    const value = document.createElement('div');
    value.className = 'tile-value';
    value.textContent = count.toLocaleString('ja-JP');
    tile.append(title, value);
    totals.append(tile);
  });

  renderAnalyticsBreakdown('analytics-event-breakdown', summary.events, ANALYTICS_EVENT_LABELS);
  renderAnalyticsBreakdown('analytics-error-breakdown', summary.errorCategories, ANALYTICS_ERROR_LABELS);
  renderAnalyticsBreakdown('analytics-status-breakdown', summary.statusCodes, {}, 'HTTP ');
  renderAnalyticsDaily(summary.daily);
}

function renderAnalyticsCompleteness(loggingStatus) {
  const target = document.getElementById('analytics-completeness-status');
  if (!target) return;
  const dropped = analyticsCount(loggingStatus && loggingStatus.droppedEvents);
  const localOnly = Boolean(loggingStatus && loggingStatus.localOnly);
  const retentionDays = analyticsCount(loggingStatus && loggingStatus.retentionDays) || 30;
  const pending = Boolean(loggingStatus && loggingStatus.pendingSpool);
  const errorCode = loggingStatus && typeof loggingStatus.lastErrorCode === 'string'
    ? loggingStatus.lastErrorCode
    : '';
  target.style.color = dropped || errorCode ? 'var(--danger-strong)' : '';
  if (localOnly) {
    const policy = `保守用の技術ログは端末内部に最大${retentionDays}日・50MiB保存し、USB/SDには保存しません。`;
    if (dropped) {
      target.textContent = `${policy} このサーバー稼働中に記録できなかったイベントが ${dropped.toLocaleString('ja-JP')} 件あります。`;
    } else if (errorCode) {
      target.textContent = `${policy} 記録処理で問題が検知されました。`;
    } else {
      target.textContent = policy;
    }
    return;
  }
  if (dropped) {
    target.textContent = `このサーバー稼働中に記録できなかった分析イベントが ${dropped.toLocaleString('ja-JP')} 件あります。表示件数は実際より少ない可能性があります。`;
  } else if (pending) {
    target.textContent = '一部の分析ログは内部一時領域にあります。集計には含まれていますが、外部ストレージへの移行待ちです。';
  } else if (errorCode) {
    target.textContent = '分析ログの記録で問題が検知されました。表示件数が不完全な可能性があります。';
  } else {
    target.textContent = 'このサーバー稼働中に記録漏れは検知されていません。再起動前の記録状況は含みません。';
  }
}

function renderAnalyticsBreakdown(targetId, counts, labels, labelPrefix = '') {
  const target = document.getElementById(targetId);
  target.replaceChildren();
  const entries = Object.entries(counts || {}).filter(([, count]) => analyticsCount(count) > 0);
  if (!entries.length) {
    const empty = document.createElement('p');
    empty.className = 'analytics-breakdown-empty';
    empty.textContent = '該当する記録はありません。';
    target.append(empty);
    return;
  }
  const list = document.createElement('div');
  list.className = 'analytics-breakdown-list';
  entries.sort((a, b) => analyticsCount(b[1]) - analyticsCount(a[1]));
  const maxCount = analyticsCount(entries[0][1]);
  const total = entries.reduce((s, [, c]) => s + analyticsCount(c), 0);
  entries.forEach(([key, count]) => {
    const c = analyticsCount(count);
    const pct = maxCount > 0 ? Math.max(2, Math.round((c / maxCount) * 100)) : 0;
    const pctOfTotal = total > 0 ? ((c / total) * 100).toFixed(1) : '0.0';
    const row = document.createElement('div');
    row.className = 'analytics-breakdown-row';
    row.innerHTML = `
      <div class="analytics-breakdown-row-top">
        <span class="analytics-breakdown-label">${escHtml(labelPrefix ? `${labelPrefix}${key}` : labels[key] || 'その他')}</span>
        <span class="analytics-breakdown-value">${c.toLocaleString('ja-JP')}<span class="analytics-breakdown-pct">${pctOfTotal}%</span></span>
      </div>
      <div class="analytics-breakdown-bar-bg"><div class="analytics-breakdown-bar-fill" style="width:${pct}%"></div></div>`;
    list.append(row);
  });
  target.append(list);
}

function renderAnalyticsDaily(daily) {
  const chart = document.getElementById('analytics-daily-chart');
  const axis = document.getElementById('analytics-daily-axis');
  const labels = document.getElementById('analytics-daily-labels');
  const insights = document.getElementById('analytics-daily-insights');
  const recordCount = document.getElementById('analytics-daily-record-count');
  if (!chart || !axis || !labels || !insights) return;

  const days = Array.isArray(daily) ? daily : [];
  chart.replaceChildren();
  axis.replaceChildren();
  labels.replaceChildren();
  insights.replaceChildren();

  const counts = days.map(day => analyticsCount(day && day.total));
  const totalEvents = counts.reduce((sum, count) => sum + count, 0);
  const maxCount = counts.length ? Math.max(0, ...counts) : 0;
  const activeDays = counts.filter(count => count > 0).length;
  const maxIndex = counts.findIndex(count => count === maxCount && count > 0);
  const maxDay = maxIndex >= 0 && days[maxIndex] && typeof days[maxIndex].day === 'string'
    ? fmtDate(days[maxIndex].day)
    : '';
  const average = days.length ? (totalEvents / days.length).toFixed(1) : '0.0';

  const insightItems = [
    ['合計イベント', `${totalEvents.toLocaleString('ja-JP')}件`, '選択期間の合計'],
    ['日平均', `${average}件`, '1日あたり'],
    ['最多イベント', `${maxCount.toLocaleString('ja-JP')}件`, maxDay || '記録なし'],
    ['記録あり', `${activeDays.toLocaleString('ja-JP')}日`, `${days.length.toLocaleString('ja-JP')}日中`]
  ];
  insightItems.forEach(([label, value, note]) => {
    const item = document.createElement('div');
    item.className = 'analytics-daily-insight';
    const labelNode = document.createElement('span');
    labelNode.className = 'analytics-daily-insight-label';
    labelNode.textContent = label;
    const valueNode = document.createElement('strong');
    valueNode.className = 'analytics-daily-insight-value';
    valueNode.textContent = value;
    const noteNode = document.createElement('span');
    noteNode.className = 'analytics-daily-insight-note';
    noteNode.textContent = note;
    item.append(labelNode, valueNode, noteNode);
    insights.append(item);
  });
  if (recordCount) recordCount.textContent = `${days.length.toLocaleString('ja-JP')}日分`;

  if (!days.length) {
    const empty = document.createElement('div');
    empty.className = 'analytics-daily-empty';
    empty.textContent = '選択した期間の日別データはありません。';
    chart.append(empty);
    chart.style.setProperty('--analytics-day-count', '1');
    labels.style.setProperty('--analytics-day-count', '1');
    chart.setAttribute('aria-label', '選択した期間の日別データはありません');
    renderAnalyticsDailyRows([]);
    return;
  }

  // 4分割できる目盛りに切り上げ、棒の上に件数ラベルを置く余白も確保する。
  const axisMax = Math.max(4, Math.ceil((maxCount + 1) / 4) * 4);
  const ticks = [axisMax, axisMax * 0.75, axisMax * 0.5, axisMax * 0.25, 0];
  ticks.forEach(value => {
    const tick = document.createElement('span');
    tick.textContent = Math.round(value).toLocaleString('ja-JP');
    axis.append(tick);
  });

  chart.style.setProperty('--analytics-day-count', String(days.length));
  labels.style.setProperty('--analytics-day-count', String(days.length));
  chart.setAttribute(
    'aria-label',
    `${days.length}日間の日別イベント推移。合計${totalEvents.toLocaleString('ja-JP')}件、最多${maxCount.toLocaleString('ja-JP')}件。詳細は日別の表を確認してください。`
  );

  const labelCount = Math.min(7, days.length);
  const labelIndexes = new Set();
  if (labelCount === 1) {
    labelIndexes.add(0);
  } else {
    for (let i = 0; i < labelCount; i += 1) {
      labelIndexes.add(Math.round((i * (days.length - 1)) / (labelCount - 1)));
    }
  }

  days.forEach((day, index) => {
    const count = counts[index];
    const dateLabel = typeof day.day === 'string' ? day.day : '';
    const column = document.createElement('div');
    column.className = 'analytics-daily-column';
    column.style.setProperty('--bar-height', `${count > 0 ? (count / axisMax) * 100 : 0}%`);
    column.title = `${fmtDate(dateLabel)}: ${count.toLocaleString('ja-JP')}件`;

    const bar = document.createElement('span');
    bar.className = count > 0 ? 'analytics-daily-bar' : 'analytics-daily-bar is-zero';
    bar.setAttribute('aria-hidden', 'true');
    column.append(bar);

    if (count > 0) {
      const value = document.createElement('span');
      value.className = 'analytics-daily-value';
      value.textContent = count.toLocaleString('ja-JP');
      column.append(value);
    }
    chart.append(column);

    const label = document.createElement('span');
    label.textContent = labelIndexes.has(index) && dateLabel ? fmtMonthDay(dateLabel) : '';
    if (dateLabel) label.title = dateLabel;
    labels.append(label);
  });

  renderAnalyticsDailyRows(days.slice().reverse());
}

function renderAnalyticsDailyRows(daily) {
  const body = document.getElementById('analytics-daily-body');
  if (!body) return;
  body.replaceChildren();

  if (!Array.isArray(daily) || !daily.length) {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.className = 'analytics-daily-table-empty';
    cell.colSpan = 5;
    cell.textContent = '表示できる日別データはありません。';
    row.append(cell);
    body.append(row);
    return;
  }

  daily.forEach(day => {
    const record = day && typeof day === 'object' ? day : {};
    const row = document.createElement('tr');
    const total = analyticsCount(record.total);
    const success = analyticsCount(record.outcomes && record.outcomes.success);
    const failure = analyticsCount(record.outcomes && record.outcomes.failure);
    const apiErr = analyticsCount(record.events && record.events.api_error);
    const successRate = total > 0 ? Math.round((success / total) * 100) : null;
    const failureRate = total > 0 ? Math.round((failure / total) * 100) : null;

    const dateCell = document.createElement('td');
    dateCell.className = 'analytics-daily-date';
    dateCell.textContent = typeof record.day === 'string' ? fmtDate(record.day) : '';
    row.append(dateCell);

    const totalCell = document.createElement('td');
    totalCell.className = 'analytics-daily-numeric analytics-daily-total';
    totalCell.textContent = total.toLocaleString('ja-JP');
    row.append(totalCell);

    const appendMetric = (value, rate, className) => {
      const cell = document.createElement('td');
      cell.className = `analytics-daily-numeric ${className || ''}`.trim();
      const count = document.createElement('span');
      count.className = 'analytics-daily-count';
      count.textContent = value.toLocaleString('ja-JP');
      cell.append(count);
      if (rate !== null && value > 0) {
        const rateNode = document.createElement('span');
        rateNode.className = 'analytics-daily-rate';
        rateNode.textContent = `${rate}%`;
        cell.append(rateNode);
      }
      return cell;
    };

    row.append(appendMetric(success, successRate, 'analytics-daily-cell-ok'));
    row.append(appendMetric(failure, failureRate, failure > 0 ? 'analytics-daily-cell-fail' : ''));

    const errCell = document.createElement('td');
    errCell.className = `analytics-daily-numeric ${apiErr > 0 ? 'analytics-daily-cell-err' : ''}`.trim();
    errCell.textContent = apiErr.toLocaleString('ja-JP');
    row.append(errCell);

    body.append(row);
  });
}

function renderBarChart(barsId, labelsId, detailId, data) {
  const max = Math.max(1, ...data.map(d => d.value));
  const chart = document.getElementById(barsId);
  chart.dataset.detailId = detailId;
  chart.innerHTML = data.map(d => {
    const label = d.detailLabel || d.label;
    const value = Number(d.value) || 0;
    return `<button type="button" class="bar-chart-col" style="--bar-height:${Math.max(3, (value / max) * 76)}%" aria-label="${escHtml(label)}の貸出件数: ${value}件" aria-pressed="false" data-csp-action="select-stats-bar" data-detail-id="${escHtml(detailId)}"><span class="bar-chart-value">${value}</span><span class="bar-chart-fill" aria-hidden="true"></span></button>`;
  }).join('');
  document.getElementById(labelsId).innerHTML = data.map(d => `<span>${escHtml(d.label)}</span>`).join('');
}

function selectStatsBar(bar, detailId) {
  const chart = bar.closest('.bar-chart');
  chart.querySelectorAll('.bar-chart-col').forEach(item => {
    const selected = item === bar;
    item.classList.toggle('is-selected', selected);
    item.setAttribute('aria-pressed', String(selected));
  });
  document.getElementById(detailId).textContent = bar.getAttribute('aria-label');
}

/* ============================================================
   操作ログ（監査ログ）
   ============================================================ */
let _auditCache = [];
let _auditActionFilter = '';

async function postAudit(action, detail, target) {
  try {
    // 監査ログの記録は「失敗しても本処理は続行する」補助処理です。
    // ここに timeoutMs を付けないと、サーバーが応答しないとき
    // 無期限に待ちとなり、呼び出し側の await が終わらないため
    // ボタンが loading のまま固まります。
    await apiJson('/api/audit', {
      method: 'POST',
      body: JSON.stringify({ action, detail, target }),
      timeoutMs: 10000
    });
  } catch (e) {
    console.warn('監査ログの記録に失敗しました', e);
  }
}

async function loadAuditLog() {
  const btn = document.getElementById('audit-refresh-btn');
  setBtnLoading(btn);
  try {
    const res = await apiJson('/api/audit');
    if (shouldDeferViewRender(document.getElementById('view-audit'))) return;
    _auditCache = (res && res.logs) || [];
    restoreFilterState('audit');
    document.getElementById('audit-count-label').textContent = `${_auditCache.length} 件の記録`;
    renderAuditFilterChips();
    filterAuditLog();
  } catch (e) {
    showToast('操作ログの取得に失敗しました: ' + e.message, 'error');
  } finally {
    resetBtn(btn);
  }
}

async function clearAuditLog(btn) {
  if (!confirm('操作ログをすべて削除しますか？\nこの操作は取り消せません。')) return;
  setBtnLoading(btn);
  try {
    await apiJson('/api/audit/clear', { method: 'DELETE' });
    _auditCache = [];
    document.getElementById('audit-count-label').textContent = '0 件の記録';
    renderAuditFilterChips();
    filterAuditLog();
    showToast('操作ログをクリアしました');
  } catch (e) {
    showToast('ログのクリアに失敗しました: ' + e.message, 'error');
  } finally {
    resetBtn(btn);
  }
}

/* 操作ログ — アクション種別ごとのスタイル定義 */
const AUDIT_ACTION_STYLE = {
  // ログイン系
  login:            { cls: 'chip-ok', label: 'ログイン' },
  logout:           { cls: 'chip-neutral', label: 'ログアウト' },
  // 設定変更
  setting:          { cls: 'chip-inuse',  label: '設定変更' },
  settings:         { cls: 'chip-inuse',  label: '設定変更' },
  password:         { cls: 'chip-warn', label: 'パスワード' },
  // 貸出・返却操作
  checkout:         { cls: 'chip-ok', label: '貸出' },
  return:           { cls: 'chip-inuse', label: '返却' },
  force_return:     { cls: 'chip-warn',  label: '強制返却' },
  // 削除・クリア
  delete:           { cls: 'chip-danger',  label: '削除' },
  clear:            { cls: 'chip-danger',  label: 'クリア' },
  clear_loans:      { cls: 'chip-danger',  label: '貸出クリア' },
  clear_history:    { cls: 'chip-danger',  label: '履歴クリア' },
  // 修復・整合性
  integrity_repair: { cls: 'chip-warn', label: '修復' },
  // エクスポート
  export:           { cls: 'chip-neutral', label: 'エクスポート' },
  // その他
  suspend:          { cls: 'chip-warn', label: '利用停止' },
  unsuspend:        { cls: 'chip-ok', label: '停止解除' },
  // 認証・設定
  'ログイン':           { cls: 'chip-ok', label: 'ログイン' },
  'ログイン失敗':       { cls: 'chip-danger',  label: 'ログイン失敗' },
  'ログイン停止':       { cls: 'chip-danger', label: 'ログイン停止' },
  'ログアウト':         { cls: 'chip-neutral', label: 'ログアウト' },
  '初期パスワード設定': { cls: 'chip-warn', label: '初期パスワード設定' },
  'パスワード変更':     { cls: 'chip-warn', label: 'パスワード変更' },
  '設定変更':           { cls: 'chip-inuse',  label: '設定変更' },
  '設定エクスポート':   { cls: 'chip-neutral', label: '設定エクスポート' },
  '設定インポート':     { cls: 'chip-warn', label: '設定インポート' },
  '設定バックアップ':   { cls: 'chip-neutral', label: '設定バックアップ' },
  'テストモード開始':   { cls: 'chip-warn', label: 'テストモード開始' },
  'テストモード終了':   { cls: 'chip-ok', label: 'テストモード終了' },
  'テストシナリオ':     { cls: 'chip-neutral', label: 'テストシナリオ' },
  // 貸出・返却
  '貸出開始':           { cls: 'chip-ok', label: '貸出開始' },
  '貸出':               { cls: 'chip-ok', label: '貸出' },
  '貸出失敗':           { cls: 'chip-danger',  label: '貸出失敗' },
  '貸出キャンセル':     { cls: 'chip-neutral',  label: '貸出キャンセル' },
  '返却本人確認':       { cls: 'chip-inuse', label: '返却本人確認' },
  '返却本人確認失敗':   { cls: 'chip-danger',  label: '返却本人確認失敗' },
  '返却':               { cls: 'chip-inuse', label: '返却' },
  '返却失敗':           { cls: 'chip-danger',  label: '返却失敗' },
  '利用評価':           { cls: 'chip-neutral', label: '利用評価' },
  // 扉・物理セキュリティ
  '扉解錠':             { cls: 'chip-warn', label: '扉解錠' },
  '扉開放':             { cls: 'chip-neutral', label: '扉開放' },
  '物理解錠':           { cls: 'chip-danger', label: '物理解錠' },
  '扉閉鎖':             { cls: 'chip-neutral', label: '扉閉鎖' },
  '解錠拒否':           { cls: 'chip-danger', label: '解錠拒否' },
  '解錠失敗':           { cls: 'chip-danger',  label: '解錠失敗' },
  // バックアップ・録画・メンテナンス
  'バックアップ':       { cls: 'chip-neutral', label: 'バックアップ' },
  'バックアップ復元':   { cls: 'chip-danger',  label: 'バックアップ復元' },
  'バックアップ削除':   { cls: 'chip-danger',  label: 'バックアップ削除' },
  '録画削除':           { cls: 'chip-danger', label: '録画削除' },
  '録画一括削除':       { cls: 'chip-danger', label: '録画一括削除' },
  'システムログ削除':   { cls: 'chip-danger',  label: 'システムログ削除' },
  '操作ログ削除':       { cls: 'chip-danger',  label: '操作ログ削除' },
  'キオスク終了':       { cls: 'chip-warn',  label: 'キオスク終了' },
  '整合性修復':         { cls: 'chip-warn', label: '整合性修復' },
  // サーバーが英語キーで記録する既存の操作
  door_open:        { cls: 'chip-neutral', label: '扉開放' },
  door_close:       { cls: 'chip-neutral', label: '扉閉鎖' },
  door_unlock:      { cls: 'chip-warn', label: '扉解錠' },
  integrity_repair: { cls: 'chip-warn', label: '整合性修復' },
  remote_settings_auto_apply: { cls: 'chip-inuse', label: '遠隔設定の自動適用' },
  remote_settings_decision:   { cls: 'chip-inuse', label: '遠隔設定の承認' },
  remote_settings_config:     { cls: 'chip-neutral', label: '遠隔設定の受信設定' },
};

function _auditActionStyle(action) {
  if (!action) return { cls: 'chip-neutral', label: action || '' };
  const key = action.toLowerCase().replace(/[-\s]/g, '_');
  // 前方一致で検索
  for (const [k, v] of Object.entries(AUDIT_ACTION_STYLE)) {
    if (key === k || key.startsWith(k + '_') || key.endsWith('_' + k)) return { ...v, label: v.label };
  }
  return { cls: 'chip-neutral', label: action };
}

function renderAuditFilterChips() {
  const actions = Array.from(new Set(_auditCache.map(l => l.action))).sort();
  const row = document.getElementById('audit-filter-row');
  row.innerHTML = ['<button class="chip ' + (!_auditActionFilter ? 'chip-ok' : 'chip-neutral') + ' audit-filter-chip" data-csp-action="set-audit-filter" data-filter-action="">すべて</button>']
    .concat(actions.map(a => {
      const st = _auditActionStyle(a);
      const active = _auditActionFilter === a;
      return `<button class="chip ${active ? st.cls : 'chip-neutral'} audit-filter-chip" data-csp-action="set-audit-filter" data-filter-action="${escHtml(a)}"><span class="chip-dot" aria-hidden="true"></span>${escHtml(a)}</button>`;
    }))
    .join('');
}

function setAuditFilter(action) {
  _auditActionFilter = action;
  renderAuditFilterChips();
  filterAuditLog();
}

let _auditExpanded = new Set();

function toggleAuditRow(id) {
  if (_auditExpanded.has(id)) {
    _auditExpanded.delete(id);
  } else {
    _auditExpanded.add(id);
  }
  const row = document.getElementById('audit-row-' + id);
  if (!row) return;
  const detail = row.querySelector('.audit-row-detail');
  const arrow = row.querySelector('.audit-row-arrow');
  const expanded = _auditExpanded.has(id);
  if (detail) detail.style.display = expanded ? '' : 'none';
  if (arrow) arrow.style.transform = expanded ? 'rotate(90deg)' : '';
}

function filterAuditLog() {
  saveFilterState('audit');
  const q = (document.getElementById('audit-search-input').value || '').trim().toLowerCase();
  const list = _auditCache.filter(l => {
    if (_auditActionFilter && l.action !== _auditActionFilter) return false;
    if (!q) return true;
    return [l.action, l.detail, l.target].some(v => (v || '').toLowerCase().includes(q));
  });
  const wrap = document.getElementById('audit-list');
  if (!list.length) {
    wrap.innerHTML = `<div class="empty-state"><span class="empty-state-text">記録がありません</span></div>`;
    return;
  }

  // 日付グループ別に整理
  const groups = [];
  let curGroup = null;
  for (const l of list) {
    const g = _auditDateGroup(l.timestamp || l.createdAt);
    if (!curGroup || curGroup.label !== g) {
      curGroup = { label: g, items: [] };
      groups.push(curGroup);
    }
    curGroup.items.push(l);
  }

  let html = '';
  for (const g of groups) {
    html += `<div class="audit-date-group-label">${escHtml(g.label)}<span class="audit-date-group-count">${g.items.length}件</span></div>`;
    for (let i = 0; i < g.items.length; i++) {
      const l = g.items[i];
      const id = l.id || (g.label + '_' + i);
      const st = _auditActionStyle(l.action);
      const hasDetail = !!(l.target || (l.detail && l.detail.length > 60));
      const expanded = _auditExpanded.has(id);
      const shortDetail = l.detail ? (l.detail.length > 60 ? l.detail.slice(0, 60) + '…' : l.detail) : '';
      const time = l.timestamp || l.createdAt;
      const timeStr = time ? new Date(time).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';

      html += `<div class="audit-row${hasDetail ? ' audit-row-expandable' : ''}" id="audit-row-${escHtml(String(id))}"${hasDetail ? ` data-csp-action="toggle-audit-row" data-row-id="${escHtml(String(id))}" role="button" tabindex="0" aria-expanded="${expanded}"` : ''}>
  <div class="audit-row-main">
    <span class="chip ${st.cls} audit-action-chip" title="${escHtml(l.action || '')}"><span class="chip-dot" aria-hidden="true"></span>${escHtml(l.action || '')}</span>
    <div class="audit-row-body">
      <div class="audit-row-detail-short">${escHtml(shortDetail)}</div>
    </div>
    <div class="audit-row-time">${escHtml(timeStr)}</div>
    ${hasDetail ? `<svg class="audit-row-arrow" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="transition:transform 0.15s;${expanded ? 'transform:rotate(90deg)' : ''}"><polyline points="9 18 15 12 9 6"></polyline></svg>` : ''}
  </div>
  ${hasDetail ? `<div class="audit-row-detail" style="display:${expanded ? '' : 'none'}">
    ${l.detail && l.detail.length > 60 ? `<div class="audit-row-full-detail">${escHtml(l.detail)}</div>` : ''}
    ${l.target ? `<div class="audit-row-target"><span class="audit-target-label">対象</span>${escHtml(l.target)}</div>` : ''}
  </div>` : ''}
</div>`;
    }
  }
  wrap.innerHTML = html;
}

/* ============================================================
   ドキュメント（仕様書・ガイド）表示
   ------------------------------------------------------------
   marked はローカル配信 (js/vendor/marked.min.js)。見出しに
   アンカーIDを付与し、目次・スクロール追従・アンカー移動・
   コードコピーなどを提供する。
   ============================================================ */
let _docsActive = '';
let _docsCache = {};          // 文書名 -> 本文HTML（marked 出力）
let _docsScrollPos = {};      // 文書名 -> #main-scroll のスクロール位置
let _docsTabEl = null;
let _docsHeadingSeen = null;  // 見出しIDの重複判定用（文書ごとにリセット）
let _docsTocLinks = [];
let _docsTocHeadings = [];
let _docsMarkedInit = false;
let _docsScrollBound = false;
let _docsEventsBound = false;

function _docsSlug(text) {
  let s = String(text).toLowerCase().trim()
    .replace(/\s+/g, '-')
    .replace(/[^\p{L}\p{N}-]/gu, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-|-$/g, '');
  if (!s) s = 'section';
  const base = s; let i = 1;
  while (_docsHeadingSeen.has(s)) s = base + '-' + (i++);
  _docsHeadingSeen.add(s);
  return s;
}

function _docsSafeUrl(value, kind = 'link') {
  const raw = String(value == null ? '' : value).trim();
  if (!raw || /[\u0000-\u001f\u007f]/.test(raw) || raw.includes('\\')) return '';

  // same-document anchor, root-relative and ordinary relative paths are safe.
  // Protocol-relative URLs are intentionally rejected to avoid unreviewed external origins.
  if (raw.startsWith('//')) return '';
  if (raw.startsWith('#')) return raw;
  if (raw.startsWith('/')) return raw;
  if (raw.startsWith('./') || raw.startsWith('../')) return raw;

  const schemeMatch = raw.match(/^([a-z][a-z0-9+.-]*):/i);
  if (!schemeMatch) return raw; // ordinary relative URL
  const scheme = schemeMatch[1].toLowerCase();
  if (scheme === 'mailto' && kind === 'link') return raw;
  if (scheme !== 'http' && scheme !== 'https') return '';

  try {
    const parsed = new URL(raw);
    return parsed.hostname ? parsed.href : '';
  } catch (_error) {
    return '';
  }
}

function _docsInitMarked() {
  if (_docsMarkedInit || !window.marked) return;
  _docsMarkedInit = true;
  marked.setOptions({ gfm: true, breaks: false });
  marked.use({
    renderer: {
      heading(token) {
        const level = Math.min(Math.max(token.depth, 1), 6);
        const contentHtml = this.parser.parseInline(token.tokens);
        const text = contentHtml.replace(/<[^>]*>/g, '').replace(/&amp;/g, '&');
        const id = _docsSlug(text);
        return '<h' + level + ' id="' + id + '">' + contentHtml +
          '<a class="docs-anchor" href="#' + id + '" aria-label="この見出しへのリンク" tabindex="-1"><span aria-hidden="true">#</span></a>' +
          '</h' + level + '>\n';
      },
      code(token) {
        const lang = (token.lang || '').trim().replace(/[^a-zA-Z0-9+#.-]/g, '') || 'code';
        const codeHtml = escHtml(token.text);
        return '<div class="docs-code"><div class="docs-code-bar"><span class="docs-code-lang">' + escHtml(lang) + '</span><button type="button" class="docs-copy">コピー</button></div><pre><code class="language-' + lang + '">' + codeHtml + '</code></pre></div>\n';
      },
      // Markdown本文内の生HTMLは実行可能な要素として挿入せず、文字列として表示する。
      html(token) {
        return escHtml(token.text || token.raw || '');
      },
      // javascript:, data:, vbscript: などの危険なURLスキームを拒否する。
      link(token) {
        const href = _docsSafeUrl(token.href, 'link');
        const label = this.parser.parseInline(token.tokens || []);
        if (!href) return label;
        const title = token.title ? ' title="' + escHtml(token.title) + '"' : '';
        return '<a href="' + escHtml(href) + '"' + title + '>' + label + '</a>';
      },
      image(token) {
        const src = _docsSafeUrl(token.href, 'image');
        if (!src) return escHtml(token.text || '');
        const alt = escHtml(token.text || '');
        const title = token.title ? ' title="' + escHtml(token.title) + '"' : '';
        return '<img src="' + escHtml(src) + '" alt="' + alt + '"' + title + ' loading="lazy" decoding="async">';
      }
    }
  });
}

function _docsHeadingLabel(heading) {
  return Array.from(heading.childNodes)
    .filter(n => n.nodeType !== Node.ELEMENT_NODE || !n.classList || !n.classList.contains('docs-anchor'))
    .map(n => n.textContent || '')
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
}

function _docsUpdateScrollSpy() {
  const main = document.getElementById('main-scroll');
  if (!main) return;
  const viewTop = main.scrollTop + main.clientHeight * 0.28;
  let activeIndex = -1;
  for (let i = 0; i < _docsTocHeadings.length; i++) {
    const heading = _docsTocHeadings[i];
    if (!heading) continue;
    const pos = heading.getBoundingClientRect().top - main.getBoundingClientRect().top + main.scrollTop;
    if (pos <= viewTop) activeIndex = i;
  }
  _docsTocLinks.forEach((link, i) => link.classList.toggle('is-active', i === activeIndex));
}

function _docsUpdateProgressBar() {
  const main = document.getElementById('main-scroll');
  const article = document.querySelector('.docs-article');
  const bar = document.getElementById('docs-progress-bar');
  if (!main || !article || !bar) return;
  const total = article.offsetHeight - main.clientHeight;
  const pct = total > 0 ? Math.min(100, Math.max(0, (main.scrollTop / total) * 100)) : 100;
  bar.style.width = pct + '%';
}

function _docsOnMainScroll() {
  requestAnimationFrame(() => { _docsUpdateScrollSpy(); _docsUpdateProgressBar(); });
}

function _docsBindScroll() {
  const main = document.getElementById('main-scroll');
  if (!main || _docsScrollBound) return;
  _docsScrollBound = true;
  main.addEventListener('scroll', _docsOnMainScroll, { passive: true });
}

/* ------------------------------------------------------------
   所要時間の目安（日本語の技術文書として控えめな 400字/分で概算）
   ------------------------------------------------------------ */
function _docsUpdateReadingTime(article) {
  const label = document.getElementById('docs-reading-time');
  if (!label || !article) return;
  const chars = (article.textContent || '').replace(/\s+/g, '').length;
  const minutes = Math.max(1, Math.round(chars / 400));
  label.textContent = '目安 約' + minutes + '分・' + chars.toLocaleString('ja-JP') + '文字';
}

/* ------------------------------------------------------------
   ページ内検索（本文中をハイライトし、前後にジャンプする）
   ------------------------------------------------------------ */
let _docsSearchHits = [];
let _docsSearchIndex = -1;
let _docsSearchQuery = '';

function _docsSearchClearHighlights() {
  const article = document.querySelector('.docs-article');
  if (!article) return;
  article.querySelectorAll('mark.docs-search-hit').forEach((mark) => {
    const parent = mark.parentNode;
    if (!parent) return;
    parent.replaceChild(document.createTextNode(mark.textContent), mark);
    parent.normalize();
  });
  _docsSearchHits = [];
  _docsSearchIndex = -1;
}

function _docsSearchUpdateNav() {
  const count = document.getElementById('docs-search-count');
  const prevBtn = document.getElementById('docs-search-prev');
  const nextBtn = document.getElementById('docs-search-next');
  const clearBtn = document.getElementById('docs-search-clear');
  if (!count || !prevBtn || !nextBtn || !clearBtn) return;

  clearBtn.style.display = _docsSearchQuery ? 'flex' : 'none';

  if (!_docsSearchQuery) {
    count.textContent = '';
    count.className = 'docs-search-count';
    prevBtn.disabled = true;
    nextBtn.disabled = true;
    return;
  }
  if (_docsSearchHits.length === 0) {
    count.textContent = '0件';
    count.className = 'docs-search-count no-hits';
    prevBtn.disabled = true;
    nextBtn.disabled = true;
    return;
  }
  count.textContent = (_docsSearchIndex + 1) + ' / ' + _docsSearchHits.length;
  count.className = 'docs-search-count has-hits';
  prevBtn.disabled = false;
  nextBtn.disabled = false;
}

function _docsSearchApply(query) {
  _docsSearchClearHighlights();
  _docsSearchQuery = query;
  if (!query) { _docsSearchUpdateNav(); return; }

  const article = document.querySelector('.docs-article');
  if (!article) return;
  const needle = query.toLowerCase();

  const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.nodeValue || !node.nodeValue.toLowerCase().includes(needle)) return NodeFilter.FILTER_REJECT;
      const p = node.parentElement;
      if (p && (p.closest('.docs-code') || p.tagName === 'SCRIPT' || p.tagName === 'STYLE')) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    }
  });

  const targets = [];
  let n;
  while ((n = walker.nextNode())) targets.push(n);

  targets.forEach((textNode) => {
    const text = textNode.nodeValue;
    const lower = text.toLowerCase();
    const frag = document.createDocumentFragment();
    let cursor = 0;
    let idx;
    while ((idx = lower.indexOf(needle, cursor)) !== -1) {
      if (idx > cursor) frag.appendChild(document.createTextNode(text.slice(cursor, idx)));
      const mark = document.createElement('mark');
      mark.className = 'docs-search-hit';
      mark.textContent = text.slice(idx, idx + query.length);
      frag.appendChild(mark);
      _docsSearchHits.push(mark);
      cursor = idx + query.length;
    }
    if (cursor < text.length) frag.appendChild(document.createTextNode(text.slice(cursor)));
    textNode.parentNode.replaceChild(frag, textNode);
  });

  _docsSearchIndex = _docsSearchHits.length ? 0 : -1;
  _docsSearchGoTo(_docsSearchIndex);
  _docsSearchUpdateNav();
}

function _docsSearchGoTo(index) {
  if (!_docsSearchHits.length) return;
  _docsSearchHits.forEach((m) => m.classList.remove('is-current'));
  _docsSearchIndex = ((index % _docsSearchHits.length) + _docsSearchHits.length) % _docsSearchHits.length;
  const current = _docsSearchHits[_docsSearchIndex];
  current.classList.add('is-current');
  const main = document.getElementById('main-scroll');
  if (main) {
    const top = current.getBoundingClientRect().top - main.getBoundingClientRect().top + main.scrollTop;
    main.scrollTo({ top: Math.max(0, top - main.clientHeight * 0.35), behavior: 'smooth' });
  }
  _docsSearchUpdateNav();
}

function _docsSearchNext() { if (_docsSearchHits.length) _docsSearchGoTo(_docsSearchIndex + 1); }
function _docsSearchPrev() { if (_docsSearchHits.length) _docsSearchGoTo(_docsSearchIndex - 1); }

function _docsSearchBindOnce() {
  const input = document.getElementById('docs-search-input');
  if (!input || input.dataset.bound) return;
  input.dataset.bound = '1';

  let debounceTimer = null;
  input.addEventListener('input', () => {
    window.clearTimeout(debounceTimer);
    const value = input.value.trim();
    debounceTimer = window.setTimeout(() => _docsSearchApply(value), 120);
  });
  input.addEventListener('keydown', (e) => {
    if (isImeCompositionEvent(e)) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      if (e.shiftKey) _docsSearchPrev(); else _docsSearchNext();
    } else if (e.key === 'Escape') {
      input.value = '';
      _docsSearchApply('');
      input.blur();
    }
  });
  document.getElementById('docs-search-next').addEventListener('click', _docsSearchNext);
  document.getElementById('docs-search-prev').addEventListener('click', _docsSearchPrev);
  document.getElementById('docs-search-clear').addEventListener('click', () => {
    input.value = '';
    _docsSearchApply('');
    input.focus();
  });

  // 「/」キーでドキュメント内検索欄へフォーカス（他の入力欄にフォーカス中は無効）
  document.addEventListener('keydown', (e) => {
    if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return;
    const view = document.getElementById('view-docs');
    if (!view || !view.classList.contains('active') && getComputedStyle(view).display === 'none') return;
    const active = document.activeElement;
    const isTyping = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable);
    if (isTyping) return;
    e.preventDefault();
    input.focus();
  });
}

function _docsBindEvents() {
  if (_docsEventsBound) return;
  _docsEventsBound = true;
  document.addEventListener('click', (e) => {
    const toggle = e.target.closest('.docs-toc-toggle');
    if (toggle) {
      const aside = toggle.closest('.docs-toc');
      if (aside) {
        const collapsed = aside.classList.toggle('is-collapsed');
        toggle.setAttribute('aria-expanded', String(!collapsed));
      }
      return;
    }
    const copyBtn = e.target.closest('.docs-copy');
    if (copyBtn) {
      const codeEl = copyBtn.closest('.docs-code').querySelector('pre code');
      const text = codeEl ? codeEl.innerText : '';
      const finish = (ok) => {
        copyBtn.textContent = ok ? 'コピーしました' : 'コピー失敗';
        window.setTimeout(() => { copyBtn.textContent = 'コピー'; }, 1500);
      };
      if (!text) { finish(false); return; }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(() => finish(true), () => finish(false));
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none;';
        document.body.appendChild(ta);
        ta.select();
        let ok = false;
        try { ok = document.execCommand('copy'); } catch (err) { }
        ta.remove();
        finish(ok);
      }
      return;
    }
    const topBtn = e.target.closest('.docs-top');
    if (topBtn) {
      const main = document.getElementById('main-scroll');
      if (main) main.scrollTo({ top: 0, behavior: 'smooth' });
    }
  });
}

function _docsBuildLayout(name, contentEl, articleHtml) {
  const main = document.getElementById('main-scroll');

  const layout = document.createElement('div');
  layout.className = 'docs-layout';

  const aside = document.createElement('aside');
  aside.className = 'docs-toc';
  aside.setAttribute('aria-label', '目次');
  aside.innerHTML =
    '<div class="docs-toc-head">' +
    '<span class="docs-toc-title">目次</span>' +
    '<button type="button" class="docs-toc-toggle" title="目次の表示/非表示" aria-expanded="true">' +
    '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>' +
    '</button>' +
    '</div>' +
    '<nav class="docs-toc-list" aria-label="このページの目次"></nav>';

  const article = document.createElement('article');
  article.className = 'docs-article';
  article.innerHTML = articleHtml;

  const topBtn = document.createElement('button');
  topBtn.type = 'button';
  topBtn.className = 'docs-top';
  topBtn.title = 'ページの先頭へ戻る';
  topBtn.setAttribute('aria-label', 'ページの先頭へ戻る');
  topBtn.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="19" x2="12" y2="5"></line><polyline points="5 12 12 5 19 12"></polyline></svg>';

  layout.append(aside, article, topBtn);
  contentEl.textContent = '';
  contentEl.appendChild(layout);

  // 「> **注意** ／ **設計メモ**」 などで始まる引用を、種別に応じたコールアウトにする
  article.querySelectorAll('blockquote').forEach((bq) => {
    const strongEl = bq.querySelector(':scope > p > strong');
    if (!strongEl) return;
    const label = strongEl.textContent.trim();
    let kind = 'info';
    if (/注意|警告|やめて/.test(label)) kind = 'danger';
    else if (/設計メモ|メモ|ヒント|参考|補足/.test(label)) kind = 'memo';
    bq.classList.add('docs-note', 'docs-note--' + kind);
  });

  // 見出し(h2〜h4)から目次を生成する
  const tocNav = aside.querySelector('.docs-toc-list');
  const items = [];
  article.querySelectorAll('h1, h2, h3, h4').forEach((heading) => {
    const id = heading.id;
    if (!id) return;
    const level = parseInt(heading.tagName.charAt(1), 10);
    if (level < 2) return; // 記事タイトル(h1)は目次の外
    items.push({ level: level, id: id, label: _docsHeadingLabel(heading) });
  });
  _docsTocLinks = items.map((item) => {
    const link = document.createElement('a');
    link.className = 'docs-toc-link';
    link.href = '#' + item.id;
    link.dataset.id = item.id;
    link.dataset.level = item.level;
    link.textContent = item.label;
    link.title = item.label;
    return link;
  });
  _docsTocLinks.forEach((link) => tocNav.appendChild(link));
  _docsTocHeadings = _docsTocLinks.map((link) => document.getElementById(link.dataset.id));

  // 目次クリックで本文側をスムーズスクロール
  tocNav.addEventListener('click', (e) => {
    const link = e.target.closest('.docs-toc-link');
    if (!link) return;
    e.preventDefault();
    const heading = document.getElementById(link.dataset.id);
    if (!heading || !main) return;
    const top = heading.getBoundingClientRect().top - main.getBoundingClientRect().top + main.scrollTop;
    main.scrollTo({ top: Math.max(0, top - 4), behavior: 'smooth' });
  });

  _docsBindEvents();
  _docsBindScroll();
  _docsSearchBindOnce();
  _docsUpdateReadingTime(article);
  const searchInput = document.getElementById('docs-search-input');
  if (searchInput) searchInput.value = '';
  _docsSearchApply('');
  _docsUpdateScrollSpy();
  if (main) main.scrollTop = _docsScrollPos[name] || 0;
  _docsUpdateProgressBar();
}

async function loadDocsView() {
  if (!_docsActive) {
    loadDoc('SPECIFICATION', document.getElementById('docs-tab-spec'));
    return;
  }
  const btn = document.getElementById('docs-tab-' + _docsActive.toLowerCase());
  setDocsActiveTab(btn);
  const contentEl = document.getElementById('docs-content');
  if (contentEl && _docsCache[_docsActive]) {
    _docsBuildLayout(_docsActive, contentEl, _docsCache[_docsActive]);
  } else {
    _docsUpdateScrollSpy();
  }
}

function setDocsActiveTab(btn) {
  document.querySelectorAll('#docs-tabs .btn').forEach((b) => b.classList.remove('is-active'));
  if (btn) btn.classList.add('is-active');
}

async function loadDoc(name, btn) {
  const main = document.getElementById('main-scroll');

  // 切り替え元の文書のスクロール位置を退避してから新文書へ移る
  if (_docsActive && name !== _docsActive && main) {
    _docsScrollPos[_docsActive] = main.scrollTop;
  }

  setDocsActiveTab(btn);
  _docsActive = name;
  _docsTabEl = btn || null;

  const contentEl = document.getElementById('docs-content');
  if (!contentEl) return;

  if (_docsCache[name]) {
    _docsBuildLayout(name, contentEl, _docsCache[name]);
    return;
  }

  const loader = document.createElement('div');
  loader.className = 'docs-loading';
  loader.innerHTML = '<span class="docs-loading-spinner" aria-hidden="true"></span><span>読み込み中...</span>';
  contentEl.textContent = '';
  contentEl.appendChild(loader);

  try {
    // /api/docs は要認証のため、apiFetch 経由でセッショントークンを付与する
    const res = await apiFetch('/api/docs/' + name + '.md');
    if (!res.ok) throw new Error('ドキュメントを取得できませんでした (HTTP ' + res.status + ')');
    const md = await res.text();

    if (!window.marked) {
      throw new Error('マークダウンライブラリ(marked)の読み込みに失敗しました。通信環境を確認してください。');
    }
    _docsHeadingSeen = new Set();
    _docsInitMarked();
    const html = marked.parse(md);
    _docsCache[name] = html;
    _docsBuildLayout(name, contentEl, html);
  } catch (e) {
    contentEl.textContent = '';
    contentEl.innerHTML = '<div class="empty-state"><span class="empty-state-text">ドキュメントの読み込みに失敗しました: ' + escHtml(e.message) + '</span></div>';
  }
}