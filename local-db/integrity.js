'use strict';

// ============================================================
// データ整合性の確認と修復
//
// 管理画面の「バックアップ」タブにある「データ整合性の確認と修復」から
// 呼ばれる(server.js の /api/integrity と /api/integrity/repair)。
//
// 【方針】
// - 確認(runIntegrityCheck)は読み取り専用。SELECT と PRAGMA だけで構成し、
//   データを一切変更しない。サーバーが落ちていても壊さない。
// - 修復(runIntegrityRepair)は「既存コードが正常時に必ず行っているのと
//   同じ結果になる」処理だけを自動実行する。例えば返却処理が履歴側で完了
//   しているのに active_loans に残った行を消すのは、returnComplete /
//   forceReturnLoan が最後に必ず行う DELETE と同じ操作だから。
//   どちらが正しいか管理者の判断を要するもの(返却時刻の補完、どちらの
//   貸出を残すか等)は修復せず、警告と手順を返す。
// - db は better-sqlite3 のインスタンス(local-db/db.js のエクスポート)。
//   テストで差し替えられるよう、モジュール内では require せず必ず引数で受け取る。
// ============================================================

// local-db/backup.js の _inspectRestoreDatabase と同じ必須テーブル。
const REQUIRED_TABLES = ['active_loans', 'history', 'blacklist', 'users', 'failures', 'settings'];
// local-db/email_queue.js の enqueue が書き込む kind のみ有効。
const EMAIL_KINDS = ['checkout', 'return'];
// local-db/lending.js の STALE_UNLOCK_GHOST_MS と同値(6時間)。
const UNLOCK_GHOST_MS = 6 * 60 * 60 * 1000;
// 警告・エラー時に返す対象行の上限。IDと端末番号のみを含め、氏名等は返さない。
const MAX_SAMPLES = 5;

function _check(id, label, status, message, extra) {
  return Object.assign({
    id, label, status, message,
    count: 0,      // 対象行数(0なら問題なし)
    fixable: false, // runIntegrityRepair が自動修正できるか
    hint: '',       // 自動修復できない場合の対処
    samples: []     // 対象行の抜粋({id, deviceId} 等。個人名は含めない)
  }, extra || {});
}

function _summarize(checks) {
  const summary = { warn: 0, error: 0, fixable: 0, problemCount: 0 };
  for (const c of checks) {
    if (c.status === 'warn') summary.warn++;
    else if (c.status === 'error') summary.error++;
    if (c.fixable && c.count > 0) summary.fixable++;
  }
  summary.problemCount = summary.warn + summary.error;
  return summary;
}

// チェックの実行結果を、例外で落ちずに1件のチェック結果へ変換する。
// DBが破損していても1項目の失敗で全体の確認が止まらないようにするため。
function _safe(fn, id, label) {
  try {
    return fn();
  } catch (e) {
    return _check(id, label, 'error',
      `確認の実行に失敗しました: ${e.message}`,
      { hint: 'DBファイルの破損が疑われます。「バックアップ」タブの復元を検討してください。' });
  }
}

/* ---------- 個別チェック ---------- */

function _sqliteIntegrity(db) {
  return _safe(() => {
    const rows = db.pragma('integrity_check');
    if (!Array.isArray(rows) || rows.length === 0 ||
      rows.some(row => !row || typeof row.integrity_check !== 'string')) {
      return _check('sqlite_integrity', 'SQLiteファイル整合性', 'error',
        'SQLiteの整合性検査結果を取得できませんでした',
        { hint: 'DBファイルの破損または検査機能の異常が疑われます。「バックアップ」タブの復元を検討してください。' });
    }
    const bad = rows.map(row => row.integrity_check).filter(value => value !== 'ok');
    if (bad.length === 0) {
      return _check('sqlite_integrity', 'SQLiteファイル整合性', 'ok', '整合性検査は問題ありません(PRAGMA integrity_check = ok)');
    }
    return _check('sqlite_integrity', 'SQLiteファイル整合性', 'error',
      `SQLiteの整合性検査で${bad.length}件の問題を検出しました`,
      {
        samples: bad.slice(0, MAX_SAMPLES).map(line => ({ detail: String(line).slice(0, 200) })),
        hint: 'この状態では読み書きが壊れる恐れがあります。「バックアップ」タブの「復元」で破損前のバックアップに戻してください。'
      });
  }, 'sqlite_integrity', 'SQLiteファイル整合性');
}

