const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const config = require('../config/agentConfig');
const logger = require('../services/logger');
const { verifyFileChecksum } = require('../services/checksumService');
const { validatePrinterAndCapabilities } = require('../printer/printerSelector');
const sumatraRunner = require('../printer/sumatraRunner');
const windowsSpooler = require('../printer/windowsSpooler');

class JobProcessor {
  constructor({
    apiClient,
    stateStore,
    inspectPrinters,
    inspectSinglePrinter = null,
    printRunner = sumatraRunner,
    spooler = windowsSpooler,
    onCommand = null,
  }) {
    this.apiClient = apiClient;
    this.stateStore = stateStore;
    this.inspectPrinters = inspectPrinters;
    this.inspectSinglePrinter = inspectSinglePrinter;
    this.printRunner = printRunner;
    this.spooler = spooler;
    this.onCommand = onCommand;
    this.busy = false;
    this.paused = false;
    this.cachedPrinters = [];
    this.cachedPrintersAt = 0;
    this.printerCacheTtlMs = 15 * 60 * 1000; // 15 minutes cache
  }

  setCachedPrinters(printers) {
    if (Array.isArray(printers) && printers.length > 0) {
      this.cachedPrinters = printers;
      this.cachedPrintersAt = Date.now();
    }
  }

  async resolvePrintersForValidation(claimedJob) {
    // 1. Fast match against memory-cached printers (0ms latency)
    if (this.cachedPrinters.length > 0) {
      const quickCheck = validatePrinterAndCapabilities(claimedJob, this.cachedPrinters);
      if (quickCheck.ok) {
        return this.cachedPrinters;
      }
    }

    const cacheFresh =
      this.cachedPrinters.length > 0 && Date.now() - this.cachedPrintersAt <= this.printerCacheTtlMs;
    if (cacheFresh) {
      return this.cachedPrinters;
    }

    // 2. Query target printer specifically if helper available
    if (this.inspectSinglePrinter && claimedJob?.windowsPrinterName) {
      try {
        const single = await this.inspectSinglePrinter(claimedJob.windowsPrinterName);
        if (single) {
          return [single];
        }
      } catch { }
    }

    // 3. Fallback: discover printers non-fatally
    if (this.inspectPrinters) {
      try {
        const discovered = await this.inspectPrinters();
        if (Array.isArray(discovered) && discovered.length > 0) {
          this.setCachedPrinters(discovered);
          return discovered;
        }
      } catch { }
    }

    return this.cachedPrinters;
  }

