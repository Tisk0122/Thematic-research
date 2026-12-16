'use strict';

const CAM_SERVER = window.location.origin;

const MIME_TYPES = [
  'video/mp4;codecs=avc1.42E01E',
  'video/mp4',
  'video/webm;codecs=vp9',
  'video/webm;codecs=vp8',
  'video/webm',
];

let _streamCam = null;
let _lastInitError = null;
let _recorderCam = null;
let _isSavingRecording = false;
let _startRecordingPromise = null;
let _sessionId = null;
let _isRecording = false;
let _uploadQueue = Promise.resolve(); // 現在セッションのチャンク送信キュー
let _uploadState = null;
let _currentMime = '';               // 実際に使用しているMIMEタイプ
let _currentPage = null;             // 録画を開始したページ名（orphan検出用）
let _recordingTestMode = false;
let _sessionMeta = null;           // 録画開始時のメタ情報（中断保存時に使う）
const RECORDING_SAVE_WAIT_MS = 10000; // 直前の録画保存の完了を待つ上限

function camLog(level, ...args) {
  if (level === 'INFO' && !(typeof _sysSettings !== 'undefined' && _sysSettings.enableDebugLogs === true)) {
    return;
  }
  const ts = new Date().toISOString();
  const lvMap = { 'INFO': '情報', 'WARN': '警告', 'ERROR': 'エラー' };
  const lv = lvMap[level] || level;
  const fn = level === 'ERROR' ? console.error : level === 'WARN' ? console.warn : console.log;
  fn(`[カメラ][${lv}] ${ts}`, ...args);
}

function selectMime() {
  for (const m of MIME_TYPES) {
    if (MediaRecorder.isTypeSupported(m)) {
      camLog('INFO', `選択されたMIMEタイプ: ${m}`);
      return m;
    }
  }
  camLog('WARN', 'サポートされるMIMEタイプが見つかりません。デフォルトを使用します。');
  return '';
}

function getExtension(mime) {
  if (!mime) return 'webm';
  if (mime.startsWith('video/mp4')) return 'mp4';
  return 'webm';
}

function genSessionId() {
  const now = new Date();
  const p = n => String(n).padStart(2, '0');
  const ts = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}` +
    `_${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  return `${ts}_${Math.random().toString(36).slice(2, 7)}`;
}

function withRequestTimeout(operation, controller, timeoutMs, message) {
  let timeoutId;
  return Promise.race([
    operation(controller.signal),
    new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        controller.abort();
        reject(new Error(message));
      }, timeoutMs);
    }),
  ]).finally(() => {
    if (timeoutId) clearTimeout(timeoutId);
  });
}

function enqueueUpload(sessionId, streamType, blob, meta, ext) {
  const state = _uploadState;
  if (!state || state.sessionId !== sessionId || state.cancelled) {
    camLog('ERROR', '録画チャンクを送信できません（録画セッションが終了しています）:', sessionId);
    return;
  }

  const chunkIndex = state.nextChunkIndex++;
  state.pending++;
  state.queue = state.queue.then(async () => {
    // リトライ設定
    const MAX_RETRIES = 3;
    let lastError = null;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      if (state.cancelled) break;
      if (attempt > 0) {
        const delay = Math.min(1000 * Math.pow(2, attempt - 1), 10000);
        camLog('WARN', `チャンク送信リトライ ${attempt}/${MAX_RETRIES} (${delay}ms後):`, sessionId);
        await new Promise(resolve => setTimeout(resolve, delay));
        if (state.cancelled) break;
      }

      const controller = new AbortController();
      state.controllers.add(controller);
      try {
        await withRequestTimeout(async signal => {
          const res = await fetch(`${CAM_SERVER}/upload`, {
            method: 'POST',
            headers: {
              'Content-Type': blob.type || 'video/webm',
              'X-Session-Id': sessionId,
              'X-Stream-Type': streamType,
              'X-File-Ext': ext || 'webm',
              'X-Chunk-Index': String(chunkIndex),
              'X-Meta': encodeURIComponent(JSON.stringify(meta)),
              'X-Test-Mode': String(_recordingTestMode),
            },
            body: blob,
            signal,
          });
          if (!res.ok) {
            const text = await res.text().catch(() => '');
            throw new Error(`HTTP ${res.status}: ${text}`);
          }
        }, controller, 10000, '録画チャンク送信がタイムアウトしました');
        return; // 成功したら終了
      } catch (e) {
        lastError = e;
        camLog('ERROR', `チャンク送信失敗 (試行 ${attempt + 1}/${MAX_RETRIES + 1}):`, e.message);
      } finally {
        state.controllers.delete(controller);
      }
    }

    // 全リトライ失敗
    if (!state.cancelled) {
      state.failedChunks++;
      camLog('ERROR', `録画チャンク送信失敗 (${MAX_RETRIES + 1}回試行):`, sessionId, lastError?.message);
      reportCameraAlert('録画チャンクの送信に失敗しました', `sessionId=${sessionId} chunk=${chunkIndex} error=${lastError?.message}`);
    }
  }).finally(() => {
    state.pending--;
  });
  _uploadQueue = state.queue;
}

