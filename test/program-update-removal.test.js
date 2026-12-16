'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('管理画面とサーバーからプログラム更新機能が削除されている', () => {
  const html = read('admin.html');
  const admin = read(path.join('js', 'admin.js'));
  const bindings = read(path.join('js', 'csp-bindings.js'));
  const server = read('server.js');

  assert.doesNotMatch(html, /data-view="program-update"|id="view-program-update"|program-update-card/);
  assert.doesNotMatch(admin, /program-update|ProgramUpdate/);
  assert.doesNotMatch(bindings, /program-update|ProgramUpdate|chooseProgramUpdateArchive|uploadProgramUpdateArchive/);
  assert.doesNotMatch(server, /\/api\/program-update|ProgramUpdate|PROGRAM_UPDATE/);
});
