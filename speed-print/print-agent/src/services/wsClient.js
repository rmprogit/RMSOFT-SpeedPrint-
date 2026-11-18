const WebSocket = require('ws');
const config = require('../config/agentConfig');
const logger = require('./logger');

function sanitizeWsUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.searchParams.has('token')) {
      parsed.searchParams.delete('token');
    }
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

class WsClient {
  constructor({
    wsUrl = config.wsUrl,
    agentToken = config.agentToken,
    wsEnabled = config.wsEnabled,
    pingIntervalMs = 20000,
    onMessage,
    WebSocketImpl = WebSocket,
  }) {
    this.wsUrl = sanitizeWsUrl(wsUrl);
    this.agentToken = agentToken;
    this.wsEnabled = wsEnabled;
    this.pingIntervalMs = pingIntervalMs;
    this.onMessage = onMessage;
    this.WebSocketImpl = WebSocketImpl;
    this.ws = null;
    this.stopped = false;
    this.reconnectDelayMs = 2000;
    this.pingTimer = null;
    this.reconnectTimer = null;
    this.lastPongAt = 0;

    if (this.wsEnabled && config.isNonTlsRemoteUrl(this.wsUrl)) {
      logger.warn(
        'SECURITY WARNING: AGENT_WS_URL uses unencrypted ws:// for a non-loopback host! Use wss:// in production.',
        { wsUrl: this.wsUrl }
      );
    }
  }

  send(obj) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(obj));
      return true;
    }
    return false;
  }

  _clearTimers() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  connect() {
    if (this.stopped || !this.agentToken) return;
    if (!this.wsEnabled) {
      logger.info('WebSocket disabled via AGENT_WS_ENABLED=false. Using HTTP polling mode.');
      return;
    }
    if (this.wsUrl && this.wsUrl.includes('vercel.app')) {
      logger.info(
        'WebSocket connection skipped: Vercel serverless does not support WebSockets. Active mode: HTTP polling.'
      );
      return;
    }

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    if (this.ws && (this.ws.readyState === WebSocket.CONNECTING || this.ws.readyState === WebSocket.OPEN)) {
      return;
    }

    try {
      const ws = new this.WebSocketImpl(this.wsUrl, {
        headers: { Authorization: `Bearer ${this.agentToken}` },
      });
      this.ws = ws;

      ws.on('open', () => {
        if (this.ws !== ws) return;
        logger.info('Connected to backend WebSocket');
        this.reconnectDelayMs = 2000;
        this.lastPongAt = Date.now();

        if (this.pingTimer) clearInterval(this.pingTimer);
        this.pingTimer = setInterval(() => {
          if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
          if (Date.now() - this.lastPongAt > this.pingIntervalMs * 2) {
            logger.warn('WebSocket pong timeout exceeded (2 intervals); terminating stale connection');
            clearInterval(this.pingTimer);
            this.pingTimer = null;
            if (typeof ws.terminate === 'function') {
              ws.terminate();
            } else {
              ws.close();
            }
            return;
          }
          try {
            if (typeof ws.ping === 'function') ws.ping();
          } catch {
            // Fall through to app-level ping
          }
          this.send({ type: 'ping' });
        }, this.pingIntervalMs);
        if (this.pingTimer.unref) this.pingTimer.unref();
      });

      ws.on('pong', () => {
        this.lastPongAt = Date.now();
      });

      ws.on('unexpected-response', (req, res) => {
        const statusCode = res?.statusCode;
        logger.error('WebSocket unexpected HTTP response', { statusCode });
        try {
          if (res && typeof res.resume === 'function') res.resume();
        } catch {
          // Ignore
        }
        try {
          if (req && typeof req.destroy === 'function') req.destroy();
        } catch {
          // Ignore
        }
        if (this.ws === ws) this.ws = null;
        if (typeof ws.terminate === 'function') {
          ws.terminate();
        } else if (typeof ws.close === 'function') {
          ws.close();
        }

        if (statusCode === 401 || statusCode === 403) {
          logger.error(
            `Agent credential rejected during WebSocket handshake (HTTP ${statusCode}); stopping reconnect permanently`
          );
          this.stopped = true;
          this._clearTimers();
          return;
        }
        // For transient proxy/backend errors (502/503/504/429), schedule reconnect instead of wedging
        this.scheduleReconnect();
      });

      ws.on('message', (buf) => {
        try {
          const msg = JSON.parse(buf.toString());
          if (msg && msg.type === 'pong') {
            this.lastPongAt = Date.now();
            return;
          }
          if (this.onMessage) this.onMessage(msg);
        } catch {
          // Ignore invalid JSON
        }
      });

      ws.on('close', (code, reason) => {
        const wasCurrent = this.ws === ws;
        if (wasCurrent) {
          this.ws = null;
        }
        if (this.pingTimer) {
          clearInterval(this.pingTimer);
          this.pingTimer = null;
        }
        logger.warn('WebSocket disconnected', { code, reason: reason?.toString() });
        if (code === 4001 || code === 4003) {
          logger.error('Agent credential revoked by server; stopping reconnect permanently', { code });
          this.stopped = true;
          this._clearTimers();
          return;
        }
        // Only schedule reconnect if not already handled (e.g. by unexpected-response)
        if (wasCurrent) {
          this.scheduleReconnect();
        }
      });

      ws.on('error', (err) => {
        logger.warn('WebSocket error', { error: err.message });
      });
    } catch (err) {
      logger.error('Failed to initiate WebSocket', { error: err.message });
      this.scheduleReconnect();
    }
  }

  scheduleReconnect() {
    if (this.stopped) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const baseDelay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(30000, Math.round(this.reconnectDelayMs * 1.5));
    // Add +/- 25% jitter to prevent thundering herd reconnects
    const jitteredDelay = Math.max(500, Math.round(baseDelay * (0.75 + Math.random() * 0.5)));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, jitteredDelay);
    if (this.reconnectTimer.unref) this.reconnectTimer.unref();
  }

  stop() {
    this.stopped = true;
    this._clearTimers();
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      try {
        ws.close();
      } catch {
        // Ignore close error
      }
    }
  }
}

module.exports = WsClient;
