'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'app.js'), 'utf8');
const start = source.indexOf('function _initTopSse()');
const end = source.indexOf('function _updateDoorCacheAndRender', start);
const sseSource = source.slice(start, end);

test('malformed top-level SSE events are reported instead of silently discarded', () => {
  const warnings = [];
  class MockEventSource {
    constructor(url) {
      this.url = url;
    }
    close() {}
  }
  const context = {
    ARDUINO_SERVER: 'http://localhost',
    EventSource: MockEventSource,
    window: { EventSource: MockEventSource },
    _topSse: null,
    _sseRetryDelay: 1000,
    _sseReconnectTimer: null,
    SSE_MAX_RETRY: 30000,
    console: { warn: (...args) => warnings.push(args) }
  };
  vm.runInNewContext(sseSource, context);

  context._initTopSse();
  context._topSse.onmessage({ data: '{' });

  assert.equal(warnings.length, 1);
  assert.match(warnings[0][0], /TopSSE/);
});
