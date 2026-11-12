const { execFile } = require('child_process');
const { promisify } = require('util');
const env = require('../config/env');
const logger = require('../config/logger');

const execFileAsync = promisify(execFile);

/**
 * Runs ClamAV scan when CLAMSCAN_ENABLED=true.
 * Explicitly reports 'skipped_not_installed' when disabled or binary unavailable
 * rather than falsely claiming 'clean'.
 */
async function scanFile(filePath) {
  if (!env.bins.clamscanEnabled) {
    return { status: 'skipped_not_installed', detail: 'ClamAV scanning disabled by configuration' };
  }

  try {
    await execFileAsync(env.bins.clamscan, ['--no-summary', filePath], { timeout: 30000 });
    return { status: 'clean', detail: 'ClamAV scan passed' };
  } catch (err) {
    if (err.code === 1) {
      return { status: 'infected', detail: (err.stdout || err.stderr || 'Malware detected').trim() };
    }
    if (err.code === 'ENOENT') {
      logger.warn('CLAMSCAN_ENABLED=true but binary not found', { bin: env.bins.clamscan });
      return { status: 'skipped_not_installed', detail: `ClamAV binary "${env.bins.clamscan}" not found` };
    }
    logger.error('ClamAV scan execution error', { error: err.message });
    return { status: 'error', detail: err.message };
  }
}

module.exports = {
  scanFile,
};

