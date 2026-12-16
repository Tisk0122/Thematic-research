'use strict';

const CACHE_TTL_MS = 60 * 1000;

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function localDay(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function createBoardAnalyticsApi({ lendingAnalytics, now = () => new Date(), cacheTtlMs = CACHE_TTL_MS, onError = () => {} }) {
  let cached = null;
  let cachedAt = 0;
  let inFlight = null;

  async function getSummary() {
    const currentTime = now().getTime();
    if (cached && currentTime - cachedAt < cacheTtlMs) return cached;
    if (inFlight) return inFlight;

    inFlight = (async () => {
      try {
        const generatedAt = now();
        const endDate = new Date(
          generatedAt.getFullYear(),
          generatedAt.getMonth(),
          generatedAt.getDate()
        );
        const startDate = new Date(endDate);
        startDate.setDate(startDate.getDate() - 6);
        const from = localDay(startDate);
        const to = localDay(endDate);
        const lending = await lendingAnalytics.summarize(from, to);
        if (!lending || !Array.isArray(lending.monthly)) {
          throw new Error('ボード用貸出分析の集計データが正しくありません');
        }
        const totals = lending.monthly.reduce((result, month) => ({
          loans: result.loans + count(month && month.loans),
          returnedLoans: result.returnedLoans + count(month && month.returnedLoans),
          overdueReturns: result.overdueReturns + count(month && month.overdueReturns)
        }), { loans: 0, returnedLoans: 0, overdueReturns: 0 });
        const response = {
          ok: true,
          from,
          to,
          generatedAt: generatedAt.toISOString(),
          lendingSummary: {
            loans: totals.loans,
            returnedLoans: totals.returnedLoans,
            overdueReturns: totals.overdueReturns,
            overdueRate: totals.returnedLoans > 0
              ? Math.round((totals.overdueReturns / totals.returnedLoans) * 1000) / 10
              : null
          }
        };
        cached = response;
        cachedAt = now().getTime();
        return response;
      } catch (error) {
        try { onError(error); } catch (_) { /* Reporting must not alter the public API response. */ }
        throw error;
      } finally {
        inFlight = null;
      }
    })();

    return inFlight;
  }

  return {
    async handleRequest() {
      try {
        return { status: 200, body: await getSummary() };
      } catch (_) {
        return {
          status: 500,
          body: {
            ok: false,
            code: 'BOARD_ANALYTICS_READ_FAILED',
            error: '貸出実績を読み込めませんでした'
          }
        };
      }
    }
  };
}

module.exports = { createBoardAnalyticsApi };
