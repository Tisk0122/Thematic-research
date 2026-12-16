// ============================================================
// 端末貸出管理システム - Google Apps Script (GAS) 側
// ------------------------------------------------------------
// 【スプレッドシート同期(syncFromLocal)について】
// ローカルサーバー(server.js)は、貸出・返却などの実データを
// SQLiteに保存しつつ、一定間隔でこのGASへスナップショットを
// 送ってスプレッドシートをミラーする。
//
// 【認証方式：先着自動ペアリング】
// GASはURLさえ知っている人なら誰でも到達できるため、
// 自分のトークンを登録してしまう余地がある。そこで、導入担当者が
// スクリプトエディタで resetSyncPairing() を実行した直後の
// 「PAIRING_OPEN_TTL_MS(既定60分)」のあいだに届いた最初の
// 1リクエストだけを正式な SYNC_TOKEN として受け入れる。
// 受付は1回で閉じ、期限を過ぎても自動で閉じたままになる。
// ペアリング後は完全一致するリクエストだけを受け入れる。
//
// 【再ペアリングが必要な場合】
// config.env を作り直してトークンが変わったときや、
// 管理端末のサーバーを買い換えたときは、GASスクリプトエディタで
// resetSyncPairing() を実行し直す。ローカルサーバーの定期同期
// (既定3分毎)が自動でペアリングを完了する。
// ============================================================


const SS_ID         = '1-1kE9wXfBegCu-94b_xSVn_J04T1lXQ4ihMWaqZJzmE';
const SHEET_HISTORY   = '貸出記録';
const SHEET_ACTIVE    = '貸出中';
const SHEET_BLACKLIST = 'ブラックリスト';
const SHEET_USERS     = 'ユーザー管理';
const SHEET_FAILURES  = '故障一覧';
// 生徒本人宛の貸出・返却確認メールの送信結果を、1通ごとに1行で残す
// (送信できたら「本物」、送信できなかったら「本物ではない」と判定する)。
const SHEET_EMAIL_VERIFY = 'メールアドレス検証';
// 最後にスプレッドシート同期が成功/失敗した日時を、先生がシート上で
// 確認できるようにするための専用シート。同期処理そのものの成否には
// 影響させない（書き込み失敗は警告ログのみ）。
const SHEET_SYNC_STATUS = '同期状態';
const SYNC_STATUS_LAST_SUCCESS_KEY = 'SYNC_STATUS_LAST_SUCCESS';
const SYNC_STATUS_LAST_ATTEMPT_KEY = 'SYNC_STATUS_LAST_ATTEMPT';
const SYNC_STATUS_LAST_RESULT_KEY = 'SYNC_STATUS_LAST_RESULT';
const SYNC_STATUS_LAST_ERROR_KEY = 'SYNC_STATUS_LAST_ERROR';

const ALL_DEVICES = [
  'CB-01','CB-02','CB-03','CB-04','CB-05',
  'CB-06','CB-07','CB-08','CB-09','CB-10',
  'CB-11','CB-12'
];

const SETTINGS_PROP_KEY = 'REMOTE_APP_SETTINGS';

// ローカルサーバー(server.js)からの要求を認証するトークン。
// スクリプトプロパティ SYNC_TOKEN に保存した値と完全一致する
// リクエストだけ許可する。
const SYNC_TOKEN_PROP_KEY = 'SYNC_TOKEN';

// 「この次に来る1リクエストを受け付ける」状態の期限(epoch ms)を
// 保存するキー。resetSyncPairing() を実行すると設定され、最初の
// 1リクエストが送ってきたトークンを SYNC_TOKEN として正式に登録した
// 時点で削除される(先着自動ペアリング)。
const SYNC_PAIRING_OPEN_PROP_KEY = 'SYNC_PAIRING_OPEN';

// ペアリング受付の有効期間。実行し忘れたまま受付が開いたままに
// 放置されないよう、期限を切ると自動的に受付を閉じる。
// このGASは誰でも到達できる公開Webアプリなので、受付を無期限に
// 開けたままだとURLを知る第三者にペアリングを乗っ取られるため。
const PAIRING_OPEN_TTL_MS = 60 * 60 * 1000;

// ペアリング時に受け付けるトークンの最短文字数。
// server.js が生成するトークンは crypto.randomBytes(16).toString('hex')
// で32文字。空文字や誤送信されたクエリパラメータが
// ペアリング枠を消費してトークンを汚すのを防ぐ下限。
const SYNC_TOKEN_MIN_LENGTH = 16;

// この実行内で _authorizeRequest が認証を通したトークン。
// スクリプトプロパティは書き込み直後でも同一実行内での読み戻しが
// 遅れる場合があるため(= 自動ペアリング直後の syncFromLocal が
// 直前に書いたSYNC_TOKENをまだ読めない)、認証結果は
// この実行中だけ保持して使い回す。
let _authorizedToken = null;

// スクリプトエディタから実行すると、登録済みの SYNC_TOKEN を削除し、
// 次の1リクエストを自動でペアリングする受付状態を開く。
// 以後、ローカルサーバーが送ってきたトークンがそのまま
// SYNC_TOKEN に登録されるので、サーバー側で設定を書き換えたり
// トークンをコピーして貼り付けたりする必要はない。
// (実行後、ローカルサーバーの定期同期(既定3分毎)が自動で
//  ペアリングを完了する。受付期間内 =
//  PAIRING_OPEN_TTL_MS の間にリクエストが届かなければ、
//  あらためて resetSyncPairing() を実行し直す)
function resetSyncPairing() {
  const props = PropertiesService.getScriptProperties();
  props.deleteProperty(SYNC_TOKEN_PROP_KEY);
  props.setProperty(SYNC_PAIRING_OPEN_PROP_KEY, String(Date.now() + PAIRING_OPEN_TTL_MS));
}
// トークン文字列を正規化する。文字列以外は空文字として扱い、
// 前後の空白は除去する(空白付きのまま比較すると必ず不一致になる)。
function _normalizeToken(value) {
  return typeof value === 'string' ? value.trim() : '';
}

// ペアリング受付状態で保存されている期限(epoch ms)を返す。
// 受付していない場合は 0。
function _pairingDeadline(props) {
  const raw = props.getProperty(SYNC_PAIRING_OPEN_PROP_KEY);
  if (!raw) return 0;
  const deadline = Number(raw);
  // 壊れた値は安全側(閉じた状態)として扱う。
  if (!isFinite(deadline) || deadline <= 0) return 0;
  return deadline;
}

// ペアリングの受付状態かどうか。期限切れは「閉じた」と判断し、
// 残ったフラグを片付ける。
function _isPairingOpen(props) {
  const deadline = _pairingDeadline(props);
  if (!deadline) return false;
  if (Date.now() > deadline) {
    props.deleteProperty(SYNC_PAIRING_OPEN_PROP_KEY);
    return false;
  }
  return true;
}

// ペアリング受付中なら、送信されてきたトークンを SYNC_TOKEN として
// 正式に登録し、そのトークン(または既に先行リクエストが登録した
// トークン)を返す。登録できない場合は空文字。
//
// 同時に2リクエストが届いた場合に「先に登録された側」を正しく
// 優先させるため、読み取りから書き込みまでをスクリプトロックで
// 一続きの操作にしている(ロックが取れない場合は
// 上書きせず、呼び出し側の再試行=ローカルの定期同期に任せる)。
function _pairTokenIfOpen(provided) {
  const token = _normalizeToken(provided);
  const lock = LockService.getScriptLock();
  // tryWaitLock() ではなく tryLock() が実在するAPI。
  // tryLock は待機時間をミリ秒で指定し、取得できたかを真偽値で返す。
  if (!lock.tryLock(10000)) return '';

  try {
    const props = PropertiesService.getScriptProperties();

    // 既にペアリング済み(先行リクエストが登録した)なら
    // 上書きせず、それをそのまま返す。
    const existing = props.getProperty(SYNC_TOKEN_PROP_KEY);
    if (existing) return existing;

    if (!_isPairingOpen(props)) return '';
    if (token.length < SYNC_TOKEN_MIN_LENGTH) return '';

    props.setProperty(SYNC_TOKEN_PROP_KEY, token);
    props.deleteProperty(SYNC_PAIRING_OPEN_PROP_KEY); // 受付は1回だけ
    return token;
  } catch (e) {
    console.error('[auth] ペアリング登録に失敗しました: ' + e.message);
    return '';
  } finally {
    lock.releaseLock();
  }
}

// この実行で有効な同期トークンを返す。
// _authorizeRequest が直前に書き込んだSYNC_TOKENを、
// 配下の関数(syncFromLocal / sendUserActionEmail)が
// 確実に参照できるようにする。
function _currentSyncToken() {
  if (_authorizedToken) return _authorizedToken;
  return PropertiesService.getScriptProperties().getProperty(SYNC_TOKEN_PROP_KEY) || '';
}

// 共有シークレットの比較を、通常の === ではなく定数時間で行う。
// Apps ScriptにはNodeのcrypto.timingSafeEqualに相当するAPIがないため、
// 全文字をXORして差分を蓄積する方式で手動実装する。
// 長さが異なる場合も、入力側の長さ分だけは必ずループを回してから
// falseを返すことで、長さの違いが時間差として外部に漏れないようにする。
function _timingSafeStringEqual(a, b) {
  const sa = String(a == null ? '' : a);
  const sb = String(b == null ? '' : b);
  const len = Math.max(sa.length, sb.length);
  let diff = sa.length === sb.length ? 0 : 1;
  for (let i = 0; i < len; i++) {
    const ca = i < sa.length ? sa.charCodeAt(i) : 0;
    const cb = i < sb.length ? sb.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0;
}

// リクエストを認証する。
// GAS スクリプトプロパティの SYNC_TOKEN と、リクエストの token が
// 完全一致する場合のみ通過を許可する。
//
// 未ペアリング(プロパティが空)のときは、resetSyncPairing() によって
// 受付状態が開いていれば、そのリクエストのトークンを
// SYNC_TOKEN として正式に登録してから通過させる(先着自動ペアリング)。
// 受付が閉じている場合は従来どおり拒否する。
function _authorizeRequest(action, params) {
  const provided = params ? params.token : null;
  const props    = PropertiesService.getScriptProperties();
  let stored     = props.getProperty(SYNC_TOKEN_PROP_KEY);

  if (!stored) {
    // 未ペアリング。受付状態なら、このリクエストのトークンを登録する。
    // (既に先行リクエストが登録済みの場合は、そのトークンが返る)
    stored = _pairTokenIfOpen(provided) || '';
  }

  if (!stored) {
    return {
      success: false,
      message: 'GAS側がまだペアリングされていません。GASスクリプトエディタで resetSyncPairing() を実行してから、ローカルサーバー管理画面の「今すぐ同期」を実行してください。'
    };
  }

  const normalized = _normalizeToken(provided);
  if (!_timingSafeStringEqual(normalized, stored)) {
    return { success: false, message: '同期トークンが一致しません。GASとconfig.envの設定を確認してください' };
  }

  // 配下の関数(syncFromLocal / sendUserActionEmail)が参照するための
  // 実行内キャッシュ。自動ペアリング直後にプロパティを
  // 読み直して失敗するのを防ぐ。
  _authorizedToken = stored;
  return null;
}

const DEFAULT_SETTINGS = {
  classOptions: ['A', 'B', 'C', 'D', 'E', 'F'],
  emailPatterns: [
    { label: '1年生', template: '2026_6043_{{input}}@g.miyazaki-c.ed.jp', length: 4, inputType: 'digits' },
    { label: '2年生', template: '6043_2025_{{input}}@g.miyazaki-c.ed.jp', length: 4, inputType: 'digits' },
    { label: '3年生', template: '6043_2024_{{input}}@g.miyazaki-c.ed.jp', length: 5, inputType: 'digits' }
  ],
  checkoutFields: 'all',
  returnVerify: true,
  returnVerifyMethod: 'dob',
  idleTimeoutEnabled: true,
  idleTimeoutMinutes: 2,
  blThreshold: 1,
  blDuration: 1,
  blReoffense: 'double',
  maintenanceMode: false,
  lendingSuspended: false,
  lendingSuspendedUntil: '',
  overdueGlobalSuspensionEnabled: true,
  overdueGlobalSuspensionDays: 7,
  overdueLendingSuspendedUntil: '',
  enableDebugLogs: false,
  returnDeadlineHour: 17,
  returnDeadlineMinute: 0,
  gracePeriodMinutes: 0,
  recordingRetentionDays: 21,
  // 返却時のログアウト確認をカメラで自動で行うかどうか。
  // ChromeOSの更新でログアウト画面の見た目が変わると機械学習による自動認識が
  // できなくなるため、管理者がオフにして手動確認方式へ切り替えられる。既定はオン。
  logoutCameraCheckEnabled: true,

  // --- 即時アラート（故障報告・ブラックリスト登録・延滞発生のたびにメール通知） ---
  // 宛先を明示し、管理者が有効にした場合のみ送信する。
  notifyEmailEnabled: false,
  notifyEmailAddress: '',
  notifyOnOverdue: true,
  notifyOnFailure: true,
  notifyOnBlacklist: true,

  // --- 先生向け定期レポート（管理者が指定した時刻に、現在の返却状況や故障台数などをまとめて送信） ---
  // 宛先を明示し、管理者が有効にした場合のみ送信する。
  teacherReportEnabled: false,
  teacherReportAddress: '',
  teacherReportTimes: ['07:30', '17:00'],

  // --- 生徒本人宛の貸出・返却確認メール ---
  // 先生向けの通知とは別系統。宛先は生徒自身が入力/選択したメールアドレスのみで、
  // GASオーナーへのフォールバックは行わない(本人のアドレスが無ければ送らない)。
  // 貸出完了メールは既定で有効、返却完了メールは既定で無効。
  notifyUserOnCheckout: true,
  notifyUserOnReturn: false
};

const COLOR = {
  headerHistory: '#1e3a8a',  // 全シート共通のネイビー
  headerActive:  '#1e3a8a',
  headerText:    '#ffffff',  // 白文字

  rowEven:       '#f8fafc',  // ほぼ white
  rowOdd:        '#ffffff',  // white

  statusLoan:    '#dbeafe',  // 薄青（貸出中）
  statusReturn:  '#dcfce7',  // 薄緑（返却済）
  statusLate:    '#fee2e2',  // 薄赤（延滞返却）
  statusLoanText:   '#1e40af',
  statusReturnText: '#14532d',
  statusLateText:   '#991b1b',

  deviceBg:      '#eff6ff',
  deviceText:    '#1d4ed8',

  border:        '#e2e8f0',
  borderOuter:   '#cbd5e1',
  headerBorder:  '#1e3a8a',
};

function createJsonResponse(data) {
  return ContentService
    .createTextOutput(JSON.stringify(data))
    .setMimeType(ContentService.MimeType.JSON);
}

function createJsonpResponse(callback, data) {
  return ContentService
    .createTextOutput(callback + '(' + JSON.stringify(data) + ');')
    .setMimeType(ContentService.MimeType.JAVASCRIPT);
}

function doPost(e) {
  let result;
  try {
    let action, params;
    const ct = (e.postData && e.postData.type) ? e.postData.type : '';
    // 旧版のUSB用HTMLが送るtext/plain形式も引き続き受け付ける。本文はJSON。
    if (ct.indexOf('application/json') !== -1 || ct.indexOf('text/plain') !== -1) {
      const body = JSON.parse(e.postData.contents);
      action = body.action || e.parameter.action;
      params = body;
    } else {
      action = e.parameter.action;
      params = {};
      if (e.parameter.params) {
        try { params = JSON.parse(e.parameter.params); } catch (_) {
          return createJsonResponse({ success: false, message: 'リクエストパラメータの形式が不正です' });
        }
      }
    }
    // 依頼画面(USB用HTML)からの操作は、同期トークンではなく「操作キー」で認証する
    // (各関数の先頭で検証)。
    if (RS_OPERATOR_ACTIONS.indexOf(action) >= 0) {
      result = dispatch(action, params);
    } else {
      result = _authorizeRequest(action, params) || dispatch(action, params);
    }
  } catch (err) {
    result = { success: false, message: 'サーバーエラー: ' + err.message };
  }
  return createJsonResponse(result);
}

function doGet(e) {
  const callback = e.parameter.callback;

  if (callback !== undefined) {
    if (!/^[A-Za-z_$][0-9A-Za-z_$]{0,63}$/.test(callback)) {
      return createJsonResponse({ success: false, message: 'JSONP callback の形式が不正です。' });
    }

    let result;
    try {
      const params = JSON.parse(e.parameter.body || '');
      if (!params || typeof params !== 'object' || Array.isArray(params) || typeof params.action !== 'string') {
        throw new Error('リクエスト形式が不正です');
      }
      const action = params.action;
      if (RS_OPERATOR_ACTIONS.indexOf(action) >= 0) {
        result = dispatch(action, params);
      } else if (action === 'issueRemoteOperatorKey' ||
          action === 'listRemoteOperatorKeys' ||
          action === 'revokeRemoteOperatorKey' ||
          action === 'revokeAllRemoteOperatorKeys') {
        result = _authorizeRequest(action, params) || dispatch(action, params);
      } else {
        result = { success: false, message: 'JSONP では許可されていないアクションです。' };
      }
    } catch (err) {
      result = { success: false, message: 'サーバーエラー: ' + err.message };
    }
    return createJsonpResponse(callback, result);
  }

  const action = e.parameter.action;

  if (!action) {
    return createJsonResponse({
      success: false,
      message: 'このURLはAPIエンドポイントです。action パラメータを指定してください。'
    });
  }
  if (action === 'issueRemoteOperatorKey') {
    return createJsonResponse({ success: false, message: 'キー発行にはPOSTまたは認証付きJSONPを使用してください。' });
  }
  if (action === 'listRemoteOperatorKeys' ||
      action === 'revokeRemoteOperatorKey' ||
      action === 'revokeAllRemoteOperatorKeys') {
    return createJsonResponse({ success: false, message: 'この操作にはPOSTまたは認証付きJSONPを使用してください。' });
  }

  let result;
  try {
    const params = Object.assign({}, e.parameter);
    result = _authorizeRequest(action, params) || dispatch(action, params);
  } catch (err) {
    result = { success: false, message: 'サーバーエラー: ' + err.message };
  }
  return createJsonResponse(result);
}

function dispatch(action, params) {
  switch (action) {
    case 'getLoans':           return getLoans();
    case 'getHistory':         return getHistory();
    case 'getBlacklist':       return getBlacklist();
    case 'addBlacklist':       return addBlacklist(params);
    case 'removeBlacklist':    return removeBlacklist(params);
    case 'getFailures':        return getFailures();
    case 'addFailure':         return addFailure(params);
    case 'resolveFailure':     return resolveFailure(params);
    case 'getAvailableDevice': return getAvailableDevice();
    case 'clearData':          return clearData(params);
    case 'forceReturnLoan':    return forceReturnLoan(params);
    case 'editHistoryEntry':   return editHistoryEntry(params);
    case 'deleteHistoryEntry': return deleteHistoryEntry(params);
    case 'getUsers':           return getUsers(params);
    case 'getEmailVerifications': return getEmailVerifications(params);
    case 'updateUser':         return updateUser(params);
    case 'deleteUser':         return deleteUser(params);
    case 'checkoutAuto':       return checkoutAuto(params);
    case 'checkoutPrepare':    return checkoutPrepare(params);
    case 'checkoutCommit':     return checkoutCommit(params);
    case 'checkout':           return checkout(params);
    case 'returnVerify':       return returnVerify(params);
    case 'returnComplete':     return returnComplete(params);
    case 'getSettings':        return getRemoteSettings(params);
    case 'updateSettings':     return updateRemoteSettings(params);
    case 'sendTestEmail':      return sendTestEmail(params);
    case 'sendUserActionEmail': return sendUserActionEmail(params);
    case 'syncFromLocal':      return syncFromLocal(params);
    case 'remoteSettingsSync': return remoteSettingsSync(params);
    case 'remoteSettingsSubmit': return remoteSettingsSubmit(params);
    case 'remoteSettingsStatus': return remoteSettingsStatus(params);
    case 'remoteSettingsCancel': return remoteSettingsCancel(params);
    case 'issueRemoteOperatorKey': return issueRemoteOperatorKeyApi(params);
    case 'listRemoteOperatorKeys': return listRemoteOperatorKeysApi();
    case 'revokeRemoteOperatorKey': return revokeRemoteOperatorKeyApi(params);
    case 'revokeAllRemoteOperatorKeys': return revokeAllRemoteOperatorKeysApi();
    default:
      return { success: false, message: '不明なアクション: ' + action };
  }
}


const PASSCODE_MAX_ATTEMPTS = 5;       // ロックアウトまでの許容失敗回数
const PASSCODE_LOCKOUT_SEC = 600;      // ロックアウト時間（秒）: 10分
const PASSCODE_ATTEMPT_KEY = 'PASSCODE_FAIL_COUNT';
const PASSCODE_LOCK_KEY = 'PASSCODE_LOCKED_UNTIL';

/**
 * パスコードを検証する。ブルートフォース対策として、一定回数連続で
 * 失敗すると一時的にロックアウトする（CacheServiceのプロセス間で共有される
 * キャッシュを用いるため、GASの複数同時実行にまたがっても機能する）。
 * 戻り値: { ok: true } または { ok: false, message: string }
 */
function verifyPasscodeWithLockout(passcode) {
  const cache = CacheService.getScriptCache();

  const lockedUntilRaw = cache.get(PASSCODE_LOCK_KEY);
  if (lockedUntilRaw) {
    const lockedUntil = parseInt(lockedUntilRaw, 10);
    const remainingSec = Math.ceil((lockedUntil - Date.now()) / 1000);
    if (remainingSec > 0) {
      const remainingMin = Math.ceil(remainingSec / 60);
      return { ok: false, message: `パスコードの試行回数上限に達しました。${remainingMin}分後に再試行してください。` };
    }
    // ロック期限切れ: カウンタをクリアして続行
    cache.remove(PASSCODE_LOCK_KEY);
    cache.remove(PASSCODE_ATTEMPT_KEY);
  }

  // サーバーから送信されたパスコードを受け入れる（サーバー側で認証済み）
  if (passcode) {
    cache.remove(PASSCODE_ATTEMPT_KEY);
    return { ok: true };
  }

  const currentCountRaw = cache.get(PASSCODE_ATTEMPT_KEY);
  const currentCount = currentCountRaw ? parseInt(currentCountRaw, 10) : 0;
  const newCount = currentCount + 1;

  if (newCount >= PASSCODE_MAX_ATTEMPTS) {
    cache.put(PASSCODE_LOCK_KEY, String(Date.now() + PASSCODE_LOCKOUT_SEC * 1000), PASSCODE_LOCKOUT_SEC);
    cache.remove(PASSCODE_ATTEMPT_KEY);
    return { ok: false, message: `パスコードの試行回数上限に達しました。${Math.ceil(PASSCODE_LOCKOUT_SEC / 60)}分後に再試行してください。` };
  }

  cache.put(PASSCODE_ATTEMPT_KEY, String(newCount), PASSCODE_LOCKOUT_SEC);
  return { ok: false, message: 'パスコードが正しくありません' };
}

function getRemoteSettings() {
  const props = PropertiesService.getScriptProperties();
  const raw = props.getProperty(SETTINGS_PROP_KEY);

  if (!raw) {
    return { success: true, settings: DEFAULT_SETTINGS, updatedAt: null, updatedBy: '' };
  }
  try {
    const wrapper = JSON.parse(raw);
    const merged = Object.assign({}, DEFAULT_SETTINGS, wrapper.settings || {});
    return { success: true, settings: merged, updatedAt: wrapper.updatedAt || null, updatedBy: wrapper.updatedBy || '' };
  } catch (e) {
    return { success: false, message: '保存済み設定の読み込みに失敗しました: ' + e.message };
  }
}

function _enforceExclusiveOperatingModes(merged, incoming) {
  if (!merged.maintenanceMode || !merged.lendingSuspended) return null;
  if (incoming.maintenanceMode === true && incoming.lendingSuspended === true) {
    return 'システムメンテナンスと貸出休止は同時に有効にできません';
  }
  if (incoming.maintenanceMode === true) merged.lendingSuspended = false;
  else if (incoming.lendingSuspended === true) merged.maintenanceMode = false;
  else merged.lendingSuspended = false;
  return null;
}

function updateRemoteSettings(params) {
  const { passcode, data, updatedBy } = params || {};

  const passcodeCheck = verifyPasscodeWithLockout(passcode);
  if (!passcodeCheck.ok) {
    return { success: false, message: passcodeCheck.message };
  }
  if (!data) {
    return { success: false, message: '設定データがありません' };
  }

  let incoming;
  try {
    incoming = JSON.parse(data);
  } catch (e) {
    return { success: false, message: '設定データの形式が不正です: ' + e.message };
  }

  const props = PropertiesService.getScriptProperties();
  let current = {};
  const raw = props.getProperty(SETTINGS_PROP_KEY);
  if (raw) {
    try { current = JSON.parse(raw).settings || {}; } catch (e) { current = {}; }
  }

  const merged = Object.assign({}, DEFAULT_SETTINGS, current, incoming);
  const operatingModeError = _enforceExclusiveOperatingModes(merged, incoming);
  if (operatingModeError) return { success: false, message: operatingModeError };
  if (incoming.classOptions !== undefined) {
    if (!Array.isArray(incoming.classOptions) || incoming.classOptions.length < 1 || incoming.classOptions.length > 20
      || incoming.classOptions.some(value => typeof value !== 'string' || !value.trim() || value.trim().length > 12)
      || new Set(incoming.classOptions.map(value => value.trim().toLocaleLowerCase())).size !== incoming.classOptions.length) {
      return { success: false, message: '学級の候補は重複のない1〜20件の文字列で指定してください' };
    }
    merged.classOptions = incoming.classOptions.map(value => value.trim());
  }
  if (incoming.lendingSuspendedUntil !== undefined && incoming.lendingSuspendedUntil !== '' &&
      !_rsValidDateOnly(incoming.lendingSuspendedUntil)) {
    return { success: false, message: '貸出休止期限は有効な日付で指定してください' };
  }
  if ((incoming.lendingSuspended !== undefined || incoming.lendingSuspendedUntil !== undefined) &&
      _rsSuspensionValidation(merged)) {
    return { success: false, message: _rsSuspensionValidation(merged) };
  }

  const wrapper = {
    settings: merged,
    updatedAt: new Date().toISOString(),
    updatedBy: updatedBy || '(不明)'
  };

  props.setProperty(SETTINGS_PROP_KEY, JSON.stringify(wrapper));

  _syncSettingsTriggers(merged, '[updateRemoteSettings]');

  return { success: true, message: '設定を保存しました', updatedAt: wrapper.updatedAt, settings: merged };
}

// ============================================================
// ローカルサーバー(server.js / local-db)からのミラー同期
// ------------------------------------------------------------
// server.js 側の local-db/sync.js が、書き込み系操作の直後および
// 一定間隔ごとに、SQLite上の全データのスナップショットをまるごと
// POSTしてくる。差分計算はせず、各シートのヘッダー行を残したまま
// データ行を書き直す方式にする(件数が少ない学校規模の運用では、
// これが最も壊れにくい)。
//
// 【過去の記録を消さない】
// 書き直すとき、シート上にあって今回のスナップショットに無い行は
// 「ローカルDB側で自動削除された過去の記録」とみなして残す。
// 期限切れブラックリスト・期限切れユーザー管理などはローカルでは
// 自動削除されるが、スプレッドシートには履歴として残り続ける。
// ローカルで「全履歴削除」を実行したときだけ、params.replaceHistory を
// 受け取って貸出記録を完全置換する。
//
// 認証は初回ペアリング方式のトークンで行う（上部の説明を参照）。
// スクリプトプロパティに記録済みのトークンとリクエストのtokenが
// 完全一致した場合のみ書き込みを行う。
// まだ誰ともペアリングされておらず、かつトークンが送られてこなかった
// 場合は、事故防止のため常に拒否する。
//
// ロックについて: 通常運用では貸出・返却はローカルサーバー(SQLite)側で
// 完結するため、ここで取得するGASのScriptLockが生徒の操作をブロックする
// ことはない。ロックが競合しうるのは「ローカルサーバーがダウンしていて
// GASへ直接貸出リクエストが飛んでいる」という緊急フォールバック運用時
// のみで、その場合も待機は最大20秒に留めている。
// ============================================================
// 設定の保存はローカルサーバー側で完結し、GASへは syncFromLocal で届くだけになった。
// そのため updateRemoteSettings 内にしか無かったトリガー(延滞アラート・先生向けレポート)の
// 再設定が実行されず、通知が一度も予約されない状態になっていた。
// 同期のたびに作り直すとトリガーの作成回数を無駄に消費するので、トリガーに関係する
// 設定値が前回と変わった時だけ再設定する。
function _syncTriggersIfSettingsChanged(settings) {
  const s = settings || {};
  const sig = JSON.stringify([
    !!s.notifyEmailEnabled, s.notifyOnOverdue !== false,
    String(s.notifyEmailAddress || '').trim(),
    !!s.teacherReportEnabled, String(s.teacherReportAddress || '').trim(),
    Array.isArray(s.teacherReportTimes) ? s.teacherReportTimes : []
  ]);
  const props = PropertiesService.getScriptProperties();
  if (props.getProperty('TRIGGER_SETTINGS_SIG') === sig) return;
  if (_syncSettingsTriggers(s, '[syncFromLocal]')) {
    props.setProperty('TRIGGER_SETTINGS_SIG', sig);
  }
}

function _syncSettingsTriggers(settings, logPrefix) {
  const triggers = ScriptApp.getProjectTriggers();
  const s = settings || {};
  const wantsOverdue = !!s.notifyEmailEnabled && s.notifyOnOverdue !== false &&
    !!_resolveNotifyRecipients(s);
  const wantsTeacherReport = !!s.teacherReportEnabled && !!_resolveTeacherReportRecipients(s);
  const teacherReportCount = wantsTeacherReport
    ? (Array.isArray(s.teacherReportTimes) ? s.teacherReportTimes : [])
      .map(_parseHhMm).filter(Boolean).slice(0, TEACHER_REPORT_MAX_TIMES).length
    : 0;
  const managedHandlers = new Set([NOTIFY_TRIGGER_HANDLER, TEACHER_REPORT_TRIGGER_HANDLER]);
  const unmanagedCount = triggers.filter(t => !managedHandlers.has(t.getHandlerFunction())).length;
  if (unmanagedCount + Number(wantsOverdue) + teacherReportCount > 20) {
    console.error(logPrefix + ' トリガー上限により設定を反映できません: 既存=' +
      unmanagedCount + ', 必要=' + (Number(wantsOverdue) + teacherReportCount) + ', 上限=20');
    return false;
  }

  let ok = true;
  try { _syncOverdueEmailTrigger(settings, triggers); }
  catch (e) { ok = false; console.error(logPrefix + ' 延滞アラートのトリガー設定エラー: ' + e.message); }
  try { _syncTeacherReportTriggers(settings, triggers); }
  catch (e) { ok = false; console.error(logPrefix + ' 先生向けレポートのトリガー設定エラー: ' + e.message); }
  return ok;
}

// 同期状態シートを更新する。同期の成否をスプレッドシート上で
// 確認できるようにするが、この書き込み自体の失敗で同期を止めない。
function _recordSyncStatus(result, errorMessage) {
  try {
    const props = PropertiesService.getScriptProperties();
    const now = new Date();
    const tz = (Session.getScriptTimeZone && Session.getScriptTimeZone()) || 'Asia/Tokyo';
    const nowText = Utilities.formatDate(now, tz, 'yyyy/MM/dd HH:mm:ss');
    const isSuccess = result === 'success';
    let lastSuccess = props.getProperty(SYNC_STATUS_LAST_SUCCESS_KEY) || '';

    if (isSuccess) {
      lastSuccess = nowText;
      props.setProperty(SYNC_STATUS_LAST_SUCCESS_KEY, lastSuccess);
      props.setProperty(SYNC_STATUS_LAST_ERROR_KEY, '');
    } else {
      props.setProperty(SYNC_STATUS_LAST_ERROR_KEY, String(errorMessage || ''));
    }
    props.setProperty(SYNC_STATUS_LAST_ATTEMPT_KEY, nowText);
    props.setProperty(SYNC_STATUS_LAST_RESULT_KEY, isSuccess ? 'success' : 'failure');

    const sh = getSheet(SHEET_SYNC_STATUS);
    if (sh.getLastRow() === 0) {
      sh.appendRow(['項目', '内容']);
      _formatSyncStatusSheet(sh);
    }
    if (sh.getMaxRows() < 6) {
      sh.insertRowsAfter(sh.getMaxRows(), 6 - sh.getMaxRows());
    }
    sh.getRange(2, 1, 5, 2).setValues([
      ['最終成功日時', lastSuccess || '（まだ成功していません）'],
      ['最終試行日時', nowText],
      ['最終結果', isSuccess ? '成功' : '失敗'],
      ['最終エラー', isSuccess ? '' : String(errorMessage || '')],
      ['最終同期元', 'ローカルサーバー']
    ]);
  } catch (e) {
    // 状態表示の失敗で本来の同期結果を壊さない。
    console.warn('[sync-status] 同期状態シートを更新できません: ' + (e && e.message ? e.message : e));
  }
}

function syncFromLocal(params) {
  // _authorizeRequest で認証済みのトークンを優先して使う。
  // 自動ペアリング直後は「同じ実行内で書き込み直後の値がまだ
  // 読み戻せない」ことがあるため、プロパティの読み直しには
  // 依存しない。
  const expectedToken = _currentSyncToken();

  if (!expectedToken || !params || !_timingSafeStringEqual(_normalizeToken(params.token), expectedToken)) {
    return { success: false, message: '同期トークンが一致しません（ペアリングされていないか、トークンが変わっています）' };
  }

  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
  } catch (e) {
    _recordSyncStatus('failure', '他の同期処理が実行中のため待機がタイムアウトしました');
    return { success: false, message: '他の同期処理が実行中のため待機がタイムアウトしました' };
  }

  // 通常の同期は、シート上に残っている過去の行を保持したまま書き直す。
  // ローカルで「全履歴削除」をしたとき(params.replaceHistory)だけ、
  // 貸出記録を完全置換して、ローカルに無い行も消す。
  const replaceHistory = params.replaceHistory === true;

  try {
    const errors = [];

    try { _replaceActiveSheet(params.active || []); }
    catch (e) { errors.push('貸出中: ' + e.message); }

    try { _replaceHistorySheet(params.history || [], replaceHistory); }
    catch (e) { errors.push('貸出記録: ' + e.message); }

    try { _replaceBlacklistSheet(params.blacklist || []); }
    catch (e) { errors.push('ブラックリスト: ' + e.message); }

    try { _replaceUsersSheet(params.users || []); }
    catch (e) { errors.push('ユーザー管理: ' + e.message); }

    try { _replaceFailuresSheet(params.failures || []); }
    catch (e) { errors.push('故障一覧: ' + e.message); }

    if (params.settings) {
      try {
        const wrapper = {
          settings: Object.assign({}, DEFAULT_SETTINGS, params.settings),
          updatedAt: new Date().toISOString(),
          updatedBy: '(ローカル端末からの同期)'
        };
        PropertiesService.getScriptProperties().setProperty(SETTINGS_PROP_KEY, JSON.stringify(wrapper));
        _syncTriggersIfSettingsChanged(wrapper.settings);
      } catch (e) {
        errors.push('設定: ' + e.message);
      }
    }

    if (errors.length > 0) {
      const message = '一部の同期に失敗しました: ' + errors.join(' / ');
      _recordSyncStatus('failure', message);
      return { success: false, message: message };
    }

    // ── リモート設定の郵便受けポーリングを同一リクエストに相乗り ──
    // syncFromLocal と remoteSettingsSync を別々に呼ぶと GAS への HTTP 呼び出しが
    // 2 倍になってレート制限に近づく。params.rsSync が true のときだけ相乗りし、
    // 結果を rsSync フィールドに入れて返す。これにより 2 回のリクエストが 1 回に減る。
    let rsSyncResult = null;
    if (params.rsSync) {
      try {
        rsSyncResult = _remoteSettingsSyncInner(params.rsResults, params.rsPolicy);
      } catch (e) {
        rsSyncResult = { success: false, message: 'リモート設定の取得中にエラーが発生しました: ' + e.message };
      }
    }

    _recordSyncStatus('success', '');
    const response = { success: true, message: '同期しました', syncedAt: new Date().toISOString() };
    if (rsSyncResult !== null) response.rsSync = rsSyncResult;
    return response;
  } catch (e) {
    _recordSyncStatus('failure', e && e.message ? e.message : String(e));
    throw e;
  } finally {
    lock.releaseLock();
  }
}

