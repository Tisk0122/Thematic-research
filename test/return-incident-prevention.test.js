'use strict';

// 「返却したのに記録・ログ・録画が残らない」事象の再発防止に関する回帰テスト。
// 事象の原因は次の4点だったため、それぞれが塞がれていることを検証する。
//   1) 扉の開閉を一瞬で行うと「開」を取り逃し、閉扉を完了と判定できなかった
//   2) 返却フロー中に無操作タイムアウトでトップへ戻され、録画が削除された
//   3) returnComplete が失敗したまま保留キューが黙って破棄された
//   4) 失敗・中断の痕跡がどこにも残らなかった（管理画面でも気づけなかった）

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const read = (...parts) => fs.readFileSync(path.join(__dirname, '..', ...parts), 'utf8');
const serverSource = read('server.js');
const uiSource = read('js', 'ui.js');
const appSource = read('js', 'app.js');
const cameraSource = read('js', 'camera.js');
const lendingSource = read('local-db', 'lending.js');
const adminSource = read('js', 'admin.js');
const ecoStyles = read('css', 'eco-mode.css');

test('扉の「開いた事実」をサーバー側で保持し、クライアントの判定に渡す', () => {
  assert.match(serverSource, /const _doorOpenedAt = Object\.create\(null\);/);
  assert.match(serverSource, /if \(state === 'open'\) _doorOpenedAt\[deviceId\] = Date\.now\(\);/);
  assert.match(serverSource, /openedAt: \{ \.\.\._doorOpenedAt \}/);
  assert.match(uiSource, /function processDoorState\(isCurrentlyClosed, openedAtMs\)/);
  assert.match(uiSource, /openedAtMs >= _doorWaitStartTime - 1000/);
  assert.match(uiSource, /processDoorState\(isCurrentlyClosed, openedAtMs\)/);
  assert.match(uiSource, /openedAtMs = Number\(data\.openedAt\[deviceId\]\)/);
});

test('返却フロー中は無操作タイムアウトでトップへ戻さない', () => {
  const listStart = uiSource.indexOf('const NO_IDLE_TIMEOUT_PAGES = [');
  const listEnd = uiSource.indexOf('];', listStart);
  assert.notEqual(listStart, -1);
  const pages = uiSource.slice(listStart, listEnd);
  for (const page of ['return-confirm', 'return-checklist', 'damage-report', 'damage-teacher', 'damage-no-teacher']) {
    assert.match(pages, new RegExp(`'${page}'`), `${page} が無操作タイムアウト対象外であること`);
  }
});

test('返却フローの録画は離脱時に削除せず、中断として保存する', () => {
  assert.match(cameraSource, /if \(snapPage === 'return-confirm'\) \{/);
  assert.match(cameraSource, /interrupted: true/);
  assert.match(cameraSource, /interruptedAt: new Date\(\)\.toISOString\(\)/);
  assert.match(cameraSource, /let _sessionMeta = null;/);
  assert.match(cameraSource, /_sessionMeta = \{ \.\.\.\(meta \|\| \{\}\) \};/);
});

test('録画保存中は新しい録画を始めず、保存中のセッションも削除しない', () => {
  // 中断保存の直後に次の貸出が始まっても、保存中の映像を _forceStop が
  // 削除しないこと（録画が失われる競合の再発防止）。
  assert.match(cameraSource, /if \(_isSavingRecording\) \{\n    const finished = await _waitForRecordingSaveComplete\(\);/);
  assert.match(cameraSource, /const RECORDING_SAVE_WAIT_MS = 10000;/);
  assert.match(cameraSource, /録画の保存が終わらないため、新しい録画を開始できません/);
  assert.match(cameraSource, /保存処理中のため強制停止を中止します/);
});

test('録画の破棄が長引く場合だけローディングを表示する', () => {
  // すぐ終わる録画破棄でローディングを一瞬表示し、戻る遷移がちらつくのを防ぐ。
  assert.match(cameraSource, /showLoading\('録画を保存しています…', '保存が終わるまでお待ちください'\)/);
  assert.match(cameraSource, /if \(canShow && wasShown\) \{\n    showLoading\(prevLabel, prevSub\);/);
  assert.match(appSource, /async function _discardRecordingWithLoading\(\)/);
  const discardFlow = appSource.slice(
    appSource.indexOf('async function _discardRecordingWithLoading()'),
    appSource.indexOf('async function updateTopPageInBackground()', appSource.indexOf('async function _discardRecordingWithLoading()'))
  );
  assert.match(discardFlow, /showLoading\('録画を破棄しています…', 'しばらくお待ちください'\)/);
  assert.match(discardFlow, /await CameraModule\.stopAndDeleteRecording\('cancel'\)/);
  assert.match(discardFlow, /finally \{\s*hideLoading\(\);/);
  const backFromCheckout = appSource.slice(
    appSource.indexOf('async function backFromCheckout()'),
    appSource.indexOf('async function backFromReturnConfirm()')
  );
  assert.match(backFromCheckout, /await _discardRecordingWithLoading\(\);/);
  const backFromReturnConfirm = appSource.slice(
    appSource.indexOf('async function backFromReturnConfirm()'),
    appSource.indexOf('async function _discardRecordingWithLoading()')
  );
  assert.match(backFromReturnConfirm, /await _discardRecordingWithLoading\(\);/);
});

test('共通ローディングは処理が長引いた場合だけ表示し、保留中の表示はキャンセルできる', () => {
  const loadingDelay = uiSource.match(/const LOADING_SHOW_DELAY_MS = \d+;/)?.[0];
  const loadingState = uiSource.match(/let _loadingShowTimer = null;/)?.[0];
  const loadingFunctions = uiSource.match(/function _startLoadingSafetyTimer\(overlay\) \{[\s\S]*?\n\}\n\nfunction showLoading[\s\S]*?\n\}\n\nfunction hideLoading[\s\S]*?\n\}/)?.[0];
  assert.ok(loadingDelay);
  assert.ok(loadingState);
  assert.ok(loadingFunctions);

  let now = 0;
  let nextTimerId = 1;
  const timers = new Map();
  const advance = (duration) => {
    const target = now + duration;
    while (true) {
      const next = [...timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      const [id, timer] = next;
      timers.delete(id);
      now = timer.at;
      timer.callback();
    }
    now = target;
  };
  const classList = () => {
    const classes = new Set();
    return {
      add: (value) => classes.add(value),
      remove: (value) => classes.delete(value),
      contains: (value) => classes.has(value)
    };
  };
  const elements = new Map([
    ['loading-overlay', { classList: classList() }],
    ['loading-label', { textContent: '' }],
    ['loading-sub', { textContent: '' }],
    ['loading-progress-bar', { style: {}, classList: classList() }],
    ['loading-percentage', { textContent: '' }]
  ]);
  const context = {
    clearTimeout: (id) => timers.delete(id),
    document: {
      body: { style: {} },
      getElementById: (id) => elements.get(id)
    },
    setTimeout: (callback, delay) => {
      const id = nextTimerId++;
      timers.set(id, { callback, at: now + delay });
      return id;
    },
    showFlash: () => {},
    startIdleTimer: () => {},
    stopIdleTimer: () => {},
    window: {}
  };
  vm.runInNewContext(`${loadingDelay}\n${loadingState}\n${loadingFunctions}`, context);

  context.showLoading('短い処理');
  advance(299);
  assert.equal(elements.get('loading-overlay').classList.contains('show'), false);
  context.hideLoading('短い処理');
  advance(500);
  assert.equal(elements.get('loading-overlay').classList.contains('show'), false);

  context.showLoading('時間のかかる処理');
  advance(300);
  assert.equal(elements.get('loading-overlay').classList.contains('show'), true);
  assert.equal(context.document.body.style.pointerEvents, 'none');
  context.hideLoading('別の処理');
  assert.equal(elements.get('loading-overlay').classList.contains('show'), true);
  context.hideLoading('時間のかかる処理');
  assert.equal(elements.get('loading-overlay').classList.contains('show'), false);
  assert.equal(context.document.body.style.pointerEvents, '');
});

test('貸出・返却のメール入力は同じ完了スタイル判定を使う', () => {
  assert.match(appSource, /function _updateEmailInputCompletion\(input, requiredLength\)/);
  assert.match(appSource, /_updateEmailInputCompletion\(el, _emailMaxLength\(\)\)/);
  assert.match(appSource, /_updateEmailInputCompletion\(emailPart, state\.pattern \? state\.pattern\.length : 0\)/);
  assert.match(appSource, /group\.classList\.toggle\('email-input-group--full', max > 0 && input\.value\.length >= max\)/);

  const helperSource = appSource.match(/function _updateEmailInputCompletion\(input, requiredLength\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(helperSource);
  const updateCompletion = vm.runInNewContext(`(${helperSource})`);
  const classes = new Set();
  const group = {
    classList: {
      toggle(name, enabled) {
        if (enabled) classes.add(name);
        else classes.delete(name);
      }
    }
  };
  const input = { value: '1234', closest: () => group };
  updateCompletion(input, 4);
  assert.equal(classes.has('email-input-group--full'), true);
  input.value = '123';
  updateCompletion(input, 4);
  assert.equal(classes.has('email-input-group--full'), false);
});

test('貸出・返却とも解錠中と閉扉確認後の処理中を表示する', () => {
  const checkoutFlow = appSource.slice(
    appSource.indexOf('async function finalizeCheckout()'),
    appSource.indexOf('async function doCheckoutComplete()')
  );
  const returnFlow = appSource.slice(
    appSource.indexOf('async function proceedToReturnDoor()'),
    appSource.indexOf('async function _finalizeReturn(')
  );
  assert.match(checkoutFlow, /showLoading\('解錠中\.\.\.', '扉の応答を待っています'\)/);
  assert.match(returnFlow, /showLoading\('解錠中\.\.\.', '扉の応答を待っています'\)/);
  assert.match(uiSource, /if \(!unlockLoadingDismissed\) \{\s*unlockLoadingDismissed = true;\s*hideLoading\('解錠中\.\.\.'\);/);
  assert.match(uiSource, /showLoading\(\s*isCheckout \? '貸出を記録しています\.\.\.' : '返却を記録しています\.\.\.'/);
  assert.match(uiSource, /function hideLoading\(expectedLabel\) \{\s*const labelEl = document\.getElementById\('loading-label'\);\s*if \(expectedLabel && labelEl && labelEl\.textContent !== expectedLabel\) return;\s*if \(_loadingShowTimer\)/);
});

test('返却の失敗・中断・保留破棄は必ずサーバーログに痕跡を残す', () => {
  assert.match(appSource, /function _reportReturnIncident\(kind, detail = \{\}\)/);
  assert.match(appSource, /`\$\{ARDUINO_SERVER\}\/logs`/);
  assert.match(appSource, /_reportReturnIncident\('finalize_failed'/);
  assert.match(appSource, /_reportReturnIncident\('finalize_error'/);
  assert.match(appSource, /_reportReturnIncident\('left_before_completion'/);
  assert.match(appSource, /_reportReturnIncident\('retry_permanent_error'/);
  assert.match(appSource, /_reportReturnIncident\(exhausted \? 'retry_exhausted' : 'retry_expired'/);
});

test('返却手続き中（本人確認済み・未確定）の記録を管理画面で気づける', () => {
  assert.match(lendingSource, /returnVerifiedAt: r\.return_verified_at \? _safeISO\(r\.return_verified_at\) : ''/);
  assert.match(adminSource, /返却手続き中・記録未確定/);
  assert.match(adminSource, /const returnPending = loans\.filter\(loan => loan\.returnVerifiedAt && !loan\.isPrepared\)\.length;/);
  assert.match(adminSource, /title: '返却が記録されていない可能性'/);
});

test('エコモード復帰直後のタップが透明オーバーレイに吸われない', () => {
  const start = ecoStyles.indexOf('.eco-mode-overlay.is-leaving {');
  assert.notEqual(start, -1);
  const block = ecoStyles.slice(start, ecoStyles.indexOf('}', start));
  assert.match(block, /pointer-events:\s*none;/);
});
