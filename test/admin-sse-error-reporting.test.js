'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'admin.js'), 'utf8');
const start = source.indexOf('function startOverviewLiveUpdates()');
const end = source.indexOf('\nfunction isAdminImeComposing()', start);
const liveUpdatesSource = source.slice(start, end);

test('malformed admin SSE events are reported without breaking polling fallback', () => {
  const eventSources = [];
  const warnings = [];
  class MockEventSource {
    constructor() { eventSources.push(this); }
    close() {}
  }
  const context = {
    EventSource: MockEventSource,
    ARDUINO_SERVER: 'http://localhost',
    overviewSSE: null,
    overviewPollTimer: null,
    document: {
      getElementById: () => ({ classList: { contains: () => false } })
    },
    setInterval: () => 1,
    clearInterval() {},
    console: { warn: (...args) => warnings.push(args) },
    loadOverview() {},
    fetchAllDoorStatus() {},
    refreshHealthStatus() {},
    pollStorageStatus() {}
  };
  vm.runInNewContext(liveUpdatesSource, context);

  context.startOverviewLiveUpdates();
  eventSources[0].onmessage({ data: '{' });

  assert.equal(warnings.length, 1);
  assert.match(warnings[0][0], /SSEイベントを解析できません/);
  assert.equal(typeof context.overviewPollTimer, 'number');
});
