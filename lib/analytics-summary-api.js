'use strict';

const ALLOWED_RANGES = new Set([7, 30]);

async function handleAnalyticsSummaryRequest({ req, url, verifySession, analyticsLog, onError = () => {} }) {
  if (!verifySession(req)) {
    return { status: 403, body: { ok: false, error: '認証されていません' } };
  }

  const values = url.searchParams.getAll('days');
  const rawDays = values.length === 0 ? '30' : values[0];
  const days = Number(rawDays);
  if (values.length > 1 || !/^(7|30)$/.test(rawDays) || !ALLOWED_RANGES.has(days)) {
    return {
      status: 400,
      body: {
        ok: false,
        code: 'INVALID_ANALYTICS_RANGE',
        error: '分析期間は7日または30日のいずれかを指定してください'
      }
    };
  }

  try {
    const [summary, analyticsStatus] = await Promise.all([
      analyticsLog.summarize(days),
      analyticsLog.status()
    ]);
    return {
      status: 200,
      body: {
        ok: true,
        summary,
        loggingStatus: {
          localOnly: analyticsStatus.localOnly === true,
          droppedEvents: analyticsStatus.droppedEvents,
          lastErrorCode: analyticsStatus.lastErrorCode,
          pendingSpool: analyticsStatus.pendingSpool,
          localSpoolBytes: analyticsStatus.localSpoolBytes,
          retentionDays: analyticsStatus.retentionDays
        }
      }
    };
  } catch (error) {
    try { onError(error); } catch (_) { /* Logging must not alter the API response. */ }
    return {
      status: 500,
      body: {
        ok: false,
        code: 'ANALYTICS_READ_FAILED',
        error: '分析データを読み込めませんでした。時間をおいて再度お試しください。'
      }
    };
  }
}

module.exports = { handleAnalyticsSummaryRequest };
