'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

test('カメラ拒否時はプレビューを黒画面のままにしない', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'app.js'), 'utf8');
  const start = source.indexOf('function _setLogoutCameraPreviewError');
  const end = source.indexOf('function _startLogoutCameraCheck', start);
  assert.notEqual(start, -1, '_setLogoutCameraPreviewError が見つかりません');
  assert.notEqual(end, -1, '_startLogoutCameraCheck の前のブロックが見つかりません');

  const helperCode = source.slice(start, end).trim();
  const elements = new Map();
  const preview = { className: '' };
  const video = { style: {}, pause() {}, srcObject: 'stream' };
  const badgeText = { textContent: '' };
  const waitWrap = { style: { display: 'block' } };
  const loadingEl = { style: { display: 'block' } };

  elements.set('logout-cam-preview', preview);
  elements.set('logout-cam-video', video);
  elements.set('logout-cam-badge-text', badgeText);
  elements.set('logout-cam-wait-bar-wrap', waitWrap);
  elements.set('logout-cam-loading', loadingEl);

  const context = {
    document: {
      getElementById(id) {
        return elements.get(id) || null;
      }
    }
  };

  vm.runInNewContext(helperCode, context);
  context._setLogoutCameraPreviewError('ブラウザの許可ダイアログでカメラを許可してください');

  assert.match(preview.className, /logout-cam-preview--bad/);
  assert.equal(video.srcObject, null);
  assert.equal(video.style.display, 'none');
  assert.equal(badgeText.textContent, 'ブラウザの許可ダイアログでカメラを許可してください');
  assert.equal(waitWrap.style.display, 'none');
  assert.equal(loadingEl.style.display, 'none');
});
