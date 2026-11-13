const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const config = require('../config/agentConfig');

class ApiClient {
  constructor({ backendUrl = config.backendUrl, agentToken = config.agentToken } = {}) {
    this.backendUrl = backendUrl.replace(/\/+$/, '');
    this.agentToken = agentToken;
  }

  async request(urlPath, opts = {}, timeoutMs = 6000) {
    if (!this.agentToken) {
      throw new Error('AGENT_TOKEN is not configured');
    }
    const headers = {
      Authorization: `Bearer ${this.agentToken}`,
      ...(opts.headers || {}),
    };

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error(`API request to ${urlPath} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    try {
      const resp = await fetch(`${this.backendUrl}${urlPath}`, {
        ...opts,
        headers,
        signal: controller.signal,
      });
      const ct = resp.headers.get('content-type') || '';
      const body = ct.includes('application/json') ? await resp.json() : await resp.text();
      if (!resp.ok) {
        const err = new Error(body?.message || `HTTP ${resp.status}`);
        err.status = resp.status;
        err.code = body?.error;
        throw err;
      }
      return body;
    } finally {
      clearTimeout(timer);
    }
  }

  heartbeat(payload) {
    return this.request('/api/print-agent/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }, 6000);
  }

  getJobs() {
    return this.request('/api/print-agent/jobs', {}, 10000);
  }

  claimJob(jobId) {
    return this.request(`/api/print-agent/jobs/${jobId}/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }, 10000);
  }

  async downloadJobFile(jobId, destPath, timeoutMs = 35000) {
    if (!this.agentToken) {
      throw new Error('AGENT_TOKEN is not configured');
    }
    await fsp.mkdir(path.dirname(destPath), { recursive: true });

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error(`Download for job #${jobId} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    try {
      const resp = await fetch(`${this.backendUrl}/api/print-agent/jobs/${jobId}/file`, {
        headers: { Authorization: `Bearer ${this.agentToken}` },
        signal: controller.signal,
      });
      if (!resp.ok) {
        const text = await resp.text();
        throw new Error(`Download failed (${resp.status}): ${text}`);
      }
      const expectedChecksum = resp.headers.get('x-file-checksum');
      const arrayBuf = await resp.arrayBuffer();
      await fsp.writeFile(destPath, Buffer.from(arrayBuf));
      return { destPath, expectedChecksum };
    } finally {
      clearTimeout(timer);
    }
  }

  updateJobStatus(jobId, statusPayload) {
    return this.request(`/api/print-agent/jobs/${jobId}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(statusPayload),
    }, 6000);
  }
}

module.exports = ApiClient;
