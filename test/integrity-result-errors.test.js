'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { runIntegrityCheck } = require('../local-db/integrity');

const REQUIRED_TABLES = ['active_loans', 'history', 'blacklist', 'users', 'failures', 'settings'];

function createDb({ integrityRows = [{ integrity_check: 'ok' }], settingsRow = null, unlockRows = [] } = {}) {
  return {
    pragma() {
      return integrityRows;
    },
    prepare(sql) {
      return {
        all() {
          if (sql.includes('sqlite_master')) return REQUIRED_TABLES.map(name => ({ name }));
          if (sql.includes('unlock_authorized = 1')) return unlockRows;
          return [];
        },
        get() {
          return sql.includes('SELECT data_json FROM settings') ? settingsRow : null;
        }
      };
    }
  };
}

function findCheck(db, id) {
  return runIntegrityCheck(db, { deviceIds: ['CB-01'] }).checks.find(check => check.id === id);
}

test('integrity check does not mark missing or malformed PRAGMA output as healthy', () => {
  assert.equal(findCheck(createDb({ integrityRows: [] }), 'sqlite_integrity').status, 'error');
  assert.equal(findCheck(createDb({ integrityRows: [null] }), 'sqlite_integrity').status, 'error');
  assert.equal(findCheck(createDb(), 'sqlite_integrity').status, 'ok');
});

test('integrity check rejects saved settings that are valid JSON but not an object', () => {
  const check = findCheck(createDb({ settingsRow: { data_json: '[]' } }), 'settings_broken');
  assert.equal(check.status, 'error');
  assert.match(check.message, /JSONオブジェクト/);

  assert.equal(
    findCheck(createDb({ settingsRow: { data_json: '{"maintenanceMode":true}' } }), 'settings_broken').status,
    'ok'
  );
});

test('integrity check warns when an unlock ghost has an invalid checkout timestamp', () => {
  const check = findCheck(createDb({
    unlockRows: [{ id: 'loan-1', device_id: 'CB-01', checkout_time: 'invalid' }]
  }), 'unlock_ghost');
  assert.equal(check.status, 'warn');
  assert.equal(check.count, 1);
  assert.match(check.message, /貸出日時が不正/);
});
