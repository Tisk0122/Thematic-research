'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

function extractFunction(name) {
  const match = new RegExp('^async function\\s+' + name + '\\s*\\(', 'm').exec(serverSource);
  assert.ok(match, `${name} が server.js に見つかりません`);
  const lines = serverSource.slice(match.index).split('\n');
  const extracted = [];
  let depth = 0;
  for (const line of lines) {
    extracted.push(line);
    depth += (line.match(/{/g) || []).length;
    depth -= (line.match(/}/g) || []).length;
    if (depth === 0) break;
  }
  return extracted.join('\n');
}

function loadFunctions(names, fsp, globals = {}) {
  const context = { fsp, path, fs, slog() {}, ...globals };
  vm.createContext(context);
  vm.runInContext([
    ...names.map(extractFunction),
    `globalThis.api = { ${names.join(', ')} };`
  ].join('\n\n'), context);
  return context.api;
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

test('録画走査は権限エラーを空の一覧にせず呼び出し元へ返す', async () => {
  const api = loadFunctions(['_collectRecordingFoldersIn'], {
    readdir: async () => { throw codedError('EACCES'); }
  });

  await assert.rejects(api._collectRecordingFoldersIn('recordings'), error => error.code === 'EACCES');
});

test('録画一覧は消失したフォルダだけを無視し、権限エラーを伝播する', async () => {
  const missing = loadFunctions(['_readRecordingFolderFiles'], {
    readdir: async () => { throw codedError('ENOENT'); }
  });
  assert.equal(await missing._readRecordingFolderFiles('missing'), null);

  const inaccessible = loadFunctions(['_readRecordingFolderFiles'], {
    readdir: async () => { throw codedError('EACCES'); }
  });
  await assert.rejects(inaccessible._readRecordingFolderFiles('inaccessible'), error => error.code === 'EACCES');
});

test('録画フォルダ探索は未存在だけを無視し、権限エラーを伝播する', async () => {
  const globals = {
    _usingSdCard: false,
    INTERNAL_REC_DIR: 'internal',
    REC_DIR: 'root',
    getRecordingStorageDir: () => 'root'
  };
  const missing = loadFunctions(['findRecordingFolder'], {
    readdir: async () => { throw codedError('ENOENT'); }
  }, globals);
  assert.equal(await missing.findRecordingFolder('session', 'missing'), null);

  const inaccessibleRoot = loadFunctions(['findRecordingFolder'], {
    readdir: async () => { throw codedError('EACCES'); }
  }, globals);
  await assert.rejects(
    inaccessibleRoot.findRecordingFolder('session', 'inaccessible'),
    error => error.code === 'EACCES'
  );

  const inaccessibleChild = loadFunctions(['findRecordingFolder'], {
    readdir: async dir => {
      if (dir === 'root') return [{ name: 'child', isDirectory: () => true }];
      throw codedError('EACCES');
    }
  }, globals);
  await assert.rejects(
    inaccessibleChild.findRecordingFolder('session', 'root'),
    error => error.code === 'EACCES'
  );
});

test('録画メタデータの読み込み権限エラーを黙って空データにしない', async () => {
  const inaccessible = loadFunctions(['_readRecordingMetadata'], {
    readFile: async () => { throw codedError('EACCES'); }
  });
  await assert.rejects(inaccessible._readRecordingMetadata('recording.json'), error => error.code === 'EACCES');

  const missing = loadFunctions(['_readRecordingMetadata'], {
    readFile: async () => { throw codedError('ENOENT'); }
  });
  assert.equal(JSON.stringify(await missing._readRecordingMetadata('missing.json')), '{}');
});

test('録画の更新時刻を取得できない場合、古い録画として返さない', async () => {
  const api = loadFunctions(['_collectRecordingFoldersIn'], {
    readdir: async dir => dir === 'recordings'
      ? [{ name: 'session', isDirectory: () => true }]
      : ['rec_session_cam.mp4'],
    stat: async () => { throw codedError('EACCES'); }
  });

  await assert.rejects(api._collectRecordingFoldersIn('recordings'), error => error.code === 'EACCES');
});

test('ディレクトリサイズは未存在を0とし、権限エラーは伝播する', async () => {
  const missing = loadFunctions(['_dirSize'], {
    readdir: async () => { throw codedError('ENOENT'); }
  });
  assert.equal(await missing._dirSize('missing'), 0);

  const inaccessible = loadFunctions(['_dirSize'], {
    readdir: async () => { throw codedError('EACCES'); }
  });
  await assert.rejects(inaccessible._dirSize('inaccessible'), error => error.code === 'EACCES');
});

test('バックアップ走査は権限エラーを「バックアップなし」と扱わない', async () => {
  const api = loadFunctions(['_listStableBackupFiles'], {
    readdir: async () => { throw codedError('EACCES'); }
  });

  await assert.rejects(api._listStableBackupFiles('backups', /\.db$/), error => error.code === 'EACCES');
});

test('録画削除は状態確認・削除の失敗を成功として返さない', () => {
  const route = serverSource.slice(
    serverSource.indexOf("if (method === 'DELETE' && url.pathname === '/recording')"),
    serverSource.indexOf("if (method === 'GET' && url.pathname === '/logs')")
  );
  assert.match(route, /RECORDING_STATUS_READ_FAILED/);
  assert.match(route, /RECORDING_DELETE_FAILED/);
  assert.ok(route.indexOf('await fsp.rm(folder') < route.indexOf('deleted = files'));
});
