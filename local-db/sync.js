'use strict';
// ローカルSQLite → Googleスプレッドシートへの一方向ミラー同期。
//
// 設計方針:
// - 失敗してもキオスクの主要機能(貸出・返却・解錠)には一切影響しない
//   (呼び出し側は結果を待たない。エラーは記録するだけ)
// - 学校規模(端末12台程度)を前提に、差分計算はせず毎回スナップショットを
//   丸ごと送る。件数が少ないうちはこれが一番壊れにくい。
// - 書き込み系アクションの直後に「早めに1回」実行(数秒デバウンス)しつつ、
//   バックストップとして一定間隔でも実行する。

const crypto = require('crypto');
const db = require('./db');

// 【重要】./lending をファイル先頭でrequireしてはいけない。
// 依存関係が lending.js → email_queue.js → sync.js → lending.js という
// 循環(circular require)になっており、起動時にこのファイルの先頭で
// require('./lending') を評価すると、lending.js がまだ読み込み途中
// (module.exports代入前)のため、getLoans等を含まない空オブジェクトを
// 掴んでしまう(Node.jsの循環require特有の挙動)。
// その空オブジェクトはlending.jsの読み込み完了後も更新されないため、
// gatherSnapshot()実行時に毎回「L.getLoans is not a function」で
// 同期が失敗し続ける(GASに一切到達しない)原因になっていた。
// 実際に呼び出される関数の中でrequireすることで、その時点では
// lending.jsの読み込みが完了しており、正しいエクスポートを取得できる
// (2回目以降はrequireキャッシュが効くのでコストもほぼ無い)。
function gatherSnapshot() {
  const L = require('./lending');
  const settingsResult = L.getSettings();
  if (!settingsResult.success || !settingsResult.settings) {
    throw new Error(settingsResult.message || '保存済み設定の読み込みに失敗しました');
  }
  const loansResult = L.getLoans();
  if (!loansResult.success || !Array.isArray(loansResult.loans)) {
    throw new Error(loansResult.message || '貸出情報を読み込めませんでした');
  }
  // 利用評価は期間限定のローカルデータで、スプレッドシートには送らない。
  const history = L.getHistory().history.map(({ userRating, ...record }) => record);
  const historyDobById = new Map(history.map(record => [record.id, record.dob || '']));
  // getLoans intentionally omits DOB from its normal API response. Enrich only
  // the private sync snapshot from the matching committed history record.
  const active = loansResult.loans
    .filter(loan => !loan.isPrepared)
    .map(loan => ({ ...loan, dob: historyDobById.get(loan.id) || '' }));
  const failures = L.getFailures().failures;
  const blacklist = db.prepare(`
    SELECT email, name, reason, created_at as createdAt, expiry, violations
    FROM blacklist
  `).all();
  const users = db.prepare(`
    SELECT email, name, overdue_count as overdueCount, penalty_count as penaltyCount, restricted_until as restrictedUntil
    FROM users
  `).all();
  return { active, history, blacklist, failures, users, settings: settingsResult.settings };
}