function _requiredTables(db) {
  return _safe(() => {
    const present = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name)
    );
    const missing = REQUIRED_TABLES.filter(t => !present.has(t));
    if (missing.length === 0) {
      return _check('required_tables', '必要なテーブル', 'ok', `必須テーブル${REQUIRED_TABLES.length}件がすべて存在します`);
    }
    return _check('required_tables', '必要なテーブル', 'error',
      `必要なテーブルがありません: ${missing.join(', ')}`,
      {
        samples: missing.map(name => ({ detail: name })),
        hint: 'DBの破損または別バージョンのDBが置かれています。「バックアップ」タブの「復元」を行ってください。'
      });
  }, 'required_tables', '必要なテーブル');
}

// 返却が履歴側で完了しているのに active_loans に残っている行。
// returnComplete / forceReturnLoan は「履歴の更新」と「active_loans の削除」を
// 同一トランクションで行うため、通常はあり得ない状態(手動編集や復元の都合等)。
// 貸出中として表示され続けると、同じ端末が二重に貸し出せなくなる。
function _returnedStillActive(db) {
  return _safe(() => {
    const rows = db.prepare(`
      SELECT a.id, a.device_id, a.checkout_time
      FROM active_loans a
      INNER JOIN history h ON h.id = a.id
      WHERE h.return_time != ''
      ORDER BY a.rowid ASC
    `).all();
    if (rows.length === 0) {
      return _check('returned_still_active', '返却済なのに貸出中に残る記録', 'ok', '該当する記録はありません');
    }
    return _check('returned_still_active', '返却済なのに貸出中に残る記録', 'warn',
      `${rows.length}件の記録が貸出中に残っています(履歴はすでに返却済み)`,
      {
        count: rows.length,
        fixable: true,
        samples: rows.slice(0, MAX_SAMPLES).map(r => ({ id: r.id, deviceId: r.device_id }))
      });
  }, 'returned_still_active', '返却済なのに貸出中に残る記録');
}

// 履歴の状態が「貸出中」のままなのに返却時刻が入っている行。
// 履歴編集で返却日時だけが入力された場合などに発生し、統計(今日の返却件数等)が
// 正しく集計されない。返却時刻がある＝返却は完了しているため「返却済」へ揃える。
function _historyOpenWithReturnTime(db) {
  return _safe(() => {
    const rows = db.prepare(`
      SELECT id, device_id, return_time
      FROM history
      WHERE status = '貸出中' AND return_time != ''
      ORDER BY rowid DESC
    `).all();
    if (rows.length === 0) {
      return _check('history_open_with_return_time', '返却済なのに状態が貸出中の履歴', 'ok', '該当する履歴はありません');
    }
    return _check('history_open_with_return_time', '返却済なのに状態が貸出中の履歴', 'warn',
      `${rows.length}件の履歴が返却時刻を持ちながら「貸出中」のままです(統計に反映されません)`,
      {
        count: rows.length,
        fixable: true,
        samples: rows.slice(0, MAX_SAMPLES).map(r => ({ id: r.id, deviceId: r.device_id }))
      });
  }, 'history_open_with_return_time', '返却済なのに状態が貸出中の履歴');
}

