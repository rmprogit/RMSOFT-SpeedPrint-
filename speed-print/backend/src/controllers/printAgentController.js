const fs = require('fs');
const { z } = require('zod');
const db = require('../config/database');
const env = require('../config/env');
const logger = require('../config/logger');
const documentStorageService = require('../services/documentStorageService');
const queueService = require('../services/queueService');
const retentionService = require('../services/retentionService');
const { logPrintEvent } = require('../services/auditService');
const { invalidatePublicSessionCache } = require('./customerController');

function parsePositiveIntId(raw, label = 'ID') {
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0) {
    const err = new Error(`Invalid ${label}`);
    err.statusCode = 400;
    err.code = 'INVALID_ID';
    throw err;
  }
  return num;
}

const heartbeatSchema = z.object({
  hostname: z.string().max(120).optional(),
  appVersion: z.string().max(32).optional(),
  printers: z
    .array(
      z.object({
        windowsPrinterName: z.string().min(1).max(200),
        driverName: z.string().max(200).optional().nullable(),
        portName: z.string().max(300).optional().nullable(),
        status: z.enum(['online', 'offline', 'paused', 'error', 'paper_out', 'jam', 'unknown']),
        statusMessage: z.string().max(255).optional().nullable(),
        supportsColor: z.boolean().optional(),
        supportsDuplex: z.boolean().optional(),
        supportedPaperSizes: z.array(z.string()).optional(),
        capabilities: z.record(z.any()).optional().nullable(),
      })
    )
    .optional(),
});

const statusUpdateSchema = z.object({
  status: z.enum(['downloading', 'spooling', 'printing', 'completed', 'failed', 'uncertain']),
  spoolerJobId: z.number().int().positive().optional().nullable(),
  errorCode: z.string().max(80).optional().nullable(),
  errorMessage: z.string().max(500).optional().nullable(),
  requiresManualRecovery: z.boolean().optional(),
  details: z.record(z.any()).optional().nullable(),
});

async function heartbeat(req, res, next) {
  try {
    const body = heartbeatSchema.parse(req.body || {});
    const hbUpdatePromise = db.query(
      `UPDATE printer_agents
       SET hostname = COALESCE(?, hostname),
           app_version = COALESCE(?, app_version),
           discovered_printers_json = COALESCE(?, discovered_printers_json),
           last_ip = ?,
           last_heartbeat_at = NOW()
       WHERE id = ?`,
      [
        body.hostname || null,
        body.appVersion || null,
        Array.isArray(body.printers) ? JSON.stringify(body.printers) : null,
        req.ip || null,
        req.agent.id,
      ]
    );

    if (Array.isArray(body.printers) && body.printers.length > 0) {
      const [, dbPrinters] = await Promise.all([
        hbUpdatePromise,
        db.query(`SELECT id, windows_printer_name, status, capabilities_json FROM printers`),
      ]);
      const byName = new Map(
        dbPrinters.map((row) => [String(row.windows_printer_name || '').trim().toLowerCase(), row])
      );

      const updateTasks = [];
      let anyStatusChanged = false;
      for (const p of body.printers) {
        const existingRow = byName.get(String(p.windowsPrinterName || '').trim().toLowerCase());
        if (existingRow) {
          let existingCaps = existingRow.capabilities_json;
          if (typeof existingCaps === 'string') {
            try {
              existingCaps = JSON.parse(existingCaps);
            } catch {
              existingCaps = {};
            }
          }
          if (!existingCaps || typeof existingCaps !== 'object') {
            existingCaps = {};
          }

          // Merge incoming hardware capabilities while strictly preserving admin-configured printProfile
          let mergedCaps = null;
          if (p.capabilities) {
            mergedCaps = {
              ...existingCaps,
              ...p.capabilities,
              ...(existingCaps.printProfile ? { printProfile: existingCaps.printProfile } : {}),
            };
          }

          // Respect per-printer Force Online / Ignore Windows Offline setting for drivers (e.g. Canon/Epson USB/HTTP)
          // that falsely report WorkOffline=true even while online and printing.
          const ignoreOfflineStatus = Boolean(existingCaps.printProfile?.ignoreOfflineStatus);
          const effectiveStatus =
            ignoreOfflineStatus && p.status === 'offline' ? 'online' : p.status;
          const effectiveStatusMessage =
            ignoreOfflineStatus && p.status === 'offline'
              ? 'Ready (Windows offline check bypassed)'
              : p.statusMessage || null;

          if (existingRow.status !== effectiveStatus) {
            anyStatusChanged = true;
          }

          // Preserve admin-configured capabilities (supports_color, supports_duplex, supported_paper_sizes)
          // rather than clobbering manual admin settings on every 15s heartbeat.
          updateTasks.push(
            db.query(
              `UPDATE printers
               SET driver_name = COALESCE(?, driver_name),
                   port_name = COALESCE(?, port_name),
                   status = ?,
                   status_message = ?,
                   capabilities_json = COALESCE(?, capabilities_json),
                   last_checked_at = NOW()
               WHERE id = ?`,
              [
                p.driverName || null,
                p.portName ? String(p.portName).slice(0, 120) : null,
                effectiveStatus,
                effectiveStatusMessage,
                mergedCaps ? JSON.stringify(mergedCaps) : null,
                existingRow.id,
              ]
            )
          );
        }
      }
      if (updateTasks.length > 0) {
        await Promise.all(updateTasks);
      }
      if (anyStatusChanged) {
        invalidatePublicSessionCache();
      }
    } else {
      await hbUpdatePromise;
    }

    return res.json({
      ok: true,
      agentId: req.agent.id,
      agentCode: req.agent.agent_code,
      paused: Boolean(req.agent.is_paused || req.agent.status === 'paused'),
      status: req.agent.status,
    });
  } catch (err) {
    return next(err);
  }
}

