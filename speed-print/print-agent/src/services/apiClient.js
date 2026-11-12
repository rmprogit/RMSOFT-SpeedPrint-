const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const config = require('../config/agentConfig');

class ApiClient {
  constructor({ backendUrl = config.backendUrl, agentToken = config.agentToken } = {}) {
    this.backendUrl = backendUrl.replace(/\/+$/, '');
    this.agentToken = agentToken;
  }

  async request(urlPath, opts = {}) {
    if (!this.agentToken) {
      throw new Error('AGENT_TOKEN is not configured');
    }
    const headers = {
      Authorization: `Bearer ${this.agentToken}`,
      ...(opts.headers || {}),
    };
    const resp = await fetch(`${this.backendUrl}${urlPath}`, { ...opts, headers });
    const ct = resp.headers.get('content-type') || '';
    const body = ct.includes('application/json') ? await resp.json() : await resp.text();
    if (!resp.ok) {
      const err = new Error(body?.message || `HTTP ${resp.status}`);
      err.status = resp.status;
      err.code = body?.error;
      throw err;
    }
    return body;
  }

  heartbeat(payload) {
    return this.request('/api/print-agent/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }

  getJobs() {
    return this.request('/api/print-agent/jobs');
  }

  claimJob(jobId) {
    return this.request(`/api/print-agent/jobs/${jobId}/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
  }

  async downloadJobFile(jobId, destPath) {
    if (!this.agentToken) {
      throw new Error('AGENT_TOKEN is not configured');
    }
    await fsp.mkdir(path.dirname(destPath), { recursive: true });
    const resp = await fetch(`${this.backendUrl}/api/print-agent/jobs/${jobId}/file`, {
      headers: { Authorization: `Bearer ${this.agentToken}` },
    });
    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`Download failed (${resp.status}): ${text}`);
    }
    const expectedChecksum = resp.headers.get('x-file-checksum');
    const arrayBuf = await resp.arrayBuffer();
    await fsp.writeFile(destPath, Buffer.from(arrayBuf));
    return { destPath, expectedChecksum };
  }

  updateJobStatus(jobId, statusPayload) {
    return this.request(`/api/print-agent/jobs/${jobId}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(statusPayload),
    });
  }
}

module.exports = ApiClient;

