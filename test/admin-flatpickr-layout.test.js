'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const css = fs.readFileSync(path.join(root, 'css', 'admin-flatpickr.css'), 'utf8');
const vendorCss = fs.readFileSync(path.join(root, 'css', 'vendor', 'flatpickr.min.css'), 'utf8');
const adminHtml = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');

const internalLayoutSelectors = new Set([
  '.flatpickr-innerContainer',
  '.flatpickr-rContainer',
  '.flatpickr-days',
  '.dayContainer',
  '.flatpickr-weekdays',
  '.flatpickr-weekdaycontainer'
]);

test('Flatpickrの日付配列はライブラリ標準の7列レイアウトを使用する', () => {
  const rules = css.matchAll(/([^{}]+)\{([^{}]*)\}/g);
  for (const [, selectorText, declarations] of rules) {
    const selectors = selectorText.split(',').map(value => value.trim());
    if (!selectors.some(selector => internalLayoutSelectors.has(selector))) continue;
    assert.doesNotMatch(
      declarations,
      /(?:^|;)\s*(?:width|min-width|max-width|flex|flex-basis|display|justify-content)\s*:/,
      `${selectorText.trim()} の寸法・flex配置をアプリCSSで上書きしてはいけません`
    );
  }
  assert.match(vendorCss, /\.flatpickr-days\{[^}]*width:307\.875px/);
  assert.match(vendorCss, /\.dayContainer\{[^}]*width:307\.875px;min-width:307\.875px;max-width:307\.875px/);
  assert.match(vendorCss, /\.flatpickr-day\{[^}]*flex-basis:14\.2857143%;max-width:39px/);
});

test('外枠の内寸はFlatpickr標準グリッド幅307.875pxを確保する', () => {
  assert.match(css, /\.flatpickr-calendar\s*\{[^}]*width:\s*330px;/);
  assert.match(css, /padding:\s*9px 10px 10px;/);
  // 330px - 左右border(2px) - 左右padding(20px) = 308px
  assert.equal(330 - 2 - 20, 308);
  assert.ok(308 >= 307.875);
});

test('狭い画面では横paddingを外し、標準グリッドを縮小しない', () => {
  assert.match(css, /@media\s*\(max-width:\s*350px\)[\s\S]*?width:\s*310px;[\s\S]*?padding-left:\s*0;[\s\S]*?padding-right:\s*0;/);
  assert.match(adminHtml, /css\/vendor\/flatpickr\.min\.css/);
  assert.match(adminHtml, /css\/admin-flatpickr\.css/);
});


test('前月・翌月の日付は判読でき、ホバーとキーボードフォーカスを別々に表示する', () => {
  assert.match(css, /\.flatpickr-day\.prevMonthDay:not\(\.flatpickr-disabled\),\s*\.flatpickr-day\.nextMonthDay:not\(\.flatpickr-disabled\)\s*\{[^}]*color:\s*var\(--text-dim\);[^}]*opacity:\s*1;[^}]*cursor:\s*pointer;/);
  assert.match(css, /\.flatpickr-day:focus:not\(:focus-visible\)[\s\S]*?background:\s*transparent;[\s\S]*?box-shadow:\s*none;/);
  assert.match(css, /\.flatpickr-day:not\(\.flatpickr-disabled\):hover[\s\S]*?background:\s*var\(--ok-dim\);/);
  assert.match(css, /\.flatpickr-day:focus-visible[\s\S]*?outline:\s*2px solid var\(--focus\);/);
  assert.match(css, /\.flatpickr-day\.flatpickr-disabled[\s\S]*?cursor:\s*not-allowed;/);
  assert.doesNotMatch(css, /\.flatpickr-day:hover,\s*\.flatpickr-day:focus\s*\{/);
});
