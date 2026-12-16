'use strict';

// 扉センサーの状態遷移を監査ログ用のイベントへ変換する。
//
// ・解錠コマンド（/arduino/open）の直後に開いた  → 「扉開放」
// ・解錠コマンドなしで開いた（鍵で手動解錠した等）→ 「物理解錠」
// ・閉じた                                       → 「扉閉鎖」（開放時間つき）
//
// センサー値はシリアルの [SENSOR] 行とポーリングの両方から届くため、
// 同じ状態を二重に記録しないよう、ここでデバイスごとの最終状態を保持する。
const DEFAULT_EXPECT_WINDOW_MS = 30 * 1000;

function createDoorEventRecorder({
  audit,
  now = Date.now,
  expectWindowMs = DEFAULT_EXPECT_WINDOW_MS
} = {}) {
  if (typeof audit !== 'function') {
    throw new TypeError('audit must be a function');
  }

  const lastState = new Map();
  const expectedOpenUntil = new Map();

  function expectUnlock(deviceId) {
    if (typeof deviceId !== 'string' || !deviceId) return;
    expectedOpenUntil.set(deviceId, now() + expectWindowMs);
  }

  function observe(deviceId, state, { openedAt = null, initial = false } = {}) {
    if (typeof deviceId !== 'string' || !deviceId) return null;
    if (state !== 'open' && state !== 'closed') return null;
    const previousState = lastState.get(deviceId);
    if (previousState === state) return null;
    lastState.set(deviceId, state);

    if (state === 'open') {
      if (initial) {
        return emit('扉開放', `${deviceId} の扉が開いた状態で起動しました`, deviceId, { manual: false });
      }
      const until = expectedOpenUntil.get(deviceId);
      expectedOpenUntil.delete(deviceId);
      const expected = Number.isFinite(until) && until >= now();
      return expected
        ? emit('扉開放', `${deviceId} の扉が開きました`, deviceId, { manual: false })
        : emit(
          '物理解錠',
          `${deviceId} の扉が解錠指示なしで開きました（鍵による手動解錠の可能性）`,
          deviceId,
          { manual: true }
        );
    }

    // 起動直後に閉じていた、または開いていた記録がないまま閉じた場合は
    // 閉鎖イベントではない（監査ログを扉閉鎖で埋めない）。
    if (previousState !== 'open') return null;
    const openedMs = Number.isFinite(openedAt) ? openedAt : null;
    const seconds = openedMs !== null ? Math.max(0, Math.round((now() - openedMs) / 1000)) : null;
    const detail = `${deviceId} の扉が閉まりました${seconds !== null ? `（開放時間 約${seconds}秒）` : ''}`;
    return emit('扉閉鎖', detail, deviceId, { manual: false });
  }

  function emit(action, detail, deviceId, extra) {
    try {
      audit(action, detail, deviceId);
    } catch (_) {
      // 監査ログの失敗で扉監視そのものを止めない。
    }
    return { action, detail, target: deviceId, ...extra };
  }

  return { expectUnlock, observe };
}

module.exports = { DEFAULT_EXPECT_WINDOW_MS, createDoorEventRecorder };
