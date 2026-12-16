'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const uiSource = fs.readFileSync(path.join(root, 'js', 'ui.js'), 'utf8');
const appSource = fs.readFileSync(path.join(root, 'js', 'app.js'), 'utf8');
const htmlSource = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const cspBindings = fs.readFileSync(path.join(root, 'js', 'csp-bindings.js'), 'utf8');

test('ブラックリスト時は専用画面に利用者情報・理由・期限を表示する', () => {
  const checkout = appSource.slice(
    appSource.indexOf('function showRestrictionNotice(message)'),
    appSource.indexOf('\nasync function doCheckoutComplete()')
  );
  assert.match(checkout, /restriction-notice-name/);
  assert.match(checkout, /restriction-notice-email/);
  assert.match(checkout, /restriction-notice-class/);
  assert.match(checkout, /restriction-notice-attendance/);
  assert.match(checkout, /restriction-notice-reason/);
  assert.match(checkout, /goTo\('restriction-notice', true\)/);
  assert.match(checkout, /if \(isBlacklisted\) \{\s*showRestrictionNotice\(r\.message\)/);
  assert.match(checkout, /if \(isBlacklisted\) \{\s*showRestrictionNotice\(r\.message\);\s*\} else \{\s*await showCustomAlert\('貸出エラー'/);

  const restrictionPage = htmlSource.slice(
    htmlSource.indexOf('id="page-restriction-notice"'),
    htmlSource.indexOf('id="page-checkout-door"')
  );
  assert.match(restrictionPage, /今回入力された利用者情報/);
  assert.match(restrictionPage, /id="restriction-notice-email"/);
  assert.match(restrictionPage, /id="restriction-notice-reason"/);
  assert.match(restrictionPage, /data-csp-click-id="static-8"/);
  assert.match(cspBindings, /id: "static-8", event: "click", handler: function\(event\) \{ goTo\('top', true\) \}/);

  assert.match(uiSource, /const RESTRICTION_NOTICE_AUTO_SEC = 20/);
  assert.match(uiSource, /name === 'restriction-notice'\) startRestrictionNoticeAutoReturn\(\)/);
  assert.match(uiSource, /goTo\('top', true\)/);
  assert.match(uiSource, /cancelRestrictionNoticeAutoReturn\(\)/);

  const returnDone = htmlSource.slice(
    htmlSource.indexOf('id="page-return-done"'),
    htmlSource.indexOf('id="return-feedback-title"')
  );
  assert.match(returnDone, /id="return-done-overdue-notice"/);
  assert.match(returnDone, /あなたへの貸出制限/);
  assert.match(returnDone, /全体の貸出停止/);
  assert.match(returnDone, /id="return-done-person-period"/);
  assert.match(returnDone, /id="return-done-global-until"/);
  const returnFinish = appSource.slice(
    appSource.indexOf('async function _finalizeReturn(loan)'),
    appSource.indexOf('function _resetReturnDoorCompletionState()')
  );
  assert.match(returnFinish, /r\.isLate \? '延滞返却' : '返却完了'/);
  assert.match(returnFinish, /doneCardEl\.classList\.toggle\('done-card--overdue', !!r\.isLate\)/);
  assert.match(returnFinish, /doneWrapperEl\.classList\.toggle\('done-wrapper--overdue', !!r\.isLate\)/);
  assert.match(returnFinish, /r\.restrictedUntil/);
  assert.match(returnFinish, /r\.globalSuspendedUntil/);
  assert.match(returnFinish, /personPeriodEl\.textContent/);
  assert.match(returnFinish, /globalPeriodEl\.textContent/);
  assert.match(returnFinish, /personUntilEl\.textContent/);
  assert.match(returnFinish, /globalUntilEl\.textContent/);
  assert.doesNotMatch(returnFinish, /本人の貸出停止期限は管理者に確認してください/);
  assert.match(returnFinish, /貸出制限なし/);
  const styles = fs.readFileSync(path.join(root, 'css', 'pages.css'), 'utf8');
  assert.match(styles, /done-card--overdue \.return-overdue-notice/);
  assert.match(styles, /#page-return-done \{\s*overflow-x:\s*hidden;\s*overflow-y:\s*hidden;/);
  assert.match(styles, /#page-return-done \.done-card--overdue \{\s*flex:\s*0 0 auto;/);
  assert.match(styles, /#page-return-done \.done-wrapper--overdue \{\s*gap:\s*10px;[\s\S]*?overflow-x:\s*hidden;[\s\S]*?overflow-y:\s*auto;/);
});
