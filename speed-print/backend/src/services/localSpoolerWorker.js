const fs = require('fs');
const db = require('../config/database');
const logger = require('../config/logger');
const localPrinterService = require('./localPrinterService');
const queueService = require('./queueService');
const documentStorageService = require('./documentStorageService');
const retentionService = require('./retentionService');
const agentSocket = require('../ws/agentSocket');
const { logPrintEvent } = require('./auditService');

let pollTimer = null;
let busy = false;
let jobAvailableListener = null;

const TERMINAL_JOB_STATUSES = new Set(['completed', 'failed', 'cancelled']);

async function claimPendingJobLocally(jobId) {
  return db.withTransaction(async (conn) => {
    const [rows] = await conn.execute(
      `SELECT j.*, q.status AS queue_status, o.payment_status, o.order_number,
              p.windows_printer_name, p.printer_type, p.is_enabled
       FROM print_jobs j
       JOIN print_queue q ON q.id = j.queue_id
       JOIN print_orders o ON o.id = j.order_id
       JOIN printers p ON p.id = j.printer_id
       WHERE j.id = ?
       FOR UPDATE`,
      [jobId]
    );
    if (rows.length === 0) return null;
    const job = rows[0];
    if (job.payment_status !== 'paid' || !job.is_enabled) return null;
    if (job.status !== 'pending' || job.queue_status !== 'queued') return null;

    await conn.execute(`UPDATE print_jobs SET status = 'claimed', claimed_at = NOW() WHERE id = ?`, [job.id]);
    await conn.execute(`UPDATE print_queue SET status = 'claimed' WHERE id = ?`, [job.queue_id]);

    await logPrintEvent({
      printJobId: job.id,
      orderId: job.order_id,
      printerId: job.printer_id,
      eventType: 'JOB_CLAIMED_LOCAL_HOST',
      level: 'info',
      message: `Local Server Spooler Worker claimed job ${job.job_number}`,
      conn,
    });
    return job;
  });
}

async function finalizeLocalJobStatus(job, status, extra = {}) {
  await db.withTransaction(async (conn) => {
    const [locked] = await conn.execute(
      `SELECT j.status, q.reprint_log_id
       FROM print_jobs j
       LEFT JOIN print_queue q ON q.id = j.queue_id
       WHERE j.id = ?
       FOR UPDATE`,
      [job.id]
    );
    if (!locked.length) return;
    const currentStatus = locked[0].status;
    // Monotonic guard: never allow intermediate statuses to overwrite a terminal status
    if (TERMINAL_JOB_STATUSES.has(currentStatus)) {
      return;
    }

    const requiresRecovery = status === 'uncertain' ? 1 : 0;
    await conn.execute(
      `UPDATE print_jobs
       SET status = ?,
           spooler_job_id = COALESCE(?, spooler_job_id),
           error_code = ?,
           error_message = ?,
           requires_manual_recovery = ?,
           spooled_at = IF(? IN ('spooling', 'printing') AND spooled_at IS NULL, NOW(), spooled_at),
           completed_at = IF(? = 'completed', NOW(), completed_at)
       WHERE id = ?`,
      [
        status,
        extra.spoolerJobId ?? null,
        extra.errorCode || null,
        extra.errorMessage || null,
        requiresRecovery,
        status,
        status,
        job.id,
      ]
    );

    const queueStatus =
      status === 'printing' || status === 'spooling'
        ? 'printing'
        : status === 'completed'
          ? 'completed'
          : status === 'failed'
            ? 'failed'
            : status === 'uncertain'
              ? 'uncertain'
              : 'claimed';

    await conn.execute('UPDATE print_queue SET status = ? WHERE id = ?', [queueStatus, job.queue_id]);
    await queueService.syncOrderStatusFromJobsInTx(conn, job.order_id);

    const reprintLogId = locked[0].reprint_log_id;
    if (reprintLogId && (status === 'completed' || status === 'failed')) {
      const [repJobs] = await conn.execute(
        `SELECT j.status FROM print_jobs j JOIN print_queue q ON q.id = j.queue_id WHERE q.reprint_log_id = ?`,
        [reprintLogId]
      );
      if (repJobs.length > 0 && repJobs.every((r) => r.status === 'completed')) {
        await conn.execute(`UPDATE reprint_logs SET status = 'completed' WHERE id = ?`, [reprintLogId]);
      } else if (repJobs.some((r) => r.status === 'failed')) {
        await conn.execute(`UPDATE reprint_logs SET status = 'failed' WHERE id = ?`, [reprintLogId]);
      }
    } else if (status === 'completed' || status === 'failed') {
      await conn.execute(`UPDATE reprint_logs SET status = ? WHERE new_job_id = ?`, [status, job.id]);
    }

    await logPrintEvent({
      printJobId: job.id,
      orderId: job.order_id,
      printerId: job.printer_id,
      eventType: `LOCAL_JOB_${status.toUpperCase()}`,
      level: status === 'failed' ? 'error' : status === 'uncertain' ? 'warn' : 'info',
      message: extra.errorMessage || `Local Server Spooler transitioned ${job.job_number} -> ${status}`,
      details: extra,
      conn,
    });
  });

  // Retain completed order PDFs until paid_retention_hours cleanup so reprints/recovery work.
}

