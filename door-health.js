'use strict';

const DOOR_OPEN_CONFIRMATION_TIMEOUT_MS = 15 * 1000;

function createDoorHealthTracker({
  readDoorState,
  onChange = () => {},
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  now = Date.now,
  initialIssues = []
} = {}) {
  if (typeof readDoorState !== 'function') {
    throw new TypeError('readDoorState must be a function');
  }
  if (!Array.isArray(initialIssues)) {
    throw new TypeError('initialIssues must be an array');
  }

  const pending = new Map();
  const issues = new Map(initialIssues.map(issue => [issue.deviceId, { ...issue }]));
  let nextAttemptId = 0;

  function cancelPending(deviceId) {
    const attempt = pending.get(deviceId);
    if (!attempt) return;
    clearTimeoutFn(attempt.timer);
    pending.delete(deviceId);
  }

  function recordFailure(deviceId, reason) {
    if (typeof deviceId !== 'string' || !deviceId) {
      throw new TypeError('deviceId must be a non-empty string');
    }
    if (typeof reason !== 'string' || !reason) {
      throw new TypeError('reason must be a non-empty string');
    }

    cancelPending(deviceId);
    issues.set(deviceId, {
      deviceId,
      reason: reason.slice(0, 500),
      detectedAt: new Date(now()).toISOString()
    });
    onChange(getIssues());
  }

  async function confirmExpectedOpen(deviceId, attemptId) {
    const attempt = pending.get(deviceId);
    if (!attempt || attempt.id !== attemptId) return;

    try {
      const state = await readDoorState(deviceId);
      if (pending.get(deviceId)?.id !== attemptId) return;
      if (state === 'open') {
        observeDoorState(deviceId, state);
        return;
      }

      pending.delete(deviceId);
      recordFailure(deviceId, `解錠後${DOOR_OPEN_CONFIRMATION_TIMEOUT_MS / 1000}秒以内に扉が開いたことを確認できませんでした`);
    } catch (error) {
      if (pending.get(deviceId)?.id !== attemptId) return;
      pending.delete(deviceId);
      const detail = error && error.message ? error.message : String(error);
      recordFailure(deviceId, `解錠後の扉状態を確認できませんでした: ${detail}`);
    }
  }

  function expectOpen(deviceId) {
    if (typeof deviceId !== 'string' || !deviceId) {
      throw new TypeError('deviceId must be a non-empty string');
    }

    cancelPending(deviceId);
    const id = ++nextAttemptId;
    const timer = setTimeoutFn(
      () => confirmExpectedOpen(deviceId, id),
      DOOR_OPEN_CONFIRMATION_TIMEOUT_MS
    );
    if (timer && typeof timer.unref === 'function') timer.unref();
    pending.set(deviceId, { id, timer });
  }

  function observeDoorState(deviceId, state) {
    if (state !== 'open') return;

    const wasPending = pending.has(deviceId);
    cancelPending(deviceId);
    const wasIssue = issues.delete(deviceId);
    if (wasPending || wasIssue) onChange(getIssues());
  }

  function getIssues() {
    return Array.from(issues.values(), issue => ({ ...issue }));
  }

  function dispose() {
    for (const deviceId of pending.keys()) cancelPending(deviceId);
  }

  return { expectOpen, recordFailure, observeDoorState, getIssues, dispose };
}

module.exports = {
  DOOR_OPEN_CONFIRMATION_TIMEOUT_MS,
  createDoorHealthTracker
};
