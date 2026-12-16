'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'logout-check.js'), 'utf8');
const app = fs.readFileSync(path.join(__dirname, '..', 'js', 'app.js'), 'utf8');
const pageStyles = fs.readFileSync(path.join(__dirname, '..', 'css', 'pages.css'), 'utf8');

function createHarness(play, modelLoad = async () => ({ getTotalClasses: () => 1, predict: async () => [] })) {
  const intervals = [];
  const listeners = new Map();
  const stream = { active: true };
  const video = {
    readyState: 2,
    videoWidth: 640,
    videoHeight: 480,
    style: { display: 'none' },
    srcObject: null,
    addEventListener(name, callback) { listeners.set(name, callback); },
    removeEventListener(name) { listeners.delete(name); },
    play,
  };
  const canvas = {
    getContext: () => ({ drawImage() {} }),
  };
  const context = {
    window: {},
    document: {
      getElementById: id => id === 'logout-cam-video' ? video : null,
      createElement: () => canvas,
    },
    CameraModule: {
      getStream: () => stream,
    },
    tmImage: {
      load: modelLoad,
    },
    setInterval: callback => { intervals.push(callback); return intervals.length; },
    clearInterval() {},
    setTimeout,
    clearTimeout,
    Promise,
    console: { warn() {}, error() {}, log() {} },
  };
  vm.runInNewContext(source, context);
  return { module: context.window.LogoutCheck, video, intervals };
}

test('ログアウト確認は初回推論の完了後に映像プレビューを準備完了にする', async () => {
  let previewReady = false;
  const { module, video, intervals } = createHarness(async () => {});

  await module.start({ onPreviewReady: () => { previewReady = true; } });

  assert.equal(video.muted, true);
  assert.equal(video.playsInline, true);
  assert.equal(video.autoplay, true);
  assert.equal(video.style.display, '');
  assert.equal(previewReady, true);
  assert.equal(intervals.length, 1);
  module.stop();
});

test('ログアウト確認は初回推論中に準備完了を通知せず、完了後に認識を継続する', async () => {
  let resolvePrediction;
  let predictStarted = false;
  let previewReady = false;
  let markPredictionStarted;
  let startTimeout;
  const predictionStarted = new Promise(resolve => { markPredictionStarted = resolve; });
  const modelLoad = async () => ({
    getTotalClasses: () => 1,
    predict: () => {
      predictStarted = true;
      markPredictionStarted();
      return new Promise(resolve => { resolvePrediction = resolve; });
    },
  });
  const { module, intervals } = createHarness(async () => {}, modelLoad);

  const start = module.start({ onPreviewReady: () => { previewReady = true; } });
  await Promise.race([
    predictionStarted,
    new Promise((_, reject) => {
      startTimeout = setTimeout(() => reject(new Error('初回推論が開始されませんでした')), 5000);
    }),
  ]);
  clearTimeout(startTimeout);

  assert.equal(predictStarted, true);
  assert.equal(previewReady, false);
  assert.equal(intervals.length, 0);

  resolvePrediction([]);
  await start;

  assert.equal(previewReady, true);
  assert.equal(intervals.length, 1);
  module.stop();
});

test('video.play() が拒否された場合は失敗を通知し、認識待ちに入らない', async () => {
  const playbackError = new Error('再生を開始できません');
  playbackError.name = 'NotAllowedError';
  let reportedError = null;
  const { module, video, intervals } = createHarness(async () => { throw playbackError; });

  await module.start({ onError: error => { reportedError = error; } });

  assert.equal(reportedError.name, playbackError.name);
  assert.equal(reportedError.stage, 'preview');
  assert.equal(reportedError.message, playbackError.message);
  assert.equal(video.srcObject, null);
  assert.equal(intervals.length, 0);
});