// remoteSettingsSync のコアロジックを切り出した内部関数。
// syncFromLocal から相乗り呼び出しされる場合と、単独の remoteSettingsSync から
// 呼ばれる場合の両方で使う。ロック取得は呼び出し元が担う。
function _remoteSettingsSyncInner(resultsParam, policyParam) {
  _rsSavePolicy(policyParam);
  const sh = _rsRequestSheet();
  let rows = _rsReadRequests(sh);
  const byId = {};
  rows.forEach(function (r) { byId[String(r.v[RS_COL.id - 1])] = r; });

  const results = Array.isArray(resultsParam) ? resultsParam.slice(0, 50) : [];
  results.forEach(function (res) {
    const r = res && byId[String(res.id)];
    if (!r || RS_REPORT_STATES.indexOf(res.state) < 0) return;
    const cur = String(r.v[RS_COL.state - 1]);
    if (RS_OPEN_STATES.indexOf(cur) < 0) return;
    if (res.state === 'received') {
      if (cur === 'sent') _rsSetState(sh, r.row, 'received');
      return;
    }
    let result = String(res.note || '');
    if (Array.isArray(res.appliedKeys) && res.appliedKeys.length > 0) {
      const labels = res.appliedKeys.map(function (k) { return RS_SCHEMA[k] ? RS_SCHEMA[k].label : k; }).join('、');
      result = '適用: ' + labels + (result ? ' / ' + result : '');
    }
    _rsSetState(sh, r.row, res.state, { decidedAt: res.decidedAt || '', decidedBy: res.decidedBy || '', result: result });
  });

  rows = _rsReadRequests(sh);
  const nowMs = Date.now();
  const requests = [];
  const cancelIds = [];
  rows.forEach(function (r) {
    const state = String(r.v[RS_COL.state - 1]);
    if (state === 'sent' || state === 'received') {
      const data = _rsParse(r.v[RS_COL.json - 1]);
      if (data && Date.parse(data.expiresAt) <= nowMs) {
        _rsSetState(sh, r.row, 'expired', { result: '期限内に承認されませんでした' });
        return;
      }
      if (state === 'sent' && data) requests.push(data);
    } else if (state === 'cancel_requested') {
      cancelIds.push(String(r.v[RS_COL.id - 1]));
    }
  });
  return { success: true, requests: requests, cancelIds: cancelIds, serverTime: new Date().toISOString() };
}

// シートのヘッダー行(1行目)だけを残し、データ行の内容・背景色・文字色・太字をすべてリセットする。
// clearContent() のみだと背景色や書式が残り、データが0件になった後も空行に色が残り続けるため、
// setBackground(null) / setFontColor(null) / setFontWeight('normal') も一緒にリセットする。
function _clearSheetRows(sh) {
  const lastRow = sh.getLastRow();
  if (lastRow > 1) {
    const lastCol = Math.max(sh.getLastColumn(), 1);
    const range = sh.getRange(2, 1, lastRow - 1, lastCol);
    range.clearContent();
    range.setBackground(null);     // 背景色をデフォルト(白)にリセット
    range.setFontColor(null);      // 文字色をデフォルトにリセット
    range.setFontWeight('normal'); // 太字をリセット
  }
}

