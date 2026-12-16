'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');

function readSyncToken(content) {
  let token = '';
  for (const [index, rawLine] of content.split(/\r?\n/).entries()) {
    const line = index === 0 ? rawLine.replace(/^\uFEFF/, '') : rawLine;
    const match = /^\s*(?:export\s+)?SYNC_TOKEN\s*=(.*)$/.exec(line);
    if (!match) continue;

    token = match[1].trim();
    if (token.length >= 2 && (
      (token.startsWith('"') && token.endsWith('"'))
      || (token.startsWith("'") && token.endsWith("'"))
    )) {
      token = token.slice(1, -1);
    }
  }
  return token;
}

function persistSyncToken(configPath, token) {
  let content = '';
  try {
    content = fs.readFileSync(configPath, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const newline = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content ? content.split(/\r?\n/) : [];
  let found = false;
  const updatedLines = lines.map((line) => {
    if (!/^\s*(?:export\s+)?SYNC_TOKEN\s*=/.test(line)) return line;
    found = true;
    return `SYNC_TOKEN=${token}`;
  });

  if (!found) {
    if (updatedLines.length && updatedLines[updatedLines.length - 1] === '') {
      updatedLines.pop();
    }
    if (updatedLines.length) updatedLines.push('');
    updatedLines.push('# Spreadsheet sync pairing token (generated automatically)');
    updatedLines.push(`SYNC_TOKEN=${token}`);
  }

  const output = `${updatedLines.join(newline)}${newline}`;
  const tempPath = `${configPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tempPath, output, { flag: 'wx', mode: 0o600 });
    fs.chmodSync(tempPath, 0o600);
    fs.renameSync(tempPath, configPath);
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch (cleanupError) {
      if (cleanupError.code !== 'ENOENT') throw cleanupError;
    }
    throw error;
  }
}

function ensureSyncToken({ environmentValue, configPath, onWarning = () => {} }) {
  if (typeof environmentValue === 'string' && environmentValue.trim().length > 0) {
    return environmentValue;
  }

  try {
    const content = fs.readFileSync(configPath, 'utf8');
    const existingToken = readSyncToken(content);
    if (existingToken.trim()) return existingToken;
  } catch (error) {
    if (error.code !== 'ENOENT') {
      onWarning(`Could not read SYNC_TOKEN from config.env: ${error.message}`);
      return '';
    }
  }

  const token = crypto.randomBytes(16).toString('hex');
  try {
    persistSyncToken(configPath, token);
    return token;
  } catch (error) {
    onWarning(`Could not persist SYNC_TOKEN to config.env: ${error.message}`);
    return '';
  }
}

module.exports = { ensureSyncToken, persistSyncToken, readSyncToken };
