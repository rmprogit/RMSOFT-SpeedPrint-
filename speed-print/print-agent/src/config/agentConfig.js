const path = require('path');
const dotenv = require('dotenv');

dotenv.config({ path: path.resolve(__dirname, '../../.env') });
dotenv.config({ path: path.resolve(__dirname, '../../../.env'), override: false });

function parseBoolEnv(val, defaultVal) {
  if (val === undefined || val === null || String(val).trim() === '') {
    return defaultVal;
  }
  return !['false', '0', 'no', 'off'].includes(String(val).trim().toLowerCase());
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

function isNonTlsRemoteUrl(urlStr) {
  try {
    const parsed = new URL(urlStr);
    const isPlain = parsed.protocol === 'http:' || parsed.protocol === 'ws:';
    return isPlain && !isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

const resolvedBackendUrl = (
  process.env.AGENT_BACKEND_URL ||
  process.env.BACKEND_URL ||
  'http://127.0.0.1:4000'
).replace(/\/+$/, '');

const config = {
  backendUrl: resolvedBackendUrl,
  wsUrl: process.env.AGENT_WS_URL || `${resolvedBackendUrl.replace(/^http/i, 'ws')}/ws/print-agent`,
  wsEnabled: parseBoolEnv(process.env.AGENT_WS_ENABLED, true),
  agentToken: process.env.AGENT_TOKEN || '',
  agentCode: process.env.AGENT_CODE || 'SHOP-PC-01',
  pollIntervalMs: Number(process.env.AGENT_POLL_INTERVAL_MS || 2000),
  heartbeatIntervalMs: Number(process.env.AGENT_HEARTBEAT_INTERVAL_MS || 15000),
  healthPort: Number(process.env.AGENT_HEALTH_PORT || 4100),
  sumatraPdfPath: process.env.SUMATRA_PDF_PATH || 'C:\\Program Files\\SumatraPDF\\SumatraPDF.exe',
  maxDownloadRetries: Number(process.env.AGENT_MAX_DOWNLOAD_RETRIES || 3),
  spoolTimeoutMs: Number(process.env.AGENT_SPOOL_TIMEOUT_MS || 120000),
  workDir: path.resolve(__dirname, '../../work'),
  logsDir: path.resolve(__dirname, '../../logs'),
  stateFilePath: path.resolve(__dirname, '../queue/agent-state.json'),
  appVersion: '1.0.0',
  isLoopbackHost,
  isNonTlsRemoteUrl,
};

module.exports = config;

