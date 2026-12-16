'use strict';

const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');

function installStub(modulePath, exports) {
  const stub = new Module(modulePath, module);
  stub.filename = modulePath;
  stub.loaded = true;
  stub.exports = exports;
  require.cache[modulePath] = stub;
}

const dbPath = require.resolve('../local-db/db');
let failScheduleRead = true;
let scheduleReads = 0;
const dbStub = {
  prepare(sql) {
    if (sql.includes('MIN(next_attempt_at)')) {
      return {
        get() {
          scheduleReads++;
          if (failScheduleRead) {
            failScheduleRead = false;
            throw new Error('temporary database error');
          }
          return { next_attempt_at: null };
        }
      };
    }
    if (sql.includes('UPDATE email_queue')) return { run: () => ({ changes: 0 }) };
    if (sql.includes('SELECT * FROM email_queue')) return { all: () => [] };
    throw new Error(`Unexpected SQL: ${sql}`);
  }
};
installStub(dbPath, dbStub);
installStub(require.resolve('../local-db/sync'), { postJson: async () => ({ success: true }) });

const { createEmailQueueWorker } = require('../local-db/email_queue');

test('email queue retries scheduling after a temporary database read error', t => {
  const timers = [];
  const errors = [];
  const worker = createEmailQueueWorker({
    gasUrl: 'https://example.test/',
    token: 'token',
    logger: { warn() {}, error: message => errors.push(message) },
    setTimer(callback, delay) {
      const timer = { callback, delay, unref() {} };
      timers.push(timer);
      return timer;
    },
    clearTimer(timer) {
      timer.cleared = true;
    }
  });
  t.after(() => worker.stop());

  worker.start();
  assert.equal(scheduleReads, 1);
  assert.match(errors[0], /temporary database error/);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].delay, 10_000);

  timers[0].callback();
  assert.equal(scheduleReads, 2);
  assert.equal(timers.length, 1);
});
