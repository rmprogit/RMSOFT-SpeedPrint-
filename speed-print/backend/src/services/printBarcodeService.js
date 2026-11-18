const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const db = require('../config/database');
const env = require('../config/env');
const { generateUuid, generateToken, sha256Hex } = require('../utils/crypto');
const { parsePageRange } = require('../utils/pageRange');
const pdfService = require('./pdfService');
const fileConvertService = require('./fileConvertService');
const clamavService = require('./clamavService');
const pricingService = require('./pricingService');
const printerService = require('./printerService');
const documentStorageService = require('./documentStorageService');
const { logAdminActivity } = require('./auditService');

function generatePrintBarcodeCode(prefix = 'SPK') {
  const rand = crypto.randomBytes(4).toString('hex').toUpperCase();
  return `${prefix}-${rand}`;
}

function normalizePrintBarcodeRow(row) {
  if (!row) return null;
  let printOptions = row.print_options_json;
  if (typeof printOptions === 'string') {
    try {
      printOptions = JSON.parse(printOptions);
    } catch {
      printOptions = {};
    }
  }
  return {
    ...row,
    allow_customer_config: Boolean(row.allow_customer_config),
    auto_print_on_pay: Boolean(row.auto_print_on_pay),
    is_active: Boolean(row.is_active),
    print_options_json: printOptions || {},
    scanUrl: `${env.appBaseUrl}/scan.html?code=${encodeURIComponent(row.barcode_code)}`,
  };
}

async function listPrintBarcodes() {
  const rows = await db.query(
    `SELECT pb.*,
            p.display_name AS printer_name, p.windows_printer_name,
            pr.unit_price AS rule_unit_price, pr.pricing_unit AS rule_pricing_unit,
            o.order_uuid, o.order_number, o.total_amount AS order_total_amount,
            o.payment_status AS order_payment_status, o.order_status AS order_status,
            oi.original_filename, oi.total_pages, oi.printable_pages, oi.physical_sheets,
            u.full_name AS created_by_name
     FROM print_barcodes pb
     LEFT JOIN printers p ON p.id = pb.assigned_printer_id
     LEFT JOIN print_pricing pr ON pr.id = pb.pricing_rule_id
     LEFT JOIN print_orders o ON o.id = pb.order_id
     LEFT JOIN print_order_items oi ON oi.order_id = o.id
     LEFT JOIN users u ON u.id = pb.created_by
     ORDER BY pb.id DESC
     LIMIT 200`
  );
  return rows.map(normalizePrintBarcodeRow);
}

