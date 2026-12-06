const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('../config/database');
const env = require('../config/env');
const logger = require('../config/logger');
const { sha256Hex, timingSafeEqualHex } = require('../utils/crypto');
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
    `SELECT * FROM print_barcodes WHERE barcode_code = ? LIMIT 1`,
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
  let activeBarcode = barcodeCode ? await resolveActiveBarcodeForOrder(barcodeCode) : null;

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
  if (order.payment_status === 'refunded') {
    const err = new Error('Order has been refunded and cannot be paid again');
    err.statusCode = 409;
    err.code = 'ORDER_ALREADY_REFUNDED';
    throw err;
  }
  if (order.order_status === 'cancelled') {
    const err = new Error('Order has been cancelled. Please upload your file again.');
    err.statusCode = 409;
    err.code = 'ORDER_CANCELLED';
    throw err;
  }

  // Always enforce the order's saved source_barcode_id (prevents bypassing locked price/config by omitting barcodeCode)
  if (order.source_barcode_id) {
    if (activeBarcode && Number(activeBarcode.id) !== Number(order.source_barcode_id)) {
      const err = new Error('Order does not match the active print barcode');
      err.statusCode = 400;
      err.code = 'BARCODE_MISMATCH';
      throw err;
    }
    if (!activeBarcode) {
      const pbRows = await db.query(`SELECT barcode_code FROM print_barcodes WHERE id = ? LIMIT 1`, [
        order.source_barcode_id,
      ]);
      if (pbRows.length > 0) {
        activeBarcode = await resolveActiveBarcodeForOrder(pbRows[0].barcode_code);
      }
    }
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
    return printerService.selectPrinterForJob({
      colorMode: finalColorMode,
      paperSize: finalPaperSize,
      sides: finalSides,
      preferredPrinterId: activeBarcode?.assigned_printer_id || order.assigned_printer_id || null,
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
        customUnitPrice:
          activeBarcode?.custom_unit_price != null && Number(activeBarcode.custom_unit_price) > 0
            ? activeBarcode.custom_unit_price
            : null,
        fixedAmount:
          activeBarcode?.fixed_amount != null && Number(activeBarcode.fixed_amount) > 0
            ? activeBarcode.fixed_amount
            : null,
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

    return db.withTransaction(async (conn) => {
      if (customerName || customerPhone || customerEmail) {
        await conn.execute(
          `UPDATE customers
         SET name = COALESCE(?, name), phone = COALESCE(?, phone), email = COALESCE(?, email)
         WHERE id = ?`,
          [customerName || null, customerPhone || null, customerEmail || null, order.customer_id]
        );
      }

      let orderNumber = order.order_number || null;
      if (!orderNumber) {
        orderNumber = await barcodeService.generateNextOrderBarcodeInTx(conn);
      }

      const [updOrderRes] = await conn.execute(
        `UPDATE print_orders
       SET order_number = COALESCE(order_number, ?),
           session_token_hash = ?,
           assigned_printer_id = ?,
           source_barcode_id = COALESCE(source_barcode_id, ?),
           color_mode = ?, paper_size = ?, sides = ?, copies = ?,
           page_range_spec = ?, total_pdf_pages = ?, selected_page_count = ?, printable_pages = ?, physical_sheets = ?,
           pricing_unit = ?, unit_price = ?, subtotal_amount = ?, discount_amount = ?,
           min_order_adjustment = ?, taxable_amount = ?, gst_rate = ?, gst_amount = ?, total_amount = ?,
           pricing_snapshot_json = ?,
           payment_status = 'pending',
           order_status = 'awaiting_payment',
           expires_at = DATE_ADD(NOW(), INTERVAL 60 MINUTE)
       WHERE id = ? AND payment_status NOT IN ('paid', 'refunded') AND order_status != 'cancelled'`,
        [
          orderNumber,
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
      if (updOrderRes.affectedRows === 0) {
        const err = new Error('Order can no longer accept payment (already paid, refunded, or cancelled)');
        err.statusCode = 409;
        err.code = 'ORDER_LOCKED';
        throw err;
      }

      const resolvedRawPayload =
        typeof paymentRecord.rawPayload === 'function'
          ? paymentRecord.rawPayload(orderNumber)
          : paymentRecord.rawPayload || {};

      await Promise.all([
        ...items.map(({ item, itemBreakdown, extracted }) =>
          conn.execute(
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
          )
        ),
        // Supersede ALL previous pending ('created') payment attempts (including prior Razorpay orders)
        conn.execute(
          `UPDATE print_payments
         SET status = 'failed',
             failure_code = 'SUPERSEDED',
             failure_description = 'Replaced by newer payment attempt'
         WHERE order_id = ? AND status = 'created'`,
          [order.id]
        ),
      ]);

      await conn.execute(
        `INSERT INTO print_payments
        (order_id, razorpay_order_id, amount, currency, method, status, raw_payload_json)
       VALUES (?, ?, ?, 'INR', ?, 'created', ?)`,
        [
          order.id,
          paymentRecord.gatewayOrderId,
          breakdown.totalAmount,
          paymentRecord.method || null,
          JSON.stringify(resolvedRawPayload),
        ]
      );

      return { orderNumber };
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

    const { orderNumber } = await persistPreparedOrder({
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
      orderNumber,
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
    const [rows, prepared] = await Promise.all([
      db.query(
        `SELECT setting_key, setting_value FROM system_settings
       WHERE setting_key IN ('cash_counter_enabled', 'cash_counter_auto_print')`
      ),
      prepareOrderForPayment(params),
    ]);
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

    const gatewayOrderId = `cash_cnt_${crypto.randomBytes(6).toString('hex')}`;

    const { orderNumber } = await persistPreparedOrder({
      prepared,
      paymentRecord: {
        gatewayOrderId,
        method: 'cash_counter',
        rawPayload: (assignedOrderNumber) => ({
          type: 'cash_counter',
          cashCode: assignedOrderNumber,
          customerName: params.customerName || null,
          customerPhone: params.customerPhone || null,
          requestedAt: new Date().toISOString(),
          counterCashConfirmed: false,
          autoPrinted: autoPrint,
        }),
      },
    });
    const cashCode = orderNumber;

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
      orderNumber,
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

    const { orderNumber } = await persistPreparedOrder({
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
      orderNumber,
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

  async function submitUpiUtrClaim({ orderUuid, gatewayOrderId, utr, kioskSessionTokenHash }) {
    const cleanUtr = String(utr || '').trim();
    if (cleanUtr.length < 4) {
      const err = new Error('Please enter a valid UPI Transaction ID / UTR (min 4 characters)');
      err.statusCode = 400;
      throw err;
    }
    const rows = await db.query(
      `SELECT p.id, p.raw_payload_json, p.status, p.method, o.session_token_hash
     FROM print_payments p
     JOIN print_orders o ON o.id = p.order_id
     WHERE o.order_uuid = ? AND p.razorpay_order_id = ?
       AND p.method = 'upi_counter' AND p.status = 'created'
     LIMIT 1`,
      [orderUuid, gatewayOrderId]
    );
    if (rows.length === 0) {
      const err = new Error('Pending UPI counter payment claim not found');
      err.statusCode = 404;
      throw err;
    }
    if (
      !kioskSessionTokenHash ||
      !rows[0].session_token_hash ||
      !timingSafeEqualHex(String(rows[0].session_token_hash), String(kioskSessionTokenHash))
    ) {
      const err = new Error('Unauthorized to update this payment claim');
      err.statusCode = 403;
      err.code = 'ORDER_ACCESS_DENIED';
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
    await db.query(
      `UPDATE print_payments SET raw_payload_json = ? WHERE id = ? AND method = 'upi_counter' AND status = 'created'`,
      [JSON.stringify(payload), rows[0].id]
    );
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
    if (!['cash_counter', 'upi_counter'].includes(String(payment.method || ''))) {
      const err = new Error('Only Cash-at-Counter or UPI-Counter payment claims can be approved via counter approval');
      err.statusCode = 400;
      err.code = 'NOT_COUNTER_PAYMENT';
      throw err;
    }

    let rawPayload = {};
    try {
      rawPayload =
        typeof payment.raw_payload_json === 'string'
          ? JSON.parse(payment.raw_payload_json)
          : payment.raw_payload_json || {};
    } catch {
      rawPayload = {};
    }

    // If already auto-printed cash counter order, mark cash physically collected by admin
    if (payment.status === 'captured') {
      if (payment.method !== 'cash_counter') {
        const err = new Error('This counter payment has already been approved and captured');
        err.statusCode = 409;
        err.code = 'PAYMENT_ALREADY_CAPTURED';
        throw err;
      }
      rawPayload.counterCashConfirmed = true;
      rawPayload.confirmedByAdminId = adminUserId;
      rawPayload.confirmedAt = new Date().toISOString();
      rawPayload.note = note || 'Confirmed cash received at counter';

      await Promise.all([
        db.query(
          `UPDATE print_payments SET raw_payload_json = ? WHERE id = ?`,
          [JSON.stringify(rawPayload), payment.id]
        ),
        logAdminActivity({
          userId: adminUserId,
          action: 'COUNTER_PAYMENT_APPROVED',
          entityType: 'print_payment',
          entityId: payment.id,
          ipAddress,
          userAgent,
          details: { orderUuid: payment.order_uuid, orderNumber: payment.order_number, note: rawPayload.note },
        }),
      ]);

      return {
        alreadyProcessed: true,
        confirmed: true,
        orderNumber: payment.order_number,
        orderUuid: payment.order_uuid,
      };
    }

    if (payment.status !== 'created') {
      const err = new Error(`Cannot approve counter payment in "${payment.status}" status`);
      err.statusCode = 409;
      err.code = 'PAYMENT_NOT_PENDING';
      throw err;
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

      // Prevent post-refund / in-flight refund replay attacks from flipping payments/orders back to paid/captured
      if (
        payment.status === 'refunded' ||
        payment.status === 'refund_pending' ||
        order.payment_status === 'refunded'
      ) {
        const err = new Error('This payment has been refunded (or refund is in progress) and cannot be re-verified');
        err.statusCode = 409;
        err.code = 'PAYMENT_ALREADY_REFUNDED';
        throw err;
      }

      if (order.payment_status === 'paid' && order.order_number) {
        // Detect if a DIFFERENT Razorpay payment was captured on an already-paid order (double-charge)
        if (payment.status !== 'captured' && razorpayPaymentId && payment.razorpay_payment_id !== razorpayPaymentId) {
          const dupPayload = {
            ...(rawPaymentPayload && typeof rawPaymentPayload === 'object' ? rawPaymentPayload : {}),
            duplicatePaymentDetected: true,
            duplicateDetectedAt: new Date().toISOString(),
          };
          await conn.execute(
            `UPDATE print_payments
             SET razorpay_payment_id = COALESCE(?, razorpay_payment_id),
                 razorpay_signature = COALESCE(?, razorpay_signature),
                 method = COALESCE(?, method),
                 status = 'captured',
                 verification_source = ?,
                 verified_at = NOW(),
                 failure_code = 'DUPLICATE_PAYMENT',
                 failure_description = 'Order was already paid by another transaction; refund required',
                 raw_payload_json = ?
             WHERE id = ?`,
            [
              razorpayPaymentId,
              razorpaySignature,
              rawPaymentPayload?.method || null,
              verificationSource,
              JSON.stringify(dupPayload),
              payment.id,
            ]
          );
          await logPrintEvent({
            orderId: order.id,
            eventType: 'DUPLICATE_PAYMENT_DETECTED',
            level: 'error',
            message: `Duplicate payment ${razorpayPaymentId} captured for already-paid order ${order.order_number}; admin refund required`,
            details: { razorpayOrderId, razorpayPaymentId, verificationSource },
            conn,
          });
        }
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

      // Fetch order items BEFORE marking paid to validate items/pages match the billed snapshot (C-1 protection)
      const [items] = await conn.execute(
        'SELECT * FROM print_order_items WHERE order_id = ? ORDER BY id ASC',
        [order.id]
      );
      if (items.length === 0) {
        const err = new Error('Order has no printable items attached');
        err.statusCode = 400;
        err.code = 'ORDER_ITEM_MISSING';
        throw err;
      }

      const paymentPaise = parseDecimalToPaise(payment.amount);
      const orderPaise = parseDecimalToPaise(order.total_amount);
      if (paymentPaise !== orderPaise) {
        const err = new Error('Payment amount no longer matches current order total');
        err.statusCode = 409;
        err.code = 'PAYMENT_AMOUNT_MISMATCH';
        throw err;
      }

      let snapshot = null;
      try {
        snapshot =
          typeof order.pricing_snapshot_json === 'string'
            ? JSON.parse(order.pricing_snapshot_json)
            : order.pricing_snapshot_json;
      } catch {
        snapshot = null;
      }
      const currentTotalPages = items.reduce((acc, it) => acc + Number(it.total_pages || 0), 0);
      if (
        (snapshot?.fileCount != null && Number(snapshot.fileCount) !== items.length) ||
        (order.total_pdf_pages != null && currentTotalPages !== Number(order.total_pdf_pages))
      ) {
        const err = new Error('Order items changed after payment initiation; payment verification rejected');
        err.statusCode = 409;
        err.code = 'ORDER_ITEMS_TAMPERED';
        throw err;
      }

      if (rawPaymentPayload && rawPaymentPayload.amount != null) {
        if (Number(rawPaymentPayload.amount) !== orderPaise) {
          const err = new Error(
            `Payment amount mismatch: expected ${orderPaise} paise, got ${rawPaymentPayload.amount}`
          );
          err.statusCode = 400;
          err.code = 'PAYMENT_AMOUNT_MISMATCH';
          throw err;
        }
      }

      let extraPrintOptions = null;
      if (order.source_barcode_id) {
        // Lock barcode row FOR UPDATE to atomically enforce max_uses / active / expiry
        const [pbRows] = await conn.execute(
          `SELECT id, is_active, max_uses, use_count, expires_at, print_options_json
           FROM print_barcodes
           WHERE id = ?
           FOR UPDATE`,
          [order.source_barcode_id]
        );
        if (pbRows.length > 0) {
          const pb = pbRows[0];
          // Only block uncaptured counter flows on max_uses; never roll back an already-captured Razorpay payment
          const isAlreadyCapturedGateway = ['callback', 'webhook', 'reconcile'].includes(verificationSource);
          if (pb.max_uses !== null && Number(pb.use_count) >= Number(pb.max_uses) && !isAlreadyCapturedGateway) {
            const err = new Error('This print barcode has reached its usage limit');
            err.statusCode = 410;
            err.code = 'BARCODE_LIMIT_REACHED';
            throw err;
          }
          await conn.execute(
            `UPDATE print_barcodes SET use_count = use_count + 1, last_used_at = NOW() WHERE id = ?`,
            [order.source_barcode_id]
          );
          if (pb.print_options_json) {
            extraPrintOptions =
              typeof pb.print_options_json === 'string'
                ? JSON.parse(pb.print_options_json)
                : pb.print_options_json;
          }
        }
      }

      const orderNumber = order.order_number || (await barcodeService.generateNextOrderBarcodeInTx(conn));
      const updatedOrder = { ...order, order_number: orderNumber, payment_status: 'paid' };

      const [, , , barcode, assignedPrinterRows] = await Promise.all([
        conn.execute(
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
        ),
        // Close any other lingering 'created' payment attempts (e.g. counter tokens) on the same paid order
        conn.execute(
          `UPDATE print_payments
           SET status = 'failed',
               failure_code = 'ORDER_PAID_OTHER_PAYMENT',
               failure_description = 'Order was paid via another completed payment'
           WHERE order_id = ? AND id != ? AND status = 'created'`,
          [order.id, payment.id]
        ),
        conn.execute(
          `UPDATE print_orders
         SET order_number = ?, payment_status = 'paid', order_status = 'paid', paid_at = NOW()
         WHERE id = ?`,
          [orderNumber, order.id]
        ),
        barcodeService.createBarcodeRecordInTx(conn, {
          orderId: order.id,
          barcodeValue: orderNumber,
        }),
        order.assigned_printer_id
          ? conn.execute('SELECT * FROM printers WHERE id = ? LIMIT 1', [order.assigned_printer_id])
          : Promise.resolve([[]]),
      ]);

      const firstItem = items[0];

      let printer = assignedPrinterRows?.[0]?.[0]
        ? printerService.normalizePrinterRow(assignedPrinterRows[0][0])
        : null;
      if (!printer || !printer.is_enabled) {
        printer = await printerService.selectPrinterForJob({
          colorMode: firstItem.color_mode,
          paperSize: firstItem.paper_size,
          sides: firstItem.sides,
          conn,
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
      await razorpayService.ensureFreshRazorpayConfig();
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

      // Fail CLOSED: always confirm live payment status, currency, and non-refunded state with Razorpay API
      let rzpPayment = null;
      try {
        rzpPayment = await razorpayService.fetchPaymentDetails(razorpayPaymentId);
      } catch (err) {
        logger.error('Failed to verify payment details with Razorpay API', {
          error: err.message,
          razorpayPaymentId,
        });
        const e = new Error('Unable to confirm payment status with Razorpay right now. Please wait a moment for confirmation.');
        e.statusCode = 503;
        e.code = 'GATEWAY_VERIFICATION_UNAVAILABLE';
        e.isOperational = true;
        throw e;
      }

      if (!rzpPayment) {
        const err = new Error('Payment record not returned by Razorpay');
        err.statusCode = 503;
        err.code = 'GATEWAY_VERIFICATION_UNAVAILABLE';
        throw err;
      }
      if (rzpPayment.order_id && rzpPayment.order_id !== razorpayOrderId) {
        const err = new Error('Razorpay payment does not belong to this order');
        err.statusCode = 400;
        err.code = 'PAYMENT_ORDER_MISMATCH';
        throw err;
      }
      if (rzpPayment.currency && String(rzpPayment.currency).toUpperCase() !== 'INR') {
        const err = new Error(`Unsupported payment currency: ${rzpPayment.currency}`);
        err.statusCode = 400;
        err.code = 'PAYMENT_CURRENCY_MISMATCH';
        throw err;
      }
      if (Number(rzpPayment.amount_refunded || 0) > 0 || rzpPayment.refund_status) {
        const err = new Error('Payment has already been refunded at Razorpay');
        err.statusCode = 409;
        err.code = 'PAYMENT_ALREADY_REFUNDED';
        throw err;
      }
      if (rzpPayment.status === 'failed') {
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
      if (rzpPayment.status === 'authorized') {
        await db.query(
          `UPDATE print_payments SET razorpay_payment_id = ?, razorpay_signature = ?, status = 'authorized', raw_payload_json = ?
       WHERE razorpay_order_id = ? AND status IN ('created', 'authorized')`,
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
      if (rzpPayment.status !== 'captured') {
        const err = new Error(`Payment status is "${rzpPayment.status}", not captured`);
        err.statusCode = 402;
        err.code = 'PAYMENT_NOT_CAPTURED';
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
      kioskSessionTokenHash = null,
      requireOwnership = false,
    }) {
      await db.withTransaction(async (conn) => {
        const [rows] = await conn.execute(
          `SELECT p.*, o.session_token_hash
           FROM print_payments p
           JOIN print_orders o ON o.id = p.order_id
           WHERE p.razorpay_order_id = ?
           FOR UPDATE`,
          [razorpayOrderId]
        );
        if (rows.length === 0) return;
        const payment = rows[0];
        if (requireOwnership) {
          if (
            !kioskSessionTokenHash ||
            !payment.session_token_hash ||
            !timingSafeEqualHex(String(payment.session_token_hash), String(kioskSessionTokenHash))
          ) {
            const err = new Error('Unauthorized to update this payment');
            err.statusCode = 403;
            err.code = 'ORDER_ACCESS_DENIED';
            throw err;
          }
        }
        if (payment.status === 'captured' || payment.status === 'refunded' || payment.status === 'failed') return;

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

        // Only mark parent order 'failed' if no newer active/captured payment exists for this order
        await conn.execute(
          `UPDATE print_orders o
           SET o.payment_status = 'failed'
           WHERE o.id = ?
             AND o.payment_status IN ('pending', 'authorized')
             AND NOT EXISTS (
               SELECT 1 FROM print_payments p2
               WHERE p2.order_id = o.id AND p2.id != ? AND p2.status IN ('created', 'authorized', 'captured')
             )`,
          [payment.order_id, payment.id]
        );
      });
    }

    async function recordPaymentRefundFromWebhook({ razorpayPaymentId, razorpayOrderId = null, refundEntity = null }) {
      if (!razorpayPaymentId && !razorpayOrderId) return;
      await db.withTransaction(async (conn) => {
        const [rows] = await conn.execute(
          `SELECT * FROM print_payments
           WHERE (razorpay_payment_id = ? AND ? IS NOT NULL)
              OR (razorpay_order_id = ? AND ? IS NOT NULL)
           ORDER BY id DESC LIMIT 1
           FOR UPDATE`,
          [razorpayPaymentId || null, razorpayPaymentId || null, razorpayOrderId || null, razorpayOrderId || null]
        );
        if (!rows.length) return;
        const payment = rows[0];
        const refundPaise = refundEntity?.amount != null ? Number(refundEntity.amount) : null;
        const paymentPaise = parseDecimalToPaise(payment.amount);
        const refundAmountDecimal =
          refundPaise !== null && Number.isFinite(refundPaise) && refundPaise > 0
            ? (refundPaise / 100).toFixed(2)
            : payment.amount;
        const isPartialRefund =
          refundPaise !== null && Number.isFinite(refundPaise) && refundPaise > 0 && refundPaise < paymentPaise;

        await conn.execute(
          `UPDATE print_payments
           SET status = IF(?, status, 'refunded'),
               refund_id = COALESCE(?, refund_id),
               refund_amount = COALESCE(?, refund_amount),
               refunded_at = COALESCE(refunded_at, NOW())
           WHERE id = ?`,
          [isPartialRefund ? 1 : 0, refundEntity?.id || null, refundAmountDecimal, payment.id]
        );

        if (isPartialRefund) return;

        // Only cancel order/jobs if no OTHER captured payment (e.g., original payment after DUPLICATE_PAYMENT refund) remains
        const [remainingCaptured] = await conn.execute(
          `SELECT COUNT(*) AS cnt FROM print_payments WHERE order_id = ? AND status = 'captured'`,
          [payment.order_id]
        );
        if (Number(remainingCaptured[0]?.cnt || 0) > 0) {
          return;
        }

        await conn.execute(
          `UPDATE print_orders
           SET payment_status = 'refunded',
               order_status = IF(order_status IN ('paid', 'queued', 'draft', 'awaiting_payment'), 'cancelled', order_status)
           WHERE id = ?`,
          [payment.order_id]
        );
        await conn.execute(
          `UPDATE print_jobs SET status = 'cancelled', error_code = 'ORDER_REFUNDED', error_message = 'Order refunded via Razorpay'
           WHERE order_id = ? AND status IN ('pending', 'claimed', 'downloading')`,
          [payment.order_id]
        );
        await conn.execute(
          `UPDATE print_queue SET status = 'cancelled'
           WHERE order_id = ? AND status IN ('queued', 'claimed')`,
          [payment.order_id]
        );
      });
    }

    async function processWebhookEvent({ rawBodyBuffer, signatureHeader, eventIdHeader }) {
      await razorpayService.ensureFreshRazorpayConfig();
      const sigValid = razorpayService.verifyWebhookSignature(rawBodyBuffer, signatureHeader);
      const payloadHash = sha256Hex(rawBodyBuffer);

      // SECURITY: Reject invalid HMAC signatures BEFORE persisting arbitrary payloads to MySQL (prevents DB disk DoS)
      if (!sigValid) {
        logger.warn('Rejected Razorpay webhook with invalid HMAC signature', {
          eventIdHeader: eventIdHeader || null,
          payloadHash,
          byteLength: rawBodyBuffer?.length || 0,
        });
        const err = new Error('Invalid Razorpay webhook signature');
        err.statusCode = 401;
        err.code = 'INVALID_WEBHOOK_SIGNATURE';
        throw err;
      }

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
      const refundEntity = payload?.payload?.refund?.entity || null;
      const razorpayOrderId = paymentEntity?.order_id || orderEntity?.id || null;
      const razorpayPaymentId = paymentEntity?.id || refundEntity?.payment_id || null;

      try {
        await db.query(
          `INSERT INTO payment_webhook_events
        (event_id, event_type, razorpay_order_id, razorpay_payment_id, signature_valid, payload_hash, payload_json, processing_status)
       VALUES (?, ?, ?, ?, 1, ?, ?, 'received')`,
          [
            eventId,
            eventType,
            razorpayOrderId,
            razorpayPaymentId,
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
          const existingRow = rows[0] || null;
          if (existingRow && existingRow.processing_status === 'processed') {
            return { duplicate: true, eventId, eventType };
          }
          // Update metadata cleanly on retry of a previously failed valid event
          await db.query(
            `UPDATE payment_webhook_events
             SET signature_valid = 1, payload_hash = ?, payload_json = ?, processing_status = 'received'
             WHERE event_id = ?`,
            [payloadHash, JSON.stringify(payload), eventId]
          );
        } else {
          throw err;
        }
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
        } else if (eventType === 'refund.processed' || eventType === 'payment.refunded') {
          await recordPaymentRefundFromWebhook({
            razorpayPaymentId,
            razorpayOrderId,
            refundEntity,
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

    async function reconcileOrderPayment(orderIdentifier, { paymentId = null } = {}) {
      await razorpayService.ensureFreshRazorpayConfig();
      const rows = paymentId
        ? await db.query(
            `SELECT p.razorpay_order_id, o.payment_status
             FROM print_payments p
             JOIN print_orders o ON o.id = p.order_id
             WHERE p.id = ? LIMIT 1`,
            [paymentId]
          )
        : await db.query(
            `SELECT p.razorpay_order_id, o.payment_status
             FROM print_orders o
             JOIN print_payments p ON p.order_id = o.id
             WHERE (o.order_uuid = ? OR o.order_number = ?)
               AND p.razorpay_order_id IS NOT NULL
               AND p.razorpay_order_id NOT LIKE 'upi_cnt_%'
               AND p.razorpay_order_id NOT LIKE 'cash_cnt_%'
             ORDER BY p.id DESC LIMIT 5`,
            [orderIdentifier, orderIdentifier]
          );
      if (rows.length === 0 || rows[0].payment_status === 'paid' || rows[0].payment_status === 'refunded') {
        return null;
      }
      for (const row of rows) {
        const rzpOrderId = row.razorpay_order_id;
        if (!rzpOrderId || rzpOrderId.startsWith('upi_cnt_') || rzpOrderId.startsWith('cash_cnt_')) continue;
        try {
          const resp = await razorpayService.fetchOrderPayments(rzpOrderId);
          const items = resp?.items || [];
          const captured = items.find((p) => p.status === 'captured' && !p.amount_refunded && !p.refund_status);
          if (captured) {
            return finalizeVerifiedPayment({
              razorpayOrderId: rzpOrderId,
              razorpayPaymentId: captured.id,
              verificationSource: 'reconcile',
              rawPaymentPayload: captured,
            });
          }
        } catch {
          // Try next Razorpay order attempt if any
        }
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