async function listAvailableJobs(req, res, next) {
  try {
    if (req.agent.is_paused || req.agent.status === 'paused') {
      return res.json({ paused: true, jobs: [] });
    }

    const [jobs, cmdRows] = await Promise.all([
      db.query(
        `SELECT j.id, j.queue_id, j.order_id, j.printer_id, j.job_number,
                j.file_checksum, j.instructions_json, j.status, j.created_at,
                o.order_number, o.payment_status,
                p.printer_code, p.display_name AS printer_display_name, p.windows_printer_name,
                q.priority, q.is_reprint
         FROM print_jobs j
         JOIN print_queue q ON q.id = j.queue_id
         JOIN print_orders o ON o.id = j.order_id
         JOIN printers p ON p.id = j.printer_id
         WHERE j.status = 'pending'
           AND q.status = 'queued'
           AND o.payment_status = 'paid'
           AND p.is_enabled = 1
         ORDER BY q.priority ASC, q.scheduled_at ASC, j.id ASC
         LIMIT 20`
      ),
      db.query(
        `SELECT setting_value FROM system_settings WHERE setting_key = 'pending_agent_commands' LIMIT 1`
      ),
    ]);

    let commands = [];
    const rawCommands = cmdRows[0]?.setting_value ? String(cmdRows[0].setting_value).trim() : '';
    if (rawCommands && rawCommands !== '[]') {
      commands = await db.withTransaction(async (conn) => {
        const [locked] = await conn.execute(
          `SELECT setting_value FROM system_settings WHERE setting_key = 'pending_agent_commands' FOR UPDATE`
        );
        if (!locked.length || !locked[0].setting_value) return [];
        let list = [];
        try {
          const parsed = JSON.parse(locked[0].setting_value);
          if (Array.isArray(parsed)) list = parsed;
        } catch {
          list = [];
        }
        const cutoff = Date.now() - 5 * 60 * 1000;
        const fresh = list.filter((c) => new Date(c.createdAt || 0).getTime() >= cutoff);
        const mine = fresh.filter((c) => !c.agentId || Number(c.agentId) === Number(req.agent.id));
        const remaining = fresh.filter((c) => c.agentId && Number(c.agentId) !== Number(req.agent.id));
        if (mine.length > 0 || remaining.length !== list.length) {
          await conn.execute(
            `UPDATE system_settings SET setting_value = ? WHERE setting_key = 'pending_agent_commands'`,
            [JSON.stringify(remaining)]
          );
        }
        return mine;
      });
    }

    return res.json({
      paused: false,
      jobs: jobs.map((j) => ({
        ...j,
        instructions:
          typeof j.instructions_json === 'string' ? JSON.parse(j.instructions_json) : j.instructions_json,
      })),
      commands,
    });
  } catch (err) {
    return next(err);
  }
}

