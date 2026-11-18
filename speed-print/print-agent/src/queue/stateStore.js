const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config/agentConfig');
const logger = require('../services/logger');

const RENAME_MAX_RETRIES = 5;

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // Fallback busy wait only if SharedArrayBuffer is unavailable
    }
  }
}

function isValidStateSchema(obj) {
  return (
    obj !== null &&
    typeof obj === 'object' &&
    !Array.isArray(obj) &&
    obj.activeJobs !== null &&
    typeof obj.activeJobs === 'object' &&
    !Array.isArray(obj.activeJobs)
  );
}

class StateStore {
  constructor(filePath = config.stateFilePath) {
    this.filePath = filePath;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    this.data = this._load();
  }

  _backupCorruptFile(reason) {
    try {
      if (fs.existsSync(this.filePath)) {
        const backupPath = `${this.filePath}.corrupt.${Date.now()}`;
        fs.copyFileSync(this.filePath, backupPath);
        logger.error('Corrupted stateStore JSON backed up and reset', {
          filePath: this.filePath,
          backupPath,
          reason,
        });
      }
    } catch (backupErr) {
      logger.error('Failed to back up corrupted stateStore file', {
        filePath: this.filePath,
        reason,
        error: backupErr.message,
      });
    }
  }

  _load() {
    if (!fs.existsSync(this.filePath)) {
      return { activeJobs: {} };
    }
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!isValidStateSchema(parsed)) {
        this._backupCorruptFile('Invalid schema: expected { activeJobs: {} }');
        return { activeJobs: {} };
      }
      return parsed;
    } catch (err) {
      this._backupCorruptFile(err.message);
      return { activeJobs: {} };
    }
  }

  _save() {
    const uniqueSuffix = `${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    const tmp = `${this.filePath}.${uniqueSuffix}.tmp`;
    const serialized = JSON.stringify(this.data, null, 2);

    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeFileSync(fd, serialized, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }

    let lastErr = null;
    for (let attempt = 1; attempt <= RENAME_MAX_RETRIES; attempt += 1) {
      try {
        fs.renameSync(tmp, this.filePath);
        return;
      } catch (err) {
        lastErr = err;
        if ((err.code === 'EPERM' || err.code === 'EBUSY') && attempt < RENAME_MAX_RETRIES) {
          sleepSync(25 * attempt);
          continue;
        }
        break;
      }
    }

    try {
      fs.unlinkSync(tmp);
    } catch {
      // Ignore temp cleanup error
    }
    throw lastErr;
  }

  setJobPhase(jobId, phase, extra = {}) {
    this.data.activeJobs[String(jobId)] = {
      jobId: Number(jobId),
      phase,
      updatedAt: new Date().toISOString(),
      ...extra,
    };
    this._save();
  }

  getJob(jobId) {
    return this.data.activeJobs[String(jobId)] || null;
  }

  clearJob(jobId) {
    if (Object.prototype.hasOwnProperty.call(this.data.activeJobs, String(jobId))) {
      delete this.data.activeJobs[String(jobId)];
      this._save();
    }
  }

  getAllJobs() {
    return Object.values(this.data.activeJobs);
  }
}

module.exports = StateStore;

