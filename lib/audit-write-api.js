'use strict';

async function handleAuditWriteRequest({ body, writeAuditLog, onError = () => {} }) {
  let payload;
  try {
    payload = JSON.parse(body);
  } catch (_) {
    return { status: 400, body: { ok: false, error: 'リクエスト形式が不正です' } };
  }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { status: 400, body: { ok: false, error: 'リクエスト形式が不正です' } };
  }

  try {
    const { action, detail, target } = payload;
    await writeAuditLog(action, detail, target);
    return { status: 200, body: { ok: true }, audit: { action, detail } };
  } catch (error) {
    // Logging failures must not replace the API's safe persistence-error response.
    try { onError(error); } catch (_) { }
    return {
      status: 500,
      body: { ok: false, error: '監査ログの書き込みに失敗しました' }
    };
  }
}

module.exports = { handleAuditWriteRequest };
