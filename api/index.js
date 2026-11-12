const app = require('../speed-print/backend/src/server');

module.exports = (req, res) => {
  const parsed = new URL(req.url, 'http://localhost');
  const rewrittenPath = parsed.searchParams.get('__path');
  if (rewrittenPath !== null) {
    parsed.searchParams.delete('__path');
    const qs = parsed.searchParams.toString();
    req.url = `/api/${rewrittenPath}${qs ? `?${qs}` : ''}`;
  }
  return app(req, res);
};

