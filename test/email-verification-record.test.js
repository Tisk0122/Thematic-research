'use strict';

// 貸出・返却確認メールの送信結果をスプレッドシート(「メールアドレス検証」)に
// 記録する機能のテスト。
// - Node側: 記録のON/OFF判定が運用設定(notifyUserOnCheckout / notifyUserOnReturn)に
//   従っていること(送信リクエストの recordVerification)
// - GAS側: recordVerification=true のときだけ成功/宛先不正を1行記録すること

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

// 一時DBを使い、本番DBには触れない(db.js より前に設定する)
process.env.LOCAL_DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ev-')), 'test.db');

const db = require('../local-db/db');
const { enqueue, createEmailQueueWorker } = require('../local-db/email_queue');

function setSettings(partial) {
  const row = db.prepare('SELECT data_json FROM settings WHERE id = 1').get();
  const merged = Object.assign({}, row ? JSON.parse(row.data_json) : {}, partial);
  db.prepare(`
    INSERT INTO settings (id, data_json, updated_at, updated_by) VALUES (1, ?, ?, 'test')
    ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at
  `).run(JSON.stringify(merged), new Date().toISOString());
}

function startStub(handler) {
  return new Promise(resolve => {
    const calls = [];
    const server = http.createServer((req, res) => {
      let b = '';
      req.on('data', c => b += c);
      req.on('end', () => {
        calls.push(JSON.parse(b));
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(handler(calls.length)));
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, calls, url: `http://127.0.0.1:${server.address().port}/` }));
  });
}
const quiet = { warn() {}, error() {}, log() {} };

async function sendOne(kind) {
  db.prepare('DELETE FROM email_queue').run();
  enqueue(kind, { email: `x@example.com`, name: '生徒' });
  const stub = await startStub(() => ({ success: true }));
  const w = createEmailQueueWorker({ gasUrl: stub.url, token: 't', logger: quiet });
  await w.runOnce();
  const body = stub.calls[0];
  stub.server.close();
  return body;
}

test('貸出確認メールがONのときだけ記録を要求する', async () => {
  setSettings({ notifyUserOnCheckout: true });
  assert.equal((await sendOne('checkout')).recordVerification, true);

  setSettings({ notifyUserOnCheckout: false });
  assert.equal((await sendOne('checkout')).recordVerification, false);
});

test('返却確認メールはONのときだけ記録を要求する(既定はOFF)', async () => {
  setSettings({ notifyUserOnReturn: false });
  assert.equal((await sendOne('return')).recordVerification, false);

  setSettings({ notifyUserOnReturn: true });
  assert.equal((await sendOne('return')).recordVerification, true);
});

test('OFF中に送信されたメールはGAS側でも記録されない', async () => {
  setSettings({ notifyUserOnCheckout: false, notifyUserOnReturn: false });
  assert.equal((await sendOne('checkout')).recordVerification, false);
  assert.equal((await sendOne('return')).recordVerification, false);
});

test('設定の読み込みに失敗した場合は記録を無効化し、原因を警告する', async () => {
  db.prepare('INSERT OR REPLACE INTO settings (id, data_json) VALUES (1, ?)').run('[]');
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = message => warnings.push(message);
  try {
    assert.equal((await sendOne('checkout')).recordVerification, false);
  } finally {
    console.warn = originalWarn;
    db.prepare('DELETE FROM settings').run();
  }
  assert.ok(warnings.some(message => /確認メールの記録設定を読み込めません/.test(message)));
});

/* ------------------------------------------------------------------ */
/* GAS(Code.gs)側: 送信結果の追記                                     */
/* ------------------------------------------------------------------ */

const GAS_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'gas', 'Code.gs'), 'utf8');

function extractFunction(name) {
  const match = new RegExp('^function\\s+' + name + '\\s*\\(', 'm').exec(GAS_SOURCE);
  assert.ok(match, `${name} が gas/Code.gs に見つかりません`);
  const rest = GAS_SOURCE.slice(match.index);
  const end = rest.indexOf('\n}');
  assert.notEqual(end, -1, `${name} の終端が見つかりません`);
  return rest.slice(0, end + 2);
}

