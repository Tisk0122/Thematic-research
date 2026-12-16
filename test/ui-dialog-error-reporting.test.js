'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'ui.js'), 'utf8');
const start = source.indexOf('let _customDialogPending = null;');
const end = source.indexOf('\nfunction showCustomAlert(', start);
const queueSource = source.slice(start, end);

test('dialog queue logs unexpected start failures and continues with subsequent dialogs', async () => {
  const errors = [];
  const context = {
    console: { error: (...args) => errors.push(args) }
  };
  vm.runInNewContext(`${queueSource}\nglobalThis.enqueue = _enqueueDialog;`, context);

  await context.enqueue(() => { throw new Error('dialog failed'); });
  let nextDialogStarted = false;
  await context.enqueue(() => { nextDialogStarted = true; });

  assert.equal(errors.length, 1);
  assert.match(errors[0][0], /表示処理に失敗/);
  assert.equal(nextDialogStarted, true);
});
