'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { ensureSyncToken } = require('../lib/sync-token');

function withConfigFile(run) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dls-sync-token-'));
  const configPath = path.join(directory, 'config.env');
  try {
    run(configPath);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test('generates a token, stores the exact value, and reuses it on restart', () => {
  withConfigFile((configPath) => {
    fs.writeFileSync(configPath, 'GAS_URL=https://script.google.com/macros/s/id/exec\n');

    const token = ensureSyncToken({ configPath });

    assert.match(token, /^[a-f0-9]{32}$/);
    assert.match(fs.readFileSync(configPath, 'utf8'), new RegExp(`^SYNC_TOKEN=${token}$`, 'm'));
    assert.equal(ensureSyncToken({ configPath }), token);
  });
});

test('replaces an existing empty assignment instead of leaving an ephemeral token', () => {
  withConfigFile((configPath) => {
    fs.writeFileSync(configPath, 'SYNC_TOKEN=\n');

    const token = ensureSyncToken({ configPath });
    const content = fs.readFileSync(configPath, 'utf8');

    assert.match(token, /^[a-f0-9]{32}$/);
    assert.match(content, new RegExp(`^SYNC_TOKEN=${token}$`, 'm'));
    assert.doesNotMatch(content, /^SYNC_TOKEN=$/m);
    assert.equal(ensureSyncToken({ configPath }), token);
  });
});

test('reads exported and quoted tokens without changing their value', () => {
  withConfigFile((configPath) => {
    fs.writeFileSync(configPath, 'export SYNC_TOKEN="stable-token-value"\n');

    assert.equal(ensureSyncToken({ configPath }), 'stable-token-value');
    assert.equal(fs.readFileSync(configPath, 'utf8'), 'export SYNC_TOKEN="stable-token-value"\n');
  });
});

test('normalizes duplicate active token assignments to the persisted token', () => {
  withConfigFile((configPath) => {
    fs.writeFileSync(configPath, 'SYNC_TOKEN=old-value\nexport SYNC_TOKEN=\n');

    const token = ensureSyncToken({ configPath });
    const activeAssignments = fs.readFileSync(configPath, 'utf8')
      .split(/\r?\n/)
      .filter((line) => /^\s*(?:export\s+)?SYNC_TOKEN\s*=/.test(line));

    assert.equal(activeAssignments.length, 2);
    assert.deepEqual(activeAssignments, [`SYNC_TOKEN=${token}`, `SYNC_TOKEN=${token}`]);
    assert.equal(ensureSyncToken({ configPath }), token);
  });
});

test('creates a missing config file with restrictive permissions', () => {
  withConfigFile((configPath) => {
    const token = ensureSyncToken({ configPath });

    assert.match(token, /^[a-f0-9]{32}$/);
    assert.match(fs.readFileSync(configPath, 'utf8'), new RegExp(`^SYNC_TOKEN=${token}$`, 'm'));
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
    }
  });
});

test('does not enable sync with an unpersisted token when saving fails', () => {
  withConfigFile((directory) => {
    const warnings = [];
    const token = ensureSyncToken({
      configPath: path.join(directory, 'missing', 'config.env'),
      onWarning: (message) => warnings.push(message)
    });

    assert.equal(token, '');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /config\.env/);
  });
});

test('preserves an environment-provided token exactly', () => {
  withConfigFile((configPath) => {
    const token = 'environment-token';
    assert.equal(ensureSyncToken({ environmentValue: token, configPath }), token);
    assert.equal(fs.existsSync(configPath), false);
  });
});