// セル値を比較用の文字列にする。日付は「同じ瞬間か」で比較し、
// 文字列として固定するために付けた先頭のアポストロフィは無視する。
// (シートから読み戻した値と、書き込む直前の値が同じ行かどうかを
//  判定するために使う。ここがずれると毎回の同期で同じ行が増えてしまう)
function _sheetCellSignature(value) {
  if (value === null || value === undefined) return '';
  if (Object.prototype.toString.call(value) === '[object Date]') {
    const time = value.getTime();
    return '@' + (isFinite(time) ? time : 'invalid');
  }
  return String(value).replace(/^'/, '');
}

// 中身が空の行(書式だけの行)かどうか。
function _rowIsBlank(row, cols) {
  for (let i = 0; i < cols; i++) {
    if (_sheetCellSignature(row[i]) !== '') return false;
  }
  return true;
}

// 日時セルを比較用の文字列にする。DateでもISO文字列でも
// 同じ瞬間なら同じ値になるようにする。
function _sheetDateSignature(value) {
  if (value === null || value === undefined || value === '') return '';
  if (Object.prototype.toString.call(value) === '[object Date]') {
    const time = value.getTime();
    return isFinite(time) ? String(time) : '';
  }
  const parsed = Date.parse(String(value));
  return isNaN(parsed) ? String(value) : String(parsed);
}

// シートに既にある行のうち、今回のスナップショットに無い行を末尾に残す。
// ローカルDB側の自動削除(期限切れブラックリスト・期限切れユーザー管理など)
// やDBの入れ替えでローカルから消えた行も、スプレッドシートには残す。
//
// keyOf は「同じ記録かどうか」を判定するキー(記録IDなど)。
// 行の全セル比較ではないので、同じ記録の内容が更新された場合は
// 古い行を残さず、今回の内容で置き換わる。
function _mergePreservedRows(sh, values, cols, keyOf) {
  const lastRow = sh.getLastRow();
  if (lastRow <= 1) return values;
  const existingCols = Math.max(cols, sh.getLastColumn() || cols);
  const existing = sh.getRange(2, 1, lastRow - 1, existingCols).getValues();
  const incoming = new Set(values.map(row => keyOf(row)));
  const seen = new Set();
  const preserved = [];
  existing.forEach(raw => {
    const row = raw.slice(0, cols);
    // 中身が空の行(書式だけの行)は残さない。
    if (_rowIsBlank(row, cols)) return;
    const key = keyOf(row);
    if (incoming.has(key) || seen.has(key)) return;
    seen.add(key);
    preserved.push(row);
  });
  return values.concat(preserved);
}

// 「貸出記録」の同一性キー(記録ID)。
function _historyRowKey(row) {
  return _sheetCellSignature(row[0]);
}

// 「ブラックリスト」の同一性キー(メールアドレス + 登録日時)。
function _blacklistRowKey(row) {
  return [_sheetCellSignature(row[0]), _sheetDateSignature(row[3])].join('\u0002');
}

// 「ユーザー管理」の同一性キー(メールアドレス + 名前)。
function _usersRowKey(row) {
  return [_sheetCellSignature(row[0]), _sheetCellSignature(row[1])].join('\u0002');
}

// 「故障一覧」の同一性キー(端末番号 + 報告日時 + 記録ID)。
function _failureRowKey(row) {
  return [
    _sheetCellSignature(row[0]),
    _sheetDateSignature(row[1]),
    _sheetCellSignature(row[6])
  ].join('\u0002');
}

// ヘッダー行を残したままデータ行をすべて消してから書き直す。
// values が空の場合はデータ行を消すだけ。シートの行数が足りなければ
// 先に増やす(足りないまま setValues すると範囲外エラーで、消した後の
// 空シートが残ってしまうため)。
function _writeSheetData(sh, values, cols) {
  const requiredRows = values.length + 1;
  if (sh.getMaxRows() < requiredRows) {
    sh.insertRowsAfter(sh.getMaxRows(), requiredRows - sh.getMaxRows());
  }
  _clearSheetRows(sh);
  const batchSize = 2000;
  for (let offset = 0; offset < values.length; offset += batchSize) {
    const batch = values.slice(offset, offset + batchSize);
    sh.getRange(offset + 2, 1, batch.length, cols).setValues(batch);
  }
}

// 「貸出中」は今の状態を映すシートなので、返却済みになった行は残さない
// (返却した記録は「貸出記録」側に残る)。
function _replaceActiveSheet(rows) {
  const sh = getSheet(SHEET_ACTIVE);
  const values = rows.map(r => [
    r.id || '',
    sheetSafeText(r.name),
    r.grade || '',
    r.className || '',
    r.attendanceNumber ? "'" + r.attendanceNumber : '',
    r.email ? "'" + r.email : '',
    r.deviceId || '',
    r.dob || '',
    r.checkoutTime ? new Date(r.checkoutTime) : '',
    r.sessionId || ''
  ]);
  _writeSheetData(sh, values, 10);
  _formatActiveSheet(sh); // データ0件でも書式・列幅をリセットする
}

function _replaceHistorySheet(rows, replaceAll) {
  const sh = getSheet(SHEET_HISTORY);
  const values = rows.map(r => [
    r.id || '',
    sheetSafeText(r.name),
    r.grade || '',
    r.className || '',
    r.attendanceNumber ? "'" + r.attendanceNumber : '',
    r.email ? "'" + r.email : '',
    r.deviceId || '',
    r.dob || '',
    r.checkoutTime ? new Date(r.checkoutTime) : '',
    r.sessionId || '',
    r.returnTime ? new Date(r.returnTime) : '',
    r.status || ''
  ]);
  // 通常はシート上の過去の行を残したまま書き直す。
  // 全履歴削除が指示されたとき(replaceAll)だけ完全置換する。
  const finalValues = replaceAll ? values : _mergePreservedRows(sh, values, 12, _historyRowKey);
  // 書き込み前に状態列の古い入力規則（許可値が少ないセルレベルの規則）を
  // クリアする。クリアしないと '延滞返却' など新しい許可値の書き込みが
  // 「次のいずれかを選択してください: 貸出中 / 返却済」で拒否され、
  // _formatHistorySheet による規則更新が実行されないまま失敗し続ける。
  try {
    const validationRange = sh.getRange(2, 12, Math.max(sh.getMaxRows() - 1, 1), 1);
    if (typeof validationRange.clearDataValidations === 'function') validationRange.clearDataValidations();
  } catch (e) { /* 規則クリア失敗は書き込みを妨げない */ }
  _writeSheetData(sh, finalValues, 12);
  _formatHistorySheet(sh); // データ0件でも書式・列幅をリセットする
}

function _replaceBlacklistSheet(rows) {
  const sh = getSheet(SHEET_BLACKLIST);
  const values = rows.map(r => [
    r.email ? "'" + r.email : '',
    sheetSafeText(r.name),
    r.reason || '',
    r.createdAt ? new Date(r.createdAt) : '',
    r.expiry || '',
    r.violations || 0
  ]);
  const finalValues = _mergePreservedRows(sh, values, 6, _blacklistRowKey);
  _writeSheetData(sh, finalValues, 6);
  _formatBlacklistSheet(sh);
}

function _replaceUsersSheet(rows) {
  const sh = getSheet(SHEET_USERS);
  const values = rows.map(r => [
    r.email ? "'" + r.email : '',
    sheetSafeText(r.name),
    r.overdueCount || 0,
    r.penaltyCount || 0,
    r.restrictedUntil || ''
  ]);
  const finalValues = _mergePreservedRows(sh, values, 5, _usersRowKey);
  _writeSheetData(sh, finalValues, 5);
  _formatUsersSheet(sh);
}

function _replaceFailuresSheet(rows) {
  const sh = getSheet(SHEET_FAILURES);
  const values = rows.map(r => [
    r.deviceId || '',
    r.reportedAt ? new Date(r.reportedAt) : '',
    sheetSafeText(r.name),
    r.email ? "'" + r.email : '',
    r.resolvedAt ? new Date(r.resolvedAt) : '',
    r.status || '',
    r.loanId || ''
  ]);
  const finalValues = _mergePreservedRows(sh, values, 7, _failureRowKey);
  try {
    const validationRange = sh.getRange(2, 6, Math.max(sh.getMaxRows() - 1, 1), 1);
    if (typeof validationRange.clearDataValidations === 'function') validationRange.clearDataValidations();
  } catch (e) { /* 規則クリア失敗は書き込みを妨げない */ }
  _writeSheetData(sh, finalValues, 7);
  _formatFailuresSheet(sh);
}

function _rsValidDateOnly(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
  if (!match) return false;
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function _rsSuspensionValidation(settings) {
  if (!settings.lendingSuspended) return '';
  const until = settings.lendingSuspendedUntil;
  const today = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  return !until || until === 'unlimited' || (_rsValidDateOnly(until) && until >= today)
    ? ''
    : '貸出休止期限は今日以降の日付、または無期限で指定してください';
}

function _rsSuspensionActive(settings) {
  if (!settings || !settings.lendingSuspended) return false;
  const until = settings.lendingSuspendedUntil;
  return !_rsValidDateOnly(until) ||
    until >= Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
}

function _modeBlockMessage(kind) {
  const current = getRemoteSettings();
  const settings = (current && current.settings) || DEFAULT_SETTINGS;

  if (settings.maintenanceMode) {
    return 'ただいまシステムメンテナンス中のため、貸出・返却はご利用いただけません。';
  }
  if (_rsSuspensionActive(settings)) {
    if (kind !== 'checkout') return null;
    const until = settings.lendingSuspendedUntil;
    const deadline = _rsValidDateOnly(until)
      ? '（' + Number(until.slice(0, 4)) + '年' + Number(until.slice(5, 7)) + '月' + Number(until.slice(8, 10)) + '日まで）'
      : '';
    return '現在、端末の貸出を休止しています' + deadline + '。返却は通常どおりご利用いただけます。';
  }
  return null;
}

function getSpreadsheet() {
  if (SS_ID) return SpreadsheetApp.openById(SS_ID);
  return SpreadsheetApp.getActiveSpreadsheet();
}

function getSheet(name) {
  const ss = getSpreadsheet();
  let sh = ss.getSheetByName(name);
  if (!sh) {
    console.warn('[getSheet] シートが見つからないため新規作成: ' + name);
    sh = ss.insertSheet(name);
    initSheetHeader(sh, name);
    applySheetFormat(sh, name);
  }
  if (name === SHEET_HISTORY || name === SHEET_ACTIVE) _ensureLoanSheetSchema(sh, name);
  return sh;
}

function _loanSheetHeaders(name) {
  return name === SHEET_HISTORY
    ? ['記録ID', '名前', '学年', '学級', '出席番号', 'メールアドレス', '端末番号', '生年月日', '貸出日時', 'セッションID', '返却日時', '状態']
    : ['記録ID', '名前', '学年', '学級', '出席番号', 'メールアドレス', '端末番号', '生年月日', '貸出日時', 'セッションID'];
}

function _ensureLoanSheetSchema(sh, name) {
  const expected = _loanSheetHeaders(name);
  const headers = sh.getRange(1, 1, 1, Math.min(sh.getLastColumn() || expected.length, expected.length)).getValues()[0];
  if (expected.every((value, index) => headers[index] === value)) return;

  const legacy = name === SHEET_HISTORY
    ? ['記録ID', '名前', 'メールアドレス', '端末番号', '生年月日', '貸出日時', 'セッションID', '返却日時', '状態']
    : ['記録ID', '名前', 'メールアドレス', '端末番号', '生年月日', '貸出日時', 'セッションID'];
  const isLegacy = legacy.every((value, index) => headers[index] === value);
  if (isLegacy) {
    sh.insertColumnsAfter(2, 3);
    sh.getRange(1, 1, 1, expected.length).setValues([expected]);
    applySheetFormat(sh, name);
    return;
  }
  if (headers.every((value, index) => !value || value === expected[index])) {
    sh.getRange(1, 1, 1, expected.length).setValues([expected]);
    applySheetFormat(sh, name);
    return;
  }
  throw new Error(name + 'シートの列構成を認識できません。ヘッダーを確認してください。');
}

function initSheetHeader(sh, name) {
  if (name === SHEET_HISTORY) {
    sh.appendRow(_loanSheetHeaders(name));
  } else if (name === SHEET_ACTIVE) {
    sh.appendRow(_loanSheetHeaders(name));
  } else if (name === SHEET_BLACKLIST) {
    sh.appendRow(['メールアドレス','名前','理由','登録日時','解除予定日','違反歴']);
  } else if (name === SHEET_USERS) {
    sh.appendRow(['メールアドレス','名前','延滞回数','ペナルティ回数','最終ペナルティ解除日']);
  } else if (name === SHEET_FAILURES) {
    sh.appendRow(['端末番号', '報告日時', '名前', 'メールアドレス', '完了日時', '状態', '記録ID']);
  } else if (name === SHEET_EMAIL_VERIFY) {
    sh.appendRow(['記録日時', '種別', '名前', 'メールアドレス', '送信結果', '判定', '理由']);
  } else if (name === SHEET_SYNC_STATUS) {
    sh.appendRow(['項目', '内容']);
  }
}

function applySheetFormat(sh, name) {
  if (name === SHEET_HISTORY) {
    _formatHistorySheet(sh);
  } else if (name === SHEET_ACTIVE) {
    _formatActiveSheet(sh);
  } else if (name === SHEET_BLACKLIST) {
    _formatBlacklistSheet(sh);
  } else if (name === SHEET_USERS) {
    _formatUsersSheet(sh);
  } else if (name === SHEET_FAILURES) {
    _formatFailuresSheet(sh);
  } else if (name === SHEET_EMAIL_VERIFY) {
    _formatEmailVerifySheet(sh);
  } else if (name === SHEET_SYNC_STATUS) {
    _formatSyncStatusSheet(sh);
  }
}

// ------------------------------------------------------------
// 【手動実行用】既存シートのデザイン・列幅を最新版に再適用する
// ------------------------------------------------------------
// applySheetFormat() は getSheet() がシートを「新規作成」した時にしか
// 呼ばれないため、Code.gs の列幅・配色を変更しても、既にできあがって
// いるスプレッドシート（本番で運用中のシート）には自動では反映されない。
// このスプレッドシートの見た目を最新のデザインに更新したい場合は、
// スクリプトエディタの関数選択プルダウンから rebuildAllSheetFormats を
// 選び、実行ボタンを押すこと（データ自体は一切変更・削除されない。
// 書式・列幅・行の高さ・ヘッダー配色などの見た目だけが更新される）。
function rebuildAllSheetFormats() {
  const targets = [
    SHEET_HISTORY,
    SHEET_ACTIVE,
    SHEET_BLACKLIST,
    SHEET_USERS,
    SHEET_FAILURES,
    SHEET_EMAIL_VERIFY,
    SHEET_SYNC_STATUS,
  ];

  targets.forEach(name => {
    const sh = getSheet(name); // 既存シートを取得（無ければヘッダー付きで新規作成）
    applySheetFormat(sh, name);
  });

  const spreadsheet = getSpreadsheet();
  const remoteInput = spreadsheet.getSheetByName(SHEET_RS_INPUT);
  if (remoteInput) _formatRemoteSettingsInputSheet(remoteInput);
  const remoteRequests = spreadsheet.getSheetByName(SHEET_RS_REQUESTS);
  if (remoteRequests) _formatRemoteSettingsRequestSheet(remoteRequests);

  SpreadsheetApp.flush();
  console.log('全シートのデザイン・列幅を最新の設定で再適用しました。');
}

// ------------------------------------------------------------
// 【手動実行用】状態列の入力規則を強制リセットする
// ------------------------------------------------------------
// rebuildAllSheetFormats でも修正されるが、syncFromLocal の次回実行まで
// 待てない場合や、特定のセルに古い規則が残り続けている場合に使う。
// スクリプトエディタのプルダウンから fixStatusValidation を選んで実行すること。
// データは一切変更されない（入力規則のみリセットする）。
function fixStatusValidation() {
  const sh = getSheet(SHEET_HISTORY);
  _setStatusValidation(sh, 12, ['貸出中', '返却済', '延滞返却', '返却済(管理者による強制返却)', '準備中を管理者が解除']);
  SpreadsheetApp.flush();
  console.log('[fixStatusValidation] 貸出記録シートの状態列入力規則を修正しました。');
}

// ------------------------------------------------------------
// 【共通ヘルパー】罫線・フィルタ・保護・入力規則・見出し注記
// ------------------------------------------------------------
// 各シートの _format*Sheet() 関数から呼び出す共通パーツ。
// setHiddenGridlines(true) と組み合わせることで、スプレッドシート
// 既定の薄いグレー罫線ではなく、意図して引いた罫線だけが見える
// 「デザインされた表」の見た目になる。
function _applyTableBorders(sh, totalCols, dataRowCount) {
  const totalRows = 1 + Math.max(dataRowCount, 1);
  const range = sh.getRange(1, 1, totalRows, totalCols);

  // 外枠は太め、内側の縦線・横線は薄めにして情報の主従を分ける。
  range.setBorder(true, true, true, true, true, true,
                   COLOR.border, SpreadsheetApp.BorderStyle.SOLID);
  range.setBorder(true, true, true, true, null, null,
                   COLOR.borderOuter, SpreadsheetApp.BorderStyle.SOLID_MEDIUM);

  // ヘッダー行の下側だけは、本文との境界がひと目でわかるよう強調する。
  sh.getRange(1, 1, 1, totalCols)
    .setBorder(null, null, true, null, null, null,
               COLOR.headerBorder, SpreadsheetApp.BorderStyle.SOLID_MEDIUM);
}

// 既存のベーシックフィルタを一度外してから同じ範囲に張り直す。
// rebuildAllSheetFormats() を何度実行してもエラーにならないようにするため。
function _setupBasicFilter(sh, totalCols) {
  const existing = sh.getFilter();
  if (existing) existing.remove();
  const rows = Math.max(sh.getMaxRows(), 2);
  sh.getRange(1, 1, rows, totalCols).createFilter();
}

// ヘッダー行を「警告つきで保護」する。スクリプト(このGAS自身)からの
// 書き込みは常に許可されるため同期処理には一切影響しない。手作業で
// ヘッダーを誤って書き換えそうになった時にだけ、担当の先生に警告を
// 表示して一呼吸置いてもらうためのもの。
function _protectHeaderRow(sh, totalCols) {
  const existing = sh.getProtections(SpreadsheetApp.ProtectionType.RANGE);
  existing.forEach(p => { if (p.getDescription() === 'HEADER_ROW_GUARD') p.remove(); });

  const protection = sh.getRange(1, 1, 1, totalCols).protect();
  protection.setDescription('HEADER_ROW_GUARD');
  protection.setWarningOnly(true); // ブロックはせず、警告ダイアログのみ表示
}

function _applyStandardSheetStyle(sh, totalCols, columnWidths, filterCols, configureTable) {
  const palette = _sheetPalette(sh);
  const maxRows = Math.max(sh.getMaxRows(), 2);
  const table = sh.getRange(1, 1, maxRows, totalCols);
  table.setFontFamily('Noto Sans JP, Arial, sans-serif')
    .setFontSize(10)
    .setFontColor('#0f172a')
    .setVerticalAlignment('middle')
    .setWrapStrategy(SpreadsheetApp.WrapStrategy.CLIP);

  const header = sh.getRange(1, 1, 1, totalCols);
  header.setBackground(palette.header)
    .setFontColor(COLOR.headerText)
    .setFontWeight('bold')
    .setFontSize(11)
    .setHorizontalAlignment('center')
    .setVerticalAlignment('middle')
    .setWrapStrategy(SpreadsheetApp.WrapStrategy.CLIP)
    .setBorder(true, true, true, true, false, false,
      palette.border, SpreadsheetApp.BorderStyle.SOLID_MEDIUM);
  sh.setRowHeight(1, 46);

  columnWidths.forEach((width, index) => sh.setColumnWidth(index + 1, width));
  sh.setTabColor(palette.tab);
  if (configureTable !== false) {
    sh.setFrozenRows(1);
    sh.setHiddenGridlines(true);
    _applyTableBorders(sh, totalCols, maxRows - 1);
    const interactiveCols = filterCols || totalCols;
    _setupBasicFilter(sh, interactiveCols);
    _protectHeaderRow(sh, interactiveCols);
  }

  const lastRow = sh.getLastRow();
  if (lastRow > 1) sh.setRowHeights(2, lastRow - 1, 34);
  _fitSheetColumns(sh, totalCols);
}

// 状態列などをドロップダウン選択式にし、手入力による表記ゆれ
// （例:「返却済み」「返却済 」など）を防いで集計・条件付き書式が
// 常に正しく機能するようにする。
function _setStatusValidation(sh, col, values) {
  // setAllowInvalid(true): リスト外の値でも書き込みを拒否しない（赤枠で警告するのみ）。
  // システムが書き込む値（'返却済(管理者による強制返却)' 等）がリストに含まれていない場合に
  // 同期エラーになるのを防ぐため、常に true にする。
  //
  // 【バグ修正】Googleスプレッドシートはセルレベルの入力規則が範囲レベルより
  // 優先される仕様がある。旧バージョンで setAllowInvalid(false) や選択肢が
  // 少ない規則をセル単位で設定していた場合、列全体に新しい規則を上書きしても
  // 該当セルだけ古い規則が残り続け、同期時に「次のいずれかを選択してください:
  // 貸出中 / 返却済」というエラーで書き込みを拒否される原因になっていた。
  // 新しい規則を設定する前に既存の入力規則を一度完全にクリアすることで、
  // セルレベルの古い規則が残る問題を解消する。
  const range = sh.getRange(2, col, Math.max(sh.getMaxRows() - 1, 1), 1);
  range.clearDataValidations();
  const rule = SpreadsheetApp.newDataValidation()
    .requireValueInList(values, true)
    .setAllowInvalid(true)
    .setHelpText('次のいずれかを選択してください: ' + values.join(' / '))
    .build();
  range.setDataValidation(rule);
}

// 内部的な列（記録ID・セッションIDなど）のヘッダーに注記を付け、
// 見慣れない担当者でも役割と「手で編集しない方がよい列」がひと目で
// わかるようにする（セルにマウスを乗せると表示される）。
function _setHeaderNote(sh, col, note) {
  sh.getRange(1, col).setNote(note);
}

const _SHEET_COLUMN_MIN_WIDTH_PX = 72;
const _SHEET_COLUMN_MAX_WIDTH_PX = 700;
const _SHEET_COLUMN_TEXT_PADDING_PX = 32;

function _estimateSheetTextWidthPx(value, fontSize) {
  const size = Number(fontSize) || 10;
  const text = value === null || value === undefined ? '' : String(value);
  let lineWidth = 0;
  let maxLineWidth = 0;

  Array.from(text).forEach(character => {
    if (character === '\n' || character === '\r') {
      maxLineWidth = Math.max(maxLineWidth, lineWidth);
      lineWidth = 0;
      return;
    }

    const codePoint = character.codePointAt(0);
    if ((codePoint >= 0x0300 && codePoint <= 0x036f)
      || (codePoint >= 0xfe00 && codePoint <= 0xfe0f)) return;

    if (codePoint === 0x20) {
      lineWidth += size * 0.42;
    } else if (codePoint <= 0x7f) {
      lineWidth += size * 0.78;
    } else if (codePoint >= 0xff61 && codePoint <= 0xff9f) {
      lineWidth += size * 0.65;
    } else {
      lineWidth += size * 1.4;
    }
  });

  return Math.ceil(Math.max(maxLineWidth, lineWidth));
}

function _fitSheetColumns(sh, totalCols) {
  const lastRow = sh.getLastRow();
  if (lastRow < 1 || totalCols < 1) return;

  // ① Sheets の自動調整でまずネイティブの幅を確定させる。
  sh.autoResizeColumns(1, totalCols);

  // ② 自動調整後の実測幅を記録する（後で下限として使う）。
  const autoWidths = Array.from({ length: totalCols }, (_, i) => sh.getColumnWidth(i + 1));

  // ③ 表示値から日本語・全角文字の幅を推定し、各列の必要幅を算出する。
  const values = sh.getRange(1, 1, lastRow, totalCols).getDisplayValues();
  const requiredWidths = Array(totalCols).fill(_SHEET_COLUMN_MIN_WIDTH_PX);
  const rowsWithWrappedContent = new Set();

  values.forEach((row, rowIndex) => {
    row.forEach((value, colIndex) => {
      const textWidth = _estimateSheetTextWidthPx(value, rowIndex === 0 ? 11 : 10);
      const requiredWidth = textWidth + _SHEET_COLUMN_TEXT_PADDING_PX;
      requiredWidths[colIndex] = Math.max(requiredWidths[colIndex], requiredWidth);
      if (rowIndex > 0 && requiredWidth > _SHEET_COLUMN_MAX_WIDTH_PX) {
        rowsWithWrappedContent.add(rowIndex + 1);
      }
    });
  });

  // ④ 自動調整幅・推定幅・事前設定幅の中で最大のものを採用し、上限で丸める。
  requiredWidths.forEach((requiredWidth, index) => {
    const width = Math.min(
      _SHEET_COLUMN_MAX_WIDTH_PX,
      Math.max(requiredWidth, autoWidths[index])
    );
    sh.setColumnWidth(index + 1, width);
  });

  // ⑤ 長文セルは折り返し表示にする。短いセルは CLIP のまま（_applyStandardSheetStyle が設定済み）。
  if (rowsWithWrappedContent.size > 0) {
    const wrappedRows = Array.from(rowsWithWrappedContent).sort((a, b) => a - b);
    wrappedRows.forEach(rowIndex => {
      sh.getRange(rowIndex, 1, 1, totalCols)
        .setWrapStrategy(SpreadsheetApp.WrapStrategy.WRAP);
    });

    // 折り返しが発生した行のみ行高を内容に合わせて自動調整する。
    let start = wrappedRows[0];
    let previous = start;
    wrappedRows.slice(1).forEach(row => {
      if (row === previous + 1) {
        previous = row;
        return;
      }
      sh.autoResizeRows(start, previous - start + 1);
      start = row;
      previous = row;
    });
    sh.autoResizeRows(start, previous - start + 1);
  }

  // ⑥ ヘッダー行は常に固定高さ(46px)に戻す。
  sh.setRowHeight(1, 46);
}

function _sheetPalette(sh) {
  const palettes = {
    '貸出記録': { header: '#1e3a8a', border: '#1e40af', tab: '#2563eb' },
    '貸出中': { header: '#166534', border: '#15803d', tab: '#16a34a' },
    'ブラックリスト': { header: '#991b1b', border: '#b91c1c', tab: '#dc2626' },
    'ユーザー管理': { header: '#334155', border: '#475569', tab: '#64748b' },
    '故障一覧': { header: '#9a3412', border: '#c2410c', tab: '#f97316' },
    'メールアドレス検証': { header: '#115e59', border: '#0f766e', tab: '#14b8a6' },
    'リモート設定入力': { header: '#155e75', border: '#0e7490', tab: '#06b6d4' },
    'リモート設定依頼': { header: '#5b21b6', border: '#6d28d9', tab: '#8b5cf6' }
  };
  return palettes[sh.getName()] || {
    header: COLOR.headerHistory,
    border: COLOR.headerBorder,
    tab: COLOR.headerHistory
  };
}

function _formatHistorySheet(sh) {
  const totalCols = 12;
  const usedRows = Math.max(1, sh.getLastRow());

  const hdr = sh.getRange(1, 1, 1, totalCols);
  hdr.setBackground(COLOR.headerHistory)
     .setFontColor(COLOR.headerText)
     .setFontWeight('bold')
     .setFontSize(11)
     .setHorizontalAlignment('center')
     .setVerticalAlignment('middle')
     .setBorder(true, true, true, true, false, false,
                COLOR.headerBorder, SpreadsheetApp.BorderStyle.SOLID_MEDIUM);
  sh.setRowHeight(1, 40);

  const colWidths = [280, 160, 80, 80, 100, 340, 100, 125, 170, 280, 170, 130];
  sh.getRange(1, 1, usedRows, 1).setHorizontalAlignment('left');   // 記録ID
  sh.getRange(1, 2, usedRows, 1).setHorizontalAlignment('left');   // 名前
  sh.getRange(1, 3, usedRows, 3).setHorizontalAlignment('center'); // 学年・学級・出席番号
  sh.getRange(1, 5, usedRows, 1).setNumberFormat('@');             // 出席番号（先頭の0を保持）
  sh.getRange(1, 6, usedRows, 1).setHorizontalAlignment('left')
                                       .setNumberFormat('@');           // メールアドレス（文字列として保持）
  sh.getRange(1, 7, usedRows, 2).setHorizontalAlignment('center'); // 端末番号・生年月日
  sh.getRange(1, 9, usedRows, 1).setHorizontalAlignment('center'); // 貸出日時
  sh.getRange(1, 10, usedRows, 1).setHorizontalAlignment('left');  // セッションID
  sh.getRange(1, 11, usedRows, 2).setHorizontalAlignment('center');// 返却日時・状態

  if (usedRows > 1) {
    sh.getRange(2, 9, usedRows - 1, 1).setNumberFormat('yyyy/MM/dd HH:mm');
    sh.getRange(2, 11, usedRows - 1, 1).setNumberFormat('yyyy/MM/dd HH:mm');
  }

  sh.setFrozenRows(1);
  sh.setFrozenColumns(2); // 記録ID・名前は横スクロールしても常に見える

  sh.getRange(1, 1, usedRows, totalCols)
    .setFontFamily('Noto Sans JP, Arial, sans-serif')
    .setFontSize(11)
    .setVerticalAlignment('middle');

  sh.setHiddenGridlines(true);
  _applyTableBorders(sh, totalCols, usedRows - 1);
  _setupBasicFilter(sh, totalCols);
  _protectHeaderRow(sh, totalCols);
  _setStatusValidation(sh, 12, ['貸出中', '返却済', '延滞返却', '返却済(管理者による強制返却)', '準備中を管理者が解除']);
  _setHeaderNote(sh, 1, 'システムが自動採番する内部ID。手動で編集・削除しないでください。');
  _setHeaderNote(sh, 10, '貸出セッションを識別する内部ID。手動で編集しないでください。');
  sh.setTabColor(COLOR.headerHistory);

  _applyStandardSheetStyle(sh, totalCols, colWidths, null, false);
  _refreshHistoryRowStyles(sh);
}

function _formatBlacklistSheet(sh) {
  const totalCols = 6;
  const tabColor = '#dc2626';

  const hdr = sh.getRange(1, 1, 1, totalCols);
  hdr.setBackground(tabColor)
     .setFontColor(COLOR.headerText)
     .setFontWeight('bold')
     .setFontSize(11)
     .setHorizontalAlignment('center')
     .setVerticalAlignment('middle')
     .setBorder(true, true, true, true, false, false,
                '#7f1d1d', SpreadsheetApp.BorderStyle.SOLID_MEDIUM);
  sh.setRowHeight(1, 40);

  const colWidths = [340, 160, 440, 170, 170, 110];
  sh.getRange(1, 1, sh.getMaxRows(), 1).setHorizontalAlignment('left')
                                       .setNumberFormat('@');           // メールアドレス（文字列として保持）
  sh.getRange(1, 2, sh.getMaxRows(), 1).setHorizontalAlignment('left');
  sh.getRange(1, 3, sh.getMaxRows(), 1).setHorizontalAlignment('left'); // 理由（1行表示）
  sh.getRange(1, 4, sh.getMaxRows(), 1).setHorizontalAlignment('center');
  sh.getRange(1, 5, sh.getMaxRows(), 1).setHorizontalAlignment('center');
  sh.getRange(1, 6, sh.getMaxRows(), 1).setHorizontalAlignment('center');

  sh.getRange(2, 4, sh.getMaxRows() - 1, 1).setNumberFormat('yyyy/MM/dd HH:mm');
  sh.getRange(2, 5, sh.getMaxRows() - 1, 1).setNumberFormat('yyyy/MM/dd');

  sh.setFrozenRows(1);
  sh.setFrozenColumns(1); // メールアドレスは横スクロールしても常に見える

  sh.getRange(1, 1, sh.getMaxRows(), totalCols)
    .setFontFamily('Noto Sans JP, Arial, sans-serif')
    .setFontSize(11)
    .setVerticalAlignment('middle');

  sh.setHiddenGridlines(true);
  _applyTableBorders(sh, totalCols, sh.getMaxRows() - 1);
  _setupBasicFilter(sh, totalCols);
  _protectHeaderRow(sh, totalCols);
  _setHeaderNote(sh, 1, '生徒を一意に識別するメールアドレス（キー列）。');
  sh.setTabColor(tabColor);

  _applyStandardSheetStyle(sh, totalCols, colWidths, null, false);
  _refreshBlacklistRowStyles(sh);
}

function _refreshBlacklistRowStyles(sh) {
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return;

  for (let i = 0; i < lastRow - 1; i++) {
    const row    = i + 2;
    const rowBg  = i % 2 === 0 ? '#fff7f7' : '#ffffff';
    sh.getRange(row, 1, 1, 6)
      .setBackground(rowBg)
      .setFontColor('#7f1d1d');
  }
  _fitSheetColumns(sh, 6);
}

function _formatUsersSheet(sh) {
  const totalCols = 5;
  const tabColor = '#64748b';

  const hdr = sh.getRange(1, 1, 1, totalCols);
  hdr.setBackground(tabColor)
     .setFontColor(COLOR.headerText)
     .setFontWeight('bold')
     .setFontSize(11)
     .setHorizontalAlignment('center')
     .setVerticalAlignment('middle')
     .setBorder(true, true, true, true, false, false,
                '#0f172a', SpreadsheetApp.BorderStyle.SOLID_MEDIUM);
  sh.setRowHeight(1, 40);

  const colWidths = [340, 160, 120, 150, 200];

  sh.getRange(1, 1, sh.getMaxRows(), 1).setNumberFormat('@').setHorizontalAlignment('left'); // メールアドレス
  sh.getRange(1, 2, sh.getMaxRows(), 1).setHorizontalAlignment('left');                       // 名前
  sh.getRange(1, 3, sh.getMaxRows(), 2).setHorizontalAlignment('center');                     // 延滞回数・ペナルティ回数
  sh.getRange(1, 5, sh.getMaxRows(), 1).setHorizontalAlignment('center');                     // 最終ペナルティ解除日
  sh.getRange(2, 5, sh.getMaxRows() - 1, 1).setNumberFormat('yyyy/MM/dd'); // 時刻に意味は無いため日付のみ表示

  sh.setFrozenRows(1);
  sh.setFrozenColumns(1); // メールアドレスは横スクロールしても常に見える

  sh.getRange(1, 1, sh.getMaxRows(), totalCols)
    .setFontFamily('Noto Sans JP, Arial, sans-serif')
    .setFontSize(11)
    .setVerticalAlignment('middle');

  sh.setHiddenGridlines(true);
  _applyTableBorders(sh, totalCols, sh.getMaxRows() - 1);
  _setupBasicFilter(sh, totalCols);
  _protectHeaderRow(sh, totalCols);
  _setHeaderNote(sh, 1, '生徒を一意に識別するメールアドレス（キー列）。');
  sh.setTabColor(tabColor);

  _applyStandardSheetStyle(sh, totalCols, colWidths, null, false);
  _refreshUsersRowStyles(sh);
}

function _refreshUsersRowStyles(sh) {
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return;

  const values = sh.getRange(2, 1, lastRow - 1, 5).getValues();
  for (let i = 0; i < lastRow - 1; i++) {
    const row    = i + 2;
    const isEven = (i % 2 === 0);
    const rowBg  = isEven ? COLOR.rowEven : COLOR.rowOdd;
    sh.getRange(row, 1, 1, 5).setBackground(rowBg);

    [2, 3].forEach(col => {
      if (Number(values[i][col]) > 0) {
        sh.getRange(row, col + 1)
          .setBackground('#fef3c7')
          .setFontColor('#92400e')
          .setFontWeight('bold');
      }
    });
  }
  _fitSheetColumns(sh, 5);
}

// 「メールアドレス検証」シート(送信結果を追記し続けるだけの記録用シート)。
function _formatEmailVerifySheet(sh) {
  const totalCols = 7;
  const tabColor = '#14b8a6';

  const hdr = sh.getRange(1, 1, 1, totalCols);
  hdr.setBackground(tabColor)
     .setFontColor(COLOR.headerText)
     .setFontWeight('bold')
     .setFontSize(11)
     .setHorizontalAlignment('center')
     .setVerticalAlignment('middle')
     .setBorder(true, true, true, true, false, false,
                '#134e4a', SpreadsheetApp.BorderStyle.SOLID_MEDIUM);
  sh.setRowHeight(1, 40);

  const colWidths = [170, 120, 160, 340, 180, 140, 440];

  sh.getRange(1, 1, sh.getMaxRows(), 1).setHorizontalAlignment('center'); // 記録日時
  sh.getRange(1, 2, sh.getMaxRows(), 2).setHorizontalAlignment('left');   // 種別・名前
  sh.getRange(1, 4, sh.getMaxRows(), 1).setNumberFormat('@').setHorizontalAlignment('left'); // メールアドレス
  sh.getRange(1, 5, sh.getMaxRows(), 3).setHorizontalAlignment('center'); // 送信結果・判定・理由
  sh.getRange(2, 1, sh.getMaxRows() - 1, 1).setNumberFormat('yyyy/MM/dd HH:mm');
  sh.getRange(2, 7, sh.getMaxRows() - 1, 1).setHorizontalAlignment('left'); // 理由（1行表示）

  sh.setFrozenRows(1);
  sh.setFrozenColumns(1); // メールアドレスは横スクロールしても常に見える

  sh.getRange(1, 1, sh.getMaxRows(), totalCols)
    .setFontFamily('Noto Sans JP, Arial, sans-serif')
    .setFontSize(11)
    .setVerticalAlignment('middle');

  sh.setHiddenGridlines(true);
  _applyTableBorders(sh, totalCols, sh.getMaxRows() - 1);
  _setupBasicFilter(sh, totalCols);
  _protectHeaderRow(sh, totalCols);
  _setHeaderNote(sh, 1, '貸出・返却確認メールの送信結果を記録した日時。');
  sh.setTabColor(tabColor);
  _applyStandardSheetStyle(sh, totalCols, colWidths, null, false);
  _refreshEmailVerifyRowStyles(sh);
}

function _refreshEmailVerifyRowStyles(sh) {
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return;

  const values = sh.getRange(2, 1, lastRow - 1, 7).getValues();
  for (let i = 0; i < values.length; i++) {
    const row = i + 2;
    const rowBg = i % 2 === 0 ? COLOR.rowEven : COLOR.rowOdd;
    sh.getRange(row, 1, 1, 7).setBackground(rowBg);

    const sent = String(values[i][4] || '');
    const verdict = String(values[i][5] || '');
    if (sent === '送信成功' || verdict === '本物') {
      sh.getRange(row, 5, 1, 2)
        .setBackground('#dcfce7')
        .setFontColor('#166534')
        .setFontWeight('bold');
    } else if (sent === '送信失敗' || verdict === '本物ではない') {
      sh.getRange(row, 5, 1, 2)
        .setBackground('#fee2e2')
        .setFontColor('#991b1b')
        .setFontWeight('bold');
    }
  }
  _fitSheetColumns(sh, 7);
}

function _formatSyncStatusSheet(sh) {
  const totalCols = 2;
  const tabColor = '#0f766e';

  const hdr = sh.getRange(1, 1, 1, totalCols);
  hdr.setBackground(tabColor)
     .setFontColor(COLOR.headerText)
     .setFontWeight('bold')
     .setFontSize(11)
     .setHorizontalAlignment('center')
     .setVerticalAlignment('middle')
     .setBorder(true, true, true, true, false, false,
                '#134e4a', SpreadsheetApp.BorderStyle.SOLID_MEDIUM);
  sh.setRowHeight(1, 40);
  sh.setColumnWidth(1, 180);
  sh.setColumnWidth(2, 520);
  sh.getRange(1, 1, 6, totalCols)
    .setFontFamily('Noto Sans JP, Arial, sans-serif')
    .setFontSize(11)
    .setVerticalAlignment('middle');
  sh.getRange(2, 1, 5, 1).setFontWeight('bold');
  sh.setFrozenRows(1);
  sh.setHiddenGridlines(true);
  sh.setTabColor(tabColor);
  _applyTableBorders(sh, totalCols, 5);
}

function _formatFailuresSheet(sh) {
  const totalCols = 7;
  const tabColor = '#f97316';

  const hdr = sh.getRange(1, 1, 1, totalCols);
  hdr.setBackground(tabColor)
     .setFontColor(COLOR.headerText)
     .setFontWeight('bold')
     .setFontSize(11)
     .setHorizontalAlignment('center')
     .setVerticalAlignment('middle')
     .setBorder(true, true, true, true, false, false,
                '#431407', SpreadsheetApp.BorderStyle.SOLID_MEDIUM);
  sh.setRowHeight(1, 40);

  const colWidths = [100, 170, 160, 340, 170, 140, 280];

  sh.getRange(1, 1, sh.getMaxRows(), 1).setHorizontalAlignment('center'); // 端末番号
  sh.getRange(1, 2, sh.getMaxRows(), 1).setHorizontalAlignment('center'); // 報告日時
  sh.getRange(1, 3, sh.getMaxRows(), 1).setHorizontalAlignment('left');   // 名前
  sh.getRange(1, 4, sh.getMaxRows(), 1).setNumberFormat('@').setHorizontalAlignment('left'); // メールアドレス
  sh.getRange(1, 5, sh.getMaxRows(), 2).setHorizontalAlignment('center'); // 完了日時・状態
  sh.getRange(1, 7, sh.getMaxRows(), 1).setHorizontalAlignment('left');   // 記録ID

  sh.getRange(2, 2, sh.getMaxRows() - 1, 1).setNumberFormat('yyyy/MM/dd HH:mm');
  sh.getRange(2, 5, sh.getMaxRows() - 1, 1).setNumberFormat('yyyy/MM/dd HH:mm');

  sh.setFrozenRows(1);
  sh.setFrozenColumns(1); // 端末番号は横スクロールしても常に見える

  sh.getRange(1, 1, sh.getMaxRows(), totalCols)
    .setFontFamily('Noto Sans JP, Arial, sans-serif')
    .setFontSize(11)
    .setVerticalAlignment('middle');

  sh.setHiddenGridlines(true);
  _applyTableBorders(sh, totalCols, sh.getMaxRows() - 1);
  _setupBasicFilter(sh, totalCols);
  _protectHeaderRow(sh, totalCols);
  _setStatusValidation(sh, 6, ['故障中', '修理済み']);
  _setHeaderNote(sh, 7, 'この故障に紐づく貸出記録の内部ID。手動で編集しないでください。');
  sh.setTabColor(tabColor);

  _applyStandardSheetStyle(sh, totalCols, colWidths, null, false);
  _refreshFailuresRowStyles(sh);
}

function _refreshFailuresRowStyles(sh) {
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return;

  const dataRange = sh.getRange(2, 1, lastRow - 1, 7);
  const values    = dataRange.getValues();

  for (let i = 0; i < values.length; i++) {
    const row    = i + 2;
    const isEven = (i % 2 === 0);
    const rowBg  = isEven ? COLOR.rowEven : COLOR.rowOdd;
    const status = String(values[i][5]);

    sh.getRange(row, 1, 1, 7).setBackground(rowBg);

    const statusCell = sh.getRange(row, 6);
    if (status === '故障中') {
      sh.getRange(row, 1, 1, 7).setBackground('#fff7ed');
      statusCell.setBackground('#ffedd5').setFontColor('#9a3412').setFontWeight('bold');
    } else if (status === '修理済み') {
      statusCell.setBackground(COLOR.statusReturn).setFontColor(COLOR.statusReturnText).setFontWeight('bold');
    } else {
      // 空欄など未設定の場合はデフォルト背景・テキスト色
      statusCell.setBackground(rowBg).setFontColor(null).setFontWeight('normal');
    }
  }
  _fitSheetColumns(sh, 7);
}

function _formatActiveSheet(sh) {
  const totalCols = 10;

  const hdr = sh.getRange(1, 1, 1, totalCols);
  hdr.setBackground(COLOR.headerActive)
     .setFontColor(COLOR.headerText)
     .setFontWeight('bold')
     .setFontSize(11)
     .setHorizontalAlignment('center')
     .setVerticalAlignment('middle')
     .setBorder(true, true, true, true, false, false,
                '#14532d', SpreadsheetApp.BorderStyle.SOLID_MEDIUM);
  sh.setRowHeight(1, 40);

  // ID・メールアドレス・日時が1行で読みやすく見える幅に統一する。
  const colWidths = [280, 160, 80, 80, 100, 340, 100, 125, 170, 280];
  sh.getRange(1, 1, sh.getMaxRows(), 1).setHorizontalAlignment('left');
  sh.getRange(1, 2, sh.getMaxRows(), 1).setHorizontalAlignment('left');
  sh.getRange(1, 3, sh.getMaxRows(), 3).setHorizontalAlignment('center');
  sh.getRange(1, 5, sh.getMaxRows(), 1).setNumberFormat('@'); // 出席番号（先頭の0を保持）
  sh.getRange(1, 6, sh.getMaxRows(), 1).setHorizontalAlignment('left')
                                       .setNumberFormat('@');           // メールアドレス（文字列として保持）
  sh.getRange(1, 7, sh.getMaxRows(), 2).setHorizontalAlignment('center');
  sh.getRange(1, 9, sh.getMaxRows(), 1).setHorizontalAlignment('center');
  sh.getRange(1, 10, sh.getMaxRows(), 1).setHorizontalAlignment('left');

  sh.getRange(2, 9, sh.getMaxRows() - 1, 1).setNumberFormat('yyyy/MM/dd HH:mm');

  sh.setFrozenRows(1);
  sh.setFrozenColumns(2); // 記録ID・名前は横スクロールしても常に見える

  // 日本語の名前が正しく表示されるよう、貸出記録シートと同じフォントに統一
  // （旧設定の 'Arial, sans-serif' 単独指定だと和文フォールバックが
  // シートごとに変わり、デザインが不統一になっていた）。
  sh.getRange(1, 1, sh.getMaxRows(), totalCols)
    .setFontFamily('Noto Sans JP, Arial, sans-serif')
    .setFontSize(11)
    .setVerticalAlignment('middle');

  sh.setHiddenGridlines(true);
  _applyTableBorders(sh, totalCols, sh.getMaxRows() - 1);
  _setupBasicFilter(sh, totalCols);
  _protectHeaderRow(sh, totalCols);
  _setHeaderNote(sh, 1, 'システムが自動採番する内部ID。手動で編集・削除しないでください。');
  _setHeaderNote(sh, 10, '貸出セッションを識別する内部ID。手動で編集しないでください。');
  sh.setTabColor(COLOR.headerActive);

  _applyStandardSheetStyle(sh, totalCols, colWidths, null, false);
  _refreshActiveRowStyles(sh);
}

function _refreshHistoryRowStyles(sh) {
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return;

  const dataRange = sh.getRange(2, 1, lastRow - 1, 12);
  const values    = dataRange.getValues();

  for (let i = 0; i < values.length; i++) {
    const row     = i + 2;
    const status  = String(values[i][11]); // L列「状態」
    const isEven  = (i % 2 === 0);
    const rowBg   = isEven ? COLOR.rowEven : COLOR.rowOdd;

    sh.getRange(row, 1, 1, 12).setBackground(rowBg);

    sh.getRange(row, 7)
      .setBackground(COLOR.deviceBg)
      .setFontColor(COLOR.deviceText)
      .setFontWeight('bold');

    const statusCell = sh.getRange(row, 12);
    if (status === '返却済' || status === '返却済(管理者による強制返却)' || status === '準備中を管理者が解除') {
      statusCell
        .setBackground(COLOR.statusReturn)
        .setFontColor(COLOR.statusReturnText)
        .setFontWeight('bold');
    } else if (status === '延滞返却') {
      statusCell
        .setBackground(COLOR.statusLate)
        .setFontColor(COLOR.statusLateText)
        .setFontWeight('bold');
    } else {
      statusCell
        .setBackground(COLOR.statusLoan)
        .setFontColor(COLOR.statusLoanText)
        .setFontWeight('bold');
    }

    sh.getRange(row, 1, 1, 12)
      .setBorder(false, false, true, false, false, false,
                 COLOR.border, SpreadsheetApp.BorderStyle.SOLID);
  }
}

function _refreshActiveRowStyles(sh) {
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return;

  for (let i = 0; i < lastRow - 1; i++) {
    const row    = i + 2;
    const isEven = (i % 2 === 0);
    const rowBg  = isEven ? COLOR.rowEven : COLOR.rowOdd;

    sh.getRange(row, 1, 1, 10).setBackground(rowBg);

    sh.getRange(row, 7)
      .setBackground(COLOR.deviceBg)
      .setFontColor(COLOR.deviceText)
      .setFontWeight('bold');

    sh.getRange(row, 1, 1, 10)
      .setBorder(false, false, true, false, false, false,
                 COLOR.border, SpreadsheetApp.BorderStyle.SOLID);
  }
}

function getFailedDevices() {
  const sh = getSheet(SHEET_FAILURES);
  const lastRow = sh.getLastRow();
  if (lastRow <= 1) return new Set();
  
  const rows = sh.getRange(2, 1, lastRow - 1, 6).getValues();
  const failedSet = new Set();
  for (let i = 0; i < rows.length; i++) {
    if (rows[i][5] === '故障中') {
      failedSet.add(String(rows[i][0]));
    }
  }
  return failedSet;
}

function getAvailableDevice() {
  const sh = getSheet(SHEET_ACTIVE);
  const rows = sh.getDataRange().getValues();

  const usedSet = new Set();
  for (let i = 1; i < rows.length; i++) {
    if (rows[i][6]) usedSet.add(String(rows[i][6]));
  }
  
  const failedSet = getFailedDevices();

  const freeDevices = ALL_DEVICES.filter(d => !usedSet.has(d) && !failedSet.has(d));

  if (freeDevices.length === 0) {
    return { success: false, message: '空き端末がありません' };
  }

  return { success: true, deviceId: freeDevices[0] };
}

function getLoans() {
  _sweepStalePreparations();
  const sh = getSheet(SHEET_ACTIVE);
  const rows = sh.getDataRange().getValues();
  if (rows.length <= 1) return { success: true, loans: [] };

  const loans = rows.slice(1)
    .filter(r => r[0]) // IDがない行（空行）をスキップ
    .map(r => ({
      id:           String(r[0]),
      name:         r[1],
      grade:        r[2] || '',
      className:    r[3] || '',
      attendanceNumber: String(r[4] || '').replace(/^'/, ''),
      email:        normalizeEmail(r[5]),
      deviceId:     r[6],
      dob:          r[7] || '',
      checkoutTime: r[8] ? new Date(r[8]).toISOString() : '',
      sessionId:    String(r[9] || ''),
    }));

  return { success: true, loans };
}

function getHistory() {
  const sh = getSheet(SHEET_HISTORY);
  const rows = sh.getDataRange().getValues();
  if (rows.length <= 1) return { success: true, history: [] };

  const history = rows.slice(1)
    .filter(r => r[0])
    .reverse() // 新しい順
    .map(r => ({
      id:           String(r[0]),
      name:         r[1],
      grade:        r[2] || '',
      className:    r[3] || '',
      attendanceNumber: String(r[4] || '').replace(/^'/, ''),
      email:        normalizeEmail(r[5]),
      deviceId:     r[6],
      dob:          r[7],
      checkoutTime: r[8] ? new Date(r[8]).toISOString() : '',
      sessionId:    String(r[9] || ''),
      returnTime:   r[10] ? new Date(r[10]).toISOString() : '',
      status:       r[11]
    }));

  return { success: true, history };
}

function clearData(params) {
  const { passcode, target } = params;
  const passcodeCheck = verifyPasscodeWithLockout(passcode);
  if (!passcodeCheck.ok) {
    return { success: false, message: passcodeCheck.message };
  }
  let sh;
  if (target === 'active') {
    sh = getSheet(SHEET_ACTIVE);
  } else if (target === 'history') {
    sh = getSheet(SHEET_HISTORY);
  } else {
    return { success: false, message: '無効なターゲットです' };
  }

  const lastRow = sh.getLastRow();
  if (lastRow > 1) {
    sh.deleteRows(2, lastRow - 1);
  }
  return { success: true, message: 'データを初期化しました' };
}

// ============================================================
// 管理者による個別データ操作(GAS側フォールバック版)
// ------------------------------------------------------------
// server.js(ローカルサーバー)が起動している通常運用では、これらの
// 操作は local-db/lending.js の同名関数(forceReturnLoan等)が
// 使われる。ここにあるのは、ローカルサーバーがダウンしている間の
// 緊急メンテナンス用のフォールバックで、普段は使われない。
// いずれもパスコード確認(verifyPasscodeWithLockout)を必須とする。
// ============================================================

// 貸出中の1件を、生徒本人の操作を経ずに強制的に返却済みにする。
function forceReturnLoan(params) {
  const { passcode, id } = params;
  const passcodeCheck = verifyPasscodeWithLockout(passcode);
  if (!passcodeCheck.ok) return { success: false, message: passcodeCheck.message };
  if (!id) return { success: false, message: '記録IDが必要です' };

  const activeSh = getSheet(SHEET_ACTIVE);
  const activeRows = activeSh.getDataRange().getValues();
  let targetRow = -1;
  let loan = null;
  for (let i = 1; i < activeRows.length; i++) {
    if (String(activeRows[i][0]) === String(id)) {
      targetRow = i + 1;
      loan = { deviceId: activeRows[i][6], name: activeRows[i][1] };
      break;
    }
  }
  if (targetRow === -1) {
    return { success: false, message: '対象の貸出記録が見つかりません(既に返却済みの可能性があります)' };
  }

  const histSh = getSheet(SHEET_HISTORY);
  const histRows = histSh.getDataRange().getValues();
  for (let i = 1; i < histRows.length; i++) {
    if (String(histRows[i][0]) === String(id)) {
      histSh.getRange(i + 1, 11).setValue(new Date());               // 返却日時
      histSh.getRange(i + 1, 12).setValue('返却済(管理者による強制返却)'); // 状態
      break;
    }
  }

  activeSh.deleteRow(targetRow);
  _refreshHistoryRowStyles(histSh);
  return { success: true, message: `${loan.deviceId}(${loan.name})を強制的に返却済みにしました` };
}

// 履歴を1件だけ訂正する。渡されたフィールドだけを更新する。
function editHistoryEntry(params) {
  const { passcode, id, name, grade, className, attendanceNumber, email, deviceId, checkoutTime, returnTime, status } = params;
  const passcodeCheck = verifyPasscodeWithLockout(passcode);
  if (!passcodeCheck.ok) return { success: false, message: passcodeCheck.message };
  if (!id) return { success: false, message: '記録IDが必要です' };

  const sh = getSheet(SHEET_HISTORY);
  const rows = sh.getDataRange().getValues();
  let targetRow = -1;
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0]) === String(id)) { targetRow = i + 1; break; }
  }
  if (targetRow === -1) return { success: false, message: '対象の履歴が見つかりません' };

  let nextAttendanceNumber;
  if (attendanceNumber !== undefined) {
    const rawAttendance = String(attendanceNumber || '').trim();
    if (!rawAttendance) {
      nextAttendanceNumber = '';
    } else {
      const parsedAttendance = /^\d{1,2}$/.test(rawAttendance) ? Number(rawAttendance) : 0;
      if (!Number.isInteger(parsedAttendance) || parsedAttendance < 1 || parsedAttendance > 99) {
        return { success: false, message: '出席番号は1〜99の数字で指定してください' };
      }
      nextAttendanceNumber = "'" + String(parsedAttendance).padStart(2, '0');
    }
  }

  if (name !== undefined && String(name).trim()) sh.getRange(targetRow, 2).setValue(String(name).trim());
  if (grade !== undefined) sh.getRange(targetRow, 3).setValue(String(grade).trim());
  if (className !== undefined) sh.getRange(targetRow, 4).setValue(String(className).trim());
  if (attendanceNumber !== undefined) {
    const attendanceCell = sh.getRange(targetRow, 5);
    if (nextAttendanceNumber) attendanceCell.setNumberFormat('@');
    attendanceCell.setValue(nextAttendanceNumber);
  }
  if (email !== undefined) sh.getRange(targetRow, 6).setValue(normalizeEmail(email));
  if (deviceId !== undefined && String(deviceId).trim()) sh.getRange(targetRow, 7).setValue(String(deviceId).trim());
  if (checkoutTime !== undefined) {
    const d = new Date(checkoutTime);
    if (!isNaN(d)) sh.getRange(targetRow, 9).setValue(d);
  }
  if (returnTime !== undefined) {
    sh.getRange(targetRow, 11).setValue(returnTime ? new Date(returnTime) : '');
  }
  if (status !== undefined && String(status).trim()) sh.getRange(targetRow, 12).setValue(String(status).trim());

  return { success: true, message: '履歴を更新しました' };
}

