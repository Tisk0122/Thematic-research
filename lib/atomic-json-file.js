'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

async function writeJsonAtomically(filePath, value, { logger = console } = {}) {
  const contents = JSON.stringify(value, null, 2);
  if (typeof contents !== 'string') {
    throw new TypeError('JSONとして保存できる値を指定してください');
  }

  const directory = path.dirname(filePath);
  await fs.promises.mkdir(directory, { recursive: true });

  let mode = 0o600;
  try {
    const existing = await fs.promises.stat(filePath);
    mode = existing.mode & 0o777;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const tempPath = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`
  );
  let handle;
  try {
    handle = await fs.promises.open(tempPath, 'wx', mode);
    await handle.writeFile(contents, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.promises.rename(tempPath, filePath);
  } catch (error) {
    if (handle) {
      try {
        await handle.close();
      } catch (closeError) {
        logger.error && logger.error(`[atomic-json] 一時ファイルを閉じられません: ${closeError.message}`);
      }
    }
    try {
      await fs.promises.unlink(tempPath);
    } catch (cleanupError) {
      if (cleanupError.code !== 'ENOENT') {
        logger.error && logger.error(`[atomic-json] 一時ファイルを削除できません: ${cleanupError.message}`);
      }
    }
    throw error;
  }
}

module.exports = { writeJsonAtomically };