function _updateRecNoticeUI(recording) {
  const ids = ['checkout-rec-notice', 'confirm-rec-notice', 'checkout-door-rec-notice'];
  ids.forEach(id => {
    const el = document.getElementById(id);
    if (el) el.style.display = recording ? 'flex' : 'none';
  });
}

let _lastCamAlertAt = 0;
const CAM_ALERT_COOLDOWN_MS = 60000; // 同じ端末から連続で通知が飛ばないようにする

function reportCameraAlert(message, context, status = 'error') {
  const now = Date.now();
  if (status !== 'ok') {
    if (now - _lastCamAlertAt < CAM_ALERT_COOLDOWN_MS) return;
    _lastCamAlertAt = now;
  }
  try {
    fetch(`${CAM_SERVER}/api/camera-alert`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        status,
        message: status === 'ok' ? '' : message,
        context: context || (typeof KIOSK_ID !== 'undefined' ? KIOSK_ID : '')
      }),
      keepalive: true,
    }).catch(() => { });
  } catch (_) { /* 通知に失敗しても録画処理自体は継続する */ }
}

async function init() {
  if (_streamCam && _streamCam.active) return true;
  _streamCam = null; // 古いストリームをクリア
  _lastInitError = null;
  try {
    camLog('INFO', 'カメラの初期化開始');
    _streamCam = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
      audio: false,
    });
    const stream = _streamCam;
    stream.getVideoTracks().forEach(track => {
      track.addEventListener('ended', () => {
        if (_streamCam === stream && _uploadState) {
          _uploadState.recordingError = new Error('カメラストリームが途中で終了しました');
        }
        reportCameraAlert('カメラ接続が切断されました', track.label || '');
      }, { once: true });
    });
    camLog('INFO', 'カメラの初期化完了');
    reportCameraAlert('', typeof KIOSK_ID !== 'undefined' ? KIOSK_ID : '', 'ok');
    return true;
  } catch (e) {
    _lastInitError = e;
    camLog('ERROR', '初期化失敗:', e.message);
    let friendly = 'カメラの初期化に失敗しました';
    if (e && e.name === 'NotFoundError') friendly = 'カメラが見つかりません（未接続の可能性）';
    else if (e && (e.name === 'NotAllowedError' || e.name === 'PermissionDeniedError')) friendly = 'ブラウザの許可ダイアログでカメラを許可してください';
    else if (e && e.name === 'NotReadableError') friendly = 'カメラが他のアプリで使用中か、ハードウェアエラーが発生しています';
    reportCameraAlert(friendly, e && e.message);
    return false;
  }
}

async function startRecording(meta = {}, pageName = null) {
  if (_isSavingRecording) {
    camLog('WARN', '前の録画保存処理が完了していないため、新しい録画を開始しません');
    return false;
  }
  if (_startRecordingPromise) return _startRecordingPromise;
  const startPromise = _startRecording(meta, pageName);
  _startRecordingPromise = startPromise;
  try {
    return await startPromise;
  } finally {
    if (_startRecordingPromise === startPromise) _startRecordingPromise = null;
  }
}

