'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'js', 'app.js'), 'utf8');
function extractFunction(name) {
  const match = new RegExp('^function\\s+' + name + '\\s*\\(', 'm').exec(SOURCE);
  assert.ok(match, `${name} が js/app.js に見つかりません`);
  const lines = SOURCE.slice(match.index).split('\n');
  const functionLines = [];
  for (const line of lines) {
    functionLines.push(line);
    if (line === '}') break;
  }
  return functionLines.join('\n');
}

test('返却時メール入力欄に設定された桁数分の丸を表示する', () => {
  const elements = new Map([
    ['rc-auth-grades', {}],
    ['rc-auth-classes', {}],
    ['rc-auth-attendance-keypad', { dataset: {} }],
    ['rc-auth-email-keypad', {}],
    ['rc-auth-attendance', {}],
    ['rc-auth-email-part', { closest: () => null }],
    ['rc-auth-email-prefix', {}],
    ['rc-auth-email-suffix', {}],
    ['rc-auth-student-step', { style: {} }],
    ['rc-auth-email-step', { style: {} }],
    ['rc-auth-step-dots', {}],
  ]);
  const pattern = {
    label: '2年生',
    template: '6043_2025_{{input}}@g.example.jp',
    length: 4,
    inputType: 'digits',
  };
  const context = {
    _returnAuth: { pattern, className: 'A', attendanceNumber: '01', emailPart: '', step: 'email' },
    _sysSettings: { emailPatterns: [pattern], classOptions: ['A'] },
    document: { getElementById(id) { return elements.get(id) || null; } },
    normalizeEmailPattern(value) { return value; },
    escHtml(value) { return value; },
    _splitEmailTemplate() { return { prefix: '6043_2025_', suffix: '@g.example.jp' }; },
    _delSvg() { return ''; },
    EMAIL_KEYPAD_ALNUM_ROWS: [],
  };
  vm.runInNewContext(
    `${extractFunction('_updateEmailInputCompletion')}\n${extractFunction('renderReturnAuthForm')}\nglobalThis.render = renderReturnAuthForm;`,
    context
  );

  context.render();

  assert.equal(elements.get('rc-auth-email-part').placeholder, '○○○○');
  assert.equal(elements.get('rc-auth-email-part').maxLength, 4);
});
