'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'admin.js'), 'utf8');
const start = source.indexOf('const apiResponseTimeouts = new WeakMap();');
const end = source.indexOf('/**\n * ローカルAPI', start);
const apiSource = source.slice(start, end);

function createContext(fetch, timerOverrides = {}) {
  const context = {
    ARDUINO_SERVER: 'http://localhost',
    sessionToken: '',
    AbortController,
    fetch,
    setTimeout,
    clearTimeout,
    ...timerOverrides
  };
  vm.runInNewContext(apiSource, context);
  return context;
}

test('apiJson timeout remains active while response body is being read', async () => {
  const context = createContext(async (_url, options) => ({
    ok: true,
    status: 200,
    json: () => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      }, { once: true });
    })
  }));
  const request = context.apiJson('/slow-body', { timeoutMs: 10 });
  const result = await Promise.race([
    request.then(value => ({ value }), error => ({ error })),
    new Promise(resolve => setTimeout(() => resolve({ timedOut: true }), 100))
  ]);

  assert.equal(result.error && result.error.code, 'REQUEST_TIMEOUT');
  assert.equal(result.error && result.error.status, 504);
});

test('apiJson clears the response timeout after successfully reading the body', async () => {
  const cleared = [];
  const timer = { id: 1 };
  const context = createContext(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true })
  }), {
    setTimeout: () => timer,
    clearTimeout: id => cleared.push(id)
  });

  assert.deepEqual(await context.apiJson('/quick-body', { timeoutMs: 1000 }), { ok: true });
  assert.deepEqual(cleared, [timer]);
});
