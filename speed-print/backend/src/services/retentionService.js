const fsp = require('fs').promises;
const path = require('path');
const db = require('../config/database');
const env = require('../config/env');
const logger = require('../config/logger');
const documentStorageService = require('./documentStorageService');
const queueService = require('./queueService');

async function safeUnlink(filePath) {
  if (!filePath) return false;
  try {
    await fsp.unlink(filePath);
    return true;
  } catch (err) {
    if (err.code !== 'ENOENT') {
      logger.warn('Failed to delete expired PDF file', { filePath, error: err.message });
    }
    return false;
  }
}

async function getRetentionSettings() {
  const rows = await db.query(
    `SELECT setting_key, setting_value
     FROM system_settings
     WHERE setting_key IN ('unpaid_retention_minutes', 'paid_retention_hours', 'spool_timeout_seconds')`
  );
  const map = Object.fromEntries(rows.map((r) => [r.setting_key, Number(r.setting_value)]));
  return {
    unpaidMinutes: Math.max(5, map.unpaid_retention_minutes || env.retention.unpaidMinutes),
    paidHours: Math.max(1, map.paid_retention_hours || env.retention.paidHours),
    spoolTimeoutSeconds: Math.max(60, map.spool_timeout_seconds || 120),
  };
}

/**
 * Sweeps stale print jobs whose claiming agent crashed/disconnected:
 * - Jobs stuck in `claimed` / `downloading` > 5 minutes -> requeued to `pending`
 * - Jobs stuck in `spooling` / `printing` > (spoolTimeoutSeconds + 60s) -> marked `uncertain` for operator recovery
 */
async function sweepStalePrintJobs(spoolTimeoutSeconds = 120) {
  let requeuedCount = 0;
  let uncertainCount = 0;

  try {
    const staleClaims = await db.query(
      `SELECT id, queue_id, order_id
       FROM print_jobs
       WHERE status IN ('claimed', 'downloading')
         AND updated_at < TIMESTAMPADD(MINUTE, -5, NOW())
       LIMIT 50`
    );
    for (const job of staleClaims) {
      await db.withTransaction(async (conn) => {
        const [locked] = await conn.execute(
          `SELECT id, queue_id, order_id, status FROM print_jobs WHERE id = ? FOR UPDATE`,
          [job.id]
        );
        if (!locked.length || !['claimed', 'downloading'].includes(locked[0].status)) return;
        await conn.execute(
          `UPDATE print_jobs
           SET status = 'pending', agent_id = NULL, claimed_at = NULL,
               error_message = 'Requeued automatically after stale claim timeout'
           WHERE id = ?`,
          [job.id]
        );
        await conn.execute(`UPDATE print_queue SET status = 'queued' WHERE id = ?`, [job.queue_id]);
        await queueService.syncOrderStatusFromJobsInTx(conn, job.order_id);
        requeuedCount += 1;
      });
    }

    const stuckWindowSec = Math.max(180, Number(spoolTimeoutSeconds || 120) + 60);
    const staleSpools = await db.query(
      `SELECT id, queue_id, order_id
       FROM print_jobs
       WHERE status IN ('spooling', 'printing')
         AND updated_at < TIMESTAMPADD(SECOND, -?, NOW())
       LIMIT 50`,
      [stuckWindowSec]
    );
    for (const job of staleSpools) {
      await db.withTransaction(async (conn) => {
        const [locked] = await conn.execute(
          `SELECT id, queue_id, order_id, status FROM print_jobs WHERE id = ? FOR UPDATE`,
          [job.id]
        );
        if (!locked.length || !['spooling', 'printing'].includes(locked[0].status)) return;
        await conn.execute(
          `UPDATE print_jobs
           SET status = 'uncertain',
               requires_manual_recovery = 1,
               error_code = 'STALE_SPOOL_TIMEOUT',
               error_message = 'Print job exceeded spool timeout without agent confirmation; verify printer tray before retrying'
           WHERE id = ?`,
          [job.id]
        );
        await conn.execute(`UPDATE print_queue SET status = 'uncertain' WHERE id = ?`, [job.queue_id]);
        await queueService.syncOrderStatusFromJobsInTx(conn, job.order_id);
        uncertainCount += 1;
      });
    }
  } catch (err) {
    logger.warn('Stale print job sweeper encountered an error', { error: err.message });
  }

  return { requeuedCount, uncertainCount };
}

