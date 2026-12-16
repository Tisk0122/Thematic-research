'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');
const adminJs = fs.readFileSync(path.join(root, 'js', 'admin.js'), 'utf8');
const cspBindings = fs.readFileSync(path.join(root, 'js', 'csp-bindings.js'), 'utf8');

test('設定は先生向け・高度・開発者向けに分かれ、折りたたみUIを持たない', () => {
  const categories = [...html.matchAll(/data-settings-category-tab="([^"]+)"/g)].map(match => match[1]);

  assert.deepEqual(categories, ['teacher', 'advanced', 'developer']);
  assert.match(html, /aria-label="設定カテゴリ"/);
  assert.doesNotMatch(html, /settings-tools-buttons|settings-group-chevron|すべて開く|すべて閉じる/);
  assert.doesNotMatch(html, /<button[^>]*class="settings-group-head"/);
  assert.doesNotMatch(html, /id="settings-group-body-/);
  assert.doesNotMatch(adminJs, /initSettingsGroups|toggleSettingsGroup|settings_groups_collapsed/);
  assert.doesNotMatch(cspBindings, /openAllSettingsGroups|closeAllSettingsGroups|toggleSettingsGroup/);
});

test('テスト機能は開発者向け、利用停止と通知は先生向けに分類する', () => {
  assert.match(html, /<div class="card" data-settings-category="developer" style="border-color:var\(--warn-strong\);">[\s\S]*?<div class="card-title">テストモード<\/div>/);
  assert.match(html, /<div class="card" data-settings-category="developer" id="test-mode-scenario-card">/);
  assert.match(html, /<div class="card" data-settings-category="teacher">[\s\S]*?<div class="card-title">利用停止の表示<\/div>/);
  assert.match(adminJs, /mail:\s*'teacher'/);
  assert.match(adminJs, /maintenance:\s*'developer'/);
  assert.match(html, /<div class="card" id="admin-password-card" data-settings-category="advanced">/);
});

test('設定検索はカテゴリをまたいで検索し、結果選択時に該当カテゴリへ移動する', () => {
  assert.match(html, /全カテゴリから検索/);
  assert.match(adminJs, /function getSettingsCardCategory\(card\)/);
  assert.match(adminJs, /function setSettingsCategory\(category\)/);
  assert.match(adminJs, /const categoryMatch = !!q \|\| getSettingsCardCategory\(card\) === activeSettingsCategory/);
  assert.match(adminJs, /setSettingsCategory\(getSettingsCardCategory\(card\)\);\s*filterSettings\(/);
});