async function claimJob(req, res, next) {
  try {
    if (req.agent.is_paused || req.agent.status === 'paused') {
      return res.status(409).json({ error: 'AGENT_PAUSED', message: 'Print agent is currently paused' });
    }
    const jobId = parsePositiveIntId(req.params.jobId, 'jobId');

    const claimed = await db.withTransaction(async (conn) => {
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
      if (rows.length === 0) {
        const err = new Error('Print job not found');
        err.statusCode = 404;
        throw err;
      }
      const job = rows[0];

      if (job.payment_status !== 'paid') {
        const err = new Error('Cannot claim unpaid print job');
        err.statusCode = 403;
        err.code = 'UNPAID_JOB_BLOCKED';
        throw err;
      }
      if (!job.is_enabled) {
        const err = new Error('Target printer is disabled');
        err.statusCode = 409;
        err.code = 'PRINTER_DISABLED';
        throw err;
      }
      if (job.status !== 'pending' || job.queue_status !== 'queued') {
        const err = new Error(`Job already claimed or processed (status=${job.status})`);
        err.statusCode = 409;
        err.code = 'JOB_ALREADY_CLAIMED';
        throw err;
      }

      await conn.execute(
        `UPDATE print_jobs
         SET status = 'claimed', agent_id = ?, claimed_at = NOW()
         WHERE id = ?`,
        [req.agent.id, job.id]
      );
      await conn.execute(`UPDATE print_queue SET status = 'claimed' WHERE id = ?`, [job.queue_id]);

      await logPrintEvent({
        printJobId: job.id,
        orderId: job.order_id,
        printerId: job.printer_id,
        agentId: req.agent.id,
        eventType: 'JOB_CLAIMED',
        level: 'info',
        message: `Agent ${req.agent.agent_code} claimed job ${job.job_number}`,
        conn,
      });

      return {
        id: job.id,
        jobNumber: job.job_number,
        orderNumber: job.order_number,
        fileChecksum: job.file_checksum,
        windowsPrinterName: job.windows_printer_name,
        instructions:
          typeof job.instructions_json === 'string'
            ? JSON.parse(job.instructions_json)
            : job.instructions_json,
      };
    });

    return res.json({ claimed: true, job: claimed });
  } catch (err) {
    return next(err);
  }
}

