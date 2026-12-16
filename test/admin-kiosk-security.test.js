'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const adminJs = fs.readFileSync(path.join(__dirname, '..', 'js', 'admin.js'), 'utf8');
const fullscreenJs = fs.readFileSync(path.join(__dirname, '..', 'js', 'fullscreen.js'), 'utf8');
const kioskLayoutCss = fs.readFileSync(path.join(__dirname, '..', 'css', 'layout.css'), 'utf8');
const kioskBrowserArgs = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'lib-kiosk-browser-args.sh'), 'utf8');

test('管理者パスワード入力は自動補完・保存・キーボード補助を無効化する', () => {
  // 属性はセキュリティ属性マップにまとめ、各入力へ setAttribute で反映する。
  assert.match(adminJs, /autocomplete:\s*'off'/);
  assert.match(adminJs, /'data-1p-ignore':\s*'true'/);
  assert.match(adminJs, /'data-lpignore':\s*'true'/);
  assert.match(adminJs, /autocapitalize:\s*'off'/);
  assert.match(adminJs, /spellcheck:\s*'false'/);
  assert.match(adminJs, /field\.setAttribute\(name, value\)/);
});

test('全画面化の解除キーとページ内の脱出系ショートカットを抑止する', () => {
  assert.match(fullscreenJs, /key === 'Escape'/);
  assert.match(fullscreenJs, /key === 'F11'/);
  assert.match(fullscreenJs, /key === 'F12'/);
  assert.match(fullscreenJs, /stopPropagation\(\)/);
});

test('キオスク画面はFullscreen APIの終了オーバーレイを使わず、全画面ウィンドウで運用する', () => {
  assert.match(fullscreenJs, /const IS_KIOSK = pageAttr === 'kiosk'/);
  assert.match(fullscreenJs, /if \(IS_KIOSK\) return;\s*if \(isFullscreen\(\)\) return;[\s\S]*?if \(isWindowFullscreen\(\)\) return;/);
  assert.match(kioskLayoutCss, /body\[data-page="kiosk"\]\s*\{[^}]*overscroll-behavior:\s*none;[^}]*touch-action:\s*pan-y;/);
  assert.match(kioskLayoutCss, /body\[data-page="kiosk"\] \.scroll-area,[\s\S]*?overscroll-behavior:\s*none;[\s\S]*?touch-action:\s*pan-y;/);
  assert.match(kioskBrowserArgs, /--kiosk/);
  assert.match(kioskBrowserArgs, /--overscroll-history-navigation=0/);
});
