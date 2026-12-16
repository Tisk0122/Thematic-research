'use strict';

const http = require('http');
const os = require('os');
const fs = require('fs');
const fsp = require('fs').promises;
const readline = require('readline');
const path = require('path');
const crypto = require('crypto');
const child_process = require('child_process');
const { safeDecodePath } = require('./lib/safe-decode');
const { setContentSecurityPolicy } = require('./lib/csp-policy');
const { validatePasswordConfirmation } = require('./lib/password-validation');
const { normalizeEmail } = require('./local-db/normalize');
const { createTestModeInstance } = require('./local-db/test-mode-instance');
const TestModeScenarios = require('./local-db/test-mode-scenarios');
const { writeConfigEnvValue: writeConfigEnvFileValue } = require('./lib/config-env');
const {
  createAnalyticsLog,
  DEFAULT_LOCAL_SPOOL_BYTES,
  LOCAL_RETENTION_DAYS
} = require('./lib/analytics-log');
const {
  encodeCommand,
  encodeLegacyCommand,
  findPendingReplyIndex,
  parseTaggedReply
} = require('./lib/serial-protocol');
const { handleAnalyticsSummaryRequest } = require('./lib/analytics-summary-api');
const { handleAnalyticsLogListRequest } = require('./lib/analytics-log-list-api');
const {
  handleGradeClassUsageRequest,
  writeGradeClassUsageSnapshots
} = require('./lib/grade-class-usage-api');
const { handleAuditWriteRequest } = require('./lib/audit-write-api');
const { createBoardAnalyticsApi } = require('./lib/board-analytics-api');
const { buildBoardTodayActivities } = require('./lib/board-today-activities');
const { suspendDisplay } = require('./lib/display-power');
const LDB = require('./local-db/lending');
const TEST_MODE_DIR = path.join(__dirname, 'data', 'test-mode');
const TEST_MODE_DB_PATH = path.join(TEST_MODE_DIR, 'app.db');
const TEST_MODE_RECORDINGS_DIR = path.join(TEST_MODE_DIR, 'recordings');
let _testModeInstance = null;

function isTestModeEnabled() {
  const result = LDB.getSettings();
  if (!result.success || !result.settings) {
    throw new Error(result.message || '保存済み設定の読み込みに失敗しました');
  }
  return result.settings.testMode === true;
}

function refreshTestModeSettings(instance) {
  const saved = LDB.getSettings();
  if (!saved.success || !saved.settings) {
    throw new Error(saved.message || '保存済み設定の読み込みに失敗しました');
  }
  const settings = { ...saved.settings, testMode: true };
  const current = instance.db.prepare('SELECT data_json FROM settings WHERE id = 1').get();
  const dataJson = JSON.stringify(settings);
  if (!current || current.data_json !== dataJson) {
    instance.db.prepare(`
      INSERT INTO settings (id, data_json, updated_at, updated_by) VALUES (1, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json,
        updated_at = excluded.updated_at, updated_by = excluded.updated_by
    `).run(dataJson, saved.updatedAt || new Date().toISOString(), saved.updatedBy || 'テストモード');
  }
}

function assertTestModeStorageIsSafe() {
  if (fs.existsSync(TEST_MODE_DIR) && fs.lstatSync(TEST_MODE_DIR).isSymbolicLink()) {
    throw new Error('テストデータ保存先がシンボリックリンクのため、安全のため操作を中止しました');
  }
}

function initializeTestModeStorage({ fresh = false } = {}) {
  assertTestModeStorageIsSafe();
  if (fresh) removeTestModeStorage();
  let created = false;
  if (!_testModeInstance) {
    fs.mkdirSync(TEST_MODE_DIR, { recursive: true });
    _testModeInstance = createTestModeInstance(TEST_MODE_DB_PATH);
    created = true;
  }
  TestModeScenarios.ensureScenarioTable(_testModeInstance.db);
  refreshTestModeSettings(_testModeInstance);
  if (created) {
    const failures = (LDB.getFailures().failures || []).filter(failure => failure.status === '故障中');
    const insertFailure = _testModeInstance.db.prepare(`
      INSERT INTO failures (device_id, reported_at, name, email, resolved_at, status, loan_id)
      VALUES (?, ?, ?, ?, '', '故障中', ?)
    `);
    for (const failure of failures) {
      const exists = _testModeInstance.db.prepare(
        `SELECT 1 FROM failures WHERE device_id = ? AND status = '故障中'`
      ).get(failure.deviceId);
      if (!exists) insertFailure.run(
        failure.deviceId,
        failure.reportedAt || new Date().toISOString(),
        failure.name || '',
        failure.email || '',
        failure.loanId || ''
      );
    }
  }
  return _testModeInstance;
}

function removeTestModeStorage() {
  assertTestModeStorageIsSafe();
  if (_testModeInstance) {
    _testModeInstance.db.close();
    _testModeInstance = null;
  }
  fs.rmSync(TEST_MODE_DIR, { recursive: true, force: true });
}

function getOperationalLDB() {
  if (!isTestModeEnabled()) return LDB;
  return initializeTestModeStorage().lending;
}

function getTestModeScenarioState() {
  if (!isTestModeEnabled()) return { scenario: 'none', pageId: '', loanId: '' };
  const instance = initializeTestModeStorage();
  return TestModeScenarios.readScenario(instance.db);
}

function getPublicTestModeScenario() {
  const { scenario, pageId } = getTestModeScenarioState();
  return { scenario, pageId };
}
// データ整合性の確認・修復(/api/integrity)。dbインスタンス自体は lending.js 経由でも
// 読み込まれているが、整合性チェックは引数で受け取る実装のため明示的に取得する。
const db = require('./local-db/db');
const { runIntegrityCheck, runIntegrityRepair } = require('./local-db/integrity');
const { createSyncJob, getSyncStatus } = require('./local-db/sync');
const { createEmailQueueWorker } = require('./local-db/email_queue');
const { createRemoteSettingsJob } = require('./local-db/remote_settings_job');
const { createRemoteSettingsApi } = require('./local-db/remote_settings_api');
const RemoteSettings = require('./local-db/remote_settings');
const {
  runBackup, listBackups, inspectBackup, prepareDatabaseRestore, createBackupJob, BACKUP_NAME_RE,
  saveSettingsBackup, pruneOldSettingsBackups, listSettingsBackups,
  setBackupTargetDirs, getBackupDir, getSettingsBackupDir, SETTINGS_BACKUP_NAME_RE,
  resolveBackupPath
} = require('./local-db/backup');
const externalStorage = require('./external-storage');
const ALL_DEVICES = require('./js/devices');
const { createDoorHealthTracker } = require('./door-health');
const { createDoorEventRecorder } = require('./lib/door-events');
const { parseGasUrl, resolveGasUrlSetting } = require('./lib/gas-url');
const { ensureSyncToken } = require('./lib/sync-token');
const { isTemporaryAssetName, writeRequestBodyToFile } = require('./lib/asset-upload');
const { writeJsonAtomically } = require('./lib/atomic-json-file');
const {
  applySettingsTransaction,
  isSettingsTransactionActive,
  validateLocalSettings,
  withSettingsTransactionLock
} = require('./lib/settings-transaction');
const gasUrlConfig = parseGasUrl(resolveGasUrlSetting(process.env.GAS_URL, __dirname));
const GAS_URL = gasUrlConfig.url;
const GAS_URL_ERROR = gasUrlConfig.error;
const COLORS = {
  reset: "\x1b[0m", green: "\x1b[32m", yellow: "\x1b[33m",
  red: "\x1b[31m", cyan: "\x1b[36m", gray: "\x1b[90m",
};

// ---------------------------------------------------------------------------
// スプレッドシート同期(syncFromLocal)用の認証トークン
// ---------------------------------------------------------------------------
// GAS_URLが設定されている場合のみトークンを生成し、config.envに保存する。
// GAS側は初回リクエストを信用しないため、導入時に管理者が同じ値を
// スクリプトプロパティへ事前登録する。
const SYNC_TOKEN = GAS_URL ? ensureSyncToken({
  environmentValue: process.env.SYNC_TOKEN,
  configPath: path.join(__dirname, 'config.env'),
  onWarning: (message) => slog('WARN', message)
}) : '';
if (SYNC_TOKEN) process.env.SYNC_TOKEN = SYNC_TOKEN;

// これらのアクションはローカルSQLiteで処理する(GASには転送しない)。
// 貸出・返却・解錠可否といった「今すぐ動く必要がある」処理は、
// ネットワークやGASの調子に一切左右されなくなる。
// GASへは scheduleSync() が別途バックグラウンドでミラーを反映する。
const LOCAL_READ_ACTIONS = new Set([
  'getLoans', 'getHistory', 'getBlacklist', 'getFailures',
  'getSettings', 'getAvailableDevice', 'getUsers',
  'getKioskLoans', 'getKioskFailures'
]);
const ADMIN_READ_ACTIONS = new Set([
  'getLoans', 'getHistory', 'getBlacklist', 'getFailures', 'getSettings', 'getUsers',
  'getEmailVerifications'
]);
const LOCAL_WRITE_ACTIONS = new Set([
  'checkoutPrepare', 'checkoutCancel', 'checkoutCommit', 'checkout', 'checkoutAuto',
  'returnVerify', 'returnComplete', 'saveUsageRating',
  'addBlacklist', 'removeBlacklist', 'clearData', 'updateSettings',
  'forceReturnLoan', 'editHistoryEntry', 'deleteHistoryEntry',
  'updateUser', 'deleteUser',
  // バグ修正: addFailure/resolveFailure は local-db/lending.js に完全な
  // ローカル実装(failuresテーブル)が既に存在していたにもかかわらず、
  // このセットへの登録漏れにより常にGASへのネットワーク転送に頼っていた。
  // そのため、GAS同期が止まっている環境（オフライン運用時など）では
  // 「故障端末管理」機能そのものが完全に使用不能になっていた。
  // フェイルセーフ設計の原則（ローカルDBを正として即座に動作する）に
  // 沿って、他の書き込みアクションと同様にローカル実行対象に加える。
  'addFailure', 'resolveFailure'
]);
const LOCAL_ACTIONS = new Set([...LOCAL_READ_ACTIONS, ...LOCAL_WRITE_ACTIONS]);
const GRADE_CLASS_USAGE_REFRESH_ACTIONS = new Set([
  'checkoutCommit', 'checkout', 'checkoutAuto', 'returnComplete',
  'forceReturnLoan', 'editHistoryEntry', 'deleteHistoryEntry', 'clearData'
]);

// このアクションが呼ばれた後は、ミラー(スプレッドシート)を
// 早めに追いつかせたいもの。
const SYNC_TRIGGER_ACTIONS = new Set([
  'checkoutCommit', 'checkout', 'checkoutAuto', 'returnComplete',
  'addBlacklist', 'removeBlacklist', 'clearData', 'updateSettings',
  'forceReturnLoan', 'editHistoryEntry', 'deleteHistoryEntry',
  'updateUser', 'deleteUser', 'addFailure', 'resolveFailure'
]);
function scheduleSync(action) {
  if (!isTestModeEnabled() && SYNC_TRIGGER_ACTIONS.has(action)) {
    syncJob.requestSync();
  }
}

// リモート設定（GASの「郵便受け」に登録された設定変更の依頼）。
// 外向きHTTPSで取りに行くだけで、受け取った依頼は「承認待ち」として保管する。
// 運用設定へ反映されるのは、教室PCの管理画面で管理者が承認した項目だけ。
const remoteSettingsJob = createRemoteSettingsJob({
  gasUrl: GAS_URL,
  token: SYNC_TOKEN,
  intervalMs: Math.max(30 * 1000, Number(process.env.REMOTE_SETTINGS_POLL_MS) || 3 * 60 * 1000),
  logger: { info: (msg) => slog('INFO', msg), warn: (msg) => slog('WARN', msg) },
  // 自動適用(既定: メンテナンスモード・貸出の一時休止)に使う。承認が必要な項目はここを通らない。
  deps: {
    applySettings: (partial, by) => {
      if (isSettingsTransactionActive()) throw new Error('設定の保存中です。次回の同期で再試行します。');
      pushSettingsLocal(partial, by);
      snapshotSettingsBackup('auto');
    },
    snapshotBefore: () => snapshotSettingsBackup('auto'),
    audit: (action, detail, target) => writeAuditLog(action, detail, target)
  }
});

// GAS呼び出しのレート制限対策:
// remoteSettingsJob の相乗りデリゲートを syncJob に渡すことで、
// syncFromLocal と remoteSettingsSync を 1 回の HTTP 呼び出しにまとめる。
// (syncJob が動く間は remoteSettingsJob の独自タイマーは重複スキップされる)
const syncJob = createSyncJob({
  gasUrl: GAS_URL,
  token: SYNC_TOKEN,
  intervalMs: Number(process.env.SYNC_INTERVAL_MS) || 3 * 60 * 1000,
  logger: { warn: (msg) => slog('WARN', msg) },
  onResult: ({ trigger, outcome }) => analyticsLog.record('sync_completed', { trigger, outcome }),
  rsSyncDelegate: (GAS_URL && SYNC_TOKEN) ? remoteSettingsJob.createDelegate() : undefined
});
const remoteSettingsApi = createRemoteSettingsApi({
  getSettings: () => LDB.getSettings(),
  applySettings: (partial, by) => {
    if (isSettingsTransactionActive()) throw new Error('設定の保存中です。時間をおいて再度お試しください。');
    pushSettingsLocal(partial, by);
    snapshotSettingsBackup('auto');
  },
  snapshotBefore: () => snapshotSettingsBackup('auto'),
  audit: (action, detail, target) => writeAuditLog(action, detail, target),
  logger: { info: (msg) => slog('INFO', msg), warn: (msg) => slog('WARN', msg) },
  job: remoteSettingsJob,
  gasConfigured: !!(GAS_URL && SYNC_TOKEN),
  intervalMs: Math.max(30 * 1000, Number(process.env.REMOTE_SETTINGS_POLL_MS) || 3 * 60 * 1000)
});

// 借りた本人・返した本人への確認メールの送信キュー処理。
// GAS(Code.gsのsendUserActionEmail)経由でMailApp.sendEmail()により送信する。
// スプレッドシート同期(SYNC_TOKEN)と共通のGAS_URL/トークンをそのまま使うため、
// SMTP設定は不要(GAS_URLとSYNC_TOKENが用意できていれば自動的に動く)。
// GASへの送信が失敗しても指数バックオフで自動的に再試行し続ける。
// 貸出・返却本体の動作には一切影響しない(失敗してもキオスクは通常通り使える)。
const emailQueueWorker = createEmailQueueWorker({
  gasUrl: GAS_URL,
  token: SYNC_TOKEN,
  logger: {
    info: (msg) => slog('INFO', msg),
    warn: (msg) => slog('WARN', msg),
    error: (msg) => slog('ERROR', msg)
  }
});

// ローカルDB(貸出履歴・ブラックリスト等の実データ)の自動バックアップ。
// スプレッドシート同期が(未設定・GAS障害などの理由で)機能していない
// 場合でも、これだけで最低限のデータ保全ができるようにしておく。
const backupJob = createBackupJob({
  intervalMs: Number(process.env.BACKUP_INTERVAL_MS) || 6 * 60 * 60 * 1000,
  retentionDays: Number(process.env.BACKUP_RETENTION_DAYS) || 30,
  maxBackups: Number(process.env.BACKUP_MAX_COUNT) || 60,
  logger: { info: (msg) => slog('INFO', msg), warn: (msg) => slog('WARN', msg) },
  onResult: ({ kind, outcome }) => analyticsLog.record('backup_completed', { kind, outcome })
});

function maskKioskEmail(email) {
  const value = typeof email === 'string' ? email.trim() : '';
  const at = value.indexOf('@');
  if (at <= 0) return '';
  return `${value.slice(0, Math.min(2, at))}***${value.slice(at)}`;
}

// 管理画面側が postAudit で独自に記録している操作。二重記録を避けるため、
// 管理者セッション付きの /api/gas 経由ではサーバー側の自動記録をしない。
const CLIENT_AUDITED_ADMIN_ACTIONS = new Set([
  'checkoutCommit', 'forceReturnLoan', 'editHistoryEntry', 'deleteHistoryEntry',
  'clearData', 'updateSettings', 'updateUser', 'deleteUser',
  'addFailure', 'resolveFailure', 'addBlacklist', 'removeBlacklist'
]);

// 返却・貸出確定の後では貸出中の記録が消えているため、実行者と端末を監査ログへ
// 残せるよう、操作前に対象貸出を控えておく。
function _lookupAuditLoan(params) {
  const loanId = params && (params.loanId || params.id);
  if (!loanId) return null;
  try {
    const loans = (getOperationalLDB().getLoans().loans) || [];
    return loans.find(loan => String(loan.id) === String(loanId)) || null;
  } catch (_) {
    return null;
  }
}

// キオスクからの貸出・返却など、これまで監査ログに残っていなかった操作を記録する。
// 失敗も理由付きで残し、あとから「誰が・いつ・何を」を追えるようにする。
function _auditLocalAction(action, params, result, actor, loan) {
  if (!LOCAL_WRITE_ACTIONS.has(action)) return;
  const p = params || {};
  const r = result && typeof result === 'object' ? result : {};
  const success = r.success !== false;
  const deviceId = p.deviceId || r.deviceId || (loan && loan.deviceId) || '';
  const name = p.name || r.name || (loan && loan.name) || '';
  const person = name ? `（${name}）` : '';
  const reason = success ? '' : `：${String(r.message || '失敗').slice(0, 160)}`;
  const target = deviceId || '';

  switch (action) {
    case 'checkoutPrepare':
      _audit(success ? '貸出開始' : '貸出失敗', `${deviceId || '端末未定'} の貸出を開始${person}${reason}`, target);
      return;
    case 'checkoutCancel':
      _audit('貸出キャンセル', `${deviceId || '端末未定'} の貸出をキャンセル${person}`, target);
      return;
    case 'checkoutCommit':
    case 'checkout':
    case 'checkoutAuto':
      _audit(success ? '貸出' : '貸出失敗', `${deviceId || '端末未定'} を貸出${person}${reason}`, target);
      return;
    case 'returnVerify':
      _audit(success ? '返却本人確認' : '返却本人確認失敗', `${deviceId || '端末'} の返却本人確認${person}${reason}`, target);
      return;
    case 'returnComplete':
      _audit(success ? '返却' : '返却失敗', `${deviceId || '端末'} を返却${person}${reason}`, target);
      return;
    case 'saveUsageRating':
      _audit('利用評価', `${deviceId || '端末'} の利用評価を保存${person}${reason}`, target);
      return;
    case 'forceReturnLoan':
      _audit('強制返却', `${deviceId || '端末'}${person} を強制的に返却${reason}`, target);
      return;
    case 'editHistoryEntry':
      _audit('履歴編集', `${p.id || '履歴'} を編集${reason}`, p.id ? String(p.id) : '');
      return;
    case 'deleteHistoryEntry':
      _audit('履歴削除', `${p.id || '履歴'} を削除${reason}`, p.id ? String(p.id) : '');
      return;
    case 'clearData':
      _audit('データ初期化', `対象: ${p.target || 'all'}${reason}`);
      return;
    case 'updateSettings':
      _audit('設定変更', `${actor}から運用設定を更新${reason}`);
      return;
    case 'addBlacklist':
      _audit('BL追加', `${p.name || ''}${p.email ? ` (${p.email})` : ''}${reason}`);
      return;
    case 'removeBlacklist':
      _audit('BL削除', `${p.name || ''}${p.email ? ` (${p.email})` : ''}${reason}`);
      return;
    case 'addFailure':
      _audit('故障登録', `${p.deviceId || deviceId} を故障として登録${reason}`, p.deviceId || deviceId);
      return;
    case 'resolveFailure':
      _audit('故障解除', `${p.deviceId || deviceId} の故障を解除${reason}`, p.deviceId || deviceId);
      return;
    case 'updateUser':
      _audit('延滞情報編集', `${p.rowId || '利用者'} の延滞情報を更新${reason}`);
      return;
    case 'deleteUser':
      _audit('延滞情報削除', `${p.rowId || '利用者'} の延滞情報を削除${reason}`);
      return;
    default:
      _audit(action, `${actor}による操作${reason}`, target);
  }
}

function callLocalAction(action, params, { sessionVerified } = {}) {
  const actionDb = ['getSettings', 'updateSettings'].includes(action) ? LDB : getOperationalLDB();
  if (action === 'getKioskLoans') {
    getCurrentSettings();
    const result = actionDb.getLoans();
    return {
      success: result.success,
      settingsUpdatedAt: _settingsUpdatedAt,
      // 返却する人が自分の貸出を識別できるよう氏名を渡し、メールは先頭2文字だけにする。
      loans: (result.loans || []).map((loan) => ({
        id: loan.id,
        deviceId: loan.deviceId,
        name: loan.name || '',
        maskedEmail: maskKioskEmail(loan.email),
        checkoutTime: loan.checkoutTime || '',
        dueTime: loan.dueTime || '',
        overdue: loan.overdue === true,
        isTestScenarioLoan: loan.id.startsWith(TestModeScenarios.OVERDUE_LOAN_ID_PREFIX),
        unlockAuthorized: loan.unlockAuthorized === true,
        isPrepared: loan.isPrepared === true,
        returnVerifyRequired: loan.returnVerifyRequired === true,
        returnIdentityAvailable: loan.returnIdentityAvailable === true
      }))
    };
  }
  if (action === 'getKioskFailures') {
    const result = actionDb.getFailures();
    return {
      success: result.success,
      failures: (result.failures || [])
        .filter((failure) => failure.status === '故障中')
        .map((failure) => ({ deviceId: failure.deviceId, status: '故障中' }))
    };
  }

  const fn = actionDb[action];
  if (typeof fn !== 'function') {
    return { success: false, message: '不明なアクション: ' + action };
  }
  // GASのpasscode検証は、こちらではserver.jsのセッション確認(verifySession)に
  // 置き換わっている。管理者操作はここに来る前に呼び出し側で確認済みなので、
  // lending.js には「確認済みである」ことだけを伝える。
  if (LDB.DEFAULT_SETTINGS && ['addBlacklist', 'removeBlacklist', 'clearData', 'updateSettings'].includes(action)) {
    params = Object.assign({}, params, { passcode: sessionVerified ? 'authenticated' : '' });
  }
  const auditLoan = !isTestModeEnabled()
    && ['checkoutCommit', 'checkout', 'returnVerify', 'returnComplete'].includes(action)
    ? _lookupAuditLoan(params) : null;
  let result = fn(params || {});
  if (!isTestModeEnabled()
    && !(sessionVerified && CLIENT_AUDITED_ADMIN_ACTIONS.has(action))) {
    _auditLocalAction(action, params, result, sessionVerified ? '管理画面' : 'キオスク', auditLoan);
  }
  if (action === 'updateSettings' && result && result.success) {
    getCurrentSettings();
    _broadcastSse(_getOperatingModeSsePayload());
  }
  if (!sessionVerified && action === 'returnVerify' && result && result.loan) {
    result = {
      ...result,
      loan: { id: result.loan.id, deviceId: result.loan.deviceId }
    };
  }
  if (result && result.success && GRADE_CLASS_USAGE_REFRESH_ACTIONS.has(action) && !isTestModeEnabled()) {
    scheduleGradeClassUsageRefresh();
  }
  if (!isTestModeEnabled()) scheduleSync(action);
  return result;
}

const argv = process.argv.slice(2);
function getArg(name, def) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
}

const PORT = parseInt(getArg('--port', '3000'), 10);
const SERIAL_PORT_ARG = getArg('--serial', null);
// SERIAL_PORT は表示用(pingレスポンス等)。明示指定がなければ自動検出モードで
// あることが分かるようにしておく(実際の検出は serial-bridge.js が行う)。
let SERIAL_PORT = SERIAL_PORT_ARG || '(自動検出)';
const SERIAL_BAUD = parseInt(getArg('--baud', '9600'), 10);
// 旧バージョンの初期パスワード。設定漏れの判定にのみ使用し、認証には使わない。
// この値は config.env.example や過去のドキュメントに記載されていたため、
// これを知る第三者が管理者セッションを取得できてしまう。
const _DEFAULT_ADMIN_PASSWORD = '735657';

// --- config.env の読み書き ---
// start.sh が起動時に config.env を source して環境変数/起動引数として
// server.js に渡す。管理画面からパスワードを変更した際は、メモリ上の
// 変数を書き換えるだけでなく config.env ファイル自体も更新することで、
// サーバー再起動(PC再起動・電源復旧を含む)後も変更が引き継がれるようにする。
const CONFIG_ENV_PATH = path.join(__dirname, 'config.env');

// KEY=VALUE 形式の1行を安全に更新する。該当キーの行が既にあれば置き換え、
// なければ末尾に追記する。コメント行や他のキーはそのまま保持する。
function writeConfigEnvValue(key, value) {
  try {
    writeConfigEnvFileValue(CONFIG_ENV_PATH, key, value);
    return true;
  } catch (e) {
    slog('WARN', `config.env への書き込みに失敗しました(${key}): ${e.message}`);
    return false;
  }
}

// 起動時: 明示的な --admin-pw 引数がなければ、config.env の ADMIN_PW
// (start.sh が環境変数として渡している)を優先する。それも無ければ
// デフォルトパスワードを使う。
let ADMIN_PASSWORD = getArg('--admin-pw', null) || process.env.ADMIN_PW || _DEFAULT_ADMIN_PASSWORD;

function hasConfiguredAdminPassword() {
  return typeof ADMIN_PASSWORD === 'string' && ADMIN_PASSWORD.length > 0 && ADMIN_PASSWORD !== _DEFAULT_ADMIN_PASSWORD;
}

// 管理者がまだ自分のパスワードを設定していない状態かどうか。
// この間は管理APIを制限し、初期パスワードの変更だけを許可する。
let ADMIN_PASSWORD_IS_INITIAL = !hasConfiguredAdminPassword();

// GASへプロキシ転送する際の「認証済みの証」用パスコード(固定値)。
// GAS側(verifyPasscodeWithLockout)は「非空であること」しか検証しないため、
// 本物の管理者パスワード(ADMIN_PASSWORD)を外部のGASへ送る必要はない。
// 実パスワードを外部へ漏らさないため、必ずこの固定値を送る。
const GAS_PROXY_PASSCODE = 'server-verified-proxy';

let FFMPEG_AVAILABLE = false;
let FFMPEG_VERSION = null;

