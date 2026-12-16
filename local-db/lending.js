'use strict';
// Code.gs のビジネスロジックをSQLiteに移植したもの。
//
// 重要: better-sqlite3 は同期APIで、Node.jsは基本シングルスレッドで
// リクエストを処理するため、db.transaction() で括った範囲は
// 他のリクエストの処理が割り込むことはない。GASの LockService.waitLock()
// が担っていた「同時書き込み事故の防止」は、これで代替できる
// （待ち時間なし・タイムアウトなしで、むしろ確実になる）。

const crypto = require('crypto');
const db = require('./db');
const { normalizeEmail, normalizeName, normalizeDob } = require('./normalize');
const emailQueue = require('./email_queue');
const { summarizeLendingActivity } = require('../lib/lending-analytics');

const ALL_DEVICES = require('../js/devices');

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
  ecoModeEnabled: true,
  ecoModeIdleMinutes: 2,
  ecoModeScreenOffEnabled: true,
  ecoModeNightStart: '20:00',
  ecoModeNightEnd: '05:00',
  ecoModeScreenOffMinutes: 5,
  blThreshold: 1,
  blDuration: 1,
  blReoffense: 'double',
  maintenanceMode: false,
  testMode: false,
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
  // 録画の自動削除（日数超過分）を実行するかどうか。既定は有効(true)。
  // 管理画面の「運用設定」のトグルと連動し、無効時はサーバーの自動削除も停止する。
  recordingRetentionEnabled: true,
  // 自動選定(お任せ)時の端末選びに使う設定。
  // ・12台の使用回数をなるべく均等にするため、履歴上の累計貸出回数が
  //   少ない端末を優先する
  // ・返却直後の端末が充電不十分なまま再び貸し出されるのを防ぐため、
  //   返却からこの分数が経過していない端末は選定候補から除外する
  // 　(全端末が該当時間内で1台も選べない場合は、フェイルセーフ優先の
  // 　設計方針に従い、返却から最も時間が経っている＝最も充電が進んで
  // 　いる端末を例外的に選び、貸出自体は止めない)
  deviceRestMinutes: 30,
  // 返却時のログアウト確認をカメラで自動で行うかどうか。
  // カメラ自動確認はChromebookのログアウト画面を機械学習で判定するため、
  // ChromeOSの更新などで画面の見た目(デザイン)が変わると認識できなくなる。
  // そのような場合は管理者がこの設定をオフにし、「手動で確認しました」方式に切り替えられる。
  // 既定はオン(true)。
  logoutCameraCheckEnabled: true,
  // 扉ごとの電磁ロック解錠通電時間(ms)。Arduino の doorUnlockMs[] に反映される。
  // Arduinoスケッチの既定値と合わせ、全扉1000msを既定とする。
  // 有効範囲は100〜15000ms（updateSettingsでクランプ）。
  doorUnlockDurations: [1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000],
  // 即時アラートは既定で無効、先生向け定期レポートは既定で有効。
  // 宛先を明示し、通知機能を有効にした場合のみGAS経由で送信される。
  // 実際のメール送信・スケジュール判定はすべてGAS側で行われるため、
  // ここで有効にした設定が反映されるにはスプレッドシート同期(SYNC_TOKEN)
  // が有効である必要がある。
  notifyEmailEnabled: false,
  notifyEmailAddress: '',
  notifyOnOverdue: true,
  notifyOnFailure: true,
  notifyOnBlacklist: true,
  teacherReportEnabled: false,
  teacherReportAddress: '',
  teacherReportTimes: ['07:30', '17:00'],
  // 借りた本人・返した本人へ確認メールを送るかどうか(先生宛の即時アラートとは別系統)。
  // 送信先はその生徒自身が貸出時に入力/選択したメールアドレス。
  // メールアドレスが未入力の貸出（名前のみ）の場合は、送る宛先が無いため単にスキップされる。
  // 貸出完了メールは既定で有効、返却完了メールは既定で無効。
  notifyUserOnCheckout: true,
  notifyUserOnReturn: false,
  // 各スライドの表示時間(秒)。3〜60の範囲にクランプされる(updateSettings参照)。
  boardSlideIntervalSec: 8,
  // 今日の貸出・返却履歴は、管理者が明示的に有効化した場合だけボードに表示する。
  boardShowTodayActivity: false,
  // 生徒の識別情報は、管理者が明示的に有効化した場合だけボードに表示する。
  boardShowStudentDetails: false,
  // ボード上の貸出・返却時刻を表示する。
  boardShowEventTimes: true,
  // 貸出制限中(ブラックリスト)の利用者をボードに表示するかどうか。
  // 生徒の氏名が人目につく場所のディスプレイに表示されることになるため、
  // プライバシーに配慮して既定はオフ。
  boardShowBlacklist: false
};

const PASSCODE_MAX_ATTEMPTS = 5;
const PASSCODE_LOCKOUT_SEC = 600;

// サーバー(server.js)側で管理者パスコードそのものを検証済みの場合に
// true を渡す運用を踏襲する(GAS版もサーバーから送られた時点で検証済み
// という前提で「passcodeがあればOK」としていた)。
function verifyPasscodeWithLockout(passcodeProvided) {
  const row = db.prepare('SELECT * FROM passcode_state WHERE id = 1').get();
  const now = Date.now();

  if (row && row.locked_until) {
    const lockedUntil = new Date(row.locked_until).getTime();
    const remainingSec = Math.ceil((lockedUntil - now) / 1000);
    if (remainingSec > 0) {
      const remainingMin = Math.ceil(remainingSec / 60);
      return { ok: false, message: `パスコードの試行回数上限に達しました。${remainingMin}分後に再試行してください。` };
    }
    db.prepare('UPDATE passcode_state SET fail_count = 0, locked_until = \'\' WHERE id = 1').run();
    // ロックアウト解除後も row（= ロック前の状態を保持したままの変数）を
    // そのまま使うと、直後の fail_count 加算が古い値(>=5)を起点にして
    // 再ロックアウトが発生するため、メモリ上の値もリセットする。
    row.fail_count = 0;
    row.locked_until = '';
  }

  if (passcodeProvided) {
    db.prepare(`
      INSERT INTO passcode_state (id, fail_count, locked_until) VALUES (1, 0, '')
      ON CONFLICT(id) DO UPDATE SET fail_count = 0
    `).run();
    return { ok: true };
  }

  const currentCount = row ? row.fail_count : 0;
  const newCount = currentCount + 1;

  if (newCount >= PASSCODE_MAX_ATTEMPTS) {
    const lockedUntilIso = new Date(now + PASSCODE_LOCKOUT_SEC * 1000).toISOString();
    db.prepare(`
      INSERT INTO passcode_state (id, fail_count, locked_until) VALUES (1, 0, ?)
      ON CONFLICT(id) DO UPDATE SET fail_count = 0, locked_until = excluded.locked_until
    `).run(lockedUntilIso);
    return { ok: false, message: `パスコードの試行回数上限に達しました。${Math.ceil(PASSCODE_LOCKOUT_SEC / 60)}分後に再試行してください。` };
  }

  db.prepare(`
    INSERT INTO passcode_state (id, fail_count, locked_until) VALUES (1, ?, '')
    ON CONFLICT(id) DO UPDATE SET fail_count = excluded.fail_count
  `).run(newCount);
  return { ok: false, message: 'パスコードが正しくありません' };
}

function getSettings() {
  const row = db.prepare('SELECT * FROM settings WHERE id = 1').get();
  if (!row) return { success: true, settings: DEFAULT_SETTINGS, updatedAt: null, updatedBy: '' };
  try {
    const stored = JSON.parse(row.data_json);
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
      throw new Error('保存済み設定の形式が不正です(JSONオブジェクトではありません)');
    }
    const merged = Object.assign({}, DEFAULT_SETTINGS, stored);
    if (stored && typeof stored === 'object' &&
      !Object.prototype.hasOwnProperty.call(stored, 'ecoModeScreenOffEnabled') &&
      stored.ecoModeEnabled === false) {
      merged.ecoModeScreenOffEnabled = false;
    }
    // 夜間消灯の開始時刻の初期値を19:00→20:00へ変更したことに伴う移行。
    // 旧初期値(19:00)のまま保存されている設定を新しい初期値へ寄せる
    // （20:00以降の値は変更しない）。
    if (stored && stored.ecoModeNightStart === '19:00') {
      merged.ecoModeNightStart = '20:00';
    }
    // 旧DBに残る、廃止済みの常時有効フィールドは公開しない。
    delete merged.boardEnabled;
    if (merged.lendingSuspended && !_isLendingSuspensionActive(merged)) {
      merged.lendingSuspended = false;
    }
    const legacyUnlockDefaults = [500, 500, 500, 500, 500, 500, 500, 500, 500, 500, 500, 1000];
    if (stored && Array.isArray(stored.doorUnlockDurations) &&
      stored.doorUnlockDurations.length === legacyUnlockDefaults.length &&
      stored.doorUnlockDurations.every((value, index) => Number(value) === legacyUnlockDefaults[index])) {
      merged.doorUnlockDurations = DEFAULT_SETTINGS.doorUnlockDurations.slice();
    }
    return { success: true, settings: merged, updatedAt: row.updated_at, updatedBy: row.updated_by || '' };
  } catch (e) {
    return { success: false, message: '保存済み設定の読み込みに失敗しました: ' + e.message };
  }
}

function _getSettingsOrThrow() {
  const result = getSettings();
  if (!result.success || !result.settings) {
    throw new Error(result.message || '保存済み設定の読み込みに失敗しました');
  }
  return result.settings;
}

