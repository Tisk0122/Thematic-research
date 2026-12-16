'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const baseCss = fs.readFileSync(path.join(root, 'css', 'admin-base.css'), 'utf8');
const componentsCss = fs.readFileSync(path.join(root, 'css', 'admin-components.css'), 'utf8');
const docsCss = fs.readFileSync(path.join(root, 'css', 'admin-docs.css'), 'utf8');
const remoteCss = fs.readFileSync(path.join(root, 'css', 'admin-remote-settings.css'), 'utf8');
const adminHtml = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');

function rule(source, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const matches = [...source.matchAll(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, 'g'))];
  assert.ok(matches.length, `${selector} rule is present`);
  return matches[matches.length - 1][1];
}

test('管理画面本文を主スクロール領域とし、一覧テーブルには縦スクロールを作らない', () => {
  const main = rule(baseCss, '.main');
  assert.match(main, /overflow-y:\s*auto/);

  const table = rule(componentsCss, '.table-wrap');
  assert.match(table, /overflow-x:\s*auto/);
  assert.match(table, /overflow-y:\s*hidden/);
  assert.match(table, /height:\s*auto/);
  assert.match(table, /max-height:\s*none/);
  assert.doesNotMatch(table, /overflow:\s*auto|overflow-y:\s*auto|height:\s*clamp/);
});

test('通常画面の一覧・説明欄に固定高と縦スクロールを適用しない', () => {
  for (const selector of [
    '#overview-device-grid',
    '#email-patterns-list,\n#teacher-report-times-list',
    '#rs-pending-list',
    '#rs-lock-list,\n#rs-auto-list',
    '#audit-list',
    '#integrity-result',
    '#spreadsheet-sync-detail,\n#spreadsheet-sync-error',
    '#integrity-repair-msg,\n#backup-status-msg',
    '#backup-storage-pending',
    '#settings-restore-list',
    '#storage-status-body,\n#storage-detection-hint,\n#storage-progress-card'
  ]) {
    const body = rule(componentsCss, selector);
    assert.doesNotMatch(body, /overflow(?:-y)?:\s*(?:auto|scroll)|(?:^|[;\s])height:\s*(?:clamp\(|\d+(?:px|vh|em))/,
      `${selector} should expand with the main content`);
  }
});

test('リモート依頼カードとドキュメント目次も画面内の独立縦スクロールを持たない', () => {
  for (const selector of ['.rs-request-card', '.rs-request-head', '.rs-request-body']) {
    const body = rule(remoteCss, selector);
    assert.doesNotMatch(body, /overflow(?:-y)?:\s*(?:auto|scroll)|height:\s*clamp|max-height:\s*\d+/);
  }
  assert.doesNotMatch(rule(docsCss, '.docs-toc'), /position:\s*sticky|max-height|overflow:\s*auto/);
  assert.doesNotMatch(rule(docsCss, '.docs-toc-list'), /overflow-y:\s*auto/);
});

test('監査一覧と長いダイアログは二重スクロールを避け、進捗非表示時に空白を残さない', () => {
  assert.match(adminHtml, /<div id="audit-list"><\/div>/);
  assert.doesNotMatch(adminHtml, /id="audit-list"[^>]*overflow-y:\s*auto/);
  assert.doesNotMatch(adminHtml, /id="settings-restore-list"[^>]*max-height|id="settings-restore-list"[^>]*overflow-y/);
  assert.doesNotMatch(adminHtml, /id="db-backup-inspect-body"[^>]*max-height|id="db-backup-inspect-body"[^>]*overflow-y/);
  assert.match(componentsCss, /#storage-progress-card\[aria-hidden="true"\]\s*\{\s*display:\s*none/);
});

test('重要なテーブル一覧は横幅不足時のみ水平スクロールを許可する', () => {
  const table = rule(componentsCss, '.table-wrap');
  assert.match(table, /overflow-x:\s*auto/);
  assert.match(table, /overscroll-behavior-x:\s*contain/);
  assert.match(table, /-webkit-overflow-scrolling:\s*touch/);
});