async function sweepTempDirectory(maxAgeMinutes = 60) {
  let deleted = 0;
  try {
    const entries = await fsp.readdir(env.storage.tempDir).catch(() => []);
    const cutoff = Date.now() - maxAgeMinutes * 60 * 1000;
    for (const name of entries) {
      if (name === '.gitignore' || name === '.gitkeep') continue;
      const fullPath = path.join(env.storage.tempDir, name);
      const st = await fsp.stat(fullPath).catch(() => null);
      if (st && st.isFile() && st.mtimeMs < cutoff) {
        if (await safeUnlink(fullPath)) deleted += 1;
      }
    }
  } catch {
    // Ignore read errors on missing tempDir
  }
  return deleted;
}

async function sweepOrphanedStoredDocuments() {
  try {
    const res = await db.query(
      `DELETE sd
       FROM stored_documents sd
       LEFT JOIN print_order_items oi
         ON sd.doc_key = CONCAT('upload:', oi.document_token)
         OR sd.doc_key = CONCAT('processed:', oi.document_token)
       LEFT JOIN print_orders o
         ON sd.doc_key = CONCAT('processed:', o.order_uuid)
       WHERE sd.created_at < TIMESTAMPADD(HOUR, -24, NOW())
         AND oi.id IS NULL
         AND o.id IS NULL`
    );
    return Number(res?.affectedRows || 0);
  } catch (err) {
    logger.warn('Failed to sweep orphaned stored_documents', { error: err.message });
    return 0;
  }
}

async function purgeSingleOrderFilesAndMark(ord, { cancelIfUnpaid = false } = {}) {
  let deletedCount = 0;
  const itemRows = await db.query(
    `SELECT id AS item_id, document_token, original_pdf_path, processed_pdf_path
     FROM print_order_items
     WHERE order_id = ?`,
    [ord.order_id]
  );

  for (const row of itemRows) {
    if (await safeUnlink(row.original_pdf_path)) deletedCount += 1;
    if (row.processed_pdf_path && row.processed_pdf_path !== row.original_pdf_path) {
      if (await safeUnlink(row.processed_pdf_path)) deletedCount += 1;
    }
    if (row.document_token) {
      if (await documentStorageService.deleteStoredDocument(`upload:${row.document_token}`)) {
        deletedCount += 1;
      }
      if (await documentStorageService.deleteStoredDocument(`processed:${row.document_token}`)) {
        deletedCount += 1;
      }
    }
    await db.query(
      `UPDATE print_order_items SET original_pdf_path = NULL, processed_pdf_path = NULL WHERE id = ?`,
      [row.item_id]
    );
  }

  if (ord.order_uuid) {
    if (await documentStorageService.deleteStoredDocument(`processed:${ord.order_uuid}`)) {
      deletedCount += 1;
    }
  }

  if (cancelIfUnpaid) {
    await db.query(
      `UPDATE print_orders
       SET order_status = IF(order_status IN ('draft','awaiting_payment'), 'cancelled', order_status),
           document_purged_at = NOW()
       WHERE id = ? AND payment_status IN ('pending', 'failed', 'cancelled', 'authorized')`,
      [ord.order_id]
    );
  } else {
    await db.query(`UPDATE print_orders SET document_purged_at = NOW() WHERE id = ?`, [ord.order_id]);
  }
  return deletedCount;
}

/**
 * Deletes unpaid temporary PDFs after unpaidMinutes and completed/terminal/stale PDFs after paidHours
 * while preserving order, payment, barcode, and audit rows in MySQL.
 */
