const fs = require('fs');
const path = require('path');
const config = require('../config/agentConfig');

class StateStore {
  constructor(filePath = config.stateFilePath) {
    this.filePath = filePath;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    this.data = this._load();
  }

  _load() {
    try {
      if (fs.existsSync(this.filePath)) {
        return JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      }
    } catch {
      // Fall through to clean state
    }
    return { activeJobs: {} };
  }

  _save() {
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.filePath);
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
    delete this.data.activeJobs[String(jobId)];
    this._save();
  }

  getAllJobs() {
    return Object.values(this.data.activeJobs);
  }
}

module.exports = StateStore;