function _localDateString(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function _isValidDateOnly(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function _isLendingSuspensionActive(settings, now = new Date()) {
  if (!settings) return false;
  const manualActive = settings.lendingSuspended &&
    (!settings.lendingSuspendedUntil || !_isValidDateOnly(settings.lendingSuspendedUntil) ||
      settings.lendingSuspendedUntil >= _localDateString(now));
  const overdueUntil = Date.parse(settings.overdueLendingSuspendedUntil || '');
  return !!manualActive || (Number.isFinite(overdueUntil) && overdueUntil > now.getTime());
}

function _lendingSuspensionUntil(settings, now = new Date()) {
  const manualUntil = settings.lendingSuspendedUntil || '';
  const manualActive = settings.lendingSuspended &&
    (!manualUntil || !_isValidDateOnly(manualUntil) || manualUntil >= _localDateString(now));
  const overdueUntil = settings.overdueLendingSuspendedUntil || '';
  const overdueEnd = Date.parse(overdueUntil);
  if (!manualActive) return Number.isFinite(overdueEnd) && overdueEnd > now.getTime() ? overdueUntil : '';
  if (!manualUntil || !_isValidDateOnly(manualUntil)) return '';
  if (!Number.isFinite(overdueEnd) || overdueEnd <= now.getTime()) return manualUntil;

  const [year, month, day] = manualUntil.split('-').map(Number);
  const manualEnd = new Date(year, month - 1, day, 23, 59, 59, 999).getTime();
  return overdueEnd > manualEnd ? overdueUntil : manualUntil;
}

function _formatLendingSuspensionUntil(until) {
  if (_isValidDateOnly(until)) {
    const [year, month, day] = until.split('-').map(Number);
    return `${year}年${month}月${day}日まで`;
  }
  const date = new Date(until);
  if (Number.isNaN(date.getTime())) return '';
  if (date.getHours() === 0 && date.getMinutes() === 0
    && date.getSeconds() === 0 && date.getMilliseconds() === 0) {
    date.setDate(date.getDate() - 1);
  }
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日まで`;
}

// GASにあった Apps Script のトリガー再設定(_syncOverdueEmailTrigger等)は
// ここでは行わない。通知メール送信自体はGAS側が同期後のスプレッドシートを
// 見て判断するので、ローカルは「設定を保存するだけ」でよい。
function _clampSettingInt(value, min, max, fallback) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function _addCalendarMonths(date, months) {
  const result = new Date(date.getTime());
  const originalDay = result.getDate();
  result.setDate(1);
  result.setMonth(result.getMonth() + months);
  const lastDay = new Date(result.getFullYear(), result.getMonth() + 1, 0).getDate();
  result.setDate(Math.min(originalDay, lastDay));
  return result;
}

function _automaticRestrictionExpiry(now, months) {
  const startsAt = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return _addCalendarMonths(startsAt, months);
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

function _invalidSettings(message) {
  return { success: false, code: 'INVALID_SETTINGS', message };
}

function updateSettings({ passcode, data, updatedBy } = {}) {
  const check = verifyPasscodeWithLockout(passcode);
  if (!check.ok) return { success: false, message: check.message };
  if (!data) return _invalidSettings('設定データがありません');

  let incoming;
  try {
    incoming = typeof data === 'string' ? JSON.parse(data) : data;
  } catch (e) {
    return _invalidSettings('設定データの形式が不正です: ' + e.message);
  }
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
    return _invalidSettings('設定データはオブジェクトで指定してください');
  }
  if (incoming.lendingSuspendedUntil !== undefined &&
    incoming.lendingSuspendedUntil !== '' && !_isValidDateOnly(incoming.lendingSuspendedUntil)) {
    return _invalidSettings('貸出休止期限は有効な日付で指定してください');
  }
  // 延滞による全体停止の期限。管理画面から「今すぐ解除」や期限変更ができるよう、
  // 空文字（解除）または有効な日時だけを受け付ける。
  if (incoming.overdueLendingSuspendedUntil !== undefined && incoming.overdueLendingSuspendedUntil !== '') {
    if (typeof incoming.overdueLendingSuspendedUntil !== 'string') {
      return _invalidSettings('全体貸出停止の終了日時が不正です');
    }
    const overdueUntil = Date.parse(incoming.overdueLendingSuspendedUntil);
    if (!Number.isFinite(overdueUntil)) {
      return _invalidSettings('全体貸出停止の終了日時が不正です');
    }
    incoming.overdueLendingSuspendedUntil = new Date(overdueUntil).toISOString();
  }
  if (incoming.returnVerifyMethod !== undefined &&
    !['dob', 'student_email'].includes(incoming.returnVerifyMethod)) {
    return _invalidSettings('返却時の本人確認方式が不正です');
  }
  if (incoming.emailPatterns !== undefined) {
    if (!Array.isArray(incoming.emailPatterns)) {
      return _invalidSettings('メールアドレス形式は配列で指定してください');
    }
    if (incoming.classOptions !== undefined) {
      if (!Array.isArray(incoming.classOptions) || incoming.classOptions.length < 1 || incoming.classOptions.length > 20
        || incoming.classOptions.some(value => typeof value !== 'string' || !value.trim() || value.trim().length > 12)
        || new Set(incoming.classOptions.map(value => value.trim().toLocaleLowerCase())).size !== incoming.classOptions.length) {
        return _invalidSettings('学級の候補は重複のない1〜20件の文字列で指定してください');
      }
      incoming.classOptions = incoming.classOptions.map(value => value.trim());
    }
    const invalidPattern = incoming.emailPatterns.some(pattern =>
      !pattern || typeof pattern !== 'object' || Array.isArray(pattern)
      || typeof pattern.label !== 'string' || !pattern.label.trim()
      || typeof pattern.template !== 'string'
      || (pattern.template.match(/\{\{input\}\}/g) || []).length !== 1
      || !Number.isInteger(Number(pattern.length)) || Number(pattern.length) < 1 || Number(pattern.length) > 10
      || !['digits', 'text'].includes(pattern.inputType)
    );
    if (invalidPattern) {
      return _invalidSettings('メールアドレス形式の項目が不正です');
    }
  }
  for (const key of ['returnVerify', 'idleTimeoutEnabled', 'ecoModeEnabled', 'ecoModeScreenOffEnabled',
    'maintenanceMode', 'lendingSuspended',
    'testMode',
    'recordingRetentionEnabled', 'logoutCameraCheckEnabled', 'notifyEmailEnabled',
    'overdueGlobalSuspensionEnabled',
    'teacherReportEnabled', 'notifyUserOnCheckout', 'notifyUserOnReturn',
    'boardShowBlacklist', 'boardShowTodayActivity', 'boardShowStudentDetails', 'boardShowEventTimes']) {
    if (incoming[key] !== undefined && typeof incoming[key] !== 'boolean') {
      return _invalidSettings(`設定項目 ${key} は true または false で指定してください`);
    }
  }

  const currentResult = getSettings();
  if (!currentResult.success || !currentResult.settings) {
    return { success: false, message: currentResult.message || '保存済み設定の読み込みに失敗しました' };
  }
  const current = currentResult.settings;
  const merged = Object.assign({}, DEFAULT_SETTINGS, current, incoming);
  // 旧クライアントから送られた場合も、廃止済みフィールドを再保存しない。
  delete merged.boardEnabled;
  const operatingModeError = _enforceExclusiveOperatingModes(merged, incoming);
  if (operatingModeError) return _invalidSettings(operatingModeError);
  const suspensionChanged = incoming.lendingSuspended !== undefined ||
    incoming.lendingSuspendedUntil !== undefined;
  if (merged.lendingSuspended && suspensionChanged && merged.lendingSuspendedUntil &&
    (!_isValidDateOnly(merged.lendingSuspendedUntil) || merged.lendingSuspendedUntil < _localDateString())) {
    return _invalidSettings('貸出休止期限は今日以降の有効な日付、または空欄（無期限）で指定してください');
  }

  // 数値項目は、キーボード直接入力等でHTML側のmin/maxを回避されても
  // 業務ロジック（延滞判定・自動ブラックリスト登録）に不整合が生じないよう、
  // 保存前に必ず有効範囲へクランプする（updateUser()と同様の考え方）。
  merged.blThreshold = _clampSettingInt(merged.blThreshold, 1, 10, DEFAULT_SETTINGS.blThreshold);
  merged.blDuration = _clampSettingInt(merged.blDuration, 1, 12, DEFAULT_SETTINGS.blDuration);
  merged.returnDeadlineHour = _clampSettingInt(merged.returnDeadlineHour, 0, 23, DEFAULT_SETTINGS.returnDeadlineHour);
  merged.returnDeadlineMinute = _clampSettingInt(merged.returnDeadlineMinute, 0, 59, DEFAULT_SETTINGS.returnDeadlineMinute);
  merged.idleTimeoutMinutes = _clampSettingInt(merged.idleTimeoutMinutes, 1, 60, DEFAULT_SETTINGS.idleTimeoutMinutes);
  merged.ecoModeIdleMinutes = _clampSettingInt(merged.ecoModeIdleMinutes, 1, 30, DEFAULT_SETTINGS.ecoModeIdleMinutes);
  merged.ecoModeScreenOffMinutes = _clampSettingInt(
    merged.ecoModeScreenOffMinutes, 1, 60, DEFAULT_SETTINGS.ecoModeScreenOffMinutes
  );
  for (const key of ['ecoModeNightStart', 'ecoModeNightEnd']) {
    if (incoming[key] !== undefined && !/^([01]\d|2[0-3]):[0-5]\d$/.test(incoming[key])) {
      return _invalidSettings(`設定項目 ${key} は有効な時刻（HH:MM）で指定してください`);
    }
  }
  merged.gracePeriodMinutes = _clampSettingInt(merged.gracePeriodMinutes, 0, 60, DEFAULT_SETTINGS.gracePeriodMinutes);
  merged.deviceRestMinutes = _clampSettingInt(merged.deviceRestMinutes, 0, 240, DEFAULT_SETTINGS.deviceRestMinutes);
  merged.boardSlideIntervalSec = _clampSettingInt(merged.boardSlideIntervalSec, 3, 60, DEFAULT_SETTINGS.boardSlideIntervalSec);
  // 録画の自動削除日数も同様に、管理画面の入力範囲(1〜365日)へクランプする。
  merged.recordingRetentionDays = _clampSettingInt(merged.recordingRetentionDays, 1, 365, DEFAULT_SETTINGS.recordingRetentionDays);
  merged.overdueGlobalSuspensionDays = _clampSettingInt(
    merged.overdueGlobalSuspensionDays, 1, 365, DEFAULT_SETTINGS.overdueGlobalSuspensionDays
  );
  if (!merged.overdueGlobalSuspensionEnabled) {
    merged.overdueLendingSuspendedUntil = '';
  }

  // 扉別解錠時間は必ず12要素の配列（各100〜15000ms）に正規化する。
  // 不足・不正な値は既定1000msで補完し、12を超える分は切り捨てる。
  if (!Array.isArray(merged.doorUnlockDurations)) {
    merged.doorUnlockDurations = DEFAULT_SETTINGS.doorUnlockDurations.slice();
  } else {
    const arr = merged.doorUnlockDurations.slice(0, 12);
    while (arr.length < 12) arr.push(DEFAULT_SETTINGS.doorUnlockDurations[arr.length]);
    merged.doorUnlockDurations = arr.map((v, i) => _clampSettingInt(v, 100, 15000, DEFAULT_SETTINGS.doorUnlockDurations[i]));
  }

  const updatedAt = new Date().toISOString();

  db.prepare(`
    INSERT INTO settings (id, data_json, updated_at, updated_by) VALUES (1, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at, updated_by = excluded.updated_by
  `).run(JSON.stringify(merged), updatedAt, updatedBy || '(不明)');

  return { success: true, message: '設定を保存しました', updatedAt, settings: merged };
}

function _modeBlockMessage(kind) {
  const result = getSettings();
  if (!result.success || !result.settings) {
    return `保存済みの運用設定を読み込めないため、貸出・返却を停止しました: ${
      result.message || '保存済み設定の読み込みに失敗しました'
    }`;
  }
  const settings = result.settings;
  // テストモードは「貸出休止中」「システムメンテナンス中」でも貸出・返却の動作確認を
  // 行うための機能なので、運用状態による停止は行わない（保存された設定値自体は変更しない）。
  if (settings.testMode === true) return null;
  if (settings.maintenanceMode) {
    return 'ただいまシステムメンテナンス中のため、貸出・返却はご利用いただけません。';
  }
  if (_isLendingSuspensionActive(settings)) {
    if (kind !== 'checkout') return null;
    const deadline = _formatLendingSuspensionUntil(_lendingSuspensionUntil(settings));
    return `現在、端末の貸出を休止しています${deadline ? `（${deadline}）` : ''}。返却は通常どおりご利用いただけます。`;
  }
  return null;
}

function getCheckoutCutoffMessage(now = new Date(), settings = _getSettingsOrThrow()) {
  if (settings.testMode === true) return '';
  const hour = Number.isFinite(settings.returnDeadlineHour)
    ? settings.returnDeadlineHour
    : DEFAULT_SETTINGS.returnDeadlineHour;
  const minute = Number.isFinite(settings.returnDeadlineMinute)
    ? settings.returnDeadlineMinute
    : DEFAULT_SETTINGS.returnDeadlineMinute;
  const deadlineMinutes = Math.min(23, Math.max(0, hour)) * 60 + Math.min(59, Math.max(0, minute));
  if (now.getHours() * 60 + now.getMinutes() < deadlineMinutes) return '';
  return '本日の貸出受付時間は終了しました。新しい貸出は翌日0:00から再開します。';
}

function getFailedDevices() {
  const rows = db.prepare(`SELECT device_id FROM failures WHERE status = '故障中'`).all();
  return new Set(rows.map(r => r.device_id));
}

// 空いている端末の中から、自動選定(お任せ)で貸し出す1台を選ぶ。
// 目的は2つ:
//  (1) 12台の使用回数をなるべく均等にする(番号の若い順に偏らせない)
//  (2) 返却直後で充電が不十分な可能性がある端末を、他に選べる端末が
//      あるうちは避ける
// 手動で端末番号を指定する貸出(checkout に deviceId を明示指定するケース)
// には一切影響しない。あくまで「お任せ」選定だけを対象とする。
function _pickBestDevice(freeDevices) {
  if (freeDevices.length === 0) return null;
  if (freeDevices.length === 1) return freeDevices[0];

  const settings = _getSettingsOrThrow();
  const restMinutes = Number.isFinite(settings.deviceRestMinutes)
    ? settings.deviceRestMinutes
    : DEFAULT_SETTINGS.deviceRestMinutes;
  const now = Date.now();

  // history は返却後も残る全履歴なので、ここから
  // ・端末ごとの累計貸出回数(usageCount)
  // ・端末ごとの最終返却時刻(lastReturnAt。まだ一度も返却されていなければ null)
  // をまとめて取得する。
  const placeholders = freeDevices.map(() => '?').join(',');
  const stats = db.prepare(`
    SELECT device_id AS deviceId,
           COUNT(*) AS usageCount,
           MAX(CASE WHEN return_time != '' THEN return_time END) AS lastReturnAt
    FROM history
    WHERE device_id IN (${placeholders})
    GROUP BY device_id
  `).all(...freeDevices);
  const statMap = new Map(stats.map(s => [s.deviceId, s]));

  const info = freeDevices.map(deviceId => {
    const s = statMap.get(deviceId);
    const usageCount = s ? s.usageCount : 0;
    const lastReturnAt = s && s.lastReturnAt ? new Date(s.lastReturnAt).getTime() : null;
    // 一度も返却履歴が無い(＝棚に入ったまま一度も使われていない等)端末は
    // 十分休んでいるとみなし、休憩時間を無限大として扱う。
    const restedMinutes = lastReturnAt === null ? Infinity : (now - lastReturnAt) / 60000;
    return { deviceId, usageCount, restedMinutes };
  });

  // 返却からdeviceRestMinutes以上経過している(＝充電が進んでいるはずの)端末
  const rested = info.filter(d => d.restedMinutes >= restMinutes);

  // フェイルセーフ優先: 該当する端末が1台もない(＝全端末が返却直後で埋まって
  // いる)場合でも貸出自体は止めず、その中で最も休んでいる端末を選ぶ。
  const pool = rested.length > 0 ? rested : info;

  // 使用回数が少ない端末を優先(均等化)。同数の場合は休んでいる時間が
  // 長い方(＝より充電が進んでいる方)を優先。
  pool.sort((a, b) => {
    if (a.usageCount !== b.usageCount) return a.usageCount - b.usageCount;
    return b.restedMinutes - a.restedMinutes;
  });

  return pool[0].deviceId;
}

function getAvailableDevice() {
  const used = new Set(db.prepare('SELECT device_id FROM active_loans').all().map(r => r.device_id));
  const failed = getFailedDevices();
  const free = ALL_DEVICES.filter(d => !used.has(d) && !failed.has(d));
  if (free.length === 0) return { success: false, message: '空き端末がありません' };
  return { success: true, deviceId: _pickBestDevice(free) };
}

// GASの _sweepStalePreparations 相当: checkoutPrepare だけされて
// checkoutCommit されないまま30分経過した仮予約を削除する。
const STALE_MINUTES = 30;

// 壊れた日時文字列が DB に入っていても RangeError でAPIが死なないようにする。
// lending.js 内の各所は new Date(x).toISOString() を直接呼んでいるため、
// x が不正値だと RangeError: Invalid time value が投げられてしまう。
// toISOString → この関数へ置き換えることで、不正値は '' に丸める。
function _safeISO(value) {
  if (value === null || value === undefined || value === '') return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  try { return d.toISOString(); } catch (_) { return ''; }
}

function _sweepStalePreparations() {
  const histIds = new Set(db.prepare('SELECT id FROM history').all().map(r => r.id));
  const now = Date.now();
  const rows = db.prepare('SELECT id, checkout_time, unlock_authorized FROM active_loans').all();
  const stale = [];
  const staleUnlockGhost = [];
  for (const r of rows) {
    if (histIds.has(r.id)) continue;
    // バグ修正: checkout_time が不正値だと new Date().getTime() が NaN になり、
    // return diffMin >= STALE_MINUTES が恒 false のため、仮予約が回収不能に
    // なっていた。不正日付は「記録として信用できない高齢仮予約」として回収対象に
    // する（unlock_authorized=0 は未解錠＝実物は棚に残っているため削除しても安全）。
    const ts = new Date(r.checkout_time).getTime();
    const invalidDate = Number.isNaN(ts);
    if (Number(r.unlock_authorized) === 1) {
      // 解錠済み(＝板を持ち出した可能性)の仮予約は、物理的二重貸出を防ぐため
      // 自動削除しない。ただし放置されることを防ぐため、長期間(6h)超はログで
      // 管理者に気付かせる（手動での確定/強制返却が必要）。
      const ghostMs = (now - (invalidDate ? now : ts));
      if (!invalidDate && ghostMs >= STALE_UNLOCK_GHOST_MS) {
        staleUnlockGhost.push({ id: r.id, ageMs: ghostMs });
      }
      continue;
    }
    const diffMin = (invalidDate ? Infinity : (now - ts) / 60000);
    if (diffMin >= STALE_MINUTES) stale.push(r);
  }
  if (stale.length > 0) {
    const del = db.prepare('DELETE FROM active_loans WHERE id = ?');
    const tx = db.transaction((ids) => { ids.forEach(id => del.run(id)); });
    tx(stale.map(r => r.id));
  }
  if (staleUnlockGhost.length > 0) {
    for (const g of staleUnlockGhost) {
      console.warn(`[staleUnlockGhost] 解錠済みだが確定されていない貸出が6時間以上経過しています: id=${g.id} (${Math.round(g.ageMs / 60000)}分前) - 実物の所在と履歴を確認し、必要なら手動確定してください`);
    }
  }
}

// 解錠済み(unlock_authorized=1)ゴーストを WARN で通知する閾値(6時間)。
const STALE_UNLOCK_GHOST_MS = 6 * 60 * 60 * 1000;

function getLoans() {
  const settingsResult = getSettings();
  if (!settingsResult.success || !settingsResult.settings) {
    return {
      success: false,
      loans: [],
      message: settingsResult.message || '保存済み設定の読み込みに失敗しました'
    };
  }
  _sweepStalePreparations();
  const rows = db.prepare('SELECT * FROM active_loans ORDER BY rowid ASC').all();
  // 延滞判定は getLoanDeadline / isOverdueLoan の単一実装を使う（画面ごとに
  // 別の式を持つと、ボード・管理画面・キオスクで延滞の見え方がずれるため）。
  const settings = settingsResult.settings;
  const now = new Date();
  const loans = rows.map(r => {
    const base = {
      id: r.id,
      name: r.name,
      grade: r.grade || '',
      className: r.class_name || '',
      attendanceNumber: r.attendance_number || '',
      email: normalizeEmail(r.email),
      deviceId: r.device_id,
      returnVerifyRequired: Number(r.return_verify_required) === 1,
      returnIdentityAvailable: !r.dob && !!(r.grade && r.class_name && r.attendance_number && r.email),
      unlockAuthorized: Number(r.unlock_authorized) === 1,
      isPrepared: !db.prepare('SELECT 1 FROM history WHERE id = ?').get(r.id),
      // 本人確認まで進んだのに返却が確定していない記録（＝返却手続き中）。
      // 管理画面で「普通の貸出中」と区別して気づけるようにする。
      returnVerifiedAt: r.return_verified_at ? _safeISO(r.return_verified_at) : '',
      checkoutTime: r.checkout_time ? _safeISO(r.checkout_time) : '',
      sessionId: r.session_id || ''
    };
    const due = getLoanDeadline(base, settings);
    base.dueTime = due ? due.toISOString() : '';
    base.overdue = isOverdueLoan(base, settings, now);
    return base;
  });
  return { success: true, loans };
}

function _isReturnVerificationRequired(loan, settings) {
  return !!loan && !!settings && settings.returnVerify === true
    && Number(loan.return_verify_required) === 1;
}

function saveUsageRating({ loanId, rating } = {}) {
  if (typeof loanId !== 'string' || !loanId) {
    return { success: false, message: '記録IDが不足しています' };
  }
  if (!Number.isInteger(rating) || rating < 1 || rating > 3) {
    return { success: false, message: '評価を選択してください' };
  }

  const row = db.prepare(`
    SELECT user_rating, return_time, status FROM history WHERE id = ?
  `).get(loanId);
  if (!row) return { success: false, message: '貸出記録が見つかりません' };
  if (!row.return_time || !['返却済', '延滞返却'].includes(row.status)) {
    return { success: false, message: '返却完了後に評価できます' };
  }
  if (row.user_rating !== null && row.user_rating !== undefined) {
    return row.user_rating === rating
      ? { success: true, userRating: row.user_rating }
      : { success: false, message: 'この貸出は評価済みです' };
  }

  const result = db.prepare(`
    UPDATE history SET user_rating = ? WHERE id = ? AND user_rating IS NULL
  `).run(rating, loanId);
  if (result.changes !== 1) {
    return { success: false, message: '評価を保存できませんでした。もう一度お試しください' };
  }
  return { success: true, userRating: rating };
}

function getHistory() {
  const rows = db.prepare('SELECT * FROM history ORDER BY rowid DESC').all(); // 新しい順
  const history = rows.map(r => ({
    id: r.id,
    name: r.name,
    grade: r.grade || '',
    className: r.class_name || '',
    attendanceNumber: r.attendance_number || '',
    email: normalizeEmail(r.email),
    deviceId: r.device_id,
    dob: r.dob,
    checkoutTime: r.checkout_time ? _safeISO(r.checkout_time) : '',
    sessionId: r.session_id || '',
    returnTime: r.return_time ? _safeISO(r.return_time) : '',
    status: r.status,
    userRating: r.user_rating == null ? null : Number(r.user_rating)
  }));
  return { success: true, history };
}

function getLendingAnalyticsSummary(from, to) {
  if (!_isValidDateOnly(from) || !_isValidDateOnly(to) || from > to) {
    throw new Error('貸出分析の集計期間が正しくありません');
  }
  // The board uses Japanese calendar days; persisted timestamps are UTC.
  const tokyoStart = value => new Date(`${value}T00:00:00.000+09:00`);
  const rangeStart = tokyoStart(from).toISOString();
  const rangeEndDate = tokyoStart(to);
  rangeEndDate.setUTCDate(rangeEndDate.getUTCDate() + 1);
  const rangeEnd = rangeEndDate.toISOString();
  const loans = db.prepare(`
    SELECT strftime('%Y-%m', checkout_time, '+9 hours') AS month, COUNT(*) AS count
    FROM history
    WHERE checkout_time >= ? AND checkout_time < ?
    GROUP BY month
  `).all(rangeStart, rangeEnd);
  const returns = db.prepare(`
    SELECT strftime('%Y-%m', return_time, '+9 hours') AS month,
      COUNT(*) AS returnedLoans,
      SUM(CASE WHEN status = '延滞返却' THEN 1 ELSE 0 END) AS overdueReturns
    FROM history
    WHERE return_time <> '' AND status <> '貸出中' AND return_time >= ? AND return_time < ?
    GROUP BY month
  `).all(rangeStart, rangeEnd);
  const failures = db.prepare(`
    SELECT substr(reported_at, 1, 7) AS month, COUNT(DISTINCT device_id) AS failureDevices
    FROM failures
    WHERE reported_at >= ? AND reported_at < ?
    GROUP BY month
  `).all(rangeStart, rangeEnd);

  return summarizeLendingActivity({
    from,
    to,
    loans,
    returns,
    failures,
    deviceCount: ALL_DEVICES.length
  });
}

function getGradeClassUsageSummary(from, to) {
  if (!_isValidDateOnly(from) || !_isValidDateOnly(to) || from > to) {
    throw new Error('学年・学級別利用状況の集計期間が正しくありません');
  }
  const rangeStart = `${from}T00:00:00.000Z`;
  const rangeEnd = new Date(new Date(`${to}T00:00:00.000Z`).getTime() + 86400000).toISOString();
  return db.prepare(`
    SELECT
      substr(checkout_time, 1, 7) AS month,
      COALESCE(NULLIF(TRIM(grade), ''), '未設定') AS grade,
      COALESCE(NULLIF(TRIM(class_name), ''), '未設定') AS className,
      COUNT(*) AS checkoutCount,
      COUNT(DISTINCT NULLIF(TRIM(attendance_number), '')) AS borrowerCount,
      SUM(CASE WHEN return_time <> '' THEN 1 ELSE 0 END) AS returnedCount,
      SUM(CASE WHEN status = '延滞返却' THEN 1 ELSE 0 END) AS overdueReturnCount
    FROM history
    WHERE checkout_time >= ? AND checkout_time < ?
    GROUP BY month, grade, className
    ORDER BY month DESC, grade, className
  `).all(rangeStart, rangeEnd);
}

function clearData({ passcode, target } = {}) {
  const check = verifyPasscodeWithLockout(passcode);
  if (!check.ok) return { success: false, message: check.message };

  if (target !== 'active' && target !== 'history') {
    return { success: false, message: '無効なターゲットです' };
  }

  // バグ修正: どちらのターゲットでも「貸出中」の記録が残っている状態での
  // 削除を許可していたため、履歴を消すと返却処理が永久に失敗し
  // (returnComplete は history の行が無いと active_loans を消せない)、
  // 貸出中だけを消すと history 側の行が「貸出中」のまま戻せなくなる。
  // どちらかが孤立状態になるのを防ぐため、貸出中の記録がある間は
  // 処理させず、管理者に「返却 or 強制返却」を先に求める。
  const clear = db.transaction(() => {
    const activeCount = db.prepare('SELECT COUNT(*) c FROM active_loans').get().c;
    if (activeCount > 0) {
      return {
        success: false,
        message: `貸出中の記録が${activeCount}件あるため削除できません。`
          + '先に全生徒を返却させるか、管理画面の「強制返却」で終了させてください'
      };
    }

    if (target === 'active') {
      db.prepare('DELETE FROM active_loans').run();
      db.prepare(`
        INSERT INTO sync_state (id, last_nonempty_count, empty_sync_blocked)
        VALUES (1, 0, 0)
        ON CONFLICT(id) DO UPDATE SET last_nonempty_count = 0, empty_sync_blocked = 0
      `).run();
    } else {
      db.prepare('DELETE FROM history').run();
      db.prepare(`
        INSERT INTO sync_state (id, last_nonempty_count, empty_sync_blocked, pending_history_replace)
        VALUES (1, 0, 0, 1)
        ON CONFLICT(id) DO UPDATE SET
          last_nonempty_count = 0,
          empty_sync_blocked = 0,
          pending_history_replace = 1
      `).run();
    }
    return { success: true, message: 'データを初期化しました' };
  });
  return clear.immediate();
}

function _restrictionExpiryDate(value) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value || '')) {
    const [year, month, day] = value.split('-').map(Number);
    const date = new Date(year, month - 1, day, 23, 59, 59, 999);
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
    return date;
  }
  const date = new Date(value || '');
  return Number.isNaN(date.getTime()) ? null : date;
}

function _restrictionExpiryLabel(value) {
  const date = _restrictionExpiryDate(value);
  if (!date) return '';
  const dateLabel = `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
  return /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? dateLabel
    : `${dateLabel} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

// ブラックリスト照合。期限切れの登録は照会のたびに自動削除される(GASと同じ)。
function isBlacklisted(name, email) {
  const now = new Date();
  const rows = db.prepare('SELECT * FROM blacklist').all();
  const nName = normalizeName(name);

  const matches = [];
  const expiredRowIds = [];

  for (const row of rows) {
    const bEmail = normalizeEmail(row.email);
    const bName = normalizeName(row.name);
    const expiry = row.expiry;

    if (expiry && expiry !== 'PERMANENT') {
      const expiryDate = _restrictionExpiryDate(expiry);
      if (expiryDate && expiryDate < now) {
        expiredRowIds.push(row.row_id);
        continue;
      }
    }

    let match = false;
    if (email && bEmail) {
      match = normalizeEmail(email) === bEmail;
    } else if (nName && bName) {
      match = nName === bName;
    }
    if (match) matches.push(row);
  }

  if (expiredRowIds.length > 0) {
    const del = db.prepare('DELETE FROM blacklist WHERE row_id = ?');
    const tx = db.transaction((ids) => { ids.forEach(id => del.run(id)); });
    tx(expiredRowIds);
  }

  if (matches.length) {
    const permanent = matches.some(row => row.expiry === 'PERMANENT');
    const finiteExpiries = matches.map(row => ({
      value: row.expiry,
      date: _restrictionExpiryDate(row.expiry)
    })).filter(item => item.date && item.date > now)
      .sort((a, b) => b.date - a.date);
    const reasons = Array.from(new Set(matches.map(row => String(row.reason || '').trim()).filter(Boolean)));
    const deadline = permanent
      ? '期限: 無期限'
      : finiteExpiries.length
        ? `貸出再開予定: ${_restrictionExpiryLabel(finiteExpiries[0].value)}`
        : matches.some(row => row.expiry)
          ? `貸出再開予定: ${_restrictionExpiryLabel(matches.find(row => row.expiry).expiry) || '期限を確認できません'}`
          : '期限: 未設定（管理者に確認してください）';
    return [
      '現在、ブラックリスト登録により端末を借りられません。',
      reasons.length ? `理由: ${reasons.join('、')}` : '理由: 管理者による貸出制限',
      deadline
    ].join('\n');
  }

  const users = db.prepare('SELECT email, name, restricted_until FROM users WHERE restricted_until != ?')
    .all('');
  for (const user of users) {
    const userEmail = normalizeEmail(user.email);
    const userName = normalizeName(user.name);
    const matches = email && userEmail
      ? normalizeEmail(email) === userEmail
      : !!nName && nName === userName;
    if (!matches) continue;

    const until = user.restricted_until || '';
    if (until === 'PERMANENT') {
      return '理由: 延滞による累積制限\n貸出再開予定: 無期限（管理者による解除まで）';
    }
    const date = _restrictionExpiryDate(until);
    if (!date || date <= now) continue;
    return `理由: 延滞による個人貸出停止\n貸出再開予定: ${_restrictionExpiryLabel(until)}まで`;
  }

  return null;
}

// 借りた本人・返した本人への確認メールをキューに積む。
// 宛先メールアドレスが無い(名前のみで貸出した)場合は何もしない。
// 設定でOFFにしている場合も何もしない。この関数自体は例外を投げない
// (呼び出し元の貸出・返却処理を絶対に失敗させないため)。
function _enqueueUserEmail(kind, { name, email, deviceId, checkoutTime, returnTime, isLate }) {
  try {
    const normalizedEmail = normalizeEmail(email);
    if (!normalizedEmail) return; // 送り先が無い

    const settings = _getSettingsOrThrow();
    if (kind === 'checkout' && settings.notifyUserOnCheckout === false) return;
    if (kind === 'return' && settings.notifyUserOnReturn === false) return;

    emailQueue.enqueue(kind, {
      name: name || '',
      email: normalizedEmail,
      deviceId: deviceId || '',
      checkoutTime: checkoutTime || '',
      returnTime: returnTime || '',
      isLate: !!isLate
    });
  } catch (e) {
    console.error(`[_enqueueUserEmail] ${kind}確認メールのキュー登録でエラー(貸出・返却処理には影響ありません): ` + e.message);
  }
}

function _normalizeStudentInfo(params, settings) {
  const grade = String(params.grade || '').trim();
  const className = String(params.className || '').trim();
  const rawAttendance = String(params.attendanceNumber || '').trim();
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
  const classOptions = Array.isArray(settings.classOptions) ? settings.classOptions.map(value => String(value).trim()) : [];
  if (!classOptions.includes(className)) {
    return { success: false, message: '学級の選択内容が現在の設定と一致しません' };
  }
  if (!/^\d{1,2}$/.test(rawAttendance)) {
    return { success: false, message: '出席番号は1〜99の数字で入力してください' };
  }
  const attendanceValue = Number(rawAttendance);
  if (!Number.isInteger(attendanceValue) || attendanceValue < 1 || attendanceValue > 99) {
    return { success: false, message: '出席番号は1〜99の数字で入力してください' };
  }
  return { success: true, grade, className, attendanceNumber: String(attendanceValue).padStart(2, '0') };
}

// 貸出の2段階方式（仮登録）。確認画面で内容を確定した時点で active_loans へ
// 仮予約として即時書き込み、貸出番号(loanId)と割当端末(deviceId)を返す。
// 本登録(checkoutCommit)は扉が閉まったタイミングで行う。
// 以前はここが実装されておらず LOGAL_ACTIONS 経由で「不明なアクション」と
// 判定され、貸出フローが常に失敗していた。GASの checkoutPrepare と同じ
// 意味論で、ローカルSQLiteに直接反映する（解錠許可の照合は server.js が
// この仮予約を参照する）。
function checkoutPrepare(params) {
  _sweepStalePreparations();
  processOverdueLoans();
  const blockMsg = _modeBlockMessage('checkout');
  if (blockMsg) return { success: false, message: blockMsg };
  const cutoffMsg = getCheckoutCutoffMessage();
  if (cutoffMsg) return { success: false, message: cutoffMsg };

  const { name, email, dob, sessionId } = params || {};
  const settings = _getSettingsOrThrow();
  const studentInfo = _normalizeStudentInfo(params || {}, settings);
  if (!studentInfo.success) return studentInfo;
  const directEmailMode = settings.checkoutFields === 'email_dob_manual';
  const normalizedEmail = normalizeEmail(email);
  const storedEmail = normalizedEmail;
  const returnVerifyRequired = settings.returnVerify === true ? 1 : 0;
  const normalizedDob = settings.returnVerifyMethod === 'student_email' ? '' : (dob ? normalizeDob(dob) : '');
  if (returnVerifyRequired && settings.returnVerifyMethod !== 'student_email' && !normalizedDob) {
    return { success: false, message: '生年月日を正しく入力してください' };
  }
  const checkoutName = directEmailMode && !returnVerifyRequired ? normalizedEmail : String(name || '').trim();
  const emailRequired = directEmailMode || settings.checkoutFields === 'all'
    || settings.checkoutFields === 'email_dob'
    || (returnVerifyRequired && settings.returnVerifyMethod === 'student_email');
  if (emailRequired) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail) || normalizedEmail.length > 254) {
      return { success: false, message: '正しいメールアドレスを入力してください' };
    }
  }
  const nameRequired = settings.checkoutFields === 'all' || settings.checkoutFields === 'name'
    || (returnVerifyRequired && settings.returnVerifyMethod === 'student_email');
  if (nameRequired && !checkoutName) {
    return { success: false, message: '名前を入力してください' };
  }
  if (!checkoutName && !email) return { success: false, message: '名前またはメールアドレスが必要です' };

  const blacklistReason = isBlacklisted(checkoutName, normalizedEmail || email);
  if (blacklistReason) return { success: false, message: '【貸出制限】' + blacklistReason };

  return db.transaction(() => {
    const nName = normalizeName(checkoutName);
    const activeRows = db.prepare('SELECT * FROM active_loans').all();
    for (const row of activeRows) {
      const existingEmail = normalizeEmail(row.email);
      const existingName = normalizeName(row.name);
      if (normalizedEmail && existingEmail && existingEmail === normalizedEmail) {
        return { success: false, message: `あなたはすでに端末を借りています（端末: ${row.device_id}）。1人1台までです。` };
      }
      if ((!normalizedEmail || !existingEmail) && nName && existingName === nName) {
        return { success: false, message: `あなたはすでに端末を借りています（端末: ${row.device_id}）。1人1台までです。` };
      }
    }

    const used = new Set(activeRows.map(r => r.device_id));
    const failed = getFailedDevices();
    const free = ALL_DEVICES.filter(d => !used.has(d) && !failed.has(d));
    if (free.length === 0) {
      const msg = failed.size > 0 ? '現在利用可能な端末がありません（貸出中または故障中）。' : '現在すべての端末が貸出中です。';
      return { success: false, message: msg };
    }

    const deviceId = _pickBestDevice(free);
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO active_loans (id, name, grade, class_name, attendance_number, email, device_id, dob, checkout_time, session_id, return_verify_required)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, checkoutName, studentInfo.grade, studentInfo.className, studentInfo.attendanceNumber,
      storedEmail, deviceId, normalizedDob, now, sessionId || '', returnVerifyRequired);

    return { success: true, loanId: id, deviceId };
  }).immediate();
}

function checkoutCancel({ loanId, sessionId } = {}) {
  if (!loanId || !sessionId) return { success: false, message: '貸出予約の識別情報が不足しています' };
  return db.transaction(() => {
    const row = db.prepare('SELECT id, session_id FROM active_loans WHERE id = ?').get(loanId);
    if (!row) return { success: true, message: '貸出予約は既に解除されています' };
    if (row.session_id !== sessionId) return { success: false, message: 'この貸出予約を解除する権限がありません' };
    if (db.prepare('SELECT 1 FROM history WHERE id = ?').get(loanId)) {
      return { success: false, message: '確定済みの貸出は予約解除できません' };
    }
    const unlock = db.prepare('SELECT unlock_authorized FROM active_loans WHERE id = ?').get(loanId);
    if (unlock && Number(unlock.unlock_authorized) === 1) {
      return { success: false, message: '解錠を試みた貸出予約は安全のため解除できません。管理者に確認してください。' };
    }
    db.prepare('DELETE FROM active_loans WHERE id = ?').run(loanId);
    return { success: true, message: '貸出予約を解除しました' };
  }).immediate();
}

function markCheckoutUnlockAuthorized({ loanId, deviceId } = {}) {
  if (!loanId || !deviceId) return { success: false, message: '貸出予約の識別情報が不足しています' };
  const result = db.prepare(`
    UPDATE active_loans SET unlock_authorized = 1
    WHERE id = ? AND device_id = ?
  `).run(loanId, deviceId);
  if (result.changes === 1) return { success: true };
  return { success: false, message: '解錠対象の貸出予約が見つかりません' };
}

function authorizeReturnUnlock({ loanId, deviceId } = {}) {
  const blockMsg = _modeBlockMessage('return');
  if (blockMsg) return { success: false, message: blockMsg };
  if (!loanId || !deviceId) return { success: false, message: '返却記録の識別情報が不足しています' };

  const settings = _getSettingsOrThrow();
  const loan = db.prepare(`
    SELECT active.return_verify_required, active.return_verified_at,
      history.status, history.return_time
    FROM active_loans active
    INNER JOIN history ON history.id = active.id AND history.device_id = active.device_id
    WHERE active.id = ? AND active.device_id = ?
  `).get(loanId, deviceId);
  if (!loan) return { success: false, message: '返却する貸出記録を確認できませんでした' };
  if (loan.status !== '貸出中' || loan.return_time) {
    return { success: false, message: 'この貸出記録は返却できる状態ではありません' };
  }
  if (_isReturnVerificationRequired(loan, settings) && !loan.return_verified_at) {
    return { success: false, message: '返却前に本人確認を完了してください' };
  }
  return { success: true };
}

// 貸出の2段階方式（本登録）。checkoutPrepare で作った仮予約を貸出記録
// (history)として確定する。扉が閉まった時点で呼ばれ、手動完了フロー等で
// 再試行されても2重登録にならないよう冪等に実装する
// （historyに既に存在すれば何もせず成功を返す）。
function checkoutCommit(params) {
  const { loanId } = params || {};
  if (!loanId) return { success: false, message: 'loanIdが必要です' };

  const row = db.prepare('SELECT * FROM active_loans WHERE id = ?').get(loanId);
  if (!row) {
    // 仮予約が見当たらない場合も、既に確定済み(history側に存在)なら
    // 再試行として成功扱いにする（扉閉監視→手動完了の再試行フロー用）。
    const committed = db.prepare('SELECT id FROM history WHERE id = ?').get(loanId);
    if (committed) return { success: true };
    return { success: false, message: '貸出予約が見つかりません。もう一度操作してください。' };
  }
  if (!params.adminRecovery && String(params.sessionId || '') !== String(row.session_id || '')) {
    return { success: false, message: 'この貸出予約を確定する権限がありません' };
  }
  if (Number(row.unlock_authorized) !== 1) {
    return { success: false, message: '解錠を確認できないため貸出を確定できません。管理者に確認してください。' };
  }

  const result = db.transaction(() => {
    const existing = db.prepare('SELECT id FROM history WHERE id = ?').get(loanId);
    let inserted = false;
    if (!existing) {
      inserted = true;
      db.prepare(`
        INSERT INTO history (id, name, grade, class_name, attendance_number, email, device_id, dob, checkout_time, session_id, return_time, return_verify_required, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, '貸出中')
      `).run(row.id, row.name, row.grade || '', row.class_name || '', row.attendance_number || '',
        row.email || '', row.device_id, row.dob || '', row.checkout_time, row.session_id || '',
        row.return_verify_required ? 1 : 0);
    }
    return { success: true, inserted, loanId: row.id, deviceId: row.device_id, name: row.name, email: row.email || '', checkoutTime: row.checkout_time };
  }).immediate();

  // 再試行(既に確定済み)の場合は確認メールを二重に積まない
  if (result.success && result.inserted) {
    _enqueueUserEmail('checkout', {
      name: result.name,
      email: result.email,
      deviceId: result.deviceId,
      checkoutTime: result.checkoutTime
    });
  }

  return result;
}

// 一括版(即時貸出)。確認画面を挟まない1ステップ方式。
function checkout(params) {
  _sweepStalePreparations();
  processOverdueLoans();
  const blockMsg = _modeBlockMessage('checkout');
  if (blockMsg) return { success: false, message: blockMsg };
  const cutoffMsg = getCheckoutCutoffMessage();
  if (cutoffMsg) return { success: false, message: cutoffMsg };

  const { name, email, dob, deviceId, sessionId } = params;
  const settings = _getSettingsOrThrow();
  const studentInfo = _normalizeStudentInfo(params || {}, settings);
  if (!studentInfo.success) return studentInfo;
  const directEmailMode = settings.checkoutFields === 'email_dob_manual';
  const normalizedEmail = normalizeEmail(email);
  const storedEmail = normalizedEmail;
  const checkoutName = directEmailMode && settings.returnVerify !== true
    ? normalizedEmail
    : String(name || '').trim();
  const returnVerifyRequired = settings.returnVerify === true ? 1 : 0;
  const normalizedDob = settings.returnVerifyMethod === 'student_email' ? '' : (dob ? normalizeDob(dob) : '');
  if (returnVerifyRequired && settings.returnVerifyMethod !== 'student_email' && !normalizedDob) {
    return { success: false, message: '生年月日を正しく入力してください' };
  }
  const emailRequired = directEmailMode || settings.checkoutFields === 'all'
    || settings.checkoutFields === 'email_dob'
    || (returnVerifyRequired && settings.returnVerifyMethod === 'student_email');
  const nameRequired = settings.checkoutFields === 'all' || settings.checkoutFields === 'name'
    || (returnVerifyRequired && settings.returnVerifyMethod === 'student_email');
  if ((!checkoutName && !email) || !deviceId) return { success: false, message: '名前またはメールアドレスが必要です' };
  if (nameRequired && !checkoutName) return { success: false, message: '名前を入力してください' };
  if (emailRequired
    && (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail) || normalizedEmail.length > 254)) {
    return { success: false, message: '正しいメールアドレスを入力してください' };
  }
  if (!ALL_DEVICES.includes(deviceId)) return { success: false, message: '端末番号が不正です: ' + deviceId };

  const blacklistReason = isBlacklisted(checkoutName, storedEmail);
  if (blacklistReason) return { success: false, message: '【貸出制限】' + blacklistReason + '\n詳細は管理者に確認してください。' };

  const failed = getFailedDevices();
  if (failed.has(deviceId)) return { success: false, message: 'その端末は現在故障中のため貸出できません。他の端末を選択してください。' };

  const result = db.transaction(() => {
    const nName = normalizeName(checkoutName);
    const activeRows = db.prepare('SELECT * FROM active_loans').all();
    for (const row of activeRows) {
      const existingEmail = normalizeEmail(row.email);
      const existingName = normalizeName(row.name);
      if (normalizedEmail && existingEmail && existingEmail === normalizedEmail) {
        return { success: false, message: `あなたはすでに端末を借りています（端末: ${row.device_id}）。1人1台までです。` };
      }
      if ((!normalizedEmail || !existingEmail) && nName && existingName === nName) {
        return { success: false, message: `あなたはすでに端末を借りています（端末: ${row.device_id}）。1人1台までです。` };
      }
      if (row.device_id === deviceId) {
        return { success: false, message: 'その端末は現在使用中です。再度「貸出」から操作してください。' };
      }
    }

    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    const sId = sessionId || '';

    db.prepare(`
      INSERT INTO active_loans (id, name, grade, class_name, attendance_number, email, device_id, dob, checkout_time, session_id, return_verify_required)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, checkoutName, studentInfo.grade, studentInfo.className, studentInfo.attendanceNumber,
      storedEmail, deviceId, normalizedDob, now, sId, returnVerifyRequired);

    db.prepare(`
      INSERT INTO history (id, name, grade, class_name, attendance_number, email, device_id, dob, checkout_time, session_id, return_time, return_verify_required, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, '貸出中')
    `).run(id, checkoutName, studentInfo.grade, studentInfo.className, studentInfo.attendanceNumber,
      storedEmail, deviceId, normalizedDob, now, sId, returnVerifyRequired);

    return { success: true, loanId: id, deviceId, name: checkoutName, email: storedEmail, checkoutTime: now };
  }).immediate();

  if (result.success) {
    _enqueueUserEmail('checkout', {
      name: result.name,
      email: result.email,
      deviceId: result.deviceId,
      checkoutTime: result.checkoutTime
    });
  }

  return { success: result.success, message: result.message, loanId: result.loanId, deviceId: result.deviceId };
}

