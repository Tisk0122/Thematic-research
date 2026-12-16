'use strict';

function validateLocalSettings({ assetConfig, captureDeviceId }) {
  if (assetConfig !== undefined) {
    if (!assetConfig || typeof assetConfig !== 'object' || Array.isArray(assetConfig)) {
      return 'アセット設定はオブジェクトで指定してください';
    }
    for (const [name, enabled] of Object.entries(assetConfig)) {
      if (!name || ['__proto__', 'constructor', 'prototype'].includes(name) || typeof enabled !== 'boolean') {
        return 'アセット設定の項目が不正です';
      }
    }
  }
  if (captureDeviceId !== undefined && typeof captureDeviceId !== 'string') {
    return '撮影デバイスIDは文字列で指定してください';
  }
  return null;
}

let settingsTransactionQueue = Promise.resolve();
let activeSettingsTransactions = 0;

function withSettingsTransactionLock(work) {
  const result = settingsTransactionQueue.then(async () => {
    activeSettingsTransactions++;
    try {
      return await work();
    } finally {
      activeSettingsTransactions--;
    }
  });
  settingsTransactionQueue = result.then(() => undefined, () => undefined);
  return result;
}

function isSettingsTransactionActive() {
  return activeSettingsTransactions > 0;
}

async function _applySettingsTransaction({
  assetConfig,
  captureDeviceId,
  remoteSettings,
  readLocalConfig,
  writeLocalConfig,
  getSettings,
  applySettings,
  createSafetyBackup,
  validateBeforeApply,
  afterApply,
  operation = 'SETTINGS_IMPORT',
  logger = console
}) {
  const failedCode = `${operation}_FAILED`;
  const validationError = validateLocalSettings({ assetConfig, captureDeviceId });
  if (validationError) {
    return {
      status: 400,
      body: { ok: false, code: 'INVALID_SETTINGS', error: validationError }
    };
  }

  let previousLocal;
  let previousSettings;
  let settingsApplyAttempted = false;
  let localWriteAttempted = false;
  let afterApplyAttempted = false;

  try {
    previousLocal = await readLocalConfig();
    previousSettings = await getSettings();
  } catch (error) {
    logger.error && logger.error(`[${operation.toLowerCase()}] 現在の設定を読み込めません: ${error.message}`);
    return {
      status: 500,
      body: { ok: false, code: failedCode, error: '現在の設定を読み込めませんでした。' }
    };
  }

  if (validateBeforeApply) {
    try {
      const validationResult = await validateBeforeApply(previousSettings, previousLocal);
      if (validationResult) return validationResult;
    } catch (error) {
      logger.error && logger.error(`[${operation.toLowerCase()}] 設定の事前検証に失敗しました: ${error.message}`);
      return {
        status: 500,
        body: { ok: false, code: failedCode, error: '設定を変更する前の検証に失敗しました。' }
      };
    }
  }

  if (createSafetyBackup) {
    let backup;
    try {
      backup = await createSafetyBackup(previousSettings, previousLocal);
    } catch (error) {
      logger.error && logger.error(`[${operation.toLowerCase()}] 事前バックアップに失敗しました: ${error.message}`);
      return {
        status: 503,
        body: { ok: false, code: `${operation}_BACKUP_FAILED`, error: '事前バックアップを作成できないため、設定は変更されていません。' }
      };
    }
    if (!backup || backup.success !== true) {
      logger.error && logger.error(`[${operation.toLowerCase()}] 事前バックアップを作成できません: ${backup && backup.message || 'unknown error'}`);
      return {
        status: 503,
        body: { ok: false, code: `${operation}_BACKUP_FAILED`, error: '事前バックアップを作成できないため、設定は変更されていません。' }
      };
    }
  }

  const nextLocal = { ...previousLocal };
  if (assetConfig !== undefined) nextLocal.assetConfig = assetConfig;
  if (captureDeviceId !== undefined) nextLocal.captureDeviceId = captureDeviceId;

  try {
    settingsApplyAttempted = true;
    const applyResult = await applySettings(remoteSettings);
    localWriteAttempted = true;
    await writeLocalConfig(nextLocal);
    if (afterApply) {
      afterApplyAttempted = true;
      await afterApply({ previousSettings, remoteSettings });
    }
    return {
      status: 200,
      body: { ok: true, ...(applyResult && applyResult.updatedAt ? { updatedAt: applyResult.updatedAt } : {}) }
    };
  } catch (error) {
    if (error.code === 'INVALID_SETTINGS' && !localWriteAttempted && !afterApplyAttempted) {
      return {
        status: 400,
        body: { ok: false, code: 'INVALID_SETTINGS', error: error.message }
      };
    }

    const rollbackErrors = [];
    if (settingsApplyAttempted) {
      try {
        await applySettings(previousSettings);
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    if (localWriteAttempted) {
      try {
        await writeLocalConfig(previousLocal);
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }

    const partial = rollbackErrors.length > 0 || afterApplyAttempted;
    logger.error && logger.error(
      `[${operation.toLowerCase()}] 設定変更に失敗しました: ${error.message}${rollbackErrors.length ? `; rollback failed: ${rollbackErrors.map(e => e.message).join('; ')}` : ''}`
    );
    return {
      status: 500,
      body: {
        ok: false,
        code: partial ? `${operation}_PARTIAL` : failedCode,
        partial,
        error: partial
          ? '設定変更の復元に失敗し、一部の設定が変更された可能性があります。画面を再読み込みして状態を確認してください。'
          : '設定を変更できませんでした。変更前の状態へ復元しました。'
      }
    };
  }
}

function applySettingsTransaction(options) {
  return withSettingsTransactionLock(() => _applySettingsTransaction(options));
}

module.exports = {
  applySettingsTransaction,
  isSettingsTransactionActive,
  validateLocalSettings,
  withSettingsTransactionLock
};