// GASのWebアプリはPOSTへの応答として302リダイレクト(実データは
// script.googleusercontent.com側)を返すことがある。これは正常な挙動なので、
// server.jsのproxyToGasと同様にfetch({ redirect: 'follow' })でリダイレクトを
// 自動追従する。Node標準のhttp/httpsモジュールを直接使うとリダイレクトを
// 追わずに「HTTP 302」を失敗として扱ってしまうため、あえてfetchを使う。
async function postJson(urlStr, bodyObj, timeoutMs) {
  const body = JSON.stringify(bodyObj);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || 120000);
  let res;
  let text;
  try {
    res = await fetch(urlStr, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      redirect: 'follow',
      signal: controller.signal
    });
    // レスポンスボディの読み取り中もタイムアウトを有効に保つ。
    // 旧実装はヘッダ受信までしかタイムアウトが効かず、ボディが滞留すると
    // runOnce()が永久に終わらず running=true のまま同期ジョブ全体が停止した。
    text = await res.text();
    if (res.status < 200 || res.status >= 300) {
      // ステータスコードだけでは原因が分からない(特に404=GASのデプロイが
      // 削除された/URLが古い ことが多い)ため、GAS側の応答本文に
      // 人間向けメッセージが含まれていればそれを優先して伝える。
      let detail = '';
      if (text) {
        try {
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed.message === 'string') detail = parsed.message;
        } catch (_) {
          const trimmed = text.trim().slice(0, 200);
          if (trimmed && !/^</.test(trimmed)) detail = trimmed; // HTMLページはそのまま表示しない
        }
      }
      const hint = res.status === 404
        ? 'GASのウェブアプリが見つかりません。デプロイが削除されたか、GAS_URLが古い可能性があります。'
        : '';
      throw new Error(`HTTP ${res.status}${hint ? ' - ' + hint : ''}${detail ? ' - ' + detail : ''}`);
    }
    try {
      return JSON.parse(text);
    } catch (e) {
      throw new Error('レスポンスの解析に失敗しました: ' + e.message);
    }
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('タイムアウトしました');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

function recordSuccess(recordCount) {
  const row = db.prepare('SELECT last_nonempty_count FROM sync_state WHERE id = 1').get();
  const prevBaseline = row ? row.last_nonempty_count : 0;
  // recordCountが0の同期(例: 現在の貸出0件など通常の状態)では、
  // 「最後に確認できた実データ件数」の基準値は据え置く。
  const newBaseline = recordCount > 0 ? recordCount : prevBaseline;
  db.prepare(`
    INSERT INTO sync_state (id, last_ok_at, last_error, last_error_at, consecutive_failures, last_nonempty_count, empty_sync_blocked)
    VALUES (1, ?, NULL, NULL, 0, ?, 0)
    ON CONFLICT(id) DO UPDATE SET last_ok_at = excluded.last_ok_at, last_error = NULL, consecutive_failures = 0, last_nonempty_count = excluded.last_nonempty_count, empty_sync_blocked = 0
  `).run(new Date().toISOString(), newBaseline);
}

function recordFailure(message) {
  const row = db.prepare('SELECT consecutive_failures FROM sync_state WHERE id = 1').get();
  const failures = (row ? row.consecutive_failures : 0) + 1;
  db.prepare(`
    INSERT INTO sync_state (id, last_error, last_error_at, consecutive_failures) VALUES (1, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET last_error = excluded.last_error, last_error_at = excluded.last_error_at, consecutive_failures = excluded.consecutive_failures
  `).run(message, new Date().toISOString(), failures);
  return failures;
}

// 「全データが消えている」ことを理由に同期を中断した場合の記録。
// last_nonempty_count はここでは書き換えない(次にrecordSuccessが
// 実データ付きで呼ばれるまで、基準値として保持し続ける)。
function recordBlockedEmpty(message) {
  const row = db.prepare('SELECT consecutive_failures FROM sync_state WHERE id = 1').get();
  const failures = (row ? row.consecutive_failures : 0) + 1;
  db.prepare(`
    INSERT INTO sync_state (id, last_error, last_error_at, consecutive_failures, empty_sync_blocked)
    VALUES (1, ?, ?, ?, 1)
    ON CONFLICT(id) DO UPDATE SET last_error = excluded.last_error, last_error_at = excluded.last_error_at, consecutive_failures = excluded.consecutive_failures, empty_sync_blocked = 1
  `).run(message, new Date().toISOString(), failures);
  return failures;
}

// 管理者が「データ初期化」を意図的に実行した直後に呼ぶ。
// 空になったことを正常な基準値として採用し直し、次回の同期が
// (事故ではなく意図的な変更として)ブロックされないようにする。
function resetEmptyGuard() {
  db.prepare(`
    INSERT INTO sync_state (id, last_nonempty_count, empty_sync_blocked) VALUES (1, 0, 0)
    ON CONFLICT(id) DO UPDATE SET last_nonempty_count = 0, empty_sync_blocked = 0
  `).run();
}

