'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const { isTemporaryAssetName, writeRequestBodyToFile } = require('../lib/asset-upload');

test('asset upload writes bytes and reports their count', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'asset-upload-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'upload.tmp');
  const request = new PassThrough();
  const upload = writeRequestBodyToFile(request, file, 8);
  request.end(Buffer.from('12345678'));

  assert.equal(await upload, 8);
  assert.equal(await fs.readFile(file, 'utf8'), '12345678');
});

test('asset upload rejects an oversized request with HTTP 413', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'asset-upload-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'upload.tmp');
  const request = new PassThrough();
  const upload = writeRequestBodyToFile(request, file, 4);
  request.end(Buffer.from('12345'));

  await assert.rejects(upload, error => error.status === 413 && error.code === 'UPLOAD_TOO_LARGE');
});

test('asset upload rejects when the client aborts the request', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'asset-upload-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const request = new PassThrough();
  const upload = writeRequestBodyToFile(request, path.join(directory, 'upload.tmp'), 8);

  request.emit('aborted');

  await assert.rejects(upload, error => error.code === 'UPLOAD_ABORTED');
});

test('temporary upload files are identifiable for listing and serving filters', () => {
  assert.equal(isTemporaryAssetName('._upload_8a3.tmp'), true);
  assert.equal(isTemporaryAssetName('camera.png'), false);
});
