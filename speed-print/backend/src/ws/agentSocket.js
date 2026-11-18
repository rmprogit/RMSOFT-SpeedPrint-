const { WebSocketServer } = require('ws');
const db = require('../config/database');
const logger = require('../config/logger');
const { sha256Hex, generateToken } = require('../utils/crypto');
const queueService = require('../services/queueService');

const connectedAgents = new Map(); // agentId -> Set<WebSocket>
const pendingCommands = new Map(); // requestId -> { resolve, reject, timer, ws }
let wss = null;
let livenessTimer = null;
let jobAvailableHandler = null;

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
      try {
        ws.send(payload);
        count += 1;
      } catch (err) {
        logger.warn('Failed to send WS message to agent', { agentId, error: err.message });
      }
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
        try {
          ws.send(payload);
          count += 1;
        } catch (err) {
          logger.warn('Failed to broadcast WS command to agent', { error: err.message });
        }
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

    pendingCommands.set(requestId, { resolve, reject, timer, ws });
    try {
      ws.send(JSON.stringify({ type, requestId, payload }));
    } catch (err) {
      clearTimeout(timer);
      pendingCommands.delete(requestId);
      reject(err);
    }
  });
}

function rejectPendingForSocket(ws, reason = 'Print Agent WebSocket disconnected') {
  for (const [reqId, pending] of pendingCommands.entries()) {
    if (pending.ws === ws) {
      clearTimeout(pending.timer);
      pendingCommands.delete(reqId);
      pending.reject(new Error(reason));
    }
  }
}

function disconnectAgent(agentId) {
  const set = connectedAgents.get(Number(agentId));
  if (!set) return;
  for (const ws of set) {
    rejectPendingForSocket(ws, 'Agent credential revoked');
    ws.close(4003, 'Agent credential revoked');
  }
  connectedAgents.delete(Number(agentId));
}

function initAgentWebSocket(httpServer) {
  wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });

  httpServer.on('upgrade', async (req, socket, head) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname !== '/ws/print-agent') {
        socket.destroy();
        return;
      }

      // Require Authorization: Bearer header only (never accept credentials in URL query string)
      const authHeader = req.headers.authorization || '';
      const rawToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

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
        ws.isAlive = true;
        wss.emit('connection', ws, req);
      });
    } catch (err) {
      logger.error('WebSocket upgrade error', { error: err.message });
      socket.destroy();
    }
  });

  wss.on('connection', (ws) => {
    const id = Number(ws.agentId);
    ws.isAlive = true;
    if (!connectedAgents.has(id)) {
      connectedAgents.set(id, new Set());
    }
    connectedAgents.get(id).add(ws);
    logger.info('Print Agent connected over WebSocket', { agentId: id, agentCode: ws.agentCode });

    ws.send(JSON.stringify({ type: 'connected', agentId: id, agentCode: ws.agentCode }));

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('error', (err) => {
      logger.warn('Print Agent WebSocket error', { agentId: id, error: err.message });
      rejectPendingForSocket(ws, err.message);
    });

    ws.on('message', (data) => {
      ws.isAlive = true;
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
      rejectPendingForSocket(ws);
      const set = connectedAgents.get(id);
      if (set) {
        set.delete(ws);
        if (set.size === 0) connectedAgents.delete(id);
      }
      logger.info('Print Agent WebSocket disconnected', { agentId: id });
    });
  });

  if (livenessTimer) clearInterval(livenessTimer);
  livenessTimer = setInterval(() => {
    for (const [id, set] of connectedAgents.entries()) {
      for (const ws of set) {
        if (ws.isAlive === false) {
          logger.warn('Terminating stale Print Agent WebSocket', { agentId: id });
          rejectPendingForSocket(ws, 'WebSocket liveness timeout');
          ws.terminate();
          continue;
        }
        ws.isAlive = false;
        try {
          ws.ping();
        } catch {
          ws.terminate();
        }
      }
    }
  }, 30000);
  if (livenessTimer.unref) livenessTimer.unref();

  if (jobAvailableHandler) {
    queueService.queueEvents.off('job:available', jobAvailableHandler);
  }
  jobAvailableHandler = (job) => {
    sendCommandToAgents({
      type: 'job:available',
      payload: { jobId: job.id, jobNumber: job.job_number, printerId: job.printer_id },
    });
  };
  queueService.queueEvents.on('job:available', jobAvailableHandler);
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
