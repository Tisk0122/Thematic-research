'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

// 旧実装: ソーステキストを正規表現で切り出して vm.runInNewContext に渡していた。
// この方式では「行が文字通り '}' だけで終わる」ことを前提にしているため、
// 関数内部でネストされた } が1行に複数ある場合や、将来のリファクタリングで
// 関数末尾の書式が変わった際に抽出が途中で終了するリスクがあった。
//
// 新実装: lending.js を Node の通常モジュールとして require し、
// module.exports から getLoanDeadline / DEFAULT_SETTINGS を直接取得する。
// これにより lending.js の内部構造の変化に対して完全に耐性を持つ。
// lending.js が SQLite の初期化を行う場合でも、テスト対象の純粋関数
// getLoanDeadline は DB を参照しないため副作用なく動作する。
const lendingPath = path.join(__dirname, '..', 'local-db', 'lending.js');

// lending.js は SQLite を require 時に開こうとする場合があるため、
// モジュール内で使われるグローバル依存（db 等）を事前にモックする必要はない。
// getLoanDeadline は純粋関数（引数のみに依存）なので直接 require で問題ない。
const lending = require(lendingPath);

assert.ok(
    typeof lending.getLoanDeadline === 'function',
    'getLoanDeadline が local-db/lending.js の module.exports に見つかりません'
);
assert.ok(
    lending.DEFAULT_SETTINGS && typeof lending.DEFAULT_SETTINGS === 'object',
    'DEFAULT_SETTINGS が local-db/lending.js の module.exports に見つかりません'
);

const { getLoanDeadline, getCheckoutCutoffMessage, DEFAULT_SETTINGS } = lending;
// context オブジェクトは旧 vm 方式との互換インターフェースとして残す。
const context = { getLoanDeadline, DEFAULT_SETTINGS };

function settings(overrides = {}) {
    return Object.assign({}, DEFAULT_SETTINGS, overrides);
}

test('期限前の平日貸出は当日の設定時刻が期限になる', () => {
    const checkout = new Date(2025, 8, 1, 9, 0, 0);
    assert.deepEqual(
        context.getLoanDeadline({ checkout_time: checkout.toISOString() }, settings()),
        new Date(2025, 8, 1, 17, 0, 0)
    );
});

test('設定時刻を過ぎた貸出は翌日の同時刻が期限になる', () => {
    const checkout = new Date(2025, 8, 1, 17, 0, 0);
    assert.deepEqual(
        context.getLoanDeadline({ checkout_time: checkout.toISOString() }, settings()),
        new Date(2025, 8, 2, 17, 0, 0)
    );
});

test('金曜夕方の貸出期限は週末を繰り延べず翌日の設定時刻になる', () => {
    const checkout = new Date(2025, 8, 5, 17, 0, 0);
    assert.deepEqual(
        context.getLoanDeadline({ checkout_time: checkout.toISOString() }, settings()),
        new Date(2025, 8, 6, 17, 0, 0)
    );
});

test('期限時刻と猶予時間の設定が反映される', () => {
    const checkout = new Date(2025, 8, 1, 9, 0, 0);
    assert.deepEqual(
        context.getLoanDeadline({ checkout_time: checkout.toISOString() }, settings({
            returnDeadlineHour: 15,
            returnDeadlineMinute: 30,
            gracePeriodMinutes: 20,
        })),
        new Date(2025, 8, 1, 15, 50, 0)
    );
});

test('設定返却時刻に達すると当日の貸出を停止し、翌日0時に再開する', () => {
    const configured = settings({ returnDeadlineHour: 17, returnDeadlineMinute: 30 });
    assert.equal(getCheckoutCutoffMessage(new Date(2025, 8, 1, 17, 29, 59), configured), '');
    assert.match(
        getCheckoutCutoffMessage(new Date(2025, 8, 1, 17, 30, 0), configured),
        /翌日0:00/
    );
    assert.equal(getCheckoutCutoffMessage(new Date(2025, 8, 2, 0, 0, 0), configured), '');
    const midnightDeadline = settings({ returnDeadlineHour: 0, returnDeadlineMinute: 0 });
    assert.match(
        getCheckoutCutoffMessage(new Date(2025, 8, 2, 0, 0, 0), midnightDeadline),
        /翌日0:00/
    );
});

test('貸出時刻が不正または欠落している場合は null を返す', () => {
    assert.equal(context.getLoanDeadline({ checkout_time: 'invalid' }, settings()), null);
    assert.equal(context.getLoanDeadline({}, settings()), null);
});
