const env = require('../config/env');
const logger = require('../config/logger');
const retentionService = require('../services/retentionService');

let timer = null;

function startCleanupJob() {
  if (timer || env.isTest) return;
  const intervalMs = Math.max(60000, env.retention.cleanupIntervalMinutes * 60 * 1000);
  timer = setInterval(async () => {
    try {
      await retentionService.runCleanupPass();
    } catch (err) {
      logger.error('Cleanup job error', { error: err.message });
    }
  }, intervalMs);
  timer.unref();
  logger.info('Retention cleanup scheduler started', {
    intervalMinutes: env.retention.cleanupIntervalMinutes,
  });
}

function stopCleanupJob() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

module.exports = {
  startCleanupJob,
  stopCleanupJob,
};