// 状態は返却済系なのに返却時刻が空の行。返却時刻は「その時に実際に返された」
// という事実なので、機械的に埋めることはできない(推測での書き込みはしない)。
function _historyReturnedWithoutTime(db) {
  return _safe(() => {
    const rows = db.prepare(`
      SELECT id, device_id, status
      FROM history
      WHERE status != '貸出中' AND return_time = ''
      ORDER BY rowid DESC
    `).all();
    if (rows.length === 0) {
      return _check('history_returned_without_time', '返却時刻のない返却済履歴', 'ok', '該当する履歴はありません');
    }
    return _check('history_returned_without_time', '返却時刻のない返却済履歴', 'warn',
      `${rows.length}件の履歴に返却時刻がありません(状態は${[...new Set(rows.map(r => r.status))].join(' / ')})`,
      {
        count: rows.length,
        samples: rows.slice(0, MAX_SAMPLES).map(r => ({ id: r.id, deviceId: r.device_id })),
        hint: '「貸出・履歴」タブの編集で返却日時を入力するか、記録自体を削除してください。'
      });
  }, 'history_returned_without_time', '返却時刻のない返却済履歴');
}

// 貸出中記録の端末番号が端末一覧(js/devices.js の ALL_DEVICES)に無い。
// 存在しない端末番号は「使用中」として数えられず、管理画面の表示もずれる。
function _activeDeviceUnknown(db, deviceIds) {
  if (!Array.isArray(deviceIds) || deviceIds.length === 0) {
    return _check('active_device_unknown', '端末一覧にない貸出中記録', 'skip', '端末一覧が指定されていないため確認を省略しました');
  }
  return _safe(() => {
    const known = new Set(deviceIds);
    const rows = db.prepare('SELECT id, device_id FROM active_loans ORDER BY rowid ASC').all()
      .filter(r => !known.has(r.device_id));
    if (rows.length === 0) {
      return _check('active_device_unknown', '端末一覧にない貸出中記録', 'ok', 'すべての貸出中記録が既知の端末番号です');
    }
    return _check('active_device_unknown', '端末一覧にない貸出中記録', 'warn',
      `${rows.length}件の貸出中記録が存在しない端末番号です: ${[...new Set(rows.map(r => r.device_id))].join(', ')}`,
      {
        count: rows.length,
        samples: rows.slice(0, MAX_SAMPLES).map(r => ({ id: r.id, deviceId: r.device_id })),
        hint: '該当の貸出を「強制返却」で終え、実物の端末番号と履歴を確認してください。'
      });
  }, 'active_device_unknown', '端末一覧にない貸出中記録');
}

// 同一端末に複数の貸出中記録がある(db.js が作る UNIQUE 判定 idx_active_device が
// 張られていない/張れない状態)。二重貸出が起きているか、インデックス欠落のどちらか。
function _activeDeviceDuplicate(db) {
  return _safe(() => {
    const rows = db.prepare(`
      SELECT device_id, COUNT(*) AS c
      FROM active_loans
      GROUP BY device_id
      HAVING COUNT(*) > 1
    `).all();
    if (rows.length === 0) {
      return _check('active_device_duplicate', '同じ端末の貸出中重複', 'ok', '端末ごとに貸出中記録は1件ずつです');
    }
    const total = rows.reduce((sum, r) => sum + Number(r.c), 0);
    return _check('active_device_duplicate', '同じ端末の貸出中重複', 'warn',
      `${rows.length}個の端末で貸出中記録が重複しています(合計${total}件): ${rows.map(r => r.device_id).join(', ')}`,
      {
        count: rows.length,
        samples: rows.slice(0, MAX_SAMPLES).map(r => ({ deviceId: r.device_id, times: Number(r.c) })),
        hint: 'どちらが正しい記録かは不明なため自動では直しません。実物の所在を確認し、不要な側を「強制返却」で終えてください。'
      });
  }, 'active_device_duplicate', '同じ端末の貸出中重複');
}

