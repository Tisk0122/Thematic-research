'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { normalizeEmail } = require('../local-db/normalize');

const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const appSource = fs.readFileSync(path.join(__dirname, '..', 'js', 'app.js'), 'utf8');

function extractUntil(source, start, end) {
  const startIndex = source.indexOf(start);
  const endIndex = source.indexOf(end, startIndex);
  assert.notEqual(startIndex, -1, `${start} が見つかること`);
  assert.notEqual(endIndex, -1, `${end} が見つかること`);
  return source.slice(startIndex, endIndex);
}

test('CSV名簿は引用符内のカンマ・改行・引用符を保って解析する', () => {
  const context = { normalizeEmail };
  vm.runInNewContext(
    `${extractUntil(serverSource, 'function parseCsv(', '\nfunction readBody(')}\nglobalThis.parseCsv = parseCsv;`,
    context
  );
  const csv = 'email,name\r\nstudent@example.jp,"山田, 太郎"\r\nsecond@example.jp,"佐藤\n花子"\r\nthird@example.jp,"""みらい"""\r\n';
  assert.deepEqual(JSON.parse(JSON.stringify(context.parseCsv(csv))), [
    ['email', 'name'],
    ['student@example.jp', '山田, 太郎'],
    ['second@example.jp', '佐藤\n花子'],
    ['third@example.jp', '"みらい"'],
  ]);
});

test('名簿照合はメールアドレスの大文字小文字を正規化する', () => {
  const context = { normalizeEmail };
  vm.runInNewContext(
    `${extractUntil(serverSource, 'function findStudentByEmail(', '\nasync function loadStudentData(')}\nglobalThis.find = findStudentByEmail;`,
    context
  );
  const students = [{ email: 'Student@Example.jp', name: '山田 花子' }];
  assert.equal(context.find(students, ' student@example.JP ').name, '山田 花子');
  assert.equal(context.find(students, 'missing@example.jp'), null);
});

test('data/students.csv を読み込み、先頭のUTF-8 BOMとヘッダーを除外する', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'student-directory-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(dataDir, 'students.csv'),
    '\uFEFFemail,name\r\nstudent@example.jp,"山田, 花子"\r\n',
    'utf8'
  );
  const context = {
    DATA_DIR: dataDir,
    fs,
    fsp: fs.promises,
    path,
    slog() {},
  };
  vm.runInNewContext([
    extractUntil(serverSource, 'function parseCsv(', '\nfunction readBody('),
    extractUntil(serverSource, 'async function loadStudentData(', '\nfunction readBody('),
    'globalThis.load = loadStudentData;',
  ].join('\n'), context);

  assert.deepEqual(
    JSON.parse(JSON.stringify(await context.load())),
    [{ email: 'student@example.jp', name: '山田, 花子' }]
  );
});

test('学生情報・メール本人確認では既存CSV名簿照合を呼び出さない', () => {
  const context = { _sysSettings: {} };
  vm.runInNewContext(
    `${extractUntil(appSource, 'function shouldLookupStudentDirectory(', '\nasync function doCheckout(')}\nglobalThis.shouldLookup = shouldLookupStudentDirectory;`,
    context
  );

  context._sysSettings = { returnVerify: true, returnVerifyMethod: 'student_email' };
  assert.equal(context.shouldLookup('student@example.jp', false), false);
  assert.equal(context.shouldLookup('student@example.jp', true), false);

  context._sysSettings = { returnVerify: true, returnVerifyMethod: 'dob' };
  assert.equal(context.shouldLookup('student@example.jp', false), true);
  assert.equal(context.shouldLookup('student@example.jp', true), false);
  assert.equal(context.shouldLookup('', false), false);
});

test('名簿の読込APIはメール照合ルートを提供する', () => {
  assert.match(serverSource, /url\.pathname === '\/students\/lookup'/);
  assert.match(serverSource, /findStudentByEmail\(students, email\)/);
});