function checkFFmpegSync() {
  try {
    const out = child_process.execFileSync('ffmpeg', ['-version'], { encoding: 'utf8' });
    const first = out.split('\n')[0] || '';
    const m = first.match(/ffmpeg version ([^\s,]+)/i);
    FFMPEG_AVAILABLE = true;
    FFMPEG_VERSION = m ? m[1] : first;
    return { ok: true, version: FFMPEG_VERSION };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

// ---------------------------------------------------------------------------
// 外部ストレージ（USBメモリ・SDカード）の自動検出と保存先の切替
// ---------------------------------------------------------------------------
// 録画データ・DBバックアップ・設定バックアップの保存先を、外部USB/SDが
// 差し込まれている間は外部へ、無い場合は内部へと自動で切り替える。
// external-storage.js が検出し、ここで REC_DIR とバックアップ保存先を
// 反映する。API互換のため、外部使用中フラグは従来名 _usingSdCard を
// 引き続き使う。
const INTERNAL_REC_DIR = path.join(__dirname, 'recordings');
const INTERNAL_BACKUPS_DIR = path.join(__dirname, 'data', 'backups');
const INTERNAL_SETTINGS_BACKUPS_DIR = path.join(__dirname, 'data', 'settings-backups');
const analyticsLog = createAnalyticsLog({
  internalDir: path.join(__dirname, 'data', 'analytics-spool'),
  localOnly: true,
  retentionDays: LOCAL_RETENTION_DAYS,
  maxLocalSpoolBytes: DEFAULT_LOCAL_SPOOL_BYTES,
  onError: (code) => {
    try { slog('WARN', `分析ログの保存に失敗しました: ${code}`); } catch (_) { /* Startup logging may not be initialized yet. */ }
  }
});
const boardAnalyticsApi = createBoardAnalyticsApi({
  lendingAnalytics: {
    summarize: (from, to) => getOperationalLDB().getLendingAnalyticsSummary(from, to)
  },
  onError: error => slog('ERROR', `ボード用貸出実績の集計に失敗しました: ${error.message}`)
});

let EXTERNAL_ROOT = null; // 現在の外部ストレージのルート（null = 内部ストレージ）
let REC_DIR = INTERNAL_REC_DIR; // 録画の現在の保存先
let _usingSdCard = false; // 外部ストレージ使用中か
let _gradeClassUsageRefreshTimer = null;
let _gradeClassUsageRefreshInFlight = null;
let _gradeClassUsageRefreshPending = false;
let _gradeClassUsageDailyTimer = null;

function scheduleGradeClassUsageRefresh() {
  if (_gradeClassUsageRefreshTimer) clearTimeout(_gradeClassUsageRefreshTimer);
  _gradeClassUsageRefreshTimer = setTimeout(() => {
    _gradeClassUsageRefreshTimer = null;
    refreshGradeClassUsageCsv().catch(error =>
      slog('ERROR', `学年・学級別利用状況CSVの自動更新に失敗しました: ${error.message}`)
    );
  }, 1000);
  _gradeClassUsageRefreshTimer.unref();
}

function refreshGradeClassUsageCsv() {
  if (_gradeClassUsageRefreshInFlight) {
    _gradeClassUsageRefreshPending = true;
    return _gradeClassUsageRefreshInFlight;
  }
  const task = (async () => {
    do {
      _gradeClassUsageRefreshPending = false;
      const externalRoot = EXTERNAL_ROOT;
      if (!externalRoot || isTestModeEnabled()) return;
      await writeGradeClassUsageSnapshots({
        externalRoot,
        lendingAnalytics: {
          summarizeByGradeClass: (from, to) => getOperationalLDB().getGradeClassUsageSummary(from, to)
        }
      });
      if (EXTERNAL_ROOT !== externalRoot && EXTERNAL_ROOT) _gradeClassUsageRefreshPending = true;
    } while (_gradeClassUsageRefreshPending);
  })();
  _gradeClassUsageRefreshInFlight = task;
  return task.finally(() => {
    if (_gradeClassUsageRefreshInFlight !== task) return;
    _gradeClassUsageRefreshInFlight = null;
    if (_gradeClassUsageRefreshPending && EXTERNAL_ROOT) {
      _gradeClassUsageRefreshPending = false;
      scheduleGradeClassUsageRefresh();
    }
  });
}

function scheduleDailyGradeClassUsageRefresh() {
  const now = new Date();
  const nextRun = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 5);
  _gradeClassUsageDailyTimer = setTimeout(() => {
    _gradeClassUsageDailyTimer = null;
    scheduleGradeClassUsageRefresh();
    scheduleDailyGradeClassUsageRefresh();
  }, nextRun.getTime() - now.getTime());
  _gradeClassUsageDailyTimer.unref();
}

// 起動直後: lsblkを使わない高速同期検出で初期保存先を決める
try {
  const _initialExt = externalStorage.detectSync();
  if (_initialExt.found) {
    EXTERNAL_ROOT = _initialExt.root;
    _usingSdCard = true;
    setBackupTargetDirs({
      backupsDir: path.join(EXTERNAL_ROOT, 'backups'),
      settingsBackupsDir: path.join(EXTERNAL_ROOT, 'settings-backups'),
    });
  }
} catch (e) {
  console.warn(`[WARN] 起動時の外部ストレージ検出に失敗しました: ${e.message || e}`);
}
if (!EXTERNAL_ROOT) {
  REC_DIR = INTERNAL_REC_DIR;
} else {
  REC_DIR = path.join(EXTERNAL_ROOT, 'recordings');
}
// 外部ストレージが検出されなかったときに、その理由を特定して WARN する。
// detect() は候補を黙ってスキップするため、そのままでは「USBを挿したのに
// 認識されない」ときの手がかりが何も残らない。ここでは候補ごとの判定
// (マーカーなし / マウントされていない / 書き込み不可)を調べ、
// 採用しなかった理由をログに残す。10秒ごとの監視で毎回騒がせないよう
// 60秒に1回、かつ理由が変化したときだけ出力する。
let _storageDiagLastRun = 0;
let _storageDiagKey = '';
async function _storageDiagWarn() {
  if (EXTERNAL_ROOT) return; // 外部使用中は診断不要
  const now = Date.now();
  if (now - _storageDiagLastRun < 60000) return;
  _storageDiagLastRun = now;
  let rows;
  try {
    rows = await externalStorage.inspectDetection();
  } catch (e) {
    slog('DEBUG', `外部ストレージ検出の診断に失敗しました: ${e.message}`);
    return;
  }
  // 「採用されそうだが何かを理由に断られた」候補だけを対象にする
  // (isMountPoint === true は実マウント、null はマウント境界チェック不要の候補)
  const issues = rows.filter(r =>
    r.isCandidateRoot && r.markerRequired && r.dirValid
    && (r.isMountPoint === true || r.isMountPoint === null)
  );
  if (!issues.length) return;
  const key = issues
    .map(r => `${r.root}:${r.markerFound ? 1 : 0}:${r.writable ? 1 : 0}`)
    .sort().join('|');
  if (key === _storageDiagKey) return; // 前回と同じ理由なら再警告しない
  _storageDiagKey = key;

  const unmarked = issues.filter(r => !r.markerFound);
  const unwritable = issues.filter(r => r.markerFound && !r.writable);
  const fixHints = [];
  if (unmarked.length) {
    fixHints.push(`ボリューム直下に保存先マーカー(.device-lending-storage)を置いてください: ${unmarked.map(r => r.root).join(', ')}`);
  }
  if (unwritable.length) {
    fixHints.push(`マーカーはありますが書き込み不可です(読み取り専用マウント? 別のファイルシステム?): ${unwritable.map(r => r.root).join(', ')}`);
  }
  slog('WARN',
    `外部ストレージとして採用できるUSB/SDを見つけられませんでした。` +
    `検出候補: ${issues.map(r => `${r.root}(${r.markerFound ? 'マーカー有' : 'マーカー無'}${r.writable ? '' : '/書込不可'})`).join(', ')}。` +
    `対処: ${fixHints.join('　') || 'マウント状態(config.env の EXTERNAL_STORAGE_DIR / SD_CARD_PATH 指定)を確認してください'}`);
}

// 外部/内部の切替を検出・適用する。戻り値: 切り替わった場合は true。
// 実行経路は30秒定期・udevホットプラグ(800msデバウンス)・管理画面の手動
// 再確認(/storage/rescan)の3系統あり、同時に走るとEXTERNAL_ROOT等の
// グローバル状態を読み取った結果を互いに上書きし合う可能性がある。
// そのため実行中は同一のPromiseを返して直列化する（他経路は結果を待つ）。
let _storageDetectInFlight = null;
async function refreshStorageTarget(initial) {
  if (_storageDetectInFlight) return _storageDetectInFlight;
  const p = _refreshStorageTargetCore(initial);
  _storageDetectInFlight = p;
  try {
    return await p;
  } finally {
    if (_storageDetectInFlight === p) _storageDetectInFlight = null;
  }
}
async function _refreshStorageTargetCore(initial) {
  let det;
  try {
    // autoAdopt: リムーバブル媒体(USB/SD)にマーカーが無くても自動で設置し、
    // 採用対象にする。「挿すだけで保存先として使う」運用のための指定。
    // 誤採用防止のため対象は lsblk でリムーバブルと判定されたデバイスのみ。
    det = await externalStorage.detect({ root: EXTERNAL_ROOT, autoAdopt: true });
  } catch (e) {
    slog('WARN', `外部ストレージの検出に失敗しました: ${e.message}`);
    return false;
  }
  const nextRoot = det.found ? det.root : null;
  if (!nextRoot) {
    // 検出されなかった場合は、採用しなかった理由をログに残す
    _storageDiagWarn().catch(e =>
      slog('WARN', `外部ストレージ診断に失敗しました: ${e.message}`)
    );
  }
  if (nextRoot === EXTERNAL_ROOT) return false; // 変化なし

  const prevRoot = EXTERNAL_ROOT;
  EXTERNAL_ROOT = nextRoot;
  _usingSdCard = !!nextRoot;

  if (nextRoot) {
    REC_DIR = path.join(nextRoot, 'recordings');
    setBackupTargetDirs({
      backupsDir: path.join(nextRoot, 'backups'),
      settingsBackupsDir: path.join(nextRoot, 'settings-backups'),
    });
  } else {
    REC_DIR = INTERNAL_REC_DIR;
    setBackupTargetDirs({
      backupsDir: INTERNAL_BACKUPS_DIR,
      settingsBackupsDir: INTERNAL_SETTINGS_BACKUPS_DIR,
    });
  }

  try {
    await fsp.mkdir(REC_DIR, { recursive: true });
    await fsp.mkdir(getBackupDir(), { recursive: true });
    await fsp.mkdir(getSettingsBackupDir(), { recursive: true });
  } catch (e) {
    slog('ERROR', `保存先ディレクトリの作成に失敗しました: ${e.message}`);
    if (!nextRoot) throw e;

    // 外部として採択したのに作成できなかった → 内部へ戻す
    slog('ERROR', '外部ストレージへの書き込みに失敗したため、内部ストレージへ戻します');
    EXTERNAL_ROOT = null;
    _usingSdCard = false;
    REC_DIR = INTERNAL_REC_DIR;
    setBackupTargetDirs({
      backupsDir: INTERNAL_BACKUPS_DIR,
      settingsBackupsDir: INTERNAL_SETTINGS_BACKUPS_DIR,
    });
    try {
      await fsp.mkdir(REC_DIR, { recursive: true });
      await fsp.mkdir(getBackupDir(), { recursive: true });
      await fsp.mkdir(getSettingsBackupDir(), { recursive: true });
    } catch (fallbackError) {
      slog('ERROR', `内部ストレージへのフォールバックにも失敗しました: ${fallbackError.message}`);
      throw fallbackError;
    }
  }

  const targetChanged = prevRoot !== EXTERNAL_ROOT;
  if (targetChanged) {
    analyticsLog.record('storage_target_changed', { target: EXTERNAL_ROOT ? 'external' : 'internal' });
  }

  // 内部(フォールバック) → 外部 への切り替え時は、内部に退避されていた
  // データ（録画・バックアップ）を外部ストレージへ移行する
  if (!prevRoot && EXTERNAL_ROOT) {
    await _migrateInternalToExternal();
  }

  if (!initial && targetChanged) {
    slog('INFO', `保存先ストレージの状態が変化しました: ${prevRoot ? prevRoot + '（外部）' : '内部'} → ${EXTERNAL_ROOT ? EXTERNAL_ROOT + '（外部）' : '内部'}`);
    // 管理画面が開いていれば、次の定期ポーリングを待たずに即座に
    // 再取得させる（詳細な値は流さず「変化した」という合図のみ。
    // /arduino/stream は現状セッション認証をかけていないため、パスや
    // 空き容量など内部情報そのものは載せない）。
    _broadcastSse({ type: 'storage_status' });
  }
  if (EXTERNAL_ROOT && targetChanged) scheduleGradeClassUsageRefresh();
  return targetChanged;
}

// USB/SDの抜き差しをudev経由で即座に検知したときの処理。
// udevイベントは「デバイスが現れた/消えた」通知であり、udisks2等による
// 実際のマウント/アンマウント完了より先に届くことがあるため、少し
// 待ってから実際のマウント状態を確認する（短いデバウンスも兼ねる）。
let _hotplugRecheckTimer = null;
function _onHotplugEvent() {
  if (_hotplugRecheckTimer) return; // 既に確認予約済みなら重複させない
  _hotplugRecheckTimer = setTimeout(() => {
    _hotplugRecheckTimer = null;
    refreshStorageTarget(false).catch(e => slog('WARN', `外部ストレージの即時再検出エラー: ${e.message}`));
  }, 800);
}

const LOG_DIR = path.join(__dirname, 'logs');
const DATA_DIR = path.join(__dirname, 'data');
const ASSETS_DIR = path.join(DATA_DIR, 'assets');
const LOG_FILE = path.join(LOG_DIR, 'server.jsonl');
const DOOR_HEALTH_FILE = path.join(LOG_DIR, 'door-health.json');
const LOCAL_CONFIG_FILE = path.join(DATA_DIR, 'local-config.json');
const AUDIT_FILE = path.join(LOG_DIR, 'audit.jsonl');
const MAX_LOG_SIZE = 5 * 1024 * 1024; // 5MB
const MAX_LOG_GENERATIONS = 3;

async function _readRecentLogEntries(filePath, from, to) {
  if (!fs.existsSync(filePath)) return [];
  const entries = [];
  // from/to は端末のローカル日付で渡される。ファイルはUTCのISO時刻で書かれる
  // ため、日付境界のずれ（日本時間なら9時間）を取りこぼさないよう前後1日を
  // 余分に読み、正確な期間の絞り込みは呼び出し側へ任せる。
  const dayMs = 24 * 60 * 60 * 1000;
  const fromMs = Date.parse(`${from}T00:00:00.000Z`) - dayMs;
  const toMs = Date.parse(`${to}T23:59:59.999Z`) + dayMs;
  const input = fs.createReadStream(filePath, { encoding: 'utf8' });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line) continue;
    let entry;
    try { entry = JSON.parse(line); } catch (_) { continue; }
    const timestamp = entry && (entry.ts || entry.timestamp || entry.createdAt);
    const time = Date.parse(timestamp || '');
    if (!Number.isFinite(time) || time < fromMs || time > toMs) continue;
    entries.push(entry);
  }
  return entries;
}

async function _readRecentRotatedLogs(filePath, from, to) {
  const files = Array.from({ length: MAX_LOG_GENERATIONS + 1 }, (_, index) =>
    index === 0 ? filePath : `${filePath}.${index}`
  );
  const results = await Promise.all(files.map(file => _readRecentLogEntries(file, from, to)));
  return results.flat();
}

// 監査ログ(audit.jsonl)へ1行追記する。
// 管理画面からの POST /api/audit と、サーバー側の自動記録を同じ形式にする。
// options.force: テストモード中でも記録する。物理的な扉の開閉や管理者の認証・
// 設定変更など、テスト用データとは無関係の事実を証跡として残すために使う。
async function writeAuditLog(action, detail, target, options = {}) {
  if (options.force !== true && isTestModeEnabled()) return false;
  const entry = { ts: new Date().toISOString(), action, detail: detail || '', target: target || '' };
  await fsp.appendFile(AUDIT_FILE, JSON.stringify(entry) + '\n');
  return true;
}

// 監査ログの失敗で本来の処理を止めない。失敗自体はサーバーログに残す。
function _audit(action, detail, target, options = {}) {
  void writeAuditLog(action, detail, target, options).catch((error) => {
    slog('WARN', `監査ログの書き込みに失敗しました (${action}): ${error.message || error}`);
  });
}

// 扉の開閉・解錠を監査ログへ残す。解錠指示のない開放は「物理解錠」として
// 区別し、鍵による手動解錠を見落とさないようにする。
const _doorEvents = createDoorEventRecorder({
  audit: (action, detail, target) => _audit(action, detail, target, { force: true })
});

// 5MBを超えたログの世代保持数(.1 〜 .N)。現行ファイルと合わせて最大で
// (MAX_LOG_GENERATIONS + 1) × 5MB を保持する。
// 5MBを超えたログを世代ファイルへ退避する。
//
// 以前は「後半の行だけを残して圧縮」していたため、server.jsonl / audit.jsonl が
// 5MBを超えるたびに前半が丸ごと消えていた。audit.jsonl は貸出・返却・設定変更などの
// 操作の証跡であり、証拠記録が欠落するのは困る。
// そこで世代ファイル(.1 〜 .N)へローテーションする方式に変更した。
// 書き込み側(slog / writeAuditLog)は都度 open して close するため、rename と
// 競合してもデータは失われず、現行と世代のどちらかに必ず入る。
async function _pruneLogFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return;
    const stat = fs.statSync(filePath);
    if (stat.size <= MAX_LOG_SIZE) return;

    // 世代を1つずつずらす(.1 → .2 → ...)。.N は rename で上書きされ、最古が消える。
    for (let i = MAX_LOG_GENERATIONS - 1; i >= 1; i--) {
      const from = `${filePath}.${i}`;
      if (fs.existsSync(from)) await fsp.rename(from, `${filePath}.${i + 1}`);
    }

    // 現行ファイルを .1 へ退避し、空の現行ファイルを用意する
    await fsp.rename(filePath, `${filePath}.1`);
    await fsp.writeFile(filePath, '', 'utf8');
    slog('INFO', `ログファイルをローテートしました: ${path.basename(filePath)} → ${path.basename(filePath)}.1 (保持: ${MAX_LOG_GENERATIONS}世代 + 現行)`);
  } catch (e) {
    slog('ERROR', `ログローテーションに失敗しました (${path.basename(filePath)}): ${e.message || e}`);
  }
}
const MAX_VIDEO_SIZE = 300 * 1024 * 1024;

// 定期ローテート: _pruneLogFile は起動時(server.listen成功時)にしか呼ばれないため、
// 学期中等に再起動なしで長期連続稼働すると server.jsonl / audit.jsonl が
// 24時間ごとに同じローテート処理を再実行して、長期稼働中でも肥大化を抑える。
// unref() でプロセス終了を妨げない。
setInterval(() => {
  _pruneLogFile(LOG_FILE);
  _pruneLogFile(AUDIT_FILE);
}, 24 * 60 * 60 * 1000).unref();
let _enableDebugLogs = false;

const _adminSessions = new Map();
const _loginAttempts = new Map();

// ---------------------------------------------------------------------------
setInterval(() => {
  const now = new Date();
  for (const [ip, entry] of _loginAttempts) {
    if (entry.lockedUntil && entry.lockedUntil <= now) {
      _loginAttempts.delete(ip);
    } else if (!entry.lockedUntil && Date.now() - (entry._ts || 0) > LOCKOUT_MS * 2) {
      _loginAttempts.delete(ip);
    }
  }
  // 期限切れの管理者セッションも同タイミングで掃除する
  // （ラジー削除だけでも実害はないが、長期稼働時のMap肥大化を防ぐため）
  for (const [token, session] of _adminSessions) {
    if (session.expires < now) _adminSessions.delete(token);
  }
}, 60000).unref();

const SESSION_TTL = 30 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const LOCKOUT_MS = 30 * 1000;
const GAS_PROXY_TIMEOUT_MS = 75 * 1000;

const _activeFFmpegTasks = new Set();

const _sseClients = new Set();
let _cameraStatus = { state: 'unknown', message: '', updatedAt: null };
const _recordingChunkResults = new Map();

function slog(level, ...args) {
  if (level === 'DEBUG' && !_enableDebugLogs) return;
  const ts = new Date().toISOString();
  const lvMap = { 'INFO': '情報', 'WARN': '警告', 'ERROR': 'エラー', 'DEBUG': 'デバッグ' };
  const displayLevel = lvMap[level] || level;
  const msg = args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ');
  const line = JSON.stringify({ ts, level: displayLevel, msg });
  let color = COLORS.reset;
  if (level === 'INFO') color = COLORS.green;
  else if (level === 'WARN') color = COLORS.yellow;
  else if (level === 'ERROR') color = COLORS.red;
  else if (level === 'DEBUG') color = COLORS.cyan;
  process.stdout.write(`${COLORS.gray}[${ts}]${COLORS.reset} ${color}[${displayLevel.padEnd(4)}]${COLORS.reset} ${msg}\n`);
  // 起動初期化中（ensureSyncToken()等、LOG_FILE の const 初期化より前）にも
  // slog が呼ばれる可能性がある。その状態で LOG_FILE を参照すると TDZ の
  // ReferenceError でサーバーが起動できなくなるため、ここは try/catch で
  // 保護する（stdout への出力は済んでいるので、ファイル出力の失敗は許容する）。
  try {
    fsp.appendFile(LOG_FILE, line + '\n').catch(() => { });
  } catch (e) {
    // ログファイルが未初期化、または logs/ ディレクトリが無い場合は黙って諦める
  }
}

// 同じ種類の警告が短時間に大量発生しても、ログを埋め尽くさないようにする。
// キーは呼び出し側で固定文字列（または限られた種類の値）を渡すこと。
// 抑制した件数は次に実際へ出力するときにまとめて添える。
const _logThrottleState = new Map();
function slogThrottled(level, key, message, intervalMs = 60 * 1000) {
  const now = Date.now();
  const prev = _logThrottleState.get(key);
  if (prev && now - prev.at < intervalMs) {
    prev.suppressed += 1;
    return;
  }
  const suppressed = prev ? prev.suppressed : 0;
  _logThrottleState.set(key, { at: now, suppressed: 0 });
  slog(level, suppressed > 0 ? `${message}（同種のログを${suppressed}件抑制しました）` : message);
}

let _settingsCache = null;
let _settingsUpdatedAt = null;
let _settingsUpdatedBy = '';

function getCurrentSettings(force = false) {
  // ローカルSQLiteが正のデータなので、キャッシュもネットワーク往復も不要。
  // 同期関数だが呼び出し側は await getCurrentSettings() のままで問題ない
  // (Promiseでなくても await は値をそのまま通す)。
  const data = LDB.getSettings();
  if (!data || data.success !== true || !data.settings ||
      typeof data.settings !== 'object' || Array.isArray(data.settings)) {
    throw new Error((data && data.message) || '保存済み設定の読み込みに失敗しました');
  }
  _settingsCache = data.settings;
  _settingsUpdatedAt = (data && data.updatedAt) || null;
  _settingsUpdatedBy = (data && data.updatedBy) || '';
  _enableDebugLogs = _settingsCache.enableDebugLogs === true;
  return _settingsCache;
}

function pushSettingsLocal(partialSettings, updatedBy) {
  const base = getCurrentSettings();
  const merged = { ...base, ...partialSettings };
  delete merged._offline;

  const result = LDB.updateSettings({
    passcode: 'authenticated', // server.js側で既に管理者セッションを確認済みの前提で呼ばれる
    data: JSON.stringify(merged),
    updatedBy: updatedBy || '教室PC'
  });
  if (!result.success) {
    const error = new Error(result.message || '設定の保存に失敗しました');
    error.code = result.code || 'SETTINGS_PERSISTENCE_FAILED';
    throw error;
  }

  _settingsCache = result.settings || merged;
  _settingsUpdatedAt = result.updatedAt || new Date().toISOString();
  _settingsUpdatedBy = updatedBy || '教室PC';
  _enableDebugLogs = _settingsCache.enableDebugLogs === true;

  _broadcastSse(_getOperatingModeSsePayload());
  scheduleSync('updateSettings');

  // 扉別解錠時間が変わった場合はArduinoへ即時反映（未接続なら接続時に再送される）
  pushDoorUnlockDurationsToArduino().catch(e =>
    slog('WARN', `扉別解錠時間の反映中に予期しないエラーが発生しました: ${e.message}`)
  );

  return { settings: _settingsCache, updatedAt: _settingsUpdatedAt };
}

const DOOR_UNLOCK_DURATION_MIN_MS = 100;
const DOOR_UNLOCK_DURATION_MAX_MS = 15000;

// 保存されている扉別解錠時間(ms)を、必ず12要素の配列で返す。
// 設定未保存・要素不足・不正値の場合は既定1000msで補完し、プロトコル上の
// 有効範囲(100〜15000ms)へクランプする。
function getDoorUnlockDurations() {
  const DEFAULT_DURATIONS = [1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000];
  const settings = getCurrentSettings();
  const raw = settings && settings.doorUnlockDurations;
  if (!Array.isArray(raw)) return DEFAULT_DURATIONS.slice();
  const arr = raw.slice(0, 12);
  while (arr.length < 12) arr.push(DEFAULT_DURATIONS[arr.length]);
  return arr.map((v, i) => {
    const n = parseInt(v, 10);
    if (!Number.isFinite(n)) return DEFAULT_DURATIONS[i];
    return Math.min(DOOR_UNLOCK_DURATION_MAX_MS, Math.max(DOOR_UNLOCK_DURATION_MIN_MS, n));
  });
}

// 扉別解錠時間を Arduino へ送信する（'u<ms1>,<ms2>,...' 形式）。
// シリアルキュー経由なので、前後の解錠コマンドと直列化され順序が保たれる。
async function pushDoorUnlockDurationsToArduino({ allowNotReady = false, retries = 2 } = {}) {
  if (!_serialReady && !allowNotReady) {
    slog('DEBUG', 'Arduino未接続のため扉別解錠時間の送信をスキップしました（接続時に再送されます）');
    return false;
  }
  const cmd = 'u' + getDoorUnlockDurations().join(',');
  slog('DEBUG', `扉別解錠時間をArduinoへ送信: ${cmd}`);
  try {
    const reply = await serialSendRecv(cmd, 15000, retries, { allowNotReady });
    if (reply !== 'ok') {
      slogThrottled('WARN', 'door-unlock-duration-reply',
        `扉別解錠時間の反映を確認できませんでした: "${reply}"`, 5 * 60 * 1000);
      return false;
    }
    slog('DEBUG', '扉別解錠時間をArduinoへ反映しました');
    return true;
  } catch (e) {
    slogThrottled('WARN', 'door-unlock-duration-send',
      `扉別解錠時間の送信に失敗しました: ${e.message}`, 5 * 60 * 1000);
    return false;
  }
}

async function readLocalConfig() {
  let contents;
  try {
    contents = await fsp.readFile(LOCAL_CONFIG_FILE, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { assetConfig: {} };
    slog('ERROR', 'ローカル設定の読み込みに失敗しました', e.message);
    throw e;
  }

  try {
    const config = JSON.parse(contents);
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      throw new Error('ローカル設定の形式が不正です');
    }
    const validationError = validateLocalSettings({
      assetConfig: config.assetConfig,
      captureDeviceId: config.captureDeviceId
    });
    if (validationError) throw new Error(validationError);
    return config;
  } catch (e) {
    slog('ERROR', 'ローカル設定の解析に失敗しました', e.message);
    throw e;
  }
}

async function writeLocalConfig(cfg) {
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    throw new TypeError('ローカル設定はオブジェクトで指定してください');
  }
  const validationError = validateLocalSettings({
    assetConfig: cfg.assetConfig,
    captureDeviceId: cfg.captureDeviceId
  });
  if (validationError) throw new TypeError(validationError);
  await writeJsonAtomically(LOCAL_CONFIG_FILE, cfg, {
    logger: { error: m => slog('ERROR', m) }
  });
}

// 設定バックアップのスナップショットと復元データを同じ形式にそろえる。
async function buildSettingsExportData() {
  const settings = await getCurrentSettings(true);
  const local = await readLocalConfig();
  return { ...settings, assetConfig: local.assetConfig || {}, captureDeviceId: local.captureDeviceId || '' };
}

// 設定が変わるたびに自動でスナップショットを保存しておく。
// バックアップ復元をファイル選択なしの「一覧から選ぶ」形式にするための土台。
// 失敗しても設定保存そのものは失敗させず、成否は戻り値と警告ログで知らせる。
async function snapshotSettingsBackup(kind) {
  try {
    const data = await buildSettingsExportData();
    const backup = await saveSettingsBackup(data, {
      kind,
      logger: { info: (m) => slog('INFO', m), warn: (m) => slog('WARN', m) }
    });
    if (!backup || backup.success !== true) {
      return backup || { success: false, message: 'バックアップ作成結果がありません' };
    }
    const prune = await pruneOldSettingsBackups({
      logger: { info: (m) => slog('INFO', m), warn: (m) => slog('WARN', m) }
    });
    if (!prune.success) {
      slog('WARN', '設定バックアップの古い世代を整理できませんでした', prune.message);
    }
    return { ...backup, pruneSucceeded: prune.success };
  } catch (e) {
    slog('WARN', '設定バックアップの自動保存に失敗しました', e.message);
    return { success: false, message: e.message };
  }
}

[REC_DIR, LOG_DIR, DATA_DIR, ASSETS_DIR].forEach(dir => {
  try {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      slog('DEBUG', `ディレクトリを作成しました: ${dir}`);
    }
  } catch (e) {
    if (dir === REC_DIR && _usingSdCard) {
      slog('ERROR', `外部ストレージへの書き込みに失敗しました。内部ストレージへ切り替えます: ${e.message}`);
      EXTERNAL_ROOT = null;
      REC_DIR = INTERNAL_REC_DIR;
      _usingSdCard = false;
      setBackupTargetDirs({
        backupsDir: INTERNAL_BACKUPS_DIR,
        settingsBackupsDir: INTERNAL_SETTINGS_BACKUPS_DIR,
      });
      if (!fs.existsSync(REC_DIR)) fs.mkdirSync(REC_DIR, { recursive: true });
    } else {
      slog('ERROR', `ディレクトリ作成に失敗しました: ${dir} - ${e.message}`);
    }
  }
});

function sanitizeFolderName(str) {
  if (!str) return 'unknown';
  return String(str)
    .replace(/[\\/:*?"<>|\u0000-\u001F]/g, '_')
    .replace(/\s+/g, '_')
    .trim()
    .slice(0, 80) || 'unknown';
}

function getRecordingTypeLabel(meta) {
  // 録画の貸出/返却の区別は、まずクライアントが meta.kind で明示した値を採用する
  // （'checkout' → 貸出 / 'return' → 返却）。reason/action からの推定は、
  // 古いクライアントで kind が送られない場合の後方互換フォールバック。
  if (meta) {
    if (meta.kind === 'checkout') return '貸出';
    if (meta.kind === 'return') return '返却';
  }
  const text = `${(meta && meta.reason) || ''} ${(meta && meta.action) || ''}`;
  if (/checkout/i.test(text)) return '貸出';
  if (/return/i.test(text)) return '返却';
  return '記録';
}

function parseSessionTimestamp(sessionId) {
  const m = /^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})_/.exec(sessionId || '');
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m;
  return { date: `${y}-${mo}-${d}`, time: `${h}-${mi}-${s}` };
}

function getRecordingFolder(sessionId, deviceId, userName, meta) {
  const devicePart = sanitizeFolderName(deviceId || '_pending');
  const recordingGroup = 'recordings';
  const recordingRoot = getRecordingStorageDir();
  if (meta) {
    const ts = parseSessionTimestamp(sessionId);
    const typeLabel = getRecordingTypeLabel(meta);
    const shortId = String(sessionId || '').split('_').pop() || sessionId;
    const label = ts
      ? `${ts.date}_${typeLabel}_${ts.time}-${shortId}`
      : `${typeLabel}_${sessionId}`;
    return path.join(recordingRoot, devicePart, recordingGroup, sanitizeFolderName(label));
  }
  return path.join(recordingRoot, devicePart, recordingGroup, sessionId);
}

function getRecordingStorageDir() {
  return isTestModeEnabled() ? TEST_MODE_RECORDINGS_DIR : REC_DIR;
}

async function findRecordingFolder(sessionId, root = getRecordingStorageDir()) {
  async function walk(dir, depth) {
    if (depth > 5) return null;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const fp = path.join(dir, ent.name);
      let files;
      try {
        files = await fsp.readdir(fp);
      } catch (e) {
        if (e.code === 'ENOENT') continue;
        throw e;
      }
      const hasSession = files.some(f =>
        f === `rec_${sessionId}_cam.webm` ||
        f === `rec_${sessionId}_cam.mp4` ||
        f === `rec_${sessionId}.json`
      );
      if (hasSession) return fp;
      const found = await walk(fp, depth + 1);
      if (found) return found;
    }
    return null;
  }
  let found =   await walk(root, 0);
  if (found) return found;
  // 外部ストレージ使用中でも、切替前に内部で録画したデータへアクセスできるようにする
  if (_usingSdCard && INTERNAL_REC_DIR !== REC_DIR) {
    return walk(INTERNAL_REC_DIR, 0);
  }
  return null;
}

const REQUEST_TIMEOUT_MS = 60_000;
const SYNC_REQUEST_TIMEOUT_MS = 150_000;

function sanitize(str) {
  return String(str == null ? '' : str).replace(/[^a-zA-Z0-9_\-]/g, '');
}

// パスワードや共有シークレットの比較には、通常の === ではなく
// 定数時間比較を使う(文字列の一致・不一致の判定にかかる時間差から
// 内容を推測される、タイミング攻撃のリスクを避けるため)。
// 長さが異なる場合も、それ自体が外部から観測できる時間差にならないよう
// 常に同じ長さのダミー比較を行ってから false を返す。
function timingSafeStringEqual(a, b) {
  const bufA = Buffer.from(String(a == null ? '' : a), 'utf8');
  const bufB = Buffer.from(String(b == null ? '' : b), 'utf8');
  if (bufA.length !== bufB.length) {
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function isPathSafe(base, target) {
  const t = target.startsWith('/') ? target.slice(1) : target;
  const resolved = path.resolve(base, t);
  const normalized = path.normalize(resolved);
  return normalized.startsWith(path.resolve(base) + path.sep) || normalized === path.resolve(base);
}

// パスのパーセントデコードは lib/safe-decode.js の safeDecodePath を使う
// (不正な % 列でHTTP 500にならないよう、呼び出し側で400を返す)。
const _SERVABLE_STATIC_EXTS = new Set(['.html', '.css', '.js', '.svg', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.woff', '.woff2', '.ttf', '.otf', '.json', '.bin']);

function _isServableStaticPath(p) {
  const normalized = p.replace(/\\/g, '/');
  const ext = path.extname(normalized).toLowerCase();
  if (!_SERVABLE_STATIC_EXTS.has(ext)) return false;
  if (ext === '.html') {
    return /^\/[a-zA-Z0-9_\-\.]+\.html$/.test(normalized)
      || normalized === '/usb/make-key.html'
      || normalized === '/usb/manage-keys.html';
  }
  if (ext === '.json' || ext === '.bin') {
    return /^\/model\//.test(normalized) || /^\/assets\//.test(normalized);
  }
  return /^\/(css|js|img|fonts)\//.test(normalized);
}

// 小さいJSONしか受け付けないAPI用の上限（未認証のCSPレポート等）。
// 既定は 10MB。呼び出し側は readBody(req, { limit }) で狭められる。
// テストが parseCsv〜readBody を部分抽出するため、この定数はその範囲の外に置く。
const SMALL_JSON_BODY_LIMIT = 64 * 1024;

function parseCsv(content) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    if (inQuotes) {
      if (ch === '"') {
        if (content[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      row.push(field);
      rows.push(row);
      field = '';
      row = [];
      if (ch === '\r' && content[i + 1] === '\n') i++;
    } else {
      field += ch;
    }
  }

  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function findStudentByEmail(students, email) {
  const wanted = normalizeEmail(email);
  return students.find(student => normalizeEmail(student.email) === wanted) || null;
}

async function loadStudentData() {
  const csvPath = path.join(DATA_DIR, 'students.csv');
  if (!fs.existsSync(csvPath)) return null;

  try {
    const content = (await fsp.readFile(csvPath, 'utf8')).replace(/^\uFEFF/, '');
    return parseCsv(content).slice(1)
      .map(parts => parts.map(value => value.trim()))
      .filter(([email, name]) => email && name)
      .map(([email, name]) => ({ email, name }));
  } catch (e) {
    slog('ERROR', 'students.csv の読み込みに失敗しました', e.message);
    return null;
  }
}

function readBody(req, options = {}) {
  const limit = Number(options.limit) > 0 ? Number(options.limit) : 10 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    // チャンクごとに文字列連結すると、UTF-8 のマルチバイト文字が
    // チャンク境界で分割されたときに U+FFFD (文字化け) へ置換され、
    // さらに毎回 Buffer.byteLength() で全体を数え直すため O(n^2) になる。
    // バイト列のまま蓄積し、受信完了後に一度だけ UTF-8 としてデコードする。
    const chunks = [];
    let receivedBytes = 0;
    let settled = false;

    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', rejectAborted);
    };
    const fail = (error, { drain = false } = {}) => {
      if (settled) return;
      settled = true;
      cleanup();
      // 超過分は読み捨てて接続を使い続けられるようにする。
      if (drain) req.resume();
      reject(error);
    };
    const rejectAborted = () => {
      const error = new Error('リクエストの受信が中断されました');
      error.code = 'REQUEST_ABORTED';
      fail(error);
    };
    function onData(chunk) {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      receivedBytes += buffer.length;
      if (receivedBytes > limit) {
        const error = new Error('リクエストボディが大きすぎます');
        error.status = 413;
        error.code = 'PAYLOAD_TOO_LARGE';
        fail(error, { drain: true });
        return;
      }
      chunks.push(buffer);
    }
    function onEnd() {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, receivedBytes).toString('utf8'));
    }
    function onError(error) {
      fail(error);
    }

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.once('aborted', rejectAborted);
  });
}

function setCors(res, pathname) {
  res.setHeader('Access-Control-Allow-Origin', `http://localhost:${PORT}`);
  res.setHeader('Access-Control-Allow-Methods', 'POST, DELETE, GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Session-Id, X-Stream-Type, X-File-Ext, X-Meta, X-Filename, Authorization');
  setContentSecurityPolicy(res, pathname, PORT, process.env.CSP_MODE === 'report-only');
  // 多層防御用の最低限のセキュリティヘッダー。
  // このアプリはページをiframeで埋め込む使い方を一切しないため、
  // X-Frame-Options: DENY はクリックジャッキング対策として機能に
  // 影響なく付けられる。X-Content-Type-Options: nosniff は、ブラウザが
  // レスポンスの中身からContent-Typeを勝手に推測して実行してしまう
  // (MIME スニッフィング)ことを防ぐ。
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
}

const _cspReportLogTimes = new Map();
function _safeCspReportValue(value, { keepPath = false } = {}) {
  const raw = String(value || '').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 500);
  if (!/^https?:/i.test(raw)) return raw;
  try {
    const parsed = new URL(raw);
    return keepPath ? `${parsed.origin}${parsed.pathname}` : parsed.origin;
  } catch (_) {
    return '';
  }
}