// 解錠済み(unlock_authorized=1)なのに確定されていない仮予約。
// physical な二重貸出を防ぐため lending.js は自動削除せず、ログに出すだけ。
// 6時間以上放置されていると棚卸しが必要。
function _unlockGhost(db) {
  return _safe(() => {
    const rows = db.prepare(`
      SELECT id, device_id, checkout_time
      FROM active_loans
      WHERE unlock_authorized = 1
        AND NOT EXISTS (SELECT 1 FROM history h WHERE h.id = active_loans.id)
    `).all();
    const now = Date.now();
    const invalidTime = [];
    const stale = rows.filter(r => {
      const ts = new Date(r.checkout_time).getTime();
      if (Number.isNaN(ts)) {
        invalidTime.push(r);
        return false;
      }
      return (now - ts) >= UNLOCK_GHOST_MS;
    });
    if (stale.length === 0 && invalidTime.length === 0) {
      return _check('unlock_ghost', '解錠済みで未確定のまま放置された貸出', 'ok',
        rows.length === 0 ? '該当する記録はありません' : `${rows.length}件は6時間未満のため経過観察中です`);
    }
    const samples = stale.concat(invalidTime).slice(0, MAX_SAMPLES);
    const issues = [];
    if (stale.length > 0) issues.push(`${stale.length}件が6時間以上経過しています`);
    if (invalidTime.length > 0) issues.push(`${invalidTime.length}件の貸出日時が不正です`);
    return _check('unlock_ghost', '解錠済みで未確定のまま放置された貸出', 'warn',
      `${issues.join('、')}（解錠済みのまま貸出未確定です）`,
      {
        count: stale.length + invalidTime.length,
        samples: samples.map(r => ({ id: r.id, deviceId: r.device_id })),
        hint: '実物の所在を確認し、貸出が成立していたら「貸出・履歴」から手動で確定、そうでなければ「強制返却」で終えてください。'
      });
  }, 'unlock_ghost', '解錠済みで未確定のまま放置された貸出');
}

// 送信できる見込みのないメールキュー行。payload がJSONとして読めない行や、
// 種別が不正な行は、email_queue.js のワーカーが送信時に破棄するのと同じ扱いにする。
// GAS未設定だとワーカーが動かないため、そのままだと未送信のまま積み上がる。
// 送信できる見込みが無い行かどうか(確認と修復で同じ判定を使う)。
function _isBrokenEmailRow(row) {
  if (!EMAIL_KINDS.includes(row.kind)) return true;
  try {
    const payload = JSON.parse(row.payload_json);
    return !payload || typeof payload !== 'object' || Array.isArray(payload)
      || typeof payload.email !== 'string' || !payload.email.trim();
  } catch (_) {
    return true;
  }
}

function _emailQueueBroken(db) {
  return _safe(() => {
    const rows = db.prepare(
      "SELECT id, kind, payload_json FROM email_queue WHERE sent_at = '' ORDER BY id ASC"
    ).all();
    const broken = rows.filter(_isBrokenEmailRow);
    if (broken.length === 0) {
      return _check('email_queue_broken', '送信できないメールキュー', 'ok', '未送信メールはすべて送信可能な内容です');
    }
    return _check('email_queue_broken', '送信できないメールキュー', 'warn',
      `${broken.length}件の未送信メールが送信できません(内容が不正です)`,
      {
        count: broken.length,
        fixable: true,
        samples: broken.slice(0, MAX_SAMPLES).map(r => ({ id: r.id, deviceId: r.kind }))
      });
  }, 'email_queue_broken', '送信できないメールキュー');
}