async function createPrintBarcode({
  title,
  description = null,
  barcodeType = 'pricing_preset',
  colorMode = 'bw',
  paperSize = 'A4',
  sides = 'single',
  copies = 1,
  pageRangeSpec = 'all',
  assignedPrinterId = null,
  allowCustomerConfig = false,
  customUnitPrice = null,
  fixedAmount = null,
  autoPrintOnPay = true,
  printOptions = {},
  maxUses = null,
  expiresAt = null,
  uploadedFile = null,
  adminUserId,
  ipAddress,
  userAgent,
}) {
  let pricingRule = null;
  if (colorMode === 'all' || sides === 'all') {
    const fallbackRows = await db.query(
      `SELECT * FROM print_pricing WHERE paper_size = ? AND is_active = 1 ORDER BY (color_mode = 'bw' AND sides = 'single') DESC, id ASC LIMIT 1`,
      [paperSize]
    );
    pricingRule = fallbackRows[0] || null;
  } else {
    const ruleRows = await db.query(
      `SELECT * FROM print_pricing WHERE color_mode = ? AND sides = ? AND paper_size = ? AND is_active = 1 LIMIT 1`,
      [colorMode, sides, paperSize]
    );
    pricingRule = ruleRows[0] || null;
  }

  if (!pricingRule && !customUnitPrice && !fixedAmount) {
    const err = new Error(`No active pricing rule configured for ${paperSize} / ${colorMode} / ${sides}`);
    err.statusCode = 400;
    err.code = 'PRICING_RULE_NOT_FOUND';
    throw err;
  }

  let printer = null;
  let pinnedPrinterId = null;
  if (assignedPrinterId) {
    const pRows = await db.query('SELECT * FROM printers WHERE id = ? LIMIT 1', [Number(assignedPrinterId)]);
    if (pRows.length === 0) {
      const err = new Error('Selected printer not found');
      err.statusCode = 404;
      throw err;
    }
    printer = printerService.normalizePrinterRow(pRows[0]);
    pinnedPrinterId = printer.id;
  } else {
    try {
      printer = await printerService.selectPrinterForJob({
        colorMode: colorMode === 'all' ? 'bw' : colorMode,
        paperSize,
        sides: sides === 'all' ? 'single' : sides,
      });
    } catch {
      // Allow creating pricing_preset even if printer temporarily offline, unless preloaded_job
      if (barcodeType === 'preloaded_job') {
        const err = new Error('No compatible printer available for this configuration');
        err.statusCode = 503;
        err.code = 'NO_PRINTER_AVAILABLE';
        throw err;
      }
    }
  }

  const barcodeCode = generatePrintBarcodeCode(barcodeType === 'preloaded_job' ? 'SPP' : 'SPK');
  let createdOrderId = null;

  if (barcodeType === 'preloaded_job') {
    if (!uploadedFile?.path) {
      const err = new Error('A PDF file is required when generating a Pre-Loaded Print Barcode');
      err.statusCode = 400;
      err.code = 'MISSING_FILE';
      throw err;
    }
    /// note model version 3.1  and this module an <html> --- </html>
    const scanResult = await clamavService.scanFile(uploadedFile.path);
    if (scanResult.status === 'infected' || (env.bins.clamscanEnabled && scanResult.status === 'error')) {
      await fsp.unlink(uploadedFile.path).catch(() => { });
      const err = new Error(
        scanResult.status === 'infected'
          ? 'Security Alert: Malware detected in uploaded document'
          : 'Security scanner temporarily unavailable. Upload rejected.'
      );
      err.statusCode = scanResult.status === 'infected' ? 422 : 503;
      err.code = scanResult.status === 'infected' ? 'MALWARE_DETECTED' : 'MALWARE_SCAN_ERROR';
      throw err;
    }

    const pdfPathReady = await fileConvertService.ensurePdf(
      uploadedFile.path,
      uploadedFile.originalname,
      uploadedFile.mimetype
    );

    const pdfMeta = await pdfService.inspectPdf(pdfPathReady);
    const documentToken = generateUuid();
    const orderUuid = generateUuid();
    const safeFilename = path.basename(uploadedFile.originalname || 'document.pdf').slice(0, 255);
    const storedPdfPath = path.join(env.storage.uploadsDir, `${documentToken}.pdf`);
    await documentStorageService.moveFileSafe(pdfPathReady, storedPdfPath);

    const effectiveOrderColorMode = colorMode === 'all' ? 'bw' : colorMode;
    const effectiveOrderSides = sides === 'all' ? 'single' : sides;

    const rangeInfo = parsePageRange(pageRangeSpec, pdfMeta.pageCount);
    const breakdown = await pricingService.calculatePriceFromDb({
      totalPdfPages: pdfMeta.pageCount,
      pageRangeSpec: rangeInfo.normalizedSpec,
      colorMode: effectiveOrderColorMode,
      paperSize,
      sides: effectiveOrderSides,
      copies,
      customUnitPrice: customUnitPrice || null,
      fixedAmount: fixedAmount || null,
    });

    const processedPath = path.join(env.storage.processedDir, `${orderUuid}_print.pdf`);
    const extracted = await pdfService.extractPagesToPdf(
      storedPdfPath,
      processedPath,
      rangeInfo.pages,
      pdfMeta.pageCount
    );

    // Cryptographically random session ID (never derived from public barcodeCode!)
    const adminKioskSession = `admin_barcode_${generateToken(24)}`;
    const sessionTokenHash = sha256Hex(adminKioskSession);

    createdOrderId = await db.withTransaction(async (conn) => {
      await conn.execute(
        `INSERT INTO customers (kiosk_session_id, name) VALUES (?, ?)
         ON DUPLICATE KEY UPDATE updated_at = CURRENT_TIMESTAMP`,
        [adminKioskSession, `Barcode: ${title}`.slice(0, 120)]
      );
      const [custRows] = await conn.execute(
        'SELECT id FROM customers WHERE kiosk_session_id = ? LIMIT 1',
        [adminKioskSession]
      );

      const [orderRes] = await conn.execute(
        `INSERT INTO print_orders
          (order_uuid, customer_id, session_token_hash, assigned_printer_id,
           color_mode, paper_size, sides, copies, page_range_spec, total_pdf_pages,
           selected_page_count, printable_pages, physical_sheets,
           pricing_unit, unit_price, subtotal_amount, discount_amount, min_order_adjustment,
           taxable_amount, gst_rate, gst_amount, total_amount, pricing_snapshot_json,
           payment_status, order_status, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'awaiting_payment', DATE_ADD(NOW(), INTERVAL 7 DAY))`,
        [
          orderUuid,
          custRows[0].id,
          sessionTokenHash,
          printer ? printer.id : null,
          effectiveOrderColorMode,
          paperSize,
          effectiveOrderSides,
          copies,
          breakdown.pageRangeSpec,
          pdfMeta.pageCount,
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
        ]
      );
      const orderId = orderRes.insertId;

      await conn.execute(
        `INSERT INTO print_order_items
          (order_id, document_token, original_filename, original_pdf_path, processed_pdf_path,
           file_size_bytes, original_checksum, processed_checksum, total_pages,
           page_range_spec, selected_pages_json, selected_page_count,
           color_mode, paper_size, sides, copies, printable_pages, physical_sheets,
           unit_price, line_subtotal, malware_scan_status, pdf_metadata_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          orderId,
          documentToken,
          safeFilename,
          storedPdfPath,
          extracted.outputPath,
          pdfMeta.fileSizeBytes,
          pdfMeta.checksum,
          extracted.checksum,
          pdfMeta.pageCount,
          breakdown.pageRangeSpec,
          JSON.stringify(breakdown.selectedPages),
          breakdown.selectedPageCount,
          effectiveOrderColorMode,
          paperSize,
          effectiveOrderSides,
          copies,
          breakdown.totalPrintablePages,
          breakdown.totalPhysicalSheets,
          breakdown.unitPrice,
          breakdown.subtotalAmount,
          scanResult.status || 'skipped_not_installed',
          JSON.stringify(pdfMeta),
        ]
      );

      return orderId;
    });

    await documentStorageService.saveStoredDocument({
      docKey: `upload:${documentToken}`,
      kind: 'upload',
      filePath: storedPdfPath,
      sha256: pdfMeta.checksum,
    });
    await documentStorageService.saveStoredDocument({
      docKey: `processed:${orderUuid}`,
      kind: 'processed',
      filePath: extracted.outputPath,
      sha256: extracted.checksum,
    });
  }

  // preloaded_job barcodes point to a single order row and must always be single-use (max_uses = 1)
  const effectiveMaxUses =
    barcodeType === 'preloaded_job'
      ? 1
      : maxUses !== null && maxUses !== undefined && maxUses !== ''
        ? Number(maxUses)
        : null;

  const insertRes = await db.query(
    `INSERT INTO print_barcodes
      (barcode_code, title, description, barcode_type, pricing_rule_id, assigned_printer_id,
       color_mode, paper_size, sides, copies, allow_customer_config,
       custom_unit_price, fixed_amount, auto_print_on_pay, order_id, print_options_json,
       is_active, max_uses, expires_at, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    [
      barcodeCode,
      title,
      description || null,
      barcodeType,
      pricingRule ? pricingRule.id : null,
      pinnedPrinterId,
      colorMode,
      paperSize,
      sides,
      copies,
      allowCustomerConfig ? 1 : 0,
      customUnitPrice || null,
      fixedAmount || null,
      autoPrintOnPay ? 1 : 0,
      createdOrderId,
      JSON.stringify(printOptions || {}),
      effectiveMaxUses,
      expiresAt || null,
      adminUserId,
    ]
  );

  if (createdOrderId) {
    await db.query(`UPDATE print_orders SET source_barcode_id = ? WHERE id = ?`, [
      insertRes.insertId,
      createdOrderId,
    ]);
  }

  await logAdminActivity({
    userId: adminUserId,
    action: 'PRINT_BARCODE_CREATED',
    entityType: 'print_barcode',
    entityId: barcodeCode,
    ipAddress,
    userAgent,
    details: { barcodeType, colorMode, paperSize, sides, customUnitPrice, fixedAmount },
  });

  const rows = await db.query(
    `SELECT pb.*, p.display_name AS printer_name, pr.unit_price AS rule_unit_price, pr.pricing_unit AS rule_pricing_unit,
            o.order_uuid, o.total_amount AS order_total_amount, o.payment_status AS order_payment_status
     FROM print_barcodes pb
     LEFT JOIN printers p ON p.id = pb.assigned_printer_id
     LEFT JOIN print_pricing pr ON pr.id = pb.pricing_rule_id
     LEFT JOIN print_orders o ON o.id = pb.order_id
     WHERE pb.id = ? LIMIT 1`,
    [insertRes.insertId]
  );
  return normalizePrintBarcodeRow(rows[0]);
}

async function getBarcodeByCode(code) {
  const cleanCode = String(code || '').trim();
  const rows = await db.query(
    `SELECT pb.*,
            p.display_name AS printer_name, p.windows_printer_name, p.status AS printer_status,
            pr.unit_price AS rule_unit_price, pr.pricing_unit AS rule_pricing_unit,
            o.order_uuid, o.order_number, o.total_amount AS order_total_amount,
            o.payment_status AS order_payment_status, o.order_status, o.pricing_snapshot_json,
            oi.document_token, oi.original_filename, oi.total_pages, oi.selected_page_count,
            oi.printable_pages, oi.physical_sheets, oi.page_range_spec
     FROM print_barcodes pb
     LEFT JOIN printers p ON p.id = pb.assigned_printer_id
     LEFT JOIN print_pricing pr ON pr.id = pb.pricing_rule_id
     LEFT JOIN print_orders o ON o.id = pb.order_id
     LEFT JOIN print_order_items oi ON oi.order_id = o.id
     WHERE pb.barcode_code = ?
     LIMIT 1`,
    [cleanCode]
  );
  return rows.length > 0 ? normalizePrintBarcodeRow(rows[0]) : null;
}

async function resolvePublicScannedCode(code) {
  const cleanCode = String(code || '').trim();
  if (!cleanCode) {
    const err = new Error('Barcode code is required');
    err.statusCode = 400;
    throw err;
  }

  // 1. Check Admin-generated Print & Payment Barcodes
  const pb = await getBarcodeByCode(cleanCode);
  if (pb) {
    await db.query(`UPDATE print_barcodes SET scan_count = scan_count + 1 WHERE id = ?`, [pb.id]);

    if (!pb.is_active) {
      const err = new Error('This print barcode has been disabled by the shop administrator.');
      err.statusCode = 410;
      err.code = 'BARCODE_DISABLED';
      throw err;
    }
    if (pb.expires_at && new Date(pb.expires_at) < new Date()) {
      const err = new Error('This print barcode has expired.');
      err.statusCode = 410;
      err.code = 'BARCODE_EXPIRED';
      throw err;
    }
    if (
      (pb.barcode_type === 'preloaded_job' && pb.order_payment_status === 'paid') ||
      (pb.max_uses !== null && Number(pb.use_count) >= Number(pb.max_uses))
    ) {
      // Never disclose secret trackingToken on unauthenticated barcode lookup
      if (pb.barcode_type === 'preloaded_job' && pb.order_payment_status === 'paid' && pb.order_number) {
        return {
          kind: 'order_receipt',
          barcodeCode: pb.barcode_code,
          orderNumber: pb.order_number,
          requiresTrackingToken: true,
        };
      }
      const err = new Error('This print barcode has already reached its usage limit.');
      err.statusCode = 410;
      err.code = 'BARCODE_LIMIT_REACHED';
      throw err;
    }

    const taxSettings = await pricingService.getTaxAndOrderSettings();
    const effectiveUnitPrice =
      pb.custom_unit_price !== null && pb.custom_unit_price !== undefined && Number(pb.custom_unit_price) > 0
        ? pb.custom_unit_price
        : pb.rule_unit_price || '0.00';

    let printerCompat = { available: true, printer: null, message: null };
    try {
      const p = await printerService.selectPrinterForJob({
        colorMode: pb.color_mode === 'all' ? 'bw' : pb.color_mode,
        paperSize: pb.paper_size,
        sides: pb.sides === 'all' ? 'single' : pb.sides,
        preferredPrinterId: pb.assigned_printer_id || null,
      });
      printerCompat.printer = {
        id: p.id,
        displayName: p.display_name,
        status: p.status,
      };
    } catch (e) {
      printerCompat = { available: false, message: e.message };
    }

    let snapshot = pb.pricing_snapshot_json;
    if (typeof snapshot === 'string') {
      try {
        snapshot = JSON.parse(snapshot);
      } catch {
        snapshot = null;
      }
    }

    return {
      kind: 'print_barcode',
      barcode: {
        id: pb.id,
        code: pb.barcode_code,
        title: pb.title,
        description: pb.description,
        barcodeType: pb.barcode_type,
        colorMode: pb.color_mode,
        paperSize: pb.paper_size,
        sides: pb.sides,
        copies: pb.copies,
        allowCustomerConfig: pb.allow_customer_config,
        autoPrintOnPay: pb.auto_print_on_pay,
        pricingUnit: pb.rule_pricing_unit || 'per_page',
        effectiveUnitPrice,
        fixedAmount: pb.fixed_amount,
        gstEnabled: taxSettings.gstEnabled,
        gstRatePercent: taxSettings.gstRatePercent,
        printOptions: pb.print_options_json,
        printerCompatibility: printerCompat,
      },
      preloadedOrder:
        pb.barcode_type === 'preloaded_job' && pb.order_uuid
          ? {
            orderUuid: pb.order_uuid,
            orderNumber: pb.order_number,
            paymentStatus: pb.order_payment_status,
            orderStatus: pb.order_status,
            filename: pb.original_filename,
            totalPages: pb.total_pages,
            selectedPageCount: pb.selected_page_count,
            printablePages: pb.printable_pages,
            physicalSheets: pb.physical_sheets,
            pageRangeSpec: pb.page_range_spec,
            totalAmount: pb.order_total_amount,
            breakdown: snapshot,
            previewUrl: `/api/customer/barcodes/${encodeURIComponent(pb.barcode_code)}/preview`,
          }
          : null,
    };
  }

  // 2. Fallback: Check paid order barcode or order number (SPYYYYMMDDXXXX)
  // SECURITY: Never return secret trackingToken or customer PII on unauthenticated lookup by sequential order_number!
  const orderRows = await db.query(
    `SELECT b.barcode_value, o.order_number, o.order_status, o.payment_status
     FROM print_orders o
     LEFT JOIN barcode_records b ON b.order_id = o.id
     WHERE b.barcode_value = ? OR o.order_number = ?
     ORDER BY o.id DESC
     LIMIT 1`,
    [cleanCode, cleanCode]
  );
  if (orderRows.length > 0) {
    return {
      kind: 'order_receipt',
      barcodeCode: orderRows[0].barcode_value || orderRows[0].order_number,
      orderNumber: orderRows[0].order_number,
      orderStatus: orderRows[0].order_status,
      paymentStatus: orderRows[0].payment_status,
      requiresTrackingToken: true,
    };
  }

  const err = new Error(`Barcode "${cleanCode}" not found or invalid.`);
  err.statusCode = 404;
  err.code = 'BARCODE_NOT_FOUND';
  throw err;
}

module.exports = {
  generatePrintBarcodeCode,
  normalizePrintBarcodeRow,
  listPrintBarcodes,
  createPrintBarcode,
  getBarcodeByCode,
  resolvePublicScannedCode,
};

