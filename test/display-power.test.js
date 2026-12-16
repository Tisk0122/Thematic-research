'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { suspendDisplay } = require('../lib/display-power');

const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

function createExecStub(sessionEnvironment = 'DISPLAY=:0\nXDG_SESSION_TYPE=x11\nXAUTHORITY=/tmp/Xauthority\n') {
  const calls = [];
  const execFile = (command, args, options, callback) => {
    calls.push({ command, args, options });
    queueMicrotask(() => {
      if (command === 'systemctl') callback(null, sessionEnvironment, '');
      else callback(null, '', '');
    });
  };
  return { calls, execFile };
}

test('DPMSを有効化してからモニターを消灯する', async () => {
  const { calls, execFile } = createExecStub();
  await suspendDisplay({
    platform: 'linux',
    env: { HOME: '/home/kiosk', PATH: '/usr/bin' },
    execFile
  });

  assert.deepEqual(calls.map(({ command, args }) => [command, args]), [
    ['systemctl', ['--user', 'show-environment']],
    ['xset', ['+dpms']],
    ['xset', ['dpms', '0', '0', '0']],
    ['xset', ['dpms', 'force', 'off']]
  ]);
  assert.equal(calls[1].options.env.DISPLAY, ':0');
  assert.equal(calls[1].options.env.XAUTHORITY, '/tmp/Xauthority');
});

test('非Linux環境ではDPMS消灯を実行しない', async () => {
  const { calls, execFile } = createExecStub();
  await assert.rejects(
    suspendDisplay({ platform: 'win32', env: {}, execFile }),
    error => error.status === 501 && /Linux/.test(error.message)
  );
  assert.equal(calls.length, 0);
});

test('WaylandセッションではX11用DPMSを実行しない', async () => {
  const { calls, execFile } = createExecStub('DISPLAY=:0\nXDG_SESSION_TYPE=wayland\n');
  await assert.rejects(
    suspendDisplay({ platform: 'linux', env: {}, execFile }),
    error => error.status === 501 && /X11/.test(error.message)
  );
  assert.equal(calls.length, 1);
});

test('表示セッション情報がない場合は消灯失敗を明示する', async () => {
  const { calls, execFile } = createExecStub('XDG_SESSION_TYPE=x11\n');
  await assert.rejects(
    suspendDisplay({ platform: 'linux', env: {}, execFile }),
    error => error.status === 503 && /DISPLAY/.test(error.message)
  );
  assert.equal(calls.length, 1);
});

test('消灯APIはキオスクのlocalhostとループバック接続に限定する', () => {
  const routeStart = serverSource.indexOf("if (method === 'POST' && url.pathname === '/api/display/suspend')");
  const routeEnd = serverSource.indexOf("if (method === 'POST' && url.pathname === '/api/kiosk/exit')", routeStart);
  const route = serverSource.slice(routeStart, routeEnd);

  assert.notEqual(routeStart, -1);
  assert.match(route, /req\.socket\.remoteAddress/);
  assert.match(route, /req\.headers\.origin !== `http:\/\/localhost:\$\{PORT\}`/);
  assert.match(route, /await suspendDisplay\(\)/);
});
