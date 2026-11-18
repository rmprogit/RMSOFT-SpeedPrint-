const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const config = require('../config/agentConfig');
const logger = require('../services/logger');
const { verifyFileChecksum } = require('../services/checksumService');
const { validatePrinterAndCapabilities } = require('../printer/printerSelector');
const sumatraRunner = require('../printer/sumatraRunner');
const windowsSpooler = require('../printer/windowsSpooler');

const SAFE_JOB_NUMBER_RE = /^[A-Za-z0-9_-]{1,64}$/;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveSafeJobPdfPath(workDir, jobId, jobNumber) {
  const numericJobId = Number(jobId);
  if (!Number.isInteger(numericJobId) || numericJobId <= 0) {
    const err = new Error(`Invalid jobId: ${jobId}`);
    err.code = 'INVALID_JOB_ID';
    throw err;
  }

  const rawJobNumber = typeof jobNumber === 'string' ? jobNumber.trim() : '';
  const safeName = SAFE_JOB_NUMBER_RE.test(rawJobNumber) ? rawJobNumber : `job-${numericJobId}`;
  const resolvedWorkDir = path.resolve(workDir);
  const resolvedPdfPath = path.resolve(resolvedWorkDir, `${safeName}.pdf`);

  if (!resolvedPdfPath.startsWith(resolvedWorkDir + path.sep)) {
    const err = new Error(`Refusing path traversal outside workDir for job ${jobId}`);
    err.code = 'INVALID_JOB_PATH';
    throw err;
  }
  return resolvedPdfPath;
}

class JobProcessor {
  constructor({
    apiClient,
    stateStore,
    inspectPrinters,
    inspectSinglePrinter = null,
    printRunner = sumatraRunner,
    spooler = windowsSpooler,
    onCommand = null,
    workDir = config.workDir,
    retryBaseDelayMs = 1000,
    unlinkRetryDelayMs = 500,
  }) {
    this.apiClient = apiClient;
    this.stateStore = stateStore;
    this.inspectPrinters = inspectPrinters;
    this.inspectSinglePrinter = inspectSinglePrinter;
    this.printRunner = printRunner;
    this.spooler = spooler;
    this.onCommand = onCommand;
    this.workDir = workDir;
    this.retryBaseDelayMs = retryBaseDelayMs;
    this.unlinkRetryDelayMs = unlinkRetryDelayMs;
    this.busy = false;
    this.retryingPending = false;
    this.localPaused = false;
    this.remotePaused = false;
    this.activeJobIds = new Set();
    this.activePdfPaths = new Set();
    this.cachedPrinters = [];
    this.cachedPrintersAt = 0;
    this.printerCacheTtlMs = 45 * 1000; // 45 seconds cache (refreshed in background heartbeat)
  }

  get paused() {
    return this.localPaused || this.remotePaused;
  }

  set paused(val) {
    this.remotePaused = Boolean(val);
  }

  setLocalPaused(val) {
    this.localPaused = Boolean(val);
  }

  setRemotePaused(val) {
    this.remotePaused = Boolean(val);
  }

  setCachedPrinters(printers) {
    if (Array.isArray(printers) && printers.length > 0) {
      this.cachedPrinters = printers;
      this.cachedPrintersAt = Date.now();
    }
  }

  async safeUnlink(filePath, retries = 3) {
    if (!filePath || typeof filePath !== 'string') return;
    for (let attempt = 1; attempt <= retries; attempt += 1) {
      try {
        await fsp.unlink(filePath);
        return;
      } catch (err) {
        if (err.code === 'ENOENT') return;
        if ((err.code === 'EBUSY' || err.code === 'EPERM') && attempt < retries) {
          await sleep(this.unlinkRetryDelayMs * attempt);
          continue;
        }
        logger.warn('Failed to remove temporary customer PDF', {
          filePath,
          attempt,
          code: err.code,
          error: err.message,
        });
        return;
      }
    }
  }

