'use strict';

const { runStartupCheck } = require('../lib/startup-check');

runStartupCheck({
  report: (message) => console.log(`[起動前チェック] ${message}`)
}).then((ok) => {
  if (!ok) process.exitCode = 1;
}).catch((error) => {
  console.error(`[起動前チェック] 予期しないエラー: ${error.message}`);
  process.exitCode = 1;
});
