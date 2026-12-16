'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function writeConfigEnvValue(configPath, key, value) {
  let content;
  try {
    content = fs.readFileSync(configPath, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    content = '# このファイルはサーバーによって自動生成されました\n';
  }

  const lines = content.split(/\r?\n/);
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const linePattern = new RegExp(`^${escapedKey}=`);
  let found = false;
  const updatedLines = lines.map((line) => {
    if (!linePattern.test(line)) return line;
    found = true;
    return `${key}=${value}`;
  });
  if (!found) {
    if (updatedLines.length > 0 && updatedLines[updatedLines.length - 1] !== '') {
      updatedLines.push('');
    }
    updatedLines.push(`${key}=${value}`);
  }

  const tempPath = path.join(
    path.dirname(configPath),
    `.${path.basename(configPath)}.tmp-${process.pid}-${crypto.randomBytes(8).toString('hex')}`
  );
  let fd;
  try {
    fd = fs.openSync(tempPath, 'wx', 0o600);
    fs.writeFileSync(fd, updatedLines.join('\n'), 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tempPath, configPath);
  } catch (error) {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.rmSync(tempPath, { force: true }); } catch (_) { /* Preserve the original write error. */ }
    throw error;
  }
}

module.exports = { writeConfigEnvValue };
