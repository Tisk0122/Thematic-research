'use strict';

const ALLOWED_RANGES = new Set([7, 30, 90, 365]);
const ALLOWED_SOURCES = new Set(['all', 'analytics', 'server']);
const ALLOWED_LEVELS = new Set(['all', 'error', 'warn', 'info']);
const PAGE_SIZE = 50;
const MAX_QUERY_LENGTH = 120;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_CUSTOM_RANGE_DAYS = 365;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function isWithinRange(timestamp, fromMs, toMs) {
  const parsed = Date.parse(timestamp || '');
  return Number.isFinite(parsed) && parsed >= fromMs && parsed <= toMs;
}

// 明示的なレベル（ERROR/WARN）を優先し、レベルがない分析イベントなどは
// 内容からエラー相当かを判定する。'info' はエラー・警告以外すべて。
function classifyLevel(log) {
  const raw = String(log.level || '').trim();
  if (raw === 'ERROR' || raw === 'エラー') return 'error';
  if (raw === 'WARN' || raw === '警告') return 'warn';
  if (log.event === 'api_error' || (log.event === 'local_action' && log.outcome === 'failure')) {
    return 'error';
  }
  const text = [log.message, log.detail, log.action].filter(Boolean).join(' ');
  return /エラー|失敗|error|failed/i.test(text) ? 'error' : 'info';
}

function matchesQuery(log, query) {
  if (!query) return true;
  return [
    log.source, log.level, log.event, log.action, log.outcome,
    log.message, log.detail, log.target, log.category, log.component
  ].some(value => typeof value === 'string' && value.toLocaleLowerCase('ja-JP').includes(query));
}

function parseDateOnly(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return null;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(year, month - 1, day, 0, 0, 0, 0);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day
    ? date
    : null;
}

function parseTime(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  return TIME_RE.test(value) ? value : null;
}

function formatLocalDate(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function localDateTimeMs(dateString, timeString, endOfMinute) {
  const date = parseDateOnly(dateString);
  if (!date) return null;
  const [hour, minute] = timeString.split(':').map(Number);
  return new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
    hour,
    minute,
    endOfMinute ? 59 : 0,
    endOfMinute ? 999 : 0
  ).getTime();
}

function buildRange(url, now) {
  const rawFrom = url.searchParams.get('from');
  const rawTo = url.searchParams.get('to');
  const custom = rawFrom !== null || rawTo !== null;

  if (custom) {
    if (url.searchParams.get('days') !== null) {
      return { error: '期間の指定が重複しています' };
    }
    if (url.searchParams.getAll('from').length > 1 || url.searchParams.getAll('to').length > 1
      || url.searchParams.getAll('fromTime').length > 1
      || url.searchParams.getAll('toTime').length > 1) {
      return { error: '期間の指定が正しくありません' };
    }
    if (!rawFrom || !rawTo) {
      return { error: '開始日と終了日の両方を指定してください' };
    }
    const fromTime = parseTime(url.searchParams.get('fromTime'), '00:00');
    const toTime = parseTime(url.searchParams.get('toTime'), '23:59');
    if (fromTime === null || toTime === null) {
      return { error: '時刻は HH:MM 形式で指定してください' };
    }
    const fromMs = localDateTimeMs(rawFrom, fromTime, false);
    const toMs = localDateTimeMs(rawTo, toTime, true);
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) {
      return { error: '日付は YYYY-MM-DD 形式の実在する日付で指定してください' };
    }
    if (fromMs > toMs) {
      return { error: '開始日時は終了日時より前にしてください' };
    }
    if (toMs - fromMs > MAX_CUSTOM_RANGE_DAYS * DAY_MS) {
      return { error: `期間は${MAX_CUSTOM_RANGE_DAYS}日以内で指定してください` };
    }
    const days = Math.max(1, Math.ceil((toMs - fromMs) / DAY_MS));
    return {
      fromMs,
      toMs,
      from: rawFrom,
      to: rawTo,
      fromTime,
      toTime,
      days
    };
  }

  const values = url.searchParams.getAll('days');
  const rawDays = values.length === 0 ? '30' : values[0];
  const days = Number(rawDays);
  if (values.length > 1 || !/^(7|30|90|365)$/.test(rawDays) || !ALLOWED_RANGES.has(days)) {
    return { error: 'ログ期間は7・30・90・365日のいずれかを指定してください', code: 'INVALID_ANALYTICS_RANGE' };
  }
  const current = now();
  const first = new Date(current.getFullYear(), current.getMonth(), current.getDate() - days + 1);
  const today = new Date(current.getFullYear(), current.getMonth(), current.getDate());
  return {
    fromMs: first.getTime(),
    toMs: today.getTime() + DAY_MS - 1,
    from: formatLocalDate(first),
    to: formatLocalDate(today),
    fromTime: '00:00',
    toTime: '23:59',
    days
  };
}