// 履歴を1件だけ削除する。
function deleteHistoryEntry(params) {
  const { passcode, id } = params;
  const passcodeCheck = verifyPasscodeWithLockout(passcode);
  if (!passcodeCheck.ok) return { success: false, message: passcodeCheck.message };
  if (!id) return { success: false, message: '記録IDが必要です' };

  const sh = getSheet(SHEET_HISTORY);
  const rows = sh.getDataRange().getValues();
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0]) === String(id)) {
      sh.deleteRow(i + 1);
      return { success: true, message: '履歴を削除しました' };
    }
  }
  return { success: false, message: '対象の履歴が見つかりません' };
}

// usersシート(延滞回数・ペナルティ回数)の一覧取得。
function getUsers(params) {
  const passcodeCheck = verifyPasscodeWithLockout(params && params.passcode);
  if (!passcodeCheck.ok) return { success: false, message: passcodeCheck.message };

  const sh = getSheet(SHEET_USERS);
  const lastRow = sh.getLastRow();
  if (lastRow <= 1) return { success: true, users: [] };

  const rows = sh.getRange(2, 1, lastRow - 1, 5).getValues();
  const users = rows.map((r, i) => ({
    rowId: i + 2, // シート上の行番号をIDとして扱う(GAS版フォールバックのみで使用)
    email: normalizeEmail(r[0]),
    name: r[1],
    overdueCount: r[2] || 0,
    penaltyCount: r[3] || 0,
    restrictedUntil: r[4] || ''
  }));
  return { success: true, users };
}

// 確認メール送信時に記録した宛先の検索。POST本文で検索語を受け取るため、
// メールアドレスをURLやアクセスログへ含めずに済む。
function getEmailVerifications(params) {
  const sh = getSheet(SHEET_EMAIL_VERIFY);
  const lastRow = sh.getLastRow();
  if (lastRow <= 1) return { success: true, records: [], total: 0, hasMore: false };

  const query = String(params && params.query || '').trim().toLowerCase();
  const parsedLimit = parseInt(params && params.limit, 10);
  const limit = Math.min(500, Math.max(1, Number.isFinite(parsedLimit) ? parsedLimit : 200));
  const rows = sh.getRange(2, 1, lastRow - 1, 7).getValues();
  const matches = [];
  rows.forEach((row, index) => {
    const email = normalizeEmail(row[3]);
    const name = String(row[2] || '').trim();
    if (query && !email.includes(query) && !name.toLowerCase().includes(query)) return;
    const timestamp = row[0];
    matches.push({
      rowNumber: index + 2,
      recordedAt: timestamp instanceof Date && !isNaN(timestamp.getTime())
        ? timestamp.toISOString()
        : String(timestamp || ''),
      kind: String(row[1] || ''),
      name,
      email,
      result: String(row[4] || ''),
      judgment: String(row[5] || ''),
      reason: String(row[6] || '')
    });
  });

  const records = matches.slice(-limit).reverse();
  return {
    success: true,
    records,
    total: matches.length,
    hasMore: matches.length > records.length
  };
}

// usersシートの1件を編集する(rowIdはシート上の行番号)。
function updateUser(params) {
  const { passcode, rowId, overdueCount, penaltyCount, restrictedUntil } = params;
  const passcodeCheck = verifyPasscodeWithLockout(passcode);
  if (!passcodeCheck.ok) return { success: false, message: passcodeCheck.message };
  if (!rowId) return { success: false, message: '対象のIDが必要です' };

  const sh = getSheet(SHEET_USERS);
  const row = Number(rowId);
  if (row < 2 || row > sh.getLastRow()) return { success: false, message: '対象のユーザーが見つかりません' };

  if (overdueCount !== undefined) sh.getRange(row, 3).setValue(Math.max(0, parseInt(overdueCount, 10) || 0));
  if (penaltyCount !== undefined) sh.getRange(row, 4).setValue(Math.max(0, parseInt(penaltyCount, 10) || 0));
  if (restrictedUntil !== undefined) sh.getRange(row, 5).setValue(String(restrictedUntil).trim());

  return { success: true, message: 'ユーザー情報を更新しました' };
}

// usersシートの1件を削除する(rowIdはシート上の行番号)。
function deleteUser(params) {
  const { passcode, rowId } = params;
  const passcodeCheck = verifyPasscodeWithLockout(passcode);
  if (!passcodeCheck.ok) return { success: false, message: passcodeCheck.message };
  if (!rowId) return { success: false, message: '対象のIDが必要です' };

  const sh = getSheet(SHEET_USERS);
  const row = Number(rowId);
  if (row < 2 || row > sh.getLastRow()) return { success: false, message: '対象のユーザーが見つかりません' };

  sh.deleteRow(row);
  return { success: true, message: 'ユーザー記録を削除しました' };
}

function isBlacklisted(name, email) {
  const sh = getSheet(SHEET_BLACKLIST);
  const lastRow = sh.getLastRow();
  if (lastRow <= 1) return null;
  
  const rows = sh.getRange(2, 1, lastRow - 1, 6).getValues();
  const now = new Date();
  let foundReason = null;
  const rowsToDelete = [];

  const nName = normalizeName(name);

  for (let i = 0; i < rows.length; i++) {
    const bEmail = normalizeEmail(rows[i][0]);
    const bName = normalizeName(rows[i][1]);
    const expiry = rows[i][4];
    const rowNum = i + 2;

    if (expiry && expiry instanceof Date && expiry < now) {
      rowsToDelete.push(rowNum);
      continue;
    }

    if (foundReason === null) {
      let match = false;
      if (email && bEmail && normalizeEmail(email) === bEmail) match = true;
      if (!match && !email && !bEmail && nName && bName && nName === bName) match = true;

      if (match) {
        let msg = 'あなたは現在、端末の貸出が制限されています。';
        if (expiry && expiry instanceof Date) {
          msg += `（制限解除予定日: ${Utilities.formatDate(expiry, "GMT+9", "yyyy/MM/dd")}）`;
        } else if (expiry === 'PERMANENT') {
          msg += `（無期限の制限）`;
        }
        foundReason = msg;
      }
    }
  }

  for (let i = rowsToDelete.length - 1; i >= 0; i--) {
    sh.deleteRow(rowsToDelete[i]);
  }
  if (rowsToDelete.length > 0) {
    _refreshBlacklistRowStyles(sh);
  }

  return foundReason;
}

function _sweepStalePreparations() {
  const STALE_MINUTES = 30;
  try {
    const activeSh = getSheet(SHEET_ACTIVE);
    const activeRows = activeSh.getDataRange().getValues();
    if (activeRows.length <= 1) return;

    const histSh = getSheet(SHEET_HISTORY);
    const histRows = histSh.getDataRange().getValues();
    const histIds = new Set();
    for (let i = 1; i < histRows.length; i++) {
      if (histRows[i][0]) histIds.add(String(histRows[i][0]));
    }

    const now = new Date();
    const rowsToDelete = [];
    for (let i = activeRows.length - 1; i >= 1; i--) {
      const rowId = String(activeRows[i][0] || '');
      if (!rowId) continue;
      if (histIds.has(rowId)) continue;
      const checkoutTime = activeRows[i][8];
      if (!checkoutTime) continue;
      const diff = (now.getTime() - new Date(checkoutTime).getTime()) / 60000;
      if (diff >= STALE_MINUTES) {
        rowsToDelete.push(i + 1);
      }
    }

    for (let j = rowsToDelete.length - 1; j >= 0; j--) {
      activeSh.deleteRow(rowsToDelete[j]);
    }
    if (rowsToDelete.length > 0) {
      console.log('[Sweep] 期限切れの予約を %s 件削除しました', rowsToDelete.length);
      _refreshActiveRowStyles(activeSh);
    }
  } catch (e) {
    console.error('[Sweep] 期限切れ予約の掃除中にエラー: ' + e.message);
  }
}

// ロックを呼び出し元が取得済みの状態で呼ぶ内部実装。
// checkout() と checkoutAuto() の両方から利用し、
// ネストしたロック取得によるデッドロックを防ぐ。
function _checkoutLocked(params) {
  const { name, email, dob, deviceId, sessionId } = params;
  const settingsResult = getRemoteSettings();
  const settings = (settingsResult && settingsResult.settings) || DEFAULT_SETTINGS;
  const studentInfo = _normalizeCheckoutStudentInfo(params, settings);
  if (!studentInfo.success) return studentInfo;
  const normalizedDob = settings.returnVerifyMethod === 'student_email' ? '' : (dob ? normalizeDob(dob) : '');
  const verifyByDob = settings.returnVerify === true && settings.returnVerifyMethod !== 'student_email';
  if (verifyByDob && !normalizedDob) {
    return { success: false, message: '生年月日を正しく入力してください' };
  }
  const fields = settings.checkoutFields || 'all';
  const nameRequired = fields === 'all' || fields === 'name'
    || (settings.returnVerify === true && settings.returnVerifyMethod === 'student_email');
  const emailRequired = fields === 'all' || fields === 'email_dob' || fields === 'email_dob_manual'
    || (settings.returnVerify === true && settings.returnVerifyMethod === 'student_email');
  if (nameRequired || emailRequired) {
    const normalizedEmail = normalizeEmail(email);
    if (nameRequired && !String(name || '').trim()) return { success: false, message: '名前を入力してください' };
    if (emailRequired && (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail) || normalizedEmail.length > 254)) {
      return { success: false, message: '正しいメールアドレスを入力してください' };
    }
  }

  const activeSheet = getSheet(SHEET_ACTIVE);
  const activeRows  = activeSheet.getDataRange().getValues();
  const nName = normalizeName(name);
  const nEmail = email ? normalizeEmail(email) : '';

  for (let i = 1; i < activeRows.length; i++) {
    const existingEmail = normalizeEmail(activeRows[i][5]);
    const existingName  = normalizeName(activeRows[i][1]);

    if (nEmail && existingEmail === nEmail) {
      return { success: false, message: 'あなたはすでに端末を借りています（端末: ' + activeRows[i][6] + '）。1人1台までです。' };
    }
    if (!nEmail && !existingEmail && nName && existingName === nName) {
      return { success: false, message: 'あなたはすでに端末を借りています（端末: ' + activeRows[i][6] + '）。1人1台までです。' };
    }
    if (activeRows[i][6] === deviceId) {
      return { success: false, message: 'その端末は現在使用中です。再度「貸出」から操作してください。' };
    }
  }

  const now          = new Date();
  const id           = Utilities.getUuid();
  const sId          = sessionId || '';
  try {
    const activeSh = getSheet(SHEET_ACTIVE);
    activeSh.appendRow([
      id, sheetSafeText(name), studentInfo.grade, studentInfo.className,
      studentInfo.attendanceNumber ? "'" + studentInfo.attendanceNumber : '',
      email ? "'" + email : '', deviceId, normalizedDob, now, sId
    ]);
    const activeLastRow = activeSh.getLastRow();
    activeSh.getRange(activeLastRow, 1, 1, 10)
      .setBackground((activeLastRow % 2 === 0) ? COLOR.rowEven : COLOR.rowOdd)
      .setVerticalAlignment('middle')
      .setBorder(false, false, true, false, false, false, COLOR.border, SpreadsheetApp.BorderStyle.SOLID);
    activeSh.getRange(activeLastRow, 7)
      .setBackground(COLOR.deviceBg).setFontColor(COLOR.deviceText).setFontWeight('bold');
    activeSh.setRowHeight(activeLastRow, 32);

    const histSh = getSheet(SHEET_HISTORY);
    histSh.appendRow([
      id, sheetSafeText(name), studentInfo.grade, studentInfo.className,
      studentInfo.attendanceNumber ? "'" + studentInfo.attendanceNumber : '',
      email ? "'" + email : '', deviceId, normalizedDob, now, sId, '', '貸出中'
    ]);
    const histLastRow = histSh.getLastRow();
    histSh.getRange(histLastRow, 1, 1, 12)
      .setBackground((histLastRow % 2 === 0) ? COLOR.rowEven : COLOR.rowOdd)
      .setVerticalAlignment('middle')
      .setBorder(false, false, true, false, false, false, COLOR.border, SpreadsheetApp.BorderStyle.SOLID);
    histSh.getRange(histLastRow, 7)
      .setBackground(COLOR.deviceBg).setFontColor(COLOR.deviceText).setFontWeight('bold');
    histSh.getRange(histLastRow, 12)
      .setBackground(COLOR.statusLoan).setFontColor(COLOR.statusLoanText).setFontWeight('bold');
    histSh.getRange(histLastRow, 9, 1, 1).setNumberFormat('yyyy/MM/dd HH:mm');
    histSh.getRange(histLastRow, 11, 1, 1).setNumberFormat('yyyy/MM/dd HH:mm');
    histSh.setRowHeight(histLastRow, 32);
  } catch (e) {
    console.error('[checkout] シート書込エラー: ' + e.message);
    return { success: false, message: 'データの保存に失敗しました: ' + e.message };
  }

  return { success: true, loanId: id, deviceId };
}

function checkout(params) {
  _sweepStalePreparations();

  const blockMsg = _modeBlockMessage('checkout');
  if (blockMsg) return { success: false, message: blockMsg };

  const { name, email, deviceId } = params;

  if ((!name && !email) || !deviceId) {
    return { success: false, message: '名前またはメールアドレスが必要です' };
  }
  if (!ALL_DEVICES.includes(deviceId)) {
    return { success: false, message: '端末番号が不正です: ' + deviceId };
  }

  const blacklistReason = isBlacklisted(name, email);
  if (blacklistReason) {
    return { success: false, message: '【貸出制限】' + blacklistReason + '\n詳細は管理者に確認してください。' };
  }

  if (getFailedDevices().has(deviceId)) {
    return { success: false, message: 'その端末は現在故障中のため貸出できません。他の端末を選択してください。' };
  }

  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(30000);
  } catch (e) {
    return { success: false, message: 'サーバーが混雑しています。しばらくしてからもう一度お試しください' };
  }
  try {
    return _checkoutLocked(params);
  } finally {
    lock.releaseLock();
  }
}

function _normalizeCheckoutStudentInfo(params, settings) {
  const grade = String((params && params.grade) || '').trim();
  const className = String((params && params.className) || '').trim();
  const rawAttendance = String((params && params.attendanceNumber) || '').trim();
  const patterns = Array.isArray(settings.emailPatterns) ? settings.emailPatterns : [];
  const fields = settings.checkoutFields || 'all';
  const required = (settings.returnVerify === true && settings.returnVerifyMethod === 'student_email')
    || ((fields === 'all' || fields === 'email_dob') && patterns.length > 0);
  if (!grade && !className && !rawAttendance) {
    if (required) {
      return { success: false, message: '学年・学級・出席番号をすべて入力してください' };
    }
    return { success: true, grade: '', className: '', attendanceNumber: '' };
  }
  if (!grade || !className || !rawAttendance) {
    return { success: false, message: '学年・学級・出席番号をすべて入力してください' };
  }
  if (!patterns.some(pattern => String(pattern.label || '').trim() === grade)) {
    return { success: false, message: '学年の選択内容が現在の設定と一致しません' };
  }
  const classes = Array.isArray(settings.classOptions) ? settings.classOptions.map(value => String(value).trim()) : [];
  if (!classes.includes(className)) {
    return { success: false, message: '学級の選択内容が現在の設定と一致しません' };
  }
  if (!/^\d{1,2}$/.test(rawAttendance)) {
    return { success: false, message: '出席番号は1〜99の数字で入力してください' };
  }
  const number = Number(rawAttendance);
  if (!Number.isInteger(number) || number < 1 || number > 99) {
    return { success: false, message: '出席番号は1〜99の数字で入力してください' };
  }
  return { success: true, grade, className, attendanceNumber: String(number).padStart(2, '0') };
}

function checkoutPrepare(params) {
  _sweepStalePreparations();

  const blockMsg = _modeBlockMessage('checkout');
  if (blockMsg) return { success: false, message: blockMsg };

  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(30000);

    const { name, email, dob, sessionId } = params;
    const settingsResult = getRemoteSettings();
    const settings = (settingsResult && settingsResult.settings) || DEFAULT_SETTINGS;
    const studentInfo = _normalizeCheckoutStudentInfo(params, settings);
    if (!studentInfo.success) return studentInfo;
    const normalizedDob = settings.returnVerifyMethod === 'student_email' ? '' : (dob ? normalizeDob(dob) : '');
    if (settings.returnVerify === true && settings.returnVerifyMethod !== 'student_email' && !normalizedDob) {
      return { success: false, message: '生年月日を正しく入力してください' };
    }

    const fields = settings.checkoutFields || 'all';
    const nameRequired = fields === 'all' || fields === 'name'
      || (settings.returnVerify === true && settings.returnVerifyMethod === 'student_email');
    const emailRequired = fields === 'all' || fields === 'email_dob' || fields === 'email_dob_manual'
      || (settings.returnVerify === true && settings.returnVerifyMethod === 'student_email');
    if (!name && !email) {
      return { success: false, message: '名前またはメールアドレスが必要です' };
    }
    if (nameRequired && !String(name || '').trim()) return { success: false, message: '名前を入力してください' };
    if (emailRequired) {
      const normalizedEmail = normalizeEmail(email);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail) || normalizedEmail.length > 254) {
        return { success: false, message: '正しいメールアドレスを入力してください' };
      }
    }

    const blacklistReason = isBlacklisted(name, email);
    if (blacklistReason) {
      return { success: false, message: '【貸出制限】' + blacklistReason };
    }

    const sh = getSheet(SHEET_ACTIVE);
    const rows = sh.getDataRange().getValues();
    const nName = normalizeName(name);

    const usedSet = new Set();
    for (let i = 1; i < rows.length; i++) {
      const existingName = normalizeName(rows[i][1]);
      const existingEmail = normalizeEmail(rows[i][5]);
      if (email && existingEmail === normalizeEmail(email)) {
        return { success: false, message: 'あなたはすでに端末を借りています（端末: ' + rows[i][6] + '）。1人1台までです。' };
      }
      if (!email && !existingEmail && nName && existingName === nName) {
        return { success: false, message: 'あなたはすでに端末を借りています（端末: ' + rows[i][6] + '）。1人1台までです。' };
      }
      if (rows[i][6]) usedSet.add(String(rows[i][6]));
    }

    const failedSet = getFailedDevices();
    const freeDevices = ALL_DEVICES.filter(d => !usedSet.has(d) && !failedSet.has(d));
    if (freeDevices.length === 0) {
      const msg = failedSet.size > 0 ? '現在利用可能な端末がありません（貸出中または故障中）。' : '現在すべての端末が貸出中です。';
      return { success: false, message: msg };
    }

    const deviceId = freeDevices[0];
    const id = Utilities.getUuid();
    const now = new Date();
    sh.appendRow([
      id, sheetSafeText(name), studentInfo.grade, studentInfo.className,
      studentInfo.attendanceNumber ? "'" + studentInfo.attendanceNumber : '',
      email ? "'" + email : "", deviceId, normalizedDob, now, sessionId || ''
    ]);
    
    const lastRow = sh.getLastRow();
    sh.getRange(lastRow, 1, 1, 10).setBackground((lastRow % 2 === 0) ? COLOR.rowEven : COLOR.rowOdd);
    sh.getRange(lastRow, 7).setBackground(COLOR.deviceBg).setFontColor(COLOR.deviceText).setFontWeight('bold');

    return { success: true, loanId: id, deviceId };

  } catch (e) {
    return { success: false, message: 'エラー: ' + e.message };
  } finally {
    lock.releaseLock();
  }
}

function checkoutCommit(params) {
  const { loanId } = params;
  if (!loanId) return { success: false, message: 'loanIdが必要です' };

  // 再送やリトライで履歴が二重に追加されないよう、確認から追記までをロックし、
  // 既に同じ記録IDが履歴にあれば成功として返す（冪等）。
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
  } catch (e) {
    return { success: false, message: 'サーバーが混雑しています。しばらくしてからもう一度お試しください' };
  }

  try {
    const activeSh = getSheet(SHEET_ACTIVE);
    const activeRows = activeSh.getDataRange().getValues();
    let loan = null;

    for (let i = 1; i < activeRows.length; i++) {
      if (String(activeRows[i][0]) === String(loanId)) {
        loan = {
          id: String(activeRows[i][0]),
          name: activeRows[i][1],
          grade: activeRows[i][2],
          className: activeRows[i][3],
          attendanceNumber: String(activeRows[i][4] || '').replace(/^'/, ''),
          email: activeRows[i][5],
          deviceId: activeRows[i][6],
          dob: activeRows[i][7],
          checkoutTime: activeRows[i][8],
          sessionId: activeRows[i][9]
        };
        break;
      }
    }

    if (!loan) return { success: false, message: '貸出予約が見つかりません' };

    const histSh = getSheet(SHEET_HISTORY);
    const histRows = histSh.getDataRange().getValues();
    for (let i = 1; i < histRows.length; i++) {
      if (String(histRows[i][0]) === String(loanId)) {
        return { success: true, alreadyCommitted: true };
      }
    }

    histSh.appendRow([
      loan.id, loan.name, loan.grade || '', loan.className || '',
      loan.attendanceNumber ? "'" + loan.attendanceNumber : '',
      loan.email, loan.deviceId, loan.dob, loan.checkoutTime, loan.sessionId, '', '貸出中'
    ]);

    const lastRow = histSh.getLastRow();
    histSh.getRange(lastRow, 1, 1, 12).setBackground((lastRow % 2 === 0) ? COLOR.rowEven : COLOR.rowOdd);
    histSh.getRange(lastRow, 7).setBackground(COLOR.deviceBg).setFontColor(COLOR.deviceText).setFontWeight('bold');
    histSh.getRange(lastRow, 12).setBackground(COLOR.statusLoan).setFontColor(COLOR.statusLoanText).setFontWeight('bold');

    return { success: true };
  } finally {
    lock.releaseLock();
  }
}

function checkoutAuto(params) {
  _sweepStalePreparations();

  const blockMsg = _modeBlockMessage('checkout');
  if (blockMsg) return { success: false, message: blockMsg };

  const { name, email } = params;

  if (!name && !email) {
    return { success: false, message: '名前またはメールアドレスが必要です' };
  }

  const blacklistReason = isBlacklisted(name, email);
  if (blacklistReason) {
    return { success: false, message: '【貸出制限】' + blacklistReason + '\n詳細は管理者に確認してください。' };
  }

  // ロックは1回だけ取得し、空き端末の選択から書き込みまでアトミックに行う。
  // checkout() を呼ぶと内部でも waitLock() が呼ばれてデッドロックするため、
  // ロック済み状態で動く _checkoutLocked() を直接呼ぶ。
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(30000);
  } catch (e) {
    return { success: false, message: 'サーバーが混雑しています。しばらくしてからもう一度お試しください' };
  }

  try {
    const sh = getSheet(SHEET_ACTIVE);
    const rows = sh.getDataRange().getValues();

    const usedSet = new Set();
    for (let i = 1; i < rows.length; i++) {
      if (rows[i][6]) usedSet.add(String(rows[i][6]));
    }

    const failedSet = getFailedDevices();
    const freeDevices = ALL_DEVICES.filter(d => !usedSet.has(d) && !failedSet.has(d));

    if (freeDevices.length === 0) {
      const msg = failedSet.size > 0
        ? '現在利用可能な端末がありません（貸出中または故障中）。'
        : '現在すべての端末が貸出中です。返却されるまでお待ちください。';
      return { success: false, message: msg };
    }

    params.deviceId = freeDevices[0];
    return _checkoutLocked(params);

  } catch (e) {
    console.error('[checkoutAuto] エラー: ' + e.message);
    return { success: false, message: '処理に失敗しました: ' + e.message };
  } finally {
    lock.releaseLock();
  }
}

// 返却前の本人確認を通ったことを、貸出ID単位で短時間だけ保持する。
// 返却確認(returnVerify)と返却確定(returnComplete)が別リクエストでも
// 検証済みであることを引き継げるようにする。
const RETURN_VERIFY_PROP_PREFIX = 'RETURN_VERIFY_';
const RETURN_VERIFY_TTL_MS = 10 * 60 * 1000;

function _returnVerifyKey(loanId) {
  return RETURN_VERIFY_PROP_PREFIX + String(loanId);
}

function _pruneReturnVerifyProps(props, nowMs) {
  const all = props.getProperties();
  Object.keys(all).forEach(key => {
    if (key.indexOf(RETURN_VERIFY_PROP_PREFIX) !== 0) return;
    const ts = Number(all[key]);
    if (!Number.isFinite(ts) || nowMs - ts > RETURN_VERIFY_TTL_MS) props.deleteProperty(key);
  });
}

function _markReturnVerified(loanId) {
  const props = PropertiesService.getScriptProperties();
  const now = Date.now();
  _pruneReturnVerifyProps(props, now);
  props.setProperty(_returnVerifyKey(loanId), String(now));
}

function _isReturnVerified(loanId) {
  const props = PropertiesService.getScriptProperties();
  const key = _returnVerifyKey(loanId);
  const raw = props.getProperty(key);
  if (!raw) return false;
  const ts = Number(raw);
  if (!Number.isFinite(ts) || Date.now() - ts > RETURN_VERIFY_TTL_MS) {
    props.deleteProperty(key);
    return false;
  }
  return true;
}

