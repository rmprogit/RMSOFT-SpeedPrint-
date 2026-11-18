const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const config = require('../config/agentConfig');
const logger = require('./logger');

const MAX_PDF_DOWNLOAD_BYTES = 60 * 1024 * 1024; // 60 MB hard cap

class ApiClient {
  constructor({
    backendUrl = config.backendUrl,
    agentToken = config.agentToken,
    maxDownloadBytes = MAX_PDF_DOWNLOAD_BYTES,
    fetchImpl = globalThis.fetch,
  } = {}) {
    this.backendUrl = backendUrl.replace(/\/+$/, '');
    this.agentToken = agentToken;
    this.maxDownloadBytes = maxDownloadBytes;
    this.fetchImpl = fetchImpl;

    if (config.isNonTlsRemoteUrl(this.backendUrl)) {
      logger.warn(
        'SECURITY WARNING: AGENT_BACKEND_URL uses unencrypted HTTP for a non-loopback host! Use HTTPS in production.',
        { backendUrl: this.backendUrl }
      );
    }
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
      const resp = await this.fetchImpl(`${this.backendUrl}${urlPath}`, {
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

  async downloadJobFile(jobId, destPath, timeoutMs = 35000, externalSignal = null) {
    if (!this.agentToken) {
      throw new Error('AGENT_TOKEN is not configured');
    }
    await fsp.mkdir(path.dirname(destPath), { recursive: true });

    const controller = new AbortController();
    const onExternalAbort = () => controller.abort(externalSignal?.reason || new Error('Download aborted'));
    if (externalSignal) {
      if (externalSignal.aborted) {
        onExternalAbort();
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    const timer = setTimeout(() => {
      controller.abort(new Error(`Download for job #${jobId} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    let fileStream = null;
    let bytesWritten = 0;

    try {
      const resp = await this.fetchImpl(`${this.backendUrl}/api/print-agent/jobs/${jobId}/file`, {
        headers: { Authorization: `Bearer ${this.agentToken}` },
        signal: controller.signal,
      });
      if (!resp.ok) {
        const text = await resp.text();
        const err = new Error(`Download failed (${resp.status}): ${text}`);
        err.status = resp.status;
        throw err;
      }

      const contentLengthHeader = resp.headers.get('content-length');
      if (contentLengthHeader !== null) {
        const declaredSize = Number(contentLengthHeader);
        if (Number.isFinite(declaredSize) && declaredSize > this.maxDownloadBytes) {
          controller.abort();
          const err = new Error(
            `PDF size (${declaredSize} bytes) exceeds maximum allowed limit (${this.maxDownloadBytes} bytes)`
          );
          err.code = 'PDF_TOO_LARGE';
          throw err;
        }
      }

      const expectedChecksum = resp.headers.get('x-file-checksum') || null;
      if (!resp.body) {
        throw new Error('Download response contained no body stream');
      }

      fileStream = fs.createWriteStream(destPath, { flags: 'w' });
      let streamErr = null;
      const streamErrorPromise = new Promise((_, reject) => {
        fileStream.once('error', (e) => {
          streamErr = e;
          reject(e);
        });
      });
      // Prevent UnhandledPromiseRejection if fileStream errors while not directly racing streamErrorPromise
      streamErrorPromise.catch(() => {});

      const writeChunk = (buf) =>
        new Promise((resolve, reject) => {
          if (streamErr) return reject(streamErr);
          if (fileStream.write(buf)) {
            return resolve();
          }
          const onDrain = () => {
            fileStream.removeListener('error', onErr);
            resolve();
          };
          const onErr = (e) => {
            fileStream.removeListener('drain', onDrain);
            reject(e);
          };
          fileStream.once('drain', onDrain);
          fileStream.once('error', onErr);
        });

      const reader = resp.body.getReader();
      try {
        while (true) {
          const { done, value } = await Promise.race([reader.read(), streamErrorPromise]);
          if (done) break;
          if (!value || value.byteLength === 0) continue;

          bytesWritten += value.byteLength;
          if (bytesWritten > this.maxDownloadBytes) {
            await reader.cancel().catch(() => {});
            const err = new Error(
              `Downloaded PDF exceeded maximum allowed size (${this.maxDownloadBytes} bytes)`
            );
            err.code = 'PDF_TOO_LARGE';
            throw err;
          }

          await writeChunk(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        }
      } catch (readOrWriteErr) {
        controller.abort();
        await reader.cancel().catch(() => {});
        throw readOrWriteErr;
      } finally {
        reader.releaseLock();
      }

      if (streamErr) throw streamErr;
      await new Promise((resolve, reject) => {
        const onFinish = () => {
          fileStream.removeListener('error', onErr);
          resolve();
        };
        const onErr = (e) => {
          fileStream.removeListener('finish', onFinish);
          reject(e);
        };
        fileStream.once('finish', onFinish);
        fileStream.once('error', onErr);
        fileStream.end();
      });
      fileStream = null;

      return { destPath, expectedChecksum, bytesWritten };
    } catch (err) {
      controller.abort();
      if (fileStream && !fileStream.closed && !fileStream.destroyed) {
        await new Promise((resolve) => {
          fileStream.once('close', resolve);
          fileStream.destroy();
        }).catch(() => {});
      }
      await fsp.unlink(destPath).catch(() => {});
      throw err;
    } finally {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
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

ApiClient.MAX_PDF_DOWNLOAD_BYTES = MAX_PDF_DOWNLOAD_BYTES;

module.exports = ApiClient;
