'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const app = fs.readFileSync(path.join(__dirname, '..', 'js', 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');

test('return recording status is separate from the numbered steps', () => {
  const page = html.slice(html.indexOf('id="page-return-door"'), html.indexOf('id="return-door-wait"'));
  const donePage = html.slice(html.indexOf('id="page-return-done"'), html.indexOf('id="return-feedback-title"'));
  assert.match(page, /id="return-recording-save-status"/);
  assert.match(donePage, /id="return-done-recording-status"/);
  assert.ok(page.indexOf('id="return-recording-save-status"') > page.indexOf('id="return-door-step3-num"'));
  assert.match(page, /<\/div>\s*<\/div>\s*<\/div>\s*<div class="recording-save-status"/);
});

test('return completion updates the door and steps only after the return is recorded', () => {
  const finish = app.slice(app.indexOf('async function _finalizeReturn(loan)'), app.indexOf('function _resetReturnDoorCompletionState()'));
  const reset = app.slice(app.indexOf('function _resetReturnDoorCompletionState()'), app.indexOf('function _markReturnDoorCompleteSteps()'));
  const complete = app.slice(app.indexOf('function _markReturnDoorCompleteSteps()'), app.indexOf('function _showReturnRecordingSaveStatus(saved)'));
  const saveStatus = app.slice(app.indexOf('function _showReturnRecordingSaveStatus(saved)'), app.indexOf('async function doReturnComplete()'));

  assert.ok(finish.indexOf('if (r.success)') < finish.indexOf('_markReturnDoorCompleteSteps()'));
  assert.match(finish, /_showReturnRecordingSaveStatus\(recordingSaved\)/);
  assert.match(finish, /catch \(e\) \{\s*console\.error\('返却録画の保存に失敗しました:', e\);\s*recordingSaved = false;/);
  assert.ok(finish.indexOf('_markReturnDoorCompleteSteps()') < finish.indexOf("goTo('return-done', true)"));
  assert.match(reset, /return-recording-save-status/);
  assert.match(reset, /return-door-step2-num/);
  assert.match(complete, /返却完了/);
  assert.match(complete, /端末を戻しました/);
  assert.match(complete, /扉を閉めました/);
  assert.match(saveStatus, /本人確認録画を保存できませんでした/);
  assert.match(saveStatus, /本人確認録画データを確認できませんでした/);
  assert.match(finish, /kind: 'return'[\s\S]*?name: loan\.name \|\| ''/);
});