async function processLocalQueueTick() {
  if (busy || process.platform !== 'win32') return;
  busy = true;
  try {
    const settings = await localPrinterService.getPrintSettingsMap();
    if (!settings.directSpoolerEnabled || settings.printExecutionMode === 'agent_only') {
      return;
    }

    // In hybrid mode, let connected WS OR active HTTP-polling Print Agents pick up jobs first unless direct_local is chosen
    if (settings.printExecutionMode === 'hybrid') {
      if (agentSocket.getConnectedAgentIds().length > 0) {
        return;
      }
      const httpAgentRows = await db.query(
        `SELECT 1 FROM printer_agents
         WHERE status = 'active' AND is_paused = 0
           AND last_heartbeat_at >= TIMESTAMPADD(SECOND, -45, NOW())
         LIMIT 1`
      );
      if (httpAgentRows.length > 0) {
        return;
      }
    }

    const pending = await db.query(
      `SELECT j.id
       FROM print_jobs j
       JOIN print_queue q ON q.id = j.queue_id
       JOIN print_orders o ON o.id = j.order_id
       JOIN printers p ON p.id = j.printer_id
       WHERE j.status = 'pending'
         AND q.status = 'queued'
         AND o.payment_status = 'paid'
         AND p.is_enabled = 1
       ORDER BY q.priority ASC, q.scheduled_at ASC, j.id ASC
       LIMIT 5`
    );

    for (const row of pending) {
      const job = await claimPendingJobLocally(row.id);
      if (!job) continue;

      const instructions =
        typeof job.instructions_json === 'string' ? JSON.parse(job.instructions_json) : job.instructions_json;

      let spooled = false;
      try {
        let localFilePath = job.file_path;
        if (!localFilePath || !fs.existsSync(localFilePath)) {
          const itemRows = await db.query(
              `SELECT o.order_uuid, i.document_token, i.original_pdf_path, i.processed_pdf_path
             FROM print_jobs j
             JOIN print_orders o ON o.id = j.order_id
             LEFT JOIN print_queue q ON q.id = j.queue_id
             LEFT JOIN print_order_items i ON i.id = q.order_item_id
             WHERE j.id = ?
             LIMIT 1`,
              [job.id]
            );
          const meta = itemRows[0] || {};
          const isExtractedProcessed =
            Boolean(meta.processed_pdf_path) && meta.processed_pdf_path !== meta.original_pdf_path;
          localFilePath = await documentStorageService.ensureLocalDocument({
            filePath: job.file_path,
            docKey: isExtractedProcessed
              ? meta.document_token
                ? `processed:${meta.document_token}`
                : meta.order_uuid
                  ? `processed:${meta.order_uuid}`
                  : null
              : meta.document_token
                ? `upload:${meta.document_token}`
                : meta.order_uuid
                  ? `processed:${meta.order_uuid}`
                  : null,
            fallbackDocKeys: [
              meta.document_token ? `processed:${meta.document_token}` : null,
              meta.order_uuid ? `processed:${meta.order_uuid}` : null,
              meta.document_token ? `upload:${meta.document_token}` : null,
            ].filter(Boolean),
            kind: isExtractedProcessed ? 'processed' : 'upload',
          });
        }
        if (!localFilePath || !fs.existsSync(localFilePath)) {
          await finalizeLocalJobStatus(job, 'failed', {
            errorCode: 'FILE_MISSING',
            errorMessage: 'Processed PDF file missing on server',
          });
          continue;
        }

        const preJobs = await localPrinterService.getSpoolerJobs(job.windows_printer_name);
        const preIds = new Set(preJobs.map((p) => p.Id));

        await finalizeLocalJobStatus(job, 'spooling');
        const trackController = new AbortController();
        const printPromise = localPrinterService.runLocalSumatraPrint({
          windowsPrinterName: job.windows_printer_name,
          pdfPath: localFilePath,
          instructions,
          configuredSumatraPath: settings.sumatraPdfPath,
          timeoutMs: settings.spoolTimeoutMs,
        });
        // Prevent unhandled rejection if trackSpoolerCompletion returns early on jam/paper_out while Sumatra exits later
        printPromise.catch(() => {});

        const outcome = await localPrinterService.trackSpoolerCompletion({
          windowsPrinterName: job.windows_printer_name,
          preExistingJobIds: preIds,
          timeoutMs: settings.spoolTimeoutMs,
          printPromise,
          signal: trackController.signal,
          ignoreOfflineStatus: Boolean(instructions?.ignoreOfflineStatus),
          onSpoolerJobDetected: async (spoolerJobId) => {
            spooled = true;
            await finalizeLocalJobStatus(job, 'printing', { spoolerJobId });
          },
        });

        await finalizeLocalJobStatus(job, outcome.outcome, outcome);
      } catch (err) {
        logger.error('Local spooler job failed', { jobId: job.id, spooled, error: err.message });
        await finalizeLocalJobStatus(job, spooled ? 'uncertain' : 'failed', {
          errorCode: err.code || 'LOCAL_SPOOLER_ERROR',
          errorMessage: err.message,
        });
      }
    }
  } catch (err) {
    logger.warn('LocalSpoolerWorker tick error', { error: err.message });
  } finally {
    busy = false;
  }
}

function startLocalSpoolerWorker() {
  if (pollTimer || process.env.NODE_ENV === 'test') return;
  jobAvailableListener = () => {
    setTimeout(() => processLocalQueueTick(), 15);
  };
  queueService.queueEvents.on('job:available', jobAvailableListener);
  pollTimer = setInterval(processLocalQueueTick, 1500);
  pollTimer.unref();
}

function stopLocalSpoolerWorker() {
  if (jobAvailableListener) {
    queueService.queueEvents.off('job:available', jobAvailableListener);
    jobAvailableListener = null;
  }
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

module.exports = {
  startLocalSpoolerWorker,
  stopLocalSpoolerWorker,
  processLocalQueueTick,
};