// 直前の録画の保存が終わるのを待つ。待つ間はローディングを表示し、
// 呼び出し元がすでにローディングを出している場合は文言だけ元に戻して
// 勝手に閉じない（呼び出し元の処理中の表示を消してしまわないため）。
async function _waitForRecordingSaveComplete() {
  if (!_isSavingRecording) return true;
  camLog('INFO', '前の録画の保存完了を待っています');

  const overlay = document.getElementById('loading-overlay');
  const wasShown = !!(overlay && overlay.classList.contains('show'));
  const labelEl = document.getElementById('loading-label');
  const subEl = document.getElementById('loading-sub');
  const prevLabel = labelEl ? labelEl.textContent : '';
  const prevSub = subEl ? subEl.textContent : '';
  const canShow = typeof showLoading === 'function';
  const canHide = typeof hideLoading === 'function';

  if (canShow) showLoading('録画を保存しています…', '保存が終わるまでお待ちください');

  const deadline = Date.now() + RECORDING_SAVE_WAIT_MS;
  while (_isSavingRecording && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const finished = !_isSavingRecording;

  if (canShow && wasShown) {
    showLoading(prevLabel, prevSub);
  } else if (canHide) {
    hideLoading();
  }
  return finished;
}

async function _startRecording(meta = {}, pageName = null) {
  // 保存処理中に新しい録画を始めると、上の _forceStop('orphan') が保存中の
  // セッションを削除してしまい、中断保存したはずの映像まで失われる。
  // また保存完了時の _cleanup() が新しい録画の状態まで消してしまう。
  // そのため保存が終わるまで待ってから開始する。
  if (_isSavingRecording) {
    const finished = await _waitForRecordingSaveComplete();
    if (!finished) {
      camLog('WARN', '録画の保存が終わらないため、新しい録画を開始できません');
      return false;
    }
  }
  if (_isRecording) {
    camLog('WARN', 'すでに録画中。既存録画を破棄して新規開始します。');
    await _forceStop('orphan');
  }
  camLog('INFO', '録画開始要求:', meta);

  try {
    if (!_streamCam || !_streamCam.active) {
      const ok = await init();
      if (!ok) throw new Error('カメラストリームが取得できません');
    }

    const mime = selectMime();
    _currentMime = mime;
    _sessionId = genSessionId();
    _currentPage = pageName;
    _sessionMeta = { ...(meta || {}) };
    _recordingTestMode = typeof _sysSettings !== 'undefined' && _sysSettings.testMode === true;
    const sessionId = _sessionId;
    const uploadState = {
      sessionId,
      queue: Promise.resolve(),
      pending: 0,
      failedChunks: 0,
      nextChunkIndex: 0,
      cancelled: false,
      controllers: new Set(),
      recordingError: null,
      stopRequested: false,
    };
    _uploadState = uploadState;
    _uploadQueue = uploadState.queue;

    const ext = getExtension(mime);
    camLog('INFO', `sessionId: ${_sessionId} / MIME: ${mime || 'default'} / 拡張子: ${ext}`);

    const recorderOptions = mime ? { mimeType: mime } : {};
    _recorderCam = new MediaRecorder(_streamCam, recorderOptions);
    _recorderCam.ondataavailable = e => {
      if (e.data && e.data.size > 0) {
        enqueueUpload(sessionId, 'cam', e.data, meta, ext);
      }
    };
    _recorderCam.onerror = e => {
      uploadState.recordingError = e.error || new Error('MediaRecorderで録画エラーが発生しました');
      camLog('ERROR', 'カメラ録画エラー:', uploadState.recordingError);
      reportCameraAlert('カメラ録画中にエラーが発生しました', uploadState.recordingError.message || '');
    };
    _recorderCam.onstop = () => {
      if (!uploadState.stopRequested) {
        uploadState.recordingError = new Error('録画が予期せず停止しました');
        reportCameraAlert('録画が予期せず停止しました', `sessionId=${sessionId}`);
      }
      camLog('INFO', '録画ストリーム停止完了');
    };

    _recorderCam.start(2000);

    _isRecording = true;
    _updateRecNoticeUI(true);
    // 録画が実際に始まった時点で無操作監視を起動する
    // （goTo() は録画開始前に走るため、ページ遷移だけでは監視が有効にならない）
    if (typeof startIdleTimer === 'function') startIdleTimer();
    camLog('INFO', '録画開始完了');
    return true;

  } catch (e) {
    camLog('ERROR', '録画開始失敗:', e.message);
    reportCameraAlert('録画の開始に失敗しました', e && e.message);
    _cleanup();
    return false;
  }
}

async function _drainUploads(state, timeoutMs = 15000) {
  if (!state) return true;
  let timeoutId;
  let completed = false;
  try {
    completed = await Promise.race([
      state.queue.then(() => true),
      new Promise(resolve => {
        timeoutId = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }

  if (!completed) {
    state.cancelled = true;
    state.controllers.forEach(controller => controller.abort());
    await state.queue;
    camLog('ERROR', '録画チャンクの送信待ちがタイムアウトしました:', state.sessionId);
    reportCameraAlert('録画チャンクの送信待ちがタイムアウトしました', `sessionId=${state.sessionId}`);
    return false;
  }

  if (state.nextChunkIndex === 0 || state.recordingError || state.failedChunks > 0) {
    camLog('ERROR', '録画に未送信チャンクまたは録画エラーがあるため確定を中止します:', state.sessionId);
    reportCameraAlert('録画データが不完全なため保存を確定できません', `sessionId=${state.sessionId} failedChunks=${state.failedChunks}`);
    return false;
  }
  return true;
}

async function stopAndSaveRecording(meta = {}) {
  if (!_isRecording) { camLog('WARN', '録画中ではない（save）'); return null; }
  if (_isSavingRecording) { camLog('WARN', '録画保存処理はすでに実行中です'); return null; }
  _isSavingRecording = true;
  const sid = _sessionId;
  const ext = getExtension(_currentMime);
  const uploadState = _uploadState;
  camLog('INFO', '録画停止 → 保存:', sid, meta);

  let saved = false;
  try {
    const stopped = await _stopRecorders();
    if (!stopped) {
      if (uploadState) uploadState.recordingError = new Error('MediaRecorder停止を確認できませんでした');
      reportCameraAlert('録画停止を確認できませんでした', `sessionId=${sid}`);
    }
    if (!stopped || !(await _drainUploads(uploadState))) return false;

    const controller = new AbortController();
    await withRequestTimeout(async signal => {
      const res = await fetch(`${CAM_SERVER}/finalize`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionId: sid,
            ext,
            meta: { ...meta, testMode: _recordingTestMode, savedAt: new Date().toISOString() },
          }),
          signal,
        });
      const payload = await res.json();
      if (!res.ok || !payload || payload.ok !== true) {
        throw new Error(`HTTP ${res.status}: ${(payload && payload.error) || '保存に失敗しました'}`);
      }
      return payload;
    }, controller, 10000, '録画の確定通信がタイムアウトしました');
    camLog('INFO', 'ファイナライズ完了:', sid);
    saved = true;
  } catch (e) {
    camLog('ERROR', 'ファイナライズ失敗:', e.message);
    reportCameraAlert('録画の保存に失敗しました', `sessionId=${sid} error=${e.message}`);
  } finally {
    _cleanup();
  }

  return saved;
}

async function stopAndDeleteRecording(reason = 'cancel') {
  if (_isSavingRecording) {
    camLog('WARN', '録画保存中のため削除要求を無視します');
    return;
  }
  if (!_isRecording) { camLog('WARN', '録画中ではない（delete）'); return; }
  const sid = _sessionId;
  const uploadState = _uploadState;
  camLog('INFO', `録画停止 → 削除 (理由: ${reason}):`, sid);

  try {
    const stopped = await _stopRecorders();
    if (!stopped && uploadState) {
      uploadState.cancelled = true;
      uploadState.controllers.forEach(controller => controller.abort());
    }
    await _drainUploads(uploadState);
    await deleteRecording(sid, reason);
  } finally {
    _cleanup();
  }
}

async function _forceStop(reason = 'cancel') {
  // 保存処理中のセッションは絶対に削除しない（中断保存した映像を守る）。
  if (_isSavingRecording) {
    camLog('WARN', `保存処理中のため強制停止を中止します (理由: ${reason})`);
    return;
  }
  const sid = _sessionId;
  const uploadState = _uploadState;
  camLog('WARN', `強制停止 (理由: ${reason}):`, sid);

  try {
    const stopped = await _stopRecorders();
    if (!stopped && uploadState) {
      uploadState.cancelled = true;
      uploadState.controllers.forEach(controller => controller.abort());
    }
    await _drainUploads(uploadState, 10000);
    if (sid) {
      await deleteRecording(sid, reason).catch(e => camLog('WARN', '強制停止時の削除失敗:', e.message));
    }
  } finally {
    _cleanup();
  }
}

async function deleteRecording(sessionId, reason = 'return') {
  if (!sessionId) return;
  try {
    const controller = new AbortController();
    const data = await withRequestTimeout(async signal => {
      const res = await fetch(`${CAM_SERVER}/recording`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, reason, testMode: _recordingTestMode }),
        signal,
      });
      let payload = null;
      try { payload = await res.json(); } catch (_) { /* 本文が無い/JSONでない場合は無視 */ }
      if (!res.ok || !payload || payload.ok !== true) {
        const error = new Error(`HTTP ${res.status}: ${(payload && payload.error) || '削除に失敗しました'}`);
        error.status = res.status;
        throw error;
      }
      return payload;
    }, controller, 8000, '録画削除通信がタイムアウトしました');
    camLog('INFO', `削除完了 (${reason}):`, sessionId, data.deleted);
  } catch (e) {
    camLog('ERROR', `削除失敗 (${reason}):`, sessionId, e.message);
    reportCameraAlert('不要な録画データの削除に失敗しました', `sessionId=${sessionId} reason=${reason} ${e.message}`);
  }
}