  async sweepStaleWorkFiles(maxAgeMs = 10 * 60 * 1000) {
    try {
      await fsp.mkdir(this.workDir, { recursive: true });
      const entries = await fsp.readdir(this.workDir, { withFileTypes: true });
      const trackedPaths = new Set(this.activePdfPaths);
      for (const job of this.stateStore.getAllJobs()) {
        if (job.localPdfPath) {
          trackedPaths.add(path.resolve(job.localPdfPath));
        }
      }

      const now = Date.now();
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.pdf')) continue;
        const fullPath = path.resolve(this.workDir, entry.name);
        if (trackedPaths.has(fullPath)) continue;

        try {
          const stat = await fsp.stat(fullPath);
          if (maxAgeMs <= 0 || now - stat.mtimeMs >= maxAgeMs) {
            await this.safeUnlink(fullPath);
            logger.info('Swept stale customer PDF from workDir', { file: entry.name });
          }
        } catch (statErr) {
          if (statErr.code !== 'ENOENT') {
            logger.warn('Failed to stat workDir file during sweep', {
              file: entry.name,
              error: statErr.message,
            });
          }
        }
      }
    } catch (err) {
      logger.warn('workDir stale PDF sweep failed', { error: err.message });
    }
  }

  async resolvePrintersForValidation(claimedJob) {
    const cacheFresh =
      this.cachedPrinters.length > 0 && Date.now() - this.cachedPrintersAt <= this.printerCacheTtlMs;

    // 1. Fast match against fresh memory-cached printers (0ms latency)
    if (cacheFresh) {
      const quickCheck = validatePrinterAndCapabilities(claimedJob, this.cachedPrinters);
      if (quickCheck.ok) {
        return this.cachedPrinters;
      }
    }

    let inspectionFailed = false;

    // 2. Query target printer live if cache is stale or previously reported unhealthy/missing
    if (this.inspectSinglePrinter && claimedJob?.windowsPrinterName) {
      try {
        const single = await this.inspectSinglePrinter(claimedJob.windowsPrinterName);
        if (single) {
          return [single];
        }
      } catch (err) {
        inspectionFailed = true;
        logger.warn('Single Windows printer live inspection failed', {
          windowsPrinterName: claimedJob.windowsPrinterName,
          error: err.message,
        });
      }
    }

    // 3. Fallback: discover all printers live
    if (this.inspectPrinters) {
      try {
        const discovered = await this.inspectPrinters();
        if (Array.isArray(discovered) && discovered.length > 0) {
          this.setCachedPrinters(discovered);
          return discovered;
        }
      } catch (err) {
        inspectionFailed = true;
        logger.warn('Full Windows printer live inspection failed', { error: err.message });
      }
    }

    if (cacheFresh) {
      return this.cachedPrinters;
    }

    const err = new Error(
      inspectionFailed
        ? 'Live Windows printer inspection failed and no fresh printer cache is available.'
        : 'Unable to inspect local Windows printers and no fresh printer cache is available.'
    );
    err.code = 'PRINTER_INSPECTION_FAILED';
    throw err;
  }

  async acknowledgeTerminalStatus(jobId, payload, stateMeta = {}, maxAttempts = 3) {
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        await this.apiClient.updateJobStatus(jobId, payload);
        this.stateStore.clearJob(jobId);
        return true;
      } catch (err) {
        lastErr = err;
        // Permanent 4xx rejections (job no longer owned/missing/invalid) will never succeed on retry
        if (err.status === 400 || err.status === 403 || err.status === 404) {
          logger.error('Dropping terminal status acknowledgement after permanent HTTP 4xx response', {
            jobId,
            status: payload?.status,
            httpStatus: err.status,
            error: err.message,
          });
          this.stateStore.clearJob(jobId);
          return false;
        }
        logger.warn(`Terminal status acknowledgement attempt ${attempt}/${maxAttempts} failed`, {
          jobId,
          status: payload?.status,
          error: err.message,
        });
        if (attempt < maxAttempts && this.retryBaseDelayMs > 0) {
          await sleep(this.retryBaseDelayMs * Math.pow(2, attempt - 1));
        }
      }
    }

    // Backend did not acknowledge; persist pending_ack for periodic retry instead of clearing!
    this.stateStore.setJobPhase(jobId, 'pending_ack', {
      ...stateMeta,
      pendingStatusPayload: payload,
      lastAckError: lastErr?.message || 'Unknown acknowledgement error',
    });
    logger.error('Persisted job in pending_ack state after status acknowledgement retries exhausted', {
      jobId,
      status: payload?.status,
      error: lastErr?.message,
    });
    return false;
  }

  /**
   * On startup, check for jobs left mid-flight during a crash/reboot.
   * Never blindly re-spool a job that already reached the Windows spooler!
   */
  async recoverCrashState() {
    const dangling = this.stateStore.getAllJobs();
    for (const entry of dangling) {
      if (this.activeJobIds.has(entry.jobId)) continue;
      logger.warn('Found interrupted local job from previous agent session', entry);

      // Immediately scrub any leftover customer PDF on disk
      if (entry.localPdfPath) {
        await this.safeUnlink(entry.localPdfPath);
      }

      try {
        if (entry.phase === 'pending_ack' && entry.pendingStatusPayload) {
          await this.apiClient.updateJobStatus(entry.jobId, entry.pendingStatusPayload);
        } else if (entry.phase === 'spooling' || entry.phase === 'spooled') {
          await this.apiClient.updateJobStatus(entry.jobId, {
            status: 'uncertain',
            errorCode: 'AGENT_RESTARTED_DURING_SPOOL',
            errorMessage:
              'Print agent restarted while job was spooling. Manual verification required to avoid duplicate print.',
            requiresManualRecovery: true,
          });
        } else {
          await this.apiClient.updateJobStatus(entry.jobId, {
            status: 'failed',
            errorCode: 'AGENT_RESTARTED_BEFORE_SPOOL',
            errorMessage: 'Print agent restarted before spooling completed.',
          });
        }
        this.stateStore.clearJob(entry.jobId);
      } catch (err) {
        if (err.status === 400 || err.status === 403 || err.status === 404) {
          logger.error('Clearing unrecoverable crash-recovery job after permanent HTTP 4xx response', {
            jobId: entry.jobId,
            phase: entry.phase,
            httpStatus: err.status,
            error: err.message,
          });
          this.stateStore.clearJob(entry.jobId);
        } else {
          logger.error('Failed to report crash recovery state to backend; will retry later', {
            jobId: entry.jobId,
            phase: entry.phase,
            error: err.message,
          });
        }
      }
    }
  }

  /**
   * Retries any pending_ack or previously failed crash-recovery jobs on a periodic timer.
   */
  async retryPendingJobs() {
    if (this.retryingPending) return;
    this.retryingPending = true;
    try {
      const entries = this.stateStore.getAllJobs();
      for (const entry of entries) {
        if (this.activeJobIds.has(entry.jobId)) continue;
        if (entry.localPdfPath) {
          await this.safeUnlink(entry.localPdfPath);
        }
        try {
          if (entry.phase === 'pending_ack' && entry.pendingStatusPayload) {
            await this.apiClient.updateJobStatus(entry.jobId, entry.pendingStatusPayload);
            this.stateStore.clearJob(entry.jobId);
            logger.info('Successfully flushed pending_ack terminal status to backend', {
              jobId: entry.jobId,
              status: entry.pendingStatusPayload.status,
            });
          } else {
            await this.recoverCrashState();
            return;
          }
        } catch (err) {
          if (err.status === 400 || err.status === 403 || err.status === 404) {
            logger.error('Clearing pending_ack job after permanent HTTP 4xx response', {
              jobId: entry.jobId,
              phase: entry.phase,
              httpStatus: err.status,
              error: err.message,
            });
            this.stateStore.clearJob(entry.jobId);
          } else {
            logger.warn('Periodic retry of pending job acknowledgement failed', {
              jobId: entry.jobId,
              phase: entry.phase,
              error: err.message,
            });
          }
        }
      }
    } finally {
      this.retryingPending = false;
    }
  }

  async processAvailableJobs() {
    if (this.busy || this.paused) return;
    this.busy = true;
    try {
      await this.retryPendingJobs();
      const resp = await this.apiClient.getJobs();
      if (resp.paused) {
        this.setRemotePaused(true);
        return;
      }
      if (Array.isArray(resp.commands) && this.onCommand) {
        for (const cmd of resp.commands) {
          try {
            await this.onCommand(cmd);
          } catch (cmdErr) {
            logger.error('Failed to execute polled agent command', {
              type: cmd?.type,
              error: cmdErr.message,
            });
          }
        }
      }
      const jobs = resp.jobs || [];
      for (const job of jobs) {
        if (this.paused) break;
        await this.executeSingleJob(job);
      }
    } catch (err) {
      logger.error('Error polling/processing print jobs', { error: err.message });
    } finally {
      this.busy = false;
    }
  }

  async executeSingleJob(jobSummary) {
    const jobId = jobSummary.id;
    // Prevent duplicate local execution if stateStore already tracks it
    if (this.stateStore.getJob(jobId)) {
      logger.warn('Skipping job already tracked in local state store', { jobId });
      return;
    }

    let claimedJob;
    try {
      const claimResp = await this.apiClient.claimJob(jobId);
      claimedJob = claimResp.job;
    } catch (err) {
      if (err.status === 409) {
        logger.info('Job already claimed by another worker/poll', { jobId });
        return;
      }
      throw err;
    }

    let localPdfPath = null;
    this.activeJobIds.add(jobId);
    this.stateStore.setJobPhase(jobId, 'claimed', { jobNumber: claimedJob.jobNumber });

    let finalized = false;
    let spooled = false;
    let targetPrinterName = claimedJob.windowsPrinterName || null;
    let terminalPayload = null;
    let statusChain = Promise.resolve();

    const queueStatusReport = (payload) => {
      statusChain = statusChain
        .then(() => {
          if (finalized) return null;
          return this.apiClient.updateJobStatus(jobId, payload);
        })
        .catch((statusErr) => {
          logger.warn('Non-fatal job status update failed', {
            jobId,
            status: payload?.status,
            error: statusErr.message,
          });
        });
      return statusChain;
    };

    try {
      localPdfPath = resolveSafeJobPdfPath(this.workDir, jobId, claimedJob.jobNumber);
      this.activePdfPaths.add(localPdfPath);
      this.stateStore.setJobPhase(jobId, 'claimed', {
        jobNumber: claimedJob.jobNumber,
        localPdfPath,
      });

      // 1. Download PDF concurrently with reporting 'downloading' & resolving printer capabilities
      queueStatusReport({ status: 'downloading' });
      const downloadAbort = new AbortController();
      const downloadControl = { cancelled: false, signal: downloadAbort.signal };
      const downloadPromise = this.downloadWithRetry(
        jobId,
        localPdfPath,
        claimedJob.fileChecksum,
        downloadControl
      );
      const resolvePromise = this.resolvePrintersForValidation(claimedJob).catch((resolveErr) => {
        downloadControl.cancelled = true;
        downloadAbort.abort(resolveErr);
        throw resolveErr;
      });
      const [downloadResult, resolveResult] = await Promise.allSettled([
        downloadPromise,
        resolvePromise,
      ]);
      if (resolveResult.status === 'rejected') {
        throw resolveResult.reason;
      }
      if (downloadResult.status === 'rejected') {
        throw downloadResult.reason;
      }
      const discoveredPrinters = resolveResult.value;
      this.stateStore.setJobPhase(jobId, 'downloaded', { localPdfPath });

      // 2. Validate Windows printer & driver capabilities right before spooling
      const validation = validatePrinterAndCapabilities(claimedJob, discoveredPrinters);
      if (!validation.ok) {
        finalized = true;
        await statusChain;
        await this.acknowledgeTerminalStatus(
          jobId,
          {
            status: 'failed',
            errorCode: validation.errorCode,
            errorMessage: validation.errorMessage,
          },
          { targetPrinterName, localPdfPath }
        );
        return;
      }

      targetPrinterName = validation.printer.windowsPrinterName;
      const ignoreOfflineStatus = Boolean(claimedJob.instructions?.ignoreOfflineStatus);

      // If admin enabled Force Online / Ignore Offline and Windows still flags WorkOffline,
      // clear WorkOffline best-effort before spooling so Windows releases the job immediately.
      if (
        ignoreOfflineStatus &&
        validation.printer.status === 'offline' &&
        this.spooler &&
        typeof this.spooler.controlWindowsPrinter === 'function'
      ) {
        try {
          await this.spooler.controlWindowsPrinter({
            windowsPrinterName: targetPrinterName,
            action: 'set_online',
          });
        } catch (clearErr) {
          logger.warn('Best-effort clear WorkOffline before print failed (continuing)', {
            jobId,
            printer: targetPrinterName,
            error: clearErr.message,
          });
        }
      }

      // 3. Mark spooling in persistent local store (crash safety)
      this.stateStore.setJobPhase(jobId, 'spooling', { targetPrinterName, localPdfPath });
      queueStatusReport({ status: 'spooling' });

      // 4. Snapshot pre-existing spooler jobs (non-fatal) before invoking SumatraPDF
      let preExistingJobIds = new Set();
      if (this.spooler && typeof this.spooler.getSpoolerJobs === 'function') {
        try {
          const existing = await this.spooler.getSpoolerJobs(targetPrinterName);
          preExistingJobIds = new Set((existing || []).map((j) => j.Id));
        } catch (spoolErr) {
          logger.warn('Pre-print spooler job snapshot failed (continuing)', {
            jobId,
            printer: targetPrinterName,
            error: spoolErr.message,
          });
        }
      }

      // 5. Invoke SumatraPDF & monitor Windows Spooler completion concurrently
      logger.info(`[FAST-PATH] Sending job ${claimedJob.jobNumber} directly to Windows spooler via SumatraPDF...`, {
        jobId,
        printer: targetPrinterName,
      });
      const printStartTime = Date.now();
      const printPromise = this.printRunner.runSumatraPrint({
        windowsPrinterName: targetPrinterName,
        pdfPath: localPdfPath,
        instructions: claimedJob.instructions,
      });

      if (this.spooler && typeof this.spooler.trackSpoolerCompletion === 'function') {
        const spoolResult = await this.spooler.trackSpoolerCompletion({
          windowsPrinterName: targetPrinterName,
          preExistingJobIds,
          timeoutMs: config.spoolTimeoutMs,
          printPromise,
          ignoreOfflineStatus,
          onSpoolerJobDetected: async (spoolerJobId) => {
            spooled = true;
            this.stateStore.setJobPhase(jobId, 'spooled', {
              targetPrinterName,
              localPdfPath,
              spoolerJobId,
            });
          },
        });

        const spoolMs = Date.now() - printStartTime;
        logger.info(`[FAST-PATH] Job ${claimedJob.jobNumber} spool tracking finished in ${spoolMs}ms`, {
          jobId,
          printer: targetPrinterName,
          outcome: spoolResult?.outcome,
          spoolerJobId: spoolResult?.spoolerJobId ?? null,
        });

        if (spoolResult?.outcome === 'completed') {
          spooled = true;
          terminalPayload = spoolResult.spoolerJobId
            ? { status: 'completed', spoolerJobId: spoolResult.spoolerJobId }
            : { status: 'completed' };
        } else if (spoolResult?.outcome === 'uncertain') {
          spooled = true;
          terminalPayload = {
            status: 'uncertain',
            spoolerJobId: spoolResult.spoolerJobId || null,
            errorCode: spoolResult.errorCode || 'SPOOLER_UNCERTAIN',
            errorMessage: spoolResult.errorMessage || 'Spooler outcome uncertain; manual check required.',
            requiresManualRecovery: true,
          };
        } else {
          terminalPayload = {
            status: 'failed',
            spoolerJobId: spoolResult?.spoolerJobId || null,
            errorCode: spoolResult?.errorCode || 'SPOOLER_JOB_ERROR',
            errorMessage: spoolResult?.errorMessage || 'Windows Spooler reported a print failure.',
          };
        }
      } else {
        await printPromise;
        spooled = true;
        const spoolMs = Date.now() - printStartTime;
        logger.info(`[FAST-PATH] Job ${claimedJob.jobNumber} spooled to Windows in ${spoolMs}ms`, {
          jobId,
          printer: targetPrinterName,
        });
        terminalPayload = { status: 'completed' };
      }

      if (spooled) {
        this.stateStore.setJobPhase(jobId, 'spooled', { targetPrinterName, localPdfPath });
      }

      // 6. Stop any queued intermediate status updates and flush in-flight one BEFORE
      // sending terminal status so 'spooling'/'downloading' can never overwrite 'completed'.
      finalized = true;
      await statusChain;
      await this.acknowledgeTerminalStatus(jobId, terminalPayload, { targetPrinterName, localPdfPath });
    } catch (err) {
      finalized = true;
      await statusChain;
      logger.error('Print job execution encountered an error', {
        jobId,
        jobNumber: claimedJob.jobNumber,
        spooled,
        code: err.code,
        error: err.message,
      });

      if (spooled) {
        // NEVER report 'failed' after spooling succeeded (prevents duplicate prints),
        // and NEVER falsely report 'completed' if tracking threw before terminalPayload was determined!
        const postSpoolPayload = terminalPayload || {
          status: 'uncertain',
          errorCode: err.code || 'SPOOLER_TRACKING_ERROR',
          errorMessage: `Spooler tracking encountered an error after job entered Windows spooler: ${err.message}`,
          requiresManualRecovery: true,
        };
        await this.acknowledgeTerminalStatus(jobId, postSpoolPayload, { targetPrinterName, localPdfPath });
      } else {
        await this.acknowledgeTerminalStatus(
          jobId,
          {
            status: 'failed',
            errorCode: err.code || 'AGENT_EXECUTION_ERROR',
            errorMessage: err.message,
          },
          { targetPrinterName, localPdfPath }
        );
      }
    } finally {
      this.activeJobIds.delete(jobId);
      if (localPdfPath) {
        this.activePdfPaths.delete(localPdfPath);
        await this.safeUnlink(localPdfPath);
      }
    }
  }

  async downloadWithRetry(jobId, destPath, expectedChecksum, control = null) {
    let lastErr;
    const maxRetries = Math.max(1, Number(config.maxDownloadRetries) || 3);
    for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
      if (control?.cancelled) {
        const cancelErr = new Error('Download cancelled after printer inspection failure');
        cancelErr.code = 'DOWNLOAD_CANCELLED';
        throw cancelErr;
      }
      try {
        const downloadInfo = await this.apiClient.downloadJobFile(
          jobId,
          destPath,
          35000,
          control?.signal || null
        );
        if (control?.cancelled) {
          await this.safeUnlink(destPath);
          const cancelErr = new Error('Download cancelled after printer inspection failure');
          cancelErr.code = 'DOWNLOAD_CANCELLED';
          throw cancelErr;
        }
        const headerChecksum = downloadInfo?.expectedChecksum || null;

        if (expectedChecksum && headerChecksum) {
          if (String(expectedChecksum).toLowerCase() !== String(headerChecksum).toLowerCase()) {
            const err = new Error(
              `Job checksum header mismatch (job=${expectedChecksum}, header=${headerChecksum})`
            );
            err.code = 'CHECKSUM_MISMATCH';
            throw err;
          }
        }

        const checksumToVerify = expectedChecksum || headerChecksum;
        const check = await verifyFileChecksum(destPath, checksumToVerify);
        if (!check.match) {
          const err = new Error(
            `Downloaded PDF SHA-256 checksum mismatch (expected ${check.expected}, got ${check.actual})`
          );
          err.code = 'CHECKSUM_MISMATCH';
          throw err;
        }
        return;
      } catch (err) {
        lastErr = err;
        await this.safeUnlink(destPath);
        if (control?.cancelled || err.code === 'DOWNLOAD_CANCELLED') {
          throw err;
        }
        logger.warn(`Download/checksum attempt ${attempt}/${maxRetries} failed for job ${jobId}`, {
          error: err.message,
          code: err.code,
        });
        if (err.code === 'PDF_TOO_LARGE') {
          // Non-retryable size limit violation
          throw err;
        }
        if (attempt < maxRetries && this.retryBaseDelayMs > 0) {
          await sleep(this.retryBaseDelayMs * Math.pow(2, attempt - 1));
        }
      }
    }
    throw lastErr;
  }
}

JobProcessor.resolveSafeJobPdfPath = resolveSafeJobPdfPath;

module.exports = JobProcessor;

