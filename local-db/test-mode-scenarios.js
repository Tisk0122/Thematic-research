'use strict';

const crypto = require('crypto');

const OVERDUE_LOAN_ID_PREFIX = 'test-scenario-overdue-';
const PAGE_PREVIEW_IDS = Object.freeze([
  'top',
  'checkout',
  'checkout-confirm',
  'checkout-door',
  'checkout-warning',
  'restriction-notice',
  'return-select',
  'return-confirm',
  'return-checklist',
  'logout-guide',
  'logout-verify',
  'damage-report',
  'damage-teacher',
  'damage-no-teacher',
  'return-door',
  'return-done'
]);
const SCENARIO_IDS = new Set([
  'none',
  'eco-mode',
  'overdue',
  'daily-checkout-closed',
  'maintenance',
  'lending-suspended',
  'arduino-disconnected',
  'page-preview'
]);

function normalizeScenario(value) {
  if (!value || typeof value !== 'object' || !SCENARIO_IDS.has(value.scenario)) return null;
  if (value.scenario === 'page-preview') {
    if (!PAGE_PREVIEW_IDS.includes(value.pageId)) return null;
    return { scenario: value.scenario, pageId: value.pageId };
  }
  return { scenario: value.scenario };
}

function readScenario(db) {
  const row = db.prepare(`
    SELECT scenario, page_id AS pageId, loan_id AS loanId
    FROM test_mode_scenario WHERE id = 1
  `).get();
  return row
    ? { scenario: row.scenario, pageId: row.pageId || '', loanId: row.loanId || '' }
    : { scenario: 'none', pageId: '', loanId: '' };
}

function ensureScenarioTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS test_mode_scenario (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      scenario TEXT NOT NULL,
      page_id TEXT NOT NULL DEFAULT '',
      loan_id TEXT NOT NULL DEFAULT ''
    )
  `);
}

function removeOverdueLoan(db, loanId) {
  if (typeof loanId !== 'string' || !loanId.startsWith(OVERDUE_LOAN_ID_PREFIX)) return;
  const email = `${loanId}@scenario.invalid`;
  db.prepare('DELETE FROM active_loans WHERE id = ?').run(loanId);
  db.prepare('DELETE FROM history WHERE id = ?').run(loanId);
  db.prepare('DELETE FROM users WHERE email = ?').run(email);
  db.prepare('DELETE FROM blacklist WHERE email = ?').run(email);
}

function createOverdueLoan(db, devices, now = new Date()) {
  const used = new Set(db.prepare('SELECT device_id FROM active_loans').all().map(row => row.device_id));
  const deviceId = devices.find(device => !used.has(device));
  if (!deviceId) throw new Error('シナリオ用の貸出端末に空きがありません');

  const id = `${OVERDUE_LOAN_ID_PREFIX}${crypto.randomUUID()}`;
  const name = 'テスト延滞者';
  const email = `${id}@scenario.invalid`;
  const checkoutTime = new Date(now.getTime() - 48 * 60 * 60 * 1000).toISOString();
  const sessionId = `scenario:${id}`;
  db.prepare(`
    INSERT INTO active_loans
      (id, name, email, device_id, checkout_time, session_id, return_verify_required, unlock_authorized)
    VALUES (?, ?, ?, ?, ?, ?, 0, 0)
  `).run(id, name, email, deviceId, checkoutTime, sessionId);
  db.prepare(`
    INSERT INTO history
      (id, name, email, device_id, checkout_time, session_id, status)
    VALUES (?, ?, ?, ?, ?, ?, '貸出中')
  `).run(id, name, email, deviceId, checkoutTime, sessionId);
  return { id, deviceId };
}

function applyScenario(db, devices, value, now = new Date()) {
  const scenario = normalizeScenario(value);
  if (!scenario) throw new Error('テストシナリオの指定が不正です');
  ensureScenarioTable(db);

  const previous = readScenario(db);
  const run = db.transaction(() => {
    removeOverdueLoan(db, previous.loanId);
    const loan = scenario.scenario === 'overdue' ? createOverdueLoan(db, devices, now) : null;
    db.prepare(`
      INSERT INTO test_mode_scenario (id, scenario, page_id, loan_id)
      VALUES (1, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        scenario = excluded.scenario, page_id = excluded.page_id, loan_id = excluded.loan_id
    `).run(scenario.scenario, scenario.pageId || '', loan ? loan.id : '');
    return loan;
  });
  const loan = run.immediate();
  return { ...scenario, loanId: loan ? loan.id : '' };
}

module.exports = {
  OVERDUE_LOAN_ID_PREFIX,
  normalizeScenario,
  readScenario,
  ensureScenarioTable,
  applyScenario
};
