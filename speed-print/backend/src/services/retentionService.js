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

  // 1. Unpaid / abandoned orders past retention window (purge per whole order so multi-file orders never split across batches)
  const expiredUnpaidOrders = await db.query(
    `SELECT o.id AS order_id, o.order_uuid
     FROM print_orders o
     WHERE o.payment_status IN('pending', 'failed', 'cancelled')
       AND o.document_purged_at IS NULL
       AND COALESCE(o.expires_at, TIMESTAMPADD(MINUTE, ?, o.created_at)) < NOW()
     LIMIT 50`,
    [unpaidMinutes]
  );

        for (const ord of expiredUnpaidOrders) {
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
              await db.query(
                `UPDATE print_orders
       SET order_status = IF(order_status IN ('draft','awaiting_payment'), 'cancelled', order_status),
           document_purged_at = NOW()
       WHERE id = ?`,
                [ord.order_id]
              );
            }

            // 2. Completed orders past paidHours retention window (preserves reprint capability until expiry)
  const expiredPaidOrders = await db.query(
    `SELECT o.id AS order_id, o.order_uuid
     FROM print_orders o
     WHERE o.order_status = 'completed'
       AND o.document_purged_at IS NULL
       AND COALESCE(o.completed_at, o.paid_at, o.created_at) < TIMESTAMPADD(HOUR, -?, NOW())
     LIMIT 50`,
              [paidHours]
            );

                  for (const ord of expiredPaidOrders) {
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
                        await db.query(`UPDATE print_orders SET document_purged_at = NOW() WHERE id = ?`, [ord.order_id]);
                      }

                      if (deletedCount > 0) {
                        logger.info('Document retention cleanup pass finished', {
                          deletedFiles: deletedCount,
                          purgedUnpaidOrders: expiredUnpaidOrders.length,
                          purgedCompletedOrders: expiredPaidOrders.length,
                        });
                      }

                      return {
                        deletedFiles: deletedCount,
                        purgedUnpaidOrders: expiredUnpaidOrders.length,
                        purgedCompletedOrders: expiredPaidOrders.length,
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
                        purgeOrderDocuments,
                        safeUnlink,
                      };

