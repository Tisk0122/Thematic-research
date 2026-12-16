'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'ui.js'), 'utf8');
const start = source.indexOf('function startDoorPolling(');
const end = source.indexOf('function stopDoorPolling()', start);
const pollingSource = source.slice(start, end);

function createHarness() {
  const eventSources = [];
  const timers = [];
  class MockEventSource {
    constructor(url) {
      this.url = url;
      eventSources.push(this);
    }
    close() { this.closed = true; }
  }
  const context = {
    window: { EventSource: MockEventSource },
    EventSource: MockEventSource,
    ARDUINO_SERVER: 'http://localhost',
    document: {
      getElementById: () => null,
      querySelector: () => ({ id: 'page-checkout-door' })
    },
    _doorPollTimer: null,
    _doorPollTimeout: null,
    _doorNotOpenedTimer: null,
    _doorOpenWarningTimer: null,
    _doorEventSource: null,
    _doorPollGeneration: 0,
    DOOR_POLL_INTERVAL_MS: 200,
    DOOR_CLOSE_TIMEOUT_MS: 60_000,
    DOOR_OPEN_WARNING_MS: 30_000,
    stopDoorPolling() {},
    processDoorState() { return false; },
    localCall: async () => ({ connected: true, doors: { 'CB-01': 'open' } }),
    dlog() {},
    console: { warn() {}, error() {} },
    setTimeout(callback, delay) {
      const timer = { callback, delay, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout(timer) { timer.cleared = true; }
  };
  vm.runInNewContext(pollingSource, context);
  return { context, eventSources, timers };
}

test('reconnected door SSE sources keep reconnect handling enabled', () => {
  const { context, eventSources, timers } = createHarness();
  context.startDoorPolling(() => {}, () => {}, 'CB-01');

  assert.equal(eventSources.length, 1);
  eventSources[0].onerror();
  const firstReconnect = timers.find(timer => timer.delay === 3000);
  assert.ok(firstReconnect);
  firstReconnect.callback();

  assert.equal(eventSources.length, 2);
  assert.equal(typeof eventSources[1].onerror, 'function');
  eventSources[1].onerror();
  assert.equal(timers.filter(timer => timer.delay === 3000).length, 2);
});

test('an EventSource constructor failure is logged and leaves polling active', async () => {
  const { context, timers } = createHarness();
  const warnings = [];
  context.console.warn = (...args) => warnings.push(args);
  context.EventSource = class {
    constructor() { throw new Error('SSE unavailable'); }
  };
  context.window.EventSource = context.EventSource;

  context.startDoorPolling(() => {}, () => {}, 'CB-01');
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(warnings.length, 1);
  assert.ok(timers.some(timer => timer.delay === context.DOOR_POLL_INTERVAL_MS));
  assert.ok(timers.some(timer => timer.delay === 3000));
});
