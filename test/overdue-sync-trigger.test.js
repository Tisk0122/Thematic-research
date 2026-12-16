'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

function extractFunction(source, name) {
  const match = new RegExp('^function\\s+' + name + '\\s*\\(', 'm').exec(source);
  assert.ok(match, `${name} が見つかりません`);
  const end = source.indexOf('\n}', match.index);
  assert.notEqual(end, -1, `${name} の終端が見つかりません`);
  return source.slice(match.index, end + 2);
}

function runOverdueProcessor({ processed, testMode = false }) {
  const calls = [];
  const context = {
    getOperationalLDB: () => ({ processOverdueLoans: () => ({ processed }) }),
    isTestModeEnabled: () => testMode,
    scheduleSync: action => calls.push(['sync', action]),
    getCurrentSettings: () => calls.push(['settings']),
    _getOperatingModeSsePayload: () => ({ type: 'settings_changed' }),
    _broadcastSse: payload => calls.push(['sse', payload.type]),
    slog: (level, message) => calls.push(['log', level, message])
  };
  vm.runInNewContext(
    `${extractFunction(serverSource, '_processOverdueLoansAndSync')}\nglobalThis.run = _processOverdueLoansAndSync;`,
    context
  );
  context.run();
  return calls;
}

test('自動延滞処理で変更があれば設定キャッシュ・画面・シート同期を更新する', () => {
  const calls = runOverdueProcessor({ processed: 1 });
  assert.ok(calls.some(([type, action]) => type === 'sync' && action === 'updateSettings'));
  assert.ok(calls.some(([type]) => type === 'settings'));
  assert.ok(calls.some(([type, payloadType]) => type === 'sse' && payloadType === 'settings_changed'));
});

test('延滞変更がない場合とテストモードでは本番同期を発火しない', () => {
  assert.equal(runOverdueProcessor({ processed: 0 }).some(([type]) => type === 'sync'), false);
  assert.equal(runOverdueProcessor({ processed: 1, testMode: true }).some(([type]) => type === 'sync'), false);
});
