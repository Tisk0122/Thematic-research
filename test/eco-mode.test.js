'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'js', 'eco-mode.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const adminHtml = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');
const adminSource = fs.readFileSync(path.join(root, 'js', 'admin.js'), 'utf8');
const settingsSource = fs.readFileSync(path.join(root, 'local-db', 'lending.js'), 'utf8');
const styles = fs.readFileSync(path.join(root, 'css', 'eco-mode.css'), 'utf8');

function createHarness({
  activePage = 'top',
  nightStart = '20:00',
  nightEnd = '05:00',
  statusVisible = false,
  ecoModeEnabled = true,
  testMode = false,
  screenOffEnabled = true,
  screenOffMinutes = 5,
  currentTime = new Date(2026, 0, 1, 12, 0),
  fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) })
} = {}) {
  const timers = [];
  const intervals = [];
  const fetchRequests = [];
  const listeners = new Map();
  const classes = new Set();
  let now = currentTime;
  const makeElement = (display = 'none', initialClasses = []) => ({
    display,
    hidden: true,
    dataset: {},
    textContent: '',
    eventListeners: new Map(),
    classList: {
      contains: name => initialClasses.includes(name) || classes.has(name),
      add: name => classes.add(name),
      remove: name => classes.delete(name)
    },
    addEventListener(type, listener) {
      this.eventListeners.set(type, listener);
    },
    removeEventListener(type, listener) {
      if (this.eventListeners.get(type) === listener) this.eventListeners.delete(type);
    },
    setAttribute() {},
    focus() {},
    isConnected: true
  });
  const page = makeElement('block', activePage === 'top' ? ['active'] : []);
  const overlay = makeElement();
  const bodyClasses = new Set();
  const elements = new Map([
    ['eco-mode-overlay', overlay],
    ['eco-mode-title', makeElement()],
    ['eco-mode-subtitle', makeElement()],
    ['eco-mode-clock', makeElement()],
    ['eco-mode-date', makeElement()],
    ['eco-mode-power-error', makeElement()],
    ['page-top', page],
    ['loading-overlay', makeElement('none')],
    ['idle-overlay', null],
    ['daily-checkout-closed', makeElement(statusVisible ? 'flex' : 'none')],
    ['maintenance-overlay', makeElement('none')],
    ['lending-suspended-overlay', makeElement('none')],
    ['arduino-down-overlay', makeElement('none')]
  ]);
  const document = {
    body: {
      dataset: { page: 'kiosk' },
      classList: {
        add: name => bodyClasses.add(name),
        remove: name => bodyClasses.delete(name)
      }
    },
    visibilityState: 'visible',
    activeElement: { isConnected: true, focus() {} },
    getElementById: id => elements.get(id) || null,
    querySelectorAll: selector => selector === '.page' ? [page] : [],
    addEventListener(type, listener) {
      listeners.set(type, listener);
    }
  };
  class MutationObserver {
    observe() {}
  }
  const window = {
    getComputedStyle: element => ({ display: element.display }),
    addEventListener() {}
  };
  class HarnessDate extends Date {
    constructor(...args) {
      super(...(args.length ? args : [now.getTime()]));
    }

    static now() {
      return now.getTime();
    }
  }
  const context = {
    document,
    window,
    Element: class Element {},
    MutationObserver,
    _sysSettings: {
      ecoModeEnabled,
      testMode,
      ecoModeScreenOffEnabled: screenOffEnabled,
      ecoModeIdleMinutes: 2,
      ecoModeNightStart: nightStart,
      ecoModeNightEnd: nightEnd,
      ecoModeScreenOffMinutes: screenOffMinutes
    },
    setTimeout(callback, delay) {
      timers.push({ callback, delay });
      return timers.length;
    },
    clearTimeout(id) {
      if (timers[id - 1]) timers[id - 1].cancelled = true;
    },
    setInterval(callback, delay) {
      callback.delay = delay;
      intervals.push(callback);
      return intervals.length;
    },
    clearInterval() {},
    Date: HarnessDate,
    fetch(...args) {
      fetchRequests.push(args);
      return fetchImpl(...args);
    },
    Intl
  };
  vm.createContext(context);
  vm.runInContext(source, context);
  function dispatch(type) {
    const event = {
      type,
      defaultPrevented: false,
      propagationStopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.propagationStopped = true; }
    };
    listeners.get(type)?.(event);
    return event;
  }
  return {
    context,
    timers,
    intervals,
    overlay,
    bodyClasses,
    dispatch,
    fetchRequests,
    elements,
    setTime(date) { now = date; }
  };
}

