'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { writeJsonAtomically } = require('../lib/atomic-json-file');

test('JSON write atomically replaces an existing file without leaving a temp file', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'atomic-json-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'config.json');
  await fs.writeFile(file, '{"before":true}', 'utf8');

  await writeJsonAtomically(file, { after: true });

  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), { after: true });
  assert.deepEqual(await fs.readdir(directory), ['config.json']);
});

test('JSON serialization failure preserves the previous file', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'atomic-json-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'config.json');
  await fs.writeFile(file, '{"before":true}', 'utf8');
  const cyclic = {};
  cyclic.self = cyclic;

  await assert.rejects(writeJsonAtomically(file, cyclic), TypeError);

  assert.equal(await fs.readFile(file, 'utf8'), '{"before":true}');
  assert.deepEqual(await fs.readdir(directory), ['config.json']);
});
