'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { setContentSecurityPolicy } = require('../lib/csp-policy');

const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'server.js'), 'utf8');

test('main UI pages enforce CSP without allowing inline scripts or event handlers', () => {
  for (const pathname of ['/', '/index.html', '/board.html', '/admin.html']) {
    let headerName;
    let policy;
    const response = {
      setHeader(name, value) {
        headerName = name;
        policy = value;
      }
    };

    assert.equal(setContentSecurityPolicy(response, pathname, 3000), true);
    assert.equal(headerName, 'Content-Security-Policy');
    assert.match(policy, /default-src 'self'/);
    assert.match(policy, /script-src 'self'/);
    assert.match(policy, /script-src-attr 'none'/);
    assert.doesNotMatch(policy, /script-src[^;]*'unsafe-inline'/);
    assert.match(policy, /style-src-elem 'self'/);
    assert.match(policy, /report-uri \/api\/csp-report/);
    if (pathname === '/' || pathname === '/index.html') {
      assert.match(policy, /script-src 'self' 'unsafe-eval'/);
    } else {
      assert.match(policy, /script-src 'self'/);
      assert.doesNotMatch(policy, /script-src[^;]*'unsafe-eval'/);
    }
  }
});

test('request setup applies CSP by pathname and JSON responses reuse request headers', () => {
  const requestSetup = source.slice(
    source.indexOf('const server = http.createServer(async (req, res) => {'),
    source.indexOf("if (method === 'OPTIONS')", source.indexOf('const server = http.createServer(async (req, res) => {'))
  );
  const jsonHelper = source.slice(source.indexOf('function json(res, status, obj) {'), source.indexOf('\nlet _serial', source.indexOf('function json(res, status, obj) {')));

  assert.match(requestSetup, /setCors\(res, url\.pathname\)/);
  assert.doesNotMatch(jsonHelper, /setCors|url\.pathname/);
});

test('USB pages keep their standalone policy and report-only remains an explicit option', () => {
  const headers = [];
  const response = { setHeader: (...args) => headers.push(args) };

  assert.equal(setContentSecurityPolicy(response, '/usb/remote-settings.html', 3000), false);
  assert.deepEqual(headers, []);
  assert.equal(setContentSecurityPolicy(response, '/admin.html', 3000, true), true);
  assert.equal(headers[0][0], 'Content-Security-Policy-Report-Only');
});

test('main UI pages and their generated markup do not use inline script handlers', () => {
  for (const name of ['index.html', 'board.html', 'admin.html']) {
    const html = fs.readFileSync(path.join(root, name), 'utf8');
    assert.doesNotMatch(html, /\s(?:onclick|onchange|oninput|onkeydown|onkeyup|onsubmit)\s*=\s*["']/i, name);
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc\s*=)[^>]*>/i, name);
    assert.doesNotMatch(html, /<style\b/i, name);
  }
  for (const name of ['app.js', 'admin.js', 'board.js']) {
    const script = fs.readFileSync(path.join(root, 'js', name), 'utf8');
    assert.doesNotMatch(script, /\s(?:onclick|onchange|oninput|onkeydown|onkeyup|onsubmit)\s*=\s*["']/i, name);
  }
});

test('all static and generated UI actions are connected to external handlers', () => {
  const html = ['index.html', 'admin.html']
    .map(name => fs.readFileSync(path.join(root, name), 'utf8'))
    .join('\n');
  const scripts = ['app.js', 'admin.js']
    .map(name => fs.readFileSync(path.join(root, 'js', name), 'utf8'))
    .join('\n');
  const bindings = fs.readFileSync(path.join(root, 'js', 'csp-bindings.js'), 'utf8');

  const staticIds = [...html.matchAll(/data-csp-(?:click|change|input|keydown|keyup|submit)-id="([^"]+)"/g)]
    .map(match => match[1]);
  const registeredIds = [...bindings.matchAll(/\bid: "([^"]+)", event:/g)]
    .map(match => match[1]);
  assert.deepEqual([...new Set(staticIds)].sort(), registeredIds.sort());

  const actionNames = [...(html + scripts).matchAll(/data-csp-action="([^"]+)"/g)]
    .map(match => match[1]);
  for (const actionName of new Set(actionNames)) {
    assert.ok(bindings.includes(`'${actionName}':`), actionName);
  }
});

test('CSP diagnostics discard control characters and URL query strings before logging', () => {
  assert.match(source, /function _safeCspReportValue/);
  assert.match(source, /replace\(\/\[\\u0000-\\u001f\\u007f\]\//);
  assert.match(source, /\$\{parsed\.origin\}\$\{parsed\.pathname\}/);
  assert.match(source, /logCspReport\(parsed\['csp-report'\]\)/);
});