// 運用設定(settings.data_json)がJSONとして読めない状態。
// getSettings() は既定値へフォールバックするため動作はしているが、保存した設定が
// かえられていることに気づけない。設定値を推測で書き戻すことはできないため、
// 自動修復の対象にはしない。
function _settingsReadable(db) {
  return _safe(() => {
    const row = db.prepare('SELECT data_json FROM settings WHERE id = 1').get();
    if (!row) {
      return _check('settings_broken', '運用設定の読み込み', 'ok', '設定は未保存です(既定値で動作中)');
    }
    try {
      const stored = JSON.parse(row.data_json);
      if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
        return _check('settings_broken', '運用設定の読み込み', 'error',
          '保存済み設定の形式が不正です(JSONオブジェクトではありません)',
          {
            hint: 'この状態では設定の一部が既定値で動作している可能性があります。「バックアップ」タブの復元、または「運用設定」の再保存で解消できます。'
          });
      }
      return _check('settings_broken', '運用設定の読み込み', 'ok', '保存済み設定は正常に読めます');
    } catch (e) {
      return _check('settings_broken', '運用設定の読み込み', 'error',
        `保存済み設定を読み込めません: ${e.message}`,
        {
          hint: 'この状態では設定は既定値に戻って動作しています。「バックアップ」タブの復元、または「運用設定」の再保存で解消できます。'
        });
    }
  }, 'settings_broken', '運用設定の読み込み');
}

/* ---------- 公開API ---------- */

function runIntegrityCheck(db, options = {}) {
  const deviceIds = options.deviceIds;
  const checks = [
    _sqliteIntegrity(db),
    _requiredTables(db),
    _returnedStillActive(db),
    _historyOpenWithReturnTime(db),
    _historyReturnedWithoutTime(db),
    _activeDeviceUnknown(db, deviceIds),
    _activeDeviceDuplicate(db),
    _unlockGhost(db),
    _emailQueueBroken(db),
    _settingsReadable(db)
  ];
  return {
    checkedAt: new Date().toISOString(),
    checks,
    summary: _summarize(checks)
  };
}

// 自動修復できるチェックのみを対象に、実行前のチェック結果を再計算してから
// 1トランクションで修正する(確認後に別処理が書き込む事故を防ぐため、
// 引数で受け取った古い結果は使わない)。
function runIntegrityRepair(db, options = {}) {
  const before = runIntegrityCheck(db, options);
  const targets = before.checks.filter(c => c.fixable && c.count > 0);

  let actions = [];
  if (targets.length > 0) {
    const tx = db.transaction(() => {
      const done = [];
      for (const target of targets) {
        let fixed = 0;
        switch (target.id) {
          case 'returned_still_active': {
            // returnComplete / forceReturnLoan が行うのと同じ DELETE。
            fixed = db.prepare(`
              DELETE FROM active_loans
              WHERE id IN (
                SELECT a.id FROM active_loans a
                INNER JOIN history h ON h.id = a.id
                WHERE h.return_time != ''
              )
            `).run().changes;
            done.push(_action(target, fixed, '貸出中テーブルから削除しました(履歴は残ります)'));
            break;
          }
          case 'history_open_with_return_time': {
            fixed = db.prepare(`
              UPDATE history SET status = '返却済'
              WHERE status = '貸出中' AND return_time != ''
            `).run().changes;
            done.push(_action(target, fixed, '状態を「返却済」に修正しました'));
            break;
          }
          case 'email_queue_broken': {
            const now = new Date().toISOString();
            const mark = db.prepare(
              "UPDATE email_queue SET sent_at = ?, last_error = ? WHERE id = ? AND sent_at = ''"
            );
            const rows = db.prepare(
              "SELECT id, kind, payload_json FROM email_queue WHERE sent_at = '' ORDER BY id ASC"
            ).all();
            for (const row of rows) {
              if (!_isBrokenEmailRow(row)) continue;
              fixed += mark.run(now, '整合性修復: 送信できない内容のため破棄', row.id).changes;
            }
            done.push(_action(target, fixed, '送信できないメールを破棄しました(貸出・返却の処理には影響しません)'));
            break;
          }
          default:
            break;
        }
      }
      return done;
    });
    actions = tx();
  }

  const after = runIntegrityCheck(db, options);
  return {
    checkedAt: after.checkedAt,
    repairedAt: new Date().toISOString(),
    actions,
    checks: after.checks,
    summary: after.summary
  };
}

function _action(target, fixed, message) {
  return {
    id: target.id,
    label: target.label,
    fixed,
    message
  };
}

module.exports = { runIntegrityCheck, runIntegrityRepair };