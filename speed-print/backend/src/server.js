const fs = require('fs');
const http = require('http');
const https = require('https');

const env = require('./config/env');
const logger = require('./config/logger');
const db = require('./config/database');
const app = require('./app');
const { initAgentWebSocket } = require('./ws/agentSocket');
const { startCleanupJob, stopCleanupJob } = require('./jobs/cleanupJob');
const { ensureExtendedSchema } = require('./services/schemaBootstrapService');
const { refreshRazorpayConfigFromDb } = require('./services/razorpayService');
const { startLocalSpoolerWorker, stopLocalSpoolerWorker } = require('./services/localSpoolerWorker');
const { stopPowerShellSession } = require('./utils/psSession');

function createServer() {
  if (env.httpsEnabled) {
    if (!env.tlsKeyPath || !env.tlsCertPath) {
      throw new Error('HTTPS_ENABLED=true requires TLS_KEY_PATH and TLS_CERT_PATH');
    }
    return https.createServer(
      {
        key: fs.readFileSync(env.tlsKeyPath),
        cert: fs.readFileSync(env.tlsCertPath),
      },
      app
    );
  }
  return http.createServer(app);
}

async function start() {
  await ensureExtendedSchema();
  await refreshRazorpayConfigFromDb();

  const server = createServer();
  initAgentWebSocket(server);
  startCleanupJob();
  startLocalSpoolerWorker();

  server.listen(env.port, env.host, () => {
    logger.info(`RMSoftSpeed backend listening`, {
      protocol: env.httpsEnabled ? 'https' : 'http',
      host: env.host,
      port: env.port,
      env: env.nodeEnv,
    });
  });

  const shutdown = async (signal) => {
    logger.info(`Received ${signal}; shutting down gracefully...`);
    stopCleanupJob();
    stopLocalSpoolerWorker();
    stopPowerShellSession();
    server.close(async () => {
      await db.closePool();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  return server;
}

if (require.main === module) {
  start().catch((err) => {
    logger.error('Fatal server startup error', { error: err.message });
    process.exit(1);
  });
}

app.start = start;
app.createServer = createServer;

module.exports = app;

