const fs = require('fs');
const db = require('../config/database');
const queueService = require('./queueService');
const printerService = require('./printerService');
const printBarcodeService = require('./printBarcodeService');
const documentStorageService = require('./documentStorageService');
const retentionService = require('./retentionService');
const { logAdminActivity, logPrintEvent } = require('./auditService');
const { timingSafeEqualHex } = require('../utils/crypto');

async function getCustomerOrderStatus({ orderIdentifier, sessionTokenHash = null, trackingToken = null }) {
  const rows = await db.query(
    `SELECT o.*,
            b.barcode_value, b.barcode_format, b.qr_payload, b.tracking_token,
            p.display_name AS printer_display_name, p.printer_type,
            pay.razorpay_order_id, pay.razorpay_payment_id, pay.status AS gateway_payment_status, pay.method AS payment_method
     FROM print_orders o
     LEFT JOIN barcode_records b ON b.order_id = o.id
     LEFT JOIN printers p ON p.id = o.assigned_printer_id
     LEFT JOIN print_payments pay ON pay.order_id = o.id
     WHERE (o.order_uuid = ? OR o.order_number = ?)
     ORDER BY (pay.status = 'captured') DESC, pay.id DESC
     LIMIT 1`,
    [orderIdentifier, orderIdentifier]
  );

  if (rows.length === 0) {
    const err = new Error('Order not found');
    err.statusCode = 404;
    err.code = 'ORDER_NOT_FOUND';
    throw err;
  }
  const order = rows[0];

  const authorizedBySession =
    Boolean(sessionTokenHash && order.session_token_hash) &&
    timingSafeEqualHex(String(order.session_token_hash), String(sessionTokenHash));
  const authorizedByTrackingToken =
    Boolean(trackingToken && order.tracking_token) &&
    timingSafeEqualHex(String(order.tracking_token), String(trackingToken));

  if (!authorizedBySession && !authorizedByTrackingToken) {
    const err = new Error('Unauthorized to view this order');
    err.statusCode = 403;
    err.code = 'ORDER_ACCESS_DENIED';
    throw err;
  }

  const [jobs, items] = await Promise.all([
    db.query(
      `SELECT j.id, j.job_number, j.status, j.spooler_job_id, j.error_code, j.error_message, j.requires_manual_recovery,
              j.claimed_at, j.spooled_at, j.completed_at, j.created_at,
              q.order_item_id, i.original_filename
       FROM print_jobs j
       LEFT JOIN print_queue q ON q.id = j.queue_id
       LEFT JOIN print_order_items i ON i.id = q.order_item_id
       WHERE j.order_id = ?
       ORDER BY j.id DESC`,
      [order.id]
    ),
    db.query(
      `SELECT id, document_token, original_filename, total_pages, page_range_spec, selected_page_count,
      color_mode, paper_size, sides, copies, printable_pages, physical_sheets
       FROM print_order_items
       WHERE order_id = ?
       ORDER BY id ASC`,
      [order.id]
    ),
  ]);

  // Never expose internal filesystem paths or raw session hashes
  return {
    orderUuid: order.order_uuid,
    orderNumber: order.order_number,
    orderStatus: order.order_status,
    paymentStatus: order.payment_status,
    gatewayPaymentStatus: order.gateway_payment_status,
    razorpayOrderId: order.razorpay_order_id,
    razorpayPaymentId: order.razorpay_payment_id,
    paymentMethod: order.payment_method,
    colorMode: order.color_mode,
    paperSize: order.paper_size,
    sides: order.sides,
    copies: order.copies,
    pageRangeSpec: order.page_range_spec,
    totalPdfPages: order.total_pdf_pages,
    selectedPageCount: order.selected_page_count,
    printablePages: order.printable_pages,
    physicalSheets: order.physical_sheets,
    pricingUnit: order.pricing_unit,
    unitPrice: order.unit_price,
    subtotalAmount: order.subtotal_amount,
    discountAmount: order.discount_amount,
    minOrderAdjustment: order.min_order_adjustment,
    taxableAmount: order.taxable_amount,
    gstRate: order.gst_rate,
    gstAmount: order.gst_amount,
    totalAmount: order.total_amount,
    currency: order.currency,
    printerName: order.printer_display_name,
    barcode: order.barcode_value
      ? {
        value: order.barcode_value,
        format: order.barcode_format,
        qrPayload: order.qr_payload,
      }
      : null,
    items,
    jobs,
    paidAt: order.paid_at,
    completedAt: order.completed_at,
    createdAt: order.created_at,
  };
}

/**
 * Admin-only barcode scan lookup & quick search.
 */
