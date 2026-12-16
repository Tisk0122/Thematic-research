'use strict';

(() => {
  const overlay = document.getElementById('eco-mode-overlay');
  if (!overlay) return;

  const statusOverlayIds = [
    'daily-checkout-closed',
    'maintenance-overlay',
    'lending-suspended-overlay',
    'arduino-down-overlay'
  ];
  let idleTimer = null;
  let screenOffTimer = null;
  let clockTimer = null;
  let hideTransitionTimer = null;
  let isActive = false;
  let screenOffAttempted = false;
  let testPreviewRequested = false;
  let lastActivityAt = Date.now();
  let previousFocus = null;

  function getSettings() {
    return typeof _sysSettings !== 'undefined' ? _sysSettings : {};
  }

  function isNightTimeAt(date, start, end) {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(start) ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(end) || start === end) return false;
    const nowMinutes = date.getHours() * 60 + date.getMinutes();
    const startMinutes = Number(start.slice(0, 2)) * 60 + Number(start.slice(3));
    const endMinutes = Number(end.slice(0, 2)) * 60 + Number(end.slice(3));
    return startMinutes < endMinutes
      ? nowMinutes >= startMinutes && nowMinutes < endMinutes
      : nowMinutes >= startMinutes || nowMinutes < endMinutes;
  }

  function isVisible(element) {
    return !!element && window.getComputedStyle(element).display !== 'none';
  }

  function isKioskVisible() {
    return document.body.dataset.page === 'kiosk' && document.visibilityState !== 'hidden';
  }

  function isNightTime(date = new Date()) {
    const settings = getSettings();
    return isNightTimeAt(date, settings.ecoModeNightStart || '20:00', settings.ecoModeNightEnd || '05:00');
  }

  function isEligible() {
    if (!isKioskVisible()) return false;
    const topPage = document.getElementById('page-top');
    if (!topPage || !topPage.classList.contains('active')) return false;
    if (isVisible(document.getElementById('loading-overlay')) &&
      document.getElementById('loading-overlay').classList.contains('show')) return false;
    if (isVisible(document.getElementById('idle-overlay'))) return false;
    return !statusOverlayIds.some(id => isVisible(document.getElementById(id)));
  }

  function updateDisplay() {
    const now = new Date();
    const night = isNightTime(now);
    overlay.dataset.night = String(night);
    document.getElementById('eco-mode-title').textContent = night ? 'おやすみモード' : 'ひと休み中';
    document.getElementById('eco-mode-subtitle').textContent = night
      ? 'ECO MODE — 画面焼け対策中'
      : 'ECO MODE — 操作待ち';
    document.getElementById('eco-mode-clock').textContent = now.toLocaleTimeString('ja-JP', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    });
    document.getElementById('eco-mode-date').textContent = now.toLocaleDateString('ja-JP', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      weekday: 'short'
    });
    syncNightOffTimer();
  }

  function clearIdleTimer() {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function clearScreenOffTimer() {
    if (screenOffTimer !== null) {
      clearTimeout(screenOffTimer);
      screenOffTimer = null;
    }
  }

  function syncNightOffTimer() {
    const settings = getSettings();
    if (testPreviewRequested || !isKioskVisible() || !isEligible() ||
      settings.ecoModeScreenOffEnabled === false || !isNightTime()) {
      clearScreenOffTimer();
      screenOffAttempted = false;
      return;
    }
    if (screenOffTimer !== null || screenOffAttempted) return;
    const minutes = Number.isFinite(settings.ecoModeScreenOffMinutes)
      ? Math.min(60, Math.max(1, settings.ecoModeScreenOffMinutes))
      : 5;
    const remaining = Math.max(0, minutes * 60 * 1000 - (Date.now() - lastActivityAt));
    screenOffTimer = setTimeout(requestDisplaySuspend, remaining);
  }

  async function requestDisplaySuspend() {
    screenOffTimer = null;
    if (testPreviewRequested || !isKioskVisible() || !isEligible() ||
      getSettings().ecoModeScreenOffEnabled === false || !isNightTime()) return;

    screenOffAttempted = true;
    clearIdleTimer();
    if (!isActive) show();

    try {
      const response = await fetch('/api/display/suspend', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store'
      });
      const result = await response.json();
      if (!response.ok || result.ok !== true) {
        throw new Error(result.error || `HTTP ${response.status}`);
      }
    } catch (error) {
      const message = String(error && error.message ? error.message : error).slice(0, 240);
      const status = document.getElementById('eco-mode-power-error');
      if (status) {
        status.textContent = `モニターを消灯できませんでした: ${message}`;
        status.hidden = false;
      }
      if (typeof window.showToast === 'function') {
        window.showToast(`夜間のモニター消灯に失敗しました: ${message}`, 'error');
      }
      if (typeof console !== 'undefined') console.error('夜間のDPMS消灯に失敗しました:', error);
    }
  }

  function finishHideTransition(event) {
    if (event && event.target !== overlay) return;
    if (hideTransitionTimer !== null) {
      clearTimeout(hideTransitionTimer);
      hideTransitionTimer = null;
    }
    overlay.removeEventListener('transitionend', finishHideTransition);
    overlay.classList.remove('is-leaving');
    overlay.hidden = true;
  }

  function hide({ restoreFocus = true, reschedule = true, animate = false } = {}) {
    if (!isActive) return;
    isActive = false;
    overlay.setAttribute('aria-hidden', 'true');
    document.body.classList.remove('eco-mode-active');
    const powerError = document.getElementById('eco-mode-power-error');
    if (powerError) {
      powerError.hidden = true;
      powerError.textContent = '';
    }
    if (clockTimer !== null) {
      clearInterval(clockTimer);
      clockTimer = null;
    }
    if (animate) {
      overlay.classList.add('is-leaving');
      overlay.addEventListener('transitionend', finishHideTransition);
      hideTransitionTimer = setTimeout(finishHideTransition, 450);
    } else {
      finishHideTransition();
    }
    if (restoreFocus && previousFocus && previousFocus.isConnected) previousFocus.focus();
    previousFocus = null;
    if (reschedule) refresh();
  }

  function show(forTest = false) {
    idleTimer = null;
    if (!isEligible() || (!forTest && getSettings().ecoModeEnabled === false)
      || (forTest && getSettings().testMode !== true)) return;
    if (hideTransitionTimer !== null) {
      clearTimeout(hideTransitionTimer);
      hideTransitionTimer = null;
    }
    overlay.removeEventListener('transitionend', finishHideTransition);
    overlay.classList.remove('is-leaving');
    isActive = true;
    previousFocus = document.activeElement;
    updateDisplay();
    overlay.hidden = false;
    overlay.setAttribute('aria-hidden', 'false');
    document.body.classList.add('eco-mode-active');
    overlay.focus({ preventScroll: true });
    clockTimer = setInterval(updateDisplay, 1000);
  }

  function refresh() {
    clearIdleTimer();
    syncNightOffTimer();
    if (testPreviewRequested) {
      if (!isEligible() || getSettings().testMode !== true) {
        hide({ restoreFocus: false, reschedule: false });
        return;
      }
      if (!isActive) show(true);
      else updateDisplay();
      return;
    }
    if (!isEligible() || getSettings().ecoModeEnabled === false) {
      hide({ restoreFocus: false, reschedule: false });
      return;
    }
    if (isActive) {
      updateDisplay();
      return;
    }
    const minutes = Number.isFinite(getSettings().ecoModeIdleMinutes)
      ? Math.min(30, Math.max(1, getSettings().ecoModeIdleMinutes))
      : 1;
    idleTimer = setTimeout(show, minutes * 60 * 1000);
  }

  function handleActivity(event) {
    lastActivityAt = Date.now();
    clearScreenOffTimer();
    screenOffAttempted = false;
    if (isActive) {
      if (testPreviewRequested) testPreviewRequested = false;
      event.preventDefault();
      event.stopPropagation();
      hide({ animate: true });
      return;
    }
    refresh();
  }

  const observer = new MutationObserver(refresh);
  document.querySelectorAll('.page').forEach(element => {
    observer.observe(element, { attributes: true, attributeFilter: ['class'] });
  });
  [...statusOverlayIds, 'loading-overlay', 'idle-overlay'].forEach(id => {
    const element = document.getElementById(id);
    if (element) observer.observe(element, { attributes: true, attributeFilter: ['class', 'style'] });
  });

  ['pointerdown', 'mousedown', 'click', 'keydown', 'wheel'].forEach(type => {
    document.addEventListener(type, handleActivity, true);
  });
  document.addEventListener('touchstart', handleActivity, { capture: true, passive: false });
  document.addEventListener('visibilitychange', refresh);

  setInterval(syncNightOffTimer, 60000);
  window.EcoMode = { refresh, isNightTimeAt };
  window.EcoMode.previewForTest = () => {
    if (getSettings().testMode !== true) return false;
    testPreviewRequested = true;
    clearIdleTimer();
    clearScreenOffTimer();
    if (isEligible()) show(true);
    return isActive;
  };
  window.EcoMode.clearTestPreview = () => {
    testPreviewRequested = false;
    clearScreenOffTimer();
    if (isActive) hide({ restoreFocus: false, reschedule: false });
    refresh();
  };
  refresh();
})();
