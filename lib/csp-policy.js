'use strict';

const UI_PATHS = new Set(['/', '/index.html', '/board.html', '/admin.html']);
const KIOSK_PATHS = new Set(['/', '/index.html']);

function buildCspPolicy(port, pathname) {
  const scriptSource = KIOSK_PATHS.has(pathname)
    ? "script-src 'self' 'unsafe-eval'"
    : "script-src 'self'";
  return [
    "default-src 'self'",
    scriptSource,
    "script-src-attr 'none'",
    "style-src 'self' 'unsafe-inline'",
    "style-src-elem 'self'",
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "font-src 'self'",
    `connect-src 'self' http://localhost:${port} http://127.0.0.1:${port}`,
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    'report-uri /api/csp-report'
  ].join('; ');
}

function setContentSecurityPolicy(res, pathname, port, reportOnly = false) {
  if (!UI_PATHS.has(pathname)) return false;

  const header = reportOnly
    ? 'Content-Security-Policy-Report-Only'
    : 'Content-Security-Policy';
  res.setHeader(header, buildCspPolicy(port, pathname));
  return true;
}

module.exports = { setContentSecurityPolicy };