function checkoutAuto(params) {
  processOverdueLoans();
  const blockMsg = _modeBlockMessage('checkout');
  if (blockMsg) return { success: false, message: blockMsg };

  const used = new Set(db.prepare('SELECT device_id FROM active_loans').all().map(r => r.device_id));
  const failed = getFailedDevices();
  const free = ALL_DEVICES.filter(d => !used.has(d) && !failed.has(d));
  if (free.length === 0) return { success: false, message: '現在すべての端末が貸出中です。返却されるまでお待ちください。' };

  return checkout(Object.assign({}, params, { deviceId: _pickBestDevice(free) }));
}

function returnVerify({ loanId, dob, grade, className, attendanceNumber, email } = {}) {
  const blockMsg = _modeBlockMessage('return');
  if (blockMsg) return { success: false, message: blockMsg };
  if (!loanId) return { success: false, message: '貸出記録IDが不足しています' };

  // 本人確認の要否はサーバー側の設定で確定させる。
  // 生徒画面の js/app.js は returnVerify がOFFのとき dob に 'SKIP' を
  // 送ってくるが、以往はサーバーの設定を見ずに 'SKIP' をそのまま信用して
  // 照合をスキップしていた。そのため、本人確認を「ON」にしている運用でも
  // API 直叩き（または生徒画面側の細工）で生年月日照合を回避できていた。
  const settings = _getSettingsOrThrow();
  return db.transaction(() => {
    const row = db.prepare('SELECT * FROM active_loans WHERE id = ?').get(loanId);
    if (!row) return { success: false, message: '貸出記録が見つかりません' };
    const verifyRequired = _isReturnVerificationRequired(row, settings);
    if (verifyRequired) {
      const recordDob = normalizeDob(row.dob);
      const hasStudentIdentity = row.grade && row.class_name && row.attendance_number && row.email;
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
        const identityMatches = String(grade || '').trim() === String(row.grade).trim()
          && String(className || '').trim() === String(row.class_name).trim()
          && normalizedAttendance === String(row.attendance_number).trim()
          && normalizeEmail(email) === normalizeEmail(row.email);
        if (!identityMatches) {
          return { success: false, message: '入力内容が貸出時の情報と一致しません。もう一度確認してください' };
        }
      } else {
        return { success: false, message: 'この貸出記録には本人確認情報がありません。管理者にお知らせください' };
      }
      db.prepare('UPDATE active_loans SET return_verified_at = ? WHERE id = ?')
        .run(new Date().toISOString(), loanId);
    }

    if (!db.prepare('SELECT 1 FROM history WHERE id = ?').get(loanId)) {
      if (Number(row.unlock_authorized) !== 1) {
        return { success: false, message: '扉の解錠を確認できない貸出予約です。管理者にお知らせください' };
      }
      db.prepare(`
        INSERT INTO history (id, name, grade, class_name, attendance_number, email, device_id, dob, checkout_time, session_id,
          return_time, return_verify_required, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, '貸出中')
      `).run(row.id, row.name, row.grade || '', row.class_name || '', row.attendance_number || '',
        row.email || '', row.device_id, row.dob || '', row.checkout_time, row.session_id || '',
        Number(row.return_verify_required) === 1 ? 1 : 0);
    }

    return {
      success: true,
      loan: {
        id: row.id,
        name: row.name,
        grade: row.grade || '',
        className: row.class_name || '',
        attendanceNumber: row.attendance_number || '',
        email: normalizeEmail(row.email),
        deviceId: row.device_id,
        checkoutTime: _safeISO(row.checkout_time)
      }
    };
  }).immediate();
}

