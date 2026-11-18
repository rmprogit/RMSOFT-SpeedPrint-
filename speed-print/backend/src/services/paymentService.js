const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('../config/database');
const env = require('../config/env');
const logger = require('../config/logger');
const { sha256Hex } = require('../utils/crypto');
const { parseDecimalToPaise } = require('../utils/money');
const { parsePageRange } = require('../utils/pageRange');
const pdfService = require('./pdfService');
const pricingService = require('./pricingService');
const printerService = require('./printerService');
const barcodeService = require('./barcodeService');
const queueService = require('./queueService');
const razorpayService = require('./razorpayService');
const documentStorageService = require('./documentStorageService');
const { logPrintEvent, logAdminActivity } = require('./auditService');

async function resolveActiveBarcodeForOrder(barcodeCode) {
  if (!barcodeCode) return null;
  const rows = await db.query(
    `SELECT * FROM print_barcodes WHERE UPPER(barcode_code) = UPPER(?) LIMIT 1`,
    [String(barcodeCode).trim()]
  );
  if (rows.length === 0) {
    const err = new Error('Scanned print barcode not found');
    err.statusCode = 404;
    err.code = 'BARCODE_NOT_FOUND';
    throw err;
  }
  const pb = rows[0];
  if (!pb.is_active) {
    const err = new Error('This print barcode has been disabled');
    err.statusCode = 410;
    err.code = 'BARCODE_DISABLED';
    throw err;
  }
  if (pb.expires_at && new Date(pb.expires_at) < new Date()) {
    const err = new Error('This print barcode has expired');
    err.statusCode = 410;
    err.code = 'BARCODE_EXPIRED';
    throw err;
  }
  if (pb.max_uses !== null && Number(pb.use_count) >= Number(pb.max_uses)) {
    const err = new Error('This print barcode has already been used');
    err.statusCode = 410;
    err.code = 'BARCODE_LIMIT_REACHED';
    throw err;
  }
  return pb;
}

/**
 * Prepares an order for payment (Razorpay checkout or UPI counter fallback):
 * - Validates printer & capabilities
 * - Computes exact price server-side (never trusting frontend)
 * - Extracts requested pages into private processed PDF
 */
