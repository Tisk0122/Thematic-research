'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const styles = fs.readFileSync(path.join(root, 'css', 'kiosk-background.css'), 'utf8');
const layoutStyles = fs.readFileSync(path.join(root, 'css', 'layout.css'), 'utf8');
const componentsStyles = fs.readFileSync(path.join(root, 'css', 'components.css'), 'utf8');
const maintenanceStyles = fs.readFileSync(path.join(root, 'css', 'maintenance.css'), 'utf8');
const script = fs.readFileSync(path.join(root, 'js', 'kiosk-background.js'), 'utf8');
const uiScript = fs.readFileSync(path.join(root, 'js', 'ui.js'), 'utf8');

function startBackground() {
  const fillCalls = [];
  const renderingContext = {
    fillStyle: '',
    fillRect(...args) { fillCalls.push(args); }
  };
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => renderingContext
  };
  const window = {};
  const document = {
    getElementById: () => canvas
  };

  vm.runInNewContext(script, { document, window, Math });
  return { canvas, fillCalls, renderingContext, window };
}

test('停止画面ではキオスク背景を表示し、アプリ画面が透けない', () => {
  assert.match(html, /<canvas class="kiosk-background" id="kiosk-background" aria-hidden="true"><\/canvas>/);
  assert.match(html, /<link rel="stylesheet" href="css\/kiosk-background\.css">/);
  assert.match(html, /<script src="js\/kiosk-background\.js" defer><\/script>/);
  assert.match(styles, /body\[data-page="kiosk"\] \.kiosk-background\s*\{[^}]*position:\s*fixed;[^}]*inset:\s*0;[^}]*z-index:\s*0;/s);
  assert.match(styles, /body\[data-page="kiosk"\]\.has-system-status-overlay \.kiosk-background\s*\{\s*z-index:\s*99997;/);
  assert.match(styles, /body\[data-page="kiosk"\] \.app\s*\{[^}]*z-index:\s*1;[^}]*background:\s*transparent;/s);
  assert.match(styles, /body\[data-page="kiosk"\] \.scroll-area\s*\{\s*background:\s*transparent;/);
  for (const selector of ['.maintenance-overlay', '.lending-suspended-overlay', '.arduino-down-overlay']) {
    const block = maintenanceStyles.match(new RegExp(`${selector.replace('.', '\\.')}\\s*\\{([^}]*)\\}`));
    assert.ok(block, `${selector} の背景設定が存在する`);
    assert.doesNotMatch(block[1], /background:\s*rgba\(/, `${selector} に半透明の幕を重ねない`);
    assert.doesNotMatch(block[1], /backdrop-filter:\s*blur\(/, `${selector} の背景をぼかさない`);
  }
  assert.match(maintenanceStyles, /\.system-status-overlay\s*\{[^}]*background:\s*transparent;/s);
  assert.match(maintenanceStyles, /\.system-status-card\s*\{[^}]*background:\s*var\(--surface,\s*#fff\)/s);
  assert.match(styles, /body\[data-page="kiosk"\]\s*\{[^}]*background:\s*#fff;/s);
  assert.match(styles, /\.kiosk-background\s*\{[^}]*background:\s*#fff;/s);
  assert.match(script, /context\.fillStyle = '#fff'/);
  assert.match(script, /getContext\('2d', \{ alpha: false \}\)/);
  assert.doesNotMatch(script, /requestAnimationFrame|createRadialGradient|Math\.random/);
  assert.match(uiScript, /function _syncSystemStatusBackground\(\)/);
  assert.match(uiScript, /classList\.toggle\('has-system-status-overlay',\s*isVisible\)/);
  assert.match(uiScript, /const priority = \['arduino-down-overlay', 'maintenance-overlay', 'lending-suspended-overlay', 'daily-checkout-closed'\]/);
  assert.match(styles, /body\[data-page="kiosk"\]\.has-system-status-overlay \.kiosk-background\s*\{\s*z-index:\s*99997;/);
  assert.match(maintenanceStyles, /\.maintenance-overlay\s*\{\s*z-index:\s*99999;/);
  assert.match(maintenanceStyles, /\.lending-suspended-overlay\s*\{\s*z-index:\s*99998;/);
  assert.match(fs.readFileSync(path.join(root, 'css', 'pages.css'), 'utf8'), /\.daily-checkout-closed\s*\{[^}]*z-index:\s*99998;/);
});

test('Arduino切断バーを撤去し、停止画面のみに状態を表示する', () => {
  assert.doesNotMatch(html, /arduino-alert-bar/);
  assert.doesNotMatch(componentsStyles, /arduino-alert-bar|has-arduino-alert|aab-icon-pulse/);
  assert.doesNotMatch(uiScript, /_updateArduinoAlertBar|arduino-alert-bar|has-arduino-alert|_arduinoAlertHideTimer/);
  assert.match(uiScript, /_updateArduinoDownScreen\(\!\!ok\)/);
  assert.match(html, /id="arduino-down-overlay"/);
});

test('キオスク画面は短いフェードと控えめな移動で切り替わる', () => {
  assert.match(layoutStyles, /\.scroll-area\s*\{[^}]*position:\s*relative/);
  assert.match(layoutStyles, /\.page\s*\{[^}]*transition:\s*opacity 220ms cubic-bezier\([^)]*\);/s);
  assert.match(layoutStyles, /\.page\.active\s*\{[^}]*opacity:\s*1;/s);
  assert.match(layoutStyles, /\.page\.is-leaving\s*\{[^}]*transition:\s*opacity 150ms cubic-bezier\([^)]*\);/s);
  assert.doesNotMatch(layoutStyles, /\.page\s*\{[^}]*transform:\s*translateY\(6px\)/s);
  assert.doesNotMatch(layoutStyles, /\.page\.is-leaving\s*\{[^}]*transform:\s*translateY\(-4px\)/s);
  const navigation = uiScript.slice(uiScript.indexOf('function goTo(name, _force)'), uiScript.indexOf('const RESTRICTION_NOTICE_AUTO_SEC'));
  assert.doesNotMatch(navigation, /BackgroundCanvas/);
  assert.match(navigation, /const ENTER_MS = 220/);
  assert.match(navigation, /const LEAVE_MS = 150/);
  assert.match(navigation, /page\.addEventListener\('transitionend',\s*pending\.onEnd\)/);
  assert.match(navigation, /requestAnimationFrame\(\(\) => \{[\s\S]*?requestAnimationFrame\(\(\) => \{[\s\S]*?_activate\(\)/);
  assert.match(navigation, /pending\.timeout = setTimeout\(\(\) => \{\s*_finishPageTransition\(pending\);[\s\S]*?\},\s*ENTER_MS \+ 80\)/);
  assert.match(navigation, /_cancelPendingPageTransition\(\)/);
  assert.doesNotMatch(navigation, /currentPage\.style\.opacity = '0'/);
  assert.match(componentsStyles, /\.form-row\.step-anim-next\s*\{\s*animation: checkout-step-enter-next 200ms/);
  assert.match(componentsStyles, /\.form-row\.step-anim-back\s*\{\s*animation: checkout-step-enter-back 200ms/);
  assert.match(componentsStyles, /@keyframes checkout-step-enter-next\s*\{\s*from \{ opacity: 0; transform: translateX\(18px\) scale\(0\.99\)/);
  assert.match(componentsStyles, /@keyframes checkout-step-enter-back\s*\{\s*from \{ opacity: 0; transform: translateX\(-18px\) scale\(0\.99\)/);
});

test('キオスク背景は白を一度だけ描画し、アニメーションフレームを予約しない', () => {
  const background = startBackground();
  assert.equal(background.canvas.width, 1);
  assert.equal(background.canvas.height, 1);
  assert.equal(background.renderingContext.fillStyle, '#fff');
  assert.deepEqual(background.fillCalls, [[0, 0, 1, 1]]);
  assert.equal(background.window.requestAnimationFrame, undefined);
  assert.equal(background.window._kioskBgPause, undefined);
  assert.equal(background.window._kioskBgResume, undefined);
});
