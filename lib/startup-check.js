'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { parseGasUrl, resolveGasUrlSetting } = require('./gas-url');
const { ensureSyncToken, persistSyncToken, readSyncToken } = require('./sync-token');

const MIN_SYNC_TOKEN_LENGTH = 16;
const STARTUP_TEST_FILES = ['test/gas-url.test.js', 'test/sync-token.test.js'];

function runStartupUnitTests(projectDir, nodePath = process.execPath) {
  const result = spawnSync(nodePath, [
    '--test',
    '--test-concurrency=1',
    ...STARTUP_TEST_FILES
  ], {
    cwd: projectDir,
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true
  });

  if (result.error) {
    return { ok: false, message: `起動前テストを実行できません: ${result.error.message}` };
  }
  if (result.status !== 0) {
    return {
      ok: false,
      message: '起動前テストに失敗しました。詳細は node --test test/gas-url.test.js test/sync-token.test.js で確認してください。'
    };
  }
  return { ok: true, message: 'GAS設定・同期トークンの起動前テストに成功しました' };
}

function readTokenFromConfig(configPath) {
  try {
    return readSyncToken(fs.readFileSync(configPath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

async function verifyGasAuthentication(gasUrl, token, fetchImpl = globalThis.fetch) {
  const url = new URL(gasUrl);
  url.searchParams.set('action', 'getSettings');
  url.searchParams.set('token', token);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetchImpl(url.toString(), {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal
    });
    if (!response.ok) {
      return { ok: false, message: `GASがHTTP ${response.status}を返しました` };
    }

    let result;
    try {
      result = await response.json();
    } catch (_) {
      return { ok: false, message: 'GASからJSON応答を確認できませんでした' };
    }
    if (result && result.success === true) {
      return { ok: true, message: 'GAS側の同期トークン認証に成功しました' };
    }

    const gasMessage = result && typeof result.message === 'string' ? result.message : '';
    if (/まだペアリング|not paired/i.test(gasMessage)) {
      return { ok: false, message: 'GASが未ペアリングです。GASエディタで resetSyncPairing() を実行してください' };
    }
    if (/一致しません|token mismatch|unauthorized/i.test(gasMessage)) {
      return { ok: false, message: 'GASのSYNC_TOKENとconfig.envのSYNC_TOKENが一致しません' };
    }
    return { ok: false, message: 'GASが同期認証を拒否しました。GASの応答を確認してください' };
  } catch (error) {
    const reason = error.name === 'AbortError' ? '15秒でタイムアウトしました' : '接続できませんでした';
    return { ok: false, message: `GAS同期認証チェックに失敗しました（${reason}）` };
  } finally {
    clearTimeout(timeout);
  }
}

async function runStartupCheck({
  projectDir = path.resolve(__dirname, '..'),
  environment = process.env,
  fetchImpl = globalThis.fetch,
  runTests = true,
  report = () => {}
} = {}) {
  if (runTests) {
    const tests = runStartupUnitTests(projectDir);
    report(tests.message);
    if (!tests.ok) return false;
  }

  const gasUrlSetting = resolveGasUrlSetting(environment.GAS_URL, projectDir);
  const gasUrl = parseGasUrl(gasUrlSetting);
  if (gasUrl.error) {
    // GAS_URL未設定はエラーではなく警告。ローカル動作は継続する。
    report(`[警告] ${gasUrl.error}`);
    report('GAS_URLが未設定のため、スプレッドシート同期・メール送信は無効で起動します');
    return true;
  }
  report('GAS_URLの形式を確認しました');

  const configPath = path.join(projectDir, 'config.env');
  let token;
  try {
    const diskToken = readTokenFromConfig(configPath).trim();
    const rawEnvironmentToken = typeof environment.SYNC_TOKEN === 'string'
      ? environment.SYNC_TOKEN
      : '';
    const environmentToken = rawEnvironmentToken.trim();

    if (rawEnvironmentToken && rawEnvironmentToken !== environmentToken) {
      report('[警告] 起動環境のSYNC_TOKENに前後の空白があります。config.envを確認してください');
      return false;
    }
    if (diskToken && environmentToken && diskToken !== rawEnvironmentToken) {
      report('[警告] 起動環境のSYNC_TOKENとconfig.envのSYNC_TOKENが一致しません');
      return false;
    }

    if (diskToken) {
      token = diskToken;
    } else if (environmentToken) {
      token = environmentToken;
      persistSyncToken(configPath, token);
    } else {
      token = ensureSyncToken({ configPath });
    }
  } catch (error) {
    report(`[警告] config.envのSYNC_TOKENを確認・保存できません: ${error.message}`);
    report('SYNC_TOKENの保存をスキップして起動を続行します');
    return true;
  }

  if (!token || token.length < MIN_SYNC_TOKEN_LENGTH) {
    report(`[警告] SYNC_TOKENが未設定、または短すぎます（${MIN_SYNC_TOKEN_LENGTH}文字以上が必要です）`);
    report('GASペアリングなしで起動します。管理画面の「今すぐ同期」でペアリングを完了してください');
    return true;
  }
  report('SYNC_TOKENがconfig.envに保存され、起動環境と一致しています');

  const gasAuth = await verifyGasAuthentication(gasUrl.url, token, fetchImpl);
  if (!gasAuth.ok) {
    // GAS認証失敗はサーバー起動を止めない（フェイルセーフ設計）
    report(`[警告] ${gasAuth.message}`);
    report('GAS認証に失敗しましたが、ローカル機能は正常に動作します。管理画面の「今すぐ同期」でペアリングを完了してください');
    return true;
  }
  report(gasAuth.message);
  return true;
}

module.exports = { runStartupCheck, runStartupUnitTests, verifyGasAuthentication };