async function prepareOrderForPayment({
  orderUuid,
  kioskSessionTokenHash,
  barcodeCode = null,
  colorMode,
  paperSize,
  sides,
  copies,
  pageRangeSpec,
  customerName,
  customerPhone,
  customerEmail,
}) {
  const activeBarcode = barcodeCode ? await resolveActiveBarcodeForOrder(barcodeCode) : null;

  let orderRows;
  if (activeBarcode && activeBarcode.barcode_type === 'preloaded_job' && activeBarcode.order_id) {
    orderRows = await db.query(
      `SELECT * FROM print_orders WHERE id = ? AND order_uuid = ? LIMIT 1`,
      [activeBarcode.order_id, orderUuid]
    );
  } else {
    orderRows = await db.query(
      `SELECT * FROM print_orders WHERE order_uuid = ? AND session_token_hash = ? LIMIT 1`,
      [orderUuid, kioskSessionTokenHash]
    );
  }

  if (orderRows.length === 0) {
    const err = new Error('Order session not found or expired');
    err.statusCode = 404;
    err.code = 'ORDER_NOT_FOUND';
    throw err;
  }
  const order = orderRows[0];

  if (order.payment_status === 'paid') {
    const err = new Error('Order has already been paid');
    err.statusCode = 409;
    err.code = 'ORDER_ALREADY_PAID';
    throw err;
  }

  const itemRows = await db.query(
    'SELECT * FROM print_order_items WHERE order_id = ? ORDER BY id ASC',
    [order.id]
  );
  if (itemRows.length === 0) {
    const err = new Error('No PDF document attached to order');
    err.statusCode = 400;
    err.code = 'ORDER_ITEM_MISSING';
    throw err;
  }
  const maxFilesPerOrder = env.storage.maxFilesPerOrder || 10;
  if (itemRows.length > maxFilesPerOrder) {
    const err = new Error(`Order exceeds maximum allowed file limit (${maxFilesPerOrder} files)`);
    err.statusCode = 400;
    err.code = 'MAX_FILES_EXCEEDED';
    throw err;
  }

  // Enforce locked preset config if barcode disallows customer edits
  let finalColorMode = colorMode;
  let finalPaperSize = paperSize;
  let finalSides = sides;
  let finalCopies = copies;
  let finalPageRangeSpec = itemRows.length > 1 ? 'all' : pageRangeSpec;

  if (activeBarcode && !activeBarcode.allow_customer_config) {
    if (activeBarcode.color_mode && activeBarcode.color_mode !== 'all') finalColorMode = activeBarcode.color_mode;
    if (activeBarcode.paper_size && activeBarcode.paper_size !== 'all') finalPaperSize = activeBarcode.paper_size;
    if (activeBarcode.sides && activeBarcode.sides !== 'all') finalSides = activeBarcode.sides;
    if (activeBarcode.barcode_type === 'preloaded_job') {
      finalCopies = Number(activeBarcode.copies || order.copies || 1);
      finalPageRangeSpec = itemRows.length > 1 ? 'all' : order.page_range_spec || 'all';
    }
  }

  // Validate printer capabilities, compute authoritative price, and verify stored uploads in parallel
  async function resolvePrinterForOrder() {
    if (activeBarcode && activeBarcode.assigned_printer_id) {
      const pRows = await db.query('SELECT * FROM printers WHERE id = ? AND is_enabled = 1 LIMIT 1', [
        activeBarcode.assigned_printer_id,
      ]);
      if (pRows.length > 0) {
        const candidate = printerService.normalizePrinterRow(pRows[0]);
        const unhealthy = new Set(['offline', 'paper_out', 'jam', 'error', 'paused']);
        if (
          !unhealthy.has(candidate.status) &&
          (candidate.printer_type === finalColorMode || candidate.printer_type === 'all' || (finalColorMode === 'bw' && candidate.supports_color)) &&
          candidate.supported_paper_sizes.includes(finalPaperSize) &&
          (finalSides !== 'double' || candidate.supports_duplex)
        ) {
          return candidate;
        }
      }
    }
    return printerService.selectPrinterForJob({
      colorMode: finalColorMode,
      paperSize: finalPaperSize,
      sides: finalSides,
    });
  }

  const uploadDocKeys = itemRows.map((it) => it.document_token).filter(Boolean).map((tok) => `upload:${tok}`);
  const storedCheckPromise =
    uploadDocKeys.length > 0
      ? db
        .query(
          `SELECT doc_key FROM stored_documents WHERE doc_key IN (${uploadDocKeys.map(() => '?').join(',')})`,
          uploadDocKeys
        )
        .catch(() => [])
      : Promise.resolve([]);

  const [selectedPrinter, breakdown, uploadStoredRows] = await Promise.all([
    resolvePrinterForOrder(),
      pricingService.calculateOrderPriceFromDb({
        items: itemRows,
        pageRangeSpec: finalPageRangeSpec,
        colorMode: finalColorMode,
        paperSize: finalPaperSize,
        sides: finalSides,
        copies: finalCopies,
        customUnitPrice: activeBarcode?.custom_unit_price || null,
        fixedAmount: activeBarcode?.fixed_amount || null,
      }),
      storedCheckPromise,
  ]);

  if (breakdown.totalPaise < 100) {
    const err = new Error('Minimum payable amount is ₹1.00');
    err.statusCode = 400;
    err.code = 'AMOUNT_BELOW_GATEWAY_MIN';
    throw err;
  }

  const storedKeySet = new Set(
    (Array.isArray(uploadStoredRows) ? uploadStoredRows : []).map((r) => r.doc_key)
  );

  const preparedItems = [];
  for (let idx = 0; idx < itemRows.length; idx += 1) {
    const item = itemRows[idx];
    const itemBreakdown = breakdown.itemBreakdowns?.[idx];
    const hasUploadBlob = item.document_token && storedKeySet.has(`upload:${item.document_token}`);
    const localFileExists = item.original_pdf_path && fs.existsSync(item.original_pdf_path);

        if (!hasUploadBlob && !localFileExists) {
          const err = new Error(
            `Uploaded PDF document "${item.original_filename || 'document.pdf'}" has expired or been purged. Please re-upload.`
          );
          err.statusCode = 410;
          err.code = 'DOCUMENT_PURGED';
          throw err;
        }

          const totalItemPages = Number(item.total_pages);
          const rangeInfo = parsePageRange(itemRows.length > 1 ? 'all' : finalPageRangeSpec, totalItemPages);
          const isAllPages =
            rangeInfo.pages.length === totalItemPages &&
            rangeInfo.pages.every((p, pIdx) => p === pIdx + 1);

          let extracted;
          if(isAllPages) {
            // Fast path: All pages selected! Skip downloading multi-MB BLOB from MySQL or re-extracting.
            extracted = {
              outputPath: item.original_pdf_path,
              checksum: item.original_checksum || null,
              pageCount: totalItemPages,
              engine: 'copy',
            };
          } else {
            // Custom page range (single-file order): download source PDF if needed, extract exact pages, and save processed PDF
            const sourcePdfPath = await documentStorageService.ensureLocalDocument({
              filePath: item.original_pdf_path,
              docKey: item.document_token ? `upload:${item.document_token}` : null,
              kind: 'upload',
            });
            if(!sourcePdfPath || !fs.existsSync(sourcePdfPath)) {
          const err = new Error('Uploaded PDF document has expired or been purged. Please re-upload.');
          err.statusCode = 410;
          err.code = 'DOCUMENT_PURGED';
          throw err;
        }
        const processedPath = path.join(
          env.storage.processedDir,
          `${order.order_uuid}_${item.document_token || item.id}_print.pdf`
        );
        extracted = await pdfService.extractPagesToPdf(
          sourcePdfPath,
          processedPath,
          rangeInfo.pages,
          totalItemPages,
          item.original_checksum || null
        );
        await documentStorageService.saveStoredDocument({
          docKey: item.document_token ? `processed:${item.document_token}` : `processed:${order.order_uuid}`,
          kind: 'processed',
          filePath: extracted.outputPath,
          sha256: extracted.checksum,
        });
      }

      preparedItems.push({
        item,
        itemBreakdown: itemBreakdown || {
          pageRangeSpec: rangeInfo.normalizedSpec,
          selectedPages: rangeInfo.pages,
          selectedPageCount: rangeInfo.pageCount,
          printablePages: breakdown.totalPrintablePages,
          physicalSheets: breakdown.totalPhysicalSheets,
          unitPrice: breakdown.unitPrice,
          lineSubtotal: breakdown.subtotalAmount,
        },
        extracted,
      });
    }

    return {
      order,
      item: itemRows[0],
      items: preparedItems,
      activeBarcode,
      selectedPrinter,
      breakdown,
      extracted: preparedItems[0].extracted,
      finalColorMode,
      finalPaperSize,
      finalSides,
      finalCopies,
      customerName,
      customerPhone,
      customerEmail,
      kioskSessionTokenHash,
    };
  }

  async function persistPreparedOrder({
    prepared,
    paymentRecord,
  }) {
    const {
      order,
      items,
      activeBarcode,
      selectedPrinter,
      breakdown,
      finalColorMode,
      finalPaperSize,
      finalSides,
      finalCopies,
      customerName,
      customerPhone,
      customerEmail,
      kioskSessionTokenHash,
    } = prepared;

    await db.withTransaction(async (conn) => {
      if (customerName || customerPhone || customerEmail) {
        await conn.execute(
          `UPDATE customers
         SET name = COALESCE(?, name), phone = COALESCE(?, phone), email = COALESCE(?, email)
         WHERE id = ?`,
          [customerName || null, customerPhone || null, customerEmail || null, order.customer_id]
        );
      }

      await conn.execute(
        `UPDATE print_orders
       SET session_token_hash = ?,
           assigned_printer_id = ?,
           source_barcode_id = COALESCE(?, source_barcode_id),
           color_mode = ?, paper_size = ?, sides = ?, copies = ?,
           page_range_spec = ?, total_pdf_pages = ?, selected_page_count = ?, printable_pages = ?, physical_sheets = ?,
           pricing_unit = ?, unit_price = ?, subtotal_amount = ?, discount_amount = ?,
           min_order_adjustment = ?, taxable_amount = ?, gst_rate = ?, gst_amount = ?, total_amount = ?,
           pricing_snapshot_json = ?,
           order_status = 'awaiting_payment',
           expires_at = DATE_ADD(NOW(), INTERVAL 60 MINUTE)
       WHERE id = ?`,
        [
          kioskSessionTokenHash,
          selectedPrinter.id,
          activeBarcode ? activeBarcode.id : null,
          finalColorMode,
          finalPaperSize,
          finalSides,
          finalCopies,
          breakdown.pageRangeSpec,
          breakdown.totalPdfPages,
          breakdown.selectedPageCount,
          breakdown.totalPrintablePages,
          breakdown.totalPhysicalSheets,
          breakdown.pricingUnit,
          breakdown.unitPrice,
          breakdown.subtotalAmount,
          breakdown.discountAmount,
          breakdown.minOrderAdjustment,
          breakdown.taxableAmount,
          breakdown.gstRatePercent,
          breakdown.gstAmount,
          breakdown.totalAmount,
          JSON.stringify(breakdown),
          order.id,
        ]
      );

      for (const entry of items) {
        const { item, itemBreakdown, extracted } = entry;
        await conn.execute(
          `UPDATE print_order_items
         SET processed_pdf_path = ?, processed_checksum = ?,
             page_range_spec = ?, selected_pages_json = ?, selected_page_count = ?,
             color_mode = ?, paper_size = ?, sides = ?, copies = ?,
             printable_pages = ?, physical_sheets = ?, unit_price = ?, line_subtotal = ?
         WHERE id = ?`,
          [
            extracted.outputPath,
            extracted.checksum,
            itemBreakdown.pageRangeSpec,
            JSON.stringify(itemBreakdown.selectedPages),
            itemBreakdown.selectedPageCount,
            finalColorMode,
            finalPaperSize,
            finalSides,
            finalCopies,
            itemBreakdown.printablePages,
            itemBreakdown.physicalSheets,
            itemBreakdown.unitPrice,
            itemBreakdown.lineSubtotal,
            item.id,
          ]
        );
      }

      await conn.execute(
        `UPDATE print_payments
       SET status = 'failed',
           failure_code = 'SUPERSEDED',
           failure_description = 'Replaced by newer payment attempt'
       WHERE order_id = ? AND status = 'created' AND method IN ('upi_counter', 'cash_counter')`,
        [order.id]
      );

      await conn.execute(
        `INSERT INTO print_payments
        (order_id, razorpay_order_id, amount, currency, method, status, raw_payload_json)
       VALUES (?, ?, ?, 'INR', ?, 'created', ?)`,
        [
          order.id,
          paymentRecord.gatewayOrderId,
          breakdown.totalAmount,
          paymentRecord.method || null,
          JSON.stringify(paymentRecord.rawPayload || {}),
        ]
      );
    });
  }

  async function createPaymentOrder(params) {
    const prepared = await prepareOrderForPayment(params);
    const receiptRef = `SP-${prepared.order.order_uuid.slice(0, 18)}`;

    const rzpOrder = await razorpayService.createRazorpayOrder({
      amountPaise: prepared.breakdown.totalPaise,
      currency: 'INR',
      receipt: receiptRef,
      notes: {
        order_uuid: prepared.order.order_uuid,
        color_mode: prepared.finalColorMode,
        paper_size: prepared.finalPaperSize,
        sides: prepared.finalSides,
        copies: String(prepared.finalCopies),
        barcode_code: prepared.activeBarcode?.barcode_code || '',
      },
    });

    await persistPreparedOrder({
      prepared,
      paymentRecord: {
        gatewayOrderId: rzpOrder.id,
        method: null,
        rawPayload: rzpOrder,
      },
    });

    return {
      keyId: razorpayService.getEffectiveKeyId(),
      orderUuid: prepared.order.order_uuid,
      razorpayOrderId: rzpOrder.id,
      amountPaise: prepared.breakdown.totalPaise,
      amount: prepared.breakdown.totalAmount,
      currency: 'INR',
      breakdown: prepared.breakdown,
      printer: {
        id: prepared.selectedPrinter.id,
        displayName: prepared.selectedPrinter.display_name,
        printerType: prepared.selectedPrinter.printer_type,
      },
    };
  }

  /**
   * Creates a Cash-at-Counter payment claim with immediate auto-printing by default.
   * Admin can still view and confirm cash collection in Admin Dashboard, but print job starts immediately.
   */
  async function createCashCounterOrder(params) {
    const rows = await db.query(
      `SELECT setting_key, setting_value FROM system_settings
     WHERE setting_key IN ('cash_counter_enabled', 'cash_counter_auto_print')`
    );
    const cfg = Object.fromEntries(rows.map((r) => [r.setting_key, r.setting_value]));
    const cashEnabled =
      cfg.cash_counter_enabled === undefined ? true : String(cfg.cash_counter_enabled).toLowerCase() !== 'false';
    if (!cashEnabled) {
      const err = new Error('Pay Cash at Counter is disabled in Admin Settings');
      err.statusCode = 400;
      err.code = 'CASH_NOT_ENABLED';
      throw err;
    }

    const autoPrint =
      cfg.cash_counter_auto_print === undefined ? false : String(cfg.cash_counter_auto_print).toLowerCase() === 'true';

    const prepared = await prepareOrderForPayment(params);
    const gatewayOrderId = `cash_cnt_${crypto.randomBytes(6).toString('hex')}`;
    const cashCode = `CASH-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

    await persistPreparedOrder({
      prepared,
      paymentRecord: {
        gatewayOrderId,
        method: 'cash_counter',
        rawPayload: {
          type: 'cash_counter',
          cashCode,
          customerName: params.customerName || null,
          customerPhone: params.customerPhone || null,
          requestedAt: new Date().toISOString(),
          counterCashConfirmed: false,
          autoPrinted: autoPrint,
        },
      },
    });

    if (autoPrint) {
      const finalized = await finalizeVerifiedPayment({
        razorpayOrderId: gatewayOrderId,
        razorpayPaymentId: `counter_${cashCode}_${Date.now()}`,
        verificationSource: 'cash_counter_autoprint',
        rawPaymentPayload: {
          type: 'cash_counter',
          cashCode,
          customerName: params.customerName || null,
          customerPhone: params.customerPhone || null,
          requestedAt: new Date().toISOString(),
          counterCashConfirmed: false,
          autoPrinted: true,
          method: 'cash_counter',
        },
      });

      return {
        paymentMode: 'cash_counter',
        orderUuid: prepared.order.order_uuid,
        orderNumber: finalized.orderNumber,
        gatewayOrderId,
        cashCode,
        amount: prepared.breakdown.totalAmount,
        breakdown: prepared.breakdown,
        autoPrinted: true,
        paymentStatus: 'paid',
        barcode: finalized.barcode,
        printer: {
          id: prepared.selectedPrinter.id,
          displayName: prepared.selectedPrinter.display_name,
          printerType: prepared.selectedPrinter.printer_type,
        },
      };
    }

    return {
      paymentMode: 'cash_counter',
      orderUuid: prepared.order.order_uuid,
      gatewayOrderId,
      cashCode,
      amount: prepared.breakdown.totalAmount,
      breakdown: prepared.breakdown,
      autoPrinted: false,
      paymentStatus: 'pending',
      printer: {
        id: prepared.selectedPrinter.id,
        displayName: prepared.selectedPrinter.display_name,
        printerType: prepared.selectedPrinter.printer_type,
      },
    };
  }

  /**
   * Creates a UPI Counter-Assisted QR payment claim (requires explicit admin verification or webhook).
   */
  async function createUpiCounterOrder(params) {
    const rows = await db.query(
      `SELECT setting_key, setting_value FROM system_settings
     WHERE setting_key IN ('upi_fallback_enabled', 'upi_vpa', 'upi_merchant_name')`
    );
    const cfg = Object.fromEntries(rows.map((r) => [r.setting_key, r.setting_value]));
    if (String(cfg.upi_fallback_enabled).toLowerCase() !== 'true' || !cfg.upi_vpa) {
      const err = new Error('UPI QR Counter Payment is not enabled in Admin Settings');
      err.statusCode = 400;
      err.code = 'UPI_NOT_ENABLED';
      throw err;
    }

    const prepared = await prepareOrderForPayment(params);
    const gatewayOrderId = `upi_cnt_${crypto.randomBytes(6).toString('hex')}`;
    const upiUri = `upi://pay?pa=${encodeURIComponent(cfg.upi_vpa)}&pn=${encodeURIComponent(
      cfg.upi_merchant_name || 'RMSoftSpeed'
    )}&am=${encodeURIComponent(prepared.breakdown.totalAmount)}&cu=INR&tn=${encodeURIComponent(
      `Print ${prepared.order.order_uuid.slice(0, 8)}`
    )}`;

    await persistPreparedOrder({
      prepared,
      paymentRecord: {
        gatewayOrderId,
        method: 'upi_counter',
        rawPayload: {
          type: 'upi_counter_pending',
          upiVpa: cfg.upi_vpa,
          utr: params.utr || null,
          claimedAt: new Date().toISOString(),
        },
      },
    });

    return {
      paymentMode: 'upi_counter',
      orderUuid: prepared.order.order_uuid,
      gatewayOrderId,
      amount: prepared.breakdown.totalAmount,
      upiVpa: cfg.upi_vpa,
      upiMerchantName: cfg.upi_merchant_name || 'RMSoftSpeed',
      upiUri,
      breakdown: prepared.breakdown,
      printer: {
        id: prepared.selectedPrinter.id,
        displayName: prepared.selectedPrinter.display_name,
        printerType: prepared.selectedPrinter.printer_type,
      },
    };
  }

  async function submitUpiUtrClaim({ orderUuid, gatewayOrderId, utr }) {
    const cleanUtr = String(utr || '').trim();
    if (cleanUtr.length < 4) {
      const err = new Error('Please enter a valid UPI Transaction ID / UTR (min 4 characters)');
      err.statusCode = 400;
      throw err;
    }
    const rows = await db.query(
      `SELECT p.id, p.raw_payload_json, p.status
     FROM print_payments p
     JOIN print_orders o ON o.id = p.order_id
     WHERE o.order_uuid = ? AND p.razorpay_order_id = ?
     LIMIT 1`,
      [orderUuid, gatewayOrderId]
    );
    if (rows.length === 0) {
      const err = new Error('Payment claim record not found');
      err.statusCode = 404;
      throw err;
    }
    let payload = {};
    try {
      payload =
        typeof rows[0].raw_payload_json === 'string'
          ? JSON.parse(rows[0].raw_payload_json)
          : rows[0].raw_payload_json || {};
    } catch {
      payload = {};
    }
    payload.utr = cleanUtr;
    payload.customerConfirmedAt = new Date().toISOString();
    await db.query(`UPDATE print_payments SET raw_payload_json = ? WHERE id = ?`, [
      JSON.stringify(payload),
      rows[0].id,
    ]);
    return { ok: true, utr: cleanUtr, awaitingCounterApproval: true };
  }

  async function approveCounterPayment({ paymentId, adminUserId, note = '', ipAddress, userAgent }) {
    const rows = await db.query(
      `SELECT p.*, o.order_uuid, o.order_number
     FROM print_payments p
     JOIN print_orders o ON o.id = p.order_id
     WHERE p.id = ? LIMIT 1`,
      [paymentId]
    );
    if (rows.length === 0) {
      const err = new Error('Payment record not found');
      err.statusCode = 404;
      throw err;
    }
    const payment = rows[0];

    let rawPayload = {};
    try {
      rawPayload =
        typeof payment.raw_payload_json === 'string'
          ? JSON.parse(payment.raw_payload_json)
          : payment.raw_payload_json || {};
    } catch {
      rawPayload = {};
    }

    // If already auto-printed, mark cash physically collected by admin
    if (payment.status === 'captured') {
      rawPayload.counterCashConfirmed = true;
      rawPayload.confirmedByAdminId = adminUserId;
      rawPayload.confirmedAt = new Date().toISOString();
      rawPayload.note = note || 'Confirmed cash received at counter';

      await db.query(
        `UPDATE print_payments SET raw_payload_json = ? WHERE id = ?`,
        [JSON.stringify(rawPayload), payment.id]
      );

      await logAdminActivity({
        userId: adminUserId,
        action: 'COUNTER_PAYMENT_APPROVED',
        entityType: 'print_payment',
        entityId: payment.id,
        ipAddress,
        userAgent,
        details: { orderUuid: payment.order_uuid, orderNumber: payment.order_number, note: rawPayload.note },
      });

      return {
        alreadyProcessed: true,
        confirmed: true,
        orderNumber: payment.order_number,
        orderUuid: payment.order_uuid,
      };
    }

    const refId = `counter_${rawPayload.cashCode || rawPayload.utr || payment.id}_${Date.now()}`;

    const finalized = await finalizeVerifiedPayment({
      razorpayOrderId: payment.razorpay_order_id,
      razorpayPaymentId: refId,
      verificationSource: 'admin_counter',
      rawPaymentPayload: {
        ...rawPayload,
        method: payment.method || 'upi_counter',
        counterCashConfirmed: true,
        approvedByAdminId: adminUserId,
        note,
      },
    });

    await logAdminActivity({
      userId: adminUserId,
      action: 'COUNTER_PAYMENT_APPROVED',
      entityType: 'print_payment',
      entityId: payment.id,
      ipAddress,
      userAgent,
      details: { orderUuid: payment.order_uuid, orderNumber: finalized.orderNumber, note },
    });

    return finalized;
  }

  /**
   * Atomically marks a verified payment captured, generates unique SPYYYYMMDDXXXX barcode,
   * and enqueues exactly one print_queue + print_jobs entry.
   */
  async function finalizeVerifiedPayment({
    razorpayOrderId,
    razorpayPaymentId,
    razorpaySignature = null,
    verificationSource,
    rawPaymentPayload = null,
  }) {
    const queuedJobsForBroadcast = [];

    const result = await db.withTransaction(async (conn) => {
      const [paymentRows] = await conn.execute(
        'SELECT * FROM print_payments WHERE razorpay_order_id = ? FOR UPDATE',
        [razorpayOrderId]
      );
      if (paymentRows.length === 0) {
        const err = new Error(`Unknown payment order reference: ${razorpayOrderId}`);
        err.statusCode = 404;
        err.code = 'PAYMENT_ORDER_NOT_FOUND';
        throw err;
      }
      const payment = paymentRows[0];

      const [orderRows] = await conn.execute(
        'SELECT * FROM print_orders WHERE id = ? FOR UPDATE',
        [payment.order_id]
      );
      const order = orderRows[0];

      if (order.payment_status === 'paid' && order.order_number) {
        const [barcodes] = await conn.execute(
          'SELECT * FROM barcode_records WHERE order_id = ? LIMIT 1',
          [order.id]
        );
        const [jobs] = await conn.execute(
          'SELECT * FROM print_jobs WHERE order_id = ? ORDER BY id ASC',
          [order.id]
        );
        return {
          alreadyProcessed: true,
          orderNumber: order.order_number,
          orderUuid: order.order_uuid,
          barcode: barcodes[0] || null,
          job: jobs[0] || null,
          jobs,
        };
      }

      if (rawPaymentPayload && rawPaymentPayload.amount != null) {
        const expectedPaise = parseDecimalToPaise(order.total_amount);
        if (Number(rawPaymentPayload.amount) !== expectedPaise) {
          const err = new Error(
            `Payment amount mismatch: expected ${expectedPaise} paise, got ${rawPaymentPayload.amount}`
          );
          err.statusCode = 400;
          err.code = 'PAYMENT_AMOUNT_MISMATCH';
          throw err;
        }
      }

      await conn.execute(
        `UPDATE print_payments
       SET razorpay_payment_id = COALESCE(?, razorpay_payment_id),
           razorpay_signature = COALESCE(?, razorpay_signature),
           method = COALESCE(?, method),
           status = 'captured',
           verification_source = ?,
           verified_at = NOW(),
           raw_payload_json = COALESCE(?, raw_payload_json)
       WHERE id = ?`,
        [
          razorpayPaymentId,
          razorpaySignature,
          rawPaymentPayload?.method || null,
          verificationSource,
          rawPaymentPayload ? JSON.stringify(rawPaymentPayload) : null,
          payment.id,
        ]
      );

      const orderNumber = order.order_number || (await barcodeService.generateNextOrderBarcodeInTx(conn));
      await conn.execute(
        `UPDATE print_orders
       SET order_number = ?, payment_status = 'paid', order_status = 'paid', paid_at = NOW()
       WHERE id = ?`,
        [orderNumber, order.id]
      );

      let extraPrintOptions = null;
      if (order.source_barcode_id) {
        await conn.execute(
          `UPDATE print_barcodes SET use_count = use_count + 1, last_used_at = NOW() WHERE id = ?`,
          [order.source_barcode_id]
        );
        const [pbRows] = await conn.execute(
          `SELECT print_options_json FROM print_barcodes WHERE id = ? LIMIT 1`,
          [order.source_barcode_id]
        );
        if (pbRows.length > 0 && pbRows[0].print_options_json) {
          extraPrintOptions =
            typeof pbRows[0].print_options_json === 'string'
              ? JSON.parse(pbRows[0].print_options_json)
              : pbRows[0].print_options_json;
        }
      }

      const updatedOrder = { ...order, order_number: orderNumber, payment_status: 'paid' };
      const barcode = await barcodeService.createBarcodeRecordInTx(conn, {
        orderId: order.id,
        barcodeValue: orderNumber,
      });

      const [items] = await conn.execute(
        'SELECT * FROM print_order_items WHERE order_id = ? ORDER BY id ASC',
        [order.id]
      );
      const firstItem = items[0];

      let printer;
      if (order.assigned_printer_id) {
        const [pRows] = await conn.execute('SELECT * FROM printers WHERE id = ? LIMIT 1', [
          order.assigned_printer_id,
        ]);
        printer = printerService.normalizePrinterRow(pRows[0]);
      }
      if (!printer || !printer.is_enabled) {
        printer = await printerService.selectPrinterForJob({
          colorMode: firstItem.color_mode,
          paperSize: firstItem.paper_size,
          sides: firstItem.sides,
        });
      }

        const queuedJobs = [];
        for (let idx = 0; idx < items.length; idx += 1) {
          const item = items[idx];
          const enqueueRes = await queueService.enqueuePrintJobInTx(conn, {
            order: updatedOrder,
            orderItem: item,
            printer,
            isReprint: false,
            extraPrintOptions,
            jobIndex: idx + 1,
            totalJobsInOrder: items.length,
          });
          if (enqueueRes.job) {
            queuedJobs.push(enqueueRes.job);
          }
          if (enqueueRes.created && enqueueRes.job) {
            queuedJobsForBroadcast.push(enqueueRes.job);
          }
        }

        await logPrintEvent({
          printJobId: queuedJobs[0]?.id || null,
          orderId: order.id,
          printerId: printer.id,
          eventType: 'PAYMENT_VERIFIED',
          level: 'info',
          message: `Payment ${razorpayPaymentId} verified via ${verificationSource}; order ${orderNumber} queued (${items.length} file${items.length > 1 ? 's' : ''})`,
          details: { razorpayOrderId, razorpayPaymentId, verificationSource, fileCount: items.length },
          conn,
        });

        return {
          alreadyProcessed: false,
          orderNumber,
          orderUuid: order.order_uuid,
          barcode,
          job: queuedJobs[0] || null,
          jobs: queuedJobs,
        };
      });

      for (const job of queuedJobsForBroadcast) {
        queueService.notifyAgentsJobAvailable(job);
      }

      return result;
    }

    async function verifyCheckoutPayment({
      razorpayOrderId,
      razorpayPaymentId,
      razorpaySignature,
    }) {
      const sigValid = razorpayService.verifyCheckoutSignature({
        razorpayOrderId,
        razorpayPaymentId,
        razorpaySignature,
      });

      if (!sigValid) {
        const err = new Error('Invalid Razorpay payment signature');
        err.statusCode = 400;
        err.code = 'INVALID_PAYMENT_SIGNATURE';
        throw err;
      }

      let rzpPayment = null;
      try {
        rzpPayment = await razorpayService.fetchPaymentDetails(razorpayPaymentId);
        if (rzpPayment && rzpPayment.order_id && rzpPayment.order_id !== razorpayOrderId) {
          const err = new Error('Razorpay payment does not belong to this order');
          err.statusCode = 400;
          err.code = 'PAYMENT_ORDER_MISMATCH';
          throw err;
        }
        if (rzpPayment && rzpPayment.status === 'failed') {
          await recordPaymentFailure({
            razorpayOrderId,
            razorpayPaymentId,
            failureCode: rzpPayment.error_code || 'PAYMENT_FAILED',
            failureDescription: rzpPayment.error_description || 'Payment failed at gateway',
            rawPayload: rzpPayment,
          });
          const err = new Error(rzpPayment.error_description || 'Payment failed at Razorpay');
          err.statusCode = 402;
          err.code = 'PAYMENT_FAILED';
          throw err;
        }
        if (rzpPayment && rzpPayment.status !== 'captured' && rzpPayment.status !== 'authorized') {
          const err = new Error(`Payment status is "${rzpPayment.status}", not captured`);
          err.statusCode = 402;
          err.code = 'PAYMENT_NOT_CAPTURED';
          throw err;
        }
      } catch (err) {
        if (err.statusCode) throw err;
        logger.warn('Could not fetch payment from Razorpay API during callback; signature was valid', {
          error: err.message,
          razorpayPaymentId,
        });
      }

      if (rzpPayment && rzpPayment.status === 'authorized') {
        await db.query(
          `UPDATE print_payments SET razorpay_payment_id = ?, razorpay_signature = ?, status = 'authorized', raw_payload_json = ?
       WHERE razorpay_order_id = ?`,
          [razorpayPaymentId, razorpaySignature, JSON.stringify(rzpPayment), razorpayOrderId]
        );
        await db.query(
          `UPDATE print_orders o
       JOIN print_payments p ON p.order_id = o.id
       SET o.payment_status = 'authorized'
       WHERE p.razorpay_order_id = ? AND o.payment_status = 'pending'`,
          [razorpayOrderId]
        );
        const err = new Error('Payment is authorized but awaiting capture confirmation via Razorpay webhook');
        err.statusCode = 202;
        err.code = 'PAYMENT_PENDING_CAPTURE';
        throw err;
      }

      return finalizeVerifiedPayment({
        razorpayOrderId,
        razorpayPaymentId,
        razorpaySignature,
        verificationSource: 'callback',
        rawPaymentPayload: rzpPayment,
      });
    }

    async function recordPaymentFailure({
      razorpayOrderId,
      razorpayPaymentId = null,
      failureCode = 'GATEWAY_FAILED',
      failureDescription = 'Payment failed or cancelled',
      rawPayload = null,
    }) {
      await db.withTransaction(async (conn) => {
        const [rows] = await conn.execute(
          'SELECT * FROM print_payments WHERE razorpay_order_id = ? FOR UPDATE',
          [razorpayOrderId]
        );
        if (rows.length === 0) return;
        const payment = rows[0];
        if (payment.status === 'captured') return;

        await conn.execute(
          `UPDATE print_payments
       SET razorpay_payment_id = COALESCE(?, razorpay_payment_id),
           status = 'failed',
           failure_code = ?,
           failure_description = ?,
           raw_payload_json = COALESCE(?, raw_payload_json)
       WHERE id = ?`,
          [
            razorpayPaymentId,
            String(failureCode).slice(0, 80),
            String(failureDescription).slice(0, 255),
            rawPayload ? JSON.stringify(rawPayload) : null,
            payment.id,
          ]
        );

        await conn.execute(
          `UPDATE print_orders
       SET payment_status = 'failed'
       WHERE id = ? AND payment_status IN ('pending', 'authorized')`,
          [payment.order_id]
        );
      });
    }

    async function processWebhookEvent({ rawBodyBuffer, signatureHeader, eventIdHeader }) {
      const sigValid = razorpayService.verifyWebhookSignature(rawBodyBuffer, signatureHeader);
      const payloadHash = sha256Hex(rawBodyBuffer);
      let payload;
      try {
        payload = JSON.parse(rawBodyBuffer.toString('utf8'));
      } catch {
        const err = new Error('Invalid webhook JSON payload');
        err.statusCode = 400;
        throw err;
      }

      const eventId = eventIdHeader || payload.id || `hash_${payloadHash}`;
      const eventType = payload.event || 'unknown';
      const paymentEntity = payload?.payload?.payment?.entity || null;
      const orderEntity = payload?.payload?.order?.entity || null;
      const razorpayOrderId = paymentEntity?.order_id || orderEntity?.id || null;
      const razorpayPaymentId = paymentEntity?.id || null;

      let existingRow = null;
      try {
        await db.query(
          `INSERT INTO payment_webhook_events
        (event_id, event_type, razorpay_order_id, razorpay_payment_id, signature_valid, payload_hash, payload_json, processing_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'received')`,
          [
            eventId,
            eventType,
            razorpayOrderId,
            razorpayPaymentId,
            sigValid ? 1 : 0,
            payloadHash,
            JSON.stringify(payload),
          ]
        );
      } catch (err) {
        if (err.code === 'ER_DUP_ENTRY') {
          const rows = await db.query(
            'SELECT * FROM payment_webhook_events WHERE event_id = ? LIMIT 1',
            [eventId]
          );
          existingRow = rows[0] || null;
          if (existingRow && existingRow.processing_status === 'processed') {
            return { duplicate: true, eventId, eventType };
          }
        } else {
          throw err;
        }
      }

      if (!sigValid) {
        await db.query(
          `UPDATE payment_webhook_events
       SET processing_status = 'failed', error_message = 'Invalid webhook signature', processed_at = NOW()
       WHERE event_id = ?`,
          [eventId]
        );
        const err = new Error('Invalid Razorpay webhook signature');
        err.statusCode = 401;
        err.code = 'INVALID_WEBHOOK_SIGNATURE';
        throw err;
      }

      try {
        if ((eventType === 'payment.captured' || eventType === 'order.paid') && razorpayOrderId) {
          const pId = razorpayPaymentId || `order_paid_${razorpayOrderId}`;
          await finalizeVerifiedPayment({
            razorpayOrderId,
            razorpayPaymentId: pId,
            verificationSource: 'webhook',
            rawPaymentPayload: paymentEntity || orderEntity,
          });
        } else if (eventType === 'payment.failed' && razorpayOrderId) {
          await recordPaymentFailure({
            razorpayOrderId,
            razorpayPaymentId,
            failureCode: paymentEntity?.error_code || 'WEBHOOK_PAYMENT_FAILED',
            failureDescription: paymentEntity?.error_description || 'Payment failed',
            rawPayload: paymentEntity,
          });
        }

        await db.query(
          `UPDATE payment_webhook_events
       SET processing_status = 'processed', processed_at = NOW()
       WHERE event_id = ?`,
          [eventId]
        );
        return { duplicate: false, eventId, eventType, processed: true };
      } catch (err) {
        await db.query(
          `UPDATE payment_webhook_events
       SET processing_status = 'failed', error_message = ?, processed_at = NOW()
       WHERE event_id = ?`,
          [String(err.message).slice(0, 255), eventId]
        );
        throw err;
      }
    }

    async function reconcileOrderPayment(orderUuid) {
      const rows = await db.query(
        `SELECT p.razorpay_order_id, o.payment_status
     FROM print_orders o
     JOIN print_payments p ON p.order_id = o.id
     WHERE o.order_uuid = ?
     ORDER BY p.id DESC LIMIT 1`,
        [orderUuid]
      );
      if (rows.length === 0 || rows[0].payment_status === 'paid') {
        return null;
      }
      const rzpOrderId = rows[0].razorpay_order_id;
      if (!rzpOrderId || rzpOrderId.startsWith('upi_cnt_') || rzpOrderId.startsWith('cash_cnt_')) return null;
      try {
        const resp = await razorpayService.fetchOrderPayments(rzpOrderId);
        const items = resp?.items || [];
        const captured = items.find((p) => p.status === 'captured');
        if (captured) {
          return finalizeVerifiedPayment({
            razorpayOrderId: rzpOrderId,
            razorpayPaymentId: captured.id,
            verificationSource: 'reconcile',
            rawPaymentPayload: captured,
          });
        }
      } catch {
        return null;
      }
      return null;
    }

    module.exports = {
      createPaymentOrder,
      createCashCounterOrder,
      createUpiCounterOrder,
      submitUpiUtrClaim,
      approveCounterPayment,
      verifyCheckoutPayment,
      finalizeVerifiedPayment,
      recordPaymentFailure,
      processWebhookEvent,
      reconcileOrderPayment,
    };