async function runCleanupPass() {
  const { unpaidMinutes, paidHours, spoolTimeoutSeconds } = await getRetentionSettings();
  let deletedCount = 0;

  // 0. Recover stale claimed/spooling print jobs
  const staleJobs = await sweepStalePrintJobs(spoolTimeoutSeconds);

  // 1. Unpaid / abandoned / stale-authorized orders past retention window
  const expiredUnpaidOrders = await db.query(
    `SELECT o.id AS order_id, o.order_uuid
     FROM print_orders o
     WHERE o.payment_status IN ('pending', 'failed', 'cancelled', 'authorized')
       AND o.document_purged_at IS NULL
       AND COALESCE(o.expires_at, TIMESTAMPADD(MINUTE, ?, o.created_at)) < NOW()
     LIMIT 50`,
    [unpaidMinutes]
  );

  for (const ord of expiredUnpaidOrders) {
    // Re-check payment_status atomically right before deleting files to prevent racing a live payment
    const check = await db.query(
      `SELECT payment_status FROM print_orders WHERE id = ? AND document_purged_at IS NULL LIMIT 1`,
      [ord.order_id]
    );
    if (!check.length || check[0].payment_status === 'paid') continue;
    deletedCount += await purgeSingleOrderFilesAndMark(ord, { cancelIfUnpaid: true });
  }

  // 2. Completed, refunded, failed, uncertain, cancelled, or stale paid orders past paidHours retention window
  const expiredPaidOrders = await db.query(
    `SELECT o.id AS order_id, o.order_uuid
     FROM print_orders o
     WHERE o.document_purged_at IS NULL
       AND (o.payment_status != 'pending' OR o.expires_at IS NULL OR o.expires_at < NOW())
       AND (
         o.order_status IN ('completed', 'failed', 'uncertain', 'cancelled')
         OR o.payment_status = 'refunded'
         OR COALESCE(o.paid_at, o.created_at) < TIMESTAMPADD(HOUR, -?, NOW())
       )
       AND COALESCE(o.completed_at, o.paid_at, o.created_at) < TIMESTAMPADD(HOUR, -?, NOW())
     LIMIT 50`,
    [Math.max(paidHours * 2, 48), paidHours]
  );

  for (const ord of expiredPaidOrders) {
    deletedCount += await purgeSingleOrderFilesAndMark(ord, { cancelIfUnpaid: false });
  }

  // 3. Sweep orphaned stored_documents BLOBs and stale temp files
  const orphanedBlobs = await sweepOrphanedStoredDocuments();
  const tempDeleted = await sweepTempDirectory(60);
  deletedCount += orphanedBlobs + tempDeleted;

  if (deletedCount > 0 || staleJobs.requeuedCount > 0 || staleJobs.uncertainCount > 0) {
    logger.info('Document retention & stale job cleanup pass finished', {
      deletedFiles: deletedCount,
      purgedUnpaidOrders: expiredUnpaidOrders.length,
      purgedCompletedOrders: expiredPaidOrders.length,
      orphanedBlobs,
      tempDeleted,
      ...staleJobs,
    });
  }

  return {
    deletedFiles: deletedCount,
    purgedUnpaidOrders: expiredUnpaidOrders.length,
    purgedCompletedOrders: expiredPaidOrders.length,
    orphanedBlobs,
    tempDeleted,
    ...staleJobs,
  };
}

/**
 * Purges document bytes (stored_documents rows and physical PDF files)
 * immediately after physical print completion, while strictly preserving
 * all line items, financial totals, order rows, and audit logs.
 */
async function purgeOrderDocuments(orderId) {
  if (!orderId) return { purged: false };
  try {
    const rows = await db.query(
      `SELECT o.id AS order_id, o.order_uuid, i.id AS item_id, i.document_token,
              i.original_pdf_path, i.processed_pdf_path
       FROM print_orders o
       LEFT JOIN print_order_items i ON i.order_id = o.id
       WHERE o.id = ? AND o.document_purged_at IS NULL`,
      [orderId]
    );
    if (!rows.length) return { purged: false };

    let deletedFiles = 0;
    const purgedOrderUuids = new Set();
    for (const row of rows) {
      if (row.original_pdf_path && (await safeUnlink(row.original_pdf_path))) deletedFiles += 1;
      if (
        row.processed_pdf_path &&
        row.processed_pdf_path !== row.original_pdf_path &&
        (await safeUnlink(row.processed_pdf_path))
      ) {
        deletedFiles += 1;
      }
      if (row.document_token) {
        if (await documentStorageService.deleteStoredDocument(`upload:${row.document_token}`)) {
          deletedFiles += 1;
        }
        if (await documentStorageService.deleteStoredDocument(`processed:${row.document_token}`)) {
          deletedFiles += 1;
        }
      }
      if (row.order_uuid && !purgedOrderUuids.has(row.order_uuid)) {
        purgedOrderUuids.add(row.order_uuid);
        if (await documentStorageService.deleteStoredDocument(`processed:${row.order_uuid}`)) {
          deletedFiles += 1;
        }
      }
      if (row.item_id) {
        await db.query(
          `UPDATE print_order_items SET original_pdf_path = NULL, processed_pdf_path = NULL WHERE id = ?`,
          [row.item_id]
        );
      }
    }
    await db.query(`UPDATE print_orders SET document_purged_at = NOW() WHERE id = ?`, [orderId]);
    logger.info('Purged documents from stored_documents and disk after printing', {
      orderId,
      deletedEntries: deletedFiles,
    });
    return { purged: true, deletedEntries: deletedFiles };
  } catch (err) {
    logger.warn('Failed to purge order documents after printing', { orderId, error: err.message });
    return { purged: false, error: err.message };
  }
}

module.exports = {
  runCleanupPass,
  sweepStalePrintJobs,
  purgeOrderDocuments,
  safeUnlink,
};