async function downloadJobFile(req, res, next) {
  try {
    const jobId = parsePositiveIntId(req.params.jobId, 'jobId');
    const rows = await db.query(
      `SELECT j.*, o.payment_status, o.order_uuid,
              i.document_token, i.original_pdf_path, i.processed_pdf_path
       FROM print_jobs j
       JOIN print_orders o ON o.id = j.order_id
       LEFT JOIN print_queue q ON q.id = j.queue_id
       LEFT JOIN print_order_items i ON i.id = q.order_item_id
       WHERE j.id = ? LIMIT 1`,
      [jobId]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: 'JOB_NOT_FOUND', message: 'Print job not found' });
    }
    const job = rows[0];
    if (job.payment_status !== 'paid') {
      return res.status(403).json({ error: 'UNPAID_JOB_BLOCKED', message: 'Order payment is not verified' });
    }
    if (job.agent_id !== req.agent.id) {
      return res.status(403).json({ error: 'JOB_NOT_CLAIMED_BY_AGENT', message: 'Job is not claimed by this agent' });
    }

    const isExtractedProcessed =
      Boolean(job.processed_pdf_path) && job.processed_pdf_path !== job.original_pdf_path;
    const primaryDocKey = isExtractedProcessed
      ? job.document_token
        ? `processed:${job.document_token}`
        : job.order_uuid
          ? `processed:${job.order_uuid}`
          : null
      : job.document_token
        ? `upload:${job.document_token}`
        : job.order_uuid
          ? `processed:${job.order_uuid}`
          : null;
    const fallbackDocKeys = [
      job.document_token ? `processed:${job.document_token}` : null,
      job.order_uuid ? `processed:${job.order_uuid}` : null,
      job.document_token ? `upload:${job.document_token}` : null,
    ].filter(Boolean);

    // On Vercel serverless, send directly from Buffer to avoid filling ephemeral /tmp across warm invocations
    if (env.isVercel) {
      const buf = await documentStorageService.readStoredDocumentBuffer({
        filePath: job.file_path,
        docKey: primaryDocKey,
        fallbackDocKeys,
      });
      if (!buf) {
        return res.status(410).json({ error: 'FILE_MISSING', message: 'Print PDF file is missing on server' });
      }
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Length', buf.length);
      res.setHeader('X-File-Checksum', job.file_checksum);
      res.setHeader('Cache-Control', 'no-store');
      return res.send(buf);
    }

    const resolvedPath = job.file_path
      ? await documentStorageService.ensureLocalDocument({
        filePath: job.file_path,
        docKey: primaryDocKey,
        fallbackDocKeys,
        kind: isExtractedProcessed ? 'processed' : 'upload',
      })
      : null;
    if (!resolvedPath || !fs.existsSync(resolvedPath)) {
      return res.status(410).json({ error: 'FILE_MISSING', message: 'Print PDF file is missing on server' });
    }

    const stat = fs.statSync(resolvedPath);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Length', stat.size);
    res.setHeader('X-File-Checksum', job.file_checksum);
    res.setHeader('Cache-Control', 'no-store');
    const stream = fs.createReadStream(resolvedPath);
    stream.on('error', (streamErr) => {
      if (!res.headersSent) return next(streamErr);
      res.destroy(streamErr);
    });
    return stream.pipe(res);
  } catch (err) {
    return next(err);
  }
}

