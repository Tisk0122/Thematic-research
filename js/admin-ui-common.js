'use strict';
/* ============================================================
   共通UIユーティリティ（管理画面専用）
   ============================================================ */

function escHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function _dateForDisplay(value) {
  if (!value) return null;
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value));
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    const date = new Date(year, month - 1, day);
    return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day
      ? date
      : null;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function _formatJapaneseDate(date) {
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
}

function fmtDateTime(value) {
  const date = _dateForDisplay(value);
  if (!date) return '—';
  const pad = number => String(number).padStart(2, '0');
  return `${_formatJapaneseDate(date)} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function fmtDate(value) {
  const date = _dateForDisplay(value);
  return date ? _formatJapaneseDate(date) : '—';
}

function fmtMonthDay(value) {
  const date = _dateForDisplay(value);
  return date ? `${date.getMonth() + 1}月${date.getDate()}日` : '—';
}

function fmtBytes(n) {
  if (!n && n !== 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = n, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

const ADMIN_TEXT_SIZE_KEY = 'admin-text-size';
const ADMIN_TEXT_SIZE_MIN = 100;
const ADMIN_TEXT_SIZE_MAX = 160;
const ADMIN_TEXT_SIZE_STEP = 5;
const ADMIN_TEXT_SIZE_LEGACY_VALUES = Object.freeze({ standard: 100, large: 115, largest: 130 });
const _adminFontSizeOriginals = new WeakMap();
let _adminTextSizeObserver = null;
let _adminTextScale = 1;

function _normalizeAdminTextSize(value) {
  const percentage = Object.hasOwn(ADMIN_TEXT_SIZE_LEGACY_VALUES, value)
    ? ADMIN_TEXT_SIZE_LEGACY_VALUES[value]
    : Number(value);
  if (!Number.isInteger(percentage) || percentage < ADMIN_TEXT_SIZE_MIN || percentage > ADMIN_TEXT_SIZE_MAX) {
    return null;
  }
  return ADMIN_TEXT_SIZE_MIN +
    Math.round((percentage - ADMIN_TEXT_SIZE_MIN) / ADMIN_TEXT_SIZE_STEP) * ADMIN_TEXT_SIZE_STEP;
}

function _scaleAdminFontDeclaration(style, scale) {
  const current = style.getPropertyValue('font-size');
  if (!current) return;
  let original = _adminFontSizeOriginals.get(style);
  if (!original) {
    original = { value: current, priority: style.getPropertyPriority('font-size') };
    _adminFontSizeOriginals.set(style, original);
  }
  const value = scale === 1 ? original.value : `calc((${original.value}) * ${scale})`;
  if (!CSS.supports('font-size', value) || current === value) return;
  style.setProperty('font-size', value, original.priority);
}

function _scaleAdminStylesheetRules(rules, scale) {
  for (const rule of rules) {
    if (rule.style && rule.selectorText !== '.topbar-text-size-control') {
      _scaleAdminFontDeclaration(rule.style, scale);
    }
    if (rule.cssRules) _scaleAdminStylesheetRules(rule.cssRules, scale);
  }
}

function _scaleAdminInlineStyles(root, scale) {
  if (root instanceof Element && root.hasAttribute('style')) {
    _scaleAdminFontDeclaration(root.style, scale);
  }
  root.querySelectorAll?.('[style]').forEach(element => _scaleAdminFontDeclaration(element.style, scale));
}

function setAdminTextSize(size, persist = true) {
  const percentage = _normalizeAdminTextSize(size);
  if (percentage === null) return;
  const scale = percentage / 100;
  _adminTextScale = scale;
  document.documentElement.dataset.adminTextSize = String(percentage);
  document.documentElement.dataset.adminTextSizeExpanded = String(percentage > ADMIN_TEXT_SIZE_MIN);
  for (const sheet of document.styleSheets) {
    try {
      _scaleAdminStylesheetRules(sheet.cssRules, scale);
    } catch (error) {
      console.warn('文字サイズ設定を適用できないスタイルシートがあります:', sheet.href || 'inline', error);
    }
  }
  _scaleAdminInlineStyles(document.documentElement, scale);
  const control = document.getElementById('admin-text-size');
  if (control) {
    if (Number(control.value) !== percentage) control.value = String(percentage);
    control.setAttribute('aria-valuetext', `${percentage}%`);
  }
  const output = document.getElementById('admin-text-size-value');
  if (output) output.textContent = `${percentage}%`;
  if (persist) {
    try {
      localStorage.setItem(ADMIN_TEXT_SIZE_KEY, String(percentage));
    } catch (error) {
      console.warn('文字サイズ設定を保存できませんでした:', error);
    }
  }
}

function initAdminTextSize() {
  const control = document.getElementById('admin-text-size');
  if (!control) return;
  let percentage = ADMIN_TEXT_SIZE_MIN;
  try {
    const saved = localStorage.getItem(ADMIN_TEXT_SIZE_KEY);
    percentage = _normalizeAdminTextSize(saved) ?? percentage;
  } catch (error) {
    console.warn('保存済みの文字サイズ設定を読み込めませんでした:', error);
  }
  setAdminTextSize(percentage, false);
  if (_adminTextSizeObserver || !window.MutationObserver) return;
  _adminTextSizeObserver = new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'attributes') {
        _scaleAdminFontDeclaration(record.target.style, _adminTextScale);
      } else {
        record.addedNodes.forEach(node => {
          if (node instanceof Element) _scaleAdminInlineStyles(node, _adminTextScale);
        });
      }
    }
  });
  _adminTextSizeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style'],
    childList: true,
    subtree: true
  });
}

/* ---------------- トースト ---------------- */
// 同一メッセージの連投を抑制する（自動更新=6秒ポーリングでサーバー異常が
// 続くと同じエラーが毎回ポップアップして画面が埋まるのを防ぐ）。
// 同じメッセージは2秒以内に再表示しない。
const _lastToastShownAt = new Map();
const TOAST_DEDUPE_MS = 2000;
function showToast(msg, type) {
  const region = document.getElementById('toast-region');
  if (!region) return;
  const key = String(type || '') + '|' + msg;
  const now = Date.now();
  const last = _lastToastShownAt.get(key) || 0;
  if (now - last < TOAST_DEDUPE_MS) return;
  _lastToastShownAt.set(key, now);
  const el = document.createElement('div');
  el.className = 'toast' + (type === 'error' ? ' is-error' : '');
  el.innerHTML = `<span class="toast-dot"></span><span>${escHtml(msg)}</span>`;
  region.appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity .2s, transform .2s';
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    setTimeout(() => el.remove(), 220);
  }, 3400);
}

/* ---------------- 確認ダイアログ（Promise化） ---------------- */
const _dialogStates = new WeakMap();

function _dialogFocusableElements(dialog) {
  return Array.from(dialog.querySelectorAll(
    'a[href], button:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'
  )).filter(element => !element.closest('[hidden]') && element.getAttribute('aria-hidden') !== 'true');
}

function _trapDialogTab(event, dialog) {
  if (event.key !== 'Tab') return;
  const focusable = _dialogFocusableElements(dialog);
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (!first) {
    event.preventDefault();
    if (!dialog.hasAttribute('tabindex')) dialog.setAttribute('tabindex', '-1');
    dialog.focus();
  } else if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (document.activeElement === last || !dialog.contains(document.activeElement))) {
    event.preventDefault();
    first.focus();
  }
}

function showConfirm(title, message, opts) {
  opts = opts || {};
  return new Promise(resolve => {
    const overlay = document.getElementById('confirm-overlay');
    const returnFocus = document.activeElement;
    document.getElementById('confirm-title').textContent = title;
    document.getElementById('confirm-message').textContent = message;
    const okBtn = document.getElementById('confirm-ok-btn');
    const cancelBtn = document.getElementById('confirm-cancel-btn');
    okBtn.textContent = opts.okLabel || '実行する';
    okBtn.className = 'btn ' + (opts.danger === false ? 'btn-primary' : 'btn-danger-solid');

    const cleanup = (result) => {
      overlay.classList.remove('is-open');
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      overlay.removeEventListener('click', onBackdrop);
      document.removeEventListener('keydown', onKey);
      if (returnFocus && returnFocus.isConnected !== false && typeof returnFocus.focus === 'function') {
        returnFocus.focus();
      }
      resolve(result);
    };
    const onOk = () => cleanup(true);
    const onCancel = () => cleanup(false);
    const onBackdrop = (e) => { if (e.target === overlay) cleanup(false); };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        cleanup(false);
        return;
      }
      _trapDialogTab(e, overlay.querySelector('[role="alertdialog"]'));
    };

    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    overlay.addEventListener('click', onBackdrop);
    document.addEventListener('keydown', onKey);
    overlay.classList.add('is-open');
    okBtn.focus();
  });
}

function closeDialog(id) {
  const overlay = document.getElementById(id);
  const state = _dialogStates.get(overlay);
  if (state) {
    overlay.removeEventListener('keydown', state.onKey);
    _dialogStates.delete(overlay);
  }
  overlay.classList.remove('is-open');
  if (state && state.returnFocus && state.returnFocus.isConnected !== false
    && typeof state.returnFocus.focus === 'function') {
    state.returnFocus.focus();
  }
}
function openDialog(id) {
  const overlay = document.getElementById(id);
  if (_dialogStates.has(overlay)) return;
  const dialog = overlay.querySelector('[role="dialog"], [role="alertdialog"]');
  if (!dialog) throw new Error(`ダイアログが見つかりません: ${id}`);
  const state = {
    dialog,
    returnFocus: document.activeElement,
    onKey: event => _trapDialogTab(event, dialog)
  };
  _dialogStates.set(overlay, state);
  overlay.addEventListener('keydown', state.onKey);
  overlay.classList.add('is-open');
  const first = _dialogFocusableElements(dialog)[0];
  if (first) first.focus();
  else {
    if (!dialog.hasAttribute('tabindex')) dialog.setAttribute('tabindex', '-1');
    dialog.focus();
  }
}

/* ---------------- ボタンローディング状態 ---------------- */
// スピナーは innerHTML を書き換えず、CSS(::after) で出す方式です。
// そのためローディング中も元のラベルは DOM に残っています。
// 退避済みの HTML は 1 回のローディングでのみ有効なので、
// 戻し終わった時点で必ず破棄します。
function setBtnLoading(btn) {
  if (!btn) return;
  // 2回目の呼び出しで退避し直さない。スピナー付きの HTML を
  // 退避してしまうと、戻すときにラベルの文言が変わってしまうためです。
  if (btn.dataset.prevHtml === undefined) btn.dataset.prevHtml = btn.innerHTML;
  btn.classList.add('btn-loading');
  btn.disabled = true;
}
function resetBtn(btn) {
  if (!btn) return;
  if (btn.dataset.prevHtml !== undefined) {
    btn.innerHTML = btn.dataset.prevHtml;
    // 破棄しないと、ローディング中にラベルを書き換えたあとに
    // 古いラベルへ戻ってしまいます。
    delete btn.dataset.prevHtml;
  }
  btn.classList.remove('btn-loading');
  btn.disabled = false;
}
async function runWithBtnLoading(btn, action) {
  if (!btn) return action();
  setBtnLoading(btn);
  try {
    return await action();
  } finally {
    resetBtn(btn);
  }
}

/* ---------------- テーマ切替 ---------------- */
function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  const sun = document.getElementById('theme-icon-sun');
  const moon = document.getElementById('theme-icon-moon');
  if (sun) sun.style.display = theme === 'dark' ? 'block' : 'none';
  if (moon) moon.style.display = theme === 'dark' ? 'none' : 'block';
  const themeToggle = document.getElementById('theme-toggle');
  if (themeToggle) {
    const label = theme === 'dark' ? 'ライトモードに切替' : 'ダークモードに切替';
    themeToggle.setAttribute('aria-label', label);
    themeToggle.title = label;
  }
  try { localStorage.setItem('admin-theme', theme); } catch (e) { }
}
function toggleTheme() {
  const cur = document.documentElement.getAttribute('data-theme') || 'dark';
  applyTheme(cur === 'dark' ? 'light' : 'dark');
}
(function initTheme() {
  let saved = null;
  try { saved = localStorage.getItem('admin-theme'); } catch (e) { }
  applyTheme(saved || 'dark');
})();

/* ---------------- 検索クリアボタン ---------------- */
function toggleSearchClear(input) {
  const wrap = input && input.closest ? input.closest('.search-input-wrap') : null;
  if (!wrap) return;
  if (input.value) wrap.classList.add('has-query');
  else wrap.classList.remove('has-query');
}
function clearSearch(inputId, callback) {
  const input = document.getElementById(inputId);
  if (!input) return;
  input.value = '';
  const wrap = input.closest ? input.closest('.search-input-wrap') : null;
  if (wrap) wrap.classList.remove('has-query');
  if (typeof callback === 'function') callback();
  input.focus();
}

/* ---------------- フィルター状態の sessionStorage 保存・復元 ---------------- */
const _FILTER_STORAGE_KEY = 'admin_filter_state';
const _FILTER_FIELDS = {
  active: {
    search: 'active-search', status: 'active-status-filter',
    grade: 'active-grade-filter', class: 'active-class-filter',
    from: 'active-date-from', to: 'active-date-to'
  },
  history: {
    search: 'history-search', status: 'history-status-filter',
    grade: 'history-grade-filter', class: 'history-class-filter',
    dateField: 'history-date-field-filter',
    from: 'history-date-from', to: 'history-date-to'
  },
  recordings: {
    search: 'rec-search', type: 'rec-type-filter',
    grade: 'rec-grade-filter', class: 'rec-class-filter',
    from: 'rec-date-from', to: 'rec-date-to'
  },
  failures: { search: 'fail-search', status: 'fail-status-filter' },
  blacklist: { search: 'bl-search', status: 'bl-status-filter' },
  users: { search: 'users-search', status: 'users-status-filter' },
  audit: { search: 'audit-search-input' }
};
function saveFilterState(view) {
  try {
    const state = JSON.parse(sessionStorage.getItem(_FILTER_STORAGE_KEY) || '{}');
    const fields = _FILTER_FIELDS[view];
    if (!fields) return;
    state[view] = {};
    for (const [key, id] of Object.entries(fields)) {
      const element = document.getElementById(id);
      if (element) state[view][key] = element.value || '';
    }
    sessionStorage.setItem(_FILTER_STORAGE_KEY, JSON.stringify(state));
  } catch (e) { /* 無視 */ }
}
function restoreFilterState(view) {
  try {
    const state = JSON.parse(sessionStorage.getItem(_FILTER_STORAGE_KEY) || '{}');
    const fields = _FILTER_FIELDS[view];
    const values = state[view];
    if (!fields || !values) return;
    for (const [key, id] of Object.entries(fields)) {
      const element = document.getElementById(id);
      let value = values[key];
      if (value === undefined && (key === 'from' || key === 'to') && values.date) {
        value = values.date;
      }
      if (!element || value === undefined) continue;
      element.value = value;
      if (key === 'search') toggleSearchClear(element);
    }
  } catch (e) { /* 無視 */ }
}