async function handleAnalyticsLogListRequest({
  req,
  url,
  verifySession,
  analyticsLog,
  readSystemLogs,
  now = () => new Date(),
  onError = () => {}
}) {
  if (!verifySession(req)) {
    return { status: 403, body: { ok: false, error: '認証されていません' } };
  }

  const range = buildRange(url, now);
  if (range.error) {
    return {
      status: 400,
      body: {
        ok: false,
        code: range.code || 'INVALID_LOG_FILTER',
        error: range.error
      }
    };
  }

  const source = url.searchParams.get('source') || 'all';
  const level = url.searchParams.get('level') || 'all';
  const rawPage = url.searchParams.get('page') || '1';
  const page = Number(rawPage);
  const query = (url.searchParams.get('q') || '').trim().slice(0, MAX_QUERY_LENGTH).toLocaleLowerCase('ja-JP');
  if (url.searchParams.getAll('source').length > 1 || url.searchParams.getAll('level').length > 1
    || url.searchParams.getAll('page').length > 1 || url.searchParams.getAll('q').length > 1
    || !ALLOWED_SOURCES.has(source) || !ALLOWED_LEVELS.has(level)
    || !/^\d{1,7}$/.test(rawPage) || !Number.isSafeInteger(page) || page < 1) {
    return { status: 400, body: { ok: false, code: 'INVALID_LOG_FILTER', error: 'ログの絞り込み条件が正しくありません' } };
  }

  try {
    const analyticsPromise = typeof analyticsLog.listEventsRange === 'function'
      ? analyticsLog.listEventsRange(range.fromMs, range.toMs)
      : analyticsLog.listEvents(range.days);
    const [analyticsResult, serverLogs] = await Promise.all([
      analyticsPromise,
      readSystemLogs(range.from, range.to)
    ]);
    const logs = [];

    if (source === 'all' || source === 'analytics') {
      for (const event of analyticsResult.events) {
        if (!isWithinRange(event.ts, range.fromMs, range.toMs)) continue;
        logs.push({ ...event, timestamp: event.ts, source: 'analytics' });
      }
    }
    if (source === 'all' || source === 'server') {
      for (const entry of serverLogs) {
        const timestamp = entry && (entry.ts || entry.timestamp);
        if (isWithinRange(timestamp, range.fromMs, range.toMs)) {
          logs.push({ ...entry, timestamp, source: 'server' });
        }
      }
    }
    const filtered = logs.filter(log => (level === 'all' || classifyLevel(log) === level)
      && matchesQuery(log, query))
      .sort((left, right) => Date.parse(right.timestamp) - Date.parse(left.timestamp));
    const total = filtered.length;
    const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const currentPage = Math.min(page, pageCount);
    const start = (currentPage - 1) * PAGE_SIZE;
    return {
      status: 200,
      body: {
        ok: true,
        range: {
          from: range.from,
          to: range.to,
          fromTime: range.fromTime,
          toTime: range.toTime,
          days: range.days
        },
        filters: { source, level },
        pagination: { page: currentPage, pageSize: PAGE_SIZE, total, pageCount },
        logs: filtered.slice(start, start + PAGE_SIZE)
      }
    };
  } catch (error) {
    try { onError(error); } catch (_) { /* Reporting must not alter the public API response. */ }
    return {
      status: 500,
      body: { ok: false, code: 'ANALYTICS_LOGS_READ_FAILED', error: 'ログ一覧を読み込めませんでした。時間をおいて再度お試しください。' }
    };
  }
}

module.exports = { handleAnalyticsLogListRequest, PAGE_SIZE };
