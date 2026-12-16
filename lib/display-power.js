'use strict';

const childProcess = require('child_process');

const SESSION_ENV_KEYS = new Set(['DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR', 'XDG_SESSION_TYPE']);

function runCommand(execFile, command, args, options) {
  return new Promise((resolve, reject) => {
    execFile(command, args, options, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr || '').trim();
        reject(new Error(detail || error.message));
        return;
      }
      resolve(String(stdout || ''));
    });
  });
}

function parseSessionEnvironment(output) {
  const environment = {};
  for (const line of output.split(/\r?\n/)) {
    const separator = line.indexOf('=');
    if (separator <= 0) continue;
    const key = line.slice(0, separator);
    if (SESSION_ENV_KEYS.has(key)) environment[key] = line.slice(separator + 1);
  }
  return environment;
}

async function suspendDisplay({
  platform = process.platform,
  env = process.env,
  execFile = childProcess.execFile
} = {}) {
  if (platform !== 'linux') {
    const error = new Error('DPMSによるモニター消灯はLinux環境でのみ利用できます');
    error.status = 501;
    throw error;
  }

  let sessionEnvironment = {};
  try {
    const output = await runCommand(
      execFile,
      'systemctl',
      ['--user', 'show-environment'],
      { timeout: 3000, env }
    );
    sessionEnvironment = parseSessionEnvironment(output);
  } catch (error) {
    if (!env.DISPLAY) {
      const sessionError = new Error(`X11表示セッションを取得できません: ${error.message}`);
      sessionError.status = 503;
      throw sessionError;
    }
  }

  const displayEnvironment = { ...env, ...sessionEnvironment };
  if (displayEnvironment.XDG_SESSION_TYPE === 'wayland') {
    const error = new Error('DPMS消灯にはLinux MintのX11セッションが必要です');
    error.status = 501;
    throw error;
  }
  if (!displayEnvironment.DISPLAY) {
    const error = new Error('X11のDISPLAY環境変数がありません。デスクトップセッションを確認してください');
    error.status = 503;
    throw error;
  }

  await runCommand(execFile, 'xset', ['+dpms'], { timeout: 3000, env: displayEnvironment });
  await runCommand(
    execFile,
    'xset',
    ['dpms', '0', '0', '0'],
    { timeout: 3000, env: displayEnvironment }
  );
  await runCommand(
    execFile,
    'xset',
    ['dpms', 'force', 'off'],
    { timeout: 3000, env: displayEnvironment }
  );
}

module.exports = { suspendDisplay };
