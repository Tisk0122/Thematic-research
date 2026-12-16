'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const appSource = fs.readFileSync(path.join(root, 'js', 'app.js'), 'utf8');
const localLendingSource = fs.readFileSync(path.join(root, 'local-db', 'lending.js'), 'utf8');
const gasSource = fs.readFileSync(path.join(root, 'gas', 'Code.gs'), 'utf8');

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} was not found`);
  const end = source.indexOf('\n}', start);
  assert.notEqual(end, -1, `${name} end was not found`);
  return source.slice(start, end + 2);
}

test('本人確認が有効な貸出は名前・学生情報・メールだけを入力する', () => {
  const context = {
    _sysSettings: {
      checkoutFields: 'all',
      returnVerify: true,
      returnVerifyMethod: 'student_email',
      emailPatterns: [{ label: '2年生' }]
    }
  };
  vm.runInNewContext(
    `${extractFunction(appSource, '_computeCheckoutSteps')}\nglobalThis.compute = _computeCheckoutSteps;`,
    context
  );
  assert.deepEqual(Array.from(context.compute()), ['name', 'student', 'email']);

  context._sysSettings = {
    checkoutFields: 'email_dob_manual',
    returnVerify: false,
    emailPatterns: [{ label: '2年生' }]
  };
  assert.deepEqual(Array.from(context.compute()), ['email']);
  context._sysSettings = {
    checkoutFields: 'name',
    returnVerify: true,
    returnVerifyMethod: 'student_email',
    emailPatterns: [{ label: '2年生' }]
  };
  assert.deepEqual(Array.from(context.compute()), ['name', 'student', 'email']);

  context._sysSettings = {
    checkoutFields: 'name',
    returnVerify: true,
    returnVerifyMethod: 'dob',
    emailPatterns: [{ label: '2年生' }]
  };
  assert.deepEqual(Array.from(context.compute()), ['name', 'dob']);
});

test('貸出フォームの次へボタンは遷移または確定のどちらか一方だけを実行する', () => {
  const calls = { next: 0, checkout: 0 };
  const context = {
    _checkoutSteps: ['name', 'student', 'email'],
    _checkoutStepIndex: 0,
    checkoutGoNext() { calls.next++; },
    doCheckout() { calls.checkout++; }
  };
  vm.runInNewContext(
    `${extractFunction(appSource, 'checkoutButtonAction')}\nglobalThis.activate = checkoutButtonAction;`,
    context
  );
  context.activate();
  assert.equal(calls.next, 1);
  assert.equal(calls.checkout, 0);

  context._checkoutStepIndex = 2;
  context.activate();
  assert.equal(calls.next, 1);
  assert.equal(calls.checkout, 1);

  const binding = /id: "static-4", event: "click", handler: function\(event\) \{ ([^}]+) \}/.exec(
    fs.readFileSync(path.join(root, 'js', 'csp-bindings.js'), 'utf8')
  );
  assert.equal(binding?.[1], 'checkoutButtonAction()');
  assert.doesNotMatch(appSource, /btn\.onclick = isLastStep/);
});

test('出席番号は確定時に1〜99を2桁へ整形し、範囲外を拒否する', () => {
  const context = {};
  vm.runInNewContext(
    `${extractFunction(appSource, '_normalizeAttendanceNumber')}\nglobalThis.normalize = _normalizeAttendanceNumber;`,
    context
  );
  assert.equal(context.normalize('1'), '01');
  assert.equal(context.normalize('01'), '01');
  assert.equal(context.normalize('12'), '12');
  assert.equal(context.normalize('99'), '99');
  assert.equal(context.normalize('0'), '');
  assert.equal(context.normalize('100'), '');
  assert.equal(context.normalize('1a'), '');
});

test('学級・出席番号画面の削除キーは共通のキーボードアイコンを使う', () => {
  assert.match(appSource, /data-attendance-key="\$\{key\}"[^>]*>[\s\S]*?\$\{key === 'backspace' \? _delSvg\(\)/);
  assert.match(appSource, /key === 'backspace' \? ' onkey-key--del' : ''/);
});

test('ローカル貸出とGAS貸出は本人確認時に学生情報を必須にして出席番号を2桁化する', () => {
  const helper = extractFunction(localLendingSource, '_normalizeStudentInfo');
  const gasHelper = extractFunction(gasSource, '_normalizeCheckoutStudentInfo');
  const context = {};
  vm.runInNewContext(`${helper}\nglobalThis.normalize = _normalizeStudentInfo;`, context);
  const settings = {
    returnVerify: true,
    returnVerifyMethod: 'student_email',
    emailPatterns: [{ label: '2年生' }],
    classOptions: ['A', 'B', 'C']
  };

  assert.equal(context.normalize({}, settings).success, false);
  assert.deepEqual(
    JSON.parse(JSON.stringify(context.normalize({
      grade: '2年生', className: 'B', attendanceNumber: '1'
    }, settings))),
    { success: true, grade: '2年生', className: 'B', attendanceNumber: '01' }
  );
  assert.equal(context.normalize({
    grade: '2年生', className: 'Z', attendanceNumber: '1'
  }, settings).success, false);
  assert.equal(context.normalize({
    grade: '2年生', className: 'B', attendanceNumber: '0'
  }, settings).success, false);
  assert.equal(context.normalize({}, {
    ...settings,
    returnVerify: false,
    checkoutFields: 'email_dob_manual'
  }).success, true);

  const gasContext = {};
  vm.runInNewContext(`${gasHelper}\nglobalThis.normalize = _normalizeCheckoutStudentInfo;`, gasContext);
  assert.equal(gasContext.normalize({}, settings).success, false);
  const gasResult = gasContext.normalize({
    grade: '2年生', className: 'B', attendanceNumber: '1'
  }, settings);
  assert.equal(gasResult.attendanceNumber, '01');
});