async function scanBarcodeForAdmin({ barcodeValue, adminUserId, ipAddress, userAgent }) {
  const rawCode = String(barcodeValue || '').trim();
  const cleanCode = rawCode.replace(/^[#]+/, '').trim();
  if (!cleanCode) {
    const err = new Error('Please enter a valid Order Number, Barcode, or Phone number');
    err.statusCode = 400;
    err.code = 'INVALID_BARCODE';
    throw err;
  }

  let rows = await db.query(
    `SELECT b.id AS barcode_record_id, b.barcode_value, b.scan_count,
            o.id AS order_id, o.order_uuid, o.order_number, o.order_status, o.payment_status,
            o.total_amount, o.color_mode, o.paper_size, o.sides, o.copies, o.printable_pages, o.physical_sheets,
            o.paid_at, o.completed_at, o.created_at,
            p.display_name AS printer_name, p.windows_printer_name,
            pb.barcode_code AS source_barcode_code, pb.title AS source_barcode_title,
            c.name AS customer_name, c.phone AS customer_phone, c.email AS customer_email,
            pay.razorpay_order_id, pay.razorpay_payment_id, pay.status AS pay_status
     FROM print_orders o
     LEFT JOIN barcode_records b ON b.order_id = o.id
     LEFT JOIN printers p ON p.id = o.assigned_printer_id
     LEFT JOIN print_barcodes pb ON pb.id = o.source_barcode_id
     LEFT JOIN customers c ON c.id = o.customer_id
     LEFT JOIN print_payments pay ON pay.order_id = o.id
     WHERE b.barcode_value = ? OR b.barcode_value = ? OR o.order_number = ? OR o.order_number = ? OR o.order_uuid = ? OR o.order_uuid = ?
     ORDER BY o.id DESC, (pay.status = 'captured') DESC, pay.id DESC
     LIMIT 1`,
    [rawCode, cleanCode, rawCode, cleanCode, rawCode, cleanCode]
  );

  if (rows.length === 0) {
    const pb = await printBarcodeService.getBarcodeByCode(cleanCode || rawCode).catch(() => null);
    if (pb) {
      await logAdminActivity({
        userId: adminUserId,
        action: 'PRINT_BARCODE_SCAN_LOOKUP',
        entityType: 'print_barcode',
        entityId: pb.barcode_code,
        ipAddress,
        userAgent,
        details: { barcodeType: pb.barcode_type, orderId: pb.order_id },
      });
      return {
        kind: 'print_barcode',
        printBarcode: pb,
      };
    }

    // Try partial order number, token, or customer phone lookup
    const partialMatch = await db.query(
      `SELECT b.id AS barcode_record_id, b.barcode_value, b.scan_count,
              o.id AS order_id, o.order_uuid, o.order_number, o.order_status, o.payment_status,
              o.total_amount, o.color_mode, o.paper_size, o.sides, o.copies, o.printable_pages, o.physical_sheets,
              o.paid_at, o.completed_at, o.created_at,
              p.display_name AS printer_name, p.windows_printer_name,
              pb.barcode_code AS source_barcode_code, pb.title AS source_barcode_title,
              c.name AS customer_name, c.phone AS customer_phone, c.email AS customer_email,
              pay.razorpay_order_id, pay.razorpay_payment_id, pay.status AS pay_status
       FROM print_orders o
       LEFT JOIN barcode_records b ON b.order_id = o.id
       LEFT JOIN printers p ON p.id = o.assigned_printer_id
       LEFT JOIN print_barcodes pb ON pb.id = o.source_barcode_id
       LEFT JOIN customers c ON c.id = o.customer_id
       LEFT JOIN print_payments pay ON pay.order_id = o.id
       WHERE o.order_number LIKE ? OR o.order_uuid LIKE ? OR c.phone = ? OR b.barcode_value LIKE ?
       ORDER BY o.id DESC, (pay.status = 'captured') DESC, pay.id DESC
       LIMIT 1`,
      [`%${cleanCode}%`, `%${cleanCode}%`, cleanCode, `%${cleanCode}%`]
    );

    if (partialMatch.length > 0) {
      rows = partialMatch;
    } else {
      const err = new Error(`Order or barcode "${barcodeValue}" not found`);
      err.statusCode = 404;
      err.code = 'BARCODE_NOT_FOUND';
      throw err;
    }
  }

  const record = rows[0];
  if (record.barcode_record_id) {
    await db.query(
      `UPDATE barcode_records
       SET scan_count = scan_count + 1, last_scanned_at = NOW(), last_scanned_by = ?
       WHERE id = ?`,
      [adminUserId, record.barcode_record_id]
    ).catch(() => { });
  }

  const [jobs, reprints, items, logs, payments] = await Promise.all([
    db.query('SELECT * FROM print_jobs WHERE order_id = ? ORDER BY id DESC', [record.order_id]),
    db.query(
      `SELECT r.*, u.full_name AS approved_by_name
       FROM reprint_logs r
       JOIN users u ON u.id = r.approved_by
       WHERE r.order_id = ?
       ORDER BY r.id DESC`,
      [record.order_id]
    ),
    db.query('SELECT * FROM print_order_items WHERE order_id = ?', [record.order_id]),
    db.query('SELECT * FROM print_logs WHERE order_id = ? ORDER BY id DESC LIMIT 50', [record.order_id]),
    db.query('SELECT * FROM print_payments WHERE order_id = ? ORDER BY id DESC', [record.order_id]),
  ]);

  await logAdminActivity({
    userId: adminUserId,
    action: 'BARCODE_SCAN',
    entityType: 'barcode_record',
    entityId: barcodeValue,
    ipAddress,
    userAgent,
    details: { orderId: record.order_id, paymentStatus: record.payment_status },
  });

  return {
    order: record,
    items,
    payments,
    jobs,
    logs,
    reprints,
  };
}

/**
 * Authorized Reprint:
 * - Strictly refuses unpaid, failed, cancelled, or refunded orders.
 * - Verifies PDF still exists on disk (has not been purged by retention job).
 * - Writes audit + reprint log and enqueues new print_queue + print_jobs row inside transaction.
 */
async function authorizeReprint({ orderIdentifier, adminUserId, reason, ipAddress, userAgent }) {
  if (!reason || String(reason).trim().length < 3) {
    const err = new Error('A clear reprint reason (minimum 3 characters) is required');
    err.statusCode = 400;
    err.code = 'REPRINT_REASON_REQUIRED';
    throw err;
  }

  const jobsToBroadcast = [];
  const result = await db.withTransaction(async (conn) => {
    const [orderRows] = await conn.execute(
      `SELECT * FROM print_orders WHERE id = ? OR order_number = ? OR order_uuid = ? FOR UPDATE`,
      [Number(orderIdentifier) || 0, String(orderIdentifier), String(orderIdentifier)]
    );
    if (orderRows.length === 0) {
      const err = new Error('Order not found');
      err.statusCode = 404;
      err.code = 'ORDER_NOT_FOUND';
      throw err;
    }
    const order = orderRows[0];

    if (order.payment_status !== 'paid') {
      await logAdminActivity({
        userId: adminUserId,
        action: 'ORDER_REPRINT_ATTEMPT',
        entityType: 'print_order',
        entityId: order.id,
        ipAddress,
        userAgent,
        status: 'denied',
        details: { reason, paymentStatus: order.payment_status },
        conn,
      });
      const err = new Error(`Reprint denied: payment status is "${order.payment_status}", not verified paid`);
      err.statusCode = 403;
      err.code = 'REPRINT_PAYMENT_NOT_VERIFIED';
      throw err;
    }

    const [capturedPayments] = await conn.execute(
      `SELECT id FROM print_payments WHERE order_id = ? AND status = 'captured' LIMIT 1`,
      [order.id]
    );
    if (capturedPayments.length === 0) {
      const err = new Error('Reprint denied: no captured Razorpay transaction found for this order');
      err.statusCode = 403;
      err.code = 'REPRINT_NO_CAPTURED_PAYMENT';
      throw err;
    }

    const [items] = await conn.execute(
      'SELECT * FROM print_order_items WHERE order_id = ? ORDER BY id ASC',
      [order.id]
    );
      if (items.length === 0) {
        const err = new Error('Reprint unavailable: no order items found');
        err.statusCode = 410;
        err.code = 'DOCUMENT_PURGED';
        throw err;
      }

      for (const item of items) {
        const pdfPath = item?.processed_pdf_path || item?.original_pdf_path;
        const isExtractedProcessed =
          Boolean(item?.processed_pdf_path) && item.processed_pdf_path !== item.original_pdf_path;
        const resolvedPdfPath = pdfPath
          ? await documentStorageService.ensureLocalDocument({
            filePath: pdfPath,
            docKey: isExtractedProcessed
              ? item?.document_token
                ? `processed:${item.document_token}`
                : `processed:${order.order_uuid}`
              : item?.document_token
                ? `upload:${item.document_token}`
                : `processed:${order.order_uuid}`,
            fallbackDocKeys: [
              item?.document_token ? `processed:${item.document_token}` : null,
              `processed:${order.order_uuid}`,
              item?.document_token ? `upload:${item.document_token}` : null,
            ].filter(Boolean),
            kind: isExtractedProcessed ? 'processed' : 'upload',
            conn,
          })
          : null;
        if (!resolvedPdfPath || !fs.existsSync(resolvedPdfPath)) {
          const err = new Error('Reprint unavailable: PDF file has already been purged under retention policy');
          err.statusCode = 410;
          err.code = 'DOCUMENT_PURGED';
          throw err;
        }
      }

      const [origJobs] = await conn.execute(
        'SELECT id FROM print_jobs WHERE order_id = ? ORDER BY id ASC LIMIT 1',
        [order.id]
      );

      const firstItem = items[0];
      const printer = await printerService.selectPrinterForJob({
        colorMode: firstItem.color_mode,
        paperSize: firstItem.paper_size,
        sides: firstItem.sides,
        conn,
      });

      const [reprintRes] = await conn.execute(
        `INSERT INTO reprint_logs
        (order_id, original_job_id, requested_by, approved_by, reason, payment_verified, status)
       VALUES (?, ?, ?, ?, ?, 1, 'authorized')`,
        [order.id, origJobs[0]?.id || null, adminUserId, adminUserId, String(reason).trim().slice(0, 255)]
      );
      const reprintLogId = reprintRes.insertId;

      const enqueuedJobs = [];
      for (let idx = 0; idx < items.length; idx += 1) {
        const enqueued = await queueService.enqueuePrintJobInTx(conn, {
          order,
          orderItem: items[idx],
          printer,
          isReprint: true,
          reprintLogId,
          jobIndex: idx + 1,
          totalJobsInOrder: items.length,
        });
        if (enqueued.job) {
          enqueuedJobs.push(enqueued.job);
          jobsToBroadcast.push(enqueued.job);
        }
      }

      await conn.execute(`UPDATE print_orders SET order_status = 'queued' WHERE id = ?`, [order.id]);

      await logAdminActivity({
        userId: adminUserId,
        action: 'ORDER_REPRINT',
        entityType: 'print_order',
        entityId: order.order_number || order.id,
        ipAddress,
        userAgent,
        status: 'success',
        details: {
          reprintLogId,
          newJobNumber: enqueuedJobs[0]?.job_number || null,
          jobNumbers: enqueuedJobs.map((j) => j.job_number),
          fileCount: items.length,
          reason,
        },
        conn,
      });

      return {
        reprintLogId,
        job: enqueuedJobs[0] || null,
        jobs: enqueuedJobs,
        orderNumber: order.order_number,
      };
    });

    for (const job of jobsToBroadcast) {
      queueService.notifyAgentsJobAvailable(job);
    }

    return result;
  }

  /**
   * Manual recovery for uncertain / stalled spooler jobs.
   * Actions: 'confirm_printed' | 'retry_print' | 'mark_failed'
   */
  async function recoverUncertainJob({ jobId, action, note, adminUserId, ipAddress, userAgent }) {
    let jobToBroadcast = null;

    const result = await db.withTransaction(async (conn) => {
      const [jobs] = await conn.execute(
        `SELECT j.*, q.reprint_log_id, q.order_item_id, o.payment_status AS order_payment_status, o.order_uuid
         FROM print_jobs j
         LEFT JOIN print_queue q ON q.id = j.queue_id
         JOIN print_orders o ON o.id = j.order_id
         WHERE j.id = ?
         FOR UPDATE`,
        [jobId]
      );
      if (jobs.length === 0) {
        const err = new Error('Print job not found');
        err.statusCode = 404;
        throw err;
      }
      const job = jobs[0];

      if (!['uncertain', 'failed', 'printing', 'spooling', 'claimed', 'downloading'].includes(job.status)) {
        const err = new Error(`Job status "${job.status}" cannot be manually recovered`);
        err.statusCode = 409;
        throw err;
      }

      const syncReprintStatus = async (terminalStatus) => {
        if (job.reprint_log_id) {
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
          await conn.execute(`UPDATE reprint_logs SET status = ? WHERE new_job_id = ?`, [terminalStatus, job.id]);
        }
      };

      if (action === 'confirm_printed') {
        await conn.execute(
          `UPDATE print_jobs
         SET status = 'completed', requires_manual_recovery = 0, recovered_by = ?, recovery_note = ?, completed_at = NOW()
         WHERE id = ?`,
          [adminUserId, note || 'Admin confirmed physical output', job.id]
        );
        await conn.execute(`UPDATE print_queue SET status = 'completed' WHERE id = ?`, [job.queue_id]);
        await queueService.syncOrderStatusFromJobsInTx(conn, job.order_id);
        await syncReprintStatus('completed');
        await logPrintEvent({
          printJobId: job.id,
          orderId: job.order_id,
          printerId: job.printer_id,
          eventType: 'MANUAL_RECOVERY_CONFIRMED',
          level: 'info',
          message: `Admin confirmed job ${job.job_number} printed physically`,
          details: { note, adminUserId },
          conn,
        });
      } else if (action === 'mark_failed') {
        await conn.execute(
          `UPDATE print_jobs
         SET status = 'failed', requires_manual_recovery = 0, recovered_by = ?, recovery_note = ?
         WHERE id = ?`,
          [adminUserId, note || 'Admin marked job failed', job.id]
        );
        await conn.execute(`UPDATE print_queue SET status = 'failed' WHERE id = ?`, [job.queue_id]);
        await queueService.syncOrderStatusFromJobsInTx(conn, job.order_id);
        await syncReprintStatus('failed');
        await logPrintEvent({
          printJobId: job.id,
          orderId: job.order_id,
          printerId: job.printer_id,
          eventType: 'MANUAL_RECOVERY_FAILED',
          level: 'error',
          message: `Admin marked job ${job.job_number} as failed: ${note || 'N/A'}`,
          details: { note, adminUserId },
          conn,
        });
      } else if (action === 'retry_print') {
        if (job.order_payment_status !== 'paid') {
          const err = new Error(`Cannot retry print job: order payment status is "${job.order_payment_status}"`);
          err.statusCode = 409;
          err.code = 'ORDER_NOT_PAID';
          throw err;
        }
        // Verify PDF still exists on disk or in stored_documents before re-queueing
        let docAvailable = Boolean(job.file_path && fs.existsSync(job.file_path));
        if (!docAvailable) {
          const [itRows] = await conn.execute(
            `SELECT document_token FROM print_order_items WHERE id = ? LIMIT 1`,
            [job.order_item_id || 0]
          );
          const tok = itRows[0]?.document_token;
          const keys = [
            tok ? `processed:${tok}` : null,
            job.order_uuid ? `processed:${job.order_uuid}` : null,
            tok ? `upload:${tok}` : null,
          ].filter(Boolean);
          if (keys.length > 0) {
            const [sdRows] = await conn.execute(
              `SELECT 1 FROM stored_documents WHERE doc_key IN (${keys.map(() => '?').join(',')}) LIMIT 1`,
              keys
            );
            docAvailable = sdRows.length > 0;
          }
        }
        if (!docAvailable) {
          const err = new Error('Cannot retry print job: PDF file has already been purged under retention policy');
          err.statusCode = 410;
          err.code = 'DOCUMENT_PURGED';
          throw err;
        }
        // Re-queue same job safely only upon explicit admin instruction
        await conn.execute(
          `UPDATE print_jobs
         SET status = 'pending', agent_id = NULL, spooler_job_id = NULL,
             claimed_at = NULL, spooled_at = NULL,
             error_code = NULL, error_message = NULL,
             requires_manual_recovery = 0, recovered_by = ?, recovery_note = ?
         WHERE id = ?`,
          [adminUserId, note || 'Admin authorized retry', job.id]
        );
        await conn.execute(
          `UPDATE print_queue SET status = 'queued', attempts = attempts + 1 WHERE id = ?`,
          [job.queue_id]
        );
        await queueService.syncOrderStatusFromJobsInTx(conn, job.order_id);
        const [refreshed] = await conn.execute('SELECT * FROM print_jobs WHERE id = ? LIMIT 1', [job.id]);
        jobToBroadcast = refreshed[0];
        await logPrintEvent({
          printJobId: job.id,
          orderId: job.order_id,
          printerId: job.printer_id,
          eventType: 'MANUAL_RECOVERY_RETRY',
          level: 'warn',
          message: `Admin re-queued job ${job.job_number} for printing`,
          details: { note, adminUserId },
          conn,
        });
      } else {
        const err = new Error('Invalid recovery action');
        err.statusCode = 400;
        throw err;
      }

      await logAdminActivity({
        userId: adminUserId,
        action: `JOB_RECOVERY_${action.toUpperCase()}`,
        entityType: 'print_job',
        entityId: job.job_number,
        ipAddress,
        userAgent,
        details: { jobId: job.id, note },
        conn,
      });

      return { jobId: job.id, action, orderId: job.order_id };
    });

    if (jobToBroadcast) {
      queueService.notifyAgentsJobAvailable(jobToBroadcast);
    }
    return result;
  }

  module.exports = {
    getCustomerOrderStatus,
    scanBarcodeForAdmin,
    authorizeReprint,
    recoverUncertainJob,
  };

