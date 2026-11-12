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
    printRunner = sumatraRunner,
    spooler = windowsSpooler,
    onCommand = null,
  }) {
    this.apiClient = apiClient;
    this.stateStore = stateStore;
    this.inspectPrinters = inspectPrinters;
    this.printRunner = printRunner;
    this.spooler = spooler;
    this.onCommand = onCommand;
    this.busy = false;
    this.paused = false;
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

    try {
      // 1. Download PDF with safe pre-spool retries
      await this.apiClient.updateJobStatus(jobId, { status: 'downloading' });
      await this.downloadWithRetry(jobId, localPdfPath, claimedJob.fileChecksum);
      this.stateStore.setJobPhase(jobId, 'downloaded', { localPdfPath });

      // 2. Inspect actual Windows printers & capabilities right before spooling
      const discoveredPrinters = await this.inspectPrinters();
      const validation = validatePrinterAndCapabilities(claimedJob, discoveredPrinters);
      if (!validation.ok) {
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

      // 4. Mark spooling in persistent store BEFORE invoking CLI (crash safety)
      this.stateStore.setJobPhase(jobId, 'spooling', { targetPrinterName });
      await this.apiClient.updateJobStatus(jobId, { status: 'spooling' });

      await this.printRunner.runSumatraPrint({
        windowsPrinterName: targetPrinterName,
        pdfPath: localPdfPath,
        instructions: claimedJob.instructions,
      });
      this.stateStore.setJobPhase(jobId, 'spooled', { targetPrinterName });

      // 5. Monitor actual Windows Print Spooler outcome
      const outcome = await this.spooler.trackSpoolerCompletion({
        windowsPrinterName: targetPrinterName,
        preExistingJobIds: preIds,
        timeoutMs: config.spoolTimeoutMs,
        onSpoolerJobDetected: async (spoolerJobId) => {
          await this.apiClient.updateJobStatus(jobId, {
            status: 'printing',
            spoolerJobId,
          });
        },
      });

      if (outcome.outcome === 'completed') {
        await this.apiClient.updateJobStatus(jobId, {
          status: 'completed',
          spoolerJobId: outcome.spoolerJobId,
        });
      } else if (outcome.outcome === 'uncertain') {
        await this.apiClient.updateJobStatus(jobId, {
          status: 'uncertain',
          spoolerJobId: outcome.spoolerJobId,
          errorCode: outcome.errorCode,
          errorMessage: outcome.errorMessage,
          requiresManualRecovery: true,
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
        .catch(() => {});
    } finally {
      this.stateStore.clearJob(jobId);
      await fsp.unlink(localPdfPath).catch(() => {});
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

