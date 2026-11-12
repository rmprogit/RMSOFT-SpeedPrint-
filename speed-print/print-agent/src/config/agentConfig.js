const path = require('path');
const dotenv = require('dotenv');

dotenv.config({ path: path.resolve(__dirname, '../../.env') });
dotenv.config({ path: path.resolve(__dirname, '../../../.env'), override: false });

const config = {
  backendUrl: (process.env.AGENT_BACKEND_URL || 'http://127.0.0.1:4000').replace(/\/+$/, ''),
  wsUrl: process.env.AGENT_WS_URL || 'ws://127.0.0.1:4000/ws/print-agent',
  agentToken: process.env.AGENT_TOKEN || '',
  agentCode: process.env.AGENT_CODE || 'SHOP-PC-01',
  pollIntervalMs: Number(process.env.AGENT_POLL_INTERVAL_MS || 1500),
  heartbeatIntervalMs: Number(process.env.AGENT_HEARTBEAT_INTERVAL_MS || 15000),
  healthPort: Number(process.env.AGENT_HEALTH_PORT || 4100),
  sumatraPdfPath: process.env.SUMATRA_PDF_PATH || 'C:\\Program Files\\SumatraPDF\\SumatraPDF.exe',
  maxDownloadRetries: Number(process.env.AGENT_MAX_DOWNLOAD_RETRIES || 3),
  spoolTimeoutMs: Number(process.env.AGENT_SPOOL_TIMEOUT_MS || 120000),
  workDir: path.resolve(__dirname, '../../work'),
  logsDir: path.resolve(__dirname, '../../logs'),
  stateFilePath: path.resolve(__dirname, '../queue/agent-state.json'),
  appVersion: '1.0.0',
};

module.exports = config;

