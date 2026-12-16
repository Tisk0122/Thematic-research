'use strict';

const fs = require('fs');

function isTemporaryAssetName(name) {
  return typeof name === 'string' && name.startsWith('._upload_');
}

function writeRequestBodyToFile(request, filePath, maxBytes) {
  return new Promise((resolve, reject) => {
    let bytes = 0;
    let failure = null;
    let settled = false;
    let waitingForClose = false;
    const output = fs.createWriteStream(filePath, { flags: 'wx' });

    const settle = error => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(bytes);
    };

    const discard = error => {
      if (!failure) failure = error;
      request.resume();
    };

    const settleWhenClosed = () => {
      if (output.closed) {
        settle(failure);
      } else if (!waitingForClose) {
        waitingForClose = true;
        output.once('close', () => settle(failure));
      }
    };

    const stopAfterRequestError = error => {
      discard(error);
      output.destroy();
      settleWhenClosed();
    };

    request.on('data', chunk => {
      if (failure) return;
      bytes += chunk.length;
      if (bytes > maxBytes) {
        const error = new Error('アップロードサイズ上限を超えています');
        error.code = 'UPLOAD_TOO_LARGE';
        error.status = 413;
        discard(error);
        return;
      }
      if (!output.write(chunk)) request.pause();
    });

    output.on('drain', () => {
      if (!failure) request.resume();
    });

    request.once('end', () => {
      output.end();
    });

    request.once('error', error => {
      stopAfterRequestError(error);
    });

    request.once('aborted', () => {
      const error = new Error('アップロードが途中で切断されました');
      error.code = 'UPLOAD_ABORTED';
      stopAfterRequestError(error);
    });

    output.once('error', error => {
      discard(error);
      output.destroy();
      settleWhenClosed();
    });

    output.once('finish', () => {
      settleWhenClosed();
    });
  });
}

module.exports = { isTemporaryAssetName, writeRequestBodyToFile };
