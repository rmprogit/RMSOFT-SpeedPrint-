const { WebSocketServer } = require('ws');
const db = require('../config/database');
const logger = require('../config/logger');
const { sha256Hex, generateToken } = require('../utils/crypto');
const queueService = require('../services/queueService');

const connectedAgents = new Map(); // agentId -> Set<WebSocket>
const pendingCommands = new Map(); // requestId -> { resolve, reject, timer }
let wss = null;

function isAgentConnected(agentId) {
  const set = connectedAgents.get(Number(agentId));
  return Boolean(set && set.size > 0);
}

function getConnectedAgentIds() {
  const ids = [];
  for (const [id, set] of connectedAgents.entries()) {
    if (set && set.size > 0) ids.push(id);
  }
  return ids;
}

function sendToAgent(agentId, messageObj) {
  const set = connectedAgents.get(Number(agentId));
  if (!set) return 0;
  const payload = JSON.stringify(messageObj);
  let count = 0;
  for (const ws of set) {
    if (ws.readyState === 1) {
      ws.send(payload);
      count += 1;
    }
  }
  return count;
}

function sendCommandToAgents(messageObj) {
  const payload = JSON.stringify(messageObj);
  let count = 0;
  for (const set of connectedAgents.values()) {
    for (const ws of set) {
      if (ws.readyState === 1) {
        ws.send(payload);
        count += 1;
      }
    }
  }
  return count;
}

function requestAgentCommand(agentId, type, payload = {}, timeoutMs = 10000) {
  const targetId = agentId || getConnectedAgentIds()[0];
  if (!targetId) {
    return Promise.reject(new Error('No active Print Agent connected over WebSocket'));
  }
  const set = connectedAgents.get(Number(targetId));
  const ws = set ? Array.from(set).find((s) => s.readyState === 1) : null;
  if (!ws) {
    return Promise.reject(new Error(`Agent #${targetId} is not connected over WebSocket`));
  }

  const requestId = generateToken(12);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingCommands.delete(requestId);
      reject(new Error(`Print Agent command "${type}" timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    pendingCommands.set(requestId, { resolve, reject, timer });
    ws.send(JSON.stringify({ type, requestId, payload }));
  });
}

function disconnectAgent(agentId) {
  const set = connectedAgents.get(Number(agentId));
  if (!set) return;
  for (const ws of set) {
    ws.close(4003, 'Agent credential revoked');
  }
  connectedAgents.delete(Number(agentId));
}

function initAgentWebSocket(httpServer) {
  wss = new WebSocketServer({ noServer: true });

  httpServer.on('upgrade', async (req, socket, head) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname !== '/ws/print-agent') {
        socket.destroy();
        return;
      }

      const authHeader = req.headers.authorization || '';
      const rawToken = authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : url.searchParams.get('token') || '';

      if (!rawToken) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      const tokenHash = sha256Hex(rawToken);
      const rows = await db.query(
        'SELECT id, agent_code, status, is_paused FROM printer_agents WHERE token_hash = ? LIMIT 1',
        [tokenHash]
      );

      if (rows.length === 0 || rows[0].status === 'revoked') {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }

      const agent = rows[0];
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.agentId = agent.id;
        ws.agentCode = agent.agent_code;
        wss.emit('connection', ws, req);
      });
    } catch (err) {
      logger.error('WebSocket upgrade error', { error: err.message });
      socket.destroy();
    }
  });

  wss.on('connection', (ws) => {
    const id = Number(ws.agentId);
    if (!connectedAgents.has(id)) {
      connectedAgents.set(id, new Set());
    }
    connectedAgents.get(id).add(ws);
    logger.info('Print Agent connected over WebSocket', { agentId: id, agentCode: ws.agentCode });

    ws.send(JSON.stringify({ type: 'connected', agentId: id, agentCode: ws.agentCode }));

    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
        } else if (msg.type === 'command:response' && msg.requestId) {
          const pending = pendingCommands.get(msg.requestId);
          if (pending) {
            clearTimeout(pending.timer);
            pendingCommands.delete(msg.requestId);
            if (msg.ok) pending.resolve(msg.data);
            else pending.reject(new Error(msg.error || 'Agent command failed'));
          }
        }
      } catch {
        // Ignore malformed messages
      }
    });

    ws.on('close', () => {
      const set = connectedAgents.get(id);
      if (set) {
        set.delete(ws);
        if (set.size === 0) connectedAgents.delete(id);
      }
      logger.info('Print Agent WebSocket disconnected', { agentId: id });
    });
  });

  queueService.queueEvents.on('job:available', (job) => {
    sendCommandToAgents({
      type: 'job:available',
      payload: { jobId: job.id, jobNumber: job.job_number, printerId: job.printer_id },
    });
  });
}

module.exports = {
  initAgentWebSocket,
  isAgentConnected,
  getConnectedAgentIds,
  sendToAgent,
  sendCommandToAgents,
  requestAgentCommand,
  disconnectAgent,
};
