'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const test = require('node:test');
const { createAnalyticsLog } = require('../lib/analytics-log');

async function makeDirs() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'analytics-log-'));
  return {
    root,
    internalDir: path.join(root, 'internal-spool'),
    externalRoot: path.join(root, 'usb')
  };
}

test('分析ログは許可リストの値だけを記録し、任意の個人情報を落とす', async () => {
  const dirs = await makeDirs();
  try {
    const logger = createAnalyticsLog({ internalDir: dirs.internalDir });
    await logger.record('local_action', {
      action: 'checkoutCommit',
      outcome: 'success',
      name: '個人名',
      email: 'person@example.test',
      password: 'secret',
      requestBody: { email: 'person@example.test' }
    });
    await logger.record('unregistered_event', { value: '個人情報' });
    await logger.flush();

    const day = new Date().toISOString().slice(0, 10);
    const contents = await fs.readFile(path.join(dirs.internalDir, 'current', `${day}.jsonl`), 'utf8');
    const [record] = contents.trim().split('\n').map(JSON.parse);
    assert.deepEqual(Object.keys(record).sort(), ['action', 'event', 'id', 'outcome', 'ts']);
    assert.equal(record.action, 'checkoutCommit');
    assert.equal(contents.includes('person@example.test'), false);
    assert.equal(contents.includes('個人名'), false);
    assert.equal(contents.includes('secret'), false);
  } finally {
    await fs.rm(dirs.root, { recursive: true, force: true });
  }
});

test('外部ログ保存先の初期化失敗を診断状態へ記録する', async () => {
  const dirs = await makeDirs();
  const errors = [];
  const invalidRoot = path.join(dirs.root, 'not-a-directory');
  try {
    await fs.writeFile(invalidRoot, 'file');
    const logger = createAnalyticsLog({
      internalDir: dirs.internalDir,
      onError: code => errors.push(code)
    });

    assert.equal(await logger.setExternalRoot(invalidRoot), false);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /^[A-Z0-9_]{1,48}$/);
    assert.equal((await logger.status()).lastErrorCode, errors[0]);
    assert.equal(await logger.setExternalRoot(dirs.externalRoot), undefined);
    assert.equal((await logger.status()).lastErrorCode, '');
  } finally {
    await fs.rm(dirs.root, { recursive: true, force: true });
  }
});

test('ローカル限定モードはUSB保存を拒否し、内部スプールだけに記録する', async () => {
  const dirs = await makeDirs();
  const errors = [];
  try {
    const logger = createAnalyticsLog({
      internalDir: dirs.internalDir,
      localOnly: true,
      retentionDays: 1825,
      maxLocalSpoolBytes: 1024,
      onError: code => errors.push(code)
    });

    assert.equal(await logger.setExternalRoot(dirs.externalRoot), false);
    assert.equal(await logger.record('server_started'), true);
    await logger.flush();

    const status = await logger.status();
    assert.equal(status.localOnly, true);
    assert.equal(status.usingExternal, false);
    assert.equal(status.capacityLevel, 'local_only');
    assert.equal(status.retentionDays, 30);
    assert.equal(status.localSpoolLimitBytes, 1024);
    assert.equal(status.lastErrorCode, 'ANALYTICS_EXTERNAL_DISABLED');
    assert.deepEqual(errors, ['ANALYTICS_EXTERNAL_DISABLED']);
    const day = new Date().toISOString().slice(0, 10);
    await fs.access(path.join(dirs.internalDir, 'current', `${day}.jsonl`));
    await assert.rejects(fs.access(path.join(dirs.externalRoot, 'analytics')));
  } finally {
    await fs.rm(dirs.root, { recursive: true, force: true });
  }
});

