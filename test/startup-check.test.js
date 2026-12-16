'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { runStartupCheck, runStartupUnitTests } = require('../lib/startup-check');

const root = path.join(__dirname, '..');
const GAS_URL = 'https://script.google.com/macros/s/test-deployment/exec';

async function withProject(run) {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dls-startup-check-'));
  const configPath = path.join(projectDir, 'config.env');
  try {
    fs.writeFileSync(configPath, `GAS_URL=${GAS_URL}\n`);
    await run({ projectDir, configPath });
  } finally {
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
}

test('startup preflight runs the GAS URL and token regression suites', () => {
  const result = runStartupUnitTests(root);
  assert.equal(result.ok, true, result.message);
});

test('runs a read-only GAS authentication check using the token persisted in config.env', async () => {
  await withProject(async ({ projectDir, configPath }) => {
    const environment = {};
    let requestUrl;
    const ok = await runStartupCheck({
      projectDir,
      environment,
      runTests: false,
      fetchImpl: async (url, options) => {
        requestUrl = new URL(url);
        assert.equal(options.method, 'GET');
        assert.equal(requestUrl.searchParams.get('action'), 'getSettings');
        const persistedToken = fs.readFileSync(configPath, 'utf8')
          .match(/^SYNC_TOKEN=(.+)$/m)[1];
        assert.equal(requestUrl.searchParams.get('token'), persistedToken);
        return { ok: true, json: async () => ({ success: true, settings: {} }) };
      }
    });

    assert.equal(ok, true);
    assert.equal(environment.SYNC_TOKEN, undefined);
    assert.ok(requestUrl);
  });
});

test('uses an existing matching token without rewriting config.env', async () => {
  await withProject(async ({ projectDir, configPath }) => {
    const config = `GAS_URL=${GAS_URL}\nSYNC_TOKEN=existing-sync-token-123\n`;
    fs.writeFileSync(configPath, config);
    const ok = await runStartupCheck({
      projectDir,
      environment: { SYNC_TOKEN: 'existing-sync-token-123' },
      runTests: false,
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({ success: true, settings: {} })
      })
    });

    assert.equal(ok, true);
    assert.equal(fs.readFileSync(configPath, 'utf8'), config);
  });
});

test('blocks startup before network access when process and file tokens differ', async () => {
  await withProject(async ({ projectDir, configPath }) => {
    fs.writeFileSync(configPath, `GAS_URL=${GAS_URL}\nSYNC_TOKEN=file-token-value\n`);
    let requested = false;
    const ok = await runStartupCheck({
      projectDir,
      environment: { SYNC_TOKEN: 'different-token-value' },
      runTests: false,
      fetchImpl: async () => {
        requested = true;
        return { ok: true, json: async () => ({ success: true }) };
      }
    });

    assert.equal(ok, false);
    assert.equal(requested, false);
  });
});

test('GASトークン不一致は警告を出しつつサーバー起動を続行する（フェイルセーフ設計）', async () => {
  await withProject(async ({ projectDir }) => {
    const messages = [];
    const ok = await runStartupCheck({
      projectDir,
      environment: {},
      runTests: false,
      report: (message) => messages.push(message),
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({ success: false, message: '同期トークンが一致しません。' })
      })
    });

    // フェイルセーフ: GAS認証失敗でもサーバー起動は許可される
    assert.equal(ok, true);
    assert.ok(messages.some((message) => message.includes('一致しません') || message.includes('[警告]')));
  });
});

test('GAS接続不可は警告を出しつつサーバー起動を続行する（フェイルセーフ設計）', async () => {
  await withProject(async ({ projectDir }) => {
    const messages = [];
    const ok = await runStartupCheck({
      projectDir,
      environment: {},
      runTests: false,
      report: (message) => messages.push(message),
      fetchImpl: async () => {
        throw new Error('network unavailable');
      }
    });

    // フェイルセーフ: ネットワーク断でもサーバー起動は許可される
    assert.equal(ok, true);
    assert.ok(messages.some((message) => message.includes('[警告]') || message.includes('GAS')));
  });
});
