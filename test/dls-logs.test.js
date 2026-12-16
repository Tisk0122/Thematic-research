'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const source = fs.readFileSync(path.join(__dirname, '..', 'dls.sh'), 'utf8');

test('ログメニューからセットアップログを選び、apt/npm ciの失敗内容を表示できる', () => {
  assert.match(source, /ui_opt "install"\s+"セットアップログ"\s+"logs\/install\.log（apt・npm ci等の失敗原因）"/);
  assert.match(source, /install\) _render_plain_log "\$\{PROJECT_DIR\}\/logs\/install\.log"/);
  assert.match(source, /logs\/install\.log\|logs\/install\.log（セットアップ/);
  assert.match(source, /server\|errwarn\|install\|launcher/);
});

test('ログがまだない場合はセットアップまたはアプリ実行を案内する', () => {
  assert.match(source, /選択したログファイルはまだありません。セットアップまたはアプリを実行すると、対応するログが作成されます/);
});
