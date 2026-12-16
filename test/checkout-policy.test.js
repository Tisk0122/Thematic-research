'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname, '..', 'js', 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'css', 'pages.css'), 'utf8');
const kioskCss = fs.readFileSync(path.join(__dirname, '..', 'css', 'kiosk-inline.css'), 'utf8');
const policySource = app.slice(
  app.indexOf('function _buildCheckoutPolicy('),
  app.indexOf('function _getCheckoutIdentitySettingsSignature(')
);
const policyContext = {};
vm.runInNewContext(`${policySource}; this.buildPolicy = _buildCheckoutPolicy;`, policyContext);

test('checkout policy uses configured deadline and concise individual restriction', () => {
  const now = new Date(2026, 10, 11, 16, 30);
  const policy = policyContext.buildPolicy({
    returnDeadlineHour: 17,
    returnDeadlineMinute: 0,
    gracePeriodMinutes: 15,
    blThreshold: 3,
    blDuration: 4,
    blReoffense: 'permanent',
    overdueGlobalSuspensionEnabled: false,
    overdueGlobalSuspensionDays: 12
  }, now);

  assert.equal(policy.deadlineLabel, '2026年11月11日（水）17:15');
  assert.equal(
    policy.personalRule,
    '延滞1回ごとに1か月停止。累積3回でブラックリスト登録・4か月停止。再発時は累積6回で無期限停止。'
  );
  assert.equal(policy.globalEnabled, false);
});

test('checkout policy rolls the configured return deadline to tomorrow after it passes', () => {
  const policy = policyContext.buildPolicy({
    returnDeadlineHour: 17,
    returnDeadlineMinute: 0,
    gracePeriodMinutes: 0,
    blThreshold: 1,
    blDuration: 2,
    blReoffense: 'double',
    overdueGlobalSuspensionEnabled: true,
    overdueGlobalSuspensionDays: 9
  }, new Date(2026, 10, 11, 17, 1));

  assert.equal(policy.deadlineLabel, '2026年11月12日（木）17:00');
  assert.equal(
    policy.personalRule,
    '延滞1回でブラックリスト登録・2か月停止。再発時は累積2回で4か月停止。'
  );
  assert.equal(policy.globalEnabled, true);
  assert.equal(policy.globalRule, '延滞発生時、新規貸出を全体で9日停止します。');
});

test('checkout policy explains a threshold-based permanent reoffense rule and changes consent signature', () => {
  const settings = {
    returnDeadlineHour: 17,
    returnDeadlineMinute: 0,
    gracePeriodMinutes: 0,
    blThreshold: 4,
    blDuration: 2,
    overdueGlobalSuspensionEnabled: false,
    overdueGlobalSuspensionDays: 7
  };
  const now = new Date(2026, 10, 11, 16, 0);
  const permanent = policyContext.buildPolicy({ ...settings, blReoffense: 'permanent' }, now);
  const doubled = policyContext.buildPolicy({ ...settings, blReoffense: 'double' }, now);

  assert.equal(
    permanent.personalRule,
    '延滞1回ごとに1か月停止。累積4回でブラックリスト登録・2か月停止。再発時は累積8回で無期限停止。'
  );
  assert.match(doubled.personalRule, /再発時は累積8回で4か月停止/);
  assert.notEqual(permanent.signature, doubled.signature);
});

test('checkout warning uses the confirmed deadline including grace minutes and date rollover', () => {
  const policy = policyContext.buildPolicy({
    returnDeadlineHour: 23,
    returnDeadlineMinute: 50,
    gracePeriodMinutes: 20,
    blThreshold: 1,
    blDuration: 1,
    blReoffense: 'double',
    overdueGlobalSuspensionEnabled: false,
    overdueGlobalSuspensionDays: 7
  }, new Date(2026, 10, 11, 23, 0));

  assert.equal(policy.deadlineLabel, '2026年11月12日（木）00:10');
  const finalize = app.slice(app.indexOf('async function finalizeCheckout()'), app.indexOf('async function doCheckoutComplete()'));
  assert.ok(finalize.indexOf('_checkoutWarningDeadlineLabel = _buildCheckoutPolicy(_sysSettings).deadlineLabel')
    < finalize.indexOf("gasCall('checkoutPrepare'"));
  assert.match(html, /<b id="warn-deadline-time">[^<]+<\/b> までに返却/);
});

test('checkout confirmation requires a loaded policy and fresh consent before checkout preparation', () => {
  const finalize = app.slice(app.indexOf('async function finalizeCheckout()'), app.indexOf('async function doCheckoutComplete()'));

  assert.match(html, /id="checkout-policy-consent"[^>]*disabled/);
  assert.match(html, /id="checkout-confirm-btn"[^>]*disabled/);
  assert.match(html, /延滞時の本人制限[\s\S]*?id="checkout-policy-personal"/);
  assert.match(html, /返却期限と延滞時の貸出制限を確認しました/);
  assert.match(app, /globalRow\.style\.display = policy\.globalEnabled \? 'grid' : 'none'/);
  assert.match(finalize, /if \(!_checkoutPolicySettingsLoaded \|\| !consent \|\| !consent\.checked\)/);
  assert.ok(finalize.indexOf('await fetchSettings()') < finalize.indexOf("gasCall('checkoutPrepare'"));
  assert.ok(finalize.indexOf("if (!consent || !consent.checked)") < finalize.indexOf("gasCall('checkoutPrepare'"));
});

test('延滞制限の案内は設定回数に応じた条件を表現する', () => {
  assert.match(html, /延滞回数が設定された基準に達すると<strong>ブラックリスト登録<\/strong>/);
  assert.doesNotMatch(html, /無断延滞が続くと/);
});

test('checkout confirmation balances both columns and separates readable policy items into cards', () => {
  assert.match(kioskCss, /grid-template-columns: minmax\(0, 1fr\) minmax\(0, 1fr\)/);
  assert.match(css, /\.checkout-policy-row \{[\s\S]*?border: 1px solid #[0-9a-f]{6};[\s\S]*?border-radius: 12px;[\s\S]*?font-size: 15px;/i);
  assert.match(css, /\.checkout-policy-row strong \{[\s\S]*?font-size: 16px;/);
  assert.match(css, /\.checkout-policy-consent \{[\s\S]*?font-size: 17px;/);
  assert.match(css, /@keyframes checkout-consent-pop/);
  assert.match(css, /\.checkout-policy-consent input:checked::after/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*?checkout-consent-pop/);
  assert.match(css, /\.checkout-identity-row \{[\s\S]*?border: 1px solid #[0-9a-f]{6};[\s\S]*?font-size: 14px;/i);
});
