const fsp = require('fs').promises;
const db = require('../config/database');
const env = require('../config/env');
const logger = require('../config/logger');
const documentStorageService = require('./documentStorageService');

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
     WHERE setting_key IN ('unpaid_retention_minutes', 'paid_retention_hours')`
  );
  const map = Object.fromEntries(rows.map((r) => [r.setting_key, Number(r.setting_value)]));
  return {
    unpaidMinutes: map.unpaid_retention_minutes || env.retention.unpaidMinutes,
    paidHours: map.paid_retention_hours || env.retention.paidHours,
  };
}

/**
 * Deletes unpaid temporary PDFs after unpaidMinutes and completed PDFs after paidHours
 * while preserving order, payment, barcode, and audit rows in MySQL.
 */
async function runCleanupPass() {
  const { unpaidMinutes, paidHours } = await getRetentionSettings();
  let deletedCount = 0;

  // 1. Unpaid / abandoned orders past retention window
  const expiredUnpaid = await db.query(
    `SELECT o.id AS order_id, o.order_uuid, i.id AS item_id, i.document_token,
            i.original_pdf_path, i.processed_pdf_path
     FROM print_orders o
     JOIN print_order_items i ON i.order_id = o.id
     WHERE o.payment_status IN ('pending', 'failed', 'cancelled')
       AND o.document_purged_at IS NULL
       AND o.created_at < TIMESTAMPADD(MINUTE, -?, NOW())
     LIMIT 100`,
    [unpaidMinutes]
  );

  for (const row of expiredUnpaid) {
    if (await safeUnlink(row.original_pdf_path)) deletedCount += 1;
    if (await safeUnlink(row.processed_pdf_path)) deletedCount += 1;
    if (row.document_token) {
      if (await documentStorageService.deleteStoredDocument(`upload:${row.document_token}`)) {
        deletedCount += 1;
      }
    }
    if (row.order_uuid) {
      if (await documentStorageService.deleteStoredDocument(`processed:${row.order_uuid}`)) {
        deletedCount += 1;
      }
    }
    await db.query(
      `UPDATE print_orders
       SET order_status = IF(order_status IN ('draft','awaiting_payment'), 'cancelled', order_status),
           document_purged_at = NOW()
       WHERE id = ?`,
      [row.order_id]
    );
    await db.query(
      `UPDATE print_order_items SET original_pdf_path = NULL, processed_pdf_path = NULL WHERE id = ?`,
      [row.item_id]
    );
  }

  // 2. Completed orders past retention window (keep metadata & barcode; purge document bytes)
  const expiredPaid = await db.query(
    `SELECT o.id AS order_id, o.order_uuid, i.id AS item_id, i.document_token,
            i.original_pdf_path, i.processed_pdf_path
     FROM print_orders o
     JOIN print_order_items i ON i.order_id = o.id
     WHERE o.order_status = 'completed'
       AND o.document_purged_at IS NULL
       AND o.completed_at < TIMESTAMPADD(HOUR, -?, NOW())
     LIMIT 100`,
    [paidHours]
  );

  for (const row of expiredPaid) {
    if (await safeUnlink(row.original_pdf_path)) deletedCount += 1;
    if (await safeUnlink(row.processed_pdf_path)) deletedCount += 1;
    if (row.document_token) {
      if (await documentStorageService.deleteStoredDocument(`upload:${row.document_token}`)) {
        deletedCount += 1;
      }
    }
    if (row.order_uuid) {
      if (await documentStorageService.deleteStoredDocument(`processed:${row.order_uuid}`)) {
        deletedCount += 1;
      }
    }
    await db.query(`UPDATE print_orders SET document_purged_at = NOW() WHERE id = ?`, [row.order_id]);
    await db.query(
      `UPDATE print_order_items SET original_pdf_path = NULL, processed_pdf_path = NULL WHERE id = ?`,
      [row.item_id]
    );
  }

  if (deletedCount > 0) {
    logger.info('Document retention cleanup pass finished', {
      deletedFiles: deletedCount,
      purgedUnpaidOrders: expiredUnpaid.length,
      purgedCompletedOrders: expiredPaid.length,
    });
  }

  return {
    deletedFiles: deletedCount,
    purgedUnpaidOrders: expiredUnpaid.length,
    purgedCompletedOrders: expiredPaid.length,
  };
}

module.exports = {
  runCleanupPass,
};