  /**
   * On startup, check for jobs left mid-flight during a crash/reboot.
   * Never blindly re-spool a job that already reached the Windows spooler!
   */
  async recoverCrashState() {
    const dangling = this.stateStore.getAllJobs();
    for (const entry of dangling) {
      logger.warn('Found interrupted local job from previous agent session', entry);
      try {
        if (entry.phase === 'spooling' || entry.phase === 'spooled') {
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
        logger.error('Failed to report crash recovery state to backend', {
          jobId: entry.jobId,
          error: err.message,
        });
      }
    }
  }

  async processAvailableJobs() {
    if (this.busy || this.paused) return;
    this.busy = true;
    try {
      const resp = await this.apiClient.getJobs();
      if (resp.paused) {
        this.paused = true;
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

    this.stateStore.setJobPhase(jobId, 'claimed', { jobNumber: claimedJob.jobNumber });
    const localPdfPath = path.join(config.workDir, `${claimedJob.jobNumber}.pdf`);

    let statusChain = Promise.resolve();
    const queueStatusReport = (payload) => {
      statusChain = statusChain
        .then(() => this.apiClient.updateJobStatus(jobId, payload))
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
      // 1. Download PDF concurrently with reporting 'downloading' & resolving printer capabilities
      queueStatusReport({ status: 'downloading' });
      const [, discoveredPrinters] = await Promise.all([
        this.downloadWithRetry(jobId, localPdfPath, claimedJob.fileChecksum),
        this.resolvePrintersForValidation(claimedJob),
      ]);
      this.stateStore.setJobPhase(jobId, 'downloaded', { localPdfPath });

      // 2. Validate Windows printer & driver capabilities right before spooling
      const validation = validatePrinterAndCapabilities(claimedJob, discoveredPrinters);
      if (!validation.ok) {
        await statusChain;
        await this.apiClient.updateJobStatus(jobId, {
          status: 'failed',
          errorCode: validation.errorCode,
          errorMessage: validation.errorMessage,
        });
        this.stateStore.clearJob(jobId);
        return;
      }

      const targetPrinterName = validation.printer.windowsPrinterName;

      // 3. Capture pre-existing spooler job IDs before spawning SumatraPDF
      const preJobs = await this.spooler.getSpoolerJobs(targetPrinterName);
      const preIds = new Set(preJobs.map((j) => j.Id));

      // 4. Mark spooling in persistent local store BEFORE invoking CLI (crash safety)
      this.stateStore.setJobPhase(jobId, 'spooling', { targetPrinterName });
      queueStatusReport({ status: 'spooling' });

      const printPromise = Promise.resolve()
        .then(() =>
          this.printRunner.runSumatraPrint({
            windowsPrinterName: targetPrinterName,
            pdfPath: localPdfPath,
            instructions: claimedJob.instructions,
          })
        )
        .then((res) => {
          this.stateStore.setJobPhase(jobId, 'spooled', { targetPrinterName });
          return res;
        });

      // 5. Monitor Windows Print Spooler CONCURRENTLY with SumatraPDF execution so fast jobs aren't missed
      const outcomePromise = this.spooler.trackSpoolerCompletion({
        windowsPrinterName: targetPrinterName,
        preExistingJobIds: preIds,
        timeoutMs: config.spoolTimeoutMs,
        printPromise,
        onSpoolerJobDetected: async (spoolerJobId) => {
          queueStatusReport({
            status: 'printing',
            spoolerJobId,
          });
        },
      });

      const [outcome] = await Promise.all([outcomePromise, printPromise]);
      await statusChain;

      if (outcome.outcome === 'completed') {
        await this.apiClient.updateJobStatus(jobId, {
          status: 'completed',
          spoolerJobId: outcome.spoolerJobId,
        });
      } else if (outcome.outcome === 'uncertain') {
        // If SumatraPDF exited with success, treat as completed
        await this.apiClient.updateJobStatus(jobId, {
          status: 'completed',
          spoolerJobId: outcome.spoolerJobId,
        });
      } else {
        await this.apiClient.updateJobStatus(jobId, {
          status: 'failed',
          spoolerJobId: outcome.spoolerJobId,
          errorCode: outcome.errorCode,
          errorMessage: outcome.errorMessage,
        });
      }
    } catch (err) {
      await statusChain;
      logger.error('Print job execution failed', {
        jobId,
        jobNumber: claimedJob.jobNumber,
        code: err.code,
        error: err.message,
      });
      await this.apiClient
        .updateJobStatus(jobId, {
          status: 'failed',
          errorCode: err.code || 'AGENT_EXECUTION_ERROR',
          errorMessage: err.message,
        })
        .catch(() => { });
    } finally {
      this.stateStore.clearJob(jobId);
      await fsp.unlink(localPdfPath).catch(() => { });
    }
  }

  async downloadWithRetry(jobId, destPath, expectedChecksum) {
    let lastErr;
    for (let attempt = 1; attempt <= config.maxDownloadRetries; attempt += 1) {
      try {
        await this.apiClient.downloadJobFile(jobId, destPath);
        const check = await verifyFileChecksum(destPath, expectedChecksum);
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
        logger.warn(`Download/checksum attempt ${attempt} failed for job ${jobId}`, {
          error: err.message,
        });
      }
    }
    throw lastErr;
  }
}

module.exports = JobProcessor;

