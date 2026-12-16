'use strict';

// 夜間消灯（エコモードの画面消灯）の開始時刻は、初期値を19:00から20:00へ
// 変更した。既定値の一致と、旧初期値で保存済みの設定の移行を検証する。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eco-night-start-'));
process.env.LOCAL_DB_PATH = path.join(tempDir, 'app.db');
const db = require('../local-db/db');
const LDB = require('../local-db/lending');

const root = path.join(__dirname, '..');

function storeSettings(data) {
  db.prepare(`
    INSERT INTO settings (id, data_json, updated_at, updated_by) VALUES (1, ?, ?, 'test')
    ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at
  `).run(JSON.stringify(data), new Date().toISOString());
}

test('夜間消灯の開始時刻の初期値は20:00', () => {
  assert.equal(LDB.DEFAULT_SETTINGS.ecoModeNightStart, '20:00');

  db.exec('DELETE FROM settings;');
  assert.equal(LDB.getSettings().settings.ecoModeNightStart, '20:00');
});

test('旧初期値19:00で保存された設定は20:00へ移行し、それ以外の値は尊重する', () => {
  storeSettings({ ...LDB.DEFAULT_SETTINGS, ecoModeNightStart: '19:00' });
  assert.equal(LDB.getSettings().settings.ecoModeNightStart, '20:00', '旧初期値は新しい初期値へ寄せる');

  storeSettings({ ...LDB.DEFAULT_SETTINGS, ecoModeNightStart: '18:30' });
  assert.equal(LDB.getSettings().settings.ecoModeNightStart, '18:30', '明示的に設定した値は変えない');

  storeSettings({ ...LDB.DEFAULT_SETTINGS, ecoModeNightStart: '21:00' });
  assert.equal(LDB.getSettings().settings.ecoModeNightStart, '21:00');
});

test('キオスク・管理画面のフォールバック値も20:00で揃っている', () => {
  const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8');

  assert.match(read('js', 'ui.js'), /ecoModeNightStart: '20:00'/);
  assert.match(read('js', 'eco-mode.js'), /settings\.ecoModeNightStart \|\| '20:00'/);
  assert.match(read('js', 'admin.js'), /s\.ecoModeNightStart \|\| '20:00'/);
  assert.match(
    read('js', 'admin.js'),
    /document\.getElementById\('set-eco-mode-night-start'\)\.value \|\| '20:00'/
  );
  assert.match(read('admin.html'), /初期設定は20:00〜翌5:00/);
  // 19:00 が既定値として残っていないこと。
  assert.doesNotMatch(read('local-db', 'lending.js'), /ecoModeNightStart: '19:00'/);
});
