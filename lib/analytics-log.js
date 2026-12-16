'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const readline = require('node:readline');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_RETENTION_DAYS = 1825;
const DEFAULT_MAX_STORAGE_FRACTION = 0.03;
const DEFAULT_LOCAL_SPOOL_BYTES = 50 * 1024 * 1024;
const SPOOL_RETENTION_DAYS = 30;
const WARNING_FREE_FRACTION = 0.20;
const PRUNE_FREE_FRACTION = 0.15;
const STOP_FREE_FRACTION = 0.10;

const ENUMS = {
  action: new Set([
    'checkoutPrepare', 'checkoutCancel', 'checkoutCommit', 'checkout', 'checkoutAuto',
    'returnVerify', 'returnComplete', 'saveUsageRating', 'addBlacklist', 'removeBlacklist',
    'clearData', 'updateSettings', 'forceReturnLoan', 'editHistoryEntry',
    'deleteHistoryEntry', 'updateUser', 'deleteUser', 'addFailure', 'resolveFailure'
  ]),
  outcome: new Set(['success', 'failure', 'skipped', 'queued']),
  kind: new Set(['auto', 'manual']),
  reason: new Set(['retention', 'capacity', 'orphan']),
  target: new Set(['external', 'internal']),
  category: new Set(['network', 'timeout', 'invalid_response', 'http_4xx', 'http_5xx', 'internal']),
  trigger: new Set(['manual', 'scheduled']),
  level: new Set(['normal', 'warning', 'critical', 'paused']),
  component: new Set(['server', 'storage', 'recording', 'backup', 'sync', 'local_api'])
};

const EVENT_FIELDS = {
  server_started: {},
  storage_target_changed: { target: 'target' },
  recording_finalized: { outcome: 'outcome', sizeBytes: 'integer' },
  recording_pruned: { reason: 'reason', count: 'integer' },
  backup_completed: { kind: 'kind', outcome: 'outcome' },
  sync_completed: { trigger: 'trigger', outcome: 'outcome', retryCount: 'integer' },
  local_action: { action: 'action', outcome: 'outcome' },
  api_error: { component: 'component', category: 'category', statusCode: 'statusCode' },
  storage_capacity: { level: 'level', freeBytes: 'integer', totalBytes: 'integer' }
};

function utcDay(date) {
  return date.toISOString().slice(0, 10);
}

function isSafeDay(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function sanitizeFields(eventName, fields) {
  const schema = EVENT_FIELDS[eventName];
  if (!schema) return null;
  const clean = {};
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return clean;

  for (const [key, type] of Object.entries(schema)) {
    const value = fields[key];
    if (type === 'integer' && Number.isSafeInteger(value) && value >= 0) clean[key] = value;
    else if (type === 'statusCode' && Number.isInteger(value) && value >= 100 && value <= 599) clean[key] = value;
    else if (ENUMS[type] && ENUMS[type].has(value)) clean[key] = value;
  }
  return clean;
}

async function directoryBytes(dir) {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
  let total = 0;
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await directoryBytes(fullPath);
    else if (entry.isFile()) total += (await fsp.stat(fullPath)).size;
  }
  return total;
}

async function listFiles(dir, matcher) {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return entries
    .filter(entry => entry.isFile() && matcher.test(entry.name))
    .map(entry => path.join(dir, entry.name));
}

async function sameFileContents(leftPath, rightPath) {
  const [left, right] = await Promise.all([fsp.readFile(leftPath), fsp.readFile(rightPath)]);
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(
    crypto.createHash('sha256').update(left).digest(),
    crypto.createHash('sha256').update(right).digest()
  );
}

async function* readJsonl(filePath) {
  const input = fs.createReadStream(filePath);
  const source = filePath.endsWith('.gz') ? input.pipe(zlib.createGunzip()) : input;
  const lines = readline.createInterface({ input: source, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line) yield line;
  }
}