async function updateJobStatus(req, res, next) {
  try {
    const jobId = parsePositiveIntId(req.params.jobId, 'jobId');
    const body = statusUpdateSchema.parse(req.body);

    const updated = await db.withTransaction(async (conn) => {
      const [rows] = await conn.execute(
        `SELECT j.*, q.reprint_log_id
         FROM print_jobs j
         LEFT JOIN print_queue q ON q.id = j.queue_id
         WHERE j.id = ?
         FOR UPDATE`,
        [jobId]
      );
      if (rows.length === 0) {
        const err = new Error('Print job not found');
        err.statusCode = 404;
        throw err;
      }
      const job = rows[0];
      // Strictly require this exact agent to have claimed the job (blocks updating unclaimed jobs too)
      if (!job.agent_id || job.agent_id !== req.agent.id) {
        const err = new Error('Print job is not claimed by this agent');
        err.statusCode = 403;
        throw err;
      }

      // Monotonic status guard: never let late/out-of-order intermediate status updates
      // overwrite a completed or failed job (prevents async race conditions from reverting
      // completed jobs back to 'printing' or 'spooling').
      const statusRank = {
        pending: 0,
        claimed: 1,
        downloading: 2,
        spooling: 3,
        printing: 4,
        uncertain: 5,
        completed: 6,
        failed: 6,
      };
      const currentStatus = String(job.status || '');
      const incomingStatus = String(body.status || '');
      const isTerminal =
        currentStatus === 'completed' || currentStatus === 'failed' || currentStatus === 'cancelled';
      const isStaleBackward =
        isTerminal ||
        (statusRank[incomingStatus] !== undefined &&
          statusRank[currentStatus] !== undefined &&
          statusRank[incomingStatus] < statusRank[currentStatus]);

      if (isStaleBackward) {
        return {
          jobId: job.id,
          status: currentStatus,
          orderId: job.order_id,
          ignoredStaleUpdate: true,
        };
      }

      const requiresRecovery =
        typeof body.requiresManualRecovery === 'boolean'
          ? body.requiresManualRecovery
          : body.status === 'uncertain';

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
          body.status,
          body.spoolerJobId ?? null,
          body.errorCode || null,
          body.errorMessage || null,
          requiresRecovery ? 1 : 0,
          body.status,
          body.status,
          job.id,
        ]
      );

      let queueStatus = 'claimed';
      let orderStatus = 'printing';
      if (body.status === 'printing' || body.status === 'spooling') {
        queueStatus = 'printing';
        orderStatus = 'printing';
      } else if (body.status === 'completed') {
        queueStatus = 'completed';
        orderStatus = 'completed';
      } else if (body.status === 'failed') {
        queueStatus = 'failed';
        orderStatus = 'failed';
      } else if (body.status === 'uncertain') {
        queueStatus = 'uncertain';
        orderStatus = 'uncertain';
      }

      await conn.execute('UPDATE print_queue SET status = ? WHERE id = ?', [queueStatus, job.queue_id]);
      await queueService.syncOrderStatusFromJobsInTx(conn, job.order_id);

      // Update reprint_logs across ALL jobs belonging to the reprint (multi-file safe)
      if (job.reprint_log_id && (body.status === 'completed' || body.status === 'failed')) {
        const [repJobs] = await conn.execute(
          `SELECT j.status FROM print_jobs j JOIN print_queue q ON q.id = j.queue_id WHERE q.reprint_log_id = ?`,
          [job.reprint_log_id]
        );
        if (repJobs.length > 0 && repJobs.every((r) => r.status === 'completed')) {
          await conn.execute(`UPDATE reprint_logs SET status = 'completed' WHERE id = ?`, [job.reprint_log_id]);
        } else if (repJobs.some((r) => r.status === 'failed')) {
          await conn.execute(`UPDATE reprint_logs SET status = 'failed' WHERE id = ?`, [job.reprint_log_id]);
        }
      } else {
        await conn.execute(
          `UPDATE reprint_logs
           SET status = CASE
             WHEN ? = 'completed' THEN 'completed'
             WHEN ? = 'failed' THEN 'failed'
             ELSE status
           END
           WHERE new_job_id = ?`,
          [body.status, body.status, job.id]
        );
      }

      const level = body.status === 'failed' ? 'error' : body.status === 'uncertain' ? 'warn' : 'info';
      await logPrintEvent({
        printJobId: job.id,
        orderId: job.order_id,
        printerId: job.printer_id,
        agentId: req.agent.id,
        eventType: `JOB_${body.status.toUpperCase()}`,
        level,
        message: body.errorMessage || `Job ${job.job_number} transitioned to ${body.status}`,
        details: {
          spoolerJobId: body.spoolerJobId,
          errorCode: body.errorCode,
          ...(body.details || {}),
        },
        conn,
      });

      return { jobId: job.id, status: body.status, orderId: job.order_id };
    });

    // Do NOT purge order PDFs immediately on completion — retain them until the
    // scheduled retention cleanup window (paid_retention_hours) so reprints and
    // jam recovery remain possible and completion latency stays minimal.

    return res.json({ ok: true, ...updated });
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  heartbeat,
  listAvailableJobs,
  claimJob,
  downloadJobFile,
  updateJobStatus,
};

