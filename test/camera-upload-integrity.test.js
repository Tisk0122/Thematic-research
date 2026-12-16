'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const cameraSource = fs.readFileSync(path.join(root, 'js', 'camera.js'), 'utf8');
const serverSource = fs.readFileSync(path.join(root, 'server.js'), 'utf8');

function createCamera(fetchImpl, { emitChunkOnStop = true } = {}) {
  const controls = { recorders: [], tracks: [] };
  const notices = new Map([
    'checkout-rec-notice',
    'confirm-rec-notice',
    'checkout-door-rec-notice',
  ].map(id => [id, { style: { display: 'none' } }]));
  class MockMediaRecorder {
    static isTypeSupported() { return true; }
    constructor() {
      this.state = 'inactive';
      this.listeners = new Map();
      controls.recorders.push(this);
    }
    addEventListener(name, callback) { this.listeners.set(name, callback); }
    start() { this.state = 'recording'; }
    stop() {
      if (emitChunkOnStop) this.ondataavailable({ data: { size: 12, type: 'video/webm' } });
      this.state = 'inactive';
      this.listeners.get('stop')?.();
    }
  }
  const createTrack = () => {
    const listeners = new Map();
    const track = {
      label: 'test camera',
      addEventListener: (name, callback) => listeners.set(name, callback),
      end: () => listeners.get('ended')?.(),
    };
    controls.tracks.push(track);
    return track;
  };
  const sandbox = {
    window: { location: { origin: 'http://localhost' } },
    navigator: {
      mediaDevices: {
        getUserMedia: async () => {
          const track = createTrack();
          return { active: true, getVideoTracks: () => [track] };
        },
      },
    },
    MediaRecorder: MockMediaRecorder,
    document: { getElementById: id => notices.get(id) || null },
    fetch: fetchImpl,
    console: { log() {}, warn() {}, error() {} },
    setTimeout: (callback, delay) => setTimeout(callback, delay >= 10000 ? 1000 : Math.min(delay, 1)),
    clearTimeout,
    AbortController,
    Date,
    Math,
    Promise,
    JSON,
  };
  vm.runInNewContext(cameraSource, sandbox);
  const module = sandbox.window.CameraModule;
  module.__testControls = controls;
  return module;
}

test('送信に失敗した録画チャンクは保存成功として確定しない', async () => {
  const calls = [];
  const module = createCamera(async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/upload')) {
      return { ok: false, status: 503, text: async () => 'temporarily unavailable' };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  });

  assert.equal(await module.startRecording({ kind: 'checkout' }, 'checkout'), true);
  const saved = await module.stopAndSaveRecording({ kind: 'checkout' });

  assert.equal(saved, false);
  assert.equal(calls.filter(call => call.url.endsWith('/upload')).length, 4);
  assert.equal(calls.some(call => call.url.endsWith('/finalize')), false);
  assert.equal(module.isRecording(), false);
});

test('各チャンクに安定した順序番号を付け、全送信後にのみ確定する', async () => {
  const calls = [];
  const module = createCamera(async (url, options) => {
    calls.push({ url, options });
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  });

  assert.equal(await module.startRecording({ kind: 'checkout' }, 'checkout'), true);
  assert.equal(await module.stopAndSaveRecording({ kind: 'checkout' }), true);

  const upload = calls.find(call => call.url.endsWith('/upload'));
  const finalizeIndex = calls.findIndex(call => call.url.endsWith('/finalize'));
  const uploadIndex = calls.findIndex(call => call.url.endsWith('/upload'));
  assert.equal(upload.options.headers['X-Chunk-Index'], '0');
  assert.ok(finalizeIndex > uploadIndex);
});

test('カメラトラックが録画中に終了した場合、部分録画を保存成功として確定しない', async () => {
  const calls = [];
  const module = createCamera(async (url, options) => {
    calls.push({ url, options });
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  });

  assert.equal(await module.startRecording({ kind: 'checkout' }, 'checkout'), true);
  module.__testControls.tracks[0].end();
  assert.equal(await module.stopAndSaveRecording({ kind: 'checkout' }), false);
  assert.equal(calls.some(call => call.url.endsWith('/finalize')), false);
});

test('予期しないMediaRecorder停止は保存を拒否する', async () => {
  const calls = [];
  const module = createCamera(async (url, options) => {
    calls.push({ url, options });
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  });

  assert.equal(await module.startRecording({ kind: 'checkout' }, 'checkout'), true);
  const recorder = module.__testControls.recorders[0];
  recorder.state = 'inactive';
  recorder.ondataavailable({ data: { size: 12, type: 'video/webm' } });
  recorder.onstop();

  assert.equal(await module.stopAndSaveRecording({ kind: 'checkout' }), false);
  assert.equal(calls.some(call => call.url.endsWith('/finalize')), false);
});

test('空録画はfinalize通信せず保存成功にならない', async () => {
  const calls = [];
  const module = createCamera(async (url, options) => {
    calls.push({ url, options });
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  }, { emitChunkOnStop: false });

  assert.equal(await module.startRecording({ kind: 'checkout' }, 'checkout'), true);
  assert.equal(await module.stopAndSaveRecording({ kind: 'checkout' }), false);
  assert.equal(calls.some(call => call.url.endsWith('/finalize')), false);
});

test('サーバーは再試行された同一チャンクの二重追記を抑止し、失敗時は部分追記を戻す', () => {
  const uploadRoute = serverSource.slice(
    serverSource.indexOf("if (method === 'POST' && url.pathname === '/upload')"),
    serverSource.indexOf("if (method === 'POST' && url.pathname === '/finalize')")
  );
  assert.match(uploadRoute, /x-chunk-index/);
  assert.match(uploadRoute, /_recordingChunkResults\.has\(chunkKey\)/);
  assert.match(uploadRoute, /_recordingChunkResults\.set\(chunkKey, writePromise\)/);
  assert.match(uploadRoute, /catch \(e\) \{\s*if \(chunkKey\) _recordingChunkResults\.delete\(chunkKey\);\s*req\.resume\(\);/);
  assert.match(uploadRoute, /fsp\.truncate\(filepath, existingSize\)/);
  const finalizeRoute = serverSource.slice(
    serverSource.indexOf("if (method === 'POST' && url.pathname === '/finalize')"),
    serverSource.indexOf("if (method === 'DELETE' && url.pathname === '/recording')")
  );
  assert.match(finalizeRoute, /if \(!hasVideoData\)/);
  assert.match(finalizeRoute, /録画データがないため保存を確定できません/);
});

test('カメラ状態通知の不正JSON・配列を成功扱いしない', () => {
  const alertRoute = serverSource.slice(
    serverSource.indexOf("if (method === 'POST' && url.pathname === '/api/camera-alert')"),
    serverSource.indexOf("if (method === 'POST' && url.pathname === '/upload')")
  );
  assert.match(alertRoute, /catch \(_\) \{\s*return json\(res, 400/);
  assert.match(alertRoute, /Array\.isArray\(payload\)/);
});