test('エコモードはトップ画面で設定時間後に表示する', () => {
  const { context, timers, intervals, overlay, bodyClasses, elements } = createHarness();

  assert.equal(timers.length, 1);
  assert.equal(timers[0].delay, 120000);
  timers[0].callback();
  assert.equal(overlay.hidden, false);
  assert.equal(bodyClasses.has('eco-mode-active'), true);
  assert.match(elements.get('eco-mode-clock').textContent, /\d{2}:\d{2}:\d{2}/);
  assert.equal(intervals.some(interval => interval.delay === 1000), true);
  assert.equal(context.window.EcoMode.isNightTimeAt(new Date(2026, 0, 1, 23, 0), '19:00', '07:00'), true);
  assert.equal(context.window.EcoMode.isNightTimeAt(new Date(2026, 0, 2, 6, 59), '19:00', '07:00'), true);
  assert.equal(context.window.EcoMode.isNightTimeAt(new Date(2026, 0, 2, 7, 0), '19:00', '07:00'), false);
  assert.equal(context.window.EcoMode.isNightTimeAt(new Date(2026, 0, 2, 12, 0), '19:00', '07:00'), false);
  assert.equal(context.window.EcoMode.isNightTimeAt(new Date(2026, 0, 2, 20, 0), '20:00', '20:00'), false);
});

test('トップ画面以外や停止画面ではエコモードを表示しない', () => {
  const otherPage = createHarness({ activePage: 'checkout' });
  const stopped = createHarness({ statusVisible: true });
  const disabled = createHarness({ ecoModeEnabled: false });

  assert.equal(otherPage.timers.length, 0);
  assert.equal(stopped.timers.length, 0);
  assert.equal(disabled.timers.length, 0);
});

test('エコモード画面をタップするとフェードして元の画面に戻る', () => {
  for (const type of ['pointerdown', 'touchstart', 'click']) {
    const { timers, overlay, bodyClasses, dispatch } = createHarness();
    timers[0].callback();

    const event = dispatch(type);

    assert.equal(overlay.hidden, false, type);
    assert.equal(overlay.classList.contains('is-leaving'), true, type);
    assert.equal(bodyClasses.has('eco-mode-active'), false, type);
    assert.equal(event.defaultPrevented, true, type);
    assert.equal(event.propagationStopped, true, type);
    const transitionTimer = timers.find(timer => timer.delay === 450);
    assert.ok(transitionTimer, type);
    transitionTimer.callback();
    assert.equal(overlay.hidden, true, type);
    assert.equal(overlay.classList.contains('is-leaving'), false, type);
  }
});

test('夜間に設定時間無操作が続くとモニター消灯APIを呼ぶ', async () => {
  const { timers, overlay, fetchRequests } = createHarness({
    currentTime: new Date(2026, 0, 1, 22, 0),
    screenOffMinutes: 5
  });
  const screenOffTimer = timers.find(timer => timer.delay === 5 * 60 * 1000);
  assert.ok(screenOffTimer);

  await screenOffTimer.callback();

  assert.equal(overlay.hidden, false);
  assert.equal(fetchRequests.length, 1);
  assert.equal(fetchRequests[0][0], '/api/display/suspend');
  assert.equal(fetchRequests[0][1].method, 'POST');
});

test('夜間は停止画面中にモニター消灯APIを呼ばない', async () => {
  const { timers, overlay, fetchRequests } = createHarness({
    statusVisible: true,
    currentTime: new Date(2026, 0, 1, 22, 0)
  });
  const screenOffTimer = timers.find(timer => timer.delay === 5 * 60 * 1000);
  assert.equal(screenOffTimer, undefined);

  assert.equal(overlay.hidden, true);
  assert.equal(fetchRequests.length, 0);
});

test('夜間帯へ切り替わった後も停止画面中の消灯タイマーを開始しない', () => {
  const { timers, intervals, setTime } = createHarness({ statusVisible: true });

  assert.equal(timers.length, 0);
  setTime(new Date(2026, 0, 1, 22, 0));
  intervals[0]();

  assert.equal(timers.length, 0);
});