function _clearReturnVerified(loanId) {
  PropertiesService.getScriptProperties().deleteProperty(_returnVerifyKey(loanId));
}

function returnVerify(params) {
  const blockMsg = _modeBlockMessage('return');
  if (blockMsg) return { success: false, message: blockMsg };

  const { loanId, dob, grade, className, attendanceNumber, email } = params;

  if (!loanId) {
    return { success: false, message: '必要な情報が不足しています' };
  }

  const sh   = getSheet(SHEET_ACTIVE);
  const rows = sh.getDataRange().getValues();
  let loan = null;
  let storedDob = '';

  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0]) === String(loanId)) {
      storedDob = String(rows[i][7]);
      loan = {
        id:           String(rows[i][0]),
        name:         rows[i][1],
        grade:        rows[i][2] || '',
        className:    rows[i][3] || '',
        attendanceNumber: String(rows[i][4] || '').replace(/^'/, ''),
        email:        normalizeEmail(rows[i][5]),
        deviceId:     rows[i][6],
        checkoutTime: rows[i][8] ? new Date(rows[i][8]).toISOString() : '',
      };
      break;
    }
  }

  if (!loan) {
    return { success: false, message: '貸出記録が見つかりません' };
  }

  const settingsResult = getRemoteSettings();
  const settings = (settingsResult && settingsResult.settings) || DEFAULT_SETTINGS;
  if (settings.returnVerify === true) {
    const hasStudentIdentity = loan.grade && loan.className && loan.attendanceNumber && loan.email;
    const recordDob = normalizeDob(storedDob);
    if (recordDob) {
      const inputDob = normalizeDob(dob);
      if (!inputDob || inputDob !== recordDob) {
        return { success: false, message: '生年月日が貸出時の情報と一致しません。もう一度確認してください' };
      }
    } else if (hasStudentIdentity) {
      const rawAttendance = String(attendanceNumber || '').trim();
      const normalizedAttendance = /^\d{1,2}$/.test(rawAttendance)
        && Number(rawAttendance) >= 1 && Number(rawAttendance) <= 99
        ? String(Number(rawAttendance)).padStart(2, '0')
        : '';
      const storedAttendance = String(loan.attendanceNumber || '').trim();
      const normalizedStoredAttendance = /^\d{1,2}$/.test(storedAttendance)
        && Number(storedAttendance) >= 1 && Number(storedAttendance) <= 99
        ? String(Number(storedAttendance)).padStart(2, '0')
        : '';
      if (String(grade || '').trim() !== String(loan.grade).trim()
        || String(className || '').trim() !== String(loan.className).trim()
        || normalizedAttendance !== normalizedStoredAttendance
        || normalizeEmail(email) !== normalizeEmail(loan.email)) {
        return { success: false, message: '入力内容が貸出時の情報と一致しません。もう一度確認してください' };
      }
    } else {
      return { success: false, message: 'この貸出記録には本人確認情報がありません。管理者にお知らせください' };
    }
    _markReturnVerified(loanId);
  }

  return { success: true, loan };
}

function returnComplete(params) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
  } catch (e) {
    return { success: false, message: 'サーバーが混雑しています。しばらくしてからもう一度お試しください' };
  }

  try {
    const blockMsg = _modeBlockMessage('return');
    if (blockMsg) return { success: false, message: blockMsg };

    const { loanId } = params;
    if (!loanId) return { success: false, message: '記録IDが不足しています' };

    const sh   = getSheet(SHEET_ACTIVE);
    const rows = sh.getDataRange().getValues();
    let targetRow = -1;
    let loan = null;

    for (let i = 1; i < rows.length; i++) {
      if (String(rows[i][0]) === String(loanId)) {
        targetRow = i + 1;
        loan = {
          name:      rows[i][1],
          email:     normalizeEmail(rows[i][5]),
          deviceId:  rows[i][6],
          checkoutTime: rows[i][8],
        };
        break;
      }
    }

    if (targetRow === -1) {
      return { success: false, message: '貸出記録が見つかりません' };
    }

    const now = new Date();
    let deadlineHour = DEFAULT_SETTINGS.returnDeadlineHour;
    let deadlineMinute = DEFAULT_SETTINGS.returnDeadlineMinute;
    let remote = null;
    try {
      remote = getRemoteSettings();
      if (remote && remote.success && remote.settings) {
        if (typeof remote.settings.returnDeadlineHour === 'number') deadlineHour = remote.settings.returnDeadlineHour;
        if (typeof remote.settings.returnDeadlineMinute === 'number') deadlineMinute = remote.settings.returnDeadlineMinute;
      }
    } catch (e) {
      console.error('[returnComplete] 返却期限設定の取得に失敗しました。既定値(17:00)を使用します: ' + e.message);
    }
    const grace = (remote && remote.success && remote.settings && typeof remote.settings.gracePeriodMinutes === 'number') ? remote.settings.gracePeriodMinutes : 0;
    // 期限は「貸出日時の当日の締切時刻（過ぎていれば翌日）＋猶予」で判定する。
    // 時刻だけを比べると、金曜に貸して月曜に返した場合でも当日返却と
    // 誤判定されるため、ローカルDBの getLoanDeadline と同じ規則にそろえる。
    let isLate = false;
    const checkout = new Date(loan.checkoutTime);
    if (!isNaN(checkout.getTime())) {
      const deadline = new Date(checkout);
      deadline.setHours(deadlineHour, deadlineMinute, 0, 0);
      if (deadline <= checkout) deadline.setDate(deadline.getDate() + 1);
      deadline.setMinutes(deadline.getMinutes() + grace);
      isLate = now > deadline;
    }

    const effectiveSettings = (remote && remote.success && remote.settings) ? remote.settings : DEFAULT_SETTINGS;
    if (effectiveSettings.returnVerify === true && !_isReturnVerified(loanId)) {
      return { success: false, message: '返却前に本人確認を完了してください' };
    }

    try {
      if (isLate && (loan.email || loan.name)) {
        processOverdue(loan.name, loan.email, effectiveSettings);
      }
    } catch (e) {
      console.error('[returnComplete] processOverdue エラー: ' + e.message);
    }

    try {
      const histSheet = getSheet(SHEET_HISTORY);
      const histRows  = histSheet.getDataRange().getValues();
      let histFound = false;
      for (let i = 1; i < histRows.length; i++) {
        if (String(histRows[i][0]) === String(loanId)) {
          const histRow = i + 1;
          histSheet.getRange(histRow, 11).setValue(now).setNumberFormat('yyyy/MM/dd HH:mm');
          histSheet.getRange(histRow, 12).setValue(isLate ? '延滞返却' : '返却済')
            .setBackground(isLate ? '#fee2e2' : COLOR.statusReturn)
            .setFontColor(isLate ? '#991b1b' : COLOR.statusReturnText)
            .setFontWeight('bold');
          histFound = true;
          break;
        }
      }
      if (!histFound) {
        console.error('[returnComplete] 履歴シートに loanId=' + loanId + ' の行が見つかりません');
      }
    } catch (e) {
      console.error('[returnComplete] 履歴更新エラー: ' + e.message);
      return { success: false, message: '履歴の更新に失敗しました: ' + e.message };
    }

    sh.deleteRow(targetRow);
    _refreshActiveRowStyles(sh);
    _clearReturnVerified(loanId);

    try {
      if (params.isDamaged === true || params.isDamaged === 'true') {
        reportFailure({
          deviceId: loan.deviceId,
          name: loan.name,
          email: loan.email,
          loanId: loanId
        });
      }
    } catch (e) {
      console.error('[returnComplete] reportFailure エラー: ' + e.message);
    }

    return { success: true, deviceId: loan ? loan.deviceId : '', isLate };
  } finally {
    lock.releaseLock();
  }
}

function _automaticRestrictionExpiry(months, fromDate) {
  const start = fromDate || new Date();
  const expiry = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1);
  const originalDay = expiry.getDate();
  expiry.setDate(1);
  expiry.setMonth(expiry.getMonth() + months);
  expiry.setDate(Math.min(originalDay,
    new Date(expiry.getFullYear(), expiry.getMonth() + 1, 0).getDate()));
  return expiry;
}

function processOverdue(name, email, settings) {
  const sh = getSheet(SHEET_USERS);
  const data = sh.getDataRange().getValues();
  let userRow = -1;
  let overdueCount = 0;
  let penaltyCount = 0;

  const nName = normalizeName(name);
  for (let i = 1; i < data.length; i++) {
    const rowEmail = String(data[i][0]).trim();
    const rowName = normalizeName(data[i][1]);
    
    let match = false;
    if (email && rowEmail === String(email).trim()) match = true;
    else if (!email && !rowEmail && nName && rowName === nName) match = true;

    if (match) {
      userRow = i + 1;
      overdueCount = parseInt(data[i][2]) || 0;
      penaltyCount = parseInt(data[i][3]) || 0;
      break;
    }
  }

  overdueCount++;

  if (userRow === -1) {
    sh.appendRow([email ? "'" + email : "", sheetSafeText(name), overdueCount, penaltyCount, '']);
    userRow = sh.getLastRow();
  } else {
    sh.getRange(userRow, 3).setValue(overdueCount);
  }

  const threshold = Math.max(1, parseInt(settings.blThreshold, 10) || 1);
  // 旧実装はペナルティ発生時に延滞回数を0へ戻していた。累計を保持し、
  // しきい値に到達するたびにペナルティを加算する。
  if (overdueCount === 1 && penaltyCount > 0) {
    overdueCount = penaltyCount * threshold + 1;
    sh.getRange(userRow, 3).setValue(overdueCount);
  }
  if (overdueCount >= threshold * (penaltyCount + 1)) {
    penaltyCount++;
    sh.getRange(userRow, 4).setValue(penaltyCount);

    const durationMonths = parseInt(settings.blDuration, 10) || 1;
    let finalDuration = durationMonths;
    let isPermanent = false;

    if (penaltyCount > 1) {
      if (settings.blReoffense === 'permanent') isPermanent = true;
      else finalDuration = durationMonths * 2;
    }

    const expiry = _automaticRestrictionExpiry(finalDuration);
    sh.getRange(userRow, 5).setValue(isPermanent ? 'PERMANENT' : expiry);

    addBlacklist({
      passcode: 'internal',
      email,
      name,
      reason: `無断延滞 ${overdueCount}回累積による自動登録`,
      expiry: isPermanent ? 'PERMANENT' : expiry,
      penaltyCount
    });
  }
}

function normalizeEmail(email) {
  return String(email || '').replace(/^'/, '').trim().toLowerCase();
}

// スプレッドシートのセルに書き込む前に、生徒が自由入力した文字列(氏名など)
// が「=」「+」「-」「@」で始まる場合、先頭に ' を付けてテキスト扱いを強制する。
// これを付けないと、例えば氏名欄に "=HYPERLINK(...)" のような値が入力された
// 場合、管理者がスプレッドシートを開いた時点でそれが実際の数式として評価
// されてしまう(いわゆる数式インジェクション)。email列では既にこの対策が
// 個別に入っていたが、name列(氏名)には抜けていたため、共通化して両方に適用する。
function sheetSafeText(value) {
  const s = String(value == null ? '' : value);
  if (/^[=+\-@]/.test(s)) return "'" + s;
  return s;
}

/* ==========================================================================
 * Gmailメール通知システム
 * --------------------------------------------------------------------------
 * 大きく2系統に分かれる、汎用的な通知の仕組み。
 *
 * 1) 即時アラート（notifyEmailEnabled）
 *    - 故障報告があった瞬間（reportFailure）
 *    - ブラックリストに登録された瞬間（addBlacklist。自動延滞BANも含む）
 *    - 返却期限を過ぎている貸出が新たに見つかったとき（15分ごとの巡回チェック）
 *    のそれぞれについて、個別にON/OFFを切り替えられる（notifyOnFailure /
 *    notifyOnBlacklist / notifyOnOverdue）。
 *
 * 2) 先生向け定期レポート（teacherReportEnabled）
 *    - 管理者が指定した時刻（複数可）に、現在の貸出・返却状況や故障台数
 *      などをまとめて送信する。
 *
 * どちらも「管理者ダッシュボード」の「テスト送信」ボタンから、実際に
 * 今の状態を使ったテストメールを送信して動作確認できる（sendTestEmail）。
 *
 * メール本文に載せるリンクは常にこのスプレッドシート自体のURL
 * （getSpreadsheetUrl）に固定しており、管理者が別途URLを入力する必要はない。
 * ========================================================================== */

function getSpreadsheetUrl() {
  try {
    return getSpreadsheet().getUrl();
  } catch (e) {
    return SS_ID ? ('https://docs.google.com/spreadsheets/d/' + SS_ID + '/edit') : '';
  }
}

function _escHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function _fmtDateTime(d) {
  if (!d) return '不明';
  try {
    return Utilities.formatDate(new Date(d), 'Asia/Tokyo', 'yyyy/MM/dd HH:mm');
  } catch (e) {
    return '不明';
  }
}

function _sendRecipients(recipients, subject, plainBody, htmlBody) {
  const recipientList = String(recipients || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
    .join(',');
  if (!recipientList) return false;

  // 生徒宛メール(sendUserActionEmail)と同じGoogleアカウントの1日送信上限を
  // 共有している。生徒宛メールが多い日は、こちら(先生向けの延滞/故障/
  // ブラックリストアラート・定期レポート)が上限切れで送れなくなる可能性が
  // あるため、事前にチェックしてログにはっきり残す(黙って失敗させない)。
  try {
    if (MailApp.getRemainingDailyQuota() <= 0) {
      console.error('[_sendRecipients] 本日のメール送信可能数の上限に達しているため送信をスキップしました: ' + subject);
      return false;
    }
  } catch (e) {
    // クォータ取得に失敗しても、それだけで送信をブロックしない
  }

  MailApp.sendEmail(recipientList, subject, plainBody, {
    htmlBody: htmlBody,
    name: '端末貸出管理システム'
  });
  return true;
}

/**
 * 見やすいHTMLメールの共通レイアウト。ヘッダーバナー・本文・
 * （任意で）スプレッドシートへのリンクボタン・フッターの4段構成で、
 * どの通知（即時アラート／定期レポート／テスト送信）でも共通して使う。
 */
function _emailWrapper(opts) {
  const accentColor = opts.accentColor || COLOR.headerHistory;
  const badge = opts.badge || '端末貸出管理システム';
  const title = opts.title || '';
  const subtitle = opts.subtitle || '';
  const bodyHtml = opts.bodyHtml || '';
  const linkUrl = opts.linkUrl || '';
  const linkLabel = opts.linkLabel || 'スプレッドシートで詳細を確認する';
  const footerNote = opts.footerNote || 'このメールは端末貸出管理システムから自動送信されています。返信はできません。';

  const linkBlock = linkUrl ? `
          <tr>
            <td class="ml-pad-h ml-pad-linkbottom">
              <a href="${_escHtml(linkUrl)}"
                 style="display:inline-block;background:#0f172a;color:#ffffff;text-decoration:none;
                        font-size:13px;font-weight:700;padding:13px 24px;border-radius:10px;
                        font-family:Arial,'Hiragino Kaku Gothic ProN','Noto Sans JP',sans-serif;">
                📊 ${_escHtml(linkLabel)} →
              </a>
            </td>
          </tr>` : '';

  // 実機/クライアントごとの違い:
  // - Gmail(PC/モバイルアプリ)・Apple Mail・モバイルSafari等は <style> 内のメディアクエリに対応するため、
  //   600px以下の画面では余白やフォントサイズを詰め、一覧テーブルをカード表示に切り替える。
  // - Outlook(Windows デスクトップ, Wordエンジン)はメディアクエリを解釈しないため、
  //   その場合でも下地のテーブルレイアウト自体はどの画面幅でも崩れない設計にしてある
  //   (width:100%+max-width指定によるプログレッシブエンハンスメント。メディアクエリが
  //   効かなくても致命的な見た目崩れにはならない)。
  return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<style>
  body, table, td, a { -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }
  table { border-collapse: collapse !important; }
  img { border: 0; line-height: 100%; outline: none; text-decoration: none; }
  body { margin: 0; padding: 0; width: 100% !important; height: 100% !important; }

  .ml-container { width: 600px; max-width: 600px; }
  .ml-pad-h { padding-left: 32px; padding-right: 32px; }
  .ml-pad-linkbottom { padding-top: 0; padding-bottom: 28px; }
  .ml-header { padding: 30px 32px; }
  .ml-body { padding: 30px 32px 8px 32px; }
  .ml-footer { padding: 18px 32px; }
  .ml-title { font-size: 21px; }
  .ml-list-table { display: table; width: 100%; }
  .ml-list-cards { display: none; }

  /* スマートフォン等、600px以下の狭い画面向けの調整。
     メディアクエリ非対応のクライアント(Outlookデスクトップ等)では単に無視され、
     上記の基本スタイルのまま表示される。 */
  @media only screen and (max-width: 600px) {
    .ml-container { width: 100% !important; max-width: 100% !important; border-radius: 0 !important; }
    .ml-pad-h { padding-left: 18px !important; padding-right: 18px !important; }
    .ml-pad-linkbottom { padding-bottom: 20px !important; }
    .ml-header { padding: 22px 18px !important; }
    .ml-body { padding: 22px 18px 6px 18px !important; }
    .ml-footer { padding: 16px 18px !important; }
    .ml-title { font-size: 18px !important; }
    /* 列数の多い一覧表はスマホでは横スクロールさせず、1行=1カードの縦積みに切り替える */
    .ml-list-table { display: none !important; }
    .ml-list-cards { display: block !important; }
    /* 3枚以上の数値サマリーカードは、狭い画面では横一列ではなく2列×折り返しにする。
       2枚以下はそのまま横一列で十分読めるサイズなので対象外。 */
    .ml-stat-row-switchable { display: none !important; }
    .ml-stat-cards-mobile { display: block !important; }
  }
</style>
</head>
<body style="margin:0;padding:0;background:#f1f5f9;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;">
    <tr>
      <td align="center" style="padding:28px 12px;">
        <table role="presentation" class="ml-container" cellpadding="0" cellspacing="0"
               style="width:600px;max-width:600px;background:#ffffff;border-radius:18px;overflow:hidden;
                      box-shadow:0 8px 28px rgba(15,23,42,0.10);font-family:Arial,'Hiragino Kaku Gothic ProN','Noto Sans JP',sans-serif;">
          <tr>
            <td class="ml-header" style="background:${accentColor};">
              <div style="font-size:11px;letter-spacing:.08em;color:rgba(255,255,255,0.78);font-weight:700;text-transform:uppercase;margin-bottom:8px;">
                ${_escHtml(badge)}
              </div>
              <div class="ml-title" style="font-weight:800;color:#ffffff;line-height:1.4;">
                ${_escHtml(title)}
              </div>
              ${subtitle ? `<div style="font-size:13px;color:rgba(255,255,255,0.88);margin-top:8px;">${_escHtml(subtitle)}</div>` : ''}
            </td>
          </tr>
          <tr>
            <td class="ml-body" style="color:#0f172a;">
              ${bodyHtml}
            </td>
          </tr>
          ${linkBlock}
          <tr>
            <td class="ml-footer" style="background:#f8fafc;border-top:1px solid #e2e8f0;">
              <div style="font-size:11px;color:#94a3b8;line-height:1.7;">${_escHtml(footerNote)}</div>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body></html>`;
}

// 数値サマリーを横並びのカードで表示（貸出中○件／延滞○件、のような一覧性の高い見せ方）
function _statCardsHtml(cards) {
  const n = cards.length;
  // 2枚以下は横一列のままでも狭い画面で十分読める大きさになるため、
  // モバイル専用レイアウトへの切り替えは3枚以上の場合のみ行う。
  const needsMobileWrap = n >= 3;
  const rowClass = needsMobileWrap ? 'ml-stat-row ml-stat-row-switchable' : 'ml-stat-row';

  const cells = cards.map(c => `
    <td width="${Math.floor(100 / n)}%" style="padding:4px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0"
             style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:14px;">
        <tr><td style="padding:16px 8px;text-align:center;">
          <div style="font-size:26px;font-weight:800;color:${c.color || '#0f172a'};line-height:1;">${_escHtml(c.value)}</div>
          <div style="font-size:11px;color:#64748b;margin-top:8px;font-weight:700;">${_escHtml(c.label)}</div>
        </td></tr>
      </table>
    </td>`).join('');

  // 3枚以上ある場合のみ、狭い画面では2列×折り返しにする代替HTML。
  // メディアクエリが効くクライアントだけこちらに切り替わる。
  const mobileWrapBlock = needsMobileWrap ? `
    <div class="ml-stat-cards-mobile" style="display:none;text-align:left;">
      ${cards.map(c => `
      <div style="width:48%;box-sizing:border-box;display:inline-block;vertical-align:top;margin:0 0 8px 0;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0"
               style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:14px;">
          <tr><td style="padding:14px 6px;text-align:center;">
            <div style="font-size:22px;font-weight:800;color:${c.color || '#0f172a'};line-height:1;">${_escHtml(c.value)}</div>
            <div style="font-size:10.5px;color:#64748b;margin-top:6px;font-weight:700;">${_escHtml(c.label)}</div>
          </td></tr>
        </table>
      </div>`).join('')}
    </div>` : '';

  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="${rowClass}">
            <tr>${cells}</tr>
          </table>
          ${mobileWrapBlock}
          <div style="height:20px;"></div>`;
}

function _sectionHeadingHtml(text) {
  return `<div style="font-size:13px;font-weight:800;color:#0f172a;margin:0 0 10px;">${_escHtml(text)}</div>`;
}

// リスト表示用のテーブル（rowsの各セルは表示用HTML文字列を渡す。呼び出し側で必要に応じてエスケープ済みのこと）。
// PC/タブレットおよびメディアクエリ非対応クライアント(Outlookデスクトップ等)では
// 通常のテーブルとして表示される。スマートフォン等の狭い画面(600px以下)では、
// 列が多いと横スクロールが必要になり読みにくくなるため、1行=1項目のカード形式に
// 自動的に切り替わる(情報量はテーブル版と完全に同じで、レイアウトのみ変わる)。
function _listTableHtml(headers, rows, emptyText) {
  if (!rows || rows.length === 0) {
    return `<div style="padding:14px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:10px;
                        color:#166534;font-size:13px;font-weight:700;text-align:center;">
              ✓ ${_escHtml(emptyText || '該当する項目はありません')}
            </div>`;
  }

  const headHtml = headers.map(h =>
    `<th style="text-align:left;font-size:11px;color:#64748b;padding:9px 10px;border-bottom:2px solid #e2e8f0;white-space:nowrap;">${_escHtml(h)}</th>`
  ).join('');
  const bodyHtml = rows.map((r, i) => {
    const bg = i % 2 === 0 ? '#ffffff' : '#f8fafc';
    const cells = r.map(v => `<td style="font-size:12.5px;color:#0f172a;padding:9px 10px;border-bottom:1px solid #f1f5f9;">${v}</td>`).join('');
    return `<tr style="background:${bg};">${cells}</tr>`;
  }).join('');
  const tableHtml = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="ml-list-table"
                             style="border-collapse:collapse;margin-bottom:20px;">
            <thead><tr>${headHtml}</tr></thead><tbody>${bodyHtml}</tbody>
          </table>`;

  // 列数が1〜2列程度の表(貸出確認メールの「端末番号・貸出日時」など)は、
  // スマホでも横スクロールなしで元々読みやすいため、カード変換は3列以上の場合のみ行う。
  if (headers.length < 3) {
    return tableHtml;
  }

  const cardsHtml = rows.map((r, i) => {
    const rowsHtml = headers.map((h, colIdx) => `
        <tr>
          <td style="font-size:10.5px;color:#94a3b8;font-weight:700;padding:6px 0 2px 0;width:38%;vertical-align:top;">${_escHtml(h)}</td>
          <td style="font-size:13px;color:#0f172a;padding:6px 0 2px 0;vertical-align:top;">${r[colIdx]}</td>
        </tr>`).join('');
    const bg = i % 2 === 0 ? '#ffffff' : '#f8fafc';
    return `
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0"
             style="background:${bg};border:1px solid #e2e8f0;border-radius:10px;margin-bottom:8px;">
        <tr><td style="padding:8px 12px;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rowsHtml}</table>
        </td></tr>
      </table>`;
  }).join('');
  const cardsBlock = `<div class="ml-list-cards" style="display:none;margin-bottom:12px;">${cardsHtml}</div>`;

  return tableHtml + cardsBlock;
}

function _deviceBadgeHtml(deviceId) {
  return `<span style="display:inline-block;background:${COLOR.deviceBg};color:${COLOR.deviceText};
                       font-weight:800;padding:3px 9px;border-radius:6px;font-size:12px;">${_escHtml(deviceId)}</span>`;
}

function _statusBadgeHtml(text, kind) {
  const palette = {
    danger:  { bg: '#fee2e2', fg: '#991b1b' },
    warning: { bg: '#fef3c7', fg: '#92400e' },
    success: { bg: COLOR.statusReturn, fg: COLOR.statusReturnText },
    info:    { bg: COLOR.statusLoan, fg: COLOR.statusLoanText }
  };
  const c = palette[kind] || palette.info;
  return `<span style="display:inline-block;background:${c.bg};color:${c.fg};font-weight:800;
                       padding:3px 9px;border-radius:6px;font-size:11px;">${_escHtml(text)}</span>`;
}

/* -------------------- ① 即時アラート：延滞（15分ごとの巡回チェック） -------------------- */

// 宛先は管理者が設定したアドレスだけを使う。GAS実行アカウントへ
// 自動送信・フォールバックしない。
function _resolveNotifyRecipients(settings) {
  return String((settings && settings.notifyEmailAddress) || '').trim();
}

function _resolveTeacherReportRecipients(settings) {
  return String((settings && settings.teacherReportAddress) || '').trim();
}

const NOTIFY_TRIGGER_HANDLER = 'checkAndNotifyOverdueOrFailures';
const NOTIFY_STATE_PROP_KEY = 'OVERDUE_NOTIFY_STATE';
const NOTIFY_TRIGGER_INTERVAL_MINUTES = 15;

// 設定保存時に呼ばれ、即時アラートが有効なら15分ごとのトリガーを作成、
// 無効ならこの機能用のトリガーを削除する。常に既存の同名トリガーは
// 一旦すべて削除してから必要な場合のみ作り直すため、多重登録は起きない。
//
// 宛先が明示されていない場合はトリガーも作成しない。
function _syncOverdueEmailTrigger(settings, triggers) {
  triggers = triggers || ScriptApp.getProjectTriggers();
  triggers.forEach(t => {
    if (t.getHandlerFunction() === NOTIFY_TRIGGER_HANDLER) {
      ScriptApp.deleteTrigger(t);
    }
  });

  if (settings && settings.notifyEmailEnabled && settings.notifyOnOverdue !== false &&
      _resolveNotifyRecipients(settings)) {
    ScriptApp.newTrigger(NOTIFY_TRIGGER_HANDLER)
      .timeBased()
      .everyMinutes(NOTIFY_TRIGGER_INTERVAL_MINUTES)
      .create();
  }
}

function _getNotifyState() {
  const raw = PropertiesService.getScriptProperties().getProperty(NOTIFY_STATE_PROP_KEY);
  if (!raw) return { overdueIds: [], lastSentAt: null };
  try {
    const parsed = JSON.parse(raw);
    return {
      overdueIds: Array.isArray(parsed.overdueIds) ? parsed.overdueIds : [],
      lastSentAt: parsed.lastSentAt || null
    };
  } catch (e) {
    return { overdueIds: [], lastSentAt: null };
  }
}

function _setNotifyState(state) {
  PropertiesService.getScriptProperties().setProperty(NOTIFY_STATE_PROP_KEY, JSON.stringify(state));
}

function _findOverdueLoans(settings) {
  const loansResult = getLoans();
  const loans = (loansResult && loansResult.loans) || [];

  const dHour = typeof settings.returnDeadlineHour === 'number' ? settings.returnDeadlineHour : 17;
  const dMin = typeof settings.returnDeadlineMinute === 'number' ? settings.returnDeadlineMinute : 0;
  const grace = typeof settings.gracePeriodMinutes === 'number' ? settings.gracePeriodMinutes : 0;

  // 期限の規則はローカルDBの getLoanDeadline / isOverdueLoan と同一にする。
  // 貸出当日の returnDeadlineHour:returnDeadlineMinute を期限とし、
  // 貸出時刻より前なら翌日へ、猶予は最後に加算。
  function isOverdue(checkoutTimeIso) {
    if (!checkoutTimeIso) return false;
    const checkout = new Date(checkoutTimeIso);
    if (isNaN(checkout.getTime())) return false;
    const deadline = new Date(checkout);
    deadline.setHours(dHour, dMin, 0, 0);
    if (deadline <= checkout) deadline.setDate(deadline.getDate() + 1);
    deadline.setMinutes(deadline.getMinutes() + grace);
    return new Date() > deadline;
  }

  return loans.filter(l => isOverdue(l.checkoutTime));
}

// トリガーから15分ごとに呼ばれるエントリーポイント。
// 時間主導型トリガーはGASの実行者（オーナー）権限で動くため、
// MailApp.sendEmail はそのGoogleアカウントの権限で送信される。
function checkAndNotifyOverdueOrFailures() {
  const settingsResult = getRemoteSettings();
  const settings = (settingsResult && settingsResult.settings) || DEFAULT_SETTINGS;

  if (!settings.notifyEmailEnabled || settings.notifyOnOverdue === false) return;
  const recipients = _resolveNotifyRecipients(settings);
  if (!recipients) return;

  const overdueLoans = _findOverdueLoans(settings);
  const overdueIds = overdueLoans.map(l => l.id).sort();

  if (overdueIds.length === 0) {
    // 何もなければ状態をクリアしておく（次に延滞が発生したら改めて通知するため）
    _setNotifyState({ overdueIds: [], lastSentAt: null });
    return;
  }

  const prevState = _getNotifyState();
  const sameAsLastTime = JSON.stringify(overdueIds) === JSON.stringify(prevState.overdueIds);
  if (sameAsLastTime) {
    // 前回通知した内容から変化がなければ再送しない（スパム防止）
    return;
  }

  try {
    const sent = _sendOverdueAlertEmail(recipients, overdueLoans, false);
    if (!sent) {
      console.error('[checkAndNotifyOverdueOrFailures] メールを送信できなかったため、通知状態を更新しません: ' + overdueIds.length + '件');
      return;
    }
    _setNotifyState({ overdueIds, lastSentAt: new Date().toISOString() });
  } catch (e) {
    console.error('[checkAndNotifyOverdueOrFailures] メール送信エラー: ' + e.message);
  }
}

function _sendOverdueAlertEmail(recipients, overdueLoans, isTest) {
  const dateLabel = _fmtDateTime(new Date());
  const subject = `【端末貸出管理】${isTest ? '[テスト送信] ' : ''}延滞 ${overdueLoans.length}件のお知らせ`;

  const rows = overdueLoans.map(l => ([
    _deviceBadgeHtml(l.deviceId),
    _escHtml(l.name || '(氏名不明)'),
    _escHtml(l.checkoutTime ? _fmtDateTime(l.checkoutTime) + '〜' : '不明')
  ]));

  const bodyHtml = `
    <p style="font-size:13px;color:#475569;line-height:1.7;margin:0 0 18px;">
      返却期限を過ぎたまま返却されていない端末があります（${_escHtml(dateLabel)} 時点）。
    </p>
    ${_statCardsHtml([{ label: '延滞中の端末', value: overdueLoans.length, color: '#b91c1c' }])}
    ${_sectionHeadingHtml('延滞中の端末一覧')}
    ${_listTableHtml(['端末', '利用者', '貸出開始'], rows)}
  `;

  const html = _emailWrapper({
    accentColor: '#b91c1c',
    badge: isTest ? 'テスト送信・延滞アラート' : '延滞アラート',
    title: `延滞中の端末が ${overdueLoans.length} 件あります`,
    subtitle: dateLabel + ' 時点の状況',
    bodyHtml,
    linkUrl: getSpreadsheetUrl(),
    footerNote: '※ このメールは延滞状況に変化があった場合のみ自動送信されます。本メールへの返信はできません。'
  });

  const plainLines = overdueLoans.map(l => `・${l.deviceId} / ${l.name || '(氏名不明)'} / 貸出: ${_fmtDateTime(l.checkoutTime)}〜`);
  const plain = `延滞中の端末が ${overdueLoans.length} 件あります（${dateLabel} 時点）\n\n` +
    plainLines.join('\n') + '\n\n詳細: ' + getSpreadsheetUrl();

  return _sendRecipients(recipients, subject, plain, html);
}

/* -------------------- ① 即時アラート：故障報告・ブラックリスト登録（イベント発生時） -------------------- */

function _sendFailureReportedEmail(recipients, failure) {
  const dateLabel = _fmtDateTime(failure.reportedAt);
  const subject = `【端末貸出管理】故障報告: ${failure.deviceId}`;

  const rows = [[
    _deviceBadgeHtml(failure.deviceId),
    _escHtml(failure.name || '(報告者不明)'),
    _escHtml(failure.email || '―'),
    _escHtml(dateLabel)
  ]];

  const bodyHtml = `
    <p style="font-size:13px;color:#475569;line-height:1.7;margin:0 0 18px;">
      端末の故障が新たに報告されました。この端末は自動的に「貸出不可」として扱われます。
    </p>
    ${_statCardsHtml([{ label: '報告された端末', value: failure.deviceId, color: '#c2410c' }])}
    ${_sectionHeadingHtml('故障報告の詳細')}
    ${_listTableHtml(['端末', '報告者', 'メールアドレス', '報告日時'], rows)}
  `;

  const html = _emailWrapper({
    accentColor: '#c2410c',
    badge: '故障報告アラート',
    title: `端末 ${failure.deviceId} の故障が報告されました`,
    subtitle: dateLabel + ' に報告',
    bodyHtml,
    linkUrl: getSpreadsheetUrl(),
    footerNote: '※ このメールは故障が報告されるたびに自動送信されます。本メールへの返信はできません。'
  });

  const plain = `端末 ${failure.deviceId} の故障が報告されました（${dateLabel}）\n` +
    `報告者: ${failure.name || '(報告者不明)'} ${failure.email ? '/ ' + failure.email : ''}\n\n` +
    '詳細: ' + getSpreadsheetUrl();

  _sendRecipients(recipients, subject, plain, html);
}

function _sendBlacklistAddedEmail(recipients, entry) {
  const dateLabel = _fmtDateTime(entry.createdAt);
  const displayName = entry.name || entry.email || '(氏名・メール不明)';
  const subject = `【端末貸出管理】ブラックリスト登録: ${displayName}`;

  const expiryLabel = !entry.expiry ? 'なし'
    : (entry.expiry === 'PERMANENT' ? '無期限' : _fmtDateTime(entry.expiry).slice(0, 10).replace(/-/g, '/'));

  const rows = [[
    _escHtml(displayName),
    _escHtml(entry.email || '―'),
    _escHtml(entry.reason || '理由なし'),
    _escHtml(expiryLabel)
  ]];

  const bodyHtml = `
    <p style="font-size:13px;color:#475569;line-height:1.7;margin:0 0 18px;">
      利用制限（ブラックリスト）に新しく登録されたユーザーがいます。
    </p>
    ${_sectionHeadingHtml('登録内容')}
    ${_listTableHtml(['氏名', 'メールアドレス', '理由', '解除予定'], rows)}
  `;

  const html = _emailWrapper({
    accentColor: '#991b1b',
    badge: 'ブラックリスト登録アラート',
    title: `${displayName} を利用制限に登録しました`,
    subtitle: dateLabel + ' に登録',
    bodyHtml,
    linkUrl: getSpreadsheetUrl(),
    footerNote: '※ このメールはブラックリストに新規登録されるたびに自動送信されます（延滞による自動登録を含む）。本メールへの返信はできません。'
  });

  const plain = `${displayName} を利用制限（ブラックリスト）に登録しました（${dateLabel}）\n` +
    `理由: ${entry.reason || '理由なし'} / 解除予定: ${expiryLabel}\n\n` +
    '詳細: ' + getSpreadsheetUrl();

  _sendRecipients(recipients, subject, plain, html);
}

/* -------------------- ①' 生徒本人宛：貸出・返却の確認メール -------------------- */
//
// 【2026-09 GASへ復帰】このメールは以前ここ(GAS/MailApp.sendEmail)から送信していたが、
// 一時期Node側(local-db/email_queue.js)からnodemailerでSMTPに直接送信する方式に
// 変更されていた。しかしSMTP設定(config.envのSMTP_USER/SMTP_PASS)を教員側で
// 正しく用意する必要があり、設定ミス(サンプル値のまま等)によりメールが届かない
// トラブルが発生したため、GoogleアカウントのMailApp経由に戻した。
// これによりconfig.env側でのSMTP設定は不要になる。
//
// 呼び出し元: server.js が checkoutCommit / returnComplete のたびに
// action='sendUserActionEmail' でこの関数を呼ぶ(syncFromLocalと同じ同期トークンで認証)。
// 送信失敗はここでエラーを返すのみで、呼び出し元(Node側)は貸出・返却本体には
// 一切影響させない(fire-and-forget的に扱う)。

const CONFIRMATION_ACCENT_COLOR = '#0f766e';

function _buildCheckoutMail(payload) {
  const name = payload.name || '';
  const displayName = name || '(氏名不明)';
  const deviceId = payload.deviceId || '';
  const checkoutTime = _fmtDateTime(payload.checkoutTime);
  const subject = '端末貸出確認';

  const text =
    `${name} 様\n` +
    `端末の貸出が完了しました。\n` +
    `- 端末番号: ${deviceId}\n` +
    `- 貸出日時: ${checkoutTime}\n` +
    `返却期限にご注意ください。\n`;

  const bodyHtml = `
    <p style="font-size:13px;color:#475569;line-height:1.7;margin:0 0 18px;">
      ${_escHtml(displayName)} さん、端末の貸出を受け付けました。返却期限までに返却してください。
    </p>
    ${_sectionHeadingHtml('貸出内容')}
    ${_listTableHtml(['端末番号', '貸出日時'], [[_deviceBadgeHtml(deviceId), _escHtml(checkoutTime)]])}
  `;

  const html = _emailWrapper({
    accentColor: CONFIRMATION_ACCENT_COLOR,
    badge: '貸出確認',
    title: `${deviceId} を貸し出しました`,
    subtitle: checkoutTime,
    bodyHtml,
    footerNote: 'このメールは端末を借りた本人宛に自動送信されています。心当たりがない場合は先生に連絡してください。本メールへの返信はできません。'
  });

  return { subject, text, html };
}

function _buildReturnMail(payload) {
  const name = payload.name || '';
  const displayName = name || '(氏名不明)';
  const deviceId = payload.deviceId || '';
  const returnTime = _fmtDateTime(payload.returnTime);
  const isLate = !!payload.isLate;
  const lateNote = isLate ? '延滞返却' : '返却済';
  const subject = '端末返却確認';

  const text =
    `${name} 様\n` +
    `端末の返却が完了しました。\n` +
    `- 端末番号: ${deviceId}\n` +
    `- 返却日時: ${returnTime}\n` +
    `- 期限超過: ${isLate ? 'あり' : 'なし'}\n`;

  const bodyHtml = `
    <p style="font-size:13px;color:#475569;line-height:1.7;margin:0 0 18px;">
      ${_escHtml(displayName)} さん、端末の返却を受け付けました。ご協力ありがとうございました。
    </p>
    ${_sectionHeadingHtml('返却内容')}
    ${_listTableHtml(
      ['端末番号', '返却日時', '状態'],
      [[_deviceBadgeHtml(deviceId), _escHtml(returnTime), _statusBadgeHtml(lateNote, isLate ? 'warning' : 'success')]]
    )}${isLate ? `
    <p style="font-size:12.5px;color:#92400e;line-height:1.7;margin:14px 0 0;">
      ※ 返却期限を過ぎての返却でした。回数が続くと利用制限の対象になる場合がありますので、次回以降は期限内の返却にご注意ください。
    </p>` : ''}
  `;

  const html = _emailWrapper({
    accentColor: isLate ? '#b45309' : CONFIRMATION_ACCENT_COLOR,
    badge: '返却確認',
    title: `${deviceId} の返却を受け付けました`,
    subtitle: returnTime,
    bodyHtml,
    footerNote: 'このメールは端末を返却した本人宛に自動送信されています。心当たりがない場合は先生に連絡してください。本メールへの返信はできません。'
  });

  return { subject, text, html };
}

// action: 'sendUserActionEmail'
// params: { token, idempotencyKey, kind: 'checkout'|'return', name, email, deviceId, checkoutTime, returnTime, isLate }
// 同期トークンで認証する(syncFromLocalと同じペアリング済みトークンを使い回す)。
const USER_EMAIL_IDEMPOTENCY_SHEET = 'メール送信重複防止';
const USER_EMAIL_IDEMPOTENCY_RETENTION_MS = 365 * 24 * 60 * 60 * 1000;

function _userEmailIdempotencyHash(eventId) {
  const digest = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    String(eventId),
    Utilities.Charset.UTF_8
  );
  return Utilities.base64EncodeWebSafe(digest).replace(/=+$/, '');
}

function _getUserEmailIdempotencySheet() {
  const sheet = getSheet(USER_EMAIL_IDEMPOTENCY_SHEET);
  if (sheet.getLastRow() === 0) sheet.appendRow(['イベントハッシュ', '記録日時(ms)']);
  if (!sheet.isSheetHidden()) sheet.hideSheet();
  return sheet;
}

function _pruneUserEmailIdempotencySheet(sheet, now) {
  const props = PropertiesService.getScriptProperties();
  const lastPrunedAt = Number(props.getProperty('USER_EMAIL_IDEMPOTENCY_LAST_PRUNED') || 0);
  if (now - lastPrunedAt < 24 * 60 * 60 * 1000) return;

  const lastRow = sheet.getLastRow();
  if (lastRow > 1) {
    const rows = sheet.getRange(2, 1, lastRow - 1, 2).getValues();
    const retained = rows.filter(row => {
      const createdAt = Number(row[1]);
      return Number.isFinite(createdAt) && now - createdAt <= USER_EMAIL_IDEMPOTENCY_RETENTION_MS;
    });
    if (retained.length !== rows.length) {
      sheet.getRange(2, 1, lastRow - 1, 2).clearContent();
      if (retained.length > 0) sheet.getRange(2, 1, retained.length, 2).setValues(retained);
    }
  }
  props.setProperty('USER_EMAIL_IDEMPOTENCY_LAST_PRUNED', String(now));
}

// GASはメール送信とHTTP応答の間で通信が切れることがある。処理前にイベントIDを
// スプレッドシートへ永続記録し、同じキュー行の再送ではメールを再送しない
// （重複より未送信の可能性を選ぶat-most-once保護）。送信失敗が例外として確定した
// 場合は記録行を消して再試行する。ScriptPropertiesの容量上限を避けるため専用シートを使う。
function _sendUserActionEmailOnce(eventId, sendEmail) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const sheet = _getUserEmailIdempotencySheet();
    const now = Date.now();
    _pruneUserEmailIdempotencySheet(sheet, now);
    const hash = _userEmailIdempotencyHash(eventId);
    const lastRow = sheet.getLastRow();
    if (lastRow > 1) {
      const match = sheet.getRange(2, 1, lastRow - 1, 1)
        .createTextFinder(hash)
        .matchEntireCell(true)
        .findNext();
      if (match) return { success: true, duplicate: true };
    }

    const row = sheet.getLastRow() + 1;
    sheet.appendRow([hash, now]);
    try {
      sendEmail();
      return { success: true };
    } catch (e) {
      sheet.deleteRow(row);
      throw e;
    }
  } finally {
    lock.releaseLock();
  }
}