function _stopRecorders() {
  return new Promise(resolve => {
    if (!_recorderCam || _recorderCam.state === 'inactive') { resolve(true); return; }
    // stop イベントが来なかった場合に永遠に待ち続けないよう3秒でタイムアウトする。
    // MediaRecorder がカメラ切断やブラウザ不具合で stop イベントを発火しない場合、
    // 後続の _uploadQueue await・finalize fetch・goTo() がすべてブロックされ、
    // 「扉を閉めても次の画面に進まない」症状を引き起こす。
    const timer = setTimeout(() => {
      camLog('WARN', 'レコーダー停止タイムアウト（3秒）: stop イベントが来ませんでした');
      resolve(false);
    }, 3000);
    _recorderCam.addEventListener('stop', () => {
      clearTimeout(timer);
      resolve(true);
    }, { once: true });
    try {
      if (_uploadState) _uploadState.stopRequested = true;
      _recorderCam.stop();
    } catch (e) {
      clearTimeout(timer);
      camLog('WARN', 'レコーダー停止エラー:', e.message);
      resolve(false);
    }
  });
}

function _cleanup() {
  if (_uploadState) {
    _uploadState.cancelled = true;
    _uploadState.controllers.forEach(controller => controller.abort());
  }
  _recorderCam = null;
  _sessionId = null;
  _isRecording = false;
  _isSavingRecording = false;
  _currentMime = '';
  _currentPage = null;
  _sessionMeta = null;
  _uploadState = null;
  _isSavingRecording = false;
  _uploadQueue = Promise.resolve();
  _updateRecNoticeUI(false);
  camLog('INFO', '録画リソース解放完了');
}

