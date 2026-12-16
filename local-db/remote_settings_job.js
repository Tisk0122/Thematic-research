'use strict';
// GASの「リモート設定依頼」を定期的に取りに行くジョブ。
// 外向きHTTPS(GAS)のみを使い、教室PC側でポートを開けることはない。
// 取得した依頼は承認待ちとして保管するだけで、設定へは反映しない
// (反映は管理画面での承認操作でのみ行われる: remote_settings.decide)。

const RS = require('./remote_settings');

const BACKOFF_BASE_MS = 30 * 1000;
const BACKOFF_MAX_MS = 15 * 60 * 1000;

// deps(任意): { applySettings(partial, by), snapshotBefore(), audit(action, detail, target) }
// deps を渡すと、自動適用に指定された項目は承認なしで即時適用される。渡さなければ全て承認待ちになる。
function createRemoteSettingsJob({ gasUrl, token, intervalMs = 3 * 60 * 1000, logger = console, post, onNewPending, deps } = {}) {
  const postJson = post || require('./sync').postJson;
  let timer = null;
  let activeRun = null;
  let queuedForceRun = null;
  let backoffUntil = 0;
  let fails = 0;

  // 同じ種類の警告（依頼IDやエラー文言だけが違うもの）でログが埋まらないよう、
  // 固定キー単位で間引く。抑制件数は次に出力するときにまとめて添える。
  const warnState = new Map();
  function warnThrottled(key, message, intervalMs = 5 * 60 * 1000) {
    const now = Date.now();
    const prev = warnState.get(key);
    if (prev && now - prev.at < intervalMs) { prev.suppressed += 1; return; }
    const suppressed = prev ? prev.suppressed : 0;
    warnState.set(key, { at: now, suppressed: 0 });
    logger.warn && logger.warn(suppressed > 0 ? `${message}（同種の警告を${suppressed}件抑制しました）` : message);
  }

  async function prepareAutoDeps(raw, autoKeys) {
    if (!deps || !raw || !raw.changes || typeof raw.changes !== 'object' ||
        !Object.keys(raw.changes).some(key => autoKeys.has(key))) {
      return undefined;
    }
    if (deps.snapshotBefore) {
      try {
        const snapshot = await deps.snapshotBefore();
        if (snapshot && snapshot.success === false) {
          warnThrottled('remote-snapshot-failed', `[remote-settings] 自動適用前スナップショットを作成できないため承認待ちにしました: ${snapshot.message || '不明なエラー'}`);
          return undefined;
        }
      } catch (e) {
        warnThrottled('remote-snapshot-failed', `[remote-settings] 自動適用前スナップショットを作成できないため承認待ちにしました: ${e.message}`);
        return undefined;
      }
    }
    return deps;
  }

  async function runCycle() {
    try {
      RS.expireOld();
      const reports = RS.collectReports();
      const wire = reports.map(({ _status, ...rest }) => rest);
      // 現在のポリシー(受信モード・自動適用・ローカル固定)も毎回伝え、依頼画面に表示させる。
      const res = await postJson(gasUrl, { action: 'remoteSettingsSync', token, results: wire, policy: RS.getPolicy() }, 60000);
      if (!res || res.success !== true) {
        throw new Error((res && res.message) || 'リモート設定の取得に失敗しました（応答がsuccess:trueではありません）');
      }
      RS.markReported(reports);

      let stored = 0;
      const requests = Array.isArray(res.requests) ? res.requests.slice(0, 20) : [];
      const autoKeys = new Set(RS.getState().autoKeys);
      for (const raw of requests) {
        const autoDeps = await prepareAutoDeps(raw, autoKeys);
        const r = RS.ingestRequest(raw, { token, autoDeps });
        if (r.result === 'stored') stored++;
        if (r.result === 'stored' && r.autoApplied && r.autoApplied.length > 0) {
          const labels = r.autoApplied.map(k => RS.REMOTE_SCHEMA[k].label).join('、');
          logger.info && logger.info(`[remote-settings] 依頼 ${r.id} の ${labels} を自動適用しました${r.finished ? '' : '（残りは承認待ち）'}`);
          if (deps && deps.audit) {
            try {
              await deps.audit('remote_settings_auto_apply', `リモート設定を自動適用: ${labels}（依頼 ${r.id}）${r.finished ? '' : ' 残りの項目は承認待ち'}`, r.id);
            } catch (e) {
              warnThrottled('remote-audit-failed', `[remote-settings] 自動適用の監査ログに失敗しました (${r.id}): ${e.message}`);
            }
          }
        }
        if (r.result === 'stored' && r.error) warnThrottled('remote-auto-apply-failed', `[remote-settings] 自動適用に失敗したため承認待ちにしました (${r.id}): ${r.error}`);
        if (r.result === 'invalid') warnThrottled('remote-invalid-request', `[remote-settings] 検証に失敗した依頼を破棄しました (${r.id}): ${r.reason}`);
        if (r.result === 'skipped') warnThrottled('remote-skipped-request', `[remote-settings] 不正な依頼をスキップしました: ${r.reason}`);
      }
      RS.applyCancels(res.cancelIds);

      RS.recordPoll(true);
      fails = 0;
      backoffUntil = 0;
      if (stored > 0) {
        logger.info && logger.info(`[remote-settings] 新しい設定変更の依頼を${stored}件受信しました`);
        if (onNewPending) {
          try { await onNewPending(stored); } catch (e) {
            warnThrottled('remote-notify-failed', `[remote-settings] 新規依頼の通知に失敗しました: ${e.message}`);
          }
        }
      }
      return { success: true, received: stored };
    } catch (e) {
      fails++;
      backoffUntil = Date.now() + Math.min(BACKOFF_BASE_MS * Math.pow(2, fails - 1), BACKOFF_MAX_MS);
      // GAS側が古い(remoteSettingsSync未追加)場合は、原因と対処が分かる文言にする。
      const message = /不明なアクション/.test(e.message)
        ? 'GAS側がリモート設定に未対応です。最新の gas/Code.gs を貼り付け、「新しいバージョンとしてデプロイ」してください。'
        : e.message;
      RS.recordPoll(false, message);
      if (fails === 1 || fails % 5 === 0) logger.warn && logger.warn(`[remote-settings] 取得に失敗しました(${fails}回連続): ${message}`);
      return { success: false, message };
    }
  }

  function runOnce({ force = false } = {}) {
    if (!gasUrl) return Promise.resolve({ success: false, skipped: true, message: 'GAS_URL未設定のためリモート設定の取得をスキップしました' });
    if (!token) return Promise.resolve({ success: false, skipped: true, message: 'SYNC_TOKEN未設定のためリモート設定の取得をスキップしました' });
    let mode;
    try {
      mode = RS.getState().mode;
    } catch (e) {
      const message = `リモート設定の受信状態を読み込めませんでした: ${e.message}`;
      logger.error && logger.error(`[remote-settings] ${message}`);
      return Promise.resolve({ success: false, message });
    }
    if (mode === 'off') return Promise.resolve({ success: false, skipped: true, message: 'リモート設定の受信は無効です（ローカルのみで運用中）' });
    if (activeRun) {
      if (!force) return Promise.resolve({ success: false, skipped: true, message: '実行中です' });
      if (!queuedForceRun) {
        // 承認後の強制ポーリングは、進行中の通信完了後に1回だけ実行する。
        let resolveQueued;
        const promise = new Promise(resolve => { resolveQueued = resolve; });
        queuedForceRun = { promise, resolve: resolveQueued };
      }
      return queuedForceRun.promise;
    }
    if (!force && Date.now() < backoffUntil) return Promise.resolve({ success: false, skipped: true, message: '再試行待ち' });

    const run = Promise.resolve().then(runCycle);
    activeRun = run;
    const finish = () => {
      if (activeRun === run) activeRun = null;
      if (!queuedForceRun) return;
      const queued = queuedForceRun;
      queuedForceRun = null;
      runOnce({ force: true }).then(queued.resolve, error => {
        warnThrottled('remote-force-rerun-failed', `[remote-settings] 強制取得の再実行に失敗しました: ${error.message}`);
        queued.resolve({ success: false, message: error.message });
      });
    };
    run.then(finish, finish);
    return run;
  }

  function start() {
    if (timer) return;
    const runScheduled = () => {
      Promise.resolve().then(() => runOnce()).catch(e => {
        logger.error && logger.error(`[remote-settings] 定期取得処理で予期しないエラーが発生しました: ${e.message}`);
      });
    };
    // syncJob との相乗りが有効な場合、起動時の独自ポーリングは行わない。
    // syncJob の初回実行（即時）に相乗りするので 15 秒待ちは不要。
    if (!_delegate) {
      setTimeout(runScheduled, 15 * 1000).unref();
    }
    timer = setInterval(runScheduled, intervalMs);
    if (timer.unref) timer.unref();
  }

  function stop() { if (timer) { clearInterval(timer); timer = null; } }

  // syncJob の rsSyncDelegate として渡すオブジェクトを返す。
  // これを syncJob に渡すと、syncFromLocal のたびにリモート設定ポーリングが相乗りし、
  // GAS への独立した呼び出しが削減される。
  // 相乗り後は remoteSettingsJob 側のタイマーが同じ間隔で残るが、
  // 相乗り済みのサイクルはスキップする（activeRun が設定済みのため）。
  let _delegate = null;
  function createDelegate() {
    if (_delegate) return _delegate;

    _delegate = {
      getReports() {
        RS.expireOld();
        const reports = RS.collectReports();
        // 相乗りのときは handleResponse で markReported を呼ぶので、ここでは保存しない。
        _delegate._pendingReports = reports;
        return reports.map(({ _status, ...rest }) => rest);
      },
      getPolicy() {
        return RS.getPolicy();
      },
      async handleResponse(rsSyncResult, _sentReports) {
        if (!rsSyncResult || rsSyncResult.success !== true) {
          fails++;
          backoffUntil = Date.now() + Math.min(BACKOFF_BASE_MS * Math.pow(2, fails - 1), BACKOFF_MAX_MS);
          const msg = (rsSyncResult && rsSyncResult.message) || 'リモート設定の取得に失敗しました';
          RS.recordPoll(false, msg);
          if (fails === 1 || fails % 5 === 0) logger.warn && logger.warn(`[remote-settings] 取得に失敗しました(${fails}回連続, 相乗り): ${msg}`);
          return;
        }
        // 成功時の後処理（runCycle と同等）
        const pendingReports = _delegate._pendingReports || [];
        _delegate._pendingReports = null;
        RS.markReported(pendingReports);

        let stored = 0;
        const requests = Array.isArray(rsSyncResult.requests) ? rsSyncResult.requests.slice(0, 20) : [];
        const autoKeys = new Set(RS.getState().autoKeys);
        for (const raw of requests) {
          const autoDeps = await prepareAutoDeps(raw, autoKeys);
          const r = RS.ingestRequest(raw, { token, autoDeps });
          if (r.result === 'stored') stored++;
          if (r.result === 'stored' && r.autoApplied && r.autoApplied.length > 0) {
            const labels = r.autoApplied.map(k => RS.REMOTE_SCHEMA[k].label).join('、');
            logger.info && logger.info(`[remote-settings] 依頼 ${r.id} の ${labels} を自動適用しました${r.finished ? '' : '（残りは承認待ち）'}（相乗り）`);
            if (deps && deps.audit) {
              try {
                await deps.audit('remote_settings_auto_apply', `リモート設定を自動適用: ${labels}（依頼 ${r.id}）${r.finished ? '' : ' 残りの項目は承認待ち'}`, r.id);
              } catch (e) {
                warnThrottled('remote-audit-failed', `[remote-settings] 自動適用の監査ログに失敗しました (${r.id}): ${e.message}`);
              }
            }
          }
          if (r.result === 'stored' && r.error) warnThrottled('remote-auto-apply-failed', `[remote-settings] 自動適用に失敗したため承認待ちにしました (${r.id}): ${r.error}`);
          if (r.result === 'invalid') warnThrottled('remote-invalid-request', `[remote-settings] 検証に失敗した依頼を破棄しました (${r.id}): ${r.reason}`);
          if (r.result === 'skipped') warnThrottled('remote-skipped-request', `[remote-settings] 不正な依頼をスキップしました: ${r.reason}`);
        }
        RS.applyCancels(rsSyncResult.cancelIds);
        RS.recordPoll(true);
        fails = 0;
        backoffUntil = 0;
        if (stored > 0) {
          logger.info && logger.info(`[remote-settings] 新しい設定変更の依頼を${stored}件受信しました（相乗り）`);
          if (onNewPending) {
            try { await onNewPending(stored); } catch (e) {
              warnThrottled('remote-notify-failed', `[remote-settings] 新規依頼の通知に失敗しました: ${e.message}`);
            }
          }
        }
      }
    };
    return _delegate;
  }

  return { start, stop, runOnce, createDelegate };
}

module.exports = { createRemoteSettingsJob };