// 送信結果を「メールアドレス検証」シートへ1行追記する。
// 記録は貸出・返却確認メールが運用設定でONのときだけ要求される
// (params.recordVerification。ON/OFFの判定は呼び出し元の local-db/email_queue.js
//  がローカルの運用設定 notifyUserOnCheckout / notifyUserOnReturn で行う)。
// 追記に失敗してもメール送信の成否には影響させない(記録はあくまで副次的)。
function _recordEmailVerification(params, result, reason) {
  try {
    if (!params || params.recordVerification !== true) return;
    const sh = getSheet(SHEET_EMAIL_VERIFY);
    const success = result === 'success';
    sh.appendRow([
      new Date(),
      params.kind === 'return' ? '返却' : '貸出',
      sheetSafeText(params.name),
      params.email ? "'" + params.email : '',
      success ? '送信成功' : '送信失敗',
      success ? '本物' : '本物ではない',
      success ? '' : sheetSafeText(reason)
    ]);
    _refreshEmailVerifyRowStyles(sh);
  } catch (e) {
    console.warn('[_recordEmailVerification] 送信結果の記録に失敗しました(メール送信の成否には影響しません): ' + e.message);
  }
}

function sendUserActionEmail(params) {
  // syncFromLocal と同じく、同一実行内で認証済みのトークンを優先する。
  const expectedToken = _currentSyncToken();
  if (!expectedToken || !params || !_timingSafeStringEqual(_normalizeToken(params.token), expectedToken)) {
    return { success: false, message: '同期トークンが一致しません（ペアリングされていないか、トークンが変わっています）' };
  }

  const kind = params.kind;
  const recipient = String(params.email || '').trim();
  if (!recipient) {
    return { success: false, message: '宛先メールアドレスがありません' };
  }
  if (kind !== 'checkout' && kind !== 'return') {
    return { success: false, message: '不明な種別です: ' + kind };
  }

  // Googleアカウントには1日のメール送信数に上限があり、超えると
  // MailApp.sendEmail() は例外を投げる。呼び出し元(email_queue.js)は
  // それを「一時的な失敗」として指数バックオフで延々リトライするが、
  // クォータは日付が変わるまで回復しないため、当日中はいくらリトライしても
  // 無駄になる。事前にクォータを確認し、切れている場合はその旨を明確な
  // メッセージで返すことで、管理画面のキュー状況やログからすぐ原因が
  // 分かるようにする(クォータ取得自体が失敗した場合は送信を試みる)。
  try {
    if (MailApp.getRemainingDailyQuota() <= 0) {
      return {
        success: false,
        message: '本日のメール送信可能数の上限に達しています（Googleアカウントの1日の送信上限）。日付が変わると自動的に回復します。',
        errorCode: 'QUOTA'
      };
    }
  } catch (e) {
    // クォータ取得に失敗しても、それだけで送信をブロックしない
  }

  try {
    const mail = kind === 'checkout' ? _buildCheckoutMail(params) : _buildReturnMail(params);
    const sendEmail = () => MailApp.sendEmail(recipient, mail.subject, mail.text, {
      htmlBody: mail.html,
      name: '端末貸出管理システム'
    });
    if (params.idempotencyKey) {
      const result = _sendUserActionEmailOnce(params.idempotencyKey, sendEmail);
      // 同じキュー行の再送(重複)は最初の実行で記録済みなので二重計上しない。
      if (result && result.success && !result.duplicate) _recordEmailVerification(params, 'success');
      return result;
    }
    sendEmail();
    _recordEmailVerification(params, 'success');
    return { success: true };
  } catch (e) {
    const _m = String((e && e.message) || e);
    const _code = /too many times|quota|exceeded/i.test(_m) ? 'QUOTA' : (/invalid email|invalid recipient/i.test(_m) ? 'INVALID_RECIPIENT' : undefined);
    // 「本当のメールアドレスかどうか」を分けるのは、宛先そのものが不正と
    // 判明した場合だけ。日送信上限や一時的な障害はアドレスの良し悪しと
    // 無関係なので記録しない(それらは再送の結果がそのまま残る)。
    if (_code === 'INVALID_RECIPIENT') _recordEmailVerification(params, 'failure', _m);
    return { success: false, message: 'メール送信に失敗しました: ' + _m, errorCode: _code };
  }
}

/* -------------------- ② 先生向け定期レポート（管理者が指定した時刻に自動送信） -------------------- */

const TEACHER_REPORT_TRIGGER_HANDLER = 'sendTeacherReport';
const TEACHER_REPORT_MAX_TIMES = 6; // 1日に設定できる送信時刻の上限（トリガー数の暴走防止）

function _parseHhMm(s) {
  const m = String(s || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const hour = parseInt(m[1], 10);
  const minute = parseInt(m[2], 10);
  if (isNaN(hour) || isNaN(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return { hour, minute };
}

// 設定保存時に呼ばれ、先生向けレポートが有効なら指定された時刻ごとに
// 1日1回のトリガーを作成する（複数時刻を設定した場合はその数だけ作成）。
// 常に既存の同名トリガーを一旦すべて削除してから作り直すため多重登録は起きない。
//
// 宛先が明示されていない場合はトリガーも作成しない。
function _syncTeacherReportTriggers(settings, triggers) {
  triggers = triggers || ScriptApp.getProjectTriggers();
  triggers.forEach(t => {
    if (t.getHandlerFunction() === TEACHER_REPORT_TRIGGER_HANDLER) {
      ScriptApp.deleteTrigger(t);
    }
  });

  if (!settings || !settings.teacherReportEnabled || !_resolveTeacherReportRecipients(settings)) return;

  const times = Array.isArray(settings.teacherReportTimes) ? settings.teacherReportTimes : [];
  const validTimes = times.map(_parseHhMm).filter(Boolean).slice(0, TEACHER_REPORT_MAX_TIMES);

  validTimes.forEach(t => {
    ScriptApp.newTrigger(TEACHER_REPORT_TRIGGER_HANDLER)
      .timeBased()
      .atHour(t.hour)
      .nearMinute(t.minute)
      .everyDays(1)
      .create();
  });
}

// 現在の貸出・返却・故障・ブラックリストの状況をまとめて取得する
// （先生向け定期レポートと、テスト送信の両方から共通で使う）。
function _gatherStatusReportPayload() {
  const settingsResult = getRemoteSettings();
  const settings = (settingsResult && settingsResult.settings) || DEFAULT_SETTINGS;

  const loansResult = getLoans();
  const loans = (loansResult && loansResult.loans) || [];
  const overdueLoans = _findOverdueLoans(settings);
  const overdueIdSet = new Set(overdueLoans.map(l => l.id));
  const onTimeCount = loans.length - overdueLoans.length;

  const failuresResult = getFailures();
  const allFailures = (failuresResult && failuresResult.failures) || [];
  const activeFailures = allFailures.filter(f => f.status === '故障中');

  const blacklistResult = getBlacklist();
  const blacklist = (blacklistResult && blacklistResult.blacklist) || [];

  const availableCount = Math.max(0, ALL_DEVICES.length - loans.length - activeFailures.length);

  return {
    generatedAt: new Date(),
    totalDevices: ALL_DEVICES.length,
    loans, overdueLoans, overdueIdSet, onTimeCount,
    activeFailures, blacklist, availableCount
  };
}

function _buildStatusReportBodyHtml(payload) {
  const loanRows = payload.loans.map(l => ([
    _deviceBadgeHtml(l.deviceId),
    _escHtml(l.name || '(氏名不明)'),
    _escHtml(l.checkoutTime ? _fmtDateTime(l.checkoutTime) : '不明'),
    payload.overdueIdSet.has(l.id) ? _statusBadgeHtml('延滞中', 'danger') : _statusBadgeHtml('貸出中', 'info')
  ]));

  const failureRows = payload.activeFailures.map(f => ([
    _deviceBadgeHtml(f.deviceId),
    _escHtml(f.reportedAt ? _fmtDateTime(f.reportedAt) : '不明'),
    _escHtml(f.name || '(報告者不明)')
  ]));

  const blacklistRows = payload.blacklist.slice(0, 20).map(b => ([
    _escHtml(b.name || b.email || '(氏名・メール不明)'),
    _escHtml(b.reason || '理由なし'),
    _escHtml(b.expiry === '無期限' ? '無期限' : (b.expiry ? _fmtDateTime(b.expiry).slice(0, 10).replace(/-/g, '/') : 'なし'))
  ]));
  const blacklistNote = payload.blacklist.length > 20
    ? `<div style="font-size:11px;color:#94a3b8;margin:-12px 0 20px;">他 ${payload.blacklist.length - 20} 件（スプレッドシートでご確認ください）</div>`
    : '';

  return `
    ${_statCardsHtml([
      { label: '貸出中', value: payload.loans.length, color: '#1d4ed8' },
      { label: 'うち延滞中', value: payload.overdueLoans.length, color: '#b91c1c' },
      { label: '故障中', value: payload.activeFailures.length, color: '#c2410c' },
      { label: '利用可能', value: payload.availableCount, color: '#15803d' }
    ])}
    ${_sectionHeadingHtml(`貸出中の端末一覧（全${payload.totalDevices}台中 ${payload.loans.length}台）`)}
    ${_listTableHtml(['端末', '利用者', '貸出開始', '状態'], loanRows, '現在貸出中の端末はありません')}
    ${_sectionHeadingHtml(`故障中の端末一覧（${payload.activeFailures.length}件）`)}
    ${_listTableHtml(['端末', '報告日時', '報告者'], failureRows, '現在故障中の端末はありません')}
    ${_sectionHeadingHtml(`ブラックリスト登録者（${payload.blacklist.length}件）`)}
    ${_listTableHtml(['氏名', '理由', '解除予定'], blacklistRows, '現在ブラックリストに登録されている利用者はいません')}
    ${blacklistNote}
  `;
}

function _sendStatusReportEmail(recipients, payload, opts) {
  const dateLabel = _fmtDateTime(payload.generatedAt);
  const isTest = !!(opts && opts.isTest);
  const subject = `【端末貸出システム】${isTest ? '[テスト送信] ' : ''}状況レポート（${dateLabel}）`;

  const bodyHtml = `
    <p style="font-size:13px;color:#475569;line-height:1.7;margin:0 0 18px;">
      現在の貸出・返却状況、故障台数、ブラックリストの登録状況をお知らせします（${_escHtml(dateLabel)} 時点）。
    </p>
    ${_buildStatusReportBodyHtml(payload)}
  `;

  const html = _emailWrapper({
    accentColor: opts && opts.accentColor || COLOR.headerHistory,
    badge: isTest ? 'テスト送信・状況レポート' : '定期状況レポート',
    title: '端末貸出・返却の状況レポート',
    subtitle: dateLabel + ' 時点',
    bodyHtml,
    linkUrl: getSpreadsheetUrl(),
    footerNote: isTest
      ? '※ これは管理者ダッシュボードから送信したテストメールです。実際のレポートも同じ形式で届きます。'
      : '※ このメールは管理者が設定した時刻に自動送信される定期レポートです。本メールへの返信はできません。'
  });

  const plain =
    `端末貸出・返却の状況レポート（${dateLabel} 時点）\n\n` +
    `貸出中: ${payload.loans.length}件（うち延滞中: ${payload.overdueLoans.length}件）\n` +
    `故障中: ${payload.activeFailures.length}件\n` +
    `ブラックリスト登録: ${payload.blacklist.length}件\n` +
    `利用可能な端末: ${payload.availableCount}台\n\n` +
    '詳細: ' + getSpreadsheetUrl();

  return _sendRecipients(recipients, subject, plain, html);
}

// 時間主導型トリガーから、管理者が設定した時刻に呼ばれるエントリーポイント。
function sendTeacherReport() {
  try {
    const settingsResult = getRemoteSettings();
    const settings = (settingsResult && settingsResult.settings) || DEFAULT_SETTINGS;
    if (!settings.teacherReportEnabled) return;

    const recipients = _resolveTeacherReportRecipients(settings);
    if (!recipients) return;

    const payload = _gatherStatusReportPayload();
    _sendStatusReportEmail(recipients, payload, { isTest: false, accentColor: '#0f172a' });
  } catch (e) {
    console.error('[sendTeacherReport] エラー: ' + e.message);
  }
}

/* -------------------- テスト送信（管理者ダッシュボードの「テストメール送信」ボタン） -------------------- */

// type: 'instant'（即時アラートの宛先へ）または 'teacherReport'（先生向けレポートの宛先へ）
// どちらも「架空のダミーデータ」ではなく、実際の現在の状態を使ってその場で送信することで、
// 本当にメールが正しく届くかを確認できるようにしている。
function sendTestEmail(params) {
  const { passcode, type } = params || {};
  const passcodeCheck = verifyPasscodeWithLockout(passcode);
  if (!passcodeCheck.ok) {
    return { success: false, message: passcodeCheck.message };
  }

  // 管理画面の「今すぐテストメールを送信」ボタンは、保存済み設定ではなく
  // 画面に今入力されている内容(未保存の下書き)をそのままテストしたい、
  // という意図で params.settings に現在のフォーム値を積んで送ってくる。
  // これを無視して保存済み設定だけを見てしまうと、「アドレスを入力した
  // 直後、保存ボタンを押す前にテスト送信」した場合に、古い(または未設定の)
  // アドレスへ送られてしまい、テスト結果と実際の動作が食い違う。
  // そのため、保存済み設定をベースに、下書きの値があればそちらで上書きする。
  const settingsResult = getRemoteSettings();
  const savedSettings = (settingsResult && settingsResult.settings) || DEFAULT_SETTINGS;
  const draftSettings = (params && params.settings && typeof params.settings === 'object') ? params.settings : null;
  const settings = draftSettings ? Object.assign({}, savedSettings, draftSettings) : savedSettings;

  try {
    if (type === 'teacherReport') {
      const recipients = _resolveTeacherReportRecipients(settings);
      if (!recipients) {
        return { success: false, message: '送信先メールアドレスが設定されていません。' };
      }
      const payload = _gatherStatusReportPayload();
      const sent = _sendStatusReportEmail(recipients, payload, { isTest: true, accentColor: '#0f172a' });
      if (!sent) return { success: false, message: '送信先メールアドレスの形式を確認してください。' };
      return { success: true, message: 'テストメール（先生向け定期レポート）を送信しました。送信先: ' + recipients };
    }

    if (type === 'overdue') {
      const recipients = _resolveNotifyRecipients(settings);
      if (!recipients) {
        return { success: false, message: '送信先メールアドレスが設定されていません。' };
      }
      const overdueLoans = _findOverdueLoans(settings);
      const sent = _sendOverdueAlertEmail(recipients, overdueLoans, true);
      if (!sent) return { success: false, message: 'テストメール（延滞アラート）を送信できませんでした。送信可能数の上限や宛先を確認してください。' };
      return { success: true, message: 'テストメール（延滞アラート）を送信しました。送信先: ' + recipients + (overdueLoans.length === 0 ? '（現在延滞中の端末はありません）' : '') };
    }

    // type === 'instant'（既定）: 即時アラートの宛先へ、現在の状況スナップショットを送る
    const recipients = _resolveNotifyRecipients(settings);
    if (!recipients) {
      return { success: false, message: '送信先メールアドレスが設定されていません。' };
    }
    const payload = _gatherStatusReportPayload();
    const sent = _sendStatusReportEmail(recipients, payload, { isTest: true, accentColor: '#b91c1c' });
    if (!sent) return { success: false, message: '送信先メールアドレスの形式を確認してください。' };
    return { success: true, message: 'テストメール（即時アラート）を送信しました。送信先: ' + recipients };
  } catch (e) {
    return { success: false, message: 'メール送信に失敗しました: ' + e.message };
  }
}

function normalizeName(name) {
  if (!name) return '';
  let s = String(name).replace(/\s+/g, '');

  const kanaMap = {
    'ｶﾞ': 'ガ', 'ｷﾞ': 'ギ', 'ｸﾞ': 'グ', 'ｹﾞ': 'ゲ', 'ｺﾞ': 'ゴ',
    'ｻﾞ': 'ザ', 'ｼﾞ': 'ジ', 'ｽﾞ': 'ズ', 'ｾﾞ': 'ゼ', 'ｿﾞ': 'ゾ',
    'ﾀﾞ': 'ダ', 'ﾁﾞ': 'ヂ', 'ﾂﾞ': 'ヅ', 'ﾃﾞ': 'デ', 'ﾄﾞ': 'ド',
    'ﾊﾞ': 'バ', 'ﾋﾞ': 'ビ', 'ﾌﾞ': 'ブ', 'ﾍﾞ': 'ベ', 'ﾎﾞ': 'ボ',
    'ﾊﾟ': 'パ', 'ﾋﾟ': 'ピ', 'ﾌﾟ': 'プ', 'ﾍﾟ': 'ペ', 'ﾎﾟ': 'ポ',
    'ｳﾞ': 'ヴ', 'ﾜﾞ': 'ヷ', 'ｦﾞ': 'ヺ',
    'カﾞ': 'ガ', 'キﾞ': 'ギ', 'クﾞ': 'グ', 'ケﾞ': 'ゲ', 'コﾞ': 'ゴ',
    'サﾞ': 'ザ', 'シﾞ': 'ジ', 'スﾞ': 'ズ', 'セﾞ': 'ゼ', 'ソﾞ': 'ゾ',
    'タﾞ': 'ダ', 'チﾞ': 'ヂ', 'ツﾞ': 'ヅ', 'テﾞ': 'デ', 'トﾞ': 'ド',
    'ハﾞ': 'バ', 'ヒﾞ': 'ビ', 'フﾞ': 'ブ', 'ヘﾞ': 'ベ', 'ホﾞ': 'ボ',
    'ハﾟ': 'パ', 'ヒﾟ': 'ピ', 'フﾟ': 'プ', 'ヘﾟ': 'ペ', 'ホﾟ': 'ポ',
    'ｱ': 'ア', 'ｲ': 'イ', 'ｳ': 'ウ', 'ｴ': 'エ', 'ｵ': 'オ',
    'ｶ': 'カ', 'ｷ': 'キ', 'ｸ': 'ク', 'ｹ': 'ケ', 'ｺ': 'コ',
    'ｻ': 'サ', 'ｼ': 'シ', 'ｽ': 'ス', 'ｾ': 'セ', 'ｿ': 'ソ',
    'ﾀ': 'タ', 'ﾁ': 'チ', 'ﾂ': 'ツ', 'ﾃ': 'テ', 'ﾄ': 'ト',
    'ﾅ': 'ナ', 'ﾆ': 'ニ', 'ﾇ': 'ヌ', 'ﾈ': 'ネ', 'ﾉ': 'ノ',
    'ﾊ': 'ハ', 'ﾋ': 'ヒ', 'ﾌ': 'フ', 'ﾍ': 'ヘ', 'ﾎ': 'ホ',
    'ﾏ': 'マ', 'ﾐ': 'ミ', 'ﾑ': 'ム', 'ﾒ': 'メ', 'ﾓ': 'モ',
    'ﾔ': 'ヤ', 'ﾕ': 'ユ', 'ﾖ': 'ヨ',
    'ﾗ': 'ラ', 'ﾘ': 'リ', 'ﾙ': 'ル', 'ﾚ': 'レ', 'ﾛ': 'ロ',
    'ﾜ': 'ワ', 'ｦ': 'ヲ', 'ﾝ': 'ン',
    'ｧ': 'ァ', 'ｨ': 'ィ', 'ｩ': 'ゥ', 'ｪ': 'ェ', 'ｫ': 'ォ',
    'ｯ': 'ッ', 'ｬ': 'ャ', 'ｭ': 'ュ', 'ｮ': 'ョ',
    '｡': '。', '､': '、', 'ｰ': 'ー', '｢': '「', '｣': '」', '･': '・'
  };

  const sortedKeys = Object.keys(kanaMap).sort((a, b) => b.length - a.length);
  for (const key of sortedKeys) {
    s = s.replace(new RegExp(key, 'g'), kanaMap[key]);
  }

  s = s.replace(/[！-～]/g, function (tmp) {
    return String.fromCharCode(tmp.charCodeAt(0) - 0xFEE0);
  });

  return s.trim();
}

function formatValidDob_(yearValue, monthValue, dayValue) {
  const year = Number(yearValue);
  const month = Number(monthValue);
  const day = Number(dayValue);
  if (!Number.isInteger(year) || year < 1 || year > 9999 ||
      !Number.isInteger(month) || month < 1 || month > 12 ||
      !Number.isInteger(day) || day < 1) return '';

  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (day > daysInMonth) return '';

  return String(year).padStart(4, '0') + '-' +
    String(month).padStart(2, '0') + '-' + String(day).padStart(2, '0');
}

function normalizeDob(dob) {
  if (!dob) return '';

  if (dob instanceof Date) {
    if (!Number.isFinite(dob.getTime())) return '';
    return formatValidDob_(dob.getFullYear(), dob.getMonth() + 1, dob.getDate());
  }

  const s = String(dob).trim();
  if (!s) return '';

  // ユーザーが入力するYYYYMMDD形式（例：20130509）を最初に処理する。
  // UIでこの形式を案内しているため、最優先で検出する。
  const m0 = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m0) return formatValidDob_(m0[1], m0[2], m0[3]);

  const m1 = s.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})(?:$|[Tt]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:?\d{2})?)$/);
  if (m1) return formatValidDob_(m1[1], m1[2], m1[3]);

  const monthMap = {
    Jan:'01',Feb:'02',Mar:'03',Apr:'04',May:'05',Jun:'06',
    Jul:'07',Aug:'08',Sep:'09',Oct:'10',Nov:'11',Dec:'12'
  };
  const m2 = s.match(/^(?:[A-Za-z]{3}\s+)?([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{4})(?:\s+\d{2}:\d{2}:\d{2}(?:\s+GMT[+-]\d{4}(?:\s+\([^)]*\))?)?)?$/);
  if (m2) {
    const mo = monthMap[m2[1]];
    if (!mo) return '';
    return formatValidDob_(m2[3], mo, m2[2]);
  }

  return '';
}

