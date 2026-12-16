'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const adminJs = fs.readFileSync(path.join(__dirname, '..', 'js', 'admin.js'), 'utf8');

function extractFunction(name) {
  const start = adminJs.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} was not found`);
  const end = adminJs.indexOf('\n}', start);
  assert.notEqual(end, -1, `${name} end was not found`);
  return adminJs.slice(start, end + 2);
}

function createInputContext(activeElement, composing = false) {
  const context = {
    document: { activeElement },
    window: { __adminImeComposing: composing }
  };
  vm.createContext(context);
  vm.runInContext([
    extractFunction('isAdminImeComposing'),
    extractFunction('isImeCompositionEvent'),
    extractFunction('isViewTextFieldFocused'),
    extractFunction('shouldDeferViewRender'),
    'globalThis.checkFocused = isViewTextFieldFocused;',
    'globalThis.checkDeferred = shouldDeferViewRender;',
    'globalThis.checkComposition = isImeCompositionEvent;'
  ].join('\n\n'), context);
  return context;
}

test('管理画面のテキスト欄にフォーカスがある間は自動更新でDOMを書き換えない', () => {
  const input = { tagName: 'INPUT', type: 'text', isContentEditable: false };
  const context = createInputContext(input);
  const view = { contains: element => element === input };

  assert.equal(context.checkFocused(view), true);
  assert.equal(context.checkDeferred(view), true);
  assert.match(adminJs, /function shouldDeferViewRender\(view\) \{\s*return isAdminImeComposing\(\) \|\| isViewTextFieldFocused\(view\);/);
  assert.match(adminJs, /if \(shouldDeferViewRender\(view\)\) continue;/);

  context.document.activeElement = { tagName: 'INPUT', type: 'checkbox' };
  assert.equal(context.checkFocused(view), false);
  context.document.activeElement = input;
  assert.equal(context.checkFocused({ contains: () => false }), true);
  assert.equal(context.checkDeferred({ contains: () => false }), true);
});

test('日本語IME変換中は入力欄にフォーカスがなくても再描画を保留する', () => {
  const context = createInputContext(null, true);
  assert.equal(context.checkDeferred({ contains: () => false }), true);
});

test('自動更新中に入力が始まった場合は、応答後の一覧再描画も保留する', () => {
  for (const [loader, viewId] of [
    ['loadLoansData', 'loans'],
    ['loadFailures', 'failures'],
    ['loadBlacklist', 'blacklist'],
    ['loadUsers', 'users'],
    ['loadEmailVerifications', 'email-verifications'],
    ['loadRecordings', 'recordings'],
    ['loadStats', 'stats'],
    ['loadBackupsView', 'gas'],
    ['loadAuditLog', 'audit']
  ]) {
    const start = adminJs.indexOf(`async function ${loader}(`);
    assert.notEqual(start, -1, `${loader} was not found`);
    const nextFunction = adminJs.indexOf('\nfunction ', start + 1);
    const nextAsyncFunction = adminJs.indexOf('\nasync function ', start + 1);
    const end = [nextFunction, nextAsyncFunction].filter(index => index !== -1).sort((a, b) => a - b)[0];
    assert.ok(end > start, `${loader} end was not found`);
    const body = adminJs.slice(start, end);
    const guard = `shouldDeferViewRender(document.getElementById('view-${viewId}'))`;
    assert.ok(body.indexOf('await ') < body.indexOf(guard), `${loader} must check focus after awaiting data`);
  }
});

test('設定の再読み込みは入力中にローディング表示や保存状態のリセットを行わない', () => {
  const start = adminJs.indexOf('async function loadSettingsView() {');
  const end = adminJs.indexOf('\nasync function loadCloudSyncStatus()', start);
  assert.ok(start !== -1 && end > start);
  const loadSettings = adminJs.slice(start, end);
  const guard = loadSettings.indexOf('if (shouldDeferViewRender(view))');
  assert.ok(guard !== -1);
  for (const mutation of [
    'clearTimeout(settingsSaveTimer)',
    'settingsSnapshot = null',
    'settingsDirty = false',
    'setSettingsLoading(true)'
  ]) {
    assert.ok(guard < loadSettings.indexOf(mutation), `${mutation} must not run while a text field is focused`);
  }
});

test('自動保存の入力エラー表示は、入力中の欄からフォーカスを奪わない', () => {
  const start = adminJs.indexOf('async function saveSettingsNow() {');
  const end = adminJs.indexOf('\nasync function importSettings(', start);
  assert.ok(start !== -1 && end > start);
  const saveSettings = adminJs.slice(start, end);
  assert.match(saveSettings, /const invalids = validateSettingsPayload\(payload\);[\s\S]*if \(invalids\.length\) \{[\s\S]*updateSettingsSaveStatus/);
  assert.doesNotMatch(saveSettings, /\.focus\(|scrollIntoView\(/);
});

test('日本語IME変換中のEnterを管理画面の検索操作に使わず、設定保存も待つ', () => {
  const context = createInputContext(null);
  assert.equal(context.checkComposition({ key: 'Enter', isComposing: true }), true);
  assert.equal(context.checkComposition({ key: 'Enter', keyCode: 229 }), true);
  assert.equal(context.checkComposition({ key: 'Enter' }), false);

  const searchStart = adminJs.indexOf('function _docsSearchBindOnce()');
  const searchEnd = adminJs.indexOf('\nfunction _docsBindEvents()', searchStart);
  assert.ok(searchStart !== -1 && searchEnd > searchStart);
  const searchHandler = adminJs.slice(searchStart, searchEnd);
  assert.match(searchHandler, /if \(isImeCompositionEvent\(e\)\) return;\s*if \(e\.key === 'Enter'\)/);
  assert.match(adminJs, /addEventListener\('compositionend'[\s\S]*markSettingsDirty\(\)/);
  assert.match(adminJs, /if \(isAdminImeComposing\(\)\)[\s\S]*日本語入力中/);
});
