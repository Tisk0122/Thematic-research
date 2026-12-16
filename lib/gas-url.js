'use strict';

const fs = require('node:fs');
const path = require('node:path');

// URL自体はソースへ埋め込まず、環境変数・config.env の順で解決する。
// parseGasUrl は値の妥当性検証だけを行い、未設定時に独自の接続先を選ばない。
// ※ config.env.example へのフォールバックは意図せずデモ GAS へ接続する危険があるため行わない。

const UNSET_ERROR =
  'config.env の GAS_URL が未設定です。導入する各拠点の Google Apps Script ' +
  '「ウェブアプリ」URL（https://script.google.com/macros/s/.../exec）を設定してください。';

function readConfigValue(filePath, key) {
  if (!fs.existsSync(filePath)) return '';

  let value = '';
  for (const [index, rawLine] of fs.readFileSync(filePath, 'utf8').split(/\r?\n/).entries()) {
    const line = index === 0 ? rawLine.replace(/^\uFEFF/, '') : rawLine;
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (!match || match[1] !== key) continue;

    value = match[2].trim();
    value = value.replace(/\s+#.*$/, '').trim();
    if (value.length >= 2 && (
      (value.startsWith('"') && value.endsWith('"'))
      || (value.startsWith("'") && value.endsWith("'"))
    )) {
      value = value.slice(1, -1);
    }
  }
  return value;
}

function resolveGasUrlSetting(environmentValue, projectDir = path.resolve(__dirname, '..')) {
  const fromEnvironment = String(environmentValue || '').trim();
  if (fromEnvironment) return fromEnvironment;

  const fromConfig = readConfigValue(path.join(projectDir, 'config.env'), 'GAS_URL').trim();
  if (fromConfig) return fromConfig;

  return '';
}

function parseGasUrl(value) {
  const configured = String(value || '').trim();
  if (!configured) return { url: '', error: UNSET_ERROR };

  try {
    const parsed = new URL(configured);
    const valid = parsed.protocol === 'https:'
      && parsed.hostname === 'script.google.com'
      && /^\/macros\/s\/[^/]+\/exec\/?$/.test(parsed.pathname)
      && !parsed.username
      && !parsed.password
      && !parsed.search
      && !parsed.hash;
    if (valid) return { url: parsed.toString(), error: '' };
  } catch (_) {
  }

  return {
    url: '',
    error: 'config.env の GAS_URL が正しくありません。Google Apps Script の「ウェブアプリ」URL（https://script.google.com/macros/s/.../exec）を確認し、設定ウィザードから修正してください。'
  };
}

module.exports = { parseGasUrl, resolveGasUrlSetting };
