'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { writeConfigEnvValue } = require('../lib/config-env');

test('config.env の値を原子的に更新し、他の設定と再起動用の値を保持する', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dls-config-env-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const configPath = path.join(directory, 'config.env');
  fs.writeFileSync(configPath, 'GAS_URL=https://example.test/exec\nADMIN_PW=111111\n');

  writeConfigEnvValue(configPath, 'ADMIN_PW', '222222');
  writeConfigEnvValue(configPath, 'ADMIN_PW', '333333');

  const persisted = fs.readFileSync(configPath, 'utf8');
  assert.match(persisted, /^GAS_URL=https:\/\/example\.test\/exec$/m);
  assert.match(persisted, /^ADMIN_PW=333333$/m);
  assert.doesNotMatch(persisted, /^ADMIN_PW=222222$/m);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
  }
});

test('設定ファイルの置換に失敗しても元のファイルを維持し、一時ファイルを残さない', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dls-config-env-failure-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const configPath = path.join(directory, 'config.env');
  const original = 'GAS_URL=https://example.test/exec\nADMIN_PW=111111\n';
  fs.writeFileSync(configPath, original);

  const originalRename = fs.renameSync;
  fs.renameSync = function (from, to) {
    if (to === configPath) throw new Error('injected rename failure');
    return originalRename.call(fs, from, to);
  };
  try {
    assert.throws(
      () => writeConfigEnvValue(configPath, 'ADMIN_PW', '222222'),
      /injected rename failure/
    );
  } finally {
    fs.renameSync = originalRename;
  }

  assert.equal(fs.readFileSync(configPath, 'utf8'), original);
  assert.deepEqual(fs.readdirSync(directory), ['config.env']);
});

test('config.env の読み込みでENOENT以外のエラーを無視しない', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dls-config-env-directory-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const configPath = path.join(directory, 'config.env');
  fs.mkdirSync(configPath);

  assert.throws(() => writeConfigEnvValue(configPath, 'ADMIN_PW', '222222'));
  assert.equal(fs.statSync(configPath).isDirectory(), true);
});
