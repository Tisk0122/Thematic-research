'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const remoteSettingsSource = fs.readFileSync(path.join(__dirname, '..', 'local-db', 'remote_settings.js'), 'utf8');
const apiSource = fs.readFileSync(path.join(__dirname, '..', 'local-db', 'remote_settings_api.js'), 'utf8');

function createConfigHarness({ failOn } = {}) {
  const db = {
    row: {
      mode: 'approve',
      locked_keys_json: '[]',
      auto_keys_json: '["maintenanceMode"]',
      last_poll_at: null,
      last_ok_at: null,
      last_error: null
    },
    prepare(sql) {
      return {
        run: (...values) => {
          if (failOn && sql.includes(failOn)) throw new Error('database unavailable');
          if (sql.includes('INSERT OR IGNORE') && !db.row) {
            db.row = { mode: 'approve', locked_keys_json: '[]', auto_keys_json: '[]' };
          } else if (sql.includes('SET mode = ?')) db.row.mode = values[0];
          else if (sql.includes('SET locked_keys_json = ?')) db.row.locked_keys_json = values[0];
          else if (sql.includes('SET auto_keys_json = ?')) db.row.auto_keys_json = values[0];
        },
        get: () => db.row
      };
    },
    transaction(work) {
      return () => {
        const previous = { ...db.row };
        try {
          return work();
        } catch (error) {
          db.row = previous;
          throw error;
        }
      };
    }
  };
  const context = {
    db,
    MODES: ['approve', 'off', 'auto'],
    DEFAULT_AUTO_KEYS: ['maintenanceMode'],
    REMOTE_SCHEMA: {
      maintenanceMode: { autoApplyAllowed: true },
      blThreshold: { autoApplyAllowed: true }
    }
  };
  const start = remoteSettingsSource.indexOf('function _ensureState()');
  const end = remoteSettingsSource.indexOf('\nfunction getPolicy()', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  vm.runInNewContext(
    `${remoteSettingsSource.slice(start, end)}\nglobalThis.getState = getState; globalThis.setConfig = setConfig;`,
    context
  );
  return { db, getState: context.getState, setConfig: context.setConfig };
}

function createApiHarness({ audit, setConfig, decide, job, logger = { warn() {}, info() {} } } = {}) {
  const warnings = [];
  const RS = {
    REMOTE_SCHEMA: { maintenanceMode: { label: 'メンテナンスモード' } },
    expireOld() {},
    getSettings: () => ({ success: true, settings: {} }),
    settingsVersion: () => 'version',
    getState: () => ({ mode: 'approve', lockedKeys: [], autoKeys: [] }),
    getRequest: () => ({ createdBy: 'operator' }),
    decide: decide || (() => ({ ok: true, status: 'applied', appliedKeys: ['maintenanceMode'] })),
    setConfig: setConfig || (() => ({ mode: 'off', lockedKeys: [], autoKeys: [] }))
  };
  const context = {
    module: { exports: {} },
    require: name => {
      if (name === './remote_settings') return RS;
      throw new Error(`unexpected module: ${name}`);
    }
  };
  vm.runInNewContext(apiSource, context);
  const api = context.module.exports.createRemoteSettingsApi({
    getSettings: () => ({ success: true, settings: {} }),
    applySettings() {},
    audit: audit || (async () => {}),
    logger: {
      info() {},
      warn: message => { warnings.push(message); logger.warn && logger.warn(message); }
    },
    job
  });
  return { api, warnings };
}

test('リモート設定の不正入力はDB更新前に拒否し、DB障害時は全変更をロールバックする', () => {
  const invalid = createConfigHarness();
  assert.throws(
    () => invalid.setConfig({ mode: 'off', lockedKeys: ['unknown'] }),
    error => error.code === 'INVALID_REMOTE_SETTINGS_CONFIG'
  );
  assert.equal(invalid.db.row.mode, 'approve');
  assert.equal(invalid.db.row.locked_keys_json, '[]');

  const failing = createConfigHarness({ failOn: 'locked_keys_json' });
  assert.throws(
    () => failing.setConfig({ mode: 'off', lockedKeys: ['maintenanceMode'] }),
    /database unavailable/
  );
  assert.equal(failing.db.row.mode, 'approve');
  assert.equal(failing.db.row.locked_keys_json, '[]');
});

test('保存済みポリシーが破損したら自動適用を無効化し、状態エラーを返す', () => {
  const corruptAuto = createConfigHarness();
  corruptAuto.db.row.auto_keys_json = '{invalid';
  const autoState = corruptAuto.getState();
  assert.equal(autoState.mode, 'off');
  assert.deepEqual(Array.from(autoState.autoKeys), []);
  assert.match(autoState.lastError, /自動適用設定/);

  const corruptLocks = createConfigHarness();
  corruptLocks.db.row.locked_keys_json = 'null';
  const lockState = corruptLocks.getState();
  assert.equal(lockState.mode, 'off');
  assert.deepEqual(Array.from(lockState.autoKeys), []);
  assert.match(lockState.lastError, /ローカル固定設定/);
});

test('リモート設定APIは無効な本文・DB障害・監査失敗を区別して返す', async () => {
  const invalidBody = createApiHarness();
  assert.equal((await invalidBody.api.handle('POST', '/api/remote-settings/config', 'null')).status, 400);

  const invalidConfig = createApiHarness({
    setConfig: () => {
      const error = new Error('invalid mode');
      error.code = 'INVALID_REMOTE_SETTINGS_CONFIG';
      throw error;
    }
  });
  assert.equal((await invalidConfig.api.handle('POST', '/api/remote-settings/config', '{}')).status, 400);

  const dbFailure = createApiHarness({ setConfig: () => { throw new Error('C:\\private\\database.db'); } });
  const failed = await dbFailure.api.handle('POST', '/api/remote-settings/config', '{}');
  assert.equal(failed.status, 500);
  assert.doesNotMatch(JSON.stringify(failed.body), /private|database\.db/);

  let reported = false;
  const auditFailure = createApiHarness({
    audit: async () => { throw new Error('audit disk full'); },
    job: { runOnce: async () => { reported = true; return { success: true }; } }
  });
  const partial = await auditFailure.api.handle(
    'POST',
    '/api/remote-settings/decision',
    JSON.stringify({ id: 'request-1', acceptKeys: ['maintenanceMode'] })
  );
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(partial.status, 500);
  assert.equal(partial.body.code, 'REMOTE_SETTINGS_AUDIT_FAILED');
  assert.equal(partial.body.partial, true);
  assert.doesNotMatch(JSON.stringify(partial.body), /audit disk full/);
  assert.equal(reported, true);
  assert.ok(auditFailure.warnings.some(message => /監査ログの保存に失敗/.test(message)));
});

test('想定外のリモート設定API例外は内部メッセージを応答しない', async () => {
  const { api } = createApiHarness({
    decide: () => { throw new Error('C:\\private\\database.db'); }
  });
  const result = await api.handle(
    'POST',
    '/api/remote-settings/decision',
    JSON.stringify({ id: 'request-1', acceptKeys: [] })
  );

  assert.equal(result.status, 500);
  assert.doesNotMatch(JSON.stringify(result.body), /private|database\.db/);
});
