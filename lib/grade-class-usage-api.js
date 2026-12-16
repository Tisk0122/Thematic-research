'use strict';

const fsp = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const { buildGradeClassUsageCsv } = require('./lending-analytics');

const ALLOWED_RANGES = new Set([30, 90, 365]);

function getDateRange(days, now = new Date()) {
  if (!ALLOWED_RANGES.has(days) || Number.isNaN(now.getTime())) return null;
  const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const from = new Date(end - (days - 1) * 86400000).toISOString().slice(0, 10);
  const to = new Date(end).toISOString().slice(0, 10);
  return { days, from, to };
}

function getUsageDateRange(url, now = new Date()) {
  const values = url.searchParams.getAll('days');
  if (values.length > 1) return null;
  const rawDays = values.length === 0 ? '365' : values[0];
  if (!/^(30|90|365)$/.test(rawDays)) return null;
  return getDateRange(Number(rawDays), now);
}

async function writeGradeClassUsageCsv({ externalRoot, filename, content }) {
  if (!/^usage-by-grade-class-(30|90|365)d\.csv$/.test(filename)) {
    throw new Error('学年・学級別利用状況のファイル名が正しくありません');
  }
  const usageDir = path.join(externalRoot, 'usage-statistics');
  await fsp.mkdir(usageDir, { recursive: true });
  const directoryInfo = await fsp.lstat(usageDir);
  if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) {
    throw new Error('外部ストレージの利用統計保存先が正しくありません');
  }

  const targetPath = path.join(usageDir, filename);
  try {
    const targetInfo = await fsp.lstat(targetPath);
    if (!targetInfo.isFile() || targetInfo.isSymbolicLink()) {
      throw new Error('利用状況CSVの保存先が正しくありません');
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const temporaryPath = path.join(usageDir, `.${filename}.${crypto.randomUUID()}.tmp`);
  try {
    await fsp.writeFile(temporaryPath, content, { encoding: 'utf8', flag: 'wx' });
    await fsp.rename(temporaryPath, targetPath);
  } catch (error) {
    try {
      await fsp.unlink(temporaryPath);
    } catch (cleanupError) {
      if (cleanupError.code !== 'ENOENT') {
        console.error('一時利用状況CSVの削除に失敗しました:', cleanupError);
      }
    }
    throw error;
  }
  return `usage-statistics/${filename}`;
}

async function writeGradeClassUsageSnapshots({
  externalRoot,
  lendingAnalytics,
  writeCsv = writeGradeClassUsageCsv,
  now = new Date()
}) {
  if (!externalRoot) throw new Error('USB/SDが利用できません');
  if (!lendingAnalytics || typeof lendingAnalytics.summarizeByGradeClass !== 'function') {
    throw new Error('学年・学級別利用状況の集計機能が利用できません');
  }
  const results = [];
  for (const days of [30, 90, 365]) {
    const range = getDateRange(days, now);
    if (!range) throw new Error('学年・学級別利用状況の日付範囲が正しくありません');
    const rows = await lendingAnalytics.summarizeByGradeClass(range.from, range.to);
    if (!Array.isArray(rows)) throw new Error('学年・学級別利用状況の集計結果が正しくありません');
    const filename = `usage-by-grade-class-${days}d.csv`;
    const filePath = await writeCsv({
      externalRoot,
      filename,
      content: buildGradeClassUsageCsv(rows, range)
    });
    results.push({ ...range, rowCount: rows.length, filePath });
  }
  return results;
}

async function handleGradeClassUsageRequest({
  req,
  method,
  url,
  verifySession,
  lendingAnalytics,
  onError = error => console.error('学年・学級別利用状況の処理に失敗しました:', error),
  now
}) {
  if (!verifySession(req)) {
    return { status: 403, body: { ok: false, error: '認証されていません' } };
  }
  if (method !== 'GET') {
    return { status: 405, body: { ok: false, error: 'この操作は許可されていません' } };
  }

  const range = getUsageDateRange(url, now);
  if (!range) {
    return {
      status: 400,
      body: { ok: false, code: 'INVALID_USAGE_RANGE', error: '集計期間を選び直してください。' }
    };
  }
  try {
    const rows = await lendingAnalytics.summarizeByGradeClass(range.from, range.to);
    if (!Array.isArray(rows)) throw new Error('学年・学級別利用状況の集計結果が正しくありません');

    return { status: 200, body: { ok: true, ...range, rows } };
  } catch (error) {
    try {
      onError(error);
    } catch (loggingError) {
      console.error('学年・学級別利用状況のエラー記録に失敗しました:', loggingError);
    }
    return {
      status: 500,
      body: { ok: false, code: 'USAGE_ANALYTICS_FAILED', error: '利用状況を処理できませんでした。時間をおいて再度お試しください。' }
    };
  }
}

module.exports = {
  getUsageDateRange,
  handleGradeClassUsageRequest,
  writeGradeClassUsageCsv,
  writeGradeClassUsageSnapshots
};