test('HTTPサーバーは本番分析ログをローカル限定にし、外部保存先へ切り替えない', async () => {
  const serverSource = await fs.readFile(path.join(__dirname, '..', 'server.js'), 'utf8');
  const start = serverSource.indexOf('const analyticsLog = createAnalyticsLog({');
  const end = serverSource.indexOf('\n});', start);
  assert.ok(start !== -1 && end > start);
  const loggerConfig = serverSource.slice(start, end);
  assert.match(loggerConfig, /localOnly:\s*true/);
  assert.match(loggerConfig, /retentionDays:\s*LOCAL_RETENTION_DAYS/);
  assert.match(loggerConfig, /maxLocalSpoolBytes:\s*DEFAULT_LOCAL_SPOOL_BYTES/);
  assert.doesNotMatch(serverSource, /analyticsLog\.setExternalRoot\(/);
});

test('同じ日のUSBログと内部スプールを重複なく統合する', async () => {
  const dirs = await makeDirs();
  const fixedDate = new Date('2026-11-08T10:00:00.000Z');
  try {
    const logger = createAnalyticsLog({
      internalDir: dirs.internalDir,
      now: () => new Date(fixedDate),
      statfs: async () => ({ blocks: 100 * 1024 * 1024, bsize: 1, bavail: 80 * 1024 * 1024 })
    });
    await logger.setExternalRoot(dirs.externalRoot);
    await logger.record('server_started');
    await logger.setExternalRoot(null);
    await logger.record('local_action', { action: 'checkoutCommit', outcome: 'success' });
    await logger.setExternalRoot(dirs.externalRoot);

    const logPath = path.join(dirs.externalRoot, 'analytics', 'current', '2026-11-08.jsonl');
    const lines = (await fs.readFile(logPath, 'utf8')).trim().split('\n');
    const events = lines.map(JSON.parse);
    assert.equal(events.length, 2);
    assert.equal(new Set(events.map(event => event.id)).size, 2);
    assert.deepEqual(new Set(events.map(event => event.event)), new Set(['server_started', 'local_action']));
    assert.equal((await logger.status()).localSpoolBytes, 0);
  } finally {
    await fs.rm(dirs.root, { recursive: true, force: true });
  }
});

test('同じ日の圧縮アーカイブも統合し、集計を再計算する', async () => {
  const dirs = await makeDirs();
  let current = new Date('2026-11-07T23:59:00.000Z');
  try {
    const logger = createAnalyticsLog({
      internalDir: dirs.internalDir,
      now: () => new Date(current),
      statfs: async () => ({ blocks: 100 * 1024 * 1024, bsize: 1, bavail: 80 * 1024 * 1024 })
    });
    await logger.setExternalRoot(dirs.externalRoot);
    await logger.record('server_started');
    await logger.setExternalRoot(null);
    await logger.record('local_action', { action: 'returnComplete', outcome: 'success' });
    current = new Date('2026-11-08T00:01:00.000Z');
    await logger.record('server_started');
    await logger.setExternalRoot(dirs.externalRoot);

    const archivePath = path.join(dirs.externalRoot, 'analytics', 'archive', '2026-11-07.jsonl.gz');
    const records = zlib.gunzipSync(await fs.readFile(archivePath)).toString('utf8').trim().split('\n').map(JSON.parse);
    const aggregate = JSON.parse(await fs.readFile(path.join(dirs.externalRoot, 'analytics', 'aggregates', '2026-11-07.json'), 'utf8'));
    assert.equal(records.length, 2);
    assert.equal(new Set(records.map(record => record.id)).size, 2);
    assert.equal(aggregate.total, 2);
    assert.deepEqual(aggregate.events, { server_started: 1, local_action: 1 });
  } finally {
    await fs.rm(dirs.root, { recursive: true, force: true });
  }
});

test('USB復帰時に内部スプールを移行し、日次gzipと匿名集計を作る', async () => {
  const dirs = await makeDirs();
  let current = new Date('2026-11-07T23:59:00.000Z');
  try {
    const logger = createAnalyticsLog({
      internalDir: dirs.internalDir,
      now: () => new Date(current),
      statfs: async () => ({ blocks: 100 * 1024 * 1024, bsize: 1, bavail: 80 * 1024 * 1024 })
    });
    await logger.record('local_action', { action: 'returnComplete', outcome: 'success' });
    await logger.flush();
    await logger.setExternalRoot(dirs.externalRoot);

    const spool = await logger.status();
    assert.equal(spool.localSpoolBytes, 0);
    const nextDay = new Date('2026-11-08T00:01:00.000Z');
    current = nextDay;
    await logger.record('api_error', { component: 'server', category: 'http_5xx', statusCode: 503 });
    await logger.flush();

    const archivePath = path.join(dirs.externalRoot, 'analytics', 'archive', '2026-11-07.jsonl.gz');
    const aggregatePath = path.join(dirs.externalRoot, 'analytics', 'aggregates', '2026-11-07.json');
    const archived = zlib.gunzipSync(await fs.readFile(archivePath)).toString('utf8');
    const aggregate = JSON.parse(await fs.readFile(aggregatePath, 'utf8'));
    assert.match(archived, /"event":"local_action"/);
    assert.deepEqual(aggregate, {
      day: '2026-11-07',
      total: 1,
      events: { local_action: 1 },
      outcomes: { success: 1 },
      errorCategories: {},
      statusCodes: {}
    });
    assert.equal(await fs.stat(path.join(dirs.externalRoot, 'analytics', 'current', '2026-11-08.jsonl')).then(() => true), true);
  } finally {
    await fs.rm(dirs.root, { recursive: true, force: true });
  }
});

test('USB空き容量が10%未満ならUSBへ書かず、内部スプールへ退避する', async () => {
  const dirs = await makeDirs();
  try {
    const logger = createAnalyticsLog({
      internalDir: dirs.internalDir,
      statfs: async () => ({ blocks: 100 * 1024 * 1024, bsize: 1, bavail: 9 * 1024 * 1024 })
    });
    await logger.setExternalRoot(dirs.externalRoot);
    await logger.record('server_started');
    await logger.flush();

    const status = await logger.status();
    const day = new Date().toISOString().slice(0, 10);
    assert.equal(status.capacityLevel, 'paused');
    assert.ok(status.localSpoolBytes > 0);
    await assert.rejects(fs.stat(path.join(dirs.externalRoot, 'analytics', 'current', `${day}.jsonl`)), { code: 'ENOENT' });
  } finally {
    await fs.rm(dirs.root, { recursive: true, force: true });
  }
});

test('分析ログはUSB容量の3%上限を超えず、あふれた分を内部へ退避する', async () => {
  const dirs = await makeDirs();
  try {
    const logger = createAnalyticsLog({
      internalDir: dirs.internalDir,
      statfs: async () => ({ blocks: 1024, bsize: 1, bavail: 800 })
    });
    await logger.setExternalRoot(dirs.externalRoot);
    await logger.record('server_started');
    await logger.flush();

    const status = await logger.status();
    const day = new Date().toISOString().slice(0, 10);
    assert.equal(status.quotaBytes, 30);
    assert.equal(status.lastErrorCode, 'ANALYTICS_QUOTA_REACHED');
    assert.ok(status.localSpoolBytes > 0);
    await assert.rejects(fs.stat(path.join(dirs.externalRoot, 'analytics', 'current', `${day}.jsonl`)), { code: 'ENOENT' });
  } finally {
    await fs.rm(dirs.root, { recursive: true, force: true });
  }
});

test('5年の詳細ログ保持期限を過ぎたアーカイブと対応する集計を整理する', async () => {
  const dirs = await makeDirs();
  const now = new Date('2026-11-08T12:00:00.000Z');
  try {
    const logger = createAnalyticsLog({
      internalDir: dirs.internalDir,
      now: () => new Date(now),
      retentionDays: 1825
    });
    const archiveDir = path.join(dirs.internalDir, 'archive');
    const aggregateDir = path.join(dirs.internalDir, 'aggregates');
    await fs.mkdir(archiveDir, { recursive: true });
    await fs.mkdir(aggregateDir, { recursive: true });
    await fs.writeFile(path.join(archiveDir, '2020-01-01.jsonl.gz'), 'old');
    await fs.writeFile(path.join(aggregateDir, '2020-01-01.json'), '{}');
    await logger.record('server_started');
    await logger.flush();

    await assert.rejects(fs.stat(path.join(archiveDir, '2020-01-01.jsonl.gz')), { code: 'ENOENT' });
    await assert.rejects(fs.stat(path.join(aggregateDir, '2020-01-01.json')), { code: 'ENOENT' });
  } finally {
    await fs.rm(dirs.root, { recursive: true, force: true });
  }
});

test('分析サマリーは現在ログ・gzipアーカイブ・日次集計を統合する', async () => {
  const dirs = await makeDirs();
  let current = new Date('2026-11-06T10:00:00.000Z');
  try {
    const logger = createAnalyticsLog({
      internalDir: dirs.internalDir,
      now: () => new Date(current),
      statfs: async () => ({ blocks: 100 * 1024 * 1024, bsize: 1, bavail: 80 * 1024 * 1024 })
    });
    await logger.setExternalRoot(dirs.externalRoot);
    await logger.record('local_action', { action: 'checkoutCommit', outcome: 'success' });
    current = new Date('2026-11-07T10:00:00.000Z');
    await logger.record('api_error', { component: 'server', category: 'http_5xx', statusCode: 503 });
    current = new Date('2026-11-08T10:00:00.000Z');
    await logger.record('local_action', { action: 'returnComplete', outcome: 'failure' });

    const summary = await logger.summarize(7);
    assert.equal(summary.days, 7);
    assert.equal(summary.from, '2026-11-02');
    assert.equal(summary.to, '2026-11-08');
    assert.equal(summary.total, 3);
    assert.deepEqual(JSON.parse(JSON.stringify(summary.events)), { local_action: 2, api_error: 1 });
    assert.deepEqual(JSON.parse(JSON.stringify(summary.outcomes)), { success: 1, failure: 1 });
    assert.deepEqual(JSON.parse(JSON.stringify(summary.errorCategories)), { http_5xx: 1 });
    assert.equal(summary.statusCodes[503], 1);
    assert.deepEqual(summary.daily.filter(day => day.total > 0).map(day => [day.day, day.total]), [
      ['2026-11-06', 1],
      ['2026-11-07', 1],
      ['2026-11-08', 1]
    ]);

    await assert.rejects(logger.summarize(8), { code: 'INVALID_ANALYTICS_RANGE' });
  } finally {
    await fs.rm(dirs.root, { recursive: true, force: true });
  }
});

test('USB容量制限中も内部スプール分を分析サマリーに含める', async () => {
  const dirs = await makeDirs();
  let freeBytes = 80 * 1024 * 1024;
  const fixedDate = new Date('2026-11-08T10:00:00.000Z');
  try {
    const logger = createAnalyticsLog({
      internalDir: dirs.internalDir,
      now: () => new Date(fixedDate),
      statfs: async () => ({ blocks: 100 * 1024 * 1024, bsize: 1, bavail: freeBytes })
    });
    await logger.setExternalRoot(dirs.externalRoot);
    await logger.record('local_action', { action: 'checkoutCommit', outcome: 'success' });
    freeBytes = 9 * 1024 * 1024;
    await logger.record('local_action', { action: 'returnComplete', outcome: 'failure' });

    const summary = await logger.summarize(7);
    assert.equal(summary.total, 2);
    assert.deepEqual(JSON.parse(JSON.stringify(summary.outcomes)), { success: 1, failure: 1 });
    assert.equal(summary.events.local_action, 2);
  } finally {
    await fs.rm(dirs.root, { recursive: true, force: true });
  }
});

test('外部ログと内部スプールの同一イベントIDを重複集計しない', async () => {
  const dirs = await makeDirs();
  const fixedDate = new Date('2026-11-08T10:00:00.000Z');
  try {
    const logger = createAnalyticsLog({
      internalDir: dirs.internalDir,
      now: () => new Date(fixedDate),
      statfs: async () => ({ blocks: 100 * 1024 * 1024, bsize: 1, bavail: 80 * 1024 * 1024 })
    });
    await logger.setExternalRoot(dirs.externalRoot);
    const day = '2026-11-08';
    const externalRecord = {
      id: 'shared-event-id',
      ts: `${day}T08:00:00.000Z`,
      event: 'local_action',
      action: 'checkoutCommit',
      outcome: 'success'
    };
    const spoolRecord = {
      id: 'spool-only-event',
      ts: `${day}T09:00:00.000Z`,
      event: 'local_action',
      action: 'returnComplete',
      outcome: 'failure'
    };
    await fs.mkdir(path.join(dirs.externalRoot, 'analytics', 'archive'), { recursive: true });
    await fs.mkdir(path.join(dirs.internalDir, 'current'), { recursive: true });
    await fs.writeFile(
      path.join(dirs.externalRoot, 'analytics', 'archive', `${day}.jsonl.gz`),
      zlib.gzipSync(`${JSON.stringify(externalRecord)}\n`)
    );
    await fs.writeFile(
      path.join(dirs.internalDir, 'current', `${day}.jsonl`),
      `${JSON.stringify(externalRecord)}\n${JSON.stringify(spoolRecord)}\n`
    );

    const summary = await logger.summarize(7);
    assert.equal(summary.total, 2);
    assert.deepEqual(JSON.parse(JSON.stringify(summary.outcomes)), { success: 1, failure: 1 });
  } finally {
    await fs.rm(dirs.root, { recursive: true, force: true });
  }
});

test('USB移行時に内部の日次集計の重複コピーを除去して二重計上を防ぐ', async () => {
  const dirs = await makeDirs();
  const fixedDate = new Date('2026-11-08T10:00:00.000Z');
  try {
    const logger = createAnalyticsLog({
      internalDir: dirs.internalDir,
      now: () => new Date(fixedDate),
      statfs: async () => ({ blocks: 100 * 1024 * 1024, bsize: 1, bavail: 80 * 1024 * 1024 })
    });
    const day = '2026-11-07';
    const record = {
      id: 'migrating-event',
      ts: `${day}T08:00:00.000Z`,
      event: 'local_action',
      action: 'checkoutCommit',
      outcome: 'success'
    };
    const internalArchiveDir = path.join(dirs.internalDir, 'archive');
    const internalAggregateDir = path.join(dirs.internalDir, 'aggregates');
    const externalArchiveDir = path.join(dirs.externalRoot, 'analytics', 'archive');
    await Promise.all([
      fs.mkdir(internalArchiveDir, { recursive: true }),
      fs.mkdir(internalAggregateDir, { recursive: true }),
      fs.mkdir(externalArchiveDir, { recursive: true })
    ]);
    const logData = `${JSON.stringify(record)}\n`;
    await fs.writeFile(path.join(internalArchiveDir, `${day}.jsonl.gz`), zlib.gzipSync(logData));
    await fs.writeFile(path.join(externalArchiveDir, `${day}.jsonl.gz`), zlib.gzipSync(logData));
    await fs.writeFile(path.join(internalAggregateDir, `${day}.json`), JSON.stringify({
      day,
      total: 1,
      events: { local_action: 1 },
      outcomes: { success: 1 },
      errorCategories: {},
      statusCodes: {}
    }));

    await logger.setExternalRoot(dirs.externalRoot);
    await assert.rejects(fs.stat(path.join(internalAggregateDir, `${day}.json`)), { code: 'ENOENT' });
    const summary = await logger.summarize(7);
    assert.equal(summary.total, 1);
    assert.equal(summary.events.local_action, 1);
  } finally {
    await fs.rm(dirs.root, { recursive: true, force: true });
  }
});

test('大量の圧縮分析ログも全件正しく集計する', async () => {
  const dirs = await makeDirs();
  const count = 10000;
  const fixedDate = new Date('2026-11-08T10:00:00.000Z');
  try {
    const logger = createAnalyticsLog({
      internalDir: dirs.internalDir,
      now: () => new Date(fixedDate)
    });
    const day = '2026-11-08';
    const archiveDir = path.join(dirs.internalDir, 'archive');
    await fs.mkdir(archiveDir, { recursive: true });
    const lines = Array.from({ length: count }, (_, index) => JSON.stringify({
      id: `event-${index}`,
      ts: `${day}T10:00:00.000Z`,
      event: 'local_action',
      action: 'checkoutCommit',
      outcome: index % 2 ? 'failure' : 'success'
    })).join('\n') + '\n';
    await fs.writeFile(path.join(archiveDir, `${day}.jsonl.gz`), zlib.gzipSync(lines));

    const summary = await logger.summarize(7);
    assert.equal(summary.total, count);
    assert.equal(summary.events.local_action, count);
    assert.equal(summary.outcomes.success, count / 2);
    assert.equal(summary.outcomes.failure, count / 2);
  } finally {
    await fs.rm(dirs.root, { recursive: true, force: true });
  }
});

test('内部ログ領域への書き込み例外は失敗件数に含める', async () => {
  const dirs = await makeDirs();
  try {
    await fs.writeFile(dirs.internalDir, 'not a directory');
    const logger = createAnalyticsLog({ internalDir: dirs.internalDir });
    assert.equal(await logger.record('server_started'), false);
    const status = await logger.status();
    assert.equal(status.droppedEvents, 1);
    assert.equal(status.lastErrorCode, 'ENOTDIR');
  } finally {
    await fs.rm(dirs.root, { recursive: true, force: true });
  }
});

test('詳細ログ一覧は期間内の圧縮・現行ログを新しい順に返し、許可フィールドだけを含める', async () => {
  const dirs = await makeDirs();
  let current = new Date('2026-11-07T23:59:00.000Z');
  try {
    const logger = createAnalyticsLog({
      internalDir: dirs.internalDir,
      now: () => new Date(current)
    });
    await logger.record('local_action', {
      action: 'checkoutCommit',
      outcome: 'failure',
      email: 'private@example.test'
    });
    current = new Date('2026-11-08T00:01:00.000Z');
    await logger.record('api_error', {
      component: 'server',
      category: 'http_5xx',
      statusCode: 503,
      requestBody: 'private'
    });

    const result = await logger.listEvents(7);
    assert.equal(result.from, '2026-11-02');
    assert.equal(result.to, '2026-11-08');
    assert.deepEqual(result.events.map(({ id, ...event }) => event), [
      {
        ts: '2026-11-08T00:01:00.000Z',
        event: 'api_error',
        component: 'server',
        category: 'http_5xx',
        statusCode: 503
      },
      {
        ts: '2026-11-07T23:59:00.000Z',
        event: 'local_action',
        action: 'checkoutCommit',
        outcome: 'failure'
      }
    ]);
    assert.ok(result.events.every(event => event.id));
    assert.doesNotMatch(JSON.stringify(result), /private@example|requestBody/);
    await assert.rejects(logger.listEvents(8), { code: 'INVALID_ANALYTICS_RANGE' });
  } finally {
    await fs.rm(dirs.root, { recursive: true, force: true });
  }
});