async function mergeJsonlFiles(sourcePath, destinationPath) {
  const seen = new Set();
  async function* mergedLines() {
    for (const filePath of [destinationPath, sourcePath]) {
      for await (const line of readJsonl(filePath)) {
        let key = line;
        try {
          const record = JSON.parse(line);
          if (typeof record.id === 'string') key = record.id;
        } catch (_) { /* Keep malformed lines distinct by their contents. */ }
        if (seen.has(key)) continue;
        seen.add(key);
        yield `${line}\n`;
      }
    }
  }

  const temp = `${destinationPath}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  const output = fs.createWriteStream(temp, { flags: 'wx' });
  const stages = [Readable.from(mergedLines())];
  if (destinationPath.endsWith('.gz')) stages.push(zlib.createGzip({ level: zlib.constants.Z_BEST_COMPRESSION }));
  stages.push(output);
  try {
    await pipeline(...stages);
    await fsp.rename(temp, destinationPath);
  } catch (error) {
    try {
      await fsp.rm(temp, { force: true });
    } catch (cleanupError) {
      if (cleanupError.code !== 'ENOENT') {
        console.warn(`[analytics] 一時ファイルを削除できません (${path.basename(temp)}): ${cleanupError.message}`);
      }
    }
    throw error;
  }
}

function emptyDailySummary(day) {
  return {
    day,
    total: 0,
    events: Object.create(null),
    outcomes: Object.create(null),
    errorCategories: Object.create(null),
    statusCodes: Object.create(null)
  };
}

function addRecordToSummary(summary, event) {
  if (!event || typeof event.event !== 'string' || !EVENT_FIELDS[event.event]) return;
  summary.total++;
  summary.events[event.event] = (summary.events[event.event] || 0) + 1;
  if (ENUMS.outcome.has(event.outcome)) {
    summary.outcomes[event.outcome] = (summary.outcomes[event.outcome] || 0) + 1;
  }
  if (event.event === 'api_error') {
    if (ENUMS.category.has(event.category)) {
      summary.errorCategories[event.category] = (summary.errorCategories[event.category] || 0) + 1;
    }
    if (Number.isInteger(event.statusCode) && event.statusCode >= 100 && event.statusCode <= 599) {
      summary.statusCodes[event.statusCode] = (summary.statusCodes[event.statusCode] || 0) + 1;
    }
  }
}

function isAggregateSubset(candidate, complete) {
  if (!candidate || !complete || candidate.day !== complete.day
    || !Number.isSafeInteger(candidate.total) || !Number.isSafeInteger(complete.total)
    || candidate.total > complete.total) return false;
  for (const key of ['events', 'outcomes', 'errorCategories', 'statusCodes']) {
    for (const [name, count] of Object.entries(candidate[key] || {})) {
      if (!Number.isSafeInteger(count) || count < 0 || count > Number((complete[key] || {})[name] || 0)) {
        return false;
      }
    }
  }
  return true;
}

function createAnalyticsLog(options = {}) {
  const internalDir = path.resolve(options.internalDir || path.join(process.cwd(), 'data', 'analytics-spool'));
  const localOnly = options.localOnly === true;
  const retentionDays = Number.isInteger(options.retentionDays) && options.retentionDays > 0
    ? options.retentionDays
    : DEFAULT_RETENTION_DAYS;
  const maxStorageFraction = Number.isFinite(options.maxStorageFraction)
    ? Math.max(0.001, Math.min(options.maxStorageFraction, 0.10))
    : DEFAULT_MAX_STORAGE_FRACTION;
  const maxLocalSpoolBytes = Number.isSafeInteger(options.maxLocalSpoolBytes) && options.maxLocalSpoolBytes > 0
    ? options.maxLocalSpoolBytes
    : DEFAULT_LOCAL_SPOOL_BYTES;
  const now = options.now || (() => new Date());
  const statfs = options.statfs || (root => fsp.statfs(root));
  const warn = typeof options.onError === 'function' ? options.onError : () => {};
  let externalRoot = null;
  let queue = Promise.resolve();
  let lastErrorCode = '';
  let droppedEvents = 0;

  function reportError(code) {
    if (lastErrorCode === code) return;
    lastErrorCode = /^[A-Z0-9_]{1,48}$/.test(String(code)) ? String(code) : 'ANALYTICS_IO_ERROR';
    try { warn(lastErrorCode); } catch (_) { /* Diagnostics must not affect application work. */ }
  }

  function enqueue(task) {
    const result = queue.then(task, task);
    queue = result.catch((error) => {
      reportError(error && error.code ? String(error.code) : 'ANALYTICS_IO_ERROR');
    });
    return result;
  }

  async function ensureLayout(root) {
    await Promise.all(['current', 'archive', 'aggregates'].map(name =>
      fsp.mkdir(path.join(root, name), { recursive: true })
    ));
  }

  async function readFilesystem(root) {
    try {
      if (typeof fsp.statfs !== 'function' && !options.statfs) return null;
      const stat = await statfs(root);
      const totalBytes = Number(stat.blocks) * Number(stat.bsize);
      const freeBytes = Number(stat.bavail) * Number(stat.bsize);
      return Number.isFinite(totalBytes) && Number.isFinite(freeBytes) && totalBytes > 0
        ? { totalBytes, freeBytes }
        : null;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async function writeAggregate(root, day, aggregate) {
    const dir = path.join(root, 'aggregates');
    const destination = path.join(dir, `${day}.json`);
    const temp = `${destination}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
    await fsp.writeFile(temp, `${JSON.stringify(aggregate)}\n`, { flag: 'wx' });
    await fsp.rename(temp, destination);
  }

  async function aggregateFile(filePath, day) {
    const summary = emptyDailySummary(day);
    for await (const line of readJsonl(filePath)) {
      let event;
      try { event = JSON.parse(line); } catch (_) { continue; }
      addRecordToSummary(summary, event);
    }
    return summary;
  }

  function mergeDailySummary(target, source) {
    target.total += source.total;
    for (const key of ['events', 'outcomes', 'errorCategories', 'statusCodes']) {
      for (const [name, count] of Object.entries(source[key] || {})) {
        target[key][name] = (target[key][name] || 0) + count;
      }
    }
    return target;
  }

  async function aggregateRootDay(root, day, seenIds) {
    const summary = emptyDailySummary(day);
    let foundRawLog = false;
    const files = [
      path.join(root, 'archive', `${day}.jsonl.gz`),
      path.join(root, 'current', `${day}.jsonl`)
    ];
    for (const file of files) {
      if (!fs.existsSync(file)) continue;
      foundRawLog = true;
      for await (const line of readJsonl(file)) {
        let event;
        try { event = JSON.parse(line); } catch (_) { continue; }
        if (typeof event.id === 'string') {
          if (seenIds.has(event.id)) continue;
          seenIds.add(event.id);
        }
        addRecordToSummary(summary, event);
      }
    }
    if (foundRawLog) return summary;

    try {
      const aggregate = JSON.parse(await fsp.readFile(path.join(root, 'aggregates', `${day}.json`), 'utf8'));
      if (aggregate && aggregate.day === day && Number.isSafeInteger(aggregate.total)) {
        return Object.assign(summary, aggregate);
      }
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
    return summary;
  }

  async function summarize(days = 30) {
    const range = Number(days);
    if (![7, 30, 90, 365].includes(range)) {
      const error = new Error('分析期間は7・30・90・365日のいずれかを指定してください');
      error.code = 'INVALID_ANALYTICS_RANGE';
      throw error;
    }
    await queue;
    const root = path.join(externalRoot || internalDir, externalRoot ? 'analytics' : '');
    const currentDate = now();
    const firstDate = new Date(Date.UTC(
      currentDate.getUTCFullYear(),
      currentDate.getUTCMonth(),
      currentDate.getUTCDate() - range + 1
    ));
    const totals = {
      total: 0,
      events: Object.create(null),
      outcomes: Object.create(null),
      errorCategories: Object.create(null),
      statusCodes: Object.create(null),
      daily: []
    };

    for (let offset = 0; offset < range; offset++) {
      const date = new Date(firstDate.getTime() + offset * DAY_MS);
      const day = utcDay(date);
      let daily;
      const internalArchive = path.join(internalDir, 'archive', `${day}.jsonl.gz`);
      const internalCurrent = path.join(internalDir, 'current', `${day}.jsonl`);
      const internalAggregate = path.join(internalDir, 'aggregates', `${day}.json`);
      const internalHasData = fs.existsSync(internalArchive)
        || fs.existsSync(internalCurrent)
        || fs.existsSync(internalAggregate);
      if (externalRoot && internalHasData) {
        const seenIds = new Set();
        daily = emptyDailySummary(day);
        for (const sourceRoot of [root, internalDir]) {
          mergeDailySummary(daily, await aggregateRootDay(sourceRoot, day, seenIds));
        }
      } else {
        const currentPath = path.join(root, 'current', `${day}.jsonl`);
        const archivePath = path.join(root, 'archive', `${day}.jsonl.gz`);
        const aggregatePath = path.join(root, 'aggregates', `${day}.json`);
        daily = emptyDailySummary(day);
        try {
          const aggregate = JSON.parse(await fsp.readFile(aggregatePath, 'utf8'));
          if (aggregate && aggregate.day === day && Number.isSafeInteger(aggregate.total)) {
            daily = Object.assign(daily, aggregate);
          } else {
            daily = await aggregateFile(archivePath, day);
          }
        } catch (error) {
          if (error.code === 'ENOENT' && fs.existsSync(archivePath)) {
            daily = await aggregateFile(archivePath, day);
          } else if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) {
            throw error;
          }
        }
        if (fs.existsSync(currentPath)) {
          mergeDailySummary(daily, await aggregateFile(currentPath, day));
        }
      }
      totals.total += daily.total;
      for (const key of ['events', 'outcomes', 'errorCategories', 'statusCodes']) {
        for (const [name, count] of Object.entries(daily[key] || {})) {
          totals[key][name] = (totals[key][name] || 0) + count;
        }
      }
      totals.daily.push({
        day,
        total: daily.total,
        events: daily.events,
        outcomes: daily.outcomes,
        errorCategories: daily.errorCategories,
        statusCodes: daily.statusCodes
      });
    }

    return {
      days: range,
      from: utcDay(firstDate),
      to: utcDay(currentDate),
      ...totals
    };
  }

  // 指定したUTC日（startDay）から dayCount 日分のイベントを読む。
  // 外部ストレージと内部スプールの両方を見て、IDで重複を除外する。
  async function readEventsBetweenDays(startDay, dayCount) {
    await queue;
    const roots = externalRoot
      ? [path.join(externalRoot, 'analytics'), internalDir]
      : [internalDir];
    const seenIds = new Set();
    const events = [];
    const startMs = Date.parse(`${startDay}T00:00:00.000Z`);
    if (!Number.isFinite(startMs)) return events;

    for (let offset = 0; offset < dayCount; offset++) {
      const day = utcDay(new Date(startMs + offset * DAY_MS));
      for (const root of roots) {
        for (const file of [
          path.join(root, 'archive', `${day}.jsonl.gz`),
          path.join(root, 'current', `${day}.jsonl`)
        ]) {
          if (!fs.existsSync(file)) continue;
          for await (const line of readJsonl(file)) {
            let record;
            try { record = JSON.parse(line); } catch (_) { continue; }
            if (!record || typeof record.event !== 'string' || !EVENT_FIELDS[record.event]
              || typeof record.ts !== 'string' || !Number.isFinite(Date.parse(record.ts))) continue;
            if (typeof record.id === 'string') {
              if (seenIds.has(record.id)) continue;
              seenIds.add(record.id);
            }
            events.push({
              id: typeof record.id === 'string' ? record.id.slice(0, 80) : '',
              ts: record.ts,
              event: record.event,
              ...sanitizeFields(record.event, record)
            });
          }
        }
      }
    }
    events.sort((left, right) => Date.parse(right.ts) - Date.parse(left.ts));
    return events;
  }

  async function listEvents(days = 30) {
    const range = Number(days);
    if (![7, 30, 90, 365].includes(range)) {
      const error = new Error('分析期間は7・30・90・365日のいずれかを指定してください');
      error.code = 'INVALID_ANALYTICS_RANGE';
      throw error;
    }
    const currentDate = now();
    const firstDate = new Date(Date.UTC(
      currentDate.getUTCFullYear(),
      currentDate.getUTCMonth(),
      currentDate.getUTCDate() - range + 1
    ));
    const from = utcDay(firstDate);
    const to = utcDay(currentDate);
    const events = await readEventsBetweenDays(from, range);
    return { from, to, events };
  }

  // 日付の指定（開始・終了の時刻を含む）に合わせてイベントを読む。
  // 端末のローカル日付とファイルのUTC日付はずれるため、前後1日を余分に読む。
  // 正確な期間での絞り込みは呼び出し側（ログ一覧API）が行う。
  async function listEventsRange(fromMs, toMs) {
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs > toMs) {
      const error = new Error('ログ期間が正しくありません');
      error.code = 'INVALID_LOG_RANGE';
      throw error;
    }
    const startMs = fromMs - DAY_MS;
    const endMs = toMs + DAY_MS;
    const dayCount = Math.ceil((endMs - startMs) / DAY_MS) + 2;
    if (dayCount > 400) {
      const error = new Error('ログ期間は365日以内で指定してください');
      error.code = 'INVALID_LOG_RANGE';
      throw error;
    }
    const startDay = utcDay(new Date(startMs));
    const events = await readEventsBetweenDays(startDay, dayCount);
    return {
      from: utcDay(new Date(fromMs)),
      to: utcDay(new Date(toMs)),
      events
    };
  }

  async function archiveClosedDays(root, currentDay) {
    const currentDir = path.join(root, 'current');
    const files = await listFiles(currentDir, /^\d{4}-\d{2}-\d{2}\.jsonl$/);
    for (const source of files) {
      const name = path.basename(source);
      const day = name.slice(0, 10);
      if (!isSafeDay(day) || day >= currentDay) continue;
      const archive = path.join(root, 'archive', `${day}.jsonl.gz`);
      if (!fs.existsSync(archive)) {
        const temp = `${archive}.${process.pid}.tmp`;
        try {
          await pipeline(fs.createReadStream(source), zlib.createGzip({ level: zlib.constants.Z_BEST_COMPRESSION }), fs.createWriteStream(temp, { flags: 'wx' }));
          await fsp.rename(temp, archive);
        } catch (error) {
          try {
            await fsp.rm(temp, { force: true });
          } catch (cleanupError) {
            if (cleanupError.code !== 'ENOENT') {
              console.warn(`[analytics] アーカイブ一時ファイルを削除できません (${path.basename(temp)}): ${cleanupError.message}`);
            }
          }
          throw error;
        }
      } else {
        await mergeJsonlFiles(source, archive);
      }
      const aggregate = await aggregateFile(archive, day);
      await writeAggregate(root, day, aggregate);
      await fsp.unlink(source);
    }
  }

  async function migrateSpool() {
    if (!externalRoot) return;
    const destinationRoot = path.join(externalRoot, 'analytics');
    await ensureLayout(destinationRoot);
    await ensureLayout(internalDir);
    for (const dirName of ['current', 'archive', 'aggregates']) {
      const fromDir = path.join(internalDir, dirName);
      const toDir = path.join(destinationRoot, dirName);
      let entries;
      try { entries = await fsp.readdir(fromDir, { withFileTypes: true }); } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      for (const entry of entries) {
        if (!entry.isFile() || !/^\d{4}-\d{2}-\d{2}\.jsonl(?:\.gz)?$|^\d{4}-\d{2}-\d{2}\.json$/.test(entry.name)) continue;
        const source = path.join(fromDir, entry.name);
        const destination = path.join(toDir, entry.name);
        const day = entry.name.slice(0, 10);
        if (dirName === 'aggregates' && fs.existsSync(path.join(toDir.replace(`${path.sep}aggregates`, `${path.sep}archive`), `${day}.jsonl.gz`))) {
          try {
            const [sourceAggregate, destinationAggregate] = await Promise.all([
              fsp.readFile(source, 'utf8').then(JSON.parse),
              fsp.readFile(destination, 'utf8').then(JSON.parse)
            ]);
            if (isAggregateSubset(sourceAggregate, destinationAggregate)) await fsp.unlink(source);
          } catch (error) {
            if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
          }
          continue;
        }
        try {
          await fsp.copyFile(source, destination, fs.constants.COPYFILE_EXCL);
          const [sourceStat, destinationStat] = await Promise.all([fsp.stat(source), fsp.stat(destination)]);
          if (sourceStat.size === destinationStat.size && await sameFileContents(source, destination)) await fsp.unlink(source);
          else await fsp.rm(destination, { force: true });
        } catch (error) {
          if (error.code === 'EEXIST') {
            if (dirName !== 'aggregates' && /\.(?:jsonl|jsonl\.gz)$/.test(entry.name)) {
              await mergeJsonlFiles(source, destination);
              await fsp.unlink(source);
              continue;
            }
            const [sourceStat, destinationStat] = await Promise.all([fsp.stat(source), fsp.stat(destination)]);
            if (sourceStat.size === destinationStat.size && await sameFileContents(source, destination)) await fsp.unlink(source);
          } else {
            throw error;
          }
        }
      }
      const archiveDir = path.join(destinationRoot, 'archive');
      const archivedFiles = await listFiles(archiveDir, /^\d{4}-\d{2}-\d{2}\.jsonl\.gz$/);
      for (const archive of archivedFiles) {
        const day = path.basename(archive).slice(0, 10);
        await writeAggregate(destinationRoot, day, await aggregateFile(archive, day));
      }
    }
  }

  async function pruneExpired(root, currentDate) {
    const effectiveRetentionDays = root === internalDir ? SPOOL_RETENTION_DAYS : retentionDays;
    const cutoff = currentDate.getTime() - effectiveRetentionDays * DAY_MS;
    const files = await listFiles(path.join(root, 'archive'), /^\d{4}-\d{2}-\d{2}\.jsonl\.gz$/);
    for (const file of files) {
      const day = path.basename(file).slice(0, 10);
      if (!isSafeDay(day) || Date.parse(`${day}T00:00:00.000Z`) >= cutoff) continue;
      await fsp.unlink(file);
      await fsp.rm(path.join(root, 'aggregates', `${day}.json`), { force: true });
    }
    if (root === internalDir) {
      const currentFiles = await listFiles(path.join(root, 'current'), /^\d{4}-\d{2}-\d{2}\.jsonl$/);
      for (const file of currentFiles) {
        const day = path.basename(file).slice(0, 10);
        if (isSafeDay(day) && Date.parse(`${day}T00:00:00.000Z`) < cutoff) await fsp.unlink(file);
      }
    }
  }

  async function pruneOldest(root, requiredFreeBytes) {
    const archiveDir = path.join(root, 'archive');
    const files = await listFiles(archiveDir, /^\d{4}-\d{2}-\d{2}\.jsonl\.gz$/);
    files.sort((a, b) => a.localeCompare(b));
    for (const file of files) {
      await fsp.unlink(file);
      const day = path.basename(file).slice(0, 10);
      await fsp.rm(path.join(root, 'aggregates', `${day}.json`), { force: true });
      const capacity = await readFilesystem(root);
      if (!capacity || capacity.freeBytes >= requiredFreeBytes) return;
    }
  }

  async function enforceQuota(root, currentDay) {
    const capacity = await readFilesystem(root);
    if (!capacity) return { level: 'unavailable', capacity: null, quotaBytes: null };
    const quotaBytes = Math.floor(capacity.totalBytes * maxStorageFraction);
    if (capacity.freeBytes / capacity.totalBytes <= STOP_FREE_FRACTION) {
      return { level: 'paused', capacity, quotaBytes };
    }
    if (capacity.freeBytes / capacity.totalBytes <= PRUNE_FREE_FRACTION) {
      await pruneOldest(root, Math.ceil(capacity.totalBytes * WARNING_FREE_FRACTION));
    }

    let usedBytes = await directoryBytes(root);
    if (usedBytes > quotaBytes) {
      const archiveDir = path.join(root, 'archive');
      const archives = await listFiles(archiveDir, /^\d{4}-\d{2}-\d{2}\.jsonl\.gz$/);
      archives.sort((a, b) => a.localeCompare(b));
      for (const file of archives) {
        await fsp.unlink(file);
        const day = path.basename(file).slice(0, 10);
        await fsp.rm(path.join(root, 'aggregates', `${day}.json`), { force: true });
        usedBytes = await directoryBytes(root);
        if (usedBytes <= quotaBytes) break;
      }
      if (usedBytes > quotaBytes) {
        const currents = (await listFiles(path.join(root, 'current'), /^\d{4}-\d{2}-\d{2}\.jsonl$/))
          .filter(file => path.basename(file).slice(0, 10) !== currentDay)
          .sort((a, b) => a.localeCompare(b));
        for (const file of currents) {
          await fsp.unlink(file);
          usedBytes = await directoryBytes(root);
          if (usedBytes <= quotaBytes) break;
        }
      }
    }
    const ratio = capacity.freeBytes / capacity.totalBytes;
    return {
      level: ratio <= PRUNE_FREE_FRACTION ? 'critical' : ratio <= WARNING_FREE_FRACTION ? 'warning' : 'normal',
      capacity,
      quotaBytes
    };
  }

  async function makeQuotaRoom(root, incomingBytes, quotaBytes) {
    let usedBytes = await directoryBytes(root);
    if (usedBytes + incomingBytes <= quotaBytes) return true;
    const archives = await listFiles(path.join(root, 'archive'), /^\d{4}-\d{2}-\d{2}\.jsonl\.gz$/);
    archives.sort((a, b) => a.localeCompare(b));
    for (const archive of archives) {
      await fsp.unlink(archive);
      const day = path.basename(archive).slice(0, 10);
      await fsp.rm(path.join(root, 'aggregates', `${day}.json`), { force: true });
      usedBytes = await directoryBytes(root);
      if (usedBytes + incomingBytes <= quotaBytes) return true;
    }
    return false;
  }

  async function writeToRoot(root, record, currentDay, isExternal) {
    await ensureLayout(root);
    let quotaBytes = null;
    if (isExternal) {
      const state = await enforceQuota(root, currentDay);
      if (state.level === 'paused' || state.level === 'unavailable') {
        if (state.level === 'unavailable') reportError('ANALYTICS_CAPACITY_UNAVAILABLE');
        return false;
      }
      quotaBytes = state.quotaBytes;
    }
    await archiveClosedDays(root, currentDay);
    await pruneExpired(root, now());

    if (isExternal) {
      if (quotaBytes !== null) {
        const eventBytes = Buffer.byteLength(`${JSON.stringify(record)}\n`);
        if (!await makeQuotaRoom(root, eventBytes, quotaBytes)) return false;
      }
    }

    const currentPath = path.join(root, 'current', `${currentDay}.jsonl`);
    const bytes = Buffer.byteLength(`${JSON.stringify(record)}\n`);
    if (!isExternal) {
      const used = await directoryBytes(root);
      if (used + bytes > maxLocalSpoolBytes) return false;
      const cutoff = now().getTime() - SPOOL_RETENTION_DAYS * DAY_MS;
      const files = await listFiles(path.join(root, 'current'), /^\d{4}-\d{2}-\d{2}\.jsonl$/);
      for (const file of files) {
        const day = path.basename(file).slice(0, 10);
        if (isSafeDay(day) && Date.parse(`${day}T00:00:00.000Z`) < cutoff) await fsp.unlink(file);
      }
    }
    await fsp.appendFile(currentPath, `${JSON.stringify(record)}\n`, { flag: 'a' });
    if (isExternal) await enforceQuota(root, currentDay);
    return true;
  }

  async function writeEvent(eventName, fields) {
    const clean = sanitizeFields(eventName, fields);
    if (!clean) return false;
    const date = now();
    const day = utcDay(date);
    const record = { id: crypto.randomUUID(), ts: date.toISOString(), event: eventName, ...clean };
    await ensureLayout(internalDir);
    if (externalRoot) {
      try {
        const externalDir = path.join(externalRoot, 'analytics');
        const written = await writeToRoot(externalDir, record, day, true);
        if (written) {
          lastErrorCode = '';
          return true;
        }
        const capacity = await readFilesystem(externalDir).catch(() => null);
        if (!capacity) reportError('ANALYTICS_CAPACITY_UNAVAILABLE');
        else if (capacity.freeBytes / capacity.totalBytes <= STOP_FREE_FRACTION) reportError('ANALYTICS_CAPACITY_PAUSED');
        else reportError('ANALYTICS_QUOTA_REACHED');
      } catch (error) {
        reportError(error && error.code ? String(error.code) : 'ANALYTICS_EXTERNAL_WRITE_FAILED');
      }
    }
    const writtenLocally = await writeToRoot(internalDir, record, day, false);
    if (!writtenLocally) {
      droppedEvents++;
      reportError('ANALYTICS_SPOOL_FULL');
    }
    return writtenLocally;
  }

  return {
    record(eventName, fields = {}) {
      return enqueue(() => writeEvent(eventName, fields)).catch(error => {
        droppedEvents++;
        reportError(error && error.code ? String(error.code) : 'ANALYTICS_IO_ERROR');
        return false;
      });
    },
    setExternalRoot(root) {
      return enqueue(async () => {
        if (localOnly && typeof root === 'string' && root) {
          reportError('ANALYTICS_EXTERNAL_DISABLED');
          return false;
        }
        externalRoot = typeof root === 'string' && root ? path.resolve(root) : null;
        if (!externalRoot) return;
        const externalDir = path.join(externalRoot, 'analytics');
        await ensureLayout(externalDir);
        const state = await enforceQuota(externalDir, utcDay(now()));
        if (state.level === 'unavailable') {
          reportError('ANALYTICS_CAPACITY_UNAVAILABLE');
          return;
        }
        if (state.level === 'paused') {
          reportError('ANALYTICS_CAPACITY_PAUSED');
          return;
        }
        const incomingBytes = await directoryBytes(internalDir);
        if (state.quotaBytes !== null && !await makeQuotaRoom(externalDir, incomingBytes, state.quotaBytes)) {
          reportError('ANALYTICS_QUOTA_REACHED');
          return;
        }
        await migrateSpool();
        await archiveClosedDays(externalDir, utcDay(now()));
        lastErrorCode = '';
      }).catch(error => {
        reportError(error && error.code ? String(error.code) : 'ANALYTICS_EXTERNAL_SETUP_FAILED');
        return false;
      });
    },
    async status() {
      await queue;
      const root = externalRoot ? path.join(externalRoot, 'analytics') : internalDir;
      const [capacity, usedBytes, spoolBytes] = await Promise.all([
        readFilesystem(root).catch(() => null),
        directoryBytes(root).catch(() => null),
        directoryBytes(internalDir).catch(() => null)
      ]);
      const fraction = capacity ? capacity.freeBytes / capacity.totalBytes : null;
      const level = localOnly
        ? 'local_only'
        : externalRoot
        ? (fraction === null ? 'unknown'
          : fraction <= STOP_FREE_FRACTION ? 'paused'
            : fraction <= PRUNE_FREE_FRACTION ? 'critical'
              : fraction <= WARNING_FREE_FRACTION ? 'warning' : 'normal')
        : 'internal_spool';
      return {
        localOnly,
        usingExternal: !!externalRoot,
        freeBytes: capacity ? capacity.freeBytes : null,
        totalBytes: capacity ? capacity.totalBytes : null,
        usedBytes,
        quotaBytes: capacity ? Math.floor(capacity.totalBytes * maxStorageFraction) : null,
        localSpoolBytes: spoolBytes,
        localSpoolLimitBytes: maxLocalSpoolBytes,
        pendingSpool: !!externalRoot && spoolBytes > 0,
        retentionDays: localOnly ? SPOOL_RETENTION_DAYS : retentionDays,
        capacityLevel: level,
        lastErrorCode,
        droppedEvents
      };
    },
    summarize,
    listEvents,
    listEventsRange,
    async flush() {
      await queue;
    }
  };
}

module.exports = {
  createAnalyticsLog,
  DEFAULT_RETENTION_DAYS,
  DEFAULT_LOCAL_SPOOL_BYTES,
  LOCAL_RETENTION_DAYS: SPOOL_RETENTION_DAYS
};
