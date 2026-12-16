'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const lendingSource = fs.readFileSync(path.join(__dirname, '..', 'local-db', 'lending.js'), 'utf8');
const saveRatingSource = lendingSource.slice(
  lendingSource.indexOf('function saveUsageRating('),
  lendingSource.indexOf('function getHistory()')
);
const history = new Map([
  ['active-loan', { user_rating: null, return_time: '', status: '貸出中' }],
  ['returned-loan', { user_rating: null, return_time: '2026-11-03T00:00:00.000Z', status: '返却済' }]
]);
const mockDb = {
  prepare(sql) {
    if (sql.includes('SELECT user_rating')) {
      return { get: loanId => history.get(loanId) };
    }
    if (sql.includes('UPDATE history SET user_rating')) {
      return {
        run(rating, loanId) {
          const row = history.get(loanId);
          if (!row || row.user_rating !== null) return { changes: 0 };
          row.user_rating = rating;
          return { changes: 1 };
        }
      };
    }
    throw new Error(`Unexpected SQL in test: ${sql}`);
  }
};
const ratingContext = { db: mockDb };
vm.runInNewContext(`${saveRatingSource}\nglobalThis.saveUsageRating = saveUsageRating;`, ratingContext);

test('返却済み貸出だけに3段階評価を一度保存でき、同じ送信は冪等', () => {
  const save = ratingContext.saveUsageRating;
  assert.equal(save({ loanId: 'missing', rating: 3 }).success, false);
  assert.equal(save({ loanId: 'active-loan', rating: 3 }).success, false);
  assert.equal(save({ loanId: 'returned-loan', rating: 4 }).success, false);
  assert.equal(save({ loanId: 'returned-loan', rating: 3 }).userRating, 3);
  assert.equal(save({ loanId: 'returned-loan', rating: 3 }).userRating, 3);
  assert.equal(save({ loanId: 'returned-loan', rating: 1 }).success, false);
  assert.equal(history.get('returned-loan').user_rating, 3);
});

test('返却完了画面で任意の3択評価を表示し、評価値を外部同期から除外する', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(__dirname, '..', 'js', 'app.js'), 'utf8');
  const api = fs.readFileSync(path.join(__dirname, '..', 'js', 'api.js'), 'utf8');
  const sync = fs.readFileSync(path.join(__dirname, '..', 'local-db', 'sync.js'), 'utf8');
  const cspBindings = fs.readFileSync(path.join(__dirname, '..', 'js', 'csp-bindings.js'), 'utf8');

  assert.match(html, /任意・1タップ/);
  for (const [id, rating, label] of [['38', '3', 'よかった'], ['39', '2', 'ふつう'], ['40', '1', '困った']]) {
    assert.match(html, new RegExp(`data-csp-click-id="static-${id}">\\s*${label}`));
    assert.match(cspBindings, new RegExp(`id: "static-${id}", event: "click", handler: function\\(event\\) \\{ submitReturnRating\\(${rating}\\) \\}`));
  }
  assert.match(app, /gasCall\('saveUsageRating', \{ loanId, rating \}\)/);
  assert.match(api, /'returnVerify', 'returnComplete', 'saveUsageRating'/);
  assert.match(sync, /map\(\(\{ userRating, \.\.\.record \}\) => record\)/);
});
