const WebSocket = require('ws');
const config = require('../config/agentConfig');
const logger = require('./logger');

class WsClient {
  constructor({ wsUrl = config.wsUrl, agentToken = config.agentToken, onMessage }) {
    this.wsUrl = wsUrl;
    this.agentToken = agentToken;
    this.onMessage = onMessage;
    this.ws = null;
    this.stopped = false;
    this.reconnectDelayMs = 2000;
    this.pingTimer = null;
  }

  send(obj) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(obj));
      return true;
    }
    return false;
  }

  connect() {
    if (this.stopped || !this.agentToken) return;
    if (this.wsUrl && this.wsUrl.includes('vercel.app')) {
      logger.info('WebSocket connection skipped: Vercel serverless does not support WebSockets. Active mode: Fast HTTP polling.');
      return;
    }
    try {
      this.ws = new WebSocket(this.wsUrl, {
        headers: { Authorization: `Bearer ${this.agentToken}` },
      });

      this.ws.on('open', () => {
        logger.info('Connected to backend WebSocket');
        this.reconnectDelayMs = 2000;
        if (this.pingTimer) clearInterval(this.pingTimer);
        this.pingTimer = setInterval(() => {
          this.send({ type: 'ping' });
        }, 20000);
      });

      this.ws.on('message', (buf) => {
        try {
          const msg = JSON.parse(buf.toString());
          if (this.onMessage) this.onMessage(msg);
        } catch {
          // Ignore invalid JSON
        }
      });

      this.ws.on('close', (code, reason) => {
        if (this.pingTimer) clearInterval(this.pingTimer);
        logger.warn('WebSocket disconnected', { code, reason: reason?.toString() });
        if (code === 4003) {
          logger.error('Agent credential revoked by server; stopping reconnect');
          return;
        }
        this.scheduleReconnect();
      });

      this.ws.on('error', (err) => {
        logger.warn('WebSocket error', { error: err.message });
      });
    } catch (err) {
      logger.error('Failed to initiate WebSocket', { error: err.message });
      this.scheduleReconnect();
    }
  }

  scheduleReconnect() {
    if (this.stopped) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(30000, this.reconnectDelayMs * 1.5);
    setTimeout(() => this.connect(), delay).unref();
  }

  stop() {
    this.stopped = true;
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }
}

module.exports = WsClient;