// 通常の同期は、スプレッドシート上に残っている過去の行を消さない
// (マージして書き直す)。例外はローカルで「全履歴削除」をしたときだけで、
// その1回だけスプレッドシートの貸出記録も完全置換する。
// サーバーが再起動しても指示が失われないよう、sync_state に保存する。
function isHistoryReplacePending() {
  const row = db.prepare('SELECT pending_history_replace FROM sync_state WHERE id = 1').get();
  return !!(row && Number(row.pending_history_replace) === 1);
}

// ローカルの「全履歴削除」が成功したときに呼ぶ。
function requestHistoryReplace() {
  db.prepare(`
    INSERT INTO sync_state (id, last_nonempty_count, empty_sync_blocked, pending_history_replace)
    VALUES (1, 0, 0, 1)
    ON CONFLICT(id) DO UPDATE SET
      last_nonempty_count = 0,
      empty_sync_blocked = 0,
      pending_history_replace = 1
  `).run();
}

function getSyncStatus() {
  return db.prepare('SELECT * FROM sync_state WHERE id = 1').get() || {
    last_ok_at: null, last_error: null, last_error_at: null, consecutive_failures: 0,
    last_nonempty_count: 0, empty_sync_blocked: 0
  };
}

// createSyncJob の opts.rsSyncDelegate を設定すると、syncFromLocal の呼び出し時に
// リモート設定ポーリング(remoteSettingsSync)を相乗りさせる。
// これにより独立した2回のGAS呼び出しが1回に削減され、レート制限リスクを軽減する。
// rsSyncDelegate は { getReports, getPolicy, handleResponse } を持つオブジェクトで、
// remote_settings_job.js から渡す。
function createSyncJob({ gasUrl, token, intervalMs = 3 * 60 * 1000, logger = console, failureWarnThreshold = 5, onResult, rsSyncDelegate } = {}) {
  let timer = null;
  let rerunTimer = null;
  let running = false;
  let pendingRerun = false;
  let debounceTimer = null;
  let nextIntervalAt = 0;
  let debounceAt = 0;
  let rerunAt = 0;
  // --- GAS呼び出し回数・レート制限対策 ---
  // 失敗が続く間は指数バックオフ(30秒→最大15分)で再試行間隔を広げ、
  // 前回同期から内容が変わっていなければ送信を省略する(30分に1回は必ず送る)。
  const BACKOFF_BASE_MS = 30 * 1000;
  const BACKOFF_MAX_MS = 15 * 60 * 1000;
  const UNCHANGED_BACKSTOP_MS = 30 * 60 * 1000;
  let backoffUntil = 0;
  let consecutiveFails = 0;
  let lastSyncedHash = '';
  let lastSyncedAt = 0;

  // リモート設定の相乗り部分だけが失敗し続けると、同期のたびに同じ警告が
  // 出続ける。同期本体の成否とは別の一時的な問題なので、固定キーで間引く。
  const rsWarnState = new Map();
  function warnThrottled(key, message, intervalMs = 5 * 60 * 1000) {
    const now = Date.now();
    const prev = rsWarnState.get(key);
    if (prev && now - prev.at < intervalMs) { prev.suppressed += 1; return; }
    const suppressed = prev ? prev.suppressed : 0;
    rsWarnState.set(key, { at: now, suppressed: 0 });
    logger.warn && logger.warn(suppressed > 0 ? `${message}（同種の警告を${suppressed}件抑制しました）` : message);
  }

  function reportResult(result, force, outcomeOverride) {
    if (typeof onResult === 'function') {
      const reportFailure = (error) => {
        try {
          logger.warn && logger.warn(`[sync] 分析結果の記録に失敗しました: ${error.message}`);
        } catch (_) { /* Diagnostics must not affect synchronization. */ }
      };
      try {
        const outcome = outcomeOverride || (result.success ? (result.skipped ? 'skipped' : 'success') : (result.skipped ? 'skipped' : 'failure'));
        const report = onResult({ trigger: force ? 'manual' : 'scheduled', outcome });
        if (report && typeof report.catch === 'function') report.catch(reportFailure);
      } catch (error) {
        reportFailure(error);
      }
    }
    return result;
  }

  // force=true(管理者の「今すぐ同期」)はバックオフと変更なしスキップを無視して必ず送る
  async function runOnce({ force = false } = {}) {
    if (!gasUrl) {
      return reportResult({ success: false, message: 'GAS_URL未設定のためスプレッドシート同期をスキップしました' }, force, 'skipped');
    }
    if (!token) {
      return reportResult({ success: false, message: 'SYNC_TOKEN未設定のためスキップしました' }, force, 'skipped');
    }
    if (!force && Date.now() < backoffUntil) {
      return reportResult({ success: false, message: '同期の再試行待ち(バックオフ中)', skipped: true }, force);
    }
    if (running) {
      pendingRerun = true;
      return reportResult({ success: false, message: '実行中のため次回にまとめます' }, force, 'queued');
    }

    running = true;
    try {
      const snapshot = gatherSnapshot();
      // 「貸出中」は0件になるのが日常的にありうる(全端末返却済みの状態)ため
      // 対象から外し、時間経過で自然にゼロへ戻ることが基本的にない
      // 貸出記録・ブラックリスト・ユーザー管理・故障一覧の合計件数だけを見る。
      const recordCount = snapshot.history.length + snapshot.blacklist.length
        + snapshot.users.length + snapshot.failures.length;
      const status = getSyncStatus();

      if (recordCount === 0 && status.last_nonempty_count > 0) {
        // 直前まで実データがあったのに、今回は主要データが全て空。
        // ローカルDBが誤って初期化・破損した可能性が高いため、このまま
        // 送信してスプレッドシート側の既存データを消してしまわないよう、
        // 送信自体を中断する(意図的な削除は「データ初期化」機能から行う想定で、
        // その場合は resetEmptyGuard() が呼ばれてこの判定をリセットする)。
        const message = `ローカルDBの貸出記録・ブラックリスト・ユーザー管理・故障一覧が全て空になっているため、スプレッドシートへの同期を中断しました(直前の同期時点では${status.last_nonempty_count}件のデータがありました)。データベースが誤って初期化・破損した可能性があります。意図的にデータを削除した場合は、管理画面の「データ初期化」から実行してください。`;
        const failures = recordBlockedEmpty(message);
        if (failures === 1 || failures % failureWarnThreshold === 0) {
          logger.warn && logger.warn(`[sync] ${message}`);
        }
        return reportResult({ success: false, message, blocked: true }, force);
      }

      const hash = crypto.createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
      const pendingHistoryReplace = isHistoryReplacePending();
      // 完全置換の指示が残っている間は、内容が同じでも送信を省略しない。
      if (!force && !pendingHistoryReplace &&
          hash === lastSyncedHash && Date.now() - lastSyncedAt < UNCHANGED_BACKSTOP_MS) {
        recordSuccess(recordCount); // 前回から変更なし: GASを呼ばず同期済みとして扱う
        return reportResult({ success: true, skipped: true }, force);
      }

      // リモート設定ポーリングを syncFromLocal に相乗りさせる。
      // rsSyncDelegate が設定されていて、かつリモート設定ジョブが受信可能な状態のときだけ有効。
      let rsPayload = null;
      if (rsSyncDelegate && typeof rsSyncDelegate.getReports === 'function') {
        try {
          rsPayload = {
            rsSync: true,
            rsResults: rsSyncDelegate.getReports(),
            rsPolicy: rsSyncDelegate.getPolicy()
          };
        } catch (e) {
          warnThrottled('sync-rs-payload', `[sync] リモート設定ペイロードの取得に失敗しました（同期は続行）: ${e.message}`);
        }
      }

      const payload = Object.assign({ action: 'syncFromLocal', token }, snapshot, rsPayload || {});
      // 全履歴削除の直後だけ、貸出記録を「過去の行も消す完全置換」にする。
      if (pendingHistoryReplace) payload.replaceHistory = true;
      const result = await postJson(gasUrl, payload);
      if (!result || result.success !== true) {
        throw new Error((result && result.message) || '同期に失敗しました(応答がsuccess:trueではありません)');
      }
      // 送信に成功した時点で指示を解除する。
      // (失敗した場合は次回の同期でもう一度完全置換を指示する)
      if (pendingHistoryReplace) {
        db.prepare('UPDATE sync_state SET pending_history_replace = 0 WHERE id = 1').run();
      }

      // リモート設定の相乗り結果を処理する。
      if (rsPayload && result.rsSync && typeof rsSyncDelegate.handleResponse === 'function') {
        try {
          await rsSyncDelegate.handleResponse(result.rsSync, rsPayload.rsResults);
        } catch (e) {
          warnThrottled('sync-rs-response', `[sync] リモート設定レスポンスの処理に失敗しました（同期は完了）: ${e.message}`);
        }
      }

      recordSuccess(recordCount);
      lastSyncedHash = hash;
      lastSyncedAt = Date.now();
      consecutiveFails = 0;
      backoffUntil = 0;
      return reportResult({ success: true }, force);
    } catch (e) {
      consecutiveFails++;
      backoffUntil = Date.now() + Math.min(BACKOFF_BASE_MS * Math.pow(2, consecutiveFails - 1), BACKOFF_MAX_MS);
      const failures = recordFailure(e.message);
      if (failures === 1 || failures % failureWarnThreshold === 0) {
        logger.warn && logger.warn(`[sync] スプレッドシートへの同期に失敗しました(${failures}回連続): ${e.message}`);
      }
      return reportResult({ success: false, message: e.message }, force);
    } finally {
      running = false;
      if (pendingRerun) {
        pendingRerun = false;
        rerunAt = Date.now() + 2000;
        rerunTimer = setTimeout(() => {
          rerunTimer = null;
          rerunAt = 0;
          runOnce();
        }, 2000);
        if (rerunTimer.unref) rerunTimer.unref();
      }
    }
  }

  function start() {
    if (timer) return;
    runOnce();
    nextIntervalAt = Date.now() + intervalMs;
    timer = setInterval(() => {
      nextIntervalAt = Date.now() + intervalMs;
      runOnce();
    }, intervalMs);
    if (timer.unref) timer.unref();
  }

  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
    if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
    if (rerunTimer) { clearTimeout(rerunTimer); rerunTimer = null; }
    pendingRerun = false;
    nextIntervalAt = 0;
    debounceAt = 0;
    rerunAt = 0;
  }

  // 書き込み系アクションの直後に呼ぶ。連打されても数秒に1回にまとめる。
  function requestSync() {
    if (debounceTimer) return;
    debounceAt = Date.now() + 5000;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      debounceAt = 0;
      runOnce();
    }, 5000);
    if (debounceTimer.unref) debounceTimer.unref();
  }

  function getSchedule() {
    if (!gasUrl || !token) {
      return { enabled: false, intervalMs, nextRunAt: null, running };
    }

    const now = Date.now();
    let periodicAt = nextIntervalAt;
    if (periodicAt && periodicAt < backoffUntil) {
      periodicAt += Math.ceil((backoffUntil - periodicAt) / intervalMs) * intervalMs;
    }
    const candidates = [periodicAt, debounceAt, rerunAt]
      .filter(at => at > 0 && at >= backoffUntil);

    return {
      enabled: true,
      intervalMs,
      nextRunAt: candidates.length ? Math.max(now, Math.min(...candidates)) : null,
      running
    };
  }

  return { start, stop, runOnce, requestSync, getSchedule };
}

// postJsonはemail_queue.js(GAS経由でのユーザー宛メール送信)からも再利用する。
module.exports = {
  createSyncJob, getSyncStatus, gatherSnapshot, resetEmptyGuard,
  requestHistoryReplace, isHistoryReplacePending, postJson
};