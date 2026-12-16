'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const appSource = fs.readFileSync(path.join(__dirname, '..', 'js', 'app.js'), 'utf8');
const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} が見つかりません`);
  const brace = source.indexOf('{', start);
  let depth = 0;
  for (let i = brace; i < source.length; i++) {
    if (source[i] === '{') depth++;
    if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  assert.fail(`${name} の終端が見つかりません`);
}

test('返却一覧に渡すメールアドレスは先頭2文字以外がマスクされる', () => {
  const context = {};
  vm.runInNewContext(extractFunction(serverSource, 'maskKioskEmail'), context);
  assert.equal(context.maskKioskEmail('6043_2024_12345@g.miyazaki-c.ed.jp'), '60***@g.miyazaki-c.ed.jp');
  assert.equal(context.maskKioskEmail('a@example.com'), 'a***@example.com');
  assert.equal(context.maskKioskEmail('invalid-address'), '');
  assert.equal(context.maskKioskEmail(null), '');
});

test('返却カードの貸出日時を画像と同じ月日・時刻形式に整形する', () => {
  const context = {};
  vm.runInNewContext(extractFunction(appSource, '_formatReturnCheckoutTime'), context);
  const date = new Date(2026, 9, 27, 13, 5);
  assert.equal(context._formatReturnCheckoutTime(date.toISOString()), '10月27日 13:05');
  assert.equal(context._formatReturnCheckoutTime('invalid'), '');
});