function logCspReport(report) {
  if (!report || typeof report !== 'object') return;
  const directive = _safeCspReportValue(report['effective-directive'] || report['violated-directive']);
  const blocked = _safeCspReportValue(report['blocked-uri']);
  const documentUri = _safeCspReportValue(report['document-uri'], { keepPath: true });
  const key = `${directive}|${blocked}|${documentUri}`;
  const now = Date.now();
  if (_cspReportLogTimes.get(key) && now - _cspReportLogTimes.get(key) < 60 * 1000) return;
  _cspReportLogTimes.set(key, now);
  if (_cspReportLogTimes.size > 200) _cspReportLogTimes.delete(_cspReportLogTimes.keys().next().value);
  slog('WARN', `[CSP report-only] directive=${directive || 'unknown'} blocked=${blocked || 'unknown'} document=${documentUri || 'unknown'}`);
}

async function proxyToGas(req, res, targetUrl, bodyText) {
  const controller = new AbortController();
  const t0 = Date.now();

  // GAS 側は全アクションを同期トークンで認証する(Code.gs の doGet / doPost)。
  // ここで付け忘れると、転送対象のアクションだけがトークン不一致で
  // 弾かれるため、必ずクエリまたは本文に含めてから送る。
  const target = new URL(targetUrl);
  if (SYNC_TOKEN) target.searchParams.set('token', SYNC_TOKEN);

  let sendBody = bodyText;
  if (bodyText !== undefined) {
    try {
      const parsed = JSON.parse(bodyText);
      if (parsed && typeof parsed === 'object' && SYNC_TOKEN) {
        parsed.token = SYNC_TOKEN;
        sendBody = JSON.stringify(parsed);
      }
    } catch (_) { /* JSONでない本文はそのまま転送する(側で拒否される) */ }
  }

  const headers = {};
  if (sendBody !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  let response;
  let raw;
  const timeout = setTimeout(() => controller.abort(), GAS_PROXY_TIMEOUT_MS);
  try {
    response = await fetch(target.toString(), {
      method: req.method,
      headers,
      body: sendBody,
      redirect: 'follow',
      signal: controller.signal
    });
    raw = await response.text();
  } catch (e) {
    if (controller.signal.aborted) {
      const error = new Error(`GASへのプロキシが${GAS_PROXY_TIMEOUT_MS / 1000}秒でタイムアウトしました`);
      error.status = 504;
      error.code = 'GAS_PROXY_TIMEOUT';
      throw error;
    }
    throw e;
  } finally {
    clearTimeout(timeout);
  }

  const elapsed = Date.now() - t0;
  if (elapsed > 3000) slogThrottled('WARN', 'gas-delay', `GAS応答が遅延しました: ${elapsed}ms`, 60 * 1000);
  else slog('DEBUG', `GAS応答: ${elapsed}ms`);

  const contentType = response.headers.get('content-type') || 'application/json';
  res.writeHead(response.status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate'
  });
  res.end(raw);
}

function json(res, status, obj) {
  if (res.writableEnded || res.destroyed) return;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
    'Pragma': 'no-cache',
    'Expires': '0'
  });
  res.end(JSON.stringify(obj));
}

let _serial = null;
let _serialReady = false;
let _lastDoorStatus = null;
let _doorCache = {};
// 扉ごとの「最後に開いた時刻」。一瞬の開閉はポーリング（最大1秒キャッシュ）で
// 取り逃すことがあるため、開いた事実そのものをサーバー側で保持して
// クライアントの返却・貸出確定判定に使えるようにする。
const _doorOpenedAt = Object.create(null);
let _pendingCallbacks = [];
let _serialQueue = [];
let _isProcessingQueue = false;
let _directDoorStatusRefreshPromise = null;
let _lastDirectDoorStatusRefreshAt = 0;

// 同じ通信エラーの再試行ログでログが埋まらないよう、同一内容は一定時間だけ抑制する。
// 抑制した件数は次回の出力に含めるため、情報自体は失わない。
const SERIAL_RETRY_LOG_INTERVAL_MS = 60 * 1000;
let _serialRetryLog = { key: '', at: 0, suppressed: 0 };

function _logSerialRetry(command, attempt, retries, error) {
  const kind = String(command || '').charAt(0) || '?';
  const detail = error && error.message ? error.message : String(error);
  const key = `${kind}|${detail}`;
  const now = Date.now();
  if (_serialRetryLog.key === key && now - _serialRetryLog.at < SERIAL_RETRY_LOG_INTERVAL_MS) {
    _serialRetryLog.suppressed++;
    return;
  }
  const suppressed = _serialRetryLog.key === key ? _serialRetryLog.suppressed : 0;
  _serialRetryLog = { key, at: now, suppressed: 0 };
  const suffix = suppressed > 0 ? `（同種の警告を${suppressed}件抑制しました）` : '';
  slog('WARN', `Arduino通信リトライ (${attempt}/${retries}) [${kind}]: ${detail}${suffix}`);
}

const _unlockAuthorizations = new Map();
const UNLOCK_AUTH_TTL_MS = 60 * 1000;

function _authorizeUnlock(deviceId) {
  if (!deviceId) return;
  _unlockAuthorizations.set(deviceId, { expires: new Date(Date.now() + UNLOCK_AUTH_TTL_MS) });
}

function _consumeUnlockAuthorization(deviceId) {
  const entry = _unlockAuthorizations.get(deviceId);
  _unlockAuthorizations.delete(deviceId);
  if (!entry) return false;
  return entry.expires >= new Date();
}

setInterval(() => {
  const now = new Date();
  for (const [deviceId, entry] of _unlockAuthorizations) {
    if (entry.expires < now) _unlockAuthorizations.delete(deviceId);
  }
}, 30000).unref();

let _serialGeneration = 0;
let _reconnecting = false;
let _reconnectTimer = null;
let _queueRunId = 0;
let _serialStartupReadyWaiter = null;
let _serialProtocolMode = 'tagged';
let _serialControlFile = null;
const RECONNECT_DELAY_MS = 8000;
const SERIAL_STARTUP_TIMEOUT_MS = 15000;
const ADMIN_DEVICE_SEQUENCE = ['CB-04', 'CB-11', 'CB-02', 'CB-09'];
const ADMIN_TRIGGER_MAX_FAILURES = 10;
const ADMIN_TRIGGER_LOCK_MS = 60 * 1000;
const ADMIN_TRIGGER_TIMEOUT_MS = 10 * 1000;
const _adminTriggerState = {
  progress: 0,
  failures: 0,
  lockedUntil: 0,
  updatedAt: 0
};

function _settleSerialStartupReady(generation, ready) {
  const waiter = _serialStartupReadyWaiter;
  if (!waiter || waiter.generation !== generation) return;
  if (waiter.timer) clearTimeout(waiter.timer);
  _serialStartupReadyWaiter = null;
  waiter.resolve(ready);
}

function _armSerialStartupTimeout(generation) {
  const waiter = _serialStartupReadyWaiter;
  if (!waiter || waiter.generation !== generation || waiter.timer) return;
  waiter.timer = setTimeout(() => {
    if (_serialStartupReadyWaiter !== waiter) return;
    _settleSerialStartupReady(generation, false);
    slogThrottled('ERROR', 'arduino-ready-timeout',
      'シリアルポートを開きましたがArduinoのREADY信号を確認できません。接続を再試行します。',
      5 * 60 * 1000);
    _broadcastSse({ type: 'arduino_status', connected: false });
    _scheduleReconnect(generation);
  }, SERIAL_STARTUP_TIMEOUT_MS);
  if (waiter.timer && typeof waiter.timer.unref === 'function') waiter.timer.unref();
}

function _broadcastSse(payload) {
  const msg = JSON.stringify(payload);
  _sseClients.forEach(c => {
    try { c.write(`data: ${msg}\n\n`); } catch (_) { _sseClients.delete(c); }
  });
}

function _readDoorHealthIssues() {
  if (!fs.existsSync(DOOR_HEALTH_FILE)) return [];
  try {
    const stored = JSON.parse(fs.readFileSync(DOOR_HEALTH_FILE, 'utf8'));
    if (!Array.isArray(stored)) throw new Error('状態ファイルの形式が配列ではありません');
    return stored.filter(issue =>
      issue && ALL_DEVICES.includes(issue.deviceId)
      && typeof issue.reason === 'string' && issue.reason
      && Number.isFinite(Date.parse(issue.detectedAt))
    );
  } catch (e) {
    slog('WARN', `扉の異常状態を復元できませんでした: ${e.message}`);
    return [];
  }
}

function _persistDoorHealthIssues(issues) {
  const temporary = `${DOOR_HEALTH_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(issues), { mode: 0o600 });
  fs.renameSync(temporary, DOOR_HEALTH_FILE);
}

function _updateDoorCache(doors) {
  const previousDoors = _doorCache || {};
  _doorCache = doors;
  Object.entries(doors).forEach(([deviceId, state]) => {
    const previous = previousDoors[deviceId];
    if (state === 'open' && previous !== 'open') {
      _doorOpenedAt[deviceId] = Date.now();
    }
    // ポーリングでも扉の変化を監査ログへ残す（シリアルの[SENSOR]行との
    // 二重記録は createDoorEventRecorder が同一状態を無視して防ぐ）。
    _doorEvents.observe(deviceId, state, {
      openedAt: _doorOpenedAt[deviceId],
      initial: previous === undefined || previous === null
    });
  });
  const anyOpen = ALL_DEVICES.some(deviceId => doors[deviceId] === 'open');
  const allClosed = ALL_DEVICES.every(deviceId => doors[deviceId] === 'closed');
  _lastDoorStatus = anyOpen ? 'open' : allClosed ? 'closed' : 'unknown';
  Object.entries(doors).forEach(([deviceId, state]) => {
    _doorHealth.observeDoorState(deviceId, state);
  });
}

const _doorHealth = createDoorHealthTracker({
  readDoorState: async deviceId => {
    const status = await getAllDoorStatus();
    if (!status || !status.doors) throw new Error('扉状態を取得できませんでした');
    _updateDoorCache(status.doors);
    return status.doors[deviceId] || null;
  },
  onChange: issues => {
    try {
      _persistDoorHealthIssues(issues);
    } catch (e) {
      slog('ERROR', `扉の異常状態を保存できませんでした: ${e.message}`);
    }
    _broadcastSse({ type: 'door_health_status' });
  },
  initialIssues: _readDoorHealthIssues()
});

function _getOperatingModeSsePayload() {
  const settings = getCurrentSettings();
  return {
    type: 'settings_changed',
    settingsUpdatedAt: _settingsUpdatedAt,
    maintenanceMode: settings.maintenanceMode === true,
    lendingSuspended: settings.lendingSuspended === true,
    testMode: settings.testMode === true,
    lendingSuspendedUntil: typeof settings.lendingSuspendedUntil === 'string'
      ? settings.lendingSuspendedUntil
      : '',
    overdueLendingSuspendedUntil: typeof settings.overdueLendingSuspendedUntil === 'string'
      ? settings.overdueLendingSuspendedUntil
      : '',
    testScenario: getPublicTestModeScenario()
  };
}

function _flushPendingSerialState(reason) {
  const err = new Error(reason || 'Arduino接続がリセットされました');
  // 再接続後は抑制状態を引き継がない（新しい接続の警告は必ず出す）。
  _serialRetryLog = { key: '', at: 0, suppressed: 0 };
  const pending = _pendingCallbacks.splice(0, _pendingCallbacks.length);
  pending.forEach(cb => {
    try { cb.reject ? cb.reject(err) : null; } catch (_) { }
  });
  const queued = _serialQueue.splice(0, _serialQueue.length);
  queued.forEach(item => {
    try { item.reject(err); } catch (_) { }
  });
  _isProcessingQueue = false;
  _queueRunId++;
}

// Arduinoとの実際のシリアル通信は、別プロセス（serial-bridge.js）に完全に
// 分離している。serialport のネイティブアドオンが未接続時などに万一
// クラッシュしても、影響はその子プロセスだけに閉じ込められ、この
// メインサーバー（＝キオスク画面そのもの）は絶対に巻き添えで落ちない。
// 詳細は serial-bridge.js 冒頭のコメントを参照。

function _teardownSerial(oldChild) {
  if (_serialControlFile) {
    try { fs.unlinkSync(_serialControlFile); } catch (_) { }
    _serialControlFile = null;
  }
  return _teardownSerialChild(oldChild);
}

function _teardownSerialChild(oldChild) {
  if (!oldChild) return Promise.resolve();
  try { oldChild.removeAllListeners(); } catch (_) { }
  return new Promise(resolve => {
    let settled = false;
    const finish = () => { if (!settled) { settled = true; resolve(); } };
    const safety = setTimeout(() => { try { oldChild.kill('SIGKILL'); } catch (_) { } finish(); }, 1500);
    try {
      oldChild.once('exit', () => { clearTimeout(safety); finish(); });
      oldChild.kill();
    } catch (_) {
      clearTimeout(safety);
      finish();
    }
  });
}

async function initSerial() {
  if (_reconnecting) {
    slog('DEBUG', 'Arduino再接続は既に進行中のため、今回の呼び出しはスキップします');
    return;
  }
  _reconnecting = true;

  _flushPendingSerialState('Arduino再接続のため接続をリセットしました');

  const oldChild = _serial;
  _serial = null;
  _serialReady = false;
  await _teardownSerial(oldChild);
  await new Promise(r => setTimeout(r, 1200));

  if (_reconnectTimer) { clearTimeout(_reconnectTimer); _reconnectTimer = null; }

  const myGeneration = ++_serialGeneration;
  const isCurrentGeneration = () => myGeneration === _serialGeneration;
  _serialProtocolMode = 'tagged';
  const startupReady = new Promise(resolve => {
    _serialStartupReadyWaiter = { generation: myGeneration, resolve };
  });

  const controlFile = path.join(os.tmpdir(), `device-lending-${process.pid}-${myGeneration}.control`);
  fs.writeFileSync(controlFile, '');
  _serialControlFile = controlFile;

  let child;
  try {
    child = child_process.spawn(
      process.execPath,
      [path.join(__dirname, 'serial-bridge.js'), SERIAL_PORT_ARG || '', String(SERIAL_BAUD), controlFile],
      { stdio: ['ignore', 'ignore', 'pipe'] }
    );
  } catch (e) {
    _settleSerialStartupReady(myGeneration, false);
    _reconnecting = false;
    slog('WARN', `シリアル通信プロセスの起動に失敗しました。Arduino機能は無効です: ${e.message}`);
    return;
  }

  _serial = child;

  child.send = message => {
    try {
      if (!_serialControlFile) return false;
      fs.appendFileSync(_serialControlFile, JSON.stringify(message) + '\n');
      return true;
    } catch (_) {
      return false;
    }
  };

  let stderrBuffer = '';
  child.stderr.on('data', data => {
    stderrBuffer += String(data || '');
    let newline;
    while ((newline = stderrBuffer.indexOf('\n')) >= 0) {
      const line = stderrBuffer.slice(0, newline).trim();
      stderrBuffer = stderrBuffer.slice(newline + 1);
      if (!line) continue;
      if (line.startsWith('@serial-bridge-json:')) {
        try {
          child.emit('message', JSON.parse(line.slice('@serial-bridge-json:'.length)));
        } catch (_) {
          slog('WARN', `serial-bridgeから不正なJSONを受信しました: ${line}`);
        }
        continue;
      }
      slog('WARN', `serial-bridge: ${line}`);
    }
  });

  child.stderr.on('end', () => {
    if (stderrBuffer.trim()) {
      try {
        const line = stderrBuffer.trim();
        if (line.startsWith('@serial-bridge-json:')) {
          child.emit('message', JSON.parse(line.slice('@serial-bridge-json:'.length)));
        } else {
          slog('WARN', `serial-bridge: ${line}`);
        }
      } catch (_) {
        slog('WARN', `serial-bridgeから不正なJSONを受信しました: ${line}`);
      }
    }
  });

  child.on('message', async (msg) => {
    if (!isCurrentGeneration() || !msg || typeof msg !== 'object') return;

    switch (msg.type) {
      case 'unavailable':
        _settleSerialStartupReady(myGeneration, false);
        _reconnecting = false;
        slogThrottled('WARN', 'arduino-module-missing', `serialport モジュールが見つかりません。Arduino機能は無効です: ${msg.message || ''}`, 60 * 60 * 1000);
        slogThrottled('WARN', 'arduino-module-install', `有効化するには: npm install serialport`, 60 * 60 * 1000);
        break;

      case 'not_found':
        _settleSerialStartupReady(myGeneration, false);
        _reconnecting = false;
        slogThrottled('WARN', 'arduino-port-not-found', `Arduinoポートが見つかりません（未接続の可能性）: ${msg.message || ''}`, 5 * 60 * 1000);
        slogThrottled('INFO', 'arduino-dialout-hint', 'シリアルポートがあるのに開けない場合は dialout グループへの登録が必要です: sudo usermod -aG dialout $(whoami)', 60 * 60 * 1000);
        _broadcastSse({ type: 'arduino_status', connected: false });
        _scheduleReconnect(myGeneration);
        break;

      case 'open':
        // 自動検出モードの場合、実際に開いたポート名で表示用の値を更新する
        // (管理画面の「Arduino接続」欄などに実ポート名が出るようにするため)。
        if (msg.path) SERIAL_PORT = msg.path;
        slog('INFO', `シリアルポートを開きました: ${msg.path || SERIAL_PORT}`);
        slog('DEBUG', 'Arduinoの初期化応答を待機中...');
        break;

      case 'error':
        _settleSerialStartupReady(myGeneration, false);
        _serialReady = false;
        slogThrottled('WARN', 'arduino-serial-error', `シリアルポートエラー: ${msg.message || ''}`, 5 * 60 * 1000);
        _flushPendingSerialState('Arduinoでシリアルポートエラーが発生しました: ' + (msg.message || ''));
        _broadcastSse({ type: 'arduino_status', connected: false });
        _scheduleReconnect(myGeneration);
        break;

      case 'close':
        _settleSerialStartupReady(myGeneration, false);
        _serialReady = false;
        slogThrottled('WARN', 'arduino-port-closed', 'シリアルポートが閉じられました。再接続を試みます...', 5 * 60 * 1000);
        _flushPendingSerialState('Arduinoのシリアルポートが閉じられました');
        _broadcastSse({ type: 'arduino_status', connected: false });
        _scheduleReconnect(myGeneration);
        break;

      case 'line':
        _handleSerialLine(String(msg.data ?? ''));
        break;

      case 'write_error': {
        let matchedWriteError = false;
        if (typeof msg.requestId === 'string') {
          const pendingIndex = _pendingCallbacks.findIndex(entry => entry.requestId === msg.requestId);
          if (pendingIndex >= 0) {
            const [entry] = _pendingCallbacks.splice(pendingIndex, 1);
            const error = new Error(`Arduinoへの書き込みに失敗しました: ${msg.message || ''}`);
            error.code = 'ARDUINO_WRITE_ERROR';
            error.uncertain = true;
            entry.reject(error);
            matchedWriteError = true;
          }
        }
        slogThrottled('WARN', 'arduino-write-error', `Arduinoへの書き込みに失敗しました: ${msg.message || ''}`, 5 * 60 * 1000);
        if (matchedWriteError) {
          _serialReady = false;
          _flushPendingSerialState('Arduinoへのシリアル書き込みに失敗しました');
          _broadcastSse({ type: 'arduino_status', connected: false });
          _scheduleReconnect(myGeneration);
        }
        break;
      }
    }
  });

  // 子プロセスが（正常終了・クラッシュ問わず）落ちても、ここで検知して
  // 再接続を試みるだけ。メインプロセスには一切影響しない。
  child.on('exit', (code, signal) => {
    if (!isCurrentGeneration()) return;
    _settleSerialStartupReady(myGeneration, false);
    if (_serialReady || _reconnecting) {
      const reason = signal ? `シグナル ${signal} で終了` : `終了コード ${code}`;
      slogThrottled('WARN', 'arduino-process-exit', `シリアル通信プロセスが終了しました（${reason}）。再接続します...`, 5 * 60 * 1000);
    }
    _serialReady = false;
    _flushPendingSerialState('シリアル通信プロセスが終了しました');
    _broadcastSse({ type: 'arduino_status', connected: false });
    _scheduleReconnect(myGeneration);
  });

  child.on('error', (err) => {
    if (!isCurrentGeneration()) return;
    slogThrottled('WARN', 'arduino-process-error', `シリアル通信プロセスでエラーが発生しました: ${err.message}`, 5 * 60 * 1000);
  });

  _armSerialStartupTimeout(myGeneration);
  const ready = await startupReady;
  if (!ready || !isCurrentGeneration()) return;

  const initialized = await pushDoorUnlockDurationsToArduino({ allowNotReady: true, retries: 0 });
  if (!isCurrentGeneration()) return;
  if (!initialized) {
    _serialReady = false;
    slogThrottled('ERROR', 'arduino-init-failed', 'Arduinoの初期化応答を確認できません。シリアル通信を再初期化します。', 5 * 60 * 1000);
    _broadcastSse({ type: 'arduino_status', connected: false });
    _scheduleReconnect(myGeneration);
    return;
  }

  _serialReady = true;
  _reconnecting = false;
  slog('INFO', 'Arduinoの初期化応答を確認しました。解錠通信を開始します。');
  _broadcastSse({ type: 'arduino_status', connected: true });
  try {
    const status = await getAllDoorStatus();
    if (isCurrentGeneration() && status && status.doors) {
      _updateDoorCache(status.doors);
      slog('DEBUG', '再接続後に扉状態を再取得し、キャッシュを最新化しました');
    }
  } catch (e) {
    slogThrottled('WARN', 'arduino-reconnect-status', `再接続後の扉状態再取得に失敗しました: ${e.message}`, 5 * 60 * 1000);
  }
}

function _scheduleReconnect(fromGeneration) {
  if (fromGeneration !== _serialGeneration) return;
  if (_reconnectTimer) return;
  _reconnecting = false;
  _reconnectTimer = setTimeout(() => {
    _reconnectTimer = null;
    initSerial();
  }, RECONNECT_DELAY_MS);
}

// 応答はチェックサムと要求IDを照合し、応答形式もコマンド種別に一致する場合だけ消費する。
// 判定は lib/serial-protocol.js に分離し、単体テストで固定している。
function _handleSerialLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  if (trimmed.startsWith('[READY]')) {
    _serialProtocolMode = trimmed === '[READY] コマンド待機中...'
      ? 'legacy'
      : 'tagged';
    _settleSerialStartupReady(_serialGeneration, true);
    return;
  }

  let finalMsg = trimmed;
  let isSpontaneous = false;
  let hasValidChecksum = false;
  let responseId = null;
  if (/^\[SENSOR\]/.test(trimmed) || /ロック\d/.test(trimmed) || /GPB\d/.test(trimmed)) {
    finalMsg = trimmed;
    isSpontaneous = true;
  } else {
    const csMatch = trimmed.match(/^(.*):([0-9A-Fa-f])$/);
    if (csMatch) {
      const msg = csMatch[1];
      const checksum = csMatch[2].toUpperCase();
      let sum = 0;
      for (let i = 0; i < msg.length; i++) sum += msg.charCodeAt(i);
      const expected = (sum % 16).toString(16).toUpperCase();
      if (checksum !== expected) {
        slogThrottled('WARN', 'arduino-checksum',
          `Arduino受信チェックサム不一致: "${trimmed}" (期待: ${expected})`, 60 * 1000);
        return;
      }
      hasValidChecksum = true;
      finalMsg = msg.trim();
      const taggedReply = parseTaggedReply(finalMsg);
      if (taggedReply) {
        responseId = taggedReply.requestId;
        finalMsg = taggedReply.message;
      }
    }
  }

  slog('DEBUG', `Arduino受信: "${finalMsg}"`);

  if (finalMsg === 'closed' || finalMsg === 'open' || finalMsg === 'unknown') {
    if (_lastDoorStatus !== finalMsg) {
      slog('DEBUG', `[Door] 全体状態が変化しました: ${finalMsg}`);
      _lastDoorStatus = finalMsg;
    }
  }

  if (/^\[ERROR\]/.test(finalMsg) || /^\[WARN\]/.test(finalMsg)) {
    const level = /^\[ERROR\]/.test(finalMsg) ? 'ERROR' : 'WARN';
    // 同じハードウェア警告（MCP23017未応答など）が数秒おきに繰り返されるため、
    // 5分に1回へ間引く。回復しない限り同じ内容が大量に残らないようにする。
    slogThrottled(level, `arduino-hw:${level}:${finalMsg}`,
      `Arduinoからのハードウェア通知: ${finalMsg}`, 5 * 60 * 1000);
  }

  const m = finalMsg.match(/\[SENSOR\] ロック(\d{1,2}): (open|closed)/);
  if (m) {
    const lockNum = parseInt(m[1], 10);
    const state = m[2];
    const deviceId = ALL_DEVICES[lockNum - 1] || `CB-${String(lockNum).padStart(2, '0')}`;
    if (_doorCache[deviceId] !== state) {
      slog('DEBUG', `[Door] ${deviceId} の状態が変化しました: ${state}`);
      _doorCache[deviceId] = state;
      if (state === 'open') _doorOpenedAt[deviceId] = Date.now();
      _doorHealth.observeDoorState(deviceId, state);
      // 誰がいつ扉を開閉したかを後から追えるように、状態遷移を監査ログへ残す。
      // 解錠指示のない開放は「物理解錠」として記録される。
      _doorEvents.observe(deviceId, state, { openedAt: _doorOpenedAt[deviceId] });
      const msg = JSON.stringify({ type: 'door_change', deviceId, state });
      _sseClients.forEach(c => {
        try { c.write(`data: ${msg}\n\n`); } catch (_) { _sseClients.delete(c); }
      });
    }
  }

  if (hasValidChecksum && !isSpontaneous) {
    const index = responseId !== null
      ? findPendingReplyIndex(_pendingCallbacks, responseId, finalMsg)
      : _serialProtocolMode === 'legacy'
        ? findPendingReplyIndex(_pendingCallbacks, null, finalMsg)
        : -1;
    if (index >= 0) {
      const [cb] = _pendingCallbacks.splice(index, 1);
      cb.resolve(finalMsg);
    } else if (_pendingCallbacks.length > 0) {
      slog('DEBUG', `待機中のコマンドと一致しないArduino応答を無視しました: "${finalMsg}"`);
    }
  }
}

function _rawSerialSendRecv(cmd, timeoutMs, allowNotReady = false) {
  return new Promise((resolve, reject) => {
    if ((!_serialReady && !allowNotReady) || !_serial) {
      return reject(new Error('Arduino未接続'));
    }

    const myGeneration = _serialGeneration;
    const targetSerial = _serial;
    const requestId = crypto.randomBytes(12).toString('hex');

    let timer;
    let settled = false;

    const entry = {
      cmd,
      requestId,
      resolve: line => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (myGeneration !== _serialGeneration) {
          const error = new Error('Arduino再接続により応答を待てませんでした');
          error.code = 'ARDUINO_CONNECTION_CHANGED';
          error.uncertain = true;
          reject(error);
          return;
        }
        resolve(line);
      },
      reject: err => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    };

    timer = setTimeout(() => {
      if (settled) return;
      const idx = _pendingCallbacks.indexOf(entry);
      if (idx >= 0) _pendingCallbacks.splice(idx, 1);
      const error = new Error('Arduinoの応答タイムアウト');
      error.code = 'ARDUINO_REPLY_TIMEOUT';
      error.uncertain = true;
      entry.reject(error);
    }, timeoutMs);

    _pendingCallbacks.push(entry);

    const finalCmd = _serialProtocolMode === 'legacy'
      ? encodeLegacyCommand(cmd)
      : encodeCommand(cmd, requestId);

    // targetSerial は子プロセス（serial-bridge.js）。実際の書き込みは
    // IPC 経由で行う（ネイティブserialportの呼び出しは全て子プロセス側）。
    try {
      targetSerial.send({ type: 'write', data: finalCmd });
    } catch (err) {
      const idx = _pendingCallbacks.indexOf(entry);
      if (idx >= 0) _pendingCallbacks.splice(idx, 1);
      entry.reject(err);
    }
  });
}

async function _processSerialQueue() {
  if (_isProcessingQueue || _serialQueue.length === 0) return;
  _isProcessingQueue = true;
  const myRunId = ++_queueRunId;

  while (_serialQueue.length > 0) {
    if (myRunId !== _queueRunId) return;

    const { cmd, timeoutMs, retries, allowNotReady, resolve, reject } = _serialQueue.shift();
    let attempt = 0;
    let success = false;
    let lastErr = null;

    while (attempt <= retries && !success) {
      try {
        const reply = await _rawSerialSendRecv(cmd, timeoutMs, allowNotReady);
        resolve(reply);
        success = true;
      } catch (e) {
        lastErr = e;
        if (!_serialReady && !allowNotReady) break;
        attempt++;
        if (attempt <= retries) {
          _logSerialRetry(cmd, attempt, retries, e);
          await new Promise(r => setTimeout(r, 200));
        }
      }
    }

    if (myRunId !== _queueRunId) return;
    if (!success) reject(lastErr);
  }

  _isProcessingQueue = false;
}

function serialSendRecv(cmd, timeoutMs = 2000, retries = 2, { allowNotReady = false } = {}) {
  return new Promise((resolve, reject) => {
    const entry = { cmd, timeoutMs, retries, allowNotReady, resolve, reject };
    if (/^o\d+$/.test(cmd)) {
      const firstNonUnlock = _serialQueue.findIndex(queued => !/^o\d+$/.test(queued.cmd));
      if (firstNonUnlock === -1) _serialQueue.push(entry);
      else _serialQueue.splice(firstNonUnlock, 0, entry);
    } else {
      _serialQueue.push(entry);
    }
    _processSerialQueue();
  });
}

async function getAllDoorStatus() {
  // 状態は定期ポーリングで再取得できるため、失敗時は再試行して解錠を塞がない。
  const line = await serialSendRecv('d', 2000, 0);
  try {
    const parsed = JSON.parse(line);
    if (parsed && parsed.doors) return parsed;
    throw new Error('doorsキーがありません');
  } catch (e) {
    throw new Error(`全扉状態のパース失敗: ${line}`);
  }
}

async function refreshDoorStatusCache() {
  if (_directDoorStatusRefreshPromise) return _directDoorStatusRefreshPromise;
  const now = Date.now();
  if (now - _lastDirectDoorStatusRefreshAt < 500) return null;
  _lastDirectDoorStatusRefreshAt = now;

  const refreshPromise = getAllDoorStatus().then(status => {
    if (!status || !status.doors) throw new Error('扉状態を取得できませんでした');
    _updateDoorCache(status.doors);
    return status;
  });
  _directDoorStatusRefreshPromise = refreshPromise;
  try {
    return await refreshPromise;
  } finally {
    if (_directDoorStatusRefreshPromise === refreshPromise) {
      _directDoorStatusRefreshPromise = null;
    }
  }
}

function execFFmpeg(args) {
  return new Promise((resolve, reject) => {
    // nice -n 15 で他プロセス(Cinnamon等)への影響を抑えながら ffmpeg を実行する。
    const proc = child_process.spawn('nice', ['-n', '15', 'ffmpeg', ...args]);
    const taskId = `ffmpeg_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
    _activeFFmpegTasks.add(taskId);

    let out = '', err = '';
    if (proc.stdout) proc.stdout.on('data', d => out += d.toString());
    if (proc.stderr) proc.stderr.on('data', d => err += d.toString());
    proc.on('close', code => {
      _activeFFmpegTasks.delete(taskId);
      if (code === 0) resolve({ out, err });
      else reject(new Error(`ffmpeg exited ${code}: ${err.split('\n').slice(-6).join('\n')}`));
    });
    proc.on('error', e => reject(e));
  });
}

