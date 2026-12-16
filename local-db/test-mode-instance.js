'use strict';

const fs = require('fs');
const Module = require('module');
const path = require('path');

const DB_MODULE_PATH = path.join(__dirname, 'db.js');
const LENDING_MODULE_PATH = path.join(__dirname, 'lending.js');

function compileIsolated(filename, overrides = {}) {
  const instance = new Module(filename, module);
  instance.filename = filename;
  instance.paths = Module._nodeModulePaths(path.dirname(filename));
  const originalRequire = instance.require.bind(instance);
  instance.require = request => Object.prototype.hasOwnProperty.call(overrides, request)
    ? overrides[request]
    : originalRequire(request);
  instance._compile(fs.readFileSync(filename, 'utf8'), filename);
  return instance.exports;
}

function createTestModeInstance(dbPath) {
  const previousDbPath = process.env.LOCAL_DB_PATH;
  process.env.LOCAL_DB_PATH = dbPath;
  let testDb;
  try {
    testDb = compileIsolated(DB_MODULE_PATH);
  } finally {
    if (previousDbPath === undefined) delete process.env.LOCAL_DB_PATH;
    else process.env.LOCAL_DB_PATH = previousDbPath;
  }

  const testLending = compileIsolated(LENDING_MODULE_PATH, {
    './db': testDb,
    './email_queue': { enqueue() {} }
  });
  return { db: testDb, lending: testLending };
}

module.exports = { createTestModeInstance };