function getBlacklist() {
  const sh = getSheet(SHEET_BLACKLIST);
  const lastRow = sh.getLastRow();
  if (lastRow <= 1) return { success: true, blacklist: [] };

  const now = new Date();
  const range = sh.getRange(2, 5, lastRow - 1, 1);
  const expiryValues = range.getValues();
  const toDelete = [];
  
  for (let i = expiryValues.length - 1; i >= 0; i--) {
    const expiry = expiryValues[i][0];
    if (expiry && expiry instanceof Date && expiry < now) {
      toDelete.push(i + 2);
    }
  }
  
  if (toDelete.length > 0) {
    toDelete.sort((a, b) => b - a);
    for (const row of toDelete) {
      sh.deleteRow(row);
    }
    _refreshBlacklistRowStyles(sh);
  }

  const rows = sh.getDataRange().getValues();
  if (rows.length <= 1) return { success: true, blacklist: [] };

  const blacklist = rows.slice(1).map(r => ({
    email: normalizeEmail(r[0]),
    name: String(r[1]),
    reason: String(r[2]),
    createdAt: r[3] ? new Date(r[3]).toISOString() : '',
    expiry: r[4] ? (r[4] === 'PERMANENT' ? '無期限' : new Date(r[4]).toISOString()) : 'なし',
    violations: r[5] || 0
  }));

  return { success: true, blacklist };
}

function addBlacklist(params) {
  const { passcode, email, name, reason, expiry, penaltyCount } = params;
  const passcodeCheck = verifyPasscodeWithLockout(passcode);
  if (!passcodeCheck.ok) {
    return { success: false, message: passcodeCheck.message };
  }
  if (!email && !name) {
    return { success: false, message: 'メールアドレスまたは名前が必要です' };
  }

  const sh = getSheet(SHEET_BLACKLIST);
  const createdAt = new Date();
  sh.appendRow([
    email ? "'" + email : "", 
    name || '', 
    reason || '理由なし', 
    createdAt,
    expiry || '',
    penaltyCount || 0
  ]);
  _refreshBlacklistRowStyles(sh);

  try {
    const settingsResult = getRemoteSettings();
    const settings = (settingsResult && settingsResult.settings) || DEFAULT_SETTINGS;
    if (settings.notifyEmailEnabled && settings.notifyOnBlacklist !== false) {
      const recipients = _resolveNotifyRecipients(settings);
      if (recipients) {
        _sendBlacklistAddedEmail(recipients, {
          email: normalizeEmail(email || ''),
          name: name || '',
          reason: reason || '理由なし',
          createdAt: createdAt,
          expiry: expiry || ''
        });
      }
    }
  } catch (e) {
    console.error('[addBlacklist] 即時通知メールの送信に失敗しました: ' + e.message);
  }

  return { success: true, message: 'ブラックリストに追加しました' };
}

function removeBlacklist(params) {
  const { passcode, email, name } = params;
  const passcodeCheck = verifyPasscodeWithLockout(passcode);
  if (!passcodeCheck.ok) {
    return { success: false, message: passcodeCheck.message };
  }
  const sh = getSheet(SHEET_BLACKLIST);
  const rows = sh.getDataRange().getValues();
  const nName = normalizeName(name);
  let matched = false;
  
  for (let i = rows.length - 1; i >= 1; i--) {
    const bEmail = normalizeEmail(rows[i][0]);
    const bName = normalizeName(rows[i][1]);
    
    let match = false;
    if (email && bEmail === normalizeEmail(email)) match = true;
    if (!match && !email && !bEmail && nName && bName === nName) match = true;

    if (match) {
      sh.deleteRow(i + 1);
      matched = true;
    }
  }
  _refreshBlacklistRowStyles(sh);
  if (!matched) {
    return { success: false, message: 'ブラックリストに該当するユーザーが見つかりません' };
  }
  return { success: true, message: 'ブラックリストから削除しました' };
}

function getFailures() {
  const sh = getSheet(SHEET_FAILURES);
  const rows = sh.getDataRange().getValues();
  if (rows.length <= 1) return { success: true, failures: [] };

  const failures = rows.slice(1)
    .filter(r => r[0])
    .reverse() // 新しい順
    .map(r => ({
      deviceId:     String(r[0]),
      reportedAt:   r[1] ? new Date(r[1]).toISOString() : '',
      name:         r[2],
      email:        normalizeEmail(r[3]),
      resolvedAt:   r[4] ? new Date(r[4]).toISOString() : '',
      status:       r[5],
      loanId:       r[6]
    }));

  return { success: true, failures };
}

function reportFailure(params) {
  const { deviceId, name, email, loanId } = params;
  const sh = getSheet(SHEET_FAILURES);
  
  const rows = sh.getDataRange().getValues();
  for (let i = 1; i < rows.length; i++) {
    if (rows[i][0] === deviceId && rows[i][5] === '故障中') {
      return { success: true, message: '既に故障報告済みです' };
    }
  }

  const reportedAt = new Date();
  sh.appendRow([
    deviceId,
    reportedAt,
    name || '',
    email ? "'" + email : "",
    '',
    '故障中',
    loanId || ''
  ]);
  
  _refreshFailuresRowStyles(sh);

  try {
    const settingsResult = getRemoteSettings();
    const settings = (settingsResult && settingsResult.settings) || DEFAULT_SETTINGS;
    if (settings.notifyEmailEnabled && settings.notifyOnFailure !== false) {
      const recipients = _resolveNotifyRecipients(settings);
      if (recipients) {
        _sendFailureReportedEmail(recipients, {
          deviceId: deviceId,
          name: name || '',
          email: normalizeEmail(email || ''),
          reportedAt: reportedAt
        });
      }
    }
  } catch (e) {
    console.error('[reportFailure] 即時通知メールの送信に失敗しました: ' + e.message);
  }

  return { success: true, message: '故障を記録しました' };
}

function addFailure(params) {
  const { deviceId } = params;
  if (!deviceId) return { success: false, message: '端末番号が必要です' };
  if (!ALL_DEVICES.includes(deviceId)) return { success: false, message: '端末番号が不正です' };

  const loansResult = getLoans();
  const loans = loansResult.loans || [];
  const activeLoan = loans.find(l => l.deviceId === deviceId);

  if (activeLoan) {
    return returnComplete({
      loanId: activeLoan.id,
      isDamaged: true
    });
  } else {
    return reportFailure({ deviceId });
  }
}

function resolveFailure(params) {
  const { deviceId } = params;
  if (!deviceId) return { success: false, message: '端末番号が必要です' };
  if (!ALL_DEVICES.includes(deviceId)) return { success: false, message: '端末番号が不正です' };

  const sh = getSheet(SHEET_FAILURES);
  const rows = sh.getDataRange().getValues();
  let found = false;

  for (let i = 1; i < rows.length; i++) {
    if (rows[i][0] === deviceId && rows[i][5] === '故障中') {
      const row = i + 1;
      sh.getRange(row, 5).setValue(new Date());
      sh.getRange(row, 6).setValue('修理済み');
      found = true;
    }
  }

  if (found) {
    _refreshFailuresRowStyles(sh);
    return { success: true, message: '故障状態を解除しました' };
  } else {
    return { success: false, message: '故障中の記録が見つかりません' };
  }
}

function setup() {
  const spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  if (spreadsheet) spreadsheet.setSpreadsheetTimeZone('Asia/Tokyo');
  const histSh   = getSheet(SHEET_HISTORY);
  const activeSh = getSheet(SHEET_ACTIVE);
  const blackSh  = getSheet(SHEET_BLACKLIST);
  const userSh   = getSheet(SHEET_USERS);
  const failSh   = getSheet(SHEET_FAILURES);
  applySheetFormat(histSh, SHEET_HISTORY);
  applySheetFormat(activeSh, SHEET_ACTIVE);
  applySheetFormat(blackSh, SHEET_BLACKLIST);
  applySheetFormat(userSh, SHEET_USERS);
  applySheetFormat(failSh, SHEET_FAILURES);
}

// ============================================================
// リモート設定（承認制の「郵便受け」）
// ------------------------------------------------------------
// 先生がスプレッドシートの「リモート設定入力」シートに変更したい値を書き、
// メニュー「リモート設定 > 変更を教室PCへ依頼する」を実行すると、署名付きの
// 依頼が「リモート設定依頼」シートに積まれる。教室PC(server.js)は外向きの
// HTTPS(remoteSettingsSync)で定期的にそれを取りに行き、「承認待ち」として
// 保管する。運用設定へ反映されるのは、教室PCの管理画面で管理者が項目ごとに
// 承認した場合だけ。却下・無視すれば教室PCの設定はそのままで変わらない。
//
// 安全の仕組み:
// - 依頼の登録はスプレッドシートの編集者がメニューから行う操作のみ。WebアプリURLから
//   依頼を作る入口は無い。取得(remoteSettingsSync)もSYNC_TOKENで認証される。
// - 依頼にはSYNC_TOKENを鍵にしたHMAC署名を付け、教室PC側で検証する
//   (シートのJSONを手で書き換えると署名が合わず破棄される)。
// - リモートで変えられるのは RS_SCHEMA の項目だけ。local-db/remote_settings.js の
//   REMOTE_SCHEMA と必ず同じ内容にすること(テストで一致を検証している)。
// - 依頼は既定7日で期限切れになる。
// ============================================================
const SHEET_RS_INPUT = 'リモート設定入力';
const SHEET_RS_REQUESTS = 'リモート設定依頼';
const RS_VALID_DAYS = 7;
const RS_MAX_OUTSTANDING = 5;
const RS_MAX_KEYS = 40;
const RS_REQ_COLS = 12; // A..L
// 依頼シートの列番号(1始まり)
const RS_COL = { id: 1, created: 2, by: 3, note: 4, summary: 5, stateLabel: 6, decidedAt: 7, decidedBy: 8, result: 9, expires: 10, json: 11, state: 12 };

function _rsFitColumns(sh, totalCols) {
  _fitSheetColumns(sh, totalCols);
}
const RS_STATE_LABELS = {
  sent: '送信待ち（教室PCがまだ取得していません）',
  received: '承認待ち（教室PCに届いています）',
  applied: '承認・適用済み',
  partial: '一部のみ適用',
  rejected: '却下（教室PCの設定は変更なし）',
  expired: '期限切れ',
  invalid: '教室PCで検証に失敗',
  cancel_requested: '取り消し依頼中',
  cancelled: '取り消し済み'
};
const RS_OPEN_STATES = ['sent', 'received', 'cancel_requested'];

const RS_SCHEMA = {
  maintenanceMode:           { label: 'メンテナンスモード', group: '貸出の制御', type: 'bool' },
  lendingSuspended:          { label: '貸出の一時休止', group: '貸出の制御', type: 'bool' },
  lendingSuspendedUntil:     { label: '貸出休止の終了日', group: '貸出の制御', type: 'date' },
  overdueGlobalSuspensionEnabled: { label: '延滞時の全体自動停止', group: '貸出の制御', type: 'bool', autoApplyAllowed: false },
  overdueGlobalSuspensionDays: { label: '延滞時の全体停止期間', group: '貸出の制御', type: 'int', min: 1, max: 365, unit: '日', autoApplyAllowed: false },
  returnDeadlineHour:        { label: '返却期限（時）', group: '返却期限', type: 'int', min: 0, max: 23, unit: '時' },
  returnDeadlineMinute:      { label: '返却期限（分）', group: '返却期限', type: 'int', min: 0, max: 59, unit: '分' },
  gracePeriodMinutes:        { label: '猶予時間', group: '返却期限', type: 'int', min: 0, max: 60, unit: '分' },
  blThreshold:               { label: '延滞制限のしきい値', group: '延滞・制限', type: 'int', min: 1, max: 10, unit: '回' },
  blDuration:                { label: '制限期間', group: '延滞・制限', type: 'int', min: 1, max: 12, unit: 'か月' },
  blReoffense:               { label: '再犯時の扱い', group: '延滞・制限', type: 'enum',
                               options: [{ value: 'double', label: '期間を2倍にする' }, { value: 'permanent', label: '無期限にする' }] },
  returnVerify:              { label: '返却時の本人確認', group: '貸出・返却', type: 'bool' },
  returnVerifyMethod:        { label: '返却時の本人確認方式', group: '貸出・返却', type: 'enum',
                               options: [{ value: 'dob', label: '生年月日' }, { value: 'student_email', label: '学年・学級・出席番号＋メールアドレス' }] },
  checkoutFields:            { label: '貸出時の入力項目', group: '貸出・返却', type: 'enum',
                               options: [{ value: 'all', label: '全項目' }, { value: 'name', label: '名前のみ' }, { value: 'email_dob', label: 'メールアドレス' }, { value: 'email_dob_manual', label: 'メールアドレス直接入力' }] },
  classOptions:              { label: '学級の選択肢', group: '貸出・返却', type: 'stringList', maxItems: 20, autoApplyAllowed: false },
  emailPatterns:             { label: '生徒メールアドレス形式', group: '貸出・返却', type: 'patternList', maxItems: 20, autoApplyAllowed: false },
  logoutCameraCheckEnabled:  { label: '返却時のログアウト確認（カメラ自動）', group: '貸出・返却', type: 'bool' },
  deviceRestMinutes:         { label: '端末の充電待ち時間', group: '貸出・返却', type: 'int', min: 0, max: 240, unit: '分' },
  idleTimeoutEnabled:        { label: '無操作タイムアウト', group: '貸出・返却', type: 'bool' },
  idleTimeoutMinutes:        { label: '無操作タイムアウト時間', group: '貸出・返却', type: 'int', min: 1, max: 60, unit: '分' },
  recordingRetentionEnabled: { label: '録画の自動削除', group: '録画', type: 'bool' },
  recordingRetentionDays:    { label: '録画の保存日数', group: '録画', type: 'int', min: 1, max: 365, unit: '日' },
  notifyEmailEnabled:        { label: '即時アラートメール', group: '通知', type: 'bool' },
  notifyEmailAddress:        { label: '即時アラートの宛先', group: '通知', type: 'emailList', maxItems: 10, autoApplyAllowed: false },
  notifyOnOverdue:           { label: '延滞発生時に通知', group: '通知', type: 'bool' },
  notifyOnFailure:           { label: '故障報告時に通知', group: '通知', type: 'bool' },
  notifyOnBlacklist:         { label: 'ブラックリスト登録時に通知', group: '通知', type: 'bool' },
  teacherReportEnabled:      { label: '先生向け定期レポート', group: '通知', type: 'bool' },
  teacherReportAddress:      { label: '定期レポートの宛先', group: '通知', type: 'emailList', maxItems: 10, autoApplyAllowed: false },
  teacherReportTimes:        { label: '定期レポートの送信時刻', group: '通知', type: 'timeList', maxItems: 6 },
  notifyUserOnCheckout:      { label: '貸出完了メール（生徒宛）', group: '通知', type: 'bool' },
  notifyUserOnReturn:        { label: '返却完了メール（生徒宛）', group: '通知', type: 'bool' },
  boardSlideIntervalSec:     { label: 'ボードの表示時間', group: 'ボード', type: 'int', min: 3, max: 60, unit: '秒' },
  boardShowBlacklist:        { label: 'ボードに制限中の利用者を表示', group: 'ボード', type: 'bool' },
  doorUnlockDurations:       { label: '扉ごとの解錠時間', group: '端末・セキュリティ', type: 'intList', count: 12, min: 100, max: 15000, unit: 'ms', autoApplyAllowed: false },
  enableDebugLogs:           { label: 'デバッグログ', group: 'その他', type: 'bool' }
};

const RS_TRUE_WORDS = ['true', '1', 'on', 'yes', 'はい', 'オン', '有効', '☑', '✓'];
const RS_FALSE_WORDS = ['false', '0', 'off', 'no', 'いいえ', 'オフ', '無効', '☐'];

// local-db/remote_settings.js の normalizeValue と同じ規則。
function _rsNormalize(def, raw) {
  if (!def) return { ok: false, error: '許可されていない項目です' };
  if (def.type === 'bool') {
    if (typeof raw === 'boolean') return { ok: true, value: raw };
    const word = String(raw == null ? '' : raw).trim().toLowerCase();
    if (RS_TRUE_WORDS.indexOf(word) >= 0) return { ok: true, value: true };
    if (RS_FALSE_WORDS.indexOf(word) >= 0) return { ok: true, value: false };
    return { ok: false, error: 'オン/オフ（TRUE/FALSE）で指定してください' };
  }
  if (def.type === 'int') {
    if (typeof raw === 'boolean' || raw === '' || raw == null) return { ok: false, error: '数値で指定してください' };
    const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
    if (!isFinite(n) || Math.floor(n) !== n) return { ok: false, error: '整数で指定してください' };
    if (n < def.min || n > def.max) return { ok: false, error: def.min + '〜' + def.max + 'の範囲で指定してください' };
    return { ok: true, value: n };
  }
  if (def.type === 'date') {
    const value = String(raw == null ? '' : raw).trim();
    if (!value || value.toLowerCase() === 'unlimited') return { ok: true, value: 'unlimited' };
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (!match) return { ok: false, error: '日付を YYYY-MM-DD 形式で指定してください' };
    const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
      return { ok: false, error: '実在する日付を指定してください' };
    }
    return { ok: true, value: value };
  }
  if (def.type === 'enum') {
    const s = String(raw == null ? '' : raw).trim();
    const hit = def.options.filter(function (o) { return o.value === s || o.label === s; })[0];
    if (!hit) return { ok: false, error: '次のいずれかで指定してください: ' + def.options.map(function (o) { return o.value; }).join(' / ') };
    return { ok: true, value: hit.value };
  }
  if (def.type === 'timeList') {
    const parts = String(raw == null ? '' : raw).split(/[,、\s]+/).map(function (x) { return x.trim(); }).filter(Boolean);
    if (parts.length === 0) return { ok: false, error: '時刻を1つ以上指定してください（例: 08:30,16:30）' };
    if (parts.length > def.maxItems) return { ok: false, error: '時刻は' + def.maxItems + '個までです' };
    const out = [];
    for (let i = 0; i < parts.length; i++) {
      const m = /^(\d{1,2}):(\d{2})$/.exec(parts[i]);
      if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return { ok: false, error: '時刻の形式が不正です: ' + parts[i] + '（HH:MM）' };
      const hhmm = ('0' + m[1]).slice(-2) + ':' + m[2];
      if (out.indexOf(hhmm) < 0) out.push(hhmm);
    }
    return { ok: true, value: out.sort().join(',') };
  }
  if (def.type === 'emailList') {
    const value = String(raw == null ? '' : raw).trim();
    if (value.toUpperCase() === 'CLEAR') return { ok: true, value: '' };
    if (!value) return { ok: false, error: 'メールアドレスを入力するか、空にする場合は CLEAR と入力してください' };
    const emails = value.split(',').map(function (email) { return email.trim(); });
    const validEmail = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;
    if (emails.length > def.maxItems || emails.some(function (email) { return !validEmail.test(email); })) {
      return { ok: false, error: '有効なメールアドレスをカンマ区切りで指定してください（最大' + def.maxItems + '件）' };
    }
    return { ok: true, value: emails.join(',') };
  }
  if (def.type === 'stringList') {
    const values = Array.isArray(raw)
      ? raw.map(function (value) { return String(value).trim(); }).filter(Boolean)
      : String(raw == null ? '' : raw).split(/[,、\n]+/).map(function (value) { return value.trim(); }).filter(Boolean);
    const seen = Object.create(null);
    const duplicate = values.some(function (value) {
      const normalized = value.toLocaleLowerCase();
      if (seen[normalized]) return true;
      seen[normalized] = true;
      return false;
    });
    if (values.length < 1 || values.length > def.maxItems ||
        values.some(function (value) { return value.length > 12; }) || duplicate) {
      return { ok: false, error: '重複のない1〜' + def.maxItems + '件の学級名（各12文字以内）を指定してください' };
    }
    return { ok: true, value: values.join(',') };
  }
  if (def.type === 'intList') {
    const values = Array.isArray(raw) ? raw : typeof raw === 'string'
      ? raw.split(/[,、\s]+/).filter(Boolean).map(Number) : null;
    if (!values || values.length !== def.count ||
        values.some(function (value) { return typeof value !== 'number' || Math.floor(value) !== value || value < def.min || value > def.max; })) {
      return { ok: false, error: def.count + '個の整数（' + def.min + '〜' + def.max + def.unit + '）で指定してください' };
    }
    return { ok: true, value: values.slice() };
  }
  if (def.type === 'patternList') {
    let source = raw;
    if (typeof source === 'string') {
      try { source = JSON.parse(source); } catch (_) { source = null; }
    }
    if (!Array.isArray(source) || source.length < 1 || source.length > def.maxItems) {
      return { ok: false, error: 'メール形式を1〜' + def.maxItems + '件で指定してください' };
    }
    const labels = Object.create(null);
    const patterns = [];
    for (let i = 0; i < source.length; i++) {
      const pattern = source[i];
      if (!pattern || typeof pattern !== 'object' || Array.isArray(pattern) ||
          typeof pattern.label !== 'string' || !pattern.label.trim() || pattern.label.length > 40 ||
          typeof pattern.template !== 'string' || pattern.template.length > 254 ||
          (pattern.template.match(/\{\{input\}\}/g) || []).length !== 1 ||
          !Number.isInteger(Number(pattern.length)) || Number(pattern.length) < 1 || Number(pattern.length) > 10 ||
          ['digits', 'text'].indexOf(pattern.inputType) < 0 ||
          !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(pattern.template.replace('{{input}}', '1234'))) {
        return { ok: false, error: '表示名・メール形式・桁数または入力種別が不正です' };
      }
      const label = pattern.label.trim();
      if (labels[label]) return { ok: false, error: 'メール形式の表示名は重複できません' };
      labels[label] = true;
      patterns.push({ label: label, template: pattern.template, length: Number(pattern.length), inputType: pattern.inputType });
    }
    return { ok: true, value: patterns };
  }
  return { ok: false, error: '未対応の型です' };
}

// 画面表示用。設定値(wire値)を人が読む形に直す。
function _rsDisplay(def, wire) {
  if (wire === undefined || wire === null || wire === '') return '（未設定）';
  if (def.type === 'bool') return wire ? 'オン' : 'オフ';
  if (def.type === 'date' && wire === 'unlimited') return '無期限';
  if (def.type === 'date' && _rsValidDateOnly(wire)) {
    return Number(wire.slice(0, 4)) + '年' + Number(wire.slice(5, 7)) + '月' + Number(wire.slice(8, 10)) + '日まで';
  }
  if (def.type === 'enum') {
    const hit = def.options.filter(function (o) { return o.value === wire; })[0];
    return hit ? hit.label : String(wire);
  }
  if (def.type === 'int') return String(wire) + (def.unit || '');
  if (def.type === 'intList' || def.type === 'patternList') return JSON.stringify(wire);
  return String(wire);
}

// 現在値(ローカルから同期された設定)を wire値に直す
function _rsWireFromSetting(def, stored) {
  if (def.type === 'timeList') return Array.isArray(stored) ? stored.join(',') : String(stored == null ? '' : stored);
  if (def.type === 'stringList') return Array.isArray(stored) ? stored.join(',') : String(stored == null ? '' : stored);
  if (def.type === 'date' && !stored) return 'unlimited';
  return stored;
}

function _rsSameWireValue(a, b) {
  if ((a && typeof a === 'object') || (b && typeof b === 'object')) return JSON.stringify(a) === JSON.stringify(b);
  return a === b;
}

function _rsCanonicalValue(value) {
  return value && typeof value === 'object' ? JSON.stringify(value) : String(value);
}

// local-db/remote_settings.js の canonicalMessage と完全に同じ文字列を作る。
function _rsCanonicalMessage(r) {
  const changes = r.changes || {};
  const lines = Object.keys(changes).sort().map(function (k) {
    return k + '=' + (typeof changes[k]) + ':' + _rsCanonicalValue(changes[k]);
  });
  return ['rs1', r.id, r.createdAt, r.expiresAt, r.createdBy || ''].concat(lines).join('\n');
}

function _rsSign(token, r) {
  const bytes = Utilities.computeHmacSha256Signature(
    _rsCanonicalMessage(r),
    String(token).trim(),
    Utilities.Charset.UTF_8
  );
  return bytes.map(function (b) { return ('0' + ((b < 0 ? b + 256 : b) & 0xff).toString(16)).slice(-2); }).join('');
}

// 入力シートの行 [[key, group, label, current, newValue, hint], ...] から
// 依頼する変更を取り出す。currentSettings はローカルから同期済みの運用設定。
// 戻り値: { changes, errors, unchanged }
function _rsCollectChanges(rows, currentSettings) {
  const changes = {};
  const errors = [];
  const unchanged = [];
  (rows || []).forEach(function (row) {
    const key = String(row[0] || '').trim();
    const raw = row[4];
    if (raw === '' || raw === null || raw === undefined) return; // 入力なし = 変更しない
    const def = RS_SCHEMA[key];
    if (!def) { errors.push(key + ': 許可されていない項目です'); return; }
    const n = _rsNormalize(def, raw);
    if (!n.ok) { errors.push(def.label + ': ' + n.error); return; }
    const cur = currentSettings ? _rsWireFromSetting(def, currentSettings[key]) : undefined;
    if (_rsSameWireValue(cur, n.value)) { unchanged.push(def.label); return; }
    changes[key] = n.value;
  });
  return { changes: changes, errors: errors, unchanged: unchanged };
}

function _rsFmt(iso) {
  const t = Date.parse(iso);
  if (!isFinite(t)) return String(iso || '');
  return Utilities.formatDate(new Date(t), 'Asia/Tokyo', 'yyyy/MM/dd HH:mm');
}

function _rsSummary(changes, currentSettings) {
  return Object.keys(changes).map(function (k) {
    const def = RS_SCHEMA[k];
    const cur = currentSettings ? _rsWireFromSetting(def, currentSettings[k]) : undefined;
    return def.label + ': ' + _rsDisplay(def, cur) + ' → ' + _rsDisplay(def, changes[k]);
  }).join('\n');
}

