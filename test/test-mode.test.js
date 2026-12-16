'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createTestModeInstance } = require('../local-db/test-mode-instance');
const TestModeScenarios = require('../local-db/test-mode-scenarios');

test('テスト用SQLiteは本番用SQLiteと分離され、同じ貸出データを共有しない', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'device-lending-test-mode-'));
  const production = createTestModeInstance(path.join(root, 'production.db'));
  const temporary = createTestModeInstance(path.join(root, 'temporary.db'));

  try {
    production.db.prepare(`
      INSERT INTO history (id, name, device_id, checkout_time, status)
      VALUES ('real-loan', '本番利用者', 'CB-01', ?, '貸出中')
    `).run(new Date().toISOString());
    temporary.db.prepare(`
      INSERT INTO history (id, name, device_id, checkout_time, status)
      VALUES ('test-loan', 'テスト利用者', 'CB-02', ?, '貸出中')
    `).run(new Date().toISOString());

    assert.equal(production.db.prepare('SELECT COUNT(*) AS count FROM history').get().count, 1);
    assert.equal(temporary.db.prepare('SELECT COUNT(*) AS count FROM history').get().count, 1);
    assert.equal(production.db.prepare('SELECT id FROM history').get().id, 'real-loan');
    assert.equal(temporary.db.prepare('SELECT id FROM history').get().id, 'test-loan');
  } finally {
    production.db.close();
    temporary.db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('テストモードだけが貸出締め切りを迂回し、本番モードは従来どおり締め切る', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'device-lending-test-cutoff-'));
  const { db, lending } = createTestModeInstance(path.join(root, 'test.db'));
  try {
    const now = new Date(2026, 10, 11, 18, 0);
    assert.equal(lending.getCheckoutCutoffMessage(now, {
      ...lending.DEFAULT_SETTINGS,
      testMode: true
    }), '');
    assert.match(lending.getCheckoutCutoffMessage(now, {
      ...lending.DEFAULT_SETTINGS,
      testMode: false
    }), /貸出受付時間は終了/);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('管理画面は実扉解錠・一時保存・終了時削除を警告し、テスト操作を同期しない', () => {
  const root = path.resolve(__dirname, '..');
  const adminHtml = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');
  const adminJs = fs.readFileSync(path.join(root, 'js', 'admin.js'), 'utf8');
  const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  const scenarioRouteStart = server.indexOf("if (method === 'POST' && url.pathname === '/test-mode/scenario')");
  const scenarioRouteEnd = server.indexOf("\n    if (method === 'GET' && url.pathname === '/settings')", scenarioRouteStart);
  const scenarioRoute = server.slice(scenarioRouteStart, scenarioRouteEnd);

  assert.match(adminHtml, /id="set-test-mode"/);
  assert.match(adminHtml, /id="test-mode-scenario"/);
  assert.match(adminHtml, /id="test-mode-page-preview"/);
  assert.match(adminHtml, /終了時に削除します[\s\S]*実際に扉が解錠される/);
  assert.match(adminJs, /async function handleTestModeChange\(\)/);
  assert.match(adminJs, /apiJson\('\/test-mode\/scenario'/);
  assert.match(server, /if \(!isTestModeEnabled\(\)\) scheduleSync\(action\)/);
  assert.match(server, /if \(method === 'POST' && url\.pathname === '\/test-mode\/scenario'\)[\s\S]*if \(!isTestModeEnabled\(\)\)/);
  assert.match(scenarioRoute, /if \(!verifySession\(req\)\)/);
  assert.match(scenarioRoute, /TestModeScenarios\.normalizeScenario\(requested\)/);
  assert.match(scenarioRoute, /_broadcastSse\(\{ type: 'test_scenario_changed'/);
  assert.doesNotMatch(server.slice(server.indexOf("if (method === 'GET' && url.pathname === '/test-mode/scenario')"), scenarioRouteStart),
    /loanId/);
  assert.match(server, /loanId\.startsWith\(TestModeScenarios\.OVERDUE_LOAN_ID_PREFIX\)/);
  assert.match(fs.readFileSync(path.join(root, 'js', 'app.js'), 'utf8'),
    /loan\.isTestScenarioLoan === true[\s\S]*?_finalizeReturn\(loan\)/);
  assert.match(server, /function scheduleSync\(action\) \{\s*if \(!isTestModeEnabled\(\)/);
  assert.match(server, /async function writeAuditLog\(action, detail, target, options = \{\}\) \{\s*if \(options\.force !== true && isTestModeEnabled\(\)\) return false/);
  assert.match(server, /if \(LOCAL_WRITE_ACTIONS\.has\(action\) && !isTestModeEnabled\(\)\)/);
  assert.match(server, /if \(isTestModeEnabled\(\)\) \{\s*return json\(res, 200, \{ ok: true, skipped: true/);
  assert.match(server, /function removeTestModeStorage\(\)/);
  assert.match(server, /TEST_MODE_RECORDINGS_DIR/);
});

test('端末貸出状況ボードはテスト表示を明示し、通常分析を混在させない', () => {
  const root = path.resolve(__dirname, '..');
  const boardHtml = fs.readFileSync(path.join(root, 'board.html'), 'utf8');
  const boardJs = fs.readFileSync(path.join(root, 'js', 'board.js'), 'utf8');

  assert.match(boardHtml, /id="board-test-mode"[^>]*>テストモード：一時データ表示中/);
  assert.match(boardJs, /testModeBadge\.hidden = !\(data\.settings && data\.settings\.testMode === true\)/);
  assert.match(boardJs, /if \(!\(data\.settings && data\.settings\.testMode === true\)\) defs\.push\('analytics'\)/);
});

test('延滞シナリオはテストDB内だけに架空貸出を作成し、解除時にその記録だけを削除する', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'device-lending-overdue-scenario-'));
  const { db, lending } = createTestModeInstance(path.join(root, 'test.db'));
  try {
    TestModeScenarios.ensureScenarioTable(db);
    db.prepare(`
      INSERT INTO active_loans (id, name, device_id, checkout_time)
      VALUES ('existing-test-loan', '既存テスト利用者', 'CB-01', ?)
    `).run(new Date().toISOString());
    db.prepare(`
      INSERT INTO history (id, name, device_id, checkout_time, status)
      VALUES ('existing-test-loan', '既存テスト利用者', 'CB-01', ?, '貸出中')
    `).run(new Date().toISOString());

    const scenario = TestModeScenarios.applyScenario(
      db,
      ['CB-01', 'CB-02'],
      { scenario: 'overdue' }
    );
    const fakeLoan = lending.getLoans().loans.find(loan => loan.id === scenario.loanId);
    assert.ok(fakeLoan);
    assert.equal(fakeLoan.deviceId, 'CB-02');
    assert.equal(fakeLoan.overdue, true);
    assert.equal(fakeLoan.isPrepared, false);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM history').get().count, 2);

    TestModeScenarios.applyScenario(db, ['CB-01', 'CB-02'], { scenario: 'none' });
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM active_loans').get().count, 1);
    assert.equal(db.prepare('SELECT id FROM active_loans').get().id, 'existing-test-loan');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM history').get().count, 1);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('シナリオと架空延滞貸出は再起動後も読み込め、切替失敗時は既存状態を保つ', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'device-lending-scenario-persistence-'));
  const dbPath = path.join(root, 'test.db');
  let instance = createTestModeInstance(dbPath);
  let scenario;
  try {
    TestModeScenarios.ensureScenarioTable(instance.db);
    scenario = TestModeScenarios.applyScenario(
      instance.db,
      ['CB-01', 'CB-02', 'CB-03', 'CB-04', 'CB-05', 'CB-06',
        'CB-07', 'CB-08', 'CB-09', 'CB-10', 'CB-11', 'CB-12'],
      { scenario: 'overdue' }
    );
    instance.db.prepare('UPDATE active_loans SET device_id = ? WHERE id = ?')
      .run('CB-99', scenario.loanId);
    const insertLoan = instance.db.prepare(`
      INSERT INTO active_loans (id, name, device_id, checkout_time)
      VALUES (?, ?, ?, ?)
    `);
    for (let index = 1; index <= 12; index++) {
      insertLoan.run(`occupied-${index}`, '既存テスト利用者', `CB-${String(index).padStart(2, '0')}`,
        new Date().toISOString());
    }
    instance.db.close();

    instance = createTestModeInstance(dbPath);
    TestModeScenarios.ensureScenarioTable(instance.db);
    assert.equal(TestModeScenarios.readScenario(instance.db).scenario, 'overdue');
    assert.equal(TestModeScenarios.readScenario(instance.db).loanId, scenario.loanId);
    assert.throws(() => TestModeScenarios.applyScenario(
      instance.db,
      ['CB-01', 'CB-02', 'CB-03', 'CB-04', 'CB-05', 'CB-06',
        'CB-07', 'CB-08', 'CB-09', 'CB-10', 'CB-11', 'CB-12'],
      { scenario: 'overdue' }
    ), /シナリオ用の貸出端末に空きがありません/);
    assert.equal(TestModeScenarios.readScenario(instance.db).loanId, scenario.loanId);
    assert.equal(instance.db.prepare('SELECT device_id FROM active_loans WHERE id = ?')
      .get(scenario.loanId).device_id, 'CB-99');
  } finally {
    instance.db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('任意画面プレビューは許可済み画面だけを受け付ける', () => {
  assert.deepEqual(
    TestModeScenarios.normalizeScenario({ scenario: 'page-preview', pageId: 'return-done' }),
    { scenario: 'page-preview', pageId: 'return-done' }
  );
  assert.equal(TestModeScenarios.normalizeScenario({ scenario: 'page-preview', pageId: '../server' }), null);
  assert.equal(TestModeScenarios.normalizeScenario({ scenario: 'unknown' }), null);
});