function processOverdue(name, email, settings, now = new Date()) {
  const nName = normalizeName(name);
  const nEmail = normalizeEmail(email);
  const rows = db.prepare('SELECT * FROM users').all();
  let user = null;
  const expiredRowIds = [];
  const nowTs = now.getTime();

  for (const row of rows) {
    const rowEmail = normalizeEmail(row.email);
    const rowName = normalizeName(row.name);
    let match = false;
    if (nEmail && rowEmail && nEmail === rowEmail) match = true;
    if (!match && !nEmail && !rowEmail && nName && rowName && nName === rowName) match = true;

    // 一致行はここで確定させる。ただし break すると後ろの行が期限切れ判定の
    // 走査対象から外れ、「他の生徒の期限切れ記録を削除する」処理が一致行の
    // 直後にあるさで止まってしまうため、走査は最後まで行う。
    if (match && !user) user = row;

    // 期限切れの登録は削除候補に集める。
    // バグ修正: users テーブルに expiry 列は存在しない（正しくは
    // restricted_until）。row.expiry は常に undefined だったため、
    // 制限期限を過ぎたユーザー行が削除されずに永久に残っていた。
    const expiry = row.restricted_until;
    if (expiry && expiry !== 'PERMANENT') {
      const expiryDate = new Date(expiry);
      if (!isNaN(expiryDate) && expiryDate.getTime() < nowTs) {
        // 今回延滞処理の対象になった行本人はこの直後に UPDATE する。
        // 先に削除されると UPDATE が 0 件で消え、延滞回数が保存されない
        // ため削除対象から除外する（期限切れの表示値は下の UPDATE で
        // 空に戻すので、管理画面の「貸出制限期限」も放置されない）。
        if (!match) expiredRowIds.push(row.row_id);
      }
    }
  }

  // 期限切れのユーザー行を削除
  if (expiredRowIds.length > 0) {
    const del = db.prepare('DELETE FROM users WHERE row_id = ?');
    db.transaction((ids) => { ids.forEach(id => del.run(id)); })(expiredRowIds);
  }

  const threshold = Math.max(1, _clampSettingInt(settings.blThreshold, 1, 99, DEFAULT_SETTINGS.blThreshold));
  let overdueCount = user ? (Number(user.overdue_count) || 0) : 0;
  let penaltyCount = user ? (Number(user.penalty_count) || 0) : 0;

  // 旧実装はペナルティ発生時に overdue_count を 0 に戻していたため、
  // 「延滞回数0回・ペナルティ1回」という不自然な表示になっていた。
  // 過去の記録はペナルティ回数×しきい値まで延滞していたとみなして累計へ戻す。
  if (user && overdueCount === 0 && penaltyCount > 0) {
    overdueCount = penaltyCount * threshold;
  }
  overdueCount++;
  const individualRestrictionUntil = _automaticRestrictionExpiry(now, 1);
  const oneMonthRestriction = individualRestrictionUntil.toISOString();

  if (!user) {
    const info = db.prepare(`
      INSERT INTO users (email, name, overdue_count, penalty_count, restricted_until)
      VALUES (?, ?, ?, ?, ?)
    `).run(email || '', name, overdueCount, penaltyCount, oneMonthRestriction);
    user = { row_id: info.lastInsertRowid };
  } else {
    // 延滞に対する1カ月の制限を設定し、既存のより長い制限は維持する。
    let keepRestriction = user.restricted_until || '';
    if (keepRestriction && keepRestriction !== 'PERMANENT') {
      const d = new Date(keepRestriction);
      if (!isNaN(d) && d.getTime() < nowTs) keepRestriction = '';
    }
    if (keepRestriction !== 'PERMANENT' &&
      (!keepRestriction || new Date(keepRestriction).getTime() < individualRestrictionUntil.getTime())) {
      keepRestriction = oneMonthRestriction;
    }
    db.prepare('UPDATE users SET overdue_count = ?, restricted_until = ? WHERE row_id = ?')
      .run(overdueCount, keepRestriction, user.row_id);
  }

  let globalSuspensionDays = 0;
  if (settings.overdueGlobalSuspensionEnabled !== false) {
    globalSuspensionDays = _clampSettingInt(
      settings.overdueGlobalSuspensionDays,
      1,
      365,
      DEFAULT_SETTINGS.overdueGlobalSuspensionDays
    );
    const proposedGlobalUntil = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() + 1 + globalSuspensionDays
    );
    const settingsRow = db.prepare('SELECT data_json FROM settings WHERE id = 1').get();
    const storedSettings = settingsRow ? JSON.parse(settingsRow.data_json) : {};
    const currentGlobalUntil = Date.parse(storedSettings.overdueLendingSuspendedUntil || '');
    if (!Number.isFinite(currentGlobalUntil) || currentGlobalUntil < proposedGlobalUntil.getTime()) {
      storedSettings.overdueLendingSuspendedUntil = proposedGlobalUntil.toISOString();
      db.prepare(`
        INSERT INTO settings (id, data_json, updated_at, updated_by) VALUES (1, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json,
          updated_at = excluded.updated_at, updated_by = excluded.updated_by
      `).run(
        JSON.stringify(Object.assign({}, DEFAULT_SETTINGS, storedSettings)),
        now.toISOString(),
        '延滞による自動貸出停止'
      );
    }
  }

  let restrictionPeriod = '1か月間';
  // 延滞回数は累計のまま保持し、しきい値に到達するたびにペナルティを加算する。
  // 例: しきい値10回なら 10回目で1回目、20回目で2回目のペナルティ。
  if (overdueCount >= threshold * (penaltyCount + 1)) {
    penaltyCount++;
    const durationMonths = _clampSettingInt(settings.blDuration, 1, 12, DEFAULT_SETTINGS.blDuration);
    let finalDuration = durationMonths;
    let isPermanent = false;

    if (penaltyCount > 1) {
      if (settings.blReoffense === 'permanent') isPermanent = true;
      else finalDuration = durationMonths * 2;
    }
    restrictionPeriod = isPermanent ? '無期限' : `${finalDuration}か月間`;

    const expiry = _automaticRestrictionExpiry(now, finalDuration);
    const expiryIso = expiry.toISOString();

    db.prepare(`
      UPDATE users SET overdue_count = ?, penalty_count = ?, restricted_until = ?
      WHERE row_id = ?
    `).run(
      overdueCount,
      penaltyCount,
      isPermanent ? 'PERMANENT' : (new Date(expiryIso).getTime() > Date.parse(oneMonthRestriction) ? expiryIso : oneMonthRestriction),
      user.row_id
    );

    db.prepare(`
      INSERT INTO blacklist (email, name, reason, created_at, expiry, violations)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      email || '',
      name || '',
      `無断延滞 ${overdueCount}回累積による自動登録`,
      new Date().toISOString(),
      isPermanent ? 'PERMANENT' : expiryIso,
      penaltyCount
    );
  }

  const updatedUser = db.prepare('SELECT restricted_until FROM users WHERE row_id = ?').get(user.row_id);
  return {
    restrictedUntil: updatedUser ? updatedUser.restricted_until || '' : '',
    restrictionPeriod,
    globalSuspensionDays
  };
}

function _getOverdueRestrictionPeriod(user, settings) {
  if (!user) return '';
  if (user.restricted_until === 'PERMANENT') return '無期限';
  const overdueCount = Number(user.overdue_count) || 0;
  const penaltyCount = Number(user.penalty_count) || 0;

  // ペナルティ未発生なら、延滞1回につき1か月の制限。
  if (penaltyCount === 0 && overdueCount > 0) return '1か月間';

  const durationMonths = _clampSettingInt(settings.blDuration, 1, 12, DEFAULT_SETTINGS.blDuration);
  if (penaltyCount > 1 && settings.blReoffense === 'permanent') return '無期限';
  return `${penaltyCount > 1 ? durationMonths * 2 : durationMonths}か月間`;
}

function processOverdueLoans(now = new Date()) {
  const settings = _getSettingsOrThrow();
  const rows = db.prepare(`
    SELECT active.*
    FROM active_loans active
    INNER JOIN history ON history.id = active.id
    WHERE active.overdue_processed_at = ''
  `).all();
  const dueRows = rows.filter(loan => isOverdueLoan(loan, settings, now));
  if (!dueRows.length) return { processed: 0 };

  const processedAt = now.toISOString();
  let processedCount = 0;
  db.transaction(() => {
    for (const loan of dueRows) {
      const current = db.prepare('SELECT overdue_processed_at FROM active_loans WHERE id = ?').get(loan.id);
      if (!current || current.overdue_processed_at) continue;
      processOverdue(loan.name, loan.email, settings, now);
      db.prepare('UPDATE active_loans SET overdue_processed_at = ? WHERE id = ?')
        .run(processedAt, loan.id);
      processedCount++;
    }
  }).immediate();

  return { processed: processedCount, processedAt };
}

// 返却期限の算出。ローカルDBの返却記録・貸出状況盤(board-status)-
// GASの通知メール判定の3箇所が同じ規則を使うよう、ここに1か所だけ定義する。
// 規則: 貸出日当日の returnDeadlineHour:returnDeadlineMinute を期限とし、
// その時刻が貸出時刻より前になる場合は翌日へずらし、猶予(grace)を足す。
// GAS の _findOverdueLoans と同じ規則にそろえてある。
// 貸出時刻が読めない場合は期限を計算できないため、延滞とは扱わない。
function getLoanDeadline(loan, settings) {
  const s = settings || DEFAULT_SETTINGS;
  const dHour = Number.isFinite(s.returnDeadlineHour) ? s.returnDeadlineHour : DEFAULT_SETTINGS.returnDeadlineHour;
  const dMin = Number.isFinite(s.returnDeadlineMinute) ? s.returnDeadlineMinute : DEFAULT_SETTINGS.returnDeadlineMinute;
  const grace = Number.isFinite(s.gracePeriodMinutes) ? s.gracePeriodMinutes : 0;

  const raw = loan && (loan.checkout_time || loan.checkoutTime);
  const checkout = new Date(raw || '');
  if (isNaN(checkout.getTime())) return null;

  const due = new Date(checkout);
  due.setHours(dHour, dMin, 0, 0);
  if (due.getTime() <= checkout.getTime()) due.setDate(due.getDate() + 1);
  due.setMinutes(due.getMinutes() + grace);
  return due;
}

function isOverdueLoan(loan, settings, now) {
  const due = getLoanDeadline(loan, settings);
  if (!due) return false;
  return (now || new Date()).getTime() > due.getTime();
}

function returnComplete(params = {}) {
  const blockMsg = _modeBlockMessage('return');
  if (blockMsg) return { success: false, message: blockMsg };

  const { loanId } = params;
  if (!loanId) return { success: false, message: '記録IDが不足しています' };

  const settings = _getSettingsOrThrow();
  const now = new Date();

  const result = db.transaction(() => {
    const loan = db.prepare('SELECT * FROM active_loans WHERE id = ?').get(loanId);
    if (!loan) return { success: false, message: '貸出記録が見つかりません' };
    if (_isReturnVerificationRequired(loan, settings) && !loan.return_verified_at) {
      return { success: false, message: '返却前に生年月日による本人確認を完了してください' };
    }
    const isLate = isOverdueLoan(loan, settings, now);
    const histRow = db.prepare('SELECT rowid FROM history WHERE id = ?').get(loanId);
    if (!histRow) {
      return { success: false, message: '履歴の更新に失敗しました: 履歴シートに対象の行が見つかりません' };
    }
    db.prepare(`
      UPDATE history SET return_time = ?, status = ? WHERE id = ?
    `).run(now.toISOString(), isLate ? '延滞返却' : '返却済', loanId);

    db.prepare('DELETE FROM active_loans WHERE id = ?').run(loanId);

    let overdueResult = null;
    if (isLate && (loan.email || loan.name) && !loan.overdue_processed_at) {
      overdueResult = processOverdue(loan.name, loan.email, settings, now);
    }

    let restrictedUntil = '';
    let globalSuspendedUntil = '';
    let restrictionPeriod = '';
    let globalSuspensionDays = 0;
    if (isLate) {
      const email = normalizeEmail(loan.email);
      const name = normalizeName(loan.name);
      const user = (email || name) ? db.prepare('SELECT * FROM users ORDER BY rowid DESC').all().find(row => {
        const matchesEmail = email && normalizeEmail(row.email) === email;
        const matchesName = !email && !row.email && name && normalizeName(row.name) === name;
        return !!(matchesEmail || matchesName);
      }) : null;
      restrictedUntil = overdueResult
        ? overdueResult.restrictedUntil
        : (user ? user.restricted_until || '' : '');
      restrictionPeriod = overdueResult
        ? overdueResult.restrictionPeriod
        : _getOverdueRestrictionPeriod(user, settings);
      const currentSettings = _getSettingsOrThrow();
      globalSuspendedUntil = currentSettings.overdueLendingSuspendedUntil || '';
      globalSuspensionDays = currentSettings.overdueGlobalSuspensionEnabled === false
        ? 0
        : _clampSettingInt(
          currentSettings.overdueGlobalSuspensionDays,
          1,
          365,
          DEFAULT_SETTINGS.overdueGlobalSuspensionDays
        );
    }

    return {
      success: true,
      deviceId: loan.device_id,
      isLate,
      restrictedUntil,
      globalSuspendedUntil,
      restrictionPeriod,
      globalSuspensionDays,
      name: loan.name,
      email: normalizeEmail(loan.email)
    };
  }).immediate();

  if (!result.success) return result;

  if (params.isDamaged === true || params.isDamaged === 'true') {
    try { reportFailure({ deviceId: result.deviceId, name: result.name, email: result.email, loanId }); }
    catch (e) { console.error('[returnComplete] reportFailure エラー: ' + e.message); }
  }

  _enqueueUserEmail('return', {
    name: result.name,
    email: result.email,
    deviceId: result.deviceId,
    returnTime: now.toISOString(),
    isLate: result.isLate
  });

  return {
    success: true,
    deviceId: result.deviceId,
    isLate: result.isLate,
    restrictedUntil: result.restrictedUntil,
    globalSuspendedUntil: result.globalSuspendedUntil,
    restrictionPeriod: result.restrictionPeriod,
    globalSuspensionDays: result.globalSuspensionDays
  };
}

function getBlacklist() {
  const now = new Date();
  const rows = db.prepare('SELECT * FROM blacklist').all();
  const expiredIds = [];
  const kept = [];

  for (const row of rows) {
    if (row.expiry && row.expiry !== 'PERMANENT') {
      const d = _restrictionExpiryDate(row.expiry);
      if (d && d < now) { expiredIds.push(row.row_id); continue; }
    }
    kept.push(row);
  }
  if (expiredIds.length > 0) {
    const del = db.prepare('DELETE FROM blacklist WHERE row_id = ?');
    db.transaction((ids) => ids.forEach(id => del.run(id)))(expiredIds);
  }

  const blacklist = kept.map(r => ({
    rowId: r.row_id,
    email: normalizeEmail(r.email),
    name: r.name,
    reason: r.reason,
    createdAt: _safeISO(r.created_at),
    expiry: r.expiry ? (r.expiry === 'PERMANENT' ? 'PERMANENT' : _safeISO(r.expiry)) : '',
    violations: r.violations || 0
  }));

  return { success: true, blacklist };
}

function addBlacklist(params = {}) {
  const { passcode, email, name, reason, expiry, penaltyCount } = params;
  const check = verifyPasscodeWithLockout(passcode);
  if (!check.ok) return { success: false, message: check.message };
  if (!email && !name) return { success: false, message: 'メールアドレスまたは名前が必要です' };

  const createdAt = new Date().toISOString();
  db.prepare(`
    INSERT INTO blacklist (email, name, reason, created_at, expiry, violations)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(email || '', name || '', reason || '理由なし', createdAt, expiry || '', penaltyCount || 0);

  return { success: true, message: 'ブラックリストに追加しました' };
}

function removeBlacklist({ passcode, rowId, email, name } = {}) {
  const check = verifyPasscodeWithLockout(passcode);
  if (!check.ok) return { success: false, message: check.message };

  const exactRowId = Number(rowId);
  if (Number.isInteger(exactRowId) && exactRowId > 0) {
    const result = db.prepare('DELETE FROM blacklist WHERE row_id = ?').run(exactRowId);
    if (result.changes > 0) return { success: true, message: 'ブラックリストから削除しました' };
    return { success: false, message: 'ブラックリストに該当するユーザーが見つかりません' };
  }

  const nName = normalizeName(name);
  const rows = db.prepare('SELECT * FROM blacklist').all();
  const toDelete = rows.filter(row => {
    const bEmail = normalizeEmail(row.email);
    const bName = normalizeName(row.name);
    if (email && bEmail) return bEmail === normalizeEmail(email);
    if (nName && bName) return bName === nName;
    return false;
  });

  if (toDelete.length === 0) return { success: false, message: 'ブラックリストに該当するユーザーが見つかりません' };

  const del = db.prepare('DELETE FROM blacklist WHERE row_id = ?');
  db.transaction((ids) => ids.forEach(id => del.run(id)))(toDelete.map(r => r.row_id));

  return { success: true, message: 'ブラックリストから削除しました' };
}

function getFailures() {
  const rows = db.prepare('SELECT * FROM failures ORDER BY rowid DESC').all();
  const failures = rows.map(r => ({
    deviceId: r.device_id,
    reportedAt: _safeISO(r.reported_at),
    name: r.name,
    email: normalizeEmail(r.email),
    resolvedAt: _safeISO(r.resolved_at),
    status: r.status,
    loanId: r.loan_id
  }));
  return { success: true, failures };
}

function reportFailure({ deviceId, name, email, loanId } = {}) {
  const already = db.prepare(`SELECT 1 FROM failures WHERE device_id = ? AND status = '故障中'`).get(deviceId);
  if (already) return { success: true, message: '既に故障報告済みです' };

  db.prepare(`
    INSERT INTO failures (device_id, reported_at, name, email, resolved_at, status, loan_id)
    VALUES (?, ?, ?, ?, '', '故障中', ?)
  `).run(deviceId, new Date().toISOString(), name || '', email || '', loanId || '');

  return { success: true, message: '故障を記録しました' };
}

function addFailure({ deviceId } = {}) {
  if (!ALL_DEVICES.includes(deviceId)) return { success: false, message: '端末番号が不正です' };
  const activeLoan = db.prepare('SELECT * FROM active_loans WHERE device_id = ?').get(deviceId);
  return reportFailure({
    deviceId,
    name: activeLoan ? activeLoan.name : '',
    email: activeLoan ? activeLoan.email : '',
    loanId: activeLoan ? activeLoan.id : ''
  });
}

function resolveFailure({ deviceId } = {}) {
  if (!ALL_DEVICES.includes(deviceId)) return { success: false, message: '端末番号が不正です' };
  const result = db.prepare(`
    UPDATE failures SET resolved_at = ?, status = '完了' WHERE device_id = ? AND status = '故障中'
  `).run(new Date().toISOString(), deviceId);

  if (result.changes > 0) return { success: true, message: '故障状態を解除しました' };
  return { success: false, message: '故障中の記録が見つかりません' };
}

// ============================================================
// 管理画面からの個別データ操作(SQLiteの中身を直接確認・修正・削除)
// ------------------------------------------------------------
// 通常の貸出・返却フローとは別の、管理者専用の操作。
// パスコード確認は呼び出し元(server.js)側の管理者セッション確認で
// 済んでいる前提で、ここでは追加のパスコード検証は行わない。
// ============================================================

// 貸出中の1件を、生徒本人の操作を経ずに強制的に返却済みにする。
// センサーの誤検知や、生徒が返却操作を忘れて帰ってしまった場合などに使う。
// 延滞判定や通知メールのトリガーは行わない(あくまで記録上の是正のため)。
function forceReturnLoan({ id } = {}) {
  if (!id) return { success: false, message: '記録IDが必要です' };

  const loan = db.prepare('SELECT * FROM active_loans WHERE id = ?').get(id);
  if (!loan) return { success: false, message: '対象の貸出記録が見つかりません(既に返却済みの可能性があります)' };

  const result = db.transaction(() => {
    const histRow = db.prepare('SELECT rowid FROM history WHERE id = ?').get(id);
    if (histRow) {
      db.prepare(`
        UPDATE history SET return_time = ?, status = '返却済(管理者による強制返却)' WHERE id = ?
      `).run(new Date().toISOString(), id);
    } else {
      db.prepare(`
        INSERT INTO history (id, name, grade, class_name, attendance_number, email, device_id, dob, checkout_time, session_id,
          return_time, return_verify_required, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '準備中を管理者が解除')
      `).run(loan.id, loan.name, loan.grade || '', loan.class_name || '', loan.attendance_number || '',
        loan.email || '', loan.device_id, loan.dob || '', loan.checkout_time, loan.session_id || '', new Date().toISOString(),
        Number(loan.return_verify_required) === 1 ? 1 : 0);
    }
    db.prepare('DELETE FROM active_loans WHERE id = ?').run(id);
    return { deviceId: loan.device_id, name: loan.name };
  })();

  return { success: true, message: `${result.deviceId}(${result.name})を強制的に返却済みにしました` };
}

// 履歴を1件だけ訂正する。誤った氏名・メールアドレス・日時で記録されて
// しまった場合の修正用。渡されたフィールドだけを更新し、他は変更しない。
function editHistoryEntry({ id, name, email, deviceId, dob, grade, className, attendanceNumber, checkoutTime, returnTime, status } = {}) {
  if (!id) return { success: false, message: '記録IDが必要です' };
  if (db.prepare('SELECT 1 FROM active_loans WHERE id = ?').get(id)) {
    return { success: false, message: '貸出中の記録は編集できません。先に返却処理を完了してください' };
  }

  const row = db.prepare('SELECT * FROM history WHERE id = ?').get(id);
  if (!row) return { success: false, message: '対象の履歴が見つかりません' };

  // バグ修正: 変換（toISOString）を先に行っていたため、壊れた日時文字列が
  // 渡ると「貸出日時の形式が正しくありません」という DESTROY ではなく
  // RangeError: Invalid time value が投げられ、APIが500になっていた。
  // 検証を先に行い、利用者向けのメッセージを返す。
  let nextCheckoutTime = row.checkout_time;
  if (checkoutTime !== undefined) {
    const d = new Date(checkoutTime);
    if (isNaN(d.getTime())) return { success: false, message: '貸出日時の形式が正しくありません' };
    nextCheckoutTime = d.toISOString();
  }
  let nextReturnTime = row.return_time;
  if (returnTime !== undefined) {
    if (returnTime) {
      const d = new Date(returnTime);
      if (isNaN(d.getTime())) return { success: false, message: '返却日時の形式が正しくありません' };
      nextReturnTime = d.toISOString();
    } else {
      nextReturnTime = '';
    }
  }
  let nextAttendanceNumber = row.attendance_number || '';
  if (attendanceNumber !== undefined) {
    const rawAttendance = String(attendanceNumber || '').trim();
    if (!rawAttendance) {
      nextAttendanceNumber = '';
    } else {
      const parsedAttendance = /^\d{1,2}$/.test(rawAttendance) ? Number(rawAttendance) : 0;
      if (!Number.isInteger(parsedAttendance) || parsedAttendance < 1 || parsedAttendance > 99) {
        return { success: false, message: '出席番号は1〜99の数字で指定してください' };
      }
      nextAttendanceNumber = String(parsedAttendance).padStart(2, '0');
    }
  }

  const next = {
    name: name !== undefined ? String(name).trim() : row.name,
    email: email !== undefined ? normalizeEmail(email) : row.email,
    device_id: deviceId !== undefined ? String(deviceId).trim() : row.device_id,
    dob: dob !== undefined ? normalizeDob(dob) : row.dob,
    grade: grade !== undefined ? String(grade).trim() : row.grade || '',
    class_name: className !== undefined ? String(className).trim() : row.class_name || '',
    attendance_number: nextAttendanceNumber,
    checkout_time: nextCheckoutTime,
    return_time: nextReturnTime,
    status: status !== undefined ? String(status).trim() : row.status
  };

  if (!next.name) return { success: false, message: '氏名は空にできません' };
  if (!next.device_id) return { success: false, message: '端末番号は空にできません' };
  if (isNaN(new Date(next.checkout_time).getTime())) return { success: false, message: '貸出日時の形式が正しくありません' };
  if (next.return_time && isNaN(new Date(next.return_time).getTime())) return { success: false, message: '返却日時の形式が正しくありません' };
  // バグ修正: status を検証せずにそのまま保存していたため、管理画面の
  // プルダウンに無い任意文字列を書き込めていた（表示・集計の不整合の元）。
  // GPIO 等で使われる status は以下の4値のみに限定する。
  const ALLOWED_HISTORY_STATUSES = new Set(['貸出中', '返却済', '延滞返却', '返却済(管理者による強制返却)', '準備中を管理者が解除']);
  // 既存の状態を変えない編集(氏名の訂正のみ等)は、過去の値が許可リスト外でも通す。
  if (next.status && next.status !== row.status && !ALLOWED_HISTORY_STATUSES.has(next.status)) {
    return { success: false, message: '状態は「貸出中」「返却済」「延滞返却」のいずれかで指定してください' };
  }

  db.prepare(`
    UPDATE history SET name = ?, email = ?, device_id = ?, dob = ?, grade = ?, class_name = ?, attendance_number = ?,
                        checkout_time = ?, return_time = ?, status = ?
    WHERE id = ?
  `).run(next.name, next.email, next.device_id, next.dob,
    next.grade, next.class_name, next.attendance_number,
    next.checkout_time, next.return_time, next.status, id);

  return { success: true, message: '履歴を更新しました' };
}

// 履歴を1件だけ削除する。GASの手動削除に相当する操作で、通常は
// clearData(全削除)の代わりにこちらを使う想定。
function deleteHistoryEntry({ id } = {}) {
  if (!id) return { success: false, message: '記録IDが必要です' };
  if (db.prepare('SELECT 1 FROM active_loans WHERE id = ?').get(id)) {
    return { success: false, message: '貸出中の記録は削除できません。先に返却処理を完了してください' };
  }
  const result = db.prepare('DELETE FROM history WHERE id = ?').run(id);
  if (result.changes > 0) return { success: true, message: '履歴を削除しました' };
  return { success: false, message: '対象の履歴が見つかりません' };
}

// usersテーブル(延滞回数・ペナルティ回数・貸出制限期限)の一覧取得。
function getUsers() {
  const rows = db.prepare('SELECT * FROM users ORDER BY overdue_count DESC, penalty_count DESC').all();
  const users = rows.map(r => ({
    rowId: r.row_id,
    email: normalizeEmail(r.email),
    name: r.name,
    overdueCount: r.overdue_count || 0,
    penaltyCount: r.penalty_count || 0,
    restrictedUntil: r.restricted_until || ''
  }));
  return { success: true, users };
}

// usersテーブルの1件を編集する。延滞回数のリセットや、誤って記録された
// ペナルティの訂正に使う。
function updateUser({ rowId, overdueCount, penaltyCount, restrictedUntil } = {}) {
  if (!rowId) return { success: false, message: '対象のIDが必要です' };
  const row = db.prepare('SELECT * FROM users WHERE row_id = ?').get(rowId);
  if (!row) return { success: false, message: '対象のユーザーが見つかりません' };

  const nextOverdue = overdueCount !== undefined ? Math.max(0, parseInt(overdueCount, 10) || 0) : row.overdue_count;
  const nextPenalty = penaltyCount !== undefined ? Math.max(0, parseInt(penaltyCount, 10) || 0) : row.penalty_count;
  const nextRestricted = restrictedUntil !== undefined ? String(restrictedUntil).trim() : row.restricted_until;

  // バグ修正: restrictedUntil の形式を検証せずにそのまま保存していたため、
  // 不正な値（ゴミ文字列・巨大な文字列）を DB に書き込めていた。
  // 許容するのは「空(制限解除)」「PERMANENT(無期限)」「妥当な日時文字列」のみ。
  if (nextRestricted && nextRestricted !== 'PERMANENT') {
    if (String(nextRestricted).length > 40) {
      return { success: false, message: '貸出制限期限の形式が正しくありません' };
    }
    const parsed = new Date(nextRestricted);
    if (Number.isNaN(parsed.getTime())) {
      return { success: false, message: '貸出制限期限は日付（YYYY-MM-DD）で指定してください' };
    }
  }

  db.prepare(`
    UPDATE users SET overdue_count = ?, penalty_count = ?, restricted_until = ? WHERE row_id = ?
  `).run(nextOverdue, nextPenalty, nextRestricted, rowId);

  return { success: true, message: 'ユーザー情報を更新しました' };
}

// usersテーブルの1件を削除する(その生徒の延滞・ペナルティ履歴を
// リセットして、新規ユーザーと同じ扱いに戻す)。
function deleteUser({ rowId } = {}) {
  if (!rowId) return { success: false, message: '対象のIDが必要です' };
  const result = db.prepare('DELETE FROM users WHERE row_id = ?').run(rowId);
  if (result.changes > 0) return { success: true, message: 'ユーザー記録を削除しました' };
  return { success: false, message: '対象のユーザーが見つかりません' };
}

// 生徒本人宛メール(貸出確認・返却確認)の送信状況サマリー。
// 管理画面の「運用設定」タブで、SMTP未設定/認証エラー等に管理者が
// 気づけるようにするための参照専用関数(送信そのものはemail_queue.jsが行う)。
function getEmailQueueStatus() {
  const pending = db.prepare(`SELECT COUNT(*) c FROM email_queue WHERE sent_at = ''`).get().c;
  const sent = db.prepare(`SELECT COUNT(*) c FROM email_queue WHERE sent_at != ''`).get().c;
  const failing = db.prepare(`SELECT COUNT(*) c FROM email_queue WHERE sent_at = '' AND attempts > 0`).get().c;
  const lastError = db.prepare(`
    SELECT last_error, attempts, kind, created_at
    FROM email_queue
    WHERE sent_at = '' AND last_error != ''
    ORDER BY id DESC LIMIT 1
  `).get();
  return {
    pending,
    sent,
    failing,
    lastError: lastError ? {
      message: lastError.last_error,
      attempts: lastError.attempts,
      kind: lastError.kind,
      createdAt: lastError.created_at
    } : null
  };
}

module.exports = {
  ALL_DEVICES,
  DEFAULT_SETTINGS,
  getCheckoutCutoffMessage,
  verifyPasscodeWithLockout,
  getSettings,
  updateSettings,
  getEmailQueueStatus,
  getAvailableDevice,
  getFailedDevices,
  getLoans,
  getHistory,
  getLendingAnalyticsSummary,
  getGradeClassUsageSummary,
  clearData,
  isBlacklisted,
  checkout,
  checkoutAuto,
  checkoutPrepare,
  checkoutCancel,
  markCheckoutUnlockAuthorized,
  authorizeReturnUnlock,
  checkoutCommit,
  returnVerify,
  returnComplete,
  saveUsageRating,
  getLoanDeadline,
  isOverdueLoan,
  getBlacklist,
  addBlacklist,
  removeBlacklist,
  getFailures,
  reportFailure,
  addFailure,
  resolveFailure,
  forceReturnLoan,
  editHistoryEntry,
  deleteHistoryEntry,
  getUsers,
  updateUser,
  deleteUser,
  processOverdueLoans
};
