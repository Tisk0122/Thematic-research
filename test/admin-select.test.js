'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'admin.html'), 'utf8');

test('管理画面のすべてのselectが共通のカスタムドロップダウンを使う', () => {
  const selects = [...HTML.matchAll(/<select\b[^>]*>/g)].map(([tag]) => tag);
  assert.ok(selects.length > 0, '管理画面にselectが存在する');

  const unenhancedSelects = selects.filter(tag => {
    const classValue = tag.match(/\bclass=["']([^"']*)["']/)?.[1] || '';
    return !classValue.split(/\s+/).includes('select');
  });

  assert.deepEqual(unenhancedSelects, [], 'カスタムドロップダウンの対象外になるselectがない');
});