test('画面認識モデルの読み込み中もライブ映像を表示し、自動認識は待機する', async () => {
  let resolveModel;
  const modelLoad = () => new Promise(resolve => { resolveModel = resolve; });
  let previewReady = false;
  const { module, video, intervals } = createHarness(async () => {}, modelLoad);

  const start = module.start({
    onPreviewReady: () => { previewReady = true; },
  });
  await Promise.resolve();
  assert.equal(video.style.display, '');
  assert.ok(video.srcObject, 'モデルのロードと並行してカメラ映像を接続する');
  assert.equal(previewReady, false);
  assert.equal(intervals.length, 0);

  resolveModel({ getTotalClasses: () => 1, predict: async () => [] });
  await start;

  assert.equal(previewReady, true);
  assert.equal(video.style.display, '');
  assert.ok(video.srcObject);
  assert.equal(intervals.length, 1);
  module.stop();
});

test('画面認識モデルの読み込み失敗はプレビュー準備完了にせずエラー段階を通知する', async () => {
  const modelLoad = async () => { throw new Error('モデルファイルを取得できません'); };
  let previewReady = false;
  let reportedError = null;
  const { module, video, intervals } = createHarness(async () => {}, modelLoad);

  await module.start({
    onPreviewReady: () => { previewReady = true; },
    onError: error => { reportedError = error; },
  });

  assert.equal(previewReady, false);
  assert.equal(reportedError.stage, 'model');
  assert.equal(video.style.display, '', '認識モデルに失敗してもカメラ映像を表示する');
  assert.ok(video.srcObject);
  assert.equal(intervals.length, 0);
});

test('ログアウト確認は画面遷移完了後に開始し、時間超過時はローディングを解除する', () => {
  const startFlow = app.slice(app.indexOf('async function startLogoutCameraCheck()'), app.indexOf('function openLogoutExampleModal()'));
  const cameraFlow = app.slice(app.indexOf('function _startLogoutCameraCheck()'), app.indexOf('function _updateLogoutLaunchBtn('));
  assert.match(startFlow, /await goTo\('logout-verify'\);\s*_startLogoutCameraCheck\(\);/);
  assert.match(cameraFlow, /if \(loadingEl\) loadingEl\.style\.display = 'none';/);
  assert.match(cameraFlow, /if \(!isPageActive\('logout-verify'\) \|\| _chkState\[1\]\) return;/);
});

test('カメラ画面を開いた瞬間に前回の成功表示（緑）が残らない', () => {
  // 確認済みのクラスが残ったままページを表示すると、遷移アニメーションの間
  // だけ「確認できました！」の緑のオーバーレイが見えてしまう。
  const cleanupFlow = app.slice(
    app.indexOf('function _cleanupLogoutSession()'),
    app.indexOf('function _setLogoutCameraPreviewError(')
  );
  assert.match(cleanupFlow, /_resetLogoutCameraPreview\(\);/);
  assert.match(cleanupFlow, /logout-cam-preview--pending/);
  assert.match(cleanupFlow, /if \(video\) video\.style\.display = 'none';/);

  const startFlow = app.slice(
    app.indexOf('async function startLogoutCameraCheck()'),
    app.indexOf('function openLogoutExampleModal()')
  );
  assert.ok(
    startFlow.indexOf('_resetLogoutCameraPreview();') < startFlow.indexOf("await goTo('logout-verify');"),
    'ページを表示する前に状態を戻す'
  );
});

test('成功表示は--confirmedのときだけ表示される', () => {
  const successStyles = pageStyles.slice(
    pageStyles.indexOf('.logout-cam-success {'),
    pageStyles.indexOf('.logout-cam-success-icon-wrap {')
  );
  assert.match(successStyles, /display:\s*none;/);
  assert.match(successStyles, /\.logout-cam-preview--confirmed \.logout-cam-success \{\n  display: flex;/);
});

test('ログアウト画面のお手本モーダルはサムネイルより大きく画像全体を表示する', () => {
  const modalStyles = pageStyles.slice(
    pageStyles.indexOf('.logout-example-modal-card {'),
    pageStyles.indexOf('.logout-example-modal-caption {')
  );
  assert.match(modalStyles, /width:\s*min\(1100px,\s*calc\(100vw - 48px\)\)/);
  assert.doesNotMatch(modalStyles, /max-width:\s*480px/);
  assert.match(modalStyles, /max-height:\s*calc\(100dvh - 168px\)/);
  assert.match(modalStyles, /object-fit:\s*contain/);
});
