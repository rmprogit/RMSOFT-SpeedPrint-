const http = require('http');
const logger = require('./logger');

function startHealthServer({ port, getStatus, onPause, onResume }) {
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200);
      res.end(JSON.stringify(getStatus()));
      return;
    }
    if (req.method === 'POST' && req.url === '/pause') {
      onPause();
      res.writeHead(200);
      res.end(JSON.stringify({ ok: true, paused: true }));
      return;
    }
    if (req.method === 'POST' && req.url === '/resume') {
      onResume();
      res.writeHead(200);
      res.end(JSON.stringify({ ok: true, paused: false }));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  server.listen(port, '127.0.0.1', () => {
    logger.info(`Local agent health/control endpoint listening on http://127.0.0.1:${port}`);
  });
  return server;
}

module.exports = { startHealthServer };

