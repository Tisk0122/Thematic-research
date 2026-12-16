'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const backup = fs.readFileSync(path.join(root, 'local-db', 'backup.js'), 'utf8');
const install = fs.readFileSync(path.join(root, 'scripts', 'install.sh'), 'utf8');
const service = fs.readFileSync(path.join(root, 'scripts', 'templates', 'device-lending-system.service.template'), 'utf8');
const health = fs.readFileSync(path.join(root, 'scripts', 'health-check.sh'), 'utf8');

test('アップロード画像のMIMEが拡張子と一致し、SVGはサンドボックス配信する', () => {
  const area = server.slice(
    server.indexOf("url.pathname.startsWith('/assets/')"),
    server.indexOf("url.pathname.startsWith('/assets/')") + 1800
  );
  assert.match(area, /'\.webp': 'image\/webp'/);
  assert.match(area, /'\.gif': 'image\/gif'/);
  assert.match(area, /'\.svg': 'image\/svg\+xml; charset=utf-8'/);
  assert.match(area, /Content-Security-Policy.*sandbox/);
});

test('バックアップは作成直後に整合性を検証してから成功扱いにする', () => {
  const start = backup.indexOf('await db.backup(destPath);');
  assert.notEqual(start, -1);
  const after = backup.slice(start, start + 500);
  assert.match(after, /_inspectRestoreDatabase\(destPath\)/);
});

test('systemdサービスは再起動ループを制限し、書き込み範囲をプロジェクト内に限定する', () => {
  assert.match(service, /StartLimitIntervalSec=300/);
  assert.match(service, /StartLimitBurst=5/);
  assert.match(service, /Restart=on-failure/);
  assert.match(service, /ProtectSystem=full/);
  assert.doesNotMatch(service, /ProtectSystem=strict/);
  assert.match(service, /ReadWritePaths=__DIR__/);
  assert.doesNotMatch(service, /StartLimitIntervalSec=0/);
});

test('セットアップウィザードは旧既定パスワードを書き込まない', () => {
  assert.doesNotMatch(install, /W_ADMIN_PW=.*735657|ADMIN_PW=.*735657/);
  assert.match(install, /# ADMIN_PW=（初回起動時に管理画面で設定）/);
});

test('軽量ヘルスチェックはサービス・HTTP・DB・容量・バックアップ・ログを確認する', () => {
  assert.match(health, /systemctl --user is-active/);
  assert.match(health, /\/api\/devices/);
  assert.match(health, /df -Pk/);
  assert.match(health, /find "\$_dir".*'\*\.db'/);
  assert.match(health, /"level":"ERROR"/);
  assert.match(health, /exit 2/);
});