test('テストシナリオからECO MODEを即時表示し、操作で解除しても画面消灯APIを呼ばない', () => {
  const { context, timers, overlay, fetchRequests, dispatch } = createHarness({
    testMode: true,
    ecoModeEnabled: false,
    currentTime: new Date(2026, 0, 1, 22, 0)
  });

  assert.equal(context.window.EcoMode.previewForTest(), true);
  assert.equal(overlay.hidden, false);
  assert.equal(timers.some(timer => timer.delay === 5 * 60 * 1000 && !timer.cancelled), false);
  assert.equal(fetchRequests.length, 0);

  dispatch('pointerdown');
  assert.equal(overlay.classList.contains('is-leaving'), true);
  assert.equal(fetchRequests.length, 0);
});

test('エコ画面と夜間モニター消灯は独立して有効・無効を切り替えられる', () => {
  const ecoScreenDisabled = createHarness({
    ecoModeEnabled: false,
    currentTime: new Date(2026, 0, 1, 22, 0)
  });
  const screenOffDisabled = createHarness({
    screenOffEnabled: false,
    currentTime: new Date(2026, 0, 1, 22, 0)
  });

  assert.equal(ecoScreenDisabled.timers.some(timer => timer.delay === 5 * 60 * 1000), true);
  assert.equal(screenOffDisabled.timers.some(timer => timer.delay === 120000), true);
  assert.equal(screenOffDisabled.timers.some(timer => timer.delay === 5 * 60 * 1000), false);
});

test('日中はモニター消灯を予約しない', () => {
  const { timers } = createHarness({ currentTime: new Date(2026, 0, 1, 12, 0) });
  assert.equal(timers.some(timer => timer.delay === 5 * 60 * 1000), false);
});

test('DPMS消灯に失敗した場合はエラーを画面に表示する', async () => {
  const { timers, elements } = createHarness({
    currentTime: new Date(2026, 0, 1, 22, 0),
    fetchImpl: async () => ({
      ok: false,
      status: 503,
      json: async () => ({ ok: false, error: 'X11セッションがありません' })
    })
  });
  const screenOffTimer = timers.find(timer => timer.delay === 5 * 60 * 1000);
  await screenOffTimer.callback();

  const error = elements.get('eco-mode-power-error');
  assert.equal(error.hidden, false);
  assert.match(error.textContent, /X11セッションがありません/);
});

test('エコモードは添付画像を使い、タップ復帰の案内を表示する', () => {
  assert.match(html, /src="img\/Eco_mode_image\.png"/);
  assert.match(html, /class="eco-mode-zzz"[\s\S]*?<span>Z<\/span>[\s\S]*?<span>z<\/span>[\s\S]*?<span>z<\/span>/);
  assert.match(html, /画面をタップすると、すぐに利用を再開できます/);
  assert.doesNotMatch(html, /eco-mode-action/);
  assert.match(styles, /\.eco-mode-overlay\s*\{[^}]*position:\s*fixed;[^}]*inset:\s*0;/s);
  assert.match(styles, /\.eco-mode-overlay\s*\{[^}]*transition:\s*opacity 400ms ease;/s);
  assert.doesNotMatch(html, /eco-mode-corner/);
  assert.doesNotMatch(styles, /eco-mode-corner/);
  assert.match(styles, /@keyframes eco-mascot-breathe/);
  assert.match(styles, /@keyframes eco-mascot-float/);
  assert.match(styles, /@keyframes eco-zzz-drift/);
  assert.match(adminHtml, /id="set-eco-mode-screen-off-minutes"[^>]*min="1" max="60"/);
  assert.match(adminHtml, /id="set-eco-mode-screen-off-enabled"/);
  assert.match(adminSource, /ecoModeScreenOffEnabled:\s*document\.getElementById\('set-eco-mode-screen-off-enabled'\)\.checked/);
  assert.match(adminSource, /set-eco-mode-idle-minutes'\)\.value = s\.ecoModeIdleMinutes \?\? 2/);
  assert.match(adminSource, /ecoModeScreenOffMinutes:\s*clampInt\(/);
  assert.match(settingsSource, /ecoModeIdleMinutes:\s*2/);
  assert.match(settingsSource, /ecoModeNightEnd:\s*'05:00'/);
  assert.match(settingsSource, /ecoModeScreenOffMinutes:\s*5/);
  assert.match(settingsSource, /merged\.ecoModeScreenOffMinutes,\s*1,\s*60/);
  assert.match(settingsSource, /'ecoModeScreenOffEnabled'/);
  assert.ok(fs.existsSync(path.join(root, 'img', 'Eco_mode_image.png')));
});
