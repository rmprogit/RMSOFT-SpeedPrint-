const app = require('../speed-print/backend/src/server');

function sendJsonError(res, status, error, message) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify({ error, message }));
}

function isSafeRewrittenPath(val) {
  if (typeof val !== 'string') return false;
  if (val.startsWith('/')) return false;
  if (val.includes('..') || val.includes('\\') || val.includes('?') || val.includes('#')) return false;
  if (/[\x00-\x1f\x7f]/.test(val)) return false;
  return true;
}

module.exports = (req, res) => {
  let parsed;
  try {
    parsed = new URL(req.url, 'http://localhost');
  } catch {
    return sendJsonError(res, 400, 'INVALID_URL', 'Malformed request URL.');
  }

  const rewrittenPath = parsed.searchParams.get('__path');
  if (rewrittenPath !== null) {
    if (!isSafeRewrittenPath(rewrittenPath)) {
      return sendJsonError(res, 400, 'INVALID_PATH', 'Invalid API path.');
    }
    parsed.searchParams.delete('__path');
    const qs = parsed.searchParams.toString();
    req.url = `/api/${rewrittenPath}${qs ? `?${qs}` : ''}`;
  } else if (parsed.pathname === '/api/index.js' || parsed.pathname === '/api/index') {
    return sendJsonError(res, 404, 'NOT_FOUND', 'Direct function invocation is not allowed.');
  }
  return app(req, res);
};