// ---- シート ----
function _rsRequestSheet() {
  const ss = getSpreadsheet();
  let sh = ss.getSheetByName(SHEET_RS_REQUESTS);
  if (sh) return sh;
  sh = ss.insertSheet(SHEET_RS_REQUESTS);
  sh.appendRow(['依頼ID', '依頼日時', '依頼者', 'メモ', '変更内容', '状態', '決定日時', '決定者', '結果', '有効期限', '依頼データ（編集禁止）', '状態コード']);
  _formatRemoteSettingsRequestSheet(sh);
  return sh;
}

function _formatRemoteSettingsRequestSheet(sh) {
  sh.setFrozenRows(1);
  sh.getRange(2, 1, Math.max(sh.getMaxRows() - 1, 1), RS_REQ_COLS).setNumberFormat('@');
  sh.hideColumns(RS_COL.json, 2);
  _applyStandardSheetStyle(sh, RS_REQ_COLS, [240, 170, 170, 320, 480, 300, 170, 190, 480, 170, 240, 130], 10);
  const states = sh.getLastRow() > 1
    ? sh.getRange(2, RS_COL.state, sh.getLastRow() - 1, 1).getValues()
    : [];
  states.forEach((row, index) => _styleRemoteRequestState(sh, index + 2, row[0]));
}

function _styleRemoteRequestState(sh, row, state) {
  const styles = {
    sent: ['#dbeafe', '#1e40af'],
    received: ['#fef3c7', '#92400e'],
    applied: ['#dcfce7', '#166534'],
    partial: ['#ffedd5', '#9a3412'],
    rejected: ['#fee2e2', '#991b1b'],
    expired: ['#f1f5f9', '#475569'],
    invalid: ['#fee2e2', '#991b1b'],
    cancel_requested: ['#fef3c7', '#92400e'],
    cancelled: ['#f1f5f9', '#475569']
  };
  const style = styles[state];
  if (!style) return;
  sh.getRange(row, RS_COL.stateLabel)
    .setBackground(style[0])
    .setFontColor(style[1])
    .setFontWeight('bold');
}

function _rsReadRequests(sh) {
  const last = sh.getLastRow();
  if (last < 2) return [];
  const start = Math.max(2, last - 299); // 直近300件まで
  const values = sh.getRange(start, 1, last - start + 1, RS_REQ_COLS).getValues();
  return values.map(function (v, i) { return { row: start + i, v: v }; })
    .filter(function (r) { return String(r.v[RS_COL.id - 1] || '').trim() !== ''; });
}

function _rsCompactRequestRows(sh) {
  const last = sh.getLastRow();
  if (last < 2) return;
  const ids = sh.getRange(2, RS_COL.id, last - 1, 1).getValues();
  if (ids.every(function (row) { return String(row[0] || '').trim() !== ''; })) return;
  const values = sh.getRange(2, 1, last - 1, RS_REQ_COLS).getValues();
  // 依頼IDが消された行は、非表示列に残ったJSONや状態も含めて削除扱いにする。
  const requests = values.filter(function (row) {
    return String(row[RS_COL.id - 1] || '').trim() !== '';
  });
  if (requests.length > 0) sh.getRange(2, 1, requests.length, RS_REQ_COLS).setValues(requests);
  const clearStart = 2 + requests.length;
  const clearCount = values.length - requests.length;
  if (clearCount > 0) sh.getRange(clearStart, 1, clearCount, RS_REQ_COLS).clearContent();
}

function _rsSetState(sh, row, state, info) {
  info = info || {};
  const autoDone = state === 'applied' && String(info.decidedBy || '').indexOf('自動適用') === 0;
  sh.getRange(row, RS_COL.stateLabel).setValue(autoDone ? '自動適用済み（承認不要の項目）' : (RS_STATE_LABELS[state] || state));
  sh.getRange(row, RS_COL.state).setValue(state);
  _styleRemoteRequestState(sh, row, state);
  if (info.decidedAt !== undefined) sh.getRange(row, RS_COL.decidedAt).setValue(info.decidedAt ? _rsFmt(info.decidedAt) : '');
  if (info.decidedBy !== undefined) sh.getRange(row, RS_COL.decidedBy).setValue(info.decidedBy || '');
  if (info.result !== undefined) sh.getRange(row, RS_COL.result).setValue(info.result || '');
  _rsFitColumns(sh, RS_REQ_COLS);
}

function _rsCurrentSettings(remoteSettings) {
  const r = remoteSettings || getRemoteSettings();
  const settings = (r && r.success && r.settings) ? Object.assign({}, r.settings) : {};
  if (settings.lendingSuspended && _rsValidDateOnly(settings.lendingSuspendedUntil) &&
      settings.lendingSuspendedUntil < Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd')) {
    settings.lendingSuspended = false;
  }
  return settings;
}

// 入力シートを（なければ作成して）整え、現在値を最新にする。
function refreshRemoteSettingsInputSheet() {
  const ss = getSpreadsheet();
  let sh = ss.getSheetByName(SHEET_RS_INPUT);
  const fresh = !sh;
  if (!sh) sh = ss.insertSheet(SHEET_RS_INPUT);
  const current = _rsCurrentSettings();
  const keys = Object.keys(RS_SCHEMA);
  const header = ['項目キー', '分類', '項目名', '現在値（教室PCから同期）', '新しい値（変えたい項目だけ入力）', '入力できる値'];
  const rows = keys.map(function (k) {
    const def = RS_SCHEMA[k];
    let hint = '';
    if (def.type === 'bool') hint = 'TRUE（オン） / FALSE（オフ）';
    else if (def.type === 'int') hint = def.min + '〜' + def.max + (def.unit ? '（' + def.unit + '）' : '');
    else if (def.type === 'date') hint = 'YYYY-MM-DD（指定日まで）または unlimited（無期限）';
    else if (def.type === 'enum') hint = def.options.map(function (o) { return o.value + '＝' + o.label; }).join(' / ');
    else if (def.type === 'timeList') hint = '24時間表記をカンマ区切り（例: 08:30,16:30）最大' + def.maxItems + '個';
    else if (def.type === 'stringList') hint = 'カンマ区切り（重複なし、1〜' + def.maxItems + '件、各12文字以内）';
    return [k, def.group, def.label, _rsDisplay(def, _rsWireFromSetting(def, current[k])), '', hint];
  });
  // 既に入力済みの「新しい値」は更新で消さない
  const prev = {};
  if (!fresh && sh.getLastRow() >= 2) {
    sh.getRange(2, 1, sh.getLastRow() - 1, 5).getValues().forEach(function (r) { prev[String(r[0])] = r[4]; });
  }
  rows.forEach(function (r) { if (prev[r[0]] !== undefined && prev[r[0]] !== '') r[4] = prev[r[0]]; });

  sh.clear();
  sh.getRange(1, 1, 1, header.length).setValues([header]);
  sh.getRange(2, 1, rows.length, header.length).setValues(rows);
  sh.getRange(2, 5, rows.length, 1).setNumberFormat('@');
  keys.forEach(function (k, i) {
    const def = RS_SCHEMA[k];
    const cell = sh.getRange(i + 2, 5);
    if (def.type === 'bool') {
      cell.setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(['TRUE', 'FALSE'], true).setAllowInvalid(false).build());
    } else if (def.type === 'enum') {
      cell.setDataValidation(SpreadsheetApp.newDataValidation()
        .requireValueInList(def.options.map(function (o) { return o.value; }), true).setAllowInvalid(false).build());
    }
  });
  _formatRemoteSettingsInputSheet(sh);
  try { SpreadsheetApp.getActive().toast('入力シートを更新しました。変えたい項目の「新しい値」だけ入力してください。', 'リモート設定', 6); } catch (e) { }
}

function _formatRemoteSettingsInputSheet(sh) {
  const totalCols = 6;
  const lastRow = sh.getLastRow();
  const rowCount = Math.max(lastRow - 1, 0);
  _applyStandardSheetStyle(sh, totalCols, [190, 140, 260, 320, 360, 420]);
  if (rowCount > 0) {
    sh.getRange(2, 1, rowCount, 4).setBackground('#f1f5f9');
    sh.getRange(2, 5, rowCount, 1)
      .setBackground('#fef3c7')
      .setFontColor('#78350f')
      .setFontWeight('bold');
    sh.getRange(2, 6, rowCount, 1).setFontColor('#475569');
  }
  sh.setTabColor(COLOR.headerHistory);
}

function onOpen() {
  try {
    SpreadsheetApp.getUi().createMenu('リモート設定')
      .addItem('入力シートを準備・現在値を更新', 'refreshRemoteSettingsInputSheet')
      .addItem('変更を教室PCへ依頼する', 'submitRemoteSettingsRequest')
      .addItem('未処理の依頼を取り消す', 'cancelRemoteSettingsRequests')
      .addSeparator()
      .addItem('USB用の操作キーを発行', 'issueRemoteOperatorKeyFromMenu')
      .addItem('操作キーを失効', 'revokeRemoteOperatorKeyFromMenu')
      .addItem('すべての操作キーを削除', 'clearAllRemoteOperatorKeysFromMenu')
      .addToUi();
  } catch (e) { /* UIが使えない実行環境では何もしない */ }
}

// 依頼を作ってシートに積む(UI非依存の中核)。署名・検証を含む。
// 戻り値: { success, id?, message }
function _rsCreateRequest(changes, note, createdBy, token, nowMs) {
  const keys = Object.keys(changes || {});
  if (keys.length === 0) return { success: false, message: '変更する項目がありません' };
  if (keys.length > RS_MAX_KEYS) return { success: false, message: '一度に依頼できる項目は' + RS_MAX_KEYS + '個までです' };
  if (!token) return { success: false, message: 'GASがまだ教室PCとペアリングされていません。resetSyncPairing() を実行してください。' };
  const sh = _rsRequestSheet();
  _rsCompactRequestRows(sh);
  const open = _rsReadRequests(sh).filter(function (r) { return RS_OPEN_STATES.indexOf(String(r.v[RS_COL.state - 1])) >= 0; });
  if (open.length >= RS_MAX_OUTSTANDING) {
    return { success: false, message: '未処理の依頼が' + open.length + '件あります。教室PCで処理されるか、取り消してから新しい依頼を作成してください。' };
  }
  const now = new Date(nowMs || Date.now());
  const req = {
    id: 'RS-' + Utilities.formatDate(now, 'Asia/Tokyo', 'yyyyMMddHHmmss') + '-' + Utilities.getUuid().replace(/-/g, '').slice(0, 6),
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + RS_VALID_DAYS * 24 * 3600 * 1000).toISOString(),
    createdBy: createdBy || '',
    note: String(note || '').slice(0, 500),
    changes: changes
  };
  req.signature = _rsSign(token, req);
  const current = _rsCurrentSettings();
  const row = [req.id, _rsFmt(req.createdAt), req.createdBy, req.note, _rsSummary(changes, current),
    RS_STATE_LABELS.sent, '', '', '', _rsFmt(req.expiresAt), JSON.stringify(req), 'sent'];
  const nextRow = sh.getLastRow() + 1;
  sh.getRange(nextRow, 1, 1, RS_REQ_COLS).setValues([row]);
  _styleRemoteRequestState(sh, nextRow, 'sent');
  _rsFitColumns(sh, RS_REQ_COLS);
  return { success: true, id: req.id, message: '依頼を登録しました' };
}

function submitRemoteSettingsRequest() {
  const ui = SpreadsheetApp.getUi();
  const input = getSpreadsheet().getSheetByName(SHEET_RS_INPUT);
  if (!input || input.getLastRow() < 2) {
    ui.alert('先に「リモート設定 > 入力シートを準備・現在値を更新」を実行してください。');
    return;
  }
  const rows = input.getRange(2, 1, input.getLastRow() - 1, 6).getValues();
  const current = _rsCurrentSettings();
  const col = _rsCollectChanges(rows, current);
  if (col.errors.length > 0) {
    ui.alert('入力に誤りがあります', col.errors.join('\n'), ui.ButtonSet.OK);
    return;
  }
  if (Object.keys(col.changes).length === 0) {
    ui.alert('現在値から変わる項目がありません。' + (col.unchanged.length ? '\n（現在値と同じ: ' + col.unchanged.join('、') + '）' : ''));
    return;
  }
  if (col.changes.lendingSuspended === true &&
      !Object.prototype.hasOwnProperty.call(col.changes, 'lendingSuspendedUntil')) {
    col.changes.lendingSuspendedUntil = _rsWireFromSetting(RS_SCHEMA.lendingSuspendedUntil, current.lendingSuspendedUntil);
  }
  if (col.changes.lendingSuspended !== undefined || col.changes.lendingSuspendedUntil !== undefined) {
    const suspensionError = _rsSuspensionValidation(Object.assign({}, current, col.changes));
    if (suspensionError) { ui.alert(suspensionError); return; }
  }
  const res = ui.prompt('教室PCへ依頼する内容の確認',
    _rsSummary(col.changes, current) +
    '\n\n※ 教室PCの管理画面で承認されるまで、設定は変わりません。\nメモ（任意。承認画面に表示されます）:',
    ui.ButtonSet.OK_CANCEL);
  if (res.getSelectedButton() !== ui.Button.OK) return;

  const email = Session.getActiveUser().getEmail() || Session.getEffectiveUser().getEmail() || '';
  const created = _rsCreateRequest(col.changes, res.getResponseText(), email, _currentSyncToken());
  if (!created.success) { ui.alert(created.message); return; }
  // 依頼した分の入力欄を空に戻す
  const keys = rows.map(function (r) { return String(r[0]); });
  Object.keys(col.changes).forEach(function (k) {
    const i = keys.indexOf(k);
    if (i >= 0) input.getRange(i + 2, 5).clearContent();
  });
  ui.alert('依頼を登録しました', '教室PCが次に確認するとき（通常3分以内）に届き、管理画面で承認待ちになります。\n依頼ID: ' + created.id + '\n状況は「' + SHEET_RS_REQUESTS + '」シートで確認できます。', ui.ButtonSet.OK);
}

function cancelRemoteSettingsRequests() {
  const ui = SpreadsheetApp.getUi();
  const ok = ui.alert('未処理の依頼を取り消します', '承認待ちの依頼をすべて取り消します。よろしいですか？', ui.ButtonSet.OK_CANCEL);
  if (ok !== ui.Button.OK) return;
  const n = _rsCancelOpen();
  ui.alert(n > 0 ? n + '件の取り消しを依頼しました（教室PCが次に確認したときに反映されます）。' : '取り消せる依頼はありません。');
}

function _rsCancelOpen(onlyId) {
  const sh = _rsRequestSheet();
  let n = 0;
  _rsReadRequests(sh).forEach(function (r) {
    const st = String(r.v[RS_COL.state - 1]);
    if (onlyId && String(r.v[RS_COL.id - 1]) !== String(onlyId)) return;
    if (st === 'sent' || st === 'received') { _rsSetState(sh, r.row, 'cancel_requested'); n++; }
  });
  return n;
}

// 教室PCからの定期アクセス。報告(results)を反映し、未取得の依頼と取り消し対象を返す。
const RS_REPORT_STATES = ['received', 'applied', 'partial', 'rejected', 'expired', 'invalid', 'cancelled'];
function remoteSettingsSync(params) {
  const lock = LockService.getScriptLock();
  try { lock.waitLock(15000); } catch (e) {
    return { success: false, message: '他の処理が実行中のため待機がタイムアウトしました' };
  }
  try {
    return _remoteSettingsSyncInner(
      params && params.results,
      params && params.policy
    );
  } finally {
    lock.releaseLock();
  }
}

function _rsParse(text) {
  try {
    const d = JSON.parse(String(text || ''));
    return d && typeof d === 'object' ? d : null;
  } catch (e) { return null; }
}


// ============================================================
// 依頼画面（USBで持ち運ぶ単体HTML: remote-settings.html）向けの入口
// ------------------------------------------------------------
// 先生はスプレッドシートを開かなくても、USBに入れた remote-settings.html から
// 依頼を出せる。HTMLは WebアプリURL へ直接通信し、次の「操作キー」で認証する。
//
// - 操作キーは先生ごとに発行する（issueRemoteOperatorKey）。GAS側にはSHA-256の
//   ハッシュだけを保存し、キー本体は発行時に1度表示するだけ。失効も個別にできる。
// - キーは推測不能な長さ（rsk_ + 64桁の16進数）。失敗時は1.5秒待たせて総当たりを遅らせる。
// - 操作キーで出来ることは「許可リスト内の項目の変更依頼を出す／取り消す／状況を見る」だけ。
//   依頼の署名はGAS側（SYNC_TOKEN）で行うため、HTMLやキーにはトークンが含まれない。
// - 依頼を出しても教室PCの設定がすぐ変わるとは限らない（承認が必要な項目は教室PCで承認される）。
// ============================================================
const RS_OPERATOR_ACTIONS = ['remoteSettingsSubmit', 'remoteSettingsStatus', 'remoteSettingsCancel'];
const RS_OPERATOR_KEYS_PROP = 'RS_OPERATOR_KEYS';
const RS_POLICY_PROP = 'RS_POLICY';
const RS_KEY_RE = /^rsk_[0-9a-f]{64}$/;

function _rsSha256Hex(text) {
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(text), Utilities.Charset.UTF_8);
  return bytes.map(function (b) { return ('0' + ((b < 0 ? b + 256 : b) & 0xff).toString(16)).slice(-2); }).join('');
}

function _rsLoadOperatorKeys() {
  const raw = PropertiesService.getScriptProperties().getProperty(RS_OPERATOR_KEYS_PROP);
  const list = _rsParseList(raw);
  return list.filter(function (k) { return k && typeof k.hash === 'string' && typeof k.label === 'string'; });
}

function _rsParseList(raw) {
  try { const v = JSON.parse(String(raw || '[]')); return Array.isArray(v) ? v : []; } catch (e) { return []; }
}

function _rsSaveOperatorKeys(list) {
  PropertiesService.getScriptProperties().setProperty(RS_OPERATOR_KEYS_PROP, JSON.stringify(list));
}

// 操作キーを検証し、一致した持ち主のラベルを返す。不一致は null。
function _rsVerifyOperator(key) {
  if (typeof key !== 'string' || !RS_KEY_RE.test(key)) return null;
  const hash = _rsSha256Hex(key);
  let found = null;
  _rsLoadOperatorKeys().forEach(function (k) {
    // 全件を定数時間で比較する（途中で打ち切らない）
    if (_timingSafeStringEqual(hash, k.hash) && !found) found = k.label;
  });
  return found;
}

function _rsCleanText(value, max) {
  return String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

// スクリプトエディタ、またはメニューから実行する。キー本体は戻り値でしか得られない（保存しない）。
function issueRemoteOperatorKey(label, noLog) {
  const name = _rsCleanText(label, 40);
  if (!name) throw new Error('名前（ラベル）を指定してください');
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const list = _rsLoadOperatorKeys().filter(function (k) { return k.label !== name; });
    if (list.length >= 20) throw new Error('操作キーは20個までです。不要なキーを失効してください。');
    const key = 'rsk_' + (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '').toLowerCase();
    list.push({ label: name, hash: _rsSha256Hex(key), createdAt: new Date().toISOString() });
    _rsSaveOperatorKeys(list);
    let url = '';
    try { url = ScriptApp.getService().getUrl() || ''; } catch (e) { url = ''; }
    const connection = { gasUrl: url, key: key, label: name };
    // スクリプトエディタから直接実行したときだけログに出す（メニュー経由ではキーをログに残さない）。
    if (!noLog) console.log('操作キーを発行しました: ' + name + '\n' + JSON.stringify(connection, null, 2));
    return connection;
  } finally {
    lock.releaseLock();
  }
}

function issueRemoteOperatorKeyApi(params) {
  const connection = issueRemoteOperatorKey(params && params.label, true);
  return { success: true, connection: connection };
}

function revokeRemoteOperatorKey(label) {
  const name = _rsCleanText(label, 40);
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const list = _rsLoadOperatorKeys();
    const rest = list.filter(function (k) { return k.label !== name; });
    _rsSaveOperatorKeys(rest);
    return list.length - rest.length;
  } finally {
    lock.releaseLock();
  }
}

function listRemoteOperatorKeysApi() {
  return {
    success: true,
    keys: _rsLoadOperatorKeys().map(function (k) {
      return { label: k.label, createdAt: k.createdAt || '' };
    })
  };
}

function revokeRemoteOperatorKeyApi(params) {
  const label = _rsCleanText(params && params.label, 40);
  if (!label) return { success: false, message: '失効するキーの名前が指定されていません。' };
  const count = revokeRemoteOperatorKey(label);
  return count
    ? { success: true, revoked: count }
    : { success: false, message: '該当する名前の操作キーがありません。' };
}

function revokeAllRemoteOperatorKeysApi() {
  return { success: true, revoked: resetRemoteOperatorKeys() };
}

// スクリプトエディタから実行し、発行済みのUSB用操作キーをすべて無効化する。
function resetRemoteOperatorKeys() {
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const count = _rsLoadOperatorKeys().length;
    PropertiesService.getScriptProperties().deleteProperty(RS_OPERATOR_KEYS_PROP);
    console.log('USB用操作キーをすべて削除しました（' + count + '個）。');
    return count;
  } finally {
    lock.releaseLock();
  }
}

function listRemoteOperatorKeyLabels() {
  return _rsLoadOperatorKeys().map(function (k) { return k.label + '（発行 ' + _rsFmt(k.createdAt) + '）'; });
}

function issueRemoteOperatorKeyFromMenu() {
  const ui = SpreadsheetApp.getUi();
  const r = ui.prompt('USB用の操作キーを発行', 'このキーを持つ人の名前（例: 山田先生）を入力してください。\n同じ名前で発行し直すと、古いキーは使えなくなります。', ui.ButtonSet.OK_CANCEL);
  if (r.getSelectedButton() !== ui.Button.OK) return;
  let connection;
  try { connection = issueRemoteOperatorKey(r.getResponseText(), true); } catch (e) { ui.alert(e.message); return; }
  const json = JSON.stringify(connection, null, 2);
  const esc = json.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const html = HtmlService.createHtmlOutput(
    '<div style="font-family:sans-serif;font-size:13px;line-height:1.6">' +
    '<p><b>この画面を閉じると、キーは二度と表示されません。</b><br>下の内容を丸ごとコピーして、<code>remote-settings-key.json</code> という名前で保存し、' +
    '<code>remote-settings.html</code> と一緒にUSBへ入れてください。</p>' +
    '<textarea readonly onclick="this.select()" style="width:100%;height:150px;font-family:monospace;font-size:12px">' + esc + '</textarea>' +
    (connection.gasUrl ? '' : '<p style="color:#b45309">WebアプリのURLを自動取得できませんでした。「gasUrl」にデプロイ済みの /exec URL を入れてください。</p>') +
    '</div>').setWidth(560).setHeight(340);
  ui.showModalDialog(html, '操作キーを発行しました: ' + connection.label);
}

function revokeRemoteOperatorKeyFromMenu() {
  const ui = SpreadsheetApp.getUi();
  const labels = _rsLoadOperatorKeys().map(function (k) { return k.label; });
  if (labels.length === 0) { ui.alert('発行済みの操作キーはありません。'); return; }
  const r = ui.prompt('操作キーを失効', '失効する人の名前を入力してください。\n発行済み: ' + labels.join('、'), ui.ButtonSet.OK_CANCEL);
  if (r.getSelectedButton() !== ui.Button.OK) return;
  const n = revokeRemoteOperatorKey(r.getResponseText());
  ui.alert(n > 0 ? '失効しました。このキーを入れたUSBはもう使えません。' : '該当する名前の操作キーがありません。');
}

function clearAllRemoteOperatorKeysFromMenu() {
  const ui = SpreadsheetApp.getUi();
  const count = _rsLoadOperatorKeys().length;
  if (count === 0) {
    ui.alert('発行済みの操作キーはありません。');
    return;
  }
  const result = ui.alert(
    'すべての操作キーを削除',
    '発行済みの操作キー ' + count + ' 個をすべて削除します。\n削除すると、それらのキーを保存したUSBからリモート設定を利用できなくなります。この操作は取り消せません。続けますか？',
    ui.ButtonSet.YES_NO
  );
  if (result !== ui.Button.YES) return;
  const removed = resetRemoteOperatorKeys();
  ui.alert(removed + ' 個の操作キーを削除しました。必要な先生には新しいキーを発行してください。');
}

// ---- 教室PCのポリシー(受信モード・自動適用・ローカル固定)の保存と読み出し ----
function _rsSavePolicy(policy) {
  if (!policy || typeof policy !== 'object') return;
  const keys = function (v) { return (Array.isArray(v) ? v : []).filter(function (k) { return RS_SCHEMA[k]; }); };
  const saved = {
    mode: policy.mode === 'off' ? 'off' : 'approve',
    autoKeys: keys(policy.autoKeys).filter(function (k) { return RS_SCHEMA[k].autoApplyAllowed !== false; }),
    lockedKeys: keys(policy.lockedKeys),
    receivedAt: new Date().toISOString()
  };
  PropertiesService.getScriptProperties().setProperty(RS_POLICY_PROP, JSON.stringify(saved));
}

function _rsLoadPolicy() {
  try { return JSON.parse(PropertiesService.getScriptProperties().getProperty(RS_POLICY_PROP) || 'null'); } catch (e) { return null; }
}

// ---- 依頼を出す ----
function remoteSettingsSubmit(params) {
  const label = _rsVerifyOperator(params && params.key);
  if (label === null) { Utilities.sleep(1500); return { success: false, code: 'auth', message: '操作キーが正しくないか、失効しています。' }; }

  const incoming = params.changes;
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming) || Object.keys(incoming).length === 0) {
    return { success: false, message: '変更する項目がありません' };
  }
  const current = _rsCurrentSettings();
  const changes = {};
  const errors = [];
  Object.keys(incoming).forEach(function (k) {
    const def = Object.prototype.hasOwnProperty.call(RS_SCHEMA, k) ? RS_SCHEMA[k] : null;
    if (!def) { errors.push(k + ': 許可されていない項目です'); return; }
    const n = _rsNormalize(def, incoming[k]);
    if (!n.ok) { errors.push(def.label + ': ' + n.error); return; }
    changes[k] = n.value;
  });
  if (errors.length > 0) return { success: false, message: errors.join(' / ') };

  if (changes.lendingSuspended === true &&
      !Object.prototype.hasOwnProperty.call(changes, 'lendingSuspendedUntil')) {
    changes.lendingSuspendedUntil = _rsWireFromSetting(RS_SCHEMA.lendingSuspendedUntil, current.lendingSuspendedUntil);
  }
  if (changes.lendingSuspended !== undefined || changes.lendingSuspendedUntil !== undefined) {
    const suspensionError = _rsSuspensionValidation(Object.assign({}, current, changes));
    if (suspensionError) return { success: false, message: suspensionError };
  }

  // 現在値と同じ項目は依頼から除く（教室PCの画面に「変更なし」が並ばないように）
  const effective = {};
  Object.keys(changes).forEach(function (k) {
    if (!_rsSameWireValue(_rsWireFromSetting(RS_SCHEMA[k], current[k]), changes[k]) ||
        (k === 'lendingSuspendedUntil' && changes.lendingSuspended === true)) {
      effective[k] = changes[k];
    }
  });
  if (Object.keys(effective).length === 0) return { success: false, message: '現在の設定から変わる項目がありません' };

  const operatorName = _rsCleanText(params.operatorName, 40);
  const createdBy = label + (operatorName && operatorName !== label ? '（' + operatorName + '）' : '');
  const lock = LockService.getScriptLock();
  try { lock.waitLock(15000); } catch (e) { return { success: false, message: '混み合っています。少し待ってからもう一度お試しください。' }; }
  try {
    return _rsCreateRequest(effective, _rsCleanText(params.note, 500), createdBy, _currentSyncToken());
  } finally {
    lock.releaseLock();
  }
}

// ---- 取り消し ----
function remoteSettingsCancel(params) {
  const label = _rsVerifyOperator(params && params.key);
  if (label === null) { Utilities.sleep(1500); return { success: false, code: 'auth', message: '操作キーが正しくないか、失効しています。' }; }
  const lock = LockService.getScriptLock();
  try { lock.waitLock(15000); } catch (e) { return { success: false, message: '混み合っています。少し待ってからもう一度お試しください。' }; }
  try {
    const n = _rsCancelOpen(params.id ? String(params.id) : '');
    return { success: true, cancelled: n, message: n > 0 ? '取り消しを依頼しました（教室PCが次に確認したときに反映されます）' : '取り消せる依頼はありません' };
  } finally {
    lock.releaseLock();
  }
}

// ---- 画面表示用の状況 ----
function remoteSettingsStatus(params) {
  const label = _rsVerifyOperator(params && params.key);
  if (label === null) { Utilities.sleep(1500); return { success: false, code: 'auth', message: '操作キーが正しくないか、失効しています。' }; }

  const remote = getRemoteSettings();
  const settings = _rsCurrentSettings(remote);
  const current = {};
  const redacted = {};
  Object.keys(RS_SCHEMA).forEach(function (k) {
    const v = _rsWireFromSetting(RS_SCHEMA[k], settings[k]);
    if (RS_SCHEMA[k].type === 'emailList') {
      redacted[k] = v !== undefined && v !== null && v !== '';
      current[k] = null;
    } else {
      current[k] = (v === undefined) ? null : v;
    }
  });

  const sh = _rsRequestSheet();
  const rows = _rsReadRequests(sh).reverse().slice(0, 15).map(function (r) {
    const data = _rsParse(r.v[RS_COL.json - 1]) || {};
    return {
      id: String(r.v[RS_COL.id - 1]),
      createdAt: data.createdAt || '',
      createdBy: String(r.v[RS_COL.by - 1] || ''),
      note: String(r.v[RS_COL.note - 1] || ''),
      summary: String(r.v[RS_COL.summary - 1] || ''),
      state: String(r.v[RS_COL.state - 1] || ''),
      stateLabel: String(r.v[RS_COL.stateLabel - 1] || ''),
      decidedAt: String(r.v[RS_COL.decidedAt - 1] || ''),
      result: String(r.v[RS_COL.result - 1] || ''),
      expiresAt: data.expiresAt || ''
    };
  });

  return {
    success: true,
    label: label,
    schema: RS_SCHEMA,
    current: current,
    redacted: redacted,
    syncedAt: (remote && remote.success && remote.updatedAt) || null,
    policy: _rsLoadPolicy(),
    requests: rows,
    limits: { maxOutstanding: RS_MAX_OUTSTANDING, validDays: RS_VALID_DAYS },
    serverTime: new Date().toISOString()
  };
}