'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'global-suspension-'));
process.env.LOCAL_DB_PATH = path.join(tempDir, 'test.db');

const db = require('../local-db/db');
const LDB = require('../local-db/lending');

const root = path.join(__dirname, '..');
const adminHtml = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');
const adminJs = fs.readFileSync(path.join(root, 'js', 'admin.js'), 'utf8');
const cspBindings = fs.readFileSync(path.join(root, 'js', 'csp-bindings.js'), 'utf8');

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} was not found`);
  const end = source.indexOf('\n}', start);
  assert.notEqual(end, -1, `${name} end was not found`);
  return source.slice(start, end + 2);
}

function resetDatabase(settings) {
  db.exec('DELETE FROM active_loans; DELETE FROM history; DELETE FROM users; DELETE FROM blacklist; DELETE FROM settings;');
  db.prepare(`
    INSERT INTO settings (id, data_json, updated_at, updated_by)
    VALUES (1, ?, ?, 'test')
  `).run(JSON.stringify(Object.assign({}, LDB.DEFAULT_SETTINGS, settings)), new Date().toISOString());
}

test('管理画面に全体休止の期限変更と即時解除の操作がある', () => {
  for (const id of [
    'global-suspension-status',
    'set-global-suspension-until',
    'set-global-suspension-apply',
    'set-global-suspension-clear'
  ]) {
    assert.match(adminHtml, new RegExp(`id="${id}"`), `${id} がHTMLに存在すること`);
  }
  assert.match(adminHtml, /延滞による自動停止を含む/);
  assert.match(adminHtml, /ブラックリストの個人制限は解除されません/);
  assert.match(adminJs, /function _globalSuspensionFromForm\(\)/);
  assert.match(adminJs, /function applyGlobalSuspensionUntil\(\)/);
  assert.match(adminJs, /function clearGlobalSuspension\(\)/);
  assert.match(adminJs, /overdueLendingSuspendedUntil: _overdueSuspensionEdit/);
  assert.match(cspBindings, /applyGlobalSuspensionUntil\(\)/);
  assert.match(cspBindings, /clearGlobalSuspension\(\)/);
});

test('管理画面の再開予定は日付のみの休止終了日の翌日を表示する', () => {
  const context = {
    Date,
    Number,
    String,
    fmtDateTime: value => `日時:${value}`
  };
  vm.createContext(context);
  vm.runInContext(
    `${extractFunction(adminJs, '_formatGlobalSuspensionResume')}
    globalThis.format = _formatGlobalSuspensionResume;`,
    context
  );

  assert.equal(context.format('2026-12-07'), '2026年12月8日 00:00');
  assert.equal(context.format('2026-12-31'), '2027年1月1日 00:00');
  assert.equal(context.format('2028-02-29'), '2028年3月1日 00:00');
  assert.equal(context.format('2026-02-30'), '期限を確認してください');
  assert.equal(context.format('2026-12-07T08:30:00.000Z'), '日時:2026-12-07T08:30:00.000Z');
});

test('自動全体停止の期限を変更でき、空にすると即時解除できる', () => {
  resetDatabase({ overdueGlobalSuspensionEnabled: true });
  const future = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();

  const changed = LDB.updateSettings({
    passcode: 'authenticated',
    data: JSON.stringify({ overdueLendingSuspendedUntil: future }),
    updatedBy: 'test'
  });
  assert.equal(changed.success, true);
  assert.equal(changed.settings.overdueLendingSuspendedUntil, future);
  assert.equal(LDB.getSettings().settings.overdueLendingSuspendedUntil, future);

  const cleared = LDB.updateSettings({
    passcode: 'authenticated',
    data: JSON.stringify({ overdueLendingSuspendedUntil: '' }),
    updatedBy: 'test'
  });
  assert.equal(cleared.success, true);
  assert.equal(cleared.settings.overdueLendingSuspendedUntil, '');
  assert.equal(LDB.getSettings().settings.overdueLendingSuspendedUntil, '');
});

test('不正な全体停止期限は保存せず、設定を壊さない', () => {
  resetDatabase({ overdueGlobalSuspensionEnabled: true });
  const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  LDB.updateSettings({
    passcode: 'authenticated',
    data: JSON.stringify({ overdueLendingSuspendedUntil: future }),
    updatedBy: 'test'
  });

  const invalid = LDB.updateSettings({
    passcode: 'authenticated',
    data: JSON.stringify({ overdueLendingSuspendedUntil: 'not-a-date' }),
    updatedBy: 'test'
  });
  assert.equal(invalid.success, false);
  assert.equal(invalid.code, 'INVALID_SETTINGS');
  assert.equal(LDB.getSettings().settings.overdueLendingSuspendedUntil, future);
});