function createGasContext() {
  const idemRows = [];
  const verifyRows = [];
  let hidden = false;
  let remainingQuota = 50;
  let sendError = null;
  let sent = 0;
  const properties = new Map();

  const idemSheet = {
    getLastRow: () => idemRows.length,
    appendRow: row => idemRows.push(row.slice()),
    isSheetHidden: () => hidden,
    hideSheet: () => { hidden = true; },
    deleteRow: row => idemRows.splice(row - 1, 1),
    getRange(row, column, numRows, numColumns) {
      return {
        getValues: () => idemRows.slice(row - 1, row - 1 + numRows)
          .map(values => values.slice(column - 1, column - 1 + numColumns)),
        clearContent() {
          for (let i = row - 1; i < row - 1 + numRows; i++) {
            for (let j = column - 1; j < column - 1 + numColumns; j++) {
              if (idemRows[i]) idemRows[i][j] = '';
            }
          }
        },
        setValues(values) {
          values.forEach((value, i) => { idemRows[row - 1 + i] = value.slice(); });
        },
        createTextFinder(value) {
          let exact = false;
          const finder = {
            matchEntireCell: () => { exact = true; return finder; },
            findNext: () => idemRows.slice(row - 1, row - 1 + numRows)
              .some(values => exact ? values[column - 1] === value : String(values[column - 1]).includes(value))
              ? {} : null
          };
          return finder;
        }
      };
    }
  };

  const verifySheet = { appendRow: row => verifyRows.push(row.slice()) };

  const context = {
    Date,
    SHEET_EMAIL_VERIFY: 'メールアドレス検証',
    USER_EMAIL_IDEMPOTENCY_SHEET: 'メール送信重複防止',
    USER_EMAIL_IDEMPOTENCY_RETENTION_MS: 365 * 24 * 60 * 60 * 1000,
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: key => properties.get(key) || null,
        setProperty: (key, value) => properties.set(key, value),
        deleteProperty: key => properties.delete(key)
      })
    },
    MailApp: {
      getRemainingDailyQuota: () => remainingQuota,
      sendEmail: () => {
        if (sendError) throw sendError;
        sent++;
      }
    },
    getSheet: name => {
      if (name === 'メール送信重複防止') return idemSheet;
      assert.equal(name, 'メールアドレス検証');
      return verifySheet;
    },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'SHA_256' },
      Charset: { UTF_8: 'UTF_8' },
      computeDigest: (_algorithm, value) => [String(value).length, ...String(value).split('').map(c => c.charCodeAt(0))],
      base64EncodeWebSafe: bytes => Buffer.from(bytes).toString('base64url')
    },
    // sendUserActionEmail が参照する周辺関数のスタブ
    _currentSyncToken: () => 'tok',
    _normalizeToken: v => String(v == null ? '' : v).trim(),
    _timingSafeStringEqual: (a, b) => a === b,
    _buildCheckoutMail: () => ({ subject: 's', text: 't', html: '<p>h</p>' }),
    _buildReturnMail: () => ({ subject: 's', text: 't', html: '<p>h</p>' }),
    sheetSafeText: value => {
      const s = String(value == null ? '' : value);
      return /^[=+\-@]/.test(s) ? "'" + s : s;
    },
    console: { warn() {}, error() {}, log() {} }
  };

  vm.runInNewContext([
    extractFunction('_userEmailIdempotencyHash'),
    extractFunction('_getUserEmailIdempotencySheet'),
    extractFunction('_pruneUserEmailIdempotencySheet'),
    extractFunction('_sendUserActionEmailOnce'),
    extractFunction('_recordEmailVerification'),
    extractFunction('sendUserActionEmail'),
    'globalThis.api = sendUserActionEmail;'
  ].join('\n\n'), context);

  return {
    send: params => context.api(params),
    rows: verifyRows,
    setQuota: v => { remainingQuota = v; },
    setSendError: e => { sendError = e; },
    sentCount: () => sent
  };
}

const baseParams = overrides => Object.assign({
  token: 'tok',
  kind: 'checkout',
  name: '山田',
  email: 'yamada@example.com',
  idempotencyKey: 'q-1:2026-01-01'
}, overrides);

test('送信に成功したら1行記録し、判定は「本物」になる', () => {
  const gas = createGasContext();
  const res = gas.send(baseParams({ recordVerification: true }));
  assert.equal(res.success, true);
  assert.equal(gas.sentCount(), 1);
  assert.equal(gas.rows.length, 1);
  const row = gas.rows[0];
  assert.equal(row[1], '貸出');
  assert.equal(row[2], '山田');
  assert.equal(row[3], "'yamada@example.com");
  assert.equal(row[4], '送信成功');
  assert.equal(row[5], '本物');
  assert.equal(row[6], '');
});

test('返却メールの記録では種別が「返却」になる', () => {
  const gas = createGasContext();
  gas.send(baseParams({ kind: 'return', recordVerification: true }));
  assert.equal(gas.rows[0][1], '返却');
});

test('recordVerification が無い(=確認メールOFF)ときは何も記録しない', () => {
  const gas = createGasContext();
  gas.send(baseParams());
  assert.equal(gas.sentCount(), 1, 'メール自体は送られる');
  assert.equal(gas.rows.length, 0, '記録はされない');
});

test('宛先不正で送信できなかったら判定は「本物ではない」になる', () => {
  const gas = createGasContext();
  gas.setSendError(new Error('Invalid email: bad'));
  const res = gas.send(baseParams({ recordVerification: true }));
  assert.equal(res.success, false);
  assert.equal(res.errorCode, 'INVALID_RECIPIENT');
  assert.equal(gas.rows.length, 1);
  const row = gas.rows[0];
  assert.equal(row[4], '送信失敗');
  assert.equal(row[5], '本物ではない');
  assert.match(row[6], /Invalid email/);
});

test('宛先不正の失敗も、確認メールOFFなら記録しない', () => {
  const gas = createGasContext();
  gas.setSendError(new Error('Invalid email: bad'));
  gas.send(baseParams());
  assert.equal(gas.rows.length, 0);
});

test('日送信上限はアドレスの良し悪しと無関係なので記録しない', () => {
  const gas = createGasContext();
  gas.setQuota(0);
  const res = gas.send(baseParams({ recordVerification: true }));
  assert.equal(res.success, false);
  assert.equal(res.errorCode, 'QUOTA');
  assert.equal(gas.rows.length, 0);
});

test('同じキュー行の再送(重複)では記録を重ねない', () => {
  const gas = createGasContext();
  const params = baseParams({ recordVerification: true });
  gas.send(params);
  const dup = gas.send(params);
  assert.equal(dup.duplicate, true);
  assert.equal(gas.sentCount(), 1);
  assert.equal(gas.rows.length, 1);
});