async function _collectRecordingFoldersIn(root) {
  const results = [];
  async function walk(dir, depth) {
    if (depth > 5) return;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (e) {
      if (e.code === 'ENOENT') return;
      throw e;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const fp = path.join(dir, ent.name);
      let inner;
      try {
        inner = await fsp.readdir(fp);
      } catch (e) {
        if (e.code === 'ENOENT') continue;
        throw e;
      }
      let sessionId = null;
      for (const f of inner) {
        let m = f.match(/^rec_(.+?)_cam\.(webm|mp4)$/);
        if (m) { sessionId = m[1]; break; }
        m = f.match(/^rec_(.+)\.json$/);
        if (m) { sessionId = m[1]; break; }
      }
      if (sessionId) {
        let mtime;
        try {
          const stats = await Promise.all(inner.map(f => fsp.stat(path.join(fp, f))));
          mtime = Math.max(...stats.map(s => s.mtime.getTime()));
        } catch (e) {
          if (e.code === 'ENOENT') continue;
          throw e;
        }
        results.push({ sessionId, folder: fp, mtime });
      } else {
        await walk(fp, depth + 1);
      }
    }
  }
  await walk(root, 0);
  return results;
}

async function _readRecordingFolderFiles(folder) {
  try {
    return await fsp.readdir(folder);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

async function _readRecordingMetadata(metadataPath) {
  let contents;
  try {
    contents = await fsp.readFile(metadataPath, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw e;
  }
  try {
    const metadata = JSON.parse(contents);
    return metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {};
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    slog('WARN', `録画メタデータを解析できません: ${metadataPath}`);
    return {};
  }
}

async function _listAllRecordingFolders() {
  const results = [];
  // テスト録画は一時領域だけを一覧し、本番録画と混在させない。
  const roots = isTestModeEnabled() ? [TEST_MODE_RECORDINGS_DIR] : [REC_DIR];
  if (!isTestModeEnabled() && _usingSdCard && INTERNAL_REC_DIR !== REC_DIR) roots.push(INTERNAL_REC_DIR);
  for (const root of roots) {
    const found = await _collectRecordingFoldersIn(root);
    results.push(...found);
  }

  // 同じセッションIDは新しい方を優先して重複を除去する
  const byId = new Map();
  for (const r of results) {
    const prev = byId.get(r.sessionId);
    if (!prev || r.mtime > prev.mtime) byId.set(r.sessionId, r);
  }
  return Array.from(byId.values());
}

async function _dirSize(dir) {
  let total = 0;
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (e) {
    if (e.code === 'ENOENT') return 0;
    throw e;
  }
  for (const ent of entries) {
    const fp = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      total += await _dirSize(fp);
    } else {
      try {
        total += (await fsp.stat(fp)).size;
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
    }
  }
  return total;
}

// 直近この間更新されたファイルは「書き込み・変換中」とみなして移行を後回しにする
const MIGRATE_FRESH_MS = 60 * 1000;
let _migrating = new Set(); // 移行処理の二重実行防止(複数の非同期イベント対応)

// 移行処理の現在の進捗。管理画面(録画データタブ)が /recordings/migration-status
// 経由で2秒ごとにポーリングして、進行中の作業内容・件数・失敗を表示する。
let _migrateStats = {
  running: false,
  phase: '',          // 'prep' | 'recordings' | 'backups'
  phaseLabel: '',
  current: '',        // 現在処理中の項目名（録画フォルダのセッションID / バックアップファイル名）
  currentKind: '',    // 'recording' | 'backup'
  done: 0,
  total: 0,
  skipped: 0,
  failed: 0,
  summary: '',
  startedAt: 0,
  finishedAt: 0
};

const MIGRATE_PHASE_LABELS = {
  prep: '移行対象を調べています',
  recordings: '録画ファイルを移行中',
  backups: 'バックアップファイルを移行中'
};
const RECORDING_COPY_CACHE_MS = 5000;
const _recordingCopyCache = new Map();

async function _listStableBackupFiles(dir, nameRe) {
  const out = [];
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (e) {
    if (e.code === 'ENOENT') return out;
    throw e;
  }
  for (const ent of entries) {
    if (!ent.isFile() || !nameRe.test(ent.name)) continue;
    try {
      const st = await fsp.stat(path.join(dir, ent.name));
      // 移行後に保持日数(保持件数)ベースの自動削除が正しく働くよう、
      // 元の atime/mtime も保存する
      out.push({ name: ent.name, src: path.join(dir, ent.name), size: st.size, mtimeMs: st.mtimeMs, atime: st.atime, mtime: st.mtime });
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
  return out;
}

async function _hasCompleteRecordingCopy(folder) {
  const destination = path.join(REC_DIR, path.relative(INTERNAL_REC_DIR, folder.folder));
  if (!fs.existsSync(destination)) return false;
  const cached = _recordingCopyCache.get(folder.folder);
  if (cached && cached.expiresAt > Date.now()) return cached.result;
  const result = Promise.all([
    _dirSize(folder.folder),
    _dirSize(destination)
  ]).then(([sourceSize, destinationSize]) => sourceSize === destinationSize, () => false);
  if (!_recordingCopyCache.has(folder.folder) && _recordingCopyCache.size >= 500) {
    const oldestPath = _recordingCopyCache.keys().next().value;
    if (oldestPath !== undefined) _recordingCopyCache.delete(oldestPath);
  }
  _recordingCopyCache.set(folder.folder, {
    expiresAt: Date.now() + RECORDING_COPY_CACHE_MS,
    result
  });
  return result;
}

async function _hasCompleteBackupCopy(file, isSettings) {
  const destination = path.join(
    isSettings ? getSettingsBackupDir() : getBackupDir(),
    file.name
  );
  try {
    const stat = await fsp.stat(destination);
    return stat.size === file.size;
  } catch (e) {
    return false;
  }
}

async function _getInternalMigrationCandidates({ includeFresh = false, now = Date.now() } = {}) {
  const [allFolders, allDbBackups, allSettingsBackups] = await Promise.all([
    _collectRecordingFoldersIn(INTERNAL_REC_DIR),
    _listStableBackupFiles(INTERNAL_BACKUPS_DIR, BACKUP_NAME_RE),
    _listStableBackupFiles(INTERNAL_SETTINGS_BACKUPS_DIR, SETTINGS_BACKUP_NAME_RE)
  ]);
  const cutoff = now - MIGRATE_FRESH_MS;
  const recordings = [];
  const dbBackups = [];
  const settingsBackups = [];

  for (const folder of allFolders) {
    if (!includeFresh && folder.mtime > cutoff) continue;
    if (!await _hasCompleteRecordingCopy(folder)) recordings.push(folder);
  }
  for (const file of allDbBackups) {
    if (!includeFresh && file.mtimeMs > cutoff) continue;
    if (!await _hasCompleteBackupCopy(file, false)) dbBackups.push(file);
  }
  for (const file of allSettingsBackups) {
    if (!includeFresh && file.mtimeMs > cutoff) continue;
    if (!await _hasCompleteBackupCopy(file, true)) settingsBackups.push(file);
  }
  return { recordings, dbBackups, settingsBackups };
}

// フォルダを再帰コピーする。fs.cp がある環境はタイムスタンプ毎に維持したまま。
// 古いNodeでは手動再帰にフォールバックする。
async function _copyTree(src, dest) {
  if (typeof fsp.cp === 'function') {
    await fsp.cp(src, dest, { recursive: true, preserveTimestamps: true });
    return;
  }
  await fsp.mkdir(dest, { recursive: true });
  const entries = await fsp.readdir(src, { withFileTypes: true });
  for (const ent of entries) {
    const s = path.join(src, ent.name);
    const d = path.join(dest, ent.name);
    if (ent.isDirectory()) {
      await _copyTree(s, d);
    } else {
      await fsp.copyFile(s, d);
      const st = await fsp.stat(s);
      await fsp.utimes(d, st.atime, st.mtime);
    }
  }
}

// 外部USB/SDが無い間に内部ストレージへ退避されたデータ（録画・DBバックアップ・
// 設定バックアップ）を、外部ストレージへ移行する。
// ・移行失敗したものは内部に残し（消さず）、次の監視タイミングで再試行する。
// ・コピー先に同名のデータがある場合はスキップ（既に外部にある）。
// ・書き込み・変換中（直近更新）のものは安全のため移行しない。
async function _migrateInternalToExternal() {
  if (_migrating.has('running')) return;
  if (!EXTERNAL_ROOT || REC_DIR !== path.join(EXTERNAL_ROOT, 'recordings')) return;
  _migrating.add('running');
  const now = Date.now();
  const movedDirs = [], movedFiles = [], failed = [];
  const skipNote = [];
  let migrationError = null;
  const removePartial = async (target, recursive) => {
    try {
      if (recursive) await fsp.rm(target, { recursive: true, force: true });
      else await fsp.unlink(target);
    } catch (e) {
      if (e.code !== 'ENOENT') {
        slog('WARN', `[Migrate] 不完全なコピーを削除できません: ${target} - ${e.message}`);
      }
    }
  };

  // A previous migration may have exited abnormally before updating its status.
  // The in-process guard above ensures this is not an active migration.
  if (_migrateStats.running) {
    slog('WARN', '[Migrate] Stale running status found; resetting before retry');
    _migrateStats.running = false;
    _migrateStats.finishedAt = 0;
    _migrateStats.current = '';
    _migrateStats.total = 0;
  }

  try {
    // Do not start a transfer cycle for fresh files or files already copied intact.
    const { recordings: folders, dbBackups, settingsBackups } =
      await _getInternalMigrationCandidates({ now });
    const total = folders.length + dbBackups.length + settingsBackups.length;
    if (total === 0) return;

    // --- ここでようやく進捗表示を開始する（対象が実際にある場合のみ） ---
    _migrateStats.running = true;
    _migrateStats.startedAt = now;
    _migrateStats.finishedAt = 0;
    _migrateStats.phase = 'prep';
    _migrateStats.phaseLabel = MIGRATE_PHASE_LABELS.prep;
    _migrateStats.current = '';
    _migrateStats.currentKind = '';
    _migrateStats.done = 0;
    _migrateStats.skipped = 0;
    _migrateStats.failed = 0;
    _migrateStats.summary = '';
    _migrateStats.total = total;

    const markStep = (kind, current) => {
      _migrateStats.currentKind = kind;
      _migrateStats.current = current;
      _migrateStats.done++;
    };

    // 1) 録画フォルダ
    if (folders.length) {
      _migrateStats.phase = 'recordings';
      _migrateStats.phaseLabel = MIGRATE_PHASE_LABELS.recordings;
    }
    for (const f of folders) {
      if (f.mtime > now - MIGRATE_FRESH_MS) {
        _migrateStats.skipped++;
        markStep('recording', f.sessionId);
        skipNote.push(`${f.sessionId}（書き込み中）`);
        continue;
      }
      const destFolder = path.join(REC_DIR, path.relative(INTERNAL_REC_DIR, f.folder));
      if (fs.existsSync(destFolder)) {
        // バグ修正: 以前は「既に外部にある」として無条件にスキップしていたため、
        // 途中中断した不完全なコピーが残っていると、以後ずっと検出漏れのまま
        // 内部側データだけが残り続けていた。ディレクトリサイズを照合して
        // 不完全なら削除し、移行し直す。
        let dstSize, srcSize;
        try {
          dstSize = await _dirSize(destFolder);
          srcSize = await _dirSize(f.folder);
        } catch (e) {
          _migrateStats.failed++;
          failed.push(`${f.sessionId}（サイズ確認失敗: ${e.message}）`);
          markStep('recording', f.sessionId);
          continue;
        }
        if (dstSize === srcSize) {
          _migrateStats.skipped++;
          markStep('recording', f.sessionId);
          skipNote.push(`${f.sessionId}（既に外部にある）`);
          continue;
        }
        await removePartial(destFolder, true);
        slog('WARN', `[Migrate] 不完全な録画コピーを検出して移行し直します: ${f.sessionId}`);
      }
      try {
        await fsp.mkdir(path.dirname(destFolder), { recursive: true });
        await _copyTree(f.folder, destFolder);
        const srcSize = await _dirSize(f.folder);
        const dstSize = await _dirSize(destFolder);
        if (srcSize === dstSize) {
          await fsp.rm(f.folder, { recursive: true, force: true });
          movedDirs.push(f.sessionId);
        } else {
          await removePartial(destFolder, true);
          _migrateStats.failed++;
          failed.push(`${f.sessionId}（サイズ不一致）`);
        }
      } catch (e) {
        await removePartial(destFolder, true);
        _migrateStats.failed++;
        failed.push(`${f.sessionId}（${e.message}）`);
      }
      markStep('recording', f.sessionId);
    }

    // 2) DBバックアップ
    if (dbBackups.length) {
      _migrateStats.phase = 'backups';
      _migrateStats.phaseLabel = MIGRATE_PHASE_LABELS.backups;
    }
    const moveBackupFile = async (file, isSettings) => {
      if (file.mtimeMs > now - MIGRATE_FRESH_MS) {
        _migrateStats.skipped++;
        markStep('backup', file.name);
        skipNote.push(`${file.name}（書き込み中）`);
        return;
      }
      // バグ修正: 引数 isSettings を無視して常に getBackupDir() へ移していたため、
      // 設定(JSON)バックアップが DB バックアップと同じディレクトリへ混ざって
      // 移っていた。設定バックアップは設定バックアップ用の保存先へ移す。
      const dest = path.join(isSettings ? getSettingsBackupDir() : getBackupDir(), file.name);
      if (fs.existsSync(dest)) {
        // バグ修正: 以前は「既に外部にある」として必ずスキップしていたため、
        // 途中で中断された不完全なコピーが残っていると、以後ずっと検出漏れの
        // まま内部側のデータが移行されないまま残っていた。送り先のファイルサイズを
        // 照合し、不完全なら削除して作り直す。
        const partial = await fsp.stat(dest).then(s => s.size !== file.size).catch(() => true);
        if (!partial) {
          _migrateStats.skipped++;
          markStep('backup', file.name);
          skipNote.push(`${file.name}（既に外部にある）`);
          return;
        }
        await removePartial(dest, false);
        slog('WARN', `[Migrate] 不完全なバックアップコピーを検出して移行し直します: ${file.name}`);
      }
      try {
        await fsp.mkdir(path.dirname(dest), { recursive: true });
        await fsp.copyFile(file.src, dest);
        await fsp.utimes(dest, file.atime, file.mtime);
        const dstSt = await fsp.stat(dest);
        if (dstSt.size === file.size) {
          await fsp.unlink(file.src);
          movedFiles.push(file.name);
        } else {
          await removePartial(dest, false);
          _migrateStats.failed++;
          failed.push(`${file.name}（サイズ不一致）`);
        }
      } catch (e) {
        await removePartial(dest, false);
        _migrateStats.failed++;
        failed.push(`${file.name}（${e.message}）`);
      }
      markStep('backup', file.name);
    };
    for (const file of dbBackups) await moveBackupFile(file, false);
    for (const file of settingsBackups) await moveBackupFile(file, true);
  } catch (e) {
    migrationError = e;
    if (_migrateStats.running) {
      failed.push(`処理中にエラー: ${e.message}`);
      _migrateStats.failed++;
      slog('ERROR', `[Migrate] 移行処理を完了できませんでした: ${e.message}`);
    } else {
      slog('WARN', `[Migrate] 移行対象の確認に失敗しました: ${e.message}`);
    }
  } finally {
    _migrating.delete('running');
    if (_migrateStats.running) {
      const totalMoved = movedDirs.length + movedFiles.length;
      _migrateStats.running = false;
      _migrateStats.finishedAt = Date.now();
      _migrateStats.current = '';
      _migrateStats.summary = migrationError
        ? `移行を中断しました（失敗 ${failed.length}件: ${failed.join(', ')}）`
        : `録画 ${movedDirs.length}件 / バックアップ ${movedFiles.length}件を移行しました` +
          (_migrateStats.skipped ? `（スキップ ${_migrateStats.skipped}件）` : '') +
          (failed.length ? `（失敗 ${failed.length}件: ${failed.join(', ')}）` : '');
      if (totalMoved > 0 || failed.length > 0) {
        slog('INFO',
          `[Migrate] 外部ストレージへ移行しました: 録画 ${movedDirs.length}件 / バックアップ ${movedFiles.length}件` +
          (failed.length ? `（失敗 ${failed.length}件は内部に保持します: ${failed.join(', ')}）` : '')
        );
      }
    }
  }
}

// 管理画面（録画データ / バックアップ タブ）に「内部ストレージに残っていて
// まだ外部USB/SDへ移行できていない件数」を見せるための集計。
// _migrateInternalToExternal() 本体とは別に、読み取り専用で数えるだけの
// 軽量関数として分離する(バックグラウンドの30秒監視とは独立に、画面を
// 開いた時点の最新値をいつでも取得できるようにするため)。
async function _countPendingInternalMigration() {
  const zero = { recordings: 0, dbBackups: 0, settingsBackups: 0, total: 0 };
  // 外部ストレージを使っていない(内部が正の保存先の)ときは「移行待ち」という
  // 概念自体が存在しないため、常に0件を返す。
  if (!EXTERNAL_ROOT) return zero;

  try {
    const pending = await _getInternalMigrationCandidates({ includeFresh: true });
    const recordings = pending.recordings.length;
    const total = recordings + pending.dbBackups.length + pending.settingsBackups.length;
    return {
      recordings,
      dbBackups: pending.dbBackups.length,
      settingsBackups: pending.settingsBackups.length,
      total
    };
  } catch (e) {
    slog('WARN', `[Migrate] 移行待ち件数の集計に失敗しました: ${e.message}`);
    return zero;
  }
}

async function _pruneOldRecordingsByRetention() {
  if (isTestModeEnabled()) return;
  try {
    const settings = getCurrentSettings();
    // 管理画面の「録画の自動削除（日数超過分）」トグルと連動させる。
    // 無効にしているのに日数だけで削除が走るのを防ぐ。
    if (settings && settings.recordingRetentionEnabled === false) return;
    const days = settings && settings.recordingRetentionDays;
    if (!days || days <= 0) return;

    const folders = await _listAllRecordingFolders();
    const threshold = Date.now() - days * 86400000;
    let deletedCount = 0;
    for (const f of folders) {
      if (f.mtime && f.mtime < threshold) {
        try {
          await fsp.rm(f.folder, { recursive: true, force: true });
          deletedCount++;
          slog('DEBUG', `[Prune/日数] 古い録画を削除: ${f.sessionId} (${days}日超)`);
        } catch (e) {
          slog('WARN', `[Prune/日数] 削除失敗: ${f.sessionId} - ${e.message}`);
        }
      }
    }
    if (deletedCount > 0) {
      slog('INFO', `[Prune/日数] ${days}日以上前の録画 ${deletedCount} 件を削除しました`);
      analyticsLog.record('recording_pruned', { reason: 'retention', count: deletedCount });
    }
  } catch (e) {
    slog('ERROR', `[Prune/日数] 削除エラー: ${e.message}`);
  }
}

const CAPACITY_MIN_FREE_BYTES = 500 * 1024 * 1024;
const CAPACITY_TARGET_FREE_BYTES = 1.5 * 1024 * 1024 * 1024;

async function _getFreeDiskBytes() {
  try {
    if (fs.promises.statfs) {
      const s = await fs.promises.statfs(REC_DIR);
      return s.bavail * s.bsize;
    }
  } catch (e) {
    slog('WARN', `空き容量を確認できません: ${e.message || e}`);
  }
  return null;
}

async function _pruneByCapacity() {
  if (isTestModeEnabled()) return;
  try {
    const free = await _getFreeDiskBytes();
    if (free === null) return;
    if (free >= CAPACITY_MIN_FREE_BYTES) return;

    slog('WARN', `[Prune/容量] 空き容量が少なくなっています (${(free / 1024 / 1024).toFixed(0)}MB)。古い録画から削除します。`);

    const folders = await _listAllRecordingFolders();
    folders.sort((a, b) => a.mtime - b.mtime);

    let freed = 0;
    let deletedCount = 0;
    for (const f of folders) {
      const currentFree = free + freed;
      if (currentFree >= CAPACITY_TARGET_FREE_BYTES) break;
      const size = await _dirSize(f.folder);
      try {
        await fsp.rm(f.folder, { recursive: true, force: true });
        freed += size;
        deletedCount++;
        slog('DEBUG', `[Prune/容量] 容量確保のため削除: ${f.sessionId} (${(size / 1024 / 1024).toFixed(1)}MB)`);
      } catch (e) {
        slog('WARN', `[Prune/容量] 削除失敗: ${f.sessionId} - ${e.message}`);
      }
    }
    if (deletedCount > 0) {
      slog('INFO', `[Prune/容量] 容量不足のため古い録画 ${deletedCount} 件を削除しました（解放: ${(freed / 1024 / 1024).toFixed(0)}MB）`);
      analyticsLog.record('recording_pruned', { reason: 'capacity', count: deletedCount });
    } else {
      slog('WARN', '[Prune/容量] 空き容量が少ないですが、削除できる録画がありませんでした');
    }
  } catch (e) {
    slog('ERROR', `[Prune/容量] 削除エラー: ${e.message}`);
  }
}

// meta.json が無い（ファイナライズされていない）フォルダのうち、
// この時間以上更新がないものだけを孤立録画として削除する。
// 進行中の録画はチャンク追記でファイル更新時刻が新しいため誤削除されない。
const ORPHAN_MIN_AGE_MS = 10 * 60 * 1000;

async function _pruneOrphanRecordings() {
  if (isTestModeEnabled()) return;
  try {
    const folders = await _listAllRecordingFolders();
    const now = Date.now();
    let orphanCount = 0;
    for (const f of folders) {
      let files;
      try {
        files = await fsp.readdir(f.folder);
      } catch (e) {
        if (e.code !== 'ENOENT') {
          slog('WARN', `[Orphan] フォルダーの確認に失敗しました: ${f.sessionId} - ${e.message}`);
        }
        continue;
      }
      const hasMeta = files.some(name => /^rec_.+\.json$/.test(name));
      if (!hasMeta) {
        try {
          // フォルダ内で最も新しいファイル更新時刻を確認する
          // （フォルダ自体の mtime はチャンク追記では更新されないため）
          let newest = 0;
          let inspectionFailed = false;
          for (const name of files) {
            try {
              const st = await fsp.stat(path.join(f.folder, name));
              if (st.mtimeMs > newest) newest = st.mtimeMs;
            } catch (e) {
              if (e.code !== 'ENOENT') {
                slog('WARN', `[Orphan] ファイルの確認に失敗したため削除を保留します: ${f.sessionId}/${name} - ${e.message}`);
                inspectionFailed = true;
                break;
              }
            }
          }
          if (inspectionFailed) continue;
          if (newest && now - newest < ORPHAN_MIN_AGE_MS) continue;
          await fsp.rm(f.folder, { recursive: true, force: true });
          slog('DEBUG', `[Orphan] 孤立録画フォルダを削除: ${f.sessionId}`);
          orphanCount++;
        } catch (e) {
          slog('WARN', `[Orphan] 削除失敗: ${f.sessionId} - ${e.message}`);
        }
      }
    }
    if (orphanCount > 0) {
      slog('DEBUG', `[Orphan] 孤立録画 ${orphanCount} 件を削除しました`);
      analyticsLog.record('recording_pruned', { reason: 'orphan', count: orphanCount });
    }
    else slog('DEBUG', '[Orphan] 孤立録画なし');
  } catch (e) {
    slog('ERROR', `[Orphan] クリーンアップエラー: ${e.message}`);
  }
}

async function remuxAndConvert(sessionId, folderOverride) {
  if (!FFMPEG_AVAILABLE) {
    slog('DEBUG', `ffmpeg が利用できないため、動画の変換をスキップします (${sessionId})`);
    return;
  }
  try {
    const folder = folderOverride || await findRecordingFolder(sessionId) || REC_DIR;
    const srcMp4 = path.join(folder, `rec_${sessionId}_cam.mp4`);
    if (fs.existsSync(srcMp4)) {
      slog('DEBUG', `MP4録画済みのため変換をスキップ: ${path.basename(srcMp4)}`);
      return;
    }
    const src = path.join(folder, `rec_${sessionId}_cam.webm`);
    if (!fs.existsSync(src)) return;
    const tmp = src + '.fixed.webm';
    try {
      slog('DEBUG', `動画の修復を開始: ${path.basename(src)}`);
      await execFFmpeg(['-y', '-i', src, '-c', 'copy', tmp]);
      await fsp.rename(tmp, src);
      slog('DEBUG', `動画の修復が完了: ${path.basename(src)}`);
    } catch (e) {
      slog('WARN', `動画の修復に失敗 (${path.basename(src)}): ${e.message}`);
      try {
        if (fs.existsSync(tmp)) await fsp.unlink(tmp);
      } catch (cleanupError) {
        if (cleanupError.code !== 'ENOENT') {
          slog('WARN', `修復一時ファイルを削除できません (${path.basename(tmp)}): ${cleanupError.message}`);
        }
      }
    }
    const outMp4 = path.join(folder, `rec_${sessionId}_cam.mp4`);
    try {
      slog('DEBUG', `MP4変換を開始: ${path.basename(outMp4)}`);
      await execFFmpeg(['-y', '-i', src, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28',
        '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', outMp4]);
      slog('DEBUG', `MP4変換が完了: ${path.basename(outMp4)}`);
      try {
        await fsp.unlink(src);
        slog('DEBUG', `変換元webmを削除しました: ${path.basename(src)}`);
      } catch (e) {
        slog('WARN', `変換元webmの削除に失敗: ${e.message}`);
      }
    } catch (e) {
      slog('WARN', `MP4変換に失敗 (${path.basename(src)}): ${e.message}`);
      try {
        if (fs.existsSync(outMp4)) await fsp.unlink(outMp4);
      } catch (cleanupError) {
        if (cleanupError.code !== 'ENOENT') {
          slog('WARN', `不完全なMP4を削除できません (${path.basename(outMp4)}): ${cleanupError.message}`);
        }
      }
    }
  } catch (e) {
    slog('ERROR', `動画処理中にエラーが発生しました (${sessionId}): ${e.message}`);
  }
}

function verifySession(req, queryToken) {
  const auth = req.headers['authorization'] || '';
  // RFC 6750: Authorization スキーム名は大文字小文字不問（case-insensitive）。
  // replace('Bearer ', '') は先頭一致でないため 'XBearer token' のような
  // 不正なヘッダ値でも誤ってトークンを抽出してしまう可能性がある。
  // startsWith + slice で先頭の 'Bearer '（大文字小文字問わず）のみを除去する。
  const headerToken = /^bearer /i.test(auth) ? auth.slice(7) : '';
  const token = headerToken || queryToken || '';
  if (!token || !_adminSessions.has(token)) return false;

  const session = _adminSessions.get(token);
  if (session.expires < new Date()) {
    _adminSessions.delete(token);
    return false;
  }

  if (ADMIN_PASSWORD_IS_INITIAL) {
    const pathname = new URL(req.url || '/', `http://localhost:${PORT}`).pathname;
    if (pathname !== '/api/security-status' && pathname !== '/api/change-admin-password') {
      return false;
    }
  }

  session.expires = new Date(Date.now() + SESSION_TTL);
  return true;
}

// 管理者パスワードが未設定（または旧既定値 735657）の場合は、既知の
// パスワードでログインさせず、管理画面の初回設定で必ず設定させる。
// 起動時に値を自動生成したり、標準出力へ出したりはしない
// (systemd 運用では logs/systemd.log に残ってしまうため)。
if (ADMIN_PASSWORD_IS_INITIAL) {
  slog('WARN', '管理者パスワードが未設定です。管理画面の初回設定で設定してください');
}

let _restoreInProgress = false;
let _activeMutationRequests = 0;
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const method = req.method.toUpperCase();
  const isRestoreRequest = method === 'POST' && url.pathname === '/backups/restore';

  setCors(res, url.pathname);

  if (method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  // CSP Report-Only diagnostics are deliberately unauthenticated because the
  // browser sends them before any admin session exists. logCspReport removes
  // control characters and URL query strings before writing a rate-limited log.
  if (method === 'POST' && url.pathname === '/api/csp-report') {
    try {
      // CSP レポートはブラウザが自動送信する小さな JSON だけなので、
      // 未認証で受け付ける以上 64KB に制限する（メモリ・CPU の枯渇対策）。
      const parsed = JSON.parse(await readBody(req, { limit: SMALL_JSON_BODY_LIMIT }));
      logCspReport(parsed['csp-report']);
    } catch (_) {
      // CSP reports are optional diagnostics; malformed reports are ignored.
    }
    res.writeHead(204);
    res.end();
    return;
  }

  if (_restoreInProgress && isRestoreRequest) {
    return json(res, 409, { ok: false, error: '別のデータベース復元が進行中です' });
  }
  if (_restoreInProgress) {
    return json(res, 503, { ok: false, error: 'データベースを復元中です。サーバーの再起動後に再接続してください。' });
  }

  const isMutationRequest = method !== 'GET' && method !== 'HEAD';
  if (isMutationRequest) {
    _activeMutationRequests++;
    let completed = false;
    const markCompleted = () => {
      if (completed) return;
      completed = true;
      _activeMutationRequests--;
    };
    res.once('finish', markCompleted);
    res.once('close', markCompleted);
  }

  slog('DEBUG', `${method} ${url.pathname}`);

  // CSRF 対策。書き込み系のリクエストが別オリジンのページから飛んでいたら
  // ここで拒否する。Sec-Fetch-Site は JavaScript から偽装できないヘッダー
  // なので、iFrame や img タグで副作用だけを起こす手口も防げる。
  // 同一オリジンのキオスク操作は same-origin になり、curl などの
  // 外部ツールはヘッダーを持たないため、従来どおり通る。
  const _secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (method !== 'GET' && method !== 'HEAD' && _secFetchSite === 'cross-site') {
    slog('WARN', `別オリジンからの書き込み要求を拒否: ${method} ${url.pathname}`);
    return json(res, 403, { ok: false, error: 'このリクエストは受け付けられません' });
  }

  try {
    const requestTimeout = url.pathname === '/api/sync-now'
      ? SYNC_REQUEST_TIMEOUT_MS
      : url.pathname === '/api/gas'
        ? GAS_PROXY_TIMEOUT_MS + 5000
        : REQUEST_TIMEOUT_MS;
    // タイムアウト時は 408 を返して接続を閉じる。以降の処理が応答済みの
    // リクエストへ json() で返そうとしても、json() 側が writableEnded を
    // 確認して安全に無視するため、二重応答にはならない。
    req.setTimeout(requestTimeout, () => {
      if (res.writableEnded || res.destroyed) return;
      if (res.headersSent) return res.destroy();
      res.writeHead(408);
      res.end('Request Timeout');
    });

    if (method === 'GET' && url.pathname === '/api/setup-status') {
      // 初回設定が必要かどうかだけを返す（桁数などの手掛かりは返さない）。
      return json(res, 200, { ok: true, setupRequired: ADMIN_PASSWORD_IS_INITIAL });
    }

    if (method === 'POST' && url.pathname === '/api/setup-admin-password') {
      if (!ADMIN_PASSWORD_IS_INITIAL) {
        return json(res, 409, {
          ok: false,
          code: 'ALREADY_CONFIGURED',
          error: '管理者パスワードは設定済みです。ログインしてください。'
        });
      }

      const body = await readBody(req, { limit: SMALL_JSON_BODY_LIMIT });
      let parsedBody;
      try {
        parsedBody = JSON.parse(body);
      } catch (e) {
        return json(res, 400, {
          ok: false,
          error: 'リクエスト形式が不正です。入力内容を確認してください。',
          code: 'INVALID_JSON'
        });
      }

      const newPassword = parsedBody && parsedBody.newPassword;
      if (typeof newPassword !== 'string' || !newPassword) {
        return json(res, 400, {
          ok: false,
          error: '新しいパスワードを入力してください。',
          code: 'PASSWORD_REQUIRED',
          field: 'newPassword'
        });
      }
      if (typeof parsedBody.confirmPassword !== 'string' || !parsedBody.confirmPassword) {
        return json(res, 400, {
          ok: false,
          error: '確認用パスワードを入力してください。',
          code: 'PASSWORD_REQUIRED',
          field: 'confirmPassword'
        });
      }
      const confirmationError = validatePasswordConfirmation(newPassword, parsedBody);
      if (confirmationError) return json(res, confirmationError.status, confirmationError.body);

      if (newPassword.length < 6 || newPassword.length > 12) {
        return json(res, 400, {
          ok: false,
          error: newPassword.length < 6
            ? '新しいパスワードは6桁以上で入力してください。'
            : '新しいパスワードは12桁以内で入力してください。',
          code: newPassword.length < 6 ? 'PASSWORD_TOO_SHORT' : 'PASSWORD_TOO_LONG',
          field: 'newPassword'
        });
      }
      if (!/^[0-9]+$/.test(newPassword)) {
        return json(res, 400, {
          ok: false,
          error: '新しいパスワードは数字のみで入力してください。',
          code: 'PASSWORD_INVALID_FORMAT',
          field: 'newPassword'
        });
      }
      // 公開されている旧既定値は、初期値としても新しい値としても使わせない。
      if (timingSafeStringEqual(newPassword, _DEFAULT_ADMIN_PASSWORD)) {
        return json(res, 400, {
          ok: false,
          error: 'この番号は使用できません。別のパスワードを設定してください。',
          code: 'PASSWORD_IS_DEFAULT',
          field: 'newPassword'
        });
      }

      if (!writeConfigEnvValue('ADMIN_PW', newPassword)) {
        return json(res, 500, {
          ok: false,
          error: '設定ファイルに保存できなかったため、パスワードは設定されていません。',
          code: 'PASSWORD_PERSISTENCE_FAILED'
        });
      }

      ADMIN_PASSWORD = newPassword;
      ADMIN_PASSWORD_IS_INITIAL = false;
      _adminSessions.clear();
      slog('INFO', '初期管理者パスワードが設定されました(config.envに保存済み)');
      _audit('初期パスワード設定', '初期管理者パスワードを設定しました', '', { force: true });
      return json(res, 200, { ok: true, message: '管理者パスワードを設定しました' });
    }

    if (method === 'POST' && url.pathname === '/admin/login') {
      if (ADMIN_PASSWORD_IS_INITIAL) {
        return json(res, 409, {
          ok: false,
          code: 'SETUP_REQUIRED',
          error: '初期パスワードが未設定です。管理画面の初回設定で設定してください。'
        });
      }

      const rawIp = req.socket.remoteAddress || '';
      const ip = rawIp.replace(/^::ffff:/, '');
      const attempt = _loginAttempts.get(ip) || { count: 0, lockedUntil: null, _ts: Date.now() };

      if (attempt.lockedUntil && attempt.lockedUntil > new Date()) {
        const remaining = Math.ceil((attempt.lockedUntil - new Date()) / 1000);
        return json(res, 429, { ok: false, error: `安全のためログインを一時停止しています。約${remaining}秒後に再試行してください。` });
      }

      const body = await readBody(req, { limit: SMALL_JSON_BODY_LIMIT });
      let password;
      try {
        ({ password } = JSON.parse(body));
      } catch (e) {
        slog('WARN', `管理者ログイン JSONパース失敗: ${ip} - ${e.message}`);
        return json(res, 400, { ok: false, error: 'リクエスト形式が不正です' });
      }

      if (!password) {
        return json(res, 400, { ok: false, error: 'パスワードを入力してください' });
      }

      if (timingSafeStringEqual(password, ADMIN_PASSWORD)) {
        const token = crypto.randomBytes(32).toString('hex');
        _adminSessions.set(token, { expires: new Date(Date.now() + SESSION_TTL) });
        _loginAttempts.delete(ip);
        slog('INFO', `管理者ログイン成功: ${ip}`);
        _audit('ログイン', '管理者としてログインしました', ip, { force: true });
        return json(res, 200, { ok: true, token });
      } else {
        attempt.count++;
        if (attempt.count >= MAX_ATTEMPTS) {
          attempt.lockedUntil = new Date(Date.now() + LOCKOUT_MS);
          slog('WARN', `管理者ログイン失敗 (ロックアウト): ${ip}`);
          _audit('ログイン停止', 'パスワード誤入力が上限に達したためログインを一時停止しました', ip, { force: true });
        } else {
          slog('WARN', `管理者ログイン失敗 (${attempt.count}/${MAX_ATTEMPTS}): ${ip}`);
          _audit('ログイン失敗', `パスワードが一致しません（${attempt.count}/${MAX_ATTEMPTS}）`, ip, { force: true });
        }
        attempt._ts = Date.now();
        _loginAttempts.set(ip, attempt);
        return json(res, 401, { ok: false, error: 'パスワードが違います' });
      }
    }

    // 改善: 管理画面にセッションを明示的に終了する手段(ログアウト)が無く、
    // sessionStorageのトークンが残っている間(最大30分)は、共有端末で
    // 誰でもパスワード再入力なしに管理画面へ再アクセスできてしまっていた。
    // 離席時などに管理者が任意のタイミングでセッションを無効化できるようにする。
    if (method === 'POST' && url.pathname === '/admin/logout') {
      const auth = req.headers['authorization'] || '';
      // verifySession と同じ RFC 6750 準拠の抽出方式に統一する。
      const token = /^bearer /i.test(auth) ? auth.slice(7) : '';
      const removed = token ? _adminSessions.delete(token) : false;
      if (removed) _audit('ログアウト', '管理者がログアウトしました', '', { force: true });
      return json(res, 200, { ok: true });
    }

    if (method === 'POST' && url.pathname === '/api/display/suspend') {
      const remoteAddress = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
      if (!['127.0.0.1', '::1'].includes(remoteAddress) ||
        req.headers.origin !== `http://localhost:${PORT}`) {
        return json(res, 403, { ok: false, error: 'ローカルのキオスク画面からのみ実行できます' });
      }
      try {
        await suspendDisplay();
        slog('INFO', '夜間の無操作によりDPMSでモニターを消灯しました');
        return json(res, 200, { ok: true });
      } catch (error) {
        slog('ERROR', `DPMSによるモニター消灯に失敗: ${error.message}`);
        return json(res, error.status || 503, { ok: false, error: error.message });
      }
    }

    // 管理者がキオスクの全画面ロックから抜け出すための明示的な終了。
    // Chromium の --kiosk ウィンドウはページ側の Fullscreen API では解除不能な
    // ため、サーバー（同一マシンの localhost）からキオスク用ブラウザの
    // プロセスだけを終了させる（exit-kiosk.sh）。サーバー・データは停止しない。
    // 再表示は start.sh や再ログインで行える。
    // 認証: 必ず admin セッションを要求する（生徒や未認証からの操作を防ぐ）。
    if (method === 'POST' && url.pathname === '/api/kiosk/exit') {
      if (!verifySession(req)) return json(res, 403, { ok: false, error: '認証されていません' });
      const kioskExitScript = path.join(__dirname, 'scripts', 'exit-kiosk.sh');
      const exitPort = String(PORT);
      // 応答が画面に描画されてから閉じるよう、ブラウザ終了は少し遅らせる
      setTimeout(() => {
        child_process.execFile('/bin/bash', [kioskExitScript, exitPort], {
          timeout: 8000,
          env: Object.assign({}, process.env, { KIOSK_EXIT_PORT: exitPort })
        }, (err, stdout, stderr) => {
          if (err) slog('WARN', `キオスク終了スクリプトに失敗: ${err.message}`);
          if (stdout) slog('DEBUG', `キオスク終了出力: ${String(stdout).trim()}`);
          if (stderr) slog('WARN', `キオスク終了 stderr: ${String(stderr).trim()}`);
        });
      }, 400);
      slog('INFO', '管理者操作: キオスク画面の終了を実行');
      _audit('キオスク終了', '管理者がキオスク画面の終了を実行しました', '', { force: true });
      return json(res, 200, { ok: true });
    }

    if (method === 'POST' && url.pathname === '/api/change-admin-password') {
      // バグ修正: 他の管理系エンドポイントは全てverifySession()でセッションを
      // 確認しているが、このエンドポイントだけ確認が抜けていた。
      // 「現在のパスワード」の一致だけでは/admin/loginにある5回失敗で
      // 15分ロックアウトの仕組みを経由せずに総当たりを試行できてしまうため、
      // 他の管理APIと同様にログイン済みセッションを必須にする。
      if (!verifySession(req)) return json(res, 403, {
        ok: false,
        error: '管理者としてログインしてください。',
        code: 'AUTH_REQUIRED'
      });

      const rawIp = req.socket.remoteAddress || '';
      const ip = rawIp.replace(/^::ffff:/, '');
      const attempt = _loginAttempts.get(ip) || { count: 0, lockedUntil: null, _ts: Date.now() };
      if (attempt.lockedUntil && attempt.lockedUntil > new Date()) {
        const remaining = Math.ceil((attempt.lockedUntil - new Date()) / 1000);
        return json(res, 429, {
          ok: false,
          error: `安全のためパスワード変更を一時停止しています。約${remaining}秒後に再試行してください。`,
          code: 'RATE_LIMITED'
        });
      }

      const body = await readBody(req, { limit: SMALL_JSON_BODY_LIMIT });
      let parsedBody;
      let currentPassword, newPassword;
      try {
        parsedBody = JSON.parse(body);
        ({ currentPassword, newPassword } = parsedBody);
      } catch (e) {
        return json(res, 400, {
          ok: false,
          error: 'リクエスト形式が不正です。入力内容を確認してください。',
          code: 'INVALID_JSON'
        });
      }

      if (typeof currentPassword !== 'string' || typeof newPassword !== 'string'
        || !currentPassword || !newPassword) {
        return json(res, 400, {
          ok: false,
          error: '現在のパスワードと新しいパスワードを入力してください。',
          code: 'PASSWORD_REQUIRED',
          field: 'newPassword'
        });
      }

      if (!timingSafeStringEqual(currentPassword, ADMIN_PASSWORD)) {
        // バグ修正: 現在のパスワードの誤入力も、/admin/loginと同じ試行回数
        // カウンター(_loginAttempts)を共有してロックアウト対象にする
        // (このエンドポイント経由でのパスワード総当たりを防ぐため)。
        attempt.count++;
        if (attempt.count >= MAX_ATTEMPTS) {
          attempt.lockedUntil = new Date(Date.now() + LOCKOUT_MS);
          slog('WARN', `管理者パスワード変更 現在のパスワード誤り (ロックアウト): ${ip}`);
        }
        attempt._ts = Date.now();
        _loginAttempts.set(ip, attempt);
        return json(res, 401, {
          ok: false,
          error: '現在のパスワードが正しくありません。',
          code: 'INVALID_CURRENT_PASSWORD',
          field: 'currentPassword'
        });
      }
      _loginAttempts.delete(ip);

      const confirmationError = validatePasswordConfirmation(newPassword, parsedBody);
      if (confirmationError) return json(res, confirmationError.status, confirmationError.body);

      if (newPassword.length < 6 || newPassword.length > 12) {
        return json(res, 400, {
          ok: false,
          error: newPassword.length < 6
            ? '新しいパスワードは6桁以上で入力してください。'
            : '新しいパスワードは12桁以内で入力してください。',
          code: newPassword.length < 6 ? 'PASSWORD_TOO_SHORT' : 'PASSWORD_TOO_LONG',
          field: 'newPassword'
        });
      }

      // フロント側(js/admin.js)にも数字のみの入力チェックがあるが、
      // ここでもサーバー側で必ず検証する。ログイン画面はテンキー(0〜9)
      // でしか入力できないため、ここを通過させてしまうと、フロント側の
      // チェックをAPI直叩き等で回避された場合に、二度とログインできない
      // パスワードが設定されてしまう(管理者が完全にロックアウトされる)。
      if (!/^[0-9]+$/.test(newPassword)) {
        return json(res, 400, {
          ok: false,
          error: '新しいパスワードは数字のみで入力してください。',
          code: 'PASSWORD_INVALID_FORMAT',
          field: 'newPassword'
        });
      }

      const persisted = writeConfigEnvValue('ADMIN_PW', newPassword);
      if (!persisted) {
        return json(res, 500, {
          ok: false,
          error: '設定ファイルに保存できなかったため、パスワードは変更されていません。',
          code: 'PASSWORD_PERSISTENCE_FAILED'
        });
      }
      ADMIN_PASSWORD = newPassword;
      ADMIN_PASSWORD_IS_INITIAL = false;
      _adminSessions.clear();
      slog('INFO', '管理者パスワードが変更されました(config.envに保存済み)');
      _audit('パスワード変更', '管理者パスワードを変更しました（既存セッションを終了）', '', { force: true });
      return json(res, 200, { ok: true, message: '管理者パスワードを変更しました' });
    }

    if (method === 'GET' && url.pathname === '/ffmpeg-status') {
      const info = FFMPEG_AVAILABLE ? {
        ok: true,
        version: FFMPEG_VERSION,
        activeTasks: _activeFFmpegTasks.size
      } : {
        ok: false,
        error: 'ffmpeg が見つかりません'
      };
      return json(res, 200, info);
    }

    if (method === 'POST' && url.pathname === '/students/lookup') {
      let payload;
      try {
        payload = JSON.parse(await readBody(req, { limit: SMALL_JSON_BODY_LIMIT }));
      } catch (e) {
        slog('WARN', `学生名簿照合リクエストが不正です: ${e.message}`);
        return json(res, e.status || 400, { ok: false, error: 'リクエスト形式が不正です' });
      }

      const email = typeof payload?.email === 'string' ? payload.email.trim() : '';
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
        return json(res, 400, { ok: false, error: '正しいメールアドレスを入力してください' });
      }

      const students = await loadStudentData();
      if (!students) {
        return json(res, 500, { ok: false, error: '学生データファイル (students.csv) が見つからないか、読み込めません' });
      }

      const student = findStudentByEmail(students, email);
      if (!student) {
        return json(res, 404, { ok: false, error: 'メールアドレスが正しくありません。名簿に登録されていない可能性があります。' });
      }
      return json(res, 200, { ok: true, name: student.name });
    }

    if (method === 'POST' && url.pathname === '/arduino/open') {
      if (!_serialReady) {
        slog('WARN', '解錠要求: Arduino未接続');
        return json(res, 503, { ok: false, error: 'Arduino未接続', connected: false });
      }
      const body = await readBody(req, { limit: SMALL_JSON_BODY_LIMIT });
      let deviceId = '';
      try {
        const parsed = JSON.parse(body);
        deviceId = typeof parsed.deviceId === 'string' ? parsed.deviceId : '';
      } catch (_) { }
      const lockIndex = ALL_DEVICES.indexOf(deviceId);
      if (lockIndex < 0) {
        return json(res, 400, { ok: false, error: '端末番号が不正です', connected: _serialReady });
      }
      if (isTestModeEnabled()) {
        const simulatedLoan = initializeTestModeStorage().db.prepare(`
          SELECT 1 FROM active_loans
          WHERE device_id = ? AND id LIKE ?
        `).get(deviceId, `${TestModeScenarios.OVERDUE_LOAN_ID_PREFIX}%`);
        if (simulatedLoan) {
          return json(res, 409, {
            ok: false,
            error: 'シナリオ用の貸出に割り当てられた端末は物理解錠できません',
            connected: _serialReady
          });
        }
      }

      const isAdmin = verifySession(req);
      const hasUnlockAuth = _consumeUnlockAuthorization(deviceId);
      if (!isAdmin && !hasUnlockAuth) {
        slog('WARN', `解錠要求を拒否しました（未認証・許可なし）: ${deviceId}`);
        _audit('解錠拒否', `${deviceId} の解錠要求を拒否しました（管理者セッション・解錠許可なし）`, deviceId, { force: true });
        return json(res, 403, { ok: false, error: '解錠が許可されていません', connected: _serialReady });
      }

      const cmd = `o${lockIndex + 1}`;

      try {
        // 解錠コマンドは応答消失後に再送すると二重動作するため、再試行しない。
        const reply = await serialSendRecv(cmd, 3000, 0);
        if (reply !== 'ok') {
          _doorHealth.recordFailure(deviceId, `Arduinoが解錠を拒否しました: ${reply}`);
          slog('ERROR', `解錠失敗: Arduinoが解錠を拒否しました (${deviceId}, 応答: "${reply}")`);
          _audit('解錠失敗', `${deviceId} の解錠に失敗しました（Arduino応答: ${reply}）`, deviceId, { force: true });
          return json(res, 502, { ok: false, error: `Arduinoが解錠を拒否しました: ${reply}`, connected: _serialReady });
        }
        _doorHealth.expectOpen(deviceId);
        _doorEvents.expectUnlock(deviceId);
        slog('DEBUG', `解錠完了: ${deviceId} (送信コマンド: ${cmd}) → Arduino応答: "${reply}"`);
        _audit(
          '扉解錠',
          `${deviceId} の扉を解錠しました（${isAdmin ? '管理画面' : '貸出・返却'}）`,
          deviceId,
          { force: true }
        );
        return json(res, 200, { ok: true, reply });
      } catch (e) {
        if (e.uncertain === true) {
          _doorHealth.recordFailure(deviceId, e.message || 'Arduinoから解錠応答を確認できませんでした');
          slog('WARN', `解錠応答を確認できません: ${deviceId} (${e.message || '通信タイムアウト'})`);
          _audit('解錠応答不明', `${deviceId} の解錠コマンドは送信された可能性がありますが、Arduinoの応答を確認できませんでした`, deviceId, { force: true });
          return json(res, 202, {
            ok: false,
            uncertain: true,
            code: e.code || 'ARDUINO_REPLY_UNKNOWN',
            error: e.message || 'Arduinoから解錠応答を確認できませんでした',
            connected: _serialReady
          });
        }
        _doorHealth.recordFailure(deviceId, e.message || '解錠コマンドに失敗しました');
        slog('ERROR', `解錠失敗: ${e.message}`);
        _audit('解錠失敗', `${deviceId} の解錠に失敗しました（${e.message || '通信エラー'}）`, deviceId, { force: true });
        return json(res, 500, { ok: false, error: e.message, connected: _serialReady });
      }
    }

    if (method === 'POST' && url.pathname === '/arduino/authorize') {
      if (!_serialReady) {
        return json(res, 503, {
          ok: false,
          error: 'Arduino未接続のため扉を解錠できません。貸出・返却記録は保持されています。管理者に確認してください。',
          connected: false
        });
      }
      const body = await readBody(req, { limit: SMALL_JSON_BODY_LIMIT });
      let loanId = '', deviceId = '', purpose = 'checkout';
      try {
        const parsed = JSON.parse(body);
        loanId = parsed.loanId || '';
        deviceId = parsed.deviceId || '';
        purpose = parsed.purpose || 'checkout';
      } catch (_) { }

      if (isTestModeEnabled() && typeof loanId === 'string'
        && loanId.startsWith(TestModeScenarios.OVERDUE_LOAN_ID_PREFIX)) {
        return json(res, 409, {
          ok: false,
          error: 'シナリオ用の貸出では物理扉を操作できません',
          connected: _serialReady
        });
      }

      if (!loanId || !deviceId || !ALL_DEVICES.includes(deviceId)
        || !['checkout', 'return'].includes(purpose)) {
        return json(res, 400, { ok: false, error: '不正なリクエストです', connected: _serialReady });
      }

      const actionDb = getOperationalLDB();
      if (purpose === 'checkout') {
        const cutoffMessage = actionDb.getCheckoutCutoffMessage();
        if (cutoffMessage) {
          _audit('解錠拒否', `${deviceId} の貸出解錠を拒否しました（${cutoffMessage}）`, deviceId, { force: true });
          return json(res, 403, { ok: false, error: cutoffMessage, connected: _serialReady });
        }
      } else {
        // The daily cutoff stops new loans, never returns. Validate the active
        // loan and its return verification before issuing a one-time unlock.
        try {
          const authorization = actionDb.authorizeReturnUnlock({ loanId, deviceId });
          if (!authorization.success) {
            _audit('解錠拒否', `${deviceId} の返却解錠を拒否しました（${authorization.message || '返却記録を確認できません'}）`, deviceId, { force: true });
            return json(res, 403, { ok: false, error: authorization.message, connected: _serialReady });
          }
          _authorizeUnlock(deviceId);
          slog('DEBUG', `返却解錠許可を発行しました: ${deviceId} (loanId: ${loanId})`);
          return json(res, 200, { ok: true });
        } catch (e) {
          slog('ERROR', `返却解錠許可の検証に失敗しました: ${e.message}`);
          return json(res, 502, { ok: false, error: '返却記録の確認に失敗しました', connected: _serialReady });
        }
      }

      // 貸出情報の照合は、必ずローカルSQLite(このリクエストが処理される
      // まさにこのプロセス内)に対して同期的に行う。
      //
      // 【重要】以前はここで GAS(Googleスプレッドシート)側の getLoans を
      // fetchしていたが、このシステムのアーキテクチャ上、checkoutPrepare/
      // checkoutCommit は「ローカルSQLiteへ即時書き込み → その後バックグラウンド
      // で(数秒デバウンス+ネットワーク往復を経て)スプレッドシートへミラー」
      // という順序になっている(LOCAL_WRITE_ACTIONS / syncJob.requestSync 参照)。
      // そのため、貸出直後にGAS側のgetLoansを見に行っても、ミラー同期が
      // 追いついておらず「まだ存在しない」ことが頻繁にあり、3回リトライ
      // (合計4.5秒)しても間に合わないケースが実運用で起きていた。
      // これが「貸出処理自体は成功して画面も進むのに、解錠許可だけが
      // 通らず扉が開かない」不具合の原因だった。
      // ローカルSQLiteは checkoutPrepare/Commit がこのプロセス内で同期的に
      // 書き込む「真の」データソースなので、ここを直接参照すれば
      // 待ち時間なし・タイムラグなしで正しく照合できる。
      try {
        const localLoans = (getOperationalLDB().getLoans().loans) || [];
        const match = localLoans.some(l => String(l.id) === String(loanId) && String(l.deviceId) === String(deviceId));

        if (!match) {
          slog('WARN', `解錠許可を拒否しました（loanId不一致）: loanId=${loanId} deviceId=${deviceId}`);
          _audit('解錠拒否', `${deviceId} の貸出解錠を拒否しました（貸出情報を確認できませんでした）`, deviceId, { force: true });
          return json(res, 403, { ok: false, error: '貸出情報を確認できませんでした', connected: _serialReady });
        }

        const marked = getOperationalLDB().markCheckoutUnlockAuthorized({ loanId, deviceId });
        if (!marked.success) {
          _audit('解錠拒否', `${deviceId} の貸出解錠を拒否しました（${marked.message || '解錠許可を記録できませんでした'}）`, deviceId, { force: true });
          return json(res, 403, { ok: false, error: marked.message, connected: _serialReady });
        }
        _authorizeUnlock(deviceId);
        slog('DEBUG', `解錠許可を発行しました: ${deviceId} (loanId: ${loanId})`);
        return json(res, 200, { ok: true });
      } catch (e) {
        slog('ERROR', `解錠許可の検証に失敗しました: ${e.message}`);
        return json(res, 502, { ok: false, error: '貸出情報の確認に失敗しました', connected: _serialReady });
      }
    }

    if (method === 'GET' && url.pathname === '/arduino/status') {
      const isClosed = _lastDoorStatus === 'closed';
      return json(res, 200, {
        ok: true,
        connected: _serialReady,
        closed: isClosed,
        raw: _lastDoorStatus
      });
    }

    if (method === 'GET' && url.pathname === '/arduino/status/all') {
      if (url.searchParams.get('refresh') === '1') {
        if (!_serialReady) {
          return json(res, 503, { ok: false, connected: false, error: 'Arduino未接続' });
        }
        try {
          await refreshDoorStatusCache();
        } catch (e) {
          slogThrottled('WARN', 'door-status-refresh-failed', `扉状態の直接取得に失敗しました: ${e.message}`, 60 * 1000);
          return json(res, 502, { ok: false, connected: _serialReady, error: '扉状態を取得できませんでした' });
        }
      }
      // _doorCache は Arduino から届く生の文字列 'open' / 'closed' をそのまま
      // 保持している（js/app.js・js/ui.js は文字列のまま比較している）。
      // ここでは形式を変えずにそのまま返す。
      const doors = {};
      ALL_DEVICES.forEach(id => {
        doors[id] = _doorCache[id] || null;
      });
      return json(res, 200, {
        ok: true,
        connected: _serialReady,
        doors: doors,
        // 扉ごとの「最後に開いた時刻」(epoch ms)。開閉が一瞬で
        // ポーリングに乗らなかった場合でも、開いた事実を判定できる。
        openedAt: { ..._doorOpenedAt }
      });
    }

    if (method === 'GET' && url.pathname === '/arduino/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive'
      });
      res.write(':connected\n\n');
      _sseClients.add(res);
      res.write(`data: ${JSON.stringify(_getOperatingModeSsePayload())}\n\n`);
      req.on('close', () => {
        _sseClients.delete(res);
        res.destroy();
      });
      res.on('error', () => {
        _sseClients.delete(res);
      });
      return;
    }


    if (method === 'POST' && url.pathname === '/api/camera-alert') {
      const body = await readBody(req, { limit: SMALL_JSON_BODY_LIMIT });
      let payload;
      try {
        payload = JSON.parse(body);
      } catch (_) {
        return json(res, 400, { ok: false, error: 'リクエスト形式が不正です' });
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return json(res, 400, { ok: false, error: 'リクエスト形式が不正です' });
      }
      const stripControlChars = (s) => String(s || '').replace(/[\u0000-\u001F\u007F]/g, '').trim();
      const message = stripControlChars(payload.message || 'カメラで問題が発生しました').slice(0, 300);
      const deviceContext = stripControlChars(payload.context || '').slice(0, 200);
      if (payload.status === 'ok') {
        _cameraStatus = { state: 'ok', message: '', updatedAt: new Date().toISOString() };
        slog('INFO', `キオスクカメラが利用可能です${deviceContext ? ' (' + deviceContext + ')' : ''}`);
      } else {
        _cameraStatus = { state: 'error', message, updatedAt: new Date().toISOString() };
        slog('WARN', `キオスク端末からカメラ異常の報告: ${message}${deviceContext ? ' (' + deviceContext + ')' : ''}`);
      }
      return json(res, 200, { ok: true });
    }

    if (method === 'POST' && url.pathname === '/upload') {
      const sessionId = sanitize(req.headers['x-session-id'] || '');
      const streamType = 'cam';
      const requestTestMode = req.headers['x-test-mode'];
      if (requestTestMode !== undefined && (requestTestMode === 'true') !== isTestModeEnabled()) {
        req.resume();
        return json(res, 409, { ok: false, error: 'モードが切り替わったため録画を保存できません。画面を再読み込みしてください。' });
      }
      const rawExt = (req.headers['x-file-ext'] || 'webm').replace(/[^a-z0-9]/g, '');
      const fileExt = (rawExt === 'mp4') ? 'mp4' : 'webm';
      if (!sessionId) {
        slog('WARN', 'セッションIDがありません。アップロードを拒否しました。');
        return json(res, 400, { ok: false, error: 'セッションIDが必要です' });
      }

      let folder = await findRecordingFolder(sessionId);
      if (!folder) folder = getRecordingFolder(sessionId, null, null);
      await fsp.mkdir(folder, { recursive: true });

      const filename = `rec_${sessionId}_${streamType}.${fileExt}`;
      const filepath = path.join(folder, filename);
      const rawChunkIndex = req.headers['x-chunk-index'];
      const chunkIndex = /^\d+$/.test(String(rawChunkIndex || '')) ? String(rawChunkIndex) : null;
      const chunkKey = chunkIndex === null ? null : `${sessionId}:${streamType}:${chunkIndex}`;
      if (chunkKey && _recordingChunkResults.has(chunkKey)) {
        req.resume();
        try {
          const previous = await _recordingChunkResults.get(chunkKey);
          return json(res, 200, { ok: true, filename, bytes: previous.bytes, duplicate: true });
        } catch (_) {
          return json(res, 503, { ok: false, error: '同じ録画チャンクの保存に失敗しました。再試行してください。' });
        }
      }
      let existingSize = 0;
      let fileExisted = false;
      try {
        existingSize = (await fsp.stat(filepath)).size;
        fileExisted = true;
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
      let received = 0;
      // 録画は MediaRecorder の timeslice(2秒毎)チャンクごとに /upload が複数回呼ばれ、
      // 同じセッションIDのファイルへ追記していく想定。'w' だと呼び出す度に上書きされ、
      // 最後の2秒分しか残らない致命的なバグになるため 'a'（追記）を使用する。
      const ws = fs.createWriteStream(filepath, { flags: 'a' });
      const writePromise = new Promise((resolve, reject) => {
        let settled = false;
        req.on('data', chunk => {
          if (settled) return;
          received += chunk.length;
          // MAX_VIDEO_SIZE は録画全体（既存の追記済みバイト数を含む）に対する上限。
          if (existingSize + received > MAX_VIDEO_SIZE) {
            settled = true;
            ws.destroy();
            const error = new Error('ファイルサイズ上限超過');
            error.status = 413;
            error.code = 'UPLOAD_TOO_LARGE';
            reject(error);
            return;
          }
          if (!ws.write(chunk)) {
            req.pause();
            ws.once('drain', () => req.resume());
          }
        });
        req.on('end', () => { if (!settled) ws.end(); });
        req.on('aborted', () => {
          if (settled) return;
          settled = true;
          ws.destroy();
          const error = new Error('録画チャンクのアップロードが中断されました');
          error.code = 'REQUEST_ABORTED';
          reject(error);
        });
        req.on('error', error => {
          if (settled) return;
          settled = true;
          ws.destroy();
          reject(error);
        });
        ws.on('error', error => {
          if (settled) return;
          settled = true;
          reject(error);
        });
        ws.on('finish', () => {
          if (settled) return;
          settled = true;
          resolve({ filename, bytes: received });
        });
      });
      if (chunkKey) {
        _recordingChunkResults.set(chunkKey, writePromise);
        if (_recordingChunkResults.size > 20000) {
          const oldestKey = _recordingChunkResults.keys().next().value;
          if (oldestKey !== undefined) _recordingChunkResults.delete(oldestKey);
        }
      }
      try {
        await writePromise;
      } catch (e) {
        if (chunkKey) _recordingChunkResults.delete(chunkKey);
        req.resume();
        try {
          if (!ws.closed) await new Promise(resolve => ws.once('close', resolve));
          if (fileExisted) await fsp.truncate(filepath, existingSize);
          else await fsp.rm(filepath, { force: true });
        } catch (truncateError) {
          slog('ERROR', `録画チャンク失敗後の部分データ回復に失敗しました: ${truncateError.message}`);
        }
        throw e;
      }
      return json(res, 200, { ok: true, filename, bytes: received });
    }

    if (method === 'POST' && url.pathname === '/finalize') {
      const body = await readBody(req);
      let sessionId, meta;
      try {
        ({ sessionId, meta } = JSON.parse(body));
      } catch (_) {
        return json(res, 400, { ok: false, error: 'リクエスト形式が不正です' });
      }
      const sid = sanitize(sessionId || '');
      if (!sid) return json(res, 400, { ok: false, error: 'セッションIDが必要です' });
      if (!meta || typeof meta !== 'object' || Array.isArray(meta)) meta = {};
      if (typeof meta.testMode === 'boolean' && meta.testMode !== isTestModeEnabled()) {
        return json(res, 409, { ok: false, error: 'モードが切り替わったため録画を保存できません。画面を再読み込みしてください。' });
      }

      let folder = await findRecordingFolder(sid);
      if (!folder) folder = getRecordingFolder(sid, null, null);
      let hasVideoData = false;
      for (const ext of ['mp4', 'webm']) {
        try {
          const stat = await fsp.stat(path.join(folder, `rec_${sid}_cam.${ext}`));
          if (stat.size > 0) {
            hasVideoData = true;
            break;
          }
        } catch (e) {
          if (e.code !== 'ENOENT') throw e;
        }
      }
      if (!hasVideoData) {
        return json(res, 409, { ok: false, error: '録画データがないため保存を確定できません' });
      }

      const targetFolder = getRecordingFolder(sid, meta && meta.deviceId, meta && meta.name, meta);
      if (folder !== targetFolder) {
        try {
          await fsp.mkdir(path.dirname(targetFolder), { recursive: true });
          await fsp.rename(folder, targetFolder);
          folder = targetFolder;
        } catch (e) {
          slog('WARN', `録画フォルダの移動に失敗しました（そのまま継続）: ${e.message}`);
        }
      }

      await fsp.mkdir(folder, { recursive: true });
      const metaFile = path.join(folder, `rec_${sid}.json`);
      await fsp.writeFile(metaFile, JSON.stringify({ ...meta, finalizedAt: new Date().toISOString() }, null, 2));
      if (isTestModeEnabled()) {
        slog('INFO', `テスト録画を一時保存しました: ${sid}`);
      } else {
        slog('INFO', `録画を保存しました: ${meta.name || sid} (${folder})`);
        analyticsLog.record('recording_finalized', { outcome: 'success' });
        remuxAndConvert(sid, folder).catch(err => slog('ERROR', `変換処理エラー: ${err.message}`));
        _pruneOldRecordingsByRetention().catch(err => slog('ERROR', `[Prune] 自動削除エラー: ${err.message}`));
        _pruneByCapacity().catch(err => slog('ERROR', `[Prune] 容量不足による自動削除エラー: ${err.message}`));
      }
      return json(res, 200, { ok: true });
    }

    if (method === 'DELETE' && url.pathname === '/recording') {
      const body = await readBody(req);
      let sessionId, reason, testMode;
      try {
        ({ sessionId, reason, testMode } = JSON.parse(body));
      } catch (_) {
        return json(res, 400, { ok: false, error: 'リクエスト形式が不正です' });
      }
      const sid = sanitize(sessionId || '');
      if (!sid) return json(res, 400, { ok: false, error: 'セッションIDが必要です' });

      if (reason === 'return') {
        slog('DEBUG', `[Recording] 返却完了のため録画は保持します（削除しません）: ${sid}`);
        return json(res, 200, { ok: true, deleted: [], kept: true });
      }

      const testRecording = typeof testMode === 'boolean' ? testMode : isTestModeEnabled();
      const folder = await findRecordingFolder(sid, testRecording ? TEST_MODE_RECORDINGS_DIR : REC_DIR);

      // 「保存済み（/finalize 済み = メタJSONあり）」の録画を消せるのは管理者操作のみ。
      // キオスク自身によるキャンセル/孤立録画の自己クリーンアップ（reason: cancel/orphan）は、
      // 貸出・返却フローの一部として常時発生するため、都度の管理者ログインを要求しない。
      // ただしその場合でも、対象が「まだ確定保存されていない録画」であることを
      // メタJSONの有無で確認し、保存済みの証拠映像を無認証で消せないようにする。
      let isFinalized = false;
      if (folder) {
        try {
          const files = await fsp.readdir(folder);
          isFinalized = files.some(f => f === `rec_${sid}.json`);
        } catch (e) {
          if (e.code !== 'ENOENT') {
            slog('ERROR', `録画の確定状態を確認できません: ${folder} - ${e.message}`);
            return json(res, 500, { ok: false, code: 'RECORDING_STATUS_READ_FAILED', error: '録画の状態を確認できませんでした。' });
          }
        }
      }

      const adminRequest = verifySession(req);
      if ((reason === 'admin' || isFinalized) && !adminRequest) {
        return json(res, 403, { ok: false, error: '認証されていません' });
      }

      let deleted = [];
      if (folder) {
        try {
          const files = await fsp.readdir(folder);
          await fsp.rm(folder, { recursive: true, force: true });
          deleted = files;
        } catch (err) {
          if (err.code !== 'ENOENT') {
            slog('ERROR', `フォルダ削除失敗: ${folder}`, err.message);
            return json(res, 500, {
              ok: false,
              code: 'RECORDING_DELETE_FAILED',
              error: '録画を削除できませんでした。一部ファイルが削除された可能性があります。'
            });
          }
        }
      }
      const msg = reason === 'cancel' ? 'キャンセルにより録画を削除' :
        reason === 'orphan' ? '孤立録画を削除' :
          reason === 'admin' ? '管理者操作により録画を削除' : '録画を削除';
      if (deleted.length > 0) {
        slog('INFO', `${msg}: ${sid}`);
        if (adminRequest) {
          _audit('録画削除', `録画を削除しました（${sid}）`, sid, { force: true });
        }
      } else {
        slog('DEBUG', `${msg}（対象ファイルなし）: ${sid}`);
      }
      return json(res, 200, { ok: true, deleted });
    }

    if (method === 'GET' && url.pathname === '/logs') {
      if (!verifySession(req)) return json(res, 403, { ok: false, error: '認証が必要です' });
      if (!fs.existsSync(LOG_FILE)) return json(res, 200, { ok: true, logs: [] });
      const raw = await fsp.readFile(LOG_FILE, 'utf8');
      const logs = raw.trim().split('\n').filter(Boolean).map(l => {
        try { return JSON.parse(l); } catch { return { raw: l }; }
      });
      return json(res, 200, { ok: true, logs });
    }

    if (method === 'GET' && url.pathname === '/api/sync-status') {
      if (!verifySession(req)) return json(res, 403, { ok: false, error: '認証が必要です' });
      const s = getSyncStatus();
      return json(res, 200, {
        ok: true,
        enabled: !!(GAS_URL && SYNC_TOKEN),
        configurationError: GAS_URL_ERROR || '',
        lastOkAt: s.last_ok_at,
        lastError: s.last_error,
        lastErrorAt: s.last_error_at,
        consecutiveFailures: s.consecutive_failures,
        blockedEmpty: !!s.empty_sync_blocked,
        lastNonemptyCount: s.last_nonempty_count
      });
    }

    if (method === 'POST' && url.pathname === '/api/sync-reset-error') {
      if (!verifySession(req)) return json(res, 403, { ok: false, error: '認証が必要です' });
      // 同期エラー記録をリセット（consecutive_failures / last_error / last_error_at をクリア）。
      // last_ok_at と last_nonempty_count は保持したまま、エラーカウントだけを0にする。
      db.prepare(`
        INSERT INTO sync_state (id, consecutive_failures, last_error, last_error_at)
        VALUES (1, 0, NULL, NULL)
        ON CONFLICT(id) DO UPDATE SET
          consecutive_failures = 0,
          last_error           = NULL,
          last_error_at        = NULL
      `).run();
      slog('INFO', '管理者がGAS同期エラー記録をリセットしました');
      return json(res, 200, { ok: true });
    }

    if (method === 'POST' && url.pathname === '/api/sync-now') {
      if (!verifySession(req)) return json(res, 403, { ok: false, error: '認証が必要です' });
      if (!GAS_URL) {
        return json(res, 503, { ok: false, error: GAS_URL_ERROR || 'GAS_URLが未設定のためスプレッドシート同期は無効です' });
      }
      if (!SYNC_TOKEN) {
        return json(res, 503, { ok: false, error: 'SYNC_TOKENが未設定のためスプレッドシート同期は無効です' });
      }

      // 手動同期は「開始の受付」だけをすぐ返す。
      // 以前はここでGASの応答をawaitで待っていたため、GASが遅い/落ちている
      // (404やタイムアウトなど)ときにリクエストが最大2分以上保持され、
      // 管理画面の「今すぐ同期」ボタンのローディングが戻らなくなる原因だった。
      // 実行結果は runOnce 内で sync_state に記録され、管理画面は
      // GET /api/sync-status の自動更新で成功/失敗を追従表示する。
      // (force:true はバックオフ・変更なしスキップを無視して必ず送る点で
      //  定期同期と共通。トークン送出・ペアリング処理も runOnce に一本化
      //  されており、定期同期と手動同期で差異はない)
      Promise.resolve().then(() => syncJob.runOnce({ force: true }))
        .then(result => {
          if (result && result.success) {
            slog('INFO', '管理画面からスプレッドシートへの手動同期が完了しました');
          } else if (result && !result.skipped) {
            slog('WARN', `管理画面からの手動同期に失敗しました: ${result.message || '不明'}`);
          }
        })
        .catch(e => slog('WARN', `管理画面からの手動同期で例外: ${e.message || e}`));

      const current = getSyncStatus();
      return json(res, 202, {
        ok: true,
        queued: true,
        message: '同期を開始しました。完了すると状態表示が自動で更新されます。',
        lastOkAt: current.last_ok_at,
        lastError: current.last_error,
        consecutiveFailures: current.consecutive_failures
      });
    }

    if (method === 'POST' && url.pathname === '/logs') {
      const body = await readBody(req, { limit: SMALL_JSON_BODY_LIMIT });
      try {
        const { level, msg, stack, ua } = JSON.parse(body);
        // バグ修正: クライアントが送る level をそのまま slog() へ渡していたため、
        // 任意文字列（制御文字や偽装ターミナルエスケープ列）をログへ混入できた。
        // ホワイトリスト化し、該当しない場合は ERROR 扱いにする。
        const LEVEL_WHITELIST = new Set(['DEBUG', 'INFO', 'WARN', 'ERROR']);
        const cleanLevel = String(level || 'ERROR').toUpperCase();
        const safeLevel = LEVEL_WHITELIST.has(cleanLevel) ? cleanLevel : 'ERROR';
        // 制御文字（ターミナルエスケープ・改行・NUL等）を除去してからログへ出す。
        // slog() は JSON 行としてファイルへ書くため、改行そのものはエスケープされるが、
        // コンソール表示でのエスケープ列注入・視認性の悪化を防ぐ。
        const stripCtl = (s) => String(s === undefined || s === null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, '');
        const safeMsg = stripCtl(msg);
        const logMsg = stack
          ? `${safeMsg} | UA: ${stripCtl(ua)} | STACK: ${stripCtl(stack)}`
          : safeMsg;
        slog(safeLevel, logMsg);
        return json(res, 200, { ok: true });
      } catch (e) {
        return json(res, 400, { ok: false, error: 'Invalid JSON' });
      }
    }

    if (method === 'DELETE' && url.pathname === '/logs') {
      if (!verifySession(req)) return json(res, 403, { ok: false, error: '認証されていません' });
      if (fs.existsSync(LOG_FILE)) { await fsp.truncate(LOG_FILE, 0); slog('INFO', 'ログファイルをクリアしました'); }
      _audit('システムログ削除', '管理者がシステムログをクリアしました', '', { force: true });
      return json(res, 200, { ok: true });
    }

    if (method === 'GET' && url.pathname === '/test-mode/scenario') {
      return json(res, 200, { ok: true, ...getPublicTestModeScenario() });
    }

    if (method === 'POST' && url.pathname === '/test-mode/scenario') {
      if (!verifySession(req)) return json(res, 403, { ok: false, error: '認証されていません' });
      if (!isTestModeEnabled()) {
        return json(res, 409, { ok: false, error: 'テストモードが有効な場合のみシナリオを設定できます' });
      }
      let requested;
      try {
        requested = JSON.parse(await readBody(req));
      } catch (_) {
        return json(res, 400, { ok: false, error: 'Invalid JSON' });
      }
      const scenario = TestModeScenarios.normalizeScenario(requested);
      if (!scenario) {
        return json(res, 400, { ok: false, error: 'シナリオまたは画面の指定が不正です' });
      }
      try {
        const instance = initializeTestModeStorage();
        TestModeScenarios.applyScenario(instance.db, ALL_DEVICES, scenario);
        const state = { scenario: scenario.scenario, pageId: scenario.pageId || '' };
        const scenarioLabels = {
          none: '通常表示', 'eco-mode': 'エコモード', overdue: '延滞',
          'daily-checkout-closed': '本日の受付終了', maintenance: 'メンテナンス',
          'lending-suspended': '貸出休止', 'arduino-disconnected': 'Arduino切断',
          'page-preview': '画面プレビュー'
        };
        _audit(
          'テストシナリオ',
          `テストシナリオを「${scenarioLabels[scenario.scenario] || scenario.scenario}」${scenario.pageId ? `（画面: ${scenario.pageId}）` : ''}に設定しました`,
          scenario.scenario,
          { force: true }
        );
        _broadcastSse({ type: 'test_scenario_changed', ...state });
        return json(res, 200, { ok: true, ...state });
      } catch (e) {
        slog('ERROR', 'テストシナリオの適用に失敗しました', e.message);
        return json(res, 500, { ok: false, error: 'テストシナリオを適用できませんでした。テストデータの状態を確認してください。' });
      }
    }

    if (method === 'GET' && url.pathname === '/settings') {
      const settings = { ...(await getCurrentSettings()) };
      settings.testScenario = getPublicTestModeScenario();

      // このエンドポイントは生徒キオスクからも認証なしで取得されるため、
      // 先生宛メールアドレス(通知先・定期レポート宛先)は含めない。
      // 管理画面は /api/gas の getSettings から取得する経路を利用している。
      delete settings.notifyEmailAddress;
      delete settings.teacherReportAddress;

      const local = await readLocalConfig();
      settings.assetConfig = local.assetConfig || {};
      settings.captureDeviceId = local.captureDeviceId || '';
      settings.isKiosk = true;
      settings.settingsUpdatedAt = _settingsUpdatedAt;
      settings.settingsUpdatedBy = _settingsUpdatedBy;

      // 生徒本人宛メール(貸出確認・返却確認)の送信状況。管理画面の運用設定タブで
      // GAS連携未設定・送信エラー等に気づけるようにする。
      // GAS_URL/SYNC_TOKENはスプレッドシート同期と共通のため、同期が動いていれば
      // 生徒宛メールも自動的に動く(SMTP設定は不要)。
      try {
        const queueStatus = LDB.getEmailQueueStatus();
        settings.emailStatus = {
          gasConfigured: !!(GAS_URL && SYNC_TOKEN),
          pending: queueStatus.pending,
          sent: queueStatus.sent,
          failing: queueStatus.failing,
          lastError: queueStatus.lastError
        };
      } catch (e) {
        settings.emailStatus = null;
      }

      return json(res, 200, settings);
    }

    if (method === 'GET' && url.pathname === '/settings/meta') {
      await getCurrentSettings(true);
      // ログイン前の自動送信に必要な桁数のみを常に返し、更新者・更新日時などの
      // 運用情報は認証済みの管理画面にだけ返す（未認証での情報露出を抑える）。
      const authed = !!verifySession(req);
      const meta = { ok: true, adminPasswordLength: ADMIN_PASSWORD.length };
      if (authed) {
        meta.updatedAt = _settingsUpdatedAt;
        meta.updatedBy = _settingsUpdatedBy;
        meta.offline = !!(_settingsCache && _settingsCache._offline);
      }
      return json(res, 200, meta);
    }

    if (method === 'GET' && url.pathname === '/settings/operating-status') {
      const settings = await getCurrentSettings(true);
      return json(res, 200, {
        ok: true,
        maintenanceMode: settings.maintenanceMode === true,
        lendingSuspended: settings.lendingSuspended === true,
        testMode: settings.testMode === true,
        lendingSuspendedUntil: typeof settings.lendingSuspendedUntil === 'string'
          ? settings.lendingSuspendedUntil
          : '',
        overdueLendingSuspendedUntil: typeof settings.overdueLendingSuspendedUntil === 'string'
          ? settings.overdueLendingSuspendedUntil
          : ''
      });
    }

    if (method === 'POST' && url.pathname === '/settings') {
      if (!verifySession(req)) return json(res, 403, { ok: false, error: '認証されていません' });
      const body = await readBody(req);
      let incoming;
      try {
        incoming = JSON.parse(body);
      } catch (_) {
        return json(res, 400, { ok: false, error: '設定データのJSON形式が不正です' });
      }
      if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
        return json(res, 400, { ok: false, error: '設定データの形式が不正です' });
      }
      try {
        const { assetConfig, captureDeviceId, isKiosk, settingsUpdatedAt, settingsUpdatedBy, ...remoteFields } = incoming;
        const localValidationError = validateLocalSettings({ assetConfig, captureDeviceId });
        if (localValidationError) {
          return json(res, 400, { ok: false, code: 'INVALID_SETTINGS', error: localValidationError });
        }
        if (remoteFields.testMode !== undefined && typeof remoteFields.testMode !== 'boolean') {
          return json(res, 400, { ok: false, error: 'testMode は true または false で指定してください' });
        }

        const result = await applySettingsTransaction({
          assetConfig,
          captureDeviceId,
          remoteSettings: remoteFields,
          readLocalConfig,
          writeLocalConfig,
          getSettings: () => getCurrentSettings(true),
          applySettings: settings => pushSettingsLocal(settings, '教室PC(管理画面)'),
          validateBeforeApply: previousSettings => {
            const wasTestModeEnabled = previousSettings.testMode === true;
            const willEnableTestMode = remoteFields.testMode === undefined
              ? wasTestModeEnabled
              : remoteFields.testMode;
            if (!wasTestModeEnabled && willEnableTestMode && (LDB.getLoans().loans || []).length > 0) {
              return {
                status: 409,
                body: {
                  ok: false,
                  error: '本番の貸出中・準備中記録がある間はテストモードを開始できません。すべて返却してから開始してください。'
                }
              };
            }
            return null;
          },
          afterApply: ({ previousSettings }) => {
            const wasTestModeEnabled = previousSettings.testMode === true;
            const willEnableTestMode = remoteFields.testMode === undefined
              ? wasTestModeEnabled
              : remoteFields.testMode;
            if (!wasTestModeEnabled && willEnableTestMode) {
              initializeTestModeStorage({ fresh: true });
              _audit('テストモード開始', 'テストモードを開始しました（本番DBとは別の一時領域を使用）', '', { force: true });
            } else if (wasTestModeEnabled && !willEnableTestMode) {
              removeTestModeStorage();
              _audit('テストモード終了', 'テストモードを終了しました（一時データを削除）', '', { force: true });
            } else if (willEnableTestMode) {
              initializeTestModeStorage();
            }
          },
          operation: 'SETTINGS_UPDATE',
          logger: { error: m => slog('ERROR', m) }
        });
        if (result.status !== 200) return json(res, result.status, result.body);
        slog('INFO', 'システム設定を更新しました（ローカルDBに保存、スプレッドシートへは順次同期）');
        const changedKeys = Object.keys(remoteFields);
        if (assetConfig !== undefined) changedKeys.push('assetConfig');
        if (captureDeviceId !== undefined) changedKeys.push('captureDeviceId');
        _audit('設定変更', `運用設定を更新しました（${changedKeys.length ? changedKeys.join('、') : '変更項目なし'}）`, '', { force: true });
        snapshotSettingsBackup('auto'); // 復元用の世代を残す(結果は待たない)
        return json(res, 200, result.body);
      } catch (e) {
        slog('ERROR', '設定の保存に失敗しました', e.message);
        return json(res, 500, {
          ok: false,
          code: 'SETTINGS_UPDATE_FAILED',
          error: '設定を保存できませんでした。時間をおいて再度お試しください。'
        });
      }
    }

    if (method === 'GET' && url.pathname === '/recordings') {
      if (!verifySession(req)) return json(res, 403, { ok: false, error: '認証されていません' });
      const folders = await _listAllRecordingFolders();
      const recordings = [];
      for (const f of folders) {
        const files = await _readRecordingFolderFiles(f.folder);
        if (!files) continue;
        const metaFile = files.find(n => /^rec_.+\.json$/.test(n));
        const meta = metaFile
          ? await _readRecordingMetadata(path.join(f.folder, metaFile))
          : {};
        const streams = {};
        for (const name of files) {
          const m = name.match(/^rec_.+?_cam\.(webm|mp4)$/);
          if (!m) continue;
          const ext = m[1];
          let stat;
          try {
            stat = await fsp.stat(path.join(f.folder, name));
          } catch (e) {
            if (e.code === 'ENOENT') continue;
            throw e;
          }
          if (!streams.cam || ext === 'mp4') streams.cam = { size: stat.size, ext };
        }
        const relFolder = path.relative(REC_DIR, f.folder);
        recordings.push({
          sessionId: f.sessionId,
          createdAt: new Date(f.mtime || Date.now()).toISOString(),
          meta,
          streams,
          folder: relFolder
        });
      }
      recordings.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
      return json(res, 200, { ok: true, recordings });
    }

    if (method === 'DELETE' && url.pathname === '/recordings/old') {
      if (!verifySession(req)) return json(res, 403, { ok: false, error: '認証されていません' });
      // 日数はクエリパラメータ(?days=)で受け取る(管理画面 admin.js:1177 の仕様)。
      // 旧形式(JSONボディ)も後方互換のため引き続き受け付ける。
      let days = 30;
      const queryDays = url.searchParams.get('days');
      if (queryDays !== null) {
        days = Number(queryDays);
      } else {
        const body = await readBody(req);
        if (body) {
          try {
            const parsed = JSON.parse(body);
            if (parsed.days !== undefined) days = Number(parsed.days);
          } catch (_) {
            return json(res, 400, { ok: false, error: 'リクエスト形式が不正です' });
          }
        }
      }
      if (!Number.isFinite(days) || days <= 0) {
        return json(res, 400, { ok: false, error: '日数は1以上の数値で指定してください' });
      }
      const folders = await _listAllRecordingFolders();
      const threshold = Date.now() - days * 86400000;
      let deletedCount = 0;
      for (const f of folders) {
        if (f.mtime && f.mtime < threshold) {
          try { await fsp.rm(f.folder, { recursive: true, force: true }); deletedCount++; }
          catch (e) { slog('WARN', `[Maintenance] 削除失敗: ${f.sessionId} - ${e.message}`); }
        }
      }
      slog('DEBUG', `メンテナンス: ${days}日以上前の録画フォルダを削除 (${deletedCount}件)`);
      _audit('録画一括削除', `${days}日以上前の録画を削除しました（${deletedCount}件）`, '', { force: true });
      return json(res, 200, { ok: true, deletedCount });
    }

    // --- ローカルDBバックアップ ---
    if (method === 'GET' && url.pathname === '/backups') {
      if (!verifySession(req)) return json(res, 403, { ok: false, error: '認証されていません' });
      const backups = await listBackups();
      return json(res, 200, { ok: true, backups, dir: getBackupDir() });
    }

    if (method === 'POST' && url.pathname === '/backups/run') {
      if (!verifySession(req)) return json(res, 403, { ok: false, error: '認証されていません' });
      const result = await runBackup({
        kind: 'manual',
        logger: { info: (m) => slog('INFO', m), warn: (m) => slog('WARN', m) },
        onResult: ({ kind, outcome }) => analyticsLog.record('backup_completed', { kind, outcome })
      });
      if (!result.success) return json(res, 500, { ok: false, error: result.message });
      slog('INFO', `管理画面から手動バックアップを実行しました: ${result.filename}`);
      _audit('バックアップ', `手動バックアップを作成しました（${result.filename}）`, result.filename, { force: true });
      return json(res, 200, { ok: true, filename: result.filename });
    }

    if (method === 'POST' && url.pathname === '/backups/restore') {
      if (!verifySession(req)) return json(res, 403, { ok: false, error: '認証されていません' });

      let body;
      try { body = JSON.parse(await readBody(req)); }
      catch (e) { return json(res, 400, { ok: false, error: 'リクエスト形式が不正です' }); }

      const name = body && typeof body.name === 'string' ? body.name : '';
      const location = body && typeof body.location === 'string' ? body.location : '';
      if (!BACKUP_NAME_RE.test(name) || !['internal', 'external'].includes(location)) {
        return json(res, 400, { ok: false, error: 'バックアップの指定が不正です' });
      }

      if (_restoreInProgress) {
        return json(res, 409, { ok: false, error: '別のデータベース復元が進行中です' });
      }
      _restoreInProgress = true;
      while (_activeMutationRequests > 1) {
        await new Promise(resolve => setTimeout(resolve, 25));
      }

      let prepared;
      try {
        prepared = await prepareDatabaseRestore(name, location, {
          info: (message) => slog('INFO', message),
          warn: (message) => slog('WARN', message)
        });
      } catch (e) {
        _restoreInProgress = false;
        if (e && e.code === 'ENOENT') return json(res, 404, { ok: false, error: 'バックアップファイルが見つかりません' });
        if (e && e.code === 'INVALID_RESTORE_DATABASE') {
          return json(res, 400, { ok: false, error: `このバックアップは復元できません: ${e.message}` });
        }
        slog('ERROR', `DB復元の準備に失敗しました: ${e.message}`);
        return json(res, 500, { ok: false, error: `DB復元の準備に失敗しました: ${e.message}` });
      }
      if (!prepared.success) {
        _restoreInProgress = false;
        return json(res, 409, { ok: false, error: prepared.message });
      }

      slog('WARN', `管理画面からDB復元を開始します: ${name} (復元前バックアップ: ${prepared.safetyBackupFilename})`);
      _audit('バックアップ復元', `バックアップ ${name} から復元を開始しました（復元前バックアップ: ${prepared.safetyBackupFilename}）`, name, { force: true });
      json(res, 202, {
        ok: true,
        restarting: true,
        filename: prepared.filename,
        safetyBackupFilename: prepared.safetyBackupFilename
      });

      setTimeout(() => {
        // バグ修正: server.close() のコールバックは、コネクションが残っていると
        // いつまでも発火せず、復元処理(および後続のprocess.exit)が永遠に完了し
        // ないことがある。タイムアウトを設け、close 完了を待てずとも
        // 一定時間後には強制終了して復元を成立させる（接続先クライアントは
        // サービス再起動でリトライできる）。
        let finalized = false;
        const finalizeRestore = () => {
          if (finalized) return;
          finalized = true;
          try {
            prepared.activate();
            slog('WARN', `DB復元が完了しました: ${prepared.filename}`);
            process.exit(0);
          } catch (e) {
            slog('ERROR', `DB復元に失敗しました。サービスを再起動して復旧します: ${e.message}`);
            // activate()時に例外が出た場合は、タイマーで close 待ちが続かないよう
            // cleanup して終了する（復元中フラグはプロセス終了で解消される）。
            try { prepared.cleanup(); } catch (_) { }
            process.exit(1);
          }
        };
        let restoreTimer = null;
        restoreTimer = setTimeout(() => {
          slog('WARN', 'DB復元: server.close() の完了を待てなかったため強制終了します');
          try { if (server.closeAllConnections) server.closeAllConnections(); } catch (_) { }
          finalizeRestore();
        }, 15000);
        if (restoreTimer.unref) restoreTimer.unref();
        server.close(() => {
          if (restoreTimer) clearTimeout(restoreTimer);
          finalizeRestore();
        });
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      }, 1500);
      return;
    }

    if (method === 'GET' && url.pathname === '/backups/inspect') {
      if (!verifySession(req)) return json(res, 403, { ok: false, error: '認証されていません' });
      const name = url.searchParams.get('name') || '';
      const location = url.searchParams.get('location') || '';
      if (!BACKUP_NAME_RE.test(name)) {
        return json(res, 400, { ok: false, error: '無効なファイル名です' });
      }
      try {
        const result = await inspectBackup(name, location);
        return json(res, 200, { ok: true, name, ...result });
      } catch (e) {
        if (e && e.code === 'ENOENT') return json(res, 404, { ok: false, error: 'バックアップファイルが見つかりません' });
        return json(res, 500, { ok: false, error: 'バックアップの中身を読み取れませんでした: ' + e.message });
      }
    }

    if (method === 'DELETE' && url.pathname === '/backups') {
      if (!verifySession(req)) return json(res, 403, { ok: false, error: '認証されていません' });
      // バグ修正: クライアント(js/admin.js の deleteBackup)は削除対象のファイル名を
      // クエリパラメータ(/backups?name=...)で送信しているが、以前はJSONボディからしか
      // 読んでいなかったため、name が常に undefined になり削除が必ず失敗していた。
      // クエリパラメータを正としつつ、ボディ経由での指定にも後方互換で対応する。
      let name = url.searchParams.get('name') || '';
      let location = url.searchParams.get('location') || '';
      if (!name) {
        const body = await readBody(req);
        try { ({ name, location } = JSON.parse(body || '{}')); name = name || ''; location = location || ''; } catch (e) {
          return json(res, 400, { ok: false, error: 'リクエスト形式が不正です' });
        }
      }
      if (!BACKUP_NAME_RE.test(name)) {
        return json(res, 400, { ok: false, error: '無効なファイル名です' });
      }
      try {
        await fsp.unlink(resolveBackupPath(name, location));
        slog('INFO', `管理画面からバックアップを削除しました: ${name}${location === 'internal' ? '(内部・移行待ち)' : ''}`);
        _audit('バックアップ削除', `バックアップを削除しました（${name}）`, name, { force: true });
        return json(res, 200, { ok: true });
      } catch (e) {
        if (e.code === 'ENOENT') return json(res, 404, { ok: false, error: 'バックアップファイルが見つかりません' });
        slog('ERROR', `バックアップの削除に失敗しました: ${e.message}`);
        return json(res, 500, { ok: false, error: 'バックアップを削除できませんでした' });
      }
    }

    // 保存先ストレージの現在状態（USB/SD検出・空き容量・移行待ち件数）を組み立てる
    async function _buildStorageStatus() {
      const free = await _getFreeDiskBytes();
      const [used, dbBackupsUsed, settingsBackupsUsed] = await Promise.all([
        _dirSize(REC_DIR).catch(() => null),
        _dirSize(getBackupDir()).catch(() => null),
        _dirSize(getSettingsBackupDir()).catch(() => null)
      ]);
      let totalBytes = null;
      try {
        const st = await fsp.statfs(REC_DIR);
        totalBytes = st.blocks * st.bsize;
      } catch (_) { }
      const externalStorage = !!EXTERNAL_ROOT;
      const pendingMigration = await _countPendingInternalMigration();
      const analytics = await analyticsLog.status();
      const storageAllocation = totalBytes ? {
        recordings: { usedBytes: used, targetBytes: Math.floor(totalBytes * 0.60) },
        backups: {
          usedBytes: dbBackupsUsed === null || settingsBackupsUsed === null ? null : dbBackupsUsed + settingsBackupsUsed,
          targetBytes: Math.floor(totalBytes * 0.15)
        },
        reservedBytes: Math.floor(totalBytes * 0.17),
        otherTargetBytes: Math.floor(totalBytes * 0.08)
      } : null;
      return {
        ok: true,
        usingSdCard: _usingSdCard,
        externalStorage,
        externalRoot: EXTERNAL_ROOT,
        recDir: REC_DIR,
        location: externalStorage ? '外部ストレージ（USB / SD）' : '内部ストレージ',
        backupsDir: getBackupDir(),
        settingsBackupsDir: getSettingsBackupDir(),
        freeBytes: free,
        totalBytes,
        recordingsUsedBytes: used,
        analytics,
        storageAllocation,
        lowCapacityThresholdBytes: CAPACITY_MIN_FREE_BYTES,
        // 外部ストレージ使用中に限り意味を持つ値。内部使用中は常に0を返す
        // (すべてのデータがそのまま「内部が正」の状態のため「移行待ち」という概念がない)。
        pendingMigration
      };
    }

    if (method === 'GET' && url.pathname === '/recordings/storage-status') {
      if (!verifySession(req)) return json(res, 403, { ok: false, error: '認証されていません' });
      return json(res, 200, await _buildStorageStatus());
    }

    if (method === 'GET' && url.pathname === '/api/analytics/summary') {
      const result = await handleAnalyticsSummaryRequest({
        req,
        url,
        verifySession,
        analyticsLog,
        onError: error => slog('ERROR', `分析ログの集計に失敗しました: ${error.message}`)
      });
      return json(res, result.status, result.body);
    }

    if (method === 'GET' && url.pathname === '/api/usage/grade-class') {
      const result = await handleGradeClassUsageRequest({
        req,
        method,
        url,
        verifySession,
        lendingAnalytics: {
          summarizeByGradeClass: (from, to) => getOperationalLDB().getGradeClassUsageSummary(from, to)
        },
        onError: error => slog('ERROR', `学年・学級別利用状況の処理に失敗しました: ${error.message}`)
      });
      return json(res, result.status, result.body);
    }

    if (method === 'GET' && url.pathname === '/api/analytics/logs') {
      const result = await handleAnalyticsLogListRequest({
        req,
        url,
        verifySession,
        analyticsLog,
        readSystemLogs: (from, to) => _readRecentRotatedLogs(LOG_FILE, from, to),
        onError: error => slog('ERROR', `分析ログ一覧の取得に失敗しました: ${error.message}`)
      });
      return json(res, result.status, result.body);
    }

    if (method === 'GET' && url.pathname === '/api/board-analytics') {
      const result = await boardAnalyticsApi.handleRequest();
      return json(res, result.status, result.body);
    }

    // 管理画面の「USB/SDを再確認」ボタンからの再検出要求。
    // 通常は30秒ごとの定期検出とudevイベントで自動的に切り替わるが、
    // 「差し込んだのに反映されない」「抜いたのに表示が変わらない」時に
    // 管理者が手動で確認し直すための導線。セッション必須のPOSTのみ受け付け、
    // 再検出後の最新状態を返す（フロントはこれで全表示箇所を即時更新する）。
    if (method === 'POST' && url.pathname === '/storage/rescan') {
      if (!verifySession(req)) return json(res, 403, { ok: false, error: '認証されていません' });
      try {
        await refreshStorageTarget(false);
      } catch (e) {
        slog('ERROR', `管理画面からのストレージ再検出に失敗しました: ${e.message}`);
        return json(res, 500, { ok: false, error: 'ストレージの再検出に失敗しました。サーバーログを確認してください' });
      }
      const status = Object.assign(await _buildStorageStatus(), { migration: _migrateStats });
      // 状態が変わらなかった場合でも、全画面の表示を今すぐ最新へ揃えるため
      // 合図を流す（詳細な値は載せず「再取得して」という合図のみ）。
      _broadcastSse({ type: 'storage_status', source: 'rescan' });
      return json(res, 200, status);
    }

    // 外部USB/SDへの移行などの進捗をリアルタイム表示するためのAPI。
    // storage-status と同じ内容に加えて、現在実行中の移行処理の進捗
    // (_migrateStats) を含む。管理画面はこのAPIを2秒ごとにポーリングする。
    if (method === 'GET' && url.pathname === '/recordings/migration-status') {
      if (!verifySession(req)) return json(res, 403, { ok: false, error: '認証されていません' });
      const base = await _buildStorageStatus();
      return json(res, 200, Object.assign(base, { migration: _migrateStats }));
    }

    if (method === 'GET' && url.pathname === '/storage/diagnostics') {
      if (!verifySession(req)) return json(res, 403, { ok: false, error: '認証されていません' });
      // 外部ストレージが見つからないとき、ログだけ強化させても
      // 画面からは原因が分からない状態でした。各候補を「なぜ却下されたか」
      // 付きで返すことで、マーカーの設置漏れなどをその場で特定できるようにします。
      try {
        const rows = await externalStorage.inspectDetection();
        return json(res, 200, {
          ok: true,
          usingExternal: !!EXTERNAL_ROOT,
          externalRoot: EXTERNAL_ROOT || '',
          candidates: rows
        });
      } catch (e) {
        slog('ERROR', `外部ストレージの診断に失敗しました: ${e.message}`);
        return json(res, 500, { ok: false, error: '診断情報の取得に失敗しました' });
      }
    }

    // 検出されたがマーカーが無いボリュームに、設置指示を出すためのAPI。
    // (設定ウィザードに代わる、ブラウザから完結する手段)
    if (method === 'POST' && url.pathname === '/storage/mark') {
      if (!verifySession(req)) return json(res, 403, { ok: false, error: '認証されていません' });
      const body = await readBody(req);
      let target;
      try { target = (JSON.parse(body) || {}).root; } catch (_) { target = ''; }
      if (!target) return json(res, 400, { ok: false, error: '対象の保存先を指定してください' });

      // ユーザー指定の任意の場所にファイルを作らせないため、
      // 実際に検出候補として含まれているかを必ず確認します。
      let allowed = null;
      try {
        const rows = await externalStorage.inspectDetection();
        allowed = rows.find(r => r.root === target) || null;
      } catch (e) {
        return json(res, 500, { ok: false, error: '対象の検証に失敗しました' });
      }
      if (!allowed) return json(res, 400, { ok: false, error: '指定された保存先は検出候補に含まれていません' });
      if (!allowed.dirValid) return json(res, 400, { ok: false, error: '指定された保存先が存在しないかディレクトリではありません' });

      const markerPath = path.join(target, '.device-lending-storage');
      try {
        await fsp.writeFile(markerPath, '本ボリュームをデータの保存先として使用します。\n', 'utf8');
        slog('INFO', `外部ストレージのマーカーを設置しました: ${target}`);
        // 設置直後に再検出まで走らせて、すぐ反映させる。
        await refreshStorageTarget(false);
        return json(res, 200, { ok: true, root: target });
      } catch (e) {
        slog('ERROR', `マーカーの設置に失敗しました (${target}): ${e.message}`);
        return json(res, 500, { ok: false, error: 'マーカーを設置できませんでした。書き込み権限を確認してください' });
      }
    }


    if (method === 'GET' && url.pathname.startsWith('/recording/')) {
      const queryToken = url.searchParams.get('token');
      if (!verifySession(req, queryToken)) {
        return json(res, 403, { ok: false, error: '認証されていません' });
      }
      const id = sanitize(url.pathname.replace('/recording/', ''));
      const folder = await findRecordingFolder(id) || getRecordingStorageDir();
      const candidates = [
        { path: path.join(folder, `rec_${id}_cam.mp4`), mime: 'video/mp4' },
        { path: path.join(folder, `rec_${id}_cam.webm`), mime: 'video/webm' },
      ];
      const found = candidates.find(c => fs.existsSync(c.path));
      if (!found) return json(res, 404, { ok: false, error: 'ファイルが見つかりません' });
      const { path: filepath, mime: contentType } = found;
      const stat = await fsp.stat(filepath);
      const fileSize = stat.size;
      const range = req.headers.range;
      if (range) {
        const parts = range.replace(/bytes=/, '').split('-');
        let start, end;
        if (parts[0] === '' && parts[1]) {
          // 末尾指定 (bytes=-N): 末尾Nバイト
          const n = parseInt(parts[1], 10);
          start = Math.max(0, fileSize - n);
          end = fileSize - 1;
        } else {
          start = parseInt(parts[0], 10);
          end = parts[1] ? Math.min(parseInt(parts[1], 10), fileSize - 1) : fileSize - 1;
        }
        if (isNaN(start) || isNaN(end) || start < 0 || start >= fileSize || end < start || end >= fileSize) {
          res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
          res.end();
          return;
        }
        const chunksize = end - start + 1;
        const file = fs.createReadStream(filepath, { start, end });
        file.on('error', () => { try { res.destroy(); } catch (_) { } });
        res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${fileSize}`, 'Accept-Ranges': 'bytes', 'Content-Length': chunksize, 'Content-Type': contentType });
        file.pipe(res);
      } else {
        res.writeHead(200, { 'Content-Length': fileSize, 'Content-Type': contentType });
        const stream = fs.createReadStream(filepath);
        stream.on('error', () => { try { res.destroy(); } catch (_) { } });
        stream.pipe(res);
      }
      return;
    }


    if (method === 'GET' && url.pathname === '/api/assets') {
      try {
        const files = (await fsp.readdir(ASSETS_DIR)).filter(name => !isTemporaryAssetName(name));

        const local = await readLocalConfig();
        const assetConfig = local.assetConfig || {};

        const assets = await Promise.all(files.map(async f => {
          const stats = await fsp.stat(path.join(ASSETS_DIR, f));
          return {
            name: f,
            size: stats.size,
            mtime: stats.mtime,
            enabled: assetConfig[f] !== false
          };
        }));
        return json(res, 200, { ok: true, assets });
      } catch (e) {
        slog('ERROR', 'アセット一覧の取得に失敗しました', e.message);
        return json(res, 500, { ok: false, error: 'アセット一覧を取得できませんでした。' });
      }
    }

    if (method === 'POST' && url.pathname === '/api/assets/toggle') {
      if (!verifySession(req)) return json(res, 403, { ok: false, error: '認証されていません' });
      const body = await readBody(req);
      let incoming;
      try {
        incoming = JSON.parse(body);
      } catch (_) {
        return json(res, 400, { ok: false, error: 'リクエストのJSON形式が不正です' });
      }
      if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
        return json(res, 400, { ok: false, error: 'リクエストの形式が不正です' });
      }
      const { name, enabled } = incoming;
      if (typeof name !== 'string' || name.trim() === '') {
        return json(res, 400, { ok: false, error: 'ファイル名が必要です' });
      }
      if (['__proto__', 'constructor', 'prototype'].includes(name)) {
        return json(res, 400, { ok: false, error: 'ファイル名が不正です' });
      }
      if (typeof enabled !== 'boolean') {
        return json(res, 400, { ok: false, error: '有効状態は true または false で指定してください' });
      }
      try {
        await withSettingsTransactionLock(async () => {
          const local = await readLocalConfig();
          if (!local.assetConfig) local.assetConfig = {};
          local.assetConfig[name] = enabled;
          await writeLocalConfig(local);
        });
        slog('DEBUG', `アセットの状態を更新しました: ${name} (${enabled ? 'ON' : 'OFF'})`);
        return json(res, 200, { ok: true });
      } catch (e) {
        slog('ERROR', 'アセット設定の更新に失敗しました', e.message);
        return json(res, 500, { ok: false, error: 'アセット設定を更新できませんでした。' });
      }
    }

    if (method === 'POST' && url.pathname === '/api/assets/upload') {
      if (!verifySession(req)) return json(res, 403, { ok: false, error: '認証されていません' });
      const rawNameDecoded = safeDecodePath(req.headers['x-filename'] || 'upload_' + Date.now());
      if (!rawNameDecoded.ok) return json(res, 400, { ok: false, error: 'ファイル名のエンコードが不正です' });
      const rawName = rawNameDecoded.value;
      const ext = path.extname(rawName).toLowerCase();
      // 精査: 拡張子を許可リストで制限する。/assets/:name は拡張子に応じて
      // Content-Type を決めており(未知の拡張子はoctet-streamへフォールバックする
      // ため実害は小さいが)、想定外のファイル種別(.html等)がここから
      // アセット配信ディレクトリに置かれること自体を防いでおく方が安全。
      const ALLOWED_ASSET_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.webm', '.mp4']);
      if (!ALLOWED_ASSET_EXTS.has(ext)) {
        return json(res, 400, { ok: false, error: `対応していないファイル形式です(${ext || '拡張子なし'})。画像(png/jpg/webp/gif/svg)または動画(webm/mp4)のみアップロードできます。` });
      }
      const base = path.basename(rawName, ext);
      let sanitizedBase = sanitize(base);
      if (!sanitizedBase) sanitizedBase = 'asset_' + Date.now();
      const filename = sanitizedBase + ext;
      const filepath = path.join(ASSETS_DIR, filename);
      const tempPath = path.join(ASSETS_DIR, `._upload_${crypto.randomBytes(12).toString('hex')}.tmp`);
      try {
        await writeRequestBodyToFile(req, tempPath, MAX_VIDEO_SIZE);
        await fsp.rename(tempPath, filepath);
      } catch (e) {
        try {
          await fsp.unlink(tempPath);
        } catch (cleanupError) {
          if (cleanupError.code !== 'ENOENT') {
            slog('ERROR', `アセットアップロードの一時ファイルを削除できません: ${cleanupError.message}`);
            return json(res, 500, {
              ok: false,
              code: 'ASSET_UPLOAD_CLEANUP_FAILED',
              error: 'アップロードに失敗し、一時ファイルの整理にも失敗しました。管理者に連絡してください。'
            });
          }
        }
        if (e.code === 'UPLOAD_ABORTED') {
          slog('WARN', 'アセットアップロードがクライアントにより中断されました');
          return;
        }
        if (e.status === 413) {
          return json(res, 413, { ok: false, code: 'UPLOAD_TOO_LARGE', error: 'アップロードできるファイルサイズの上限を超えています。' });
        }
        slog('ERROR', `アセットアップロードに失敗しました: ${e.message}`);
        return json(res, 500, { ok: false, error: 'アセットをアップロードできませんでした。' });
      }
      slog('DEBUG', `アセットをアップロードしました: ${filename}`);
      return json(res, 200, { ok: true, filename });
    }

    if (method === 'DELETE' && url.pathname.startsWith('/api/assets/')) {
      if (!verifySession(req)) return json(res, 403, { ok: false, error: '認証されていません' });
      const nameDecoded = safeDecodePath(url.pathname.replace('/api/assets/', ''));
      if (!nameDecoded.ok) return json(res, 400, { ok: false, error: 'ファイル名のエンコードが不正です' });
      const name = nameDecoded.value;
      if (!isPathSafe(ASSETS_DIR, name)) {
        return json(res, 403, { ok: false, error: 'Access denied' });
      }
      const filepath = path.join(ASSETS_DIR, name);

      if (fs.existsSync(filepath)) {
        await fsp.unlink(filepath);
        slog('DEBUG', `アセットを削除しました: ${name}`);
        return json(res, 200, { ok: true });
      }
      return json(res, 404, { ok: false, error: 'ファイルが見つかりません' });
    }

    if (method === 'GET' && url.pathname.startsWith('/assets/')) {
      const name = url.pathname.replace('/assets/', '');
      if (isTemporaryAssetName(name)) return json(res, 404, { ok: false, error: 'ファイルが見つかりません' });
      if (!isPathSafe(ASSETS_DIR, name)) return json(res, 403, { ok: false, error: 'アクセスが拒否されました' });
      const filepath = path.join(ASSETS_DIR, name);

      if (fs.existsSync(filepath) && fs.statSync(filepath).isFile()) {
        const ext = path.extname(filepath).toLowerCase();
        const mimes = {
          '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
          '.webp': 'image/webp', '.gif': 'image/gif',
          '.svg': 'image/svg+xml; charset=utf-8',
          '.webm': 'video/webm', '.mp4': 'video/mp4'
        };
        const contentType = mimes[ext] || 'application/octet-stream';
        const headers = { 'Content-Type': contentType };
        // アップロードされたSVGを同一オリジンで直接開いた場合に、埋め込まれた
        // スクリプトが管理画面のセッションで実行されるのを防ぐ。
        // sandbox はスクリプトを無効化しつつ、画像としての表示は維持する。
        if (ext === '.svg') headers['Content-Security-Policy'] = "sandbox; default-src 'none'; style-src 'unsafe-inline'";
        res.writeHead(200, headers);
        const stream3 = fs.createReadStream(filepath);
        stream3.on('error', () => { try { res.destroy(); } catch (_) { } });
        stream3.pipe(res);
        return;
      }
      return json(res, 404, { ok: false, error: '見つかりません' });
    }

    if (method === 'OPTIONS' && url.pathname === '/api/gas') {
      setCors(res);
      res.writeHead(204);
      res.end();
      return;
    }

    if (method === 'GET' && url.pathname === '/api/gas') {
      const params = new URL(req.url, 'http://localhost');
      const action = params.searchParams.get('action');
      if (!action) return json(res, 400, { ok: false, error: 'action が必要です' });

      // 認証なしで GET を許すのは、個人情報を含まないキオスク用参照処理だけ。
      // 書き込み系を GET で許すと、URL を読み込んだだけで貸出・返却が
      // 実行できてしまう（CSRF）。管理者セッションがある場合は従来どおり
      // どちらのメソッドでも実行できる。
      const GAS_SAFE_GET_ACTIONS = new Set([
        'getKioskLoans', 'getKioskFailures', 'getAvailableDevice'
      ]);
      const sessionOk = verifySession(req);
      if (!GAS_SAFE_GET_ACTIONS.has(action) && !sessionOk) {
        return json(res, 403, { ok: false, error: '認証が必要です' });
      }

      if (LOCAL_ACTIONS.has(action)) {
        const actionParams = {};
        params.searchParams.forEach((value, key) => {
          if (key !== 'action') actionParams[key] = value;
        });
        try {
          const result = callLocalAction(action, actionParams, { sessionVerified: sessionOk });
          // 管理画面の「運用設定」タブで表示するメール送信状況(生徒本人宛)を付与する。
          // ローカル getSettings はDBのみを返すため、ここで /settings と同様の
          // emailStatus を合成する（これがないと renderEmailStatusBox が常に空になる）。
          // 管理者セッション中の取得に限定する（未認証からは教員宛メール設定を出さない）。
          if (action === 'getSettings' && result && result.settings) {
            if (!sessionOk) {
              delete result.settings.notifyEmailAddress;
              delete result.settings.teacherReportAddress;
            } else {
              try {
                const queueStatus = LDB.getEmailQueueStatus();
                result.settings.emailStatus = {
                  gasConfigured: !!(GAS_URL && SYNC_TOKEN),
                  pending: queueStatus.pending,
                  sent: queueStatus.sent,
                  failing: queueStatus.failing,
                  lastError: queueStatus.lastError
                };
              } catch (e) {
                result.settings.emailStatus = null;
              }
            }
          }
          return json(res, 200, result);
        } catch (e) {
          slog('ERROR', `[local:${action}] エラー: ${e.message}`);
          return json(res, 200, { success: false, message: 'サーバーエラー: ' + e.message });
        }
      }

      if (!GAS_URL) {
        return json(res, 503, { success: false, message: GAS_URL_ERROR || 'GAS_URLが未設定のためスプレッドシート連携は無効です' });
      }
      // ローカル未対応のアクション(sendTestEmailなど)は引き続きGASへ転送する。
      const target = new URL(GAS_URL);
      params.searchParams.forEach((value, key) => {
        if (key !== 'action') target.searchParams.set(key, value);
      });
      const GAS_PASSCODE_ACTIONS = new Set(['clearData', 'addBlacklist', 'removeBlacklist', 'updateSettings', 'sendTestEmail']);
      if (GAS_PASSCODE_ACTIONS.has(action)) {
        // バグ修正: 以前は本物の管理者パスワード(ADMIN_PASSWORD)をGASへ送っていた。
        // GAS側(verifyPasscodeWithLockout)は「非空であること」しか検証しないため、
        // 実パスワードを外部サービスへ送る必要はない。認証済みの証としての
        // 役割だけを固定値で果たす。実パスワードは決して外部へ送出しない。
        target.searchParams.set('passcode', GAS_PROXY_PASSCODE);
      }
      target.searchParams.set('action', action);
      return proxyToGas(req, res, target.toString(), undefined);
    }

    if (method === 'POST' && url.pathname === '/api/gas') {
      const body = await readBody(req);
      let parsedBody;
      try {
        parsedBody = JSON.parse(body);
      } catch {
        return json(res, 400, { ok: false, error: 'リクエスト形式が不正です' });
      }
      if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
        return json(res, 400, { ok: false, error: 'リクエスト形式が不正です' });
      }
      const action = typeof parsedBody.action === 'string' ? parsedBody.action : '';
      if (!action.trim()) return json(res, 400, { ok: false, error: 'action が必要です' });

      const GAS_UNSAFE_POST_ACTIONS = new Set([
        'clearData', 'addBlacklist', 'removeBlacklist', 'updateSettings', 'sendTestEmail',
        'forceReturnLoan', 'editHistoryEntry', 'deleteHistoryEntry', 'updateUser', 'deleteUser',
        // バグ修正: 故障の登録・解除は管理操作であり認証が必要だが、
        // このセットへの登録漏れにより未認証でも実行できてしまっていた。
        'addFailure', 'resolveFailure'
      ]);
      const sessionOk = verifySession(req);
      if (ADMIN_READ_ACTIONS.has(action) && !sessionOk) {
        return json(res, 403, { ok: false, error: '認証が必要です' });
      }
      if (GAS_UNSAFE_POST_ACTIONS.has(action) && !sessionOk) {
        return json(res, 403, { ok: false, error: '認証が必要です' });
      }
      // バグ修正: ローカルDB未対応のアクション(syncFromLocal / sendUserActionEmail 等)は
      // GASへ転送されるため、未認証のまま実行されると管理者操作を肩代わり実行できて
      // しまう（スプレッドシートへ書き込み・学内メール送信が可能になる）。
      // LOCAL_ACTIONS に含まれるものはキオスク画面から認証なしで使う正当な操作なので、
      // ここでは「ローカル未対応＝GAS転送＝管理者専用」としてセッションを必須にする。
      if (!LOCAL_ACTIONS.has(action) && !sessionOk) {
        return json(res, 403, { ok: false, error: '認証が必要です' });
      }

      if (LOCAL_ACTIONS.has(action)) {
        const actionParams = Object.assign({}, parsedBody);
        delete actionParams.action;
        if (action === 'checkoutCommit' && actionParams.adminRecovery === true && !sessionOk) {
          return json(res, 403, { ok: false, error: '貸出の復旧には管理者ログインが必要です' });
        }
        // テストモードはArduino未接続でも貸出フローの確認を行えるようにする
        // （実際の解錠可否は /arduino/open 側で判定する）。
        if (['checkoutPrepare', 'checkoutAuto', 'checkout'].includes(action) && !_serialReady && !isTestModeEnabled()) {
          return json(res, 503, {
            success: false,
            code: 'arduino_disconnected',
            message: '扉の施錠装置(Arduino)に接続できないため、新しい貸出を開始できません。接続が戻ってからもう一度お試しください。'
          });
        }
        if (action === 'clearData' && actionParams.target === 'history') {
          const loans = getOperationalLDB().getLoans().loans || [];
          if (loans.length > 0) {
            return json(res, 409, { success: false, message: '貸出中または準備中の記録があるため、履歴を削除できません。' });
          }
          if (!isTestModeEnabled()) {
            const safetyBackup = await runBackup({
              kind: 'manual',
              logger: { info: (message) => slog('INFO', message), warn: (message) => slog('WARN', message) },
              onResult: ({ kind, outcome }) => analyticsLog.record('backup_completed', { kind, outcome })
            });
            if (!safetyBackup.success) {
              return json(res, 503, {
                success: false,
                message: `削除前の安全バックアップを作成できなかったため、履歴は削除していません: ${safetyBackup.message}`
              });
            }
            slog('WARN', `全履歴削除前の安全バックアップを作成しました: ${safetyBackup.filename}`);
          }
        }
        try {
          const result = callLocalAction(action, actionParams, { sessionVerified: sessionOk });
          if (LOCAL_WRITE_ACTIONS.has(action) && !isTestModeEnabled()) {
            analyticsLog.record('local_action', {
              action,
              outcome: result && result.success === false ? 'failure' : 'success'
            });
          }
          return json(res, 200, result);
        } catch (e) {
          if (LOCAL_WRITE_ACTIONS.has(action) && !isTestModeEnabled()) {
            analyticsLog.record('local_action', { action, outcome: 'failure' });
          }
          slog('ERROR', `[local:${action}] エラー: ${e.message}`);
          return json(res, 200, { success: false, message: 'サーバーエラー: ' + e.message });
        }
      }

      if (!GAS_URL) {
        return json(res, 503, { success: false, message: GAS_URL_ERROR || 'GAS_URLが未設定のためスプレッドシート連携は無効です' });
      }
      // ローカル未対応のアクション(sendTestEmailなど)は引き続きGASへ転送する。
      let modifiedBody = body;
      if (GAS_UNSAFE_POST_ACTIONS.has(action)) {
        // 管理者パスワード(ADMIN_PASSWORD)そのものをGASへ送るのは避け、
        // 「サーバー側で認証済み」の証として固定値のプロキシパスコードを使う。
        // GAS側は非空検証のみのため、実パスワードは外部へ送出しない。
        parsedBody.passcode = GAS_PROXY_PASSCODE;
        modifiedBody = JSON.stringify(parsedBody);
      }
      return proxyToGas(req, res, GAS_URL, modifiedBody);
    }

    if (method === 'GET' && url.pathname === '/api/security-status') {
      if (!verifySession(req)) return json(res, 403, { ok: false, error: '認証されていません' });
      return json(res, 200, {
        ok: true,
        adminPasswordIsDefault: ADMIN_PASSWORD_IS_INITIAL,
      });
    }

    // 管理画面トップで一目確認できる統合ヘルスチェック。専門知識がなくても
    // 「今日も正常に動いているか」を一箇所で判断できるようにするためのもの。
    // 個々の詳細情報は既存のエンドポイント(/api/security-status, /backups,
    // /api/gas?action=getSettings 等)にもあるが、それらを毎回開かなくても
    // 済むよう、ここで警告が必要なものだけをまとめて返す。
    if (method === 'GET' && url.pathname === '/api/health-status') {
      if (!verifySession(req)) return json(res, 403, { ok: false, error: '認証されていません' });

      const warnings = [];

      // 1. 管理者パスワードが初期値のまま
      const adminPasswordIsDefault = ADMIN_PASSWORD_IS_INITIAL;
      if (adminPasswordIsDefault) {
        warnings.push({
          level: 'warning',
          code: 'default_admin_password',
          message: '管理者パスワードが初期値のままです。「運用設定」タブから変更してください。'
        });
      }

      if (GAS_URL_ERROR) {
        warnings.push({
          level: 'warning',
          code: 'gas_configuration',
          message: GAS_URL_ERROR + 'ローカルの貸出・返却は利用できますが、スプレッドシート同期とGAS経由のメールは停止しています。'
        });
      }

      // 2. スプレッドシート同期が有効なのに失敗が続いている
      //    (ローカルDBの主要データが全て空になったことによる安全停止は、
      //    連続失敗回数を待たずに即座に警告する)
      const syncEnabled = !!(GAS_URL && SYNC_TOKEN);
      const syncStatus = getSyncStatus();
      if (syncEnabled && syncStatus.empty_sync_blocked) {
        warnings.push({
          level: 'warning',
          code: 'sync_blocked_empty',
          message: syncStatus.last_error || 'ローカルDBの主要データが空になっているため、スプレッドシートへの同期を安全のため中断しています。'
        });
      } else if (syncEnabled && syncStatus.consecutive_failures >= 3) {
        const syncError = syncStatus.last_error || '不明';
        const syncAdvice = /HTTP 503/i.test(syncError)
          ? 'GASまたは通信経路からHTTP 503が返されています。GASの実行履歴と通信状態を確認してください。'
          : '表示されたエラーに応じてGAS_URL、SYNC_TOKEN、GAS側の実行履歴を確認してください。';
        warnings.push({
          level: 'warning',
          code: 'sync_failing',
          message: `スプレッドシートへの同期が${syncStatus.consecutive_failures}回連続で失敗しています(直近のエラー: ${syncError})。貸出・返却自体には影響ありませんが、スプレッドシート上のデータが古いままになっています。${syncAdvice}`
        });
      }

      // 3. DBバックアップが直近作成されていない(24時間以上前、または一度もない)
      let backupWarningNeeded = false;
      let latestBackupAt = null;
      try {
        const backups = await listBackups();
        if (backups.length === 0) {
          backupWarningNeeded = true;
        } else {
          latestBackupAt = backups[0].createdAt;
          const ageMs = Date.now() - new Date(latestBackupAt).getTime();
          if (ageMs > 24 * 60 * 60 * 1000) backupWarningNeeded = true;
        }
      } catch (e) {
        backupWarningNeeded = true;
      }
      if (backupWarningNeeded) {
        warnings.push({
          level: 'warning',
          code: 'backup_stale',
          message: latestBackupAt
            ? `直近のDBバックアップが24時間以上前(${latestBackupAt})です。サーバーが起動し続けているか確認してください。`
            : 'DBバックアップがまだ一度も作成されていません。サーバーを起動してから6時間ほどお待ちいただくか、「バックアップ」タブから今すぐ実行できます。'
        });
      }

      // 4. Arduino未接続
      if (!_serialReady) {
        warnings.push({
          level: 'info',
          code: 'arduino_disconnected',
          message: 'Arduino(施錠装置)が未接続です。新しい貸出は安全のため開始できません。返却は実物を棚に戻したことを確認してから手動記録してください。'
            + ' 確認事項: ①USBケーブル(データ通信対応)で接続 ②Linuxでは dialoutグループにユーザーが属しているか'
            + ' (sudo usermod -aG dialout $(whoami) の後、ログアウト→再ログイン) ③互換基板(CH340等)はドライバが必要 ④多重接続時はSERIAL_PORTを指定'
        });
      }

      _doorHealth.getIssues().forEach(issue => {
        warnings.push({
          level: 'danger',
          code: 'door_unlock_failed',
          message: `${issue.deviceId}の扉の開放を確認できませんでした（${issue.detectedAt}）。${issue.reason}。扉・鍵・Arduinoを確認し、実際に開くことを確認してください。`
        });
      });

      const ntpSynchronized = await new Promise(resolve => {
        child_process.execFile('timedatectl', ['show', '--property=NTPSynchronized', '--value'], { timeout: 1500 }, (error, stdout) => {
          resolve(error ? '' : String(stdout || '').trim());
        });
      });
      if (ntpSynchronized === 'no') {
        warnings.push({
          level: 'warning',
          code: 'time_unsynchronized',
          message: 'パソコンの時刻がインターネット時刻とまだ同期していません。貸出・返却は継続できますが、貸出期限や記録時刻がずれる可能性があります。ネットワーク復帰後に同期を待ち、日付と時刻が正しいことを確認してください。'
        });
      }

      // 4.5 キオスク画面（ブラウザ）の短時間連続クラッシュ
      // kiosk-autostart.sh（スーパーバイザー）がブラウザの異常終了を自動復旧
      // しており、15分以内に3回以上発生した場合のみ警告ファイルを作成する。
      // 長時間安定稼働後はスクリプト側で解除されるため、ここでは古い警告
      // （24時間以上前の最終クラッシュ）は表示しない。
      try {
        const crashWarnPath = path.join(__dirname, 'logs', 'kiosk-crash-warning.json');
        if (fs.existsSync(crashWarnPath)) {
          const crashWarn = JSON.parse(fs.readFileSync(crashWarnPath, 'utf8'));
          const ageMs = Date.now() - new Date(crashWarn.lastCrashAt).getTime();
          if (Number.isFinite(ageMs) && ageMs < 24 * 60 * 60 * 1000) {
            warnings.push({
              level: 'danger',
              code: 'kiosk_browser_crashing',
              message: `キオスク画面（ブラウザ）が短時間に${crashWarn.crashCount || '?'}回異常終了し、自動復旧を繰り返しています（直近: ${crashWarn.lastCrashAt || '不明'}）。貸出・返却の記録は保護されていますが、端末が不安定な状態です。メモリ不足・ディスク full・Chromium の更新や拡張機能の干渉、ハードウェアの不調を確認してください。詳細は logs/kiosk.log を参照してください。`
            });
          }
        }
      } catch (e) {
        slog('WARN', `キオスク異常終了の警告情報を読み込めませんでした: ${e.message}`);
      }

      if (_cameraStatus.state === 'error') {
        warnings.push({
          level: 'info',
          code: 'camera_unavailable',
          message: `キオスクカメラを利用できません。貸出・返却は継続できますが、録画やカメラによる確認はできません。${_cameraStatus.message ? ` 詳細: ${_cameraStatus.message}` : ''}`
        });
      }

      // リモート設定の承認待ち
      try {
        const pendingRemote = RemoteSettings.pendingCount();
        if (pendingRemote > 0) {
          warnings.push({
            level: 'info',
            code: 'remote_settings_pending',
            message: `遠隔から設定変更の依頼が${pendingRemote}件届いています（未承認）。「リモート設定」タブで差分を確認し、承認または却下してください。承認するまで設定は変わりません。`
          });
        }
      } catch (e) { /* 補助表示のため失敗しても無視 */ }

      // 5. 通知メール・先生向けレポートの状態
      // 実際のメール送信・スケジュール判定はすべてGAS側(Code.gs)が行うため、
      // ローカル側で有効にしていても、スプレッドシート同期(SYNC_TOKEN)が
      // 使えていないとGAS側に設定が伝わらず、実際には機能しない。
      let settings = null;
      try { settings = getCurrentSettings(); } catch (e) { settings = null; }
      if (settings) {
        const notifyOff = !settings.notifyEmailEnabled;
        const reportOff = !settings.teacherReportEnabled;
        if (notifyOff && reportOff) {
          warnings.push({
            level: 'info',
            code: 'notifications_disabled',
            message: '故障・延滞などの通知メール、および先生向け定期レポートがどちらも無効です。「運用設定」タブから有効にすると、異常が起きた時に自動でメールが届くようになります。'
          });
        } else if (!syncEnabled) {
          warnings.push({
            level: 'warning',
            code: 'notifications_need_sync',
            message: '通知メールまたは先生向けレポートが有効になっていますが、スプレッドシート同期用のトークンが生成できていないため、実際にはメールが送信されません。サーバーを再起動しても解消しない場合は、config.envの書き込み権限を確認してください。'
          });
        }
      }

      return json(res, 200, {
        ok: true,
        healthy: warnings.length === 0,
        warnings,
        checkedAt: new Date().toISOString()
      });
    }

    if (method === 'POST' && url.pathname === '/api/admin-trigger') {
      const now = Date.now();
      if (_adminTriggerState.lockedUntil > now) {
        return json(res, 429, {
          ok: false,
          state: 'locked',
          lockMs: _adminTriggerState.lockedUntil - now
        });
      }

      let parsed;
      let body;
      try {
        body = await readBody(req);
        parsed = JSON.parse(body);
      } catch (_) {
        return json(res, 400, { ok: false, error: 'JSON形式が不正です' });
      }
      const tap = parsed && parsed.tap;
      if (!ALL_DEVICES.includes(tap)) {
        return json(res, 400, { ok: false, error: '未知の端末IDです' });
      }

      if (now - _adminTriggerState.updatedAt > ADMIN_TRIGGER_TIMEOUT_MS) {
        _adminTriggerState.progress = 0;
        _adminTriggerState.updatedAt = 0;
      }

      if (tap === ADMIN_DEVICE_SEQUENCE[_adminTriggerState.progress]) {
        _adminTriggerState.progress++;
        _adminTriggerState.updatedAt = now;
        if (_adminTriggerState.progress >= ADMIN_DEVICE_SEQUENCE.length) {
          _adminTriggerState.progress = 0;
          _adminTriggerState.failures = 0;
          _adminTriggerState.updatedAt = 0;
          void writeAuditLog('admin_trigger_matched', '隠しタップ順が一致しました', tap)
            .catch(error => slog('WARN', `管理者タップの監査ログ書き込みに失敗しました: ${error.message || error}`));
          return json(res, 200, { ok: true, state: 'match' });
        }
        return json(res, 200, { ok: true, state: 'progress' });
      }

      const hadProgress = _adminTriggerState.progress > 0;
      _adminTriggerState.progress = 0;
      _adminTriggerState.updatedAt = 0;
      if (!hadProgress) {
        return json(res, 200, { ok: true, state: 'miss' });
      }

      _adminTriggerState.failures++;
      if (_adminTriggerState.failures >= ADMIN_TRIGGER_MAX_FAILURES) {
        const lockMs = ADMIN_TRIGGER_LOCK_MS;
        _adminTriggerState.lockedUntil = now + lockMs;
        _adminTriggerState.failures = 0;
        void writeAuditLog('admin_trigger_locked', '連続失敗により管理者タップを一時停止しました', tap)
          .catch(error => slog('WARN', `管理者タップの監査ログ書き込みに失敗しました: ${error.message || error}`));
        return json(res, 429, { ok: false, state: 'locked', lockMs });
      }

      void writeAuditLog('admin_trigger_failed', '隠しタップ順が一致しませんでした', tap)
        .catch(error => slog('WARN', `管理者タップの監査ログ書き込みに失敗しました: ${error.message || error}`));
      return json(res, 200, { ok: true, state: 'miss' });
    }

    if (method === 'GET' && url.pathname === '/api/audit') {
      if (!verifySession(req)) return json(res, 403, { ok: false, error: '認証されていません' });
      if (!fs.existsSync(AUDIT_FILE)) return json(res, 200, { ok: true, logs: [] });
      const raw = await fsp.readFile(AUDIT_FILE, 'utf8');
      const logs = raw.trim().split('\n').filter(Boolean).map(l => {
        try { return JSON.parse(l); } catch { return { raw: l }; }
      }).reverse();
      return json(res, 200, { ok: true, logs });
    }

    if (method === 'POST' && url.pathname === '/api/audit') {
      if (!verifySession(req)) return json(res, 403, { ok: false, error: '認証されていません' });
      if (isTestModeEnabled()) {
        return json(res, 200, { ok: true, skipped: true, reason: 'テストモード中は監査ログを保存しません' });
      }
      const body = await readBody(req);
      const auditWriter = (action, detail, target) => writeAuditLog(action, detail, target);
      const result = await handleAuditWriteRequest({
        body,
        writeAuditLog: auditWriter,
        onError: error => slog('ERROR', `監査ログの書き込みに失敗しました: ${error.message || error}`)
      });
      if (result.audit) {
        slog('INFO', `監査: ${result.audit.action} ${result.audit.detail}`);
      }
      return json(res, result.status, result.body);
    }



    if (method === 'DELETE' && url.pathname === '/api/audit/clear') {
      if (!verifySession(req)) return json(res, 403, { ok: false, error: '認証されていません' });
      if (fs.existsSync(AUDIT_FILE)) {
        await fsp.truncate(AUDIT_FILE, 0);
      }
      slog('INFO', '管理者が操作ログをクリアしました');
      // クリアした事実自体は新しい操作ログとして残す（証跡の空白を作らない）。
      _audit('操作ログ削除', '管理者が操作ログをクリアしました', '', { force: true });
      return json(res, 200, { ok: true });
    }

    if (url.pathname === '/api/remote-settings' || url.pathname.startsWith('/api/remote-settings/')) {
      if (!verifySession(req)) return json(res, 403, { ok: false, error: '認証されていません' });
      const rsBody = method === 'POST' ? await readBody(req) : '';
      const rsResult = await remoteSettingsApi.handle(method, url.pathname, rsBody);
      return json(res, rsResult.status, rsResult.body);
    }

    if (method === 'POST' && url.pathname === '/api/settings/import') {
      if (!verifySession(req)) return json(res, 403, { ok: false, error: '認証されていません' });
      const body = await readBody(req);
      let incoming;
      try {
        incoming = JSON.parse(body);
      } catch (_) {
        return json(res, 400, { ok: false, error: '設定データのJSON形式が不正です' });
      }
      if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
        return json(res, 400, { ok: false, error: '設定データの形式が不正です' });
      }
      const { assetConfig, captureDeviceId, isKiosk, settingsUpdatedAt, settingsUpdatedBy, ...remoteFields } = incoming;
      const result = await applySettingsTransaction({
        assetConfig,
        captureDeviceId,
        remoteSettings: remoteFields,
        readLocalConfig,
        writeLocalConfig,
        getSettings: () => getCurrentSettings(true),
        applySettings: settings => pushSettingsLocal(settings, '教室PC(インポート)'),
        createSafetyBackup: async (settings, local) => {
          const backup = await saveSettingsBackup({
            ...settings,
            assetConfig: local.assetConfig || {},
            captureDeviceId: local.captureDeviceId || ''
          }, {
            kind: 'auto',
            logger: { info: m => slog('INFO', m), warn: m => slog('WARN', m) }
          });
          if (!backup.success) return backup;
          const prune = await pruneOldSettingsBackups({
            logger: { info: m => slog('INFO', m), warn: m => slog('WARN', m) }
          });
          if (!prune.success) slog('WARN', '設定インポート前バックアップの古い世代を整理できませんでした', prune.message);
          return backup;
        },
        logger: { error: (m) => slog('ERROR', m) }
      });
      if (result.status === 200) {
        slog('INFO', '設定をインポートしました（ローカルDBに保存、スプレッドシートへは順次同期）');
        _audit(
          '設定インポート',
          `設定データをインポートしました（${Object.keys(remoteFields).join('、') || '変更項目なし'}）`,
          '',
          { force: true }
        );
        await snapshotSettingsBackup('auto'); // 復元後の状態も一覧に残す
      }
      return json(res, result.status, result.body);
    }

    if (method === 'GET' && url.pathname === '/api/settings/backups') {
      if (!verifySession(req)) return json(res, 403, { ok: false, error: '認証されていません' });
      const backups = await listSettingsBackups();
      return json(res, 200, { ok: true, backups });
    }

    if (method === 'POST' && url.pathname === '/api/settings/backups/run') {
      if (!verifySession(req)) return json(res, 403, { ok: false, error: '認証されていません' });
      try {
        const data = await buildSettingsExportData();
        const result = await saveSettingsBackup(data, {
          kind: 'manual',
          logger: { info: m => slog('INFO', m), warn: m => slog('WARN', m) }
        });
        if (!result.success) throw new Error(result.message || 'バックアップの作成に失敗しました');
        let cleanupWarning = false;
        try {
          const prune = await pruneOldSettingsBackups({
            logger: { info: m => slog('INFO', m), warn: m => slog('WARN', m) }
          });
          cleanupWarning = !prune.success;
        } catch (e) {
          slog('WARN', '設定バックアップは作成しましたが、古い世代を整理できませんでした', e.message);
          cleanupWarning = true;
        }
        _audit('設定バックアップ', `設定バックアップを作成しました（${result.filename}）`, result.filename, { force: true });
        return json(res, 200, {
          ok: true,
          filename: result.filename,
          warning: cleanupWarning ? 'バックアップは作成されましたが、古いバックアップの整理に失敗しました。' : undefined
        });
      } catch (e) {
        slog('ERROR', '設定バックアップの作成に失敗しました', e.message);
        return json(res, 500, {
          ok: false,
          code: 'SETTINGS_BACKUP_FAILED',
          error: '設定バックアップを作成できませんでした。時間をおいて再度お試しください。'
        });
      }
    }

    // ---------------------------------------------------------------------
    // データ整合性の確認と修復(管理画面の「バックアップ」タブから)。
    // 確認(GET)は読み取り専用で、ローカルDBを一切変更しない。
    // 修復(POST)は local-db/integrity.js が「既存コードが行うのと同じ処理」だけを
    // 実行し、判断を要する項目は修正せず警告として返す。どちらも管理者セッション必須。
    if (method === 'GET' && url.pathname === '/api/integrity') {
      if (!verifySession(req)) return json(res, 403, { ok: false, error: '認証されていません' });
      try {
        const result = runIntegrityCheck(db, { deviceIds: ALL_DEVICES });
        return json(res, 200, Object.assign({ ok: true }, result));
      } catch (e) {
        slog('ERROR', 'データ整合性の確認に失敗: ' + e.message);
        return json(res, 500, { ok: false, error: 'データ整合性の確認に失敗しました: ' + e.message });
      }
    }

    if (method === 'POST' && url.pathname === '/api/integrity/repair') {
      if (!verifySession(req)) return json(res, 403, { ok: false, error: '認証されていません' });
      try {
        const result = runIntegrityRepair(db, { deviceIds: ALL_DEVICES });
        const summary = result.actions.length > 0
          ? result.actions.map(a => `${a.label}: ${a.fixed}件`).join(' / ')
          : '自動修復できる問題はありませんでした';
        await writeAuditLog('integrity_repair', summary, '', { force: true });
        slog('INFO', 'データ整合性の修復を実行: ' + summary);
        return json(res, 200, Object.assign({ ok: true }, result));
      } catch (e) {
        slog('ERROR', 'データ整合性の修復に失敗: ' + e.message);
        return json(res, 500, { ok: false, error: 'データ整合性の修復に失敗しました: ' + e.message });
      }
    }

    // GET /health は削除済み。返却項目(録画ディレクトリ・バックアップ先・USB
    // マウントポイント・アクティブセッション数)がキオスク画面から無認証で
    // 読めてしまったため。リポジトリ内の呼び手は無く(管理画面・スクリプトは
    // すべて /api/health-status を使用)、稼働確認はそちらを使うこと。

    if (method === 'GET' && url.pathname === '/api/devices') {
      return json(res, 200, { ok: true, devices: ALL_DEVICES });
    }

    // ---------------------------------------------------------------------
    // サブモニター表示用ボード（board.html）のデータ取得API。
    //
    // 意図的に認証なしで提供している。理由:
    // - サーバーは 127.0.0.1 のみにバインドされており(server.listen参照)、
    //   この端末上のブラウザ以外からは到達できない(/api/devices 等の
    //   既存の非認証GETエンドポイントと同じ信頼モデル)。
    // - board.htmlはHDMI接続時に自動で開かれる閲覧専用画面であり、
    //   人手を介さず起動するため、管理者パスコードでのログインを
    //   前提にできない(できてしまうとパスコードをスクリプトに
    //   平文で持たせることになり、かえって安全性が下がる)。
    // - ボードには端末の利用状態と現在の貸出者名・学年・学級・出席番号を返す。
    //   メールアドレスなど不要な個人情報やブラックリストの氏名は含めない。
    if (method === 'GET' && url.pathname === '/api/board-status') {
      try {
        const settings = getCurrentSettings();
        const now = new Date();
        // 表示設定はフロントエンドだけでなくAPIでも適用する。
        // 非表示にした情報をレスポンスへ残すと、ボードのHTML/JSを書き換えるだけで
        // 個人情報を取得できてしまうため。
        const showStudentDetails = settings.boardShowStudentDetails !== false;
        const showEventTimes = settings.boardShowEventTimes !== false;
        const showTodayActivity = settings.boardShowTodayActivity !== false;

        const activeLdb = getOperationalLDB();
        const loansResult = activeLdb.getLoans();
        const failuresResult = activeLdb.getFailures();
        const historyResult = activeLdb.getHistory();

        const deadlineHour = Number.isFinite(settings.returnDeadlineHour) ? settings.returnDeadlineHour : 17;
        const deadlineMinute = Number.isFinite(settings.returnDeadlineMinute) ? settings.returnDeadlineMinute : 0;
        const graceMin = Number.isFinite(settings.gracePeriodMinutes) ? settings.gracePeriodMinutes : 0;

        // 期限計算はローカルDBの単一実装(LDB.getLoanDeadline)を正とする。
        // ここで別の式写在くと、盤面表示と返却記録の「延滞」判定がずれる。
        function deadlineFor(loan) {
          return activeLdb.getLoanDeadline(loan, { returnDeadlineHour: deadlineHour, returnDeadlineMinute: deadlineMinute, gracePeriodMinutes: graceMin });
        }

        const usedDevices = new Set();
        const loans = (loansResult.loans || []).map(l => {
          usedDevices.add(l.deviceId);
          const dl = deadlineFor(l);
          return {
            deviceId: l.deviceId,
            name: l.name || '',
            grade: showStudentDetails ? (l.grade || '') : '',
            className: showStudentDetails ? (l.className || '') : '',
            attendanceNumber: showStudentDetails ? (l.attendanceNumber || '') : '',
            checkoutTime: showEventTimes ? (l.checkoutTime || '') : '',
            dueTime: showEventTimes && dl ? dl.toISOString() : null,
            overdue: activeLdb.isOverdueLoan(l, { returnDeadlineHour: deadlineHour, returnDeadlineMinute: deadlineMinute, gracePeriodMinutes: graceMin }, now)
          };
        }).sort((a, b) => String(a.deviceId).localeCompare(String(b.deviceId)));

        const failures = (failuresResult.failures || [])
          .filter(f => f.status === '故障中')
          .map(f => ({ deviceId: f.deviceId, reportedAt: f.reportedAt || '' }))
          .sort((a, b) => String(a.deviceId).localeCompare(String(b.deviceId)));

        // 貸出中かつ故障中(貸出中に故障報告された端末)の二重減算を避けるため、
        // 「使用不可」を「貸出中」と「故障中」の和集合として数える。
        const unavailableSet = new Set(usedDevices);
        failures.forEach(f => unavailableSet.add(f.deviceId));
        const loansByDevice = new Map(loans.map(loan => [loan.deviceId, loan]));
        const failedDevices = new Set(failures.map(failure => failure.deviceId));
        const deviceList = ALL_DEVICES.map(deviceId => {
          const loan = loansByDevice.get(deviceId);
          return {
            deviceId,
            inUse: !!loan,
            borrowerName: loan ? loan.name : '',
            grade: loan && showStudentDetails ? loan.grade : '',
            className: loan && showStudentDetails ? loan.className : '',
            attendanceNumber: loan && showStudentDetails ? loan.attendanceNumber : '',
            checkoutTime: loan && showEventTimes ? loan.checkoutTime : '',
            broken: failedDevices.has(deviceId),
            overdue: !!(loan && loan.overdue)
          };
        });

        const isSameDay = (iso) => {
          if (!iso) return false;
          const d = new Date(iso);
          return !isNaN(d.getTime())
            && d.getFullYear() === now.getFullYear()
            && d.getMonth() === now.getMonth()
            && d.getDate() === now.getDate();
        };
        const history = historyResult.history || [];
        const todayCheckouts = history.filter(h => isSameDay(h.checkoutTime)).length;
        const todayReturns = history.filter(h => h.status !== '貸出中' && isSameDay(h.returnTime)).length;
        const todayLateReturns = history.filter(h => h.status === '延滞返却' && isSameDay(h.returnTime)).length;
        const todayActivities = buildBoardTodayActivities(history, isSameDay);

        let blacklistCount = 0;
        let blacklist = [];
        try {
          const blResult = activeLdb.getBlacklist();
          const blRows = Array.isArray(blResult.blacklist) ? blResult.blacklist : [];
          blacklistCount = blRows.length;
          if (settings.boardShowBlacklist === true) {
            blacklist = blRows.map(row => ({ name: typeof row.name === 'string' ? row.name : '' }));
          }
        } catch (_) { /* ブラックリスト取得失敗はボード全体を止めない */ }

        const syncStatus = (() => { try { return getSyncStatus(); } catch (_) { return null; } })();
        const syncSchedule = syncJob.getSchedule();

        // 貸出休止は「手動設定」と「延滞による自動停止」の2系統がある。
        // ボードには個別の設定値ではなく、実際にいま貸出を止めているか
        // （有効期限も含む）を返し、画面側で同じ判定を重複実装しない。
        const localDateString = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
        const manualUntil = typeof settings.lendingSuspendedUntil === 'string' ? settings.lendingSuspendedUntil : '';
        const manualSuspended = settings.lendingSuspended === true &&
          (!/^\d{4}-\d{2}-\d{2}$/.test(manualUntil) || manualUntil >= localDateString(now));
        const automaticUntil = typeof settings.overdueLendingSuspendedUntil === 'string' ? settings.overdueLendingSuspendedUntil : '';
        const automaticEnd = Date.parse(automaticUntil);
        const automaticSuspended = Number.isFinite(automaticEnd) && automaticEnd > now.getTime();
        let effectiveSuspendedUntil = '';
        if (manualSuspended && !/^\d{4}-\d{2}-\d{2}$/.test(manualUntil)) {
          // 手動の無期限停止が最優先。再開予定日は表示しない。
          effectiveSuspendedUntil = '';
        } else if (manualSuspended && automaticSuspended) {
          const [year, month, day] = manualUntil.split('-').map(Number);
          const manualEnd = new Date(year, month - 1, day, 23, 59, 59, 999).getTime();
          effectiveSuspendedUntil = automaticEnd > manualEnd ? automaticUntil : manualUntil;
        } else if (manualSuspended) {
          effectiveSuspendedUntil = manualUntil;
        } else if (automaticSuspended) {
          effectiveSuspendedUntil = automaticUntil;
        }

        return json(res, 200, {
          ok: true,
          serverTime: now.toISOString(),
          operating: {
            maintenanceMode: settings.maintenanceMode === true,
            lendingSuspended: manualSuspended || automaticSuspended,
            lendingSuspendedUntil: effectiveSuspendedUntil,
            manualSuspended,
            automaticSuspended
          },
          settings: {
            testMode: settings.testMode === true,
            boardSlideIntervalSec: settings.boardSlideIntervalSec || 8,
            boardShowBlacklist: !!settings.boardShowBlacklist,
            boardShowTodayActivity: settings.boardShowTodayActivity !== false,
            boardShowStudentDetails: settings.boardShowStudentDetails !== false,
            boardShowEventTimes: settings.boardShowEventTimes !== false,
            returnDeadlineHour: deadlineHour,
            returnDeadlineMinute: deadlineMinute
          },
          devices: { total: ALL_DEVICES.length, inUse: usedDevices.size, available: ALL_DEVICES.length - unavailableSet.size, broken: failures.length },
          deviceList,
          loans,
          failures,
          today: {
            checkouts: todayCheckouts,
            returns: todayReturns,
            lateReturns: todayLateReturns,
            activities: showTodayActivity ? todayActivities : []
          },
          blacklistCount,
          blacklist,
          system: {
            arduinoConnected: !!_serialReady,
            syncOk: !syncStatus || (syncStatus.consecutive_failures || 0) === 0,
            syncBlockedEmpty: !!(syncStatus && syncStatus.empty_sync_blocked),
            spreadsheetSync: {
              ...syncSchedule,
              lastOkAt: syncStatus && syncStatus.last_ok_at,
              consecutiveFailures: syncStatus ? syncStatus.consecutive_failures : 0,
              lastError: syncStatus && syncStatus.last_error
            }
          }
        });
      } catch (e) {
        slog('ERROR', `/api/board-status でエラー: ${e.message}`);
        return json(res, 500, { ok: false, error: 'ボード情報の取得に失敗しました' });
      }
    }

    if (method === 'GET' && url.pathname.startsWith('/api/docs/')) {
      // バグ修正: SPECIFICATION.md / GUIDE.md には内部アーキテクチャ・API一覧・
      // 管理者パスワードの既定値が書かれていたが、このエンドポイントは
      // 認証が抜けていたため、キオスク画面の JS から誰でも取得できてしまった。
      // 参照するのは管理画面の「ドキュメント」タブ(ログイン後、admin.js loadDoc)だけ
      // のため、管理セッションを必須にしても機能は失われない。
      if (!verifySession(req)) return json(res, 403, { ok: false, error: '認証が必要です' });
      const docNameDecoded = safeDecodePath(url.pathname.replace('/api/docs/', ''));
      if (!docNameDecoded.ok) return json(res, 400, { ok: false, error: 'ファイル名のエンコードが不正です' });
      const docName = docNameDecoded.value;
      const allowedDocs = ['SPECIFICATION.md', 'GUIDE.md'];
      if (!allowedDocs.includes(docName)) {
        return json(res, 404, { ok: false, error: 'ドキュメントが見つかりません' });
      }
      const docPath = path.join(__dirname, docName);
      if (!isPathSafe(__dirname, docPath)) {
        return json(res, 403, { ok: false, error: 'アクセスが拒否されました' });
      }
      try {
        const content = await fsp.readFile(docPath, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(content);
      } catch (e) {
        if (e.code === 'ENOENT') return json(res, 404, { ok: false, error: 'ドキュメントが見つかりません' });
        slog('ERROR', `ドキュメントの読み込みに失敗しました: ${e.message}`);
        return json(res, 500, { ok: false, error: 'ドキュメントを読み込めませんでした' });
      }
      return;
    }

    if (method === 'GET' || method === 'HEAD') {
      const pathDecoded = safeDecodePath(url.pathname);
      if (!pathDecoded.ok) return json(res, 400, { ok: false, error: 'URLのエンコードが不正です' });
      let p = pathDecoded.value;
      if (p === '/') p = '/index.html';

      const isServed = _isServableStaticPath(p);
      if (!isServed) {
        return json(res, 404, { ok: false, error: '見つかりません' });
      }

      if (!isPathSafe(__dirname, p)) return json(res, 403, { ok: false, error: 'アクセスが拒否されました' });
      const filepath = path.join(__dirname, p);
      let stat;
      try { stat = await fsp.stat(filepath); } catch (_) { stat = null; }
      if (stat && stat.isFile()) {
        const ext = path.extname(filepath).toLowerCase();
        // 日本語表示の保険: text系は charset=utf-8 を明示する（ブラウザ/環境依存の
        // 文字コード推測に頼らないため。<meta charset> 頼みにしない）。
        const mimes = {
          '.html': 'text/html; charset=utf-8',
          '.css': 'text/css; charset=utf-8',
          '.js': 'text/javascript; charset=utf-8',
          '.json': 'application/json; charset=utf-8',
          '.svg': 'image/svg+xml; charset=utf-8',
          '.png': 'image/png',
          '.jpg': 'image/jpeg',
          '.jpeg': 'image/jpeg',
          '.webp': 'image/webp',
          '.gif': 'image/gif',
          '.woff': 'font/woff',
          '.woff2': 'font/woff2',
          '.ttf': 'font/ttf',
          '.otf': 'font/otf'
        };
        const contentType = mimes[ext] || 'application/octet-stream';
        res.writeHead(200, { 'Content-Type': contentType });
        const stream4 = fs.createReadStream(filepath);
        stream4.on('error', () => { try { res.destroy(); } catch (_) { } });
        stream4.pipe(res);
        return;
      }
    }

    json(res, 404, { ok: false, error: '見つかりません' });

  } catch (e) {
    if (e && e.code === 'REQUEST_ABORTED') {
      slog('WARN', 'クライアントがリクエストの受信を中断しました');
      return;
    }
    slog('ERROR', (e && e.message) || e);
    const status = e && (e.status === 413 || e.status === 504) ? e.status : 500;
    analyticsLog.record('api_error', {
      component: 'server',
      category: status === 413 ? 'http_4xx' : 'internal',
      statusCode: status
    });
    const error = status === 413
      ? '送信するデータが大きすぎます。'
      : status === 504
        ? 'GASから時間内に応答がありませんでした。時間をおいて再度お試しください。'
      : 'サーバー内部でエラーが発生しました。時間をおいて再度お試しください。';
    json(res, status, {
      ok: false,
      error,
      ...(status === 413
        ? { code: 'PAYLOAD_TOO_LARGE' }
        : status === 504
          ? { code: e.code || 'GAS_PROXY_TIMEOUT' }
          : {})
    });
  }
});

let _shuttingDown = false;

// Node.js は未処理例外後の実行継続を保証しない。特にこのサーバーは SQLite・
// 録画ファイル・シリアル解錠を扱うため、壊れた状態のまま新規操作を受けるより
// systemd に再起動させる方が安全である。通常の終了シグナルも同じ経路を通し、
// 定期ジョブやシリアル子プロセスを残さない。
function beginGracefulShutdown(reason, exitCode = 1) {
  if (_shuttingDown) return;
  _shuttingDown = true;
  slog(exitCode === 0 ? 'INFO' : 'ERROR', `サーバーを安全停止します: ${reason}`);

  try { syncJob.stop(); } catch (_) { }
  try { remoteSettingsJob.stop(); } catch (_) { }
  try { emailQueueWorker.stop(); } catch (_) { }
  try { backupJob.stop(); } catch (_) { }

  if (_reconnectTimer) {
    clearTimeout(_reconnectTimer);
    _reconnectTimer = null;
  }
  _serialGeneration++;
  _serialReady = false;
  _flushPendingSerialState('サーバーを安全停止しています');
  const serial = _serial;
  _serial = null;
  if (serial && !serial.killed) {
    try { serial.kill('SIGTERM'); } catch (_) { }
  }

  const finish = () => process.exit(exitCode);
  const forceTimer = setTimeout(() => {
    try { server.closeAllConnections?.(); } catch (_) { }
    finish();
  }, 10000);
  forceTimer.unref?.();

  if (!server.listening) {
    finish();
    return;
  }
  server.close(() => {
    clearTimeout(forceTimer);
    finish();
  });
}

process.on('unhandledRejection', (reason) => {
  const msg = reason?.stack || reason?.message || String(reason);
  beginGracefulShutdown(`未処理の Promise rejection:\n${msg}`, 1);
});

process.on('uncaughtException', (err) => {
  beginGracefulShutdown(`未処理の例外:\n${err?.stack || err}`, 1);
});

process.once('SIGTERM', () => beginGracefulShutdown('SIGTERM を受信しました', 0));
process.once('SIGINT', () => beginGracefulShutdown('SIGINT を受信しました', 0));

server.listen(PORT, '127.0.0.1', async () => {
  if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
  await _pruneLogFile(LOG_FILE);
  await _pruneLogFile(AUDIT_FILE);

  slog('INFO', `サーバーが起動しました: http://localhost:${PORT}`);
  slog('INFO', `録画の保存先: ${REC_DIR} (${_usingSdCard ? '外部ストレージ（USB / SD）' : '内部ストレージ'})`);
  if (!_usingSdCard) {
    slog('INFO', '外部ストレージ（USB / SD）は検出されていません。録画とバックアップは内部ストレージに保存されます。');
  }
  const ff = checkFFmpegSync();
  if (ff.ok) slog('INFO', `ffmpegを検出しました: ${FFMPEG_VERSION}`);
  else slog('WARN', 'ffmpegが見つかりません。動画の変換が制限されます。');

  getCurrentSettings(true);
  slog('INFO', '運用設定を読み込みました(ローカルDB)');

  await initSerial();

  if (SYNC_TOKEN) {
    syncJob.start();
    slog('INFO', 'スプレッドシートへの定期同期を開始しました');
  } else {
    slog('WARN', 'SYNC_TOKENが生成できなかったため、スプレッドシートへの同期は無効です(貸出・返却・解錠には影響しません)');
  }

  if (SYNC_TOKEN) {
    remoteSettingsJob.start();
    slog('INFO', 'リモート設定（承認制）の定期取得を開始しました');
  }

  // 貸出・返却確認メールの送信キューはGAS連携設定に依存する。
  // 未送信メールが無い間はタイマーを持たず、登録・再試行時だけ起動する。
  emailQueueWorker.start();
  slog('INFO', '貸出・返却確認メールの送信キューを開始しました');

  backupJob.start();
  slog('INFO', `ローカルDBの自動バックアップを開始しました(保存先: ${getBackupDir()})`);

  // 外部ストレージ（USB / SD）の検出（lsblk含む）を確定し、
  // 以降は30秒ごとに監視して差し込み・取り外しに自動追従する。
  await refreshStorageTarget(true);
  analyticsLog.record('server_started');
  // 起動時に既に外部ストレージが使える場合は、前回内部へ退避されたままの
  // データ（録画・バックアップ）も移行して外部に集約する。
  if (EXTERNAL_ROOT) {
    await _migrateInternalToExternal();
    scheduleGradeClassUsageRefresh();
  }
  scheduleDailyGradeClassUsageRefresh();
  slog('INFO', `録画・バックアップの保存先: ${EXTERNAL_ROOT ? `外部ストレージ（${EXTERNAL_ROOT}）` : '内部ストレージ'}`);

  function _runStorageRefreshCycle() {
    return refreshStorageTarget(false)
      .then(() => {
        // 外部使用中は、前回の移行時に書き込み中だったデータ等、取り残しがあれば
        // 追加で移行する（実行中フラグで二重実行を防止）。
        if (EXTERNAL_ROOT) {
          _migrateInternalToExternal().catch(e => slog('WARN', `[Migrate] 定期移行エラー: ${e.message}`));
        }
      })
      .catch(e => slog('WARN', `外部ストレージの定期監視エラー: ${e.message}`));
  }

  // OS標準のUSBホットプラグ通知(Linux: udev)を使い、抜き差しの瞬間に
  // 即座に再検出する。udevadmが無い環境では何も起動せず、以下の
  // 定期チェックだけにフォールバックする。
  const _hotplugWatcher = externalStorage.watchHotplug(_onHotplugEvent);
  process.on('exit', () => { try { _hotplugWatcher.stop(); } catch (_) { } });

  // 上記のudev通知が主経路。以下の定期チェックは、udevイベントを
  // 取りこぼした場合や、udevadmが使えない環境のための保険（セーフティ
  // ネット）として残す。そのため以前より短い周期にしても、常時
  // detect()を叩き続けるほどの負荷にはならない(readdir中心の軽い処理)。
  setInterval(_runStorageRefreshCycle, 10 * 1000).unref();
  _processOverdueLoansAndSync();
  setInterval(_processOverdueLoansAndSync, 30 * 1000).unref();

  setTimeout(async () => {
    if (_serialReady) {
      try {
        slog('DEBUG', '扉状態の初期キャッシュを構築中...');
        const status = await getAllDoorStatus();
        if (status && status.doors) {
          _updateDoorCache(status.doors);
          slog('DEBUG', '扉状態の初期キャッシュ完了');
        }
      } catch (e) {
        slog('WARN', '扉状態の初期取得に失敗しました: ' + e.message);
      }
    }
  }, 3000);

  await _pruneOrphanRecordings();
  await _pruneOldRecordingsByRetention();
  await _pruneByCapacity();

  // 孤立録画（リロード・クラッシュ等でクライアントが削除できなかった
  // 未ファイナライズ録画）を定期的に掃除する
  setInterval(() => {
    _pruneOrphanRecordings().catch(e => slog('ERROR', `[Orphan] 定期クリーンアップエラー: ${e.message}`));
  }, 5 * 60 * 1000).unref();

  setInterval(async () => {
    if (_serialReady) {
      try {
        const status = await getAllDoorStatus();
        if (status && status.doors) {
          _updateDoorCache(status.doors);
        }
      } catch (e) {
        slog('DEBUG', `定期的な扉状態の取得に失敗しました: ${e.message}`);
      }
    }
  }, 10000);
});

function _processOverdueLoansAndSync() {
  try {
    const result = getOperationalLDB().processOverdueLoans();
    if (result.processed > 0) {
      slog('INFO', `延滞を検出し、本人の貸出制限と全体の自動貸出停止を設定しました (${result.processed}件)`);
      if (!isTestModeEnabled()) {
        scheduleSync('updateSettings');
        getCurrentSettings(true);
        _broadcastSse(_getOperatingModeSsePayload());
      }
    }
  } catch (e) {
    slog('ERROR', `延滞による自動貸出停止の処理に失敗しました: ${e.message}`);
  }
}