window.CameraModule = {
  init,
  getInitError: () => _lastInitError,
  startRecording,
  stopAndSaveRecording,
  stopAndDeleteRecording,
  deleteRecording,
  isRecording: () => _isRecording,
  sessionId: () => _sessionId,
  currentPage: () => _currentPage,
  getStream: () => _streamCam,
  abortIfOrphan: async (allowedPage) => {
    if (!_isRecording || !_currentPage || _isSavingRecording) return;
    const snapPage = _currentPage;

    const isAllowed = (
      (snapPage === allowedPage) ||
      (snapPage === 'checkout' && (
        allowedPage === 'checkout-confirm' ||
        allowedPage === 'checkout-door' ||
        allowedPage === 'checkout'
      )) ||
      (snapPage === 'return-confirm' && (
        allowedPage === 'return-checklist' ||
        allowedPage === 'return-door' ||
        allowedPage === 'damage-report' ||
        allowedPage === 'damage-teacher' ||
        allowedPage === 'damage-no-teacher' ||
        allowedPage === 'logout-guide' ||
        allowedPage === 'logout-verify' ||
        allowedPage === 'return-confirm'
      )) ||
      (snapPage === 'return-door' && allowedPage === 'return-done')
    );

    if (!isAllowed) {
      // 返却フロー（本人確認〜扉）の録画は、画面が戻されただけで削除しない。
      // 返却が記録されないまま映像だけ消える事故を防ぐため、「中断」として
      // 確定保存し、管理者が後から状況を確認できるようにする。
      if (snapPage === 'return-confirm') {
        camLog('WARN', `返却フローから離脱したため、録画を中断保存します (現在: ${allowedPage})`);
        await stopAndSaveRecording({
          ...(_sessionMeta || {}),
          action: 'return_confirm',
          kind: 'return',
          interrupted: true,
          interruptedAt: new Date().toISOString(),
          leftTo: allowedPage,
        });
        return;
      }
      camLog('WARN', `Orphan録画を検出 (開始ページ: ${snapPage}, 現在: ${allowedPage})。停止します。`);
      await _forceStop('orphan');
    }
  },
};