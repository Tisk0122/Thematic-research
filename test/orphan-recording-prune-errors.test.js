'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const start = source.indexOf('const ORPHAN_MIN_AGE_MS');
const end = source.indexOf('\nasync function remuxAndConvert(', start);
const pruneSource = source.slice(start, end);

function createHarness(fsp) {
  const warnings = [];
  let removed = false;
  const context = {
    fsp: { ...fsp, rm: async () => { removed = true; } },
    path,
    isTestModeEnabled: () => false,
    _listAllRecordingFolders: async () => [{ folder: 'recording', sessionId: 'session-1' }],
    slog: (level, message) => {
      if (level === 'WARN') warnings.push(message);
    },
    analyticsLog: { record() {} },
    console
  };
  vm.runInNewContext(`${pruneSource}\nglobalThis.prune = _pruneOrphanRecordings;`, context);
  return { context, warnings, wasRemoved: () => removed };
}

test('orphan cleanup preserves recordings when file metadata cannot be read', async () => {
  const error = Object.assign(new Error('permission denied'), { code: 'EACCES' });
  const { context, warnings, wasRemoved } = createHarness({
    readdir: async () => ['recording.webm'],
    stat: async () => { throw error; }
  });

  await context.prune();

  assert.equal(wasRemoved(), false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /削除を保留/);
});

test('orphan cleanup reports inaccessible directories and skips them', async () => {
  const error = Object.assign(new Error('permission denied'), { code: 'EACCES' });
  const { context, warnings, wasRemoved } = createHarness({
    readdir: async () => { throw error; }
  });

  await context.prune();

  assert.equal(wasRemoved(), false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /フォルダーの確認に失敗/);
});
