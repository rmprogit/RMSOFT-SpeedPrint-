const http = require('http');
const crypto = require('crypto');
const logger = require('./logger');

function timingSafeTokenEquals(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !provided || !expected) {
    return false;
  }
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function isAllowedHostHeader(hostHeader, boundPort) {
  if (typeof hostHeader !== 'string' || !hostHeader) return false;
  const normalized = hostHeader.trim().toLowerCase();
  return normalized === `127.0.0.1:${boundPort}` || normalized === `localhost:${boundPort}`;
}

function extractControlToken(req) {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  const custom = req.headers['x-agent-control-token'];
  if (typeof custom === 'string' && custom.trim()) {
    return custom.trim();
  }
  return '';
}

function createHealthRequestHandler({
  port,
  getBoundPort = () => port,
  controlToken,
  getStatus,
  onPause,
  onResume,
}) {
  const effectiveToken =
    typeof controlToken === 'string' && controlToken.trim()
      ? controlToken.trim()
      : crypto.randomBytes(24).toString('hex');

  const handler = (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    const boundPort = getBoundPort() || port;
    if (!isAllowedHostHeader(req.headers.host, boundPort)) {
      res.writeHead(403);
      res.end(JSON.stringify({ error: 'Forbidden: invalid Host header' }));
      return;
    }

    if (req.headers.origin && String(req.headers.origin).trim() !== '') {
      res.writeHead(403);
      res.end(JSON.stringify({ error: 'Forbidden: cross-origin requests are not allowed' }));
      return;
    }

    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200);
      res.end(JSON.stringify(getStatus()));
      return;
    }

    if (req.method === 'POST' && (req.url === '/pause' || req.url === '/resume')) {
      const providedToken = extractControlToken(req);
      if (!timingSafeTokenEquals(providedToken, effectiveToken)) {
        res.writeHead(401);
        res.end(JSON.stringify({ error: 'Unauthorized: valid control token required' }));
        return;
      }

      if (req.url === '/pause') {
        onPause();
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, paused: true }));
        return;
      }

      onResume();
      res.writeHead(200);
      res.end(JSON.stringify({ ok: true, paused: false }));
      return;
    }

    res.writeHead(404);
    res.end(JSON.stringify({ error: 'Not found' }));
  };

  handler.controlToken = effectiveToken;
  return handler;
}

function startHealthServer({ port, controlToken, getStatus, onPause, onResume }) {
  let server = null;
  const requestHandler = createHealthRequestHandler({
    port,
    getBoundPort: () => server?.address()?.port || port,
    controlToken,
    getStatus,
    onPause,
    onResume,
  });

  server = http.createServer(requestHandler);

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      logger.error(
        `Local health/control port 127.0.0.1:${port} is already in use; continuing without local HTTP control server`,
        { port, code: err.code }
      );
    } else {
      logger.error('Local health/control HTTP server error', { port, error: err.message, code: err.code });
    }
  });

  server.listen(port, '127.0.0.1', () => {
    const actualPort = server.address()?.port || port;
    logger.info(`Local agent health/control endpoint listening on http://127.0.0.1:${actualPort}`);
  });

  server.controlToken = requestHandler.controlToken;
  return server;
}

module.exports = {
  startHealthServer,
  createHealthRequestHandler,
  isAllowedHostHeader,
  timingSafeTokenEquals,
};

