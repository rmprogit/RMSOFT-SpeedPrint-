const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const db = require('../config/database');
const env = require('../config/env');
const razorpayConfig = require('../config/razorpay');
const razorpayService = require('../services/razorpayService');
const { generateUuid, sha256Hex } = require('../utils/crypto');
const pdfService = require('../services/pdfService');
const fileConvertService = require('../services/fileConvertService');
const clamavService = require('../services/clamavService');
const pricingService = require('../services/pricingService');
const printerService = require('../services/printerService');
const printBarcodeService = require('../services/printBarcodeService');
const documentStorageService = require('../services/documentStorageService');
const {
  KIOSK_COOKIE,
  getSignedCookieValue,
  ensureKioskSessionCookies,
  resetKioskSessionCookies,
} = require('../middleware/csrfMiddleware');

function resolveKioskSessionId(req, res) {
  const headerSession = req.headers['x-kiosk-session'];
  if (headerSession && /^[a-zA-Z0-9_-]{16,128}$/.test(headerSession)) {
    return headerSession;
  }
  const cookieSession = getSignedCookieValue(req, KIOSK_COOKIE);
  if (cookieSession && /^[a-f0-9]{32,128}$/i.test(cookieSession)) {
    return cookieSession;
  }
  const created = ensureKioskSessionCookies(req, res);
  return created.kioskSessionId;
}

let publicSessionCache = {
  data: null,
  expiresAt: 0,
};

function invalidatePublicSessionCache() {
  publicSessionCache = { data: null, expiresAt: 0 };
}

if (typeof pricingService.onPricingInvalidated === 'function') {
  pricingService.onPricingInvalidated(() => {
    invalidatePublicSessionCache();
  });
}

async function getKioskSession(req, res, next) {
  try {
    const { kioskSessionId, csrfToken } = ensureKioskSessionCookies(req, res);
    const now = Date.now();

    let cached = null;
    if (publicSessionCache.data && now < publicSessionCache.expiresAt) {
      cached = publicSessionCache.data;
    } else {
      const [settingsRows, pricingMatrix, printers] = await Promise.all([
        db.query(
          `SELECT setting_key, setting_value, value_type
           FROM system_settings
           WHERE is_public = 1`
        ),
        pricingService.getActivePricingMatrix(),
        printerService.listPrinters({ onlyEnabled: true }),
      ]);

      const settings = {};
      for (const row of settingsRows) {
        if (row.value_type === 'boolean') settings[row.setting_key] = row.setting_value === 'true';
        else if (row.value_type === 'number') settings[row.setting_key] = Number(row.setting_value);
        else settings[row.setting_key] = row.setting_value;
      }
      if (!settings.max_files_per_order) {
        settings.max_files_per_order = env.storage.maxFilesPerOrder;
      }

      const creds = await razorpayService.ensureFreshRazorpayConfig();

      cached = {
        settings,
        paymentCapabilities: {
          razorpayConfigured: razorpayConfig.isConfigured(),
          razorpayMode: creds.mode,
          cashCounterEnabled: settings.cash_counter_enabled !== false,
          upiFallbackEnabled: Boolean(settings.upi_fallback_enabled && settings.upi_vpa),
          upiVpa: settings.upi_fallback_enabled ? settings.upi_vpa || '' : '',
          upiMerchantName: settings.upi_merchant_name || settings.shop_name || 'RMSoftSpeed',
        },
        pricing: pricingMatrix,
        printers: printers.map((p) => ({
          id: p.id,
          printerCode: p.printer_code,
          displayName: p.display_name,
          printerType: p.printer_type,
          supportsColor: p.supports_color,
          supportsDuplex: p.supports_duplex,
          isDefault: Boolean(p.is_default),
          supportedPaperSizes: p.supported_paper_sizes,
          status: p.status,
          statusMessage: p.status_message,
        })),
      };

      publicSessionCache = {
        data: cached,
        expiresAt: now + 60000,
      };
    }

    return res.json({
      kioskSessionActive: Boolean(kioskSessionId),
      csrfToken,
      ...cached,
    });
  } catch (err) {
    return next(err);
  }
}

async function resetSession(req, res) {
  const { csrfToken } = resetKioskSessionCookies(res, req);
  return res.json({ reset: true, csrfToken });
}

async function handlePdfUploadWithOptionalBarcode(req, res, next, barcodeCodeOverride = null) {
  let tempPath = req.file?.path;
  let storedPdfPath = null;
  let uploadedDocToken = null;
  let persisted = false;
  try {
    if (!req.file) {
      const err = new Error('No document uploaded (field name must be "pdf" or "file")');
      err.statusCode = 400;
      err.code = 'MISSING_FILE';
      throw err;
    }

    const barcodeCode = barcodeCodeOverride || (req.body?.barcodeCode ? String(req.body.barcodeCode).trim() : null);
    let sourceBarcode = null;
    if (barcodeCode) {
      sourceBarcode = await printBarcodeService.getBarcodeByCode(barcodeCode);
      if (!sourceBarcode) {
        const err = new Error(`Barcode "${barcodeCode}" not found`);
        err.statusCode = 404;
        err.code = 'BARCODE_NOT_FOUND';
        throw err;
      }
      if (!sourceBarcode.is_active) {
        const err = new Error('This print barcode has been disabled');
        err.statusCode = 410;
        err.code = 'BARCODE_DISABLED';
        throw err;
      }
      if (sourceBarcode.expires_at && new Date(sourceBarcode.expires_at) < new Date()) {
        const err = new Error('This print barcode has expired');
        err.statusCode = 410;
        err.code = 'BARCODE_EXPIRED';
        throw err;
      }
      if (sourceBarcode.max_uses !== null && Number(sourceBarcode.use_count) >= Number(sourceBarcode.max_uses)) {
        const err = new Error('This print barcode has reached its usage limit');
        err.statusCode = 410;
        err.code = 'BARCODE_LIMIT_REACHED';
        throw err;
      }
      if (sourceBarcode.barcode_type === 'preloaded_job') {
        const err = new Error('This barcode is linked to a pre-loaded PDF job and does not accept another upload.');
        err.statusCode = 400;
        err.code = 'BARCODE_PRELOADED_ONLY';
        throw err;
      }
    }

    const kioskSessionId = resolveKioskSessionId(req, res);
    const sessionTokenHash = sha256Hex(kioskSessionId);

    // 1. Optional ClamAV malware scan (fail-closed when CLAMSCAN_ENABLED=true and scanner errors)
    const scanResult = await clamavService.scanFile(tempPath);
    if (scanResult.status === 'infected' || (env.bins.clamscanEnabled && scanResult.status === 'error')) {
      await fsp.unlink(tempPath).catch(() => { });
      const isInfected = scanResult.status === 'infected';
      const err = new Error(
        isInfected
          ? 'Uploaded file failed malware screening and was rejected'
          : 'Malware scanner temporarily unavailable; upload rejected for safety'
      );
      err.statusCode = isInfected ? 422 : 503;
      err.code = isInfected ? 'MALWARE_DETECTED' : 'MALWARE_SCAN_ERROR';
      throw err;
    }

    // 2. Convert Image or Word document to standard A4 PDF if necessary
    tempPath = await fileConvertService.ensurePdf(tempPath, req.file.originalname, req.file.mimetype);

    // 3. Inspect PDF structure, magic header, encryption, page count, dimensions
    const pdfMeta = await pdfService.inspectPdf(tempPath);

    // 4. Move to private uploads storage using generated UUID filename
    const documentToken = generateUuid();
    uploadedDocToken = documentToken;
    const requestedOrderUuid = req.body?.orderUuid ? String(req.body.orderUuid).trim() : null;
    if (
      requestedOrderUuid &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestedOrderUuid)
    ) {
      const err = new Error('Invalid orderUuid format');
      err.statusCode = 400;
      err.code = 'INVALID_ORDER_UUID';
      throw err;
    }

    const maxFilesPerOrder = env.storage.maxFilesPerOrder || 10;
    const safeFilename = path.basename(req.file.originalname || 'document.pdf').slice(0, 255);
    storedPdfPath = path.join(env.storage.uploadsDir, `${documentToken}.pdf`);
    await documentStorageService.moveFileSafe(tempPath, storedPdfPath);

    const allPages = Array.from({ length: pdfMeta.pageCount }, (_, i) => i + 1);
    const detectedPaperSize = ['A4', 'A3', 'Letter'].includes(pdfMeta.detectedPaperSize)
      ? pdfMeta.detectedPaperSize
      : 'A4';
    const defaultPaperSize = sourceBarcode ? sourceBarcode.paper_size : detectedPaperSize;
    const defaultColorMode = (sourceBarcode?.color_mode === 'all' || !sourceBarcode?.color_mode) ? 'bw' : sourceBarcode.color_mode;
    const defaultSides = (sourceBarcode?.sides === 'all' || !sourceBarcode?.sides) ? 'single' : sourceBarcode.sides;
    const defaultCopies = sourceBarcode ? Number(sourceBarcode.copies || 1) : 1;
    const assignedPrinterId = sourceBarcode?.assigned_printer_id || null;

    let orderUuid = requestedOrderUuid || generateUuid();
    let effectiveColorMode = defaultColorMode;
    let effectivePaperSize = defaultPaperSize;
    let effectiveSides = defaultSides;
    let effectiveCopies = defaultCopies;
    let orderItemsSnapshot = [];

    // Persist PDF bytes to stored_documents BEFORE starting DB transaction so partial failures never orphan orders or race cleanup
    await documentStorageService.saveStoredDocument({
      docKey: `upload:${documentToken}`,
      kind: 'upload',
      filePath: storedPdfPath,
      contentBuffer: pdfMeta._buffer || null,
      sha256: pdfMeta.checksum,
    });

    await db.withTransaction(async (conn) => {
      if (requestedOrderUuid) {
        const [existingOrderRows] = await conn.execute(
          `SELECT * FROM print_orders
           WHERE order_uuid = ? AND session_token_hash = ?
           FOR UPDATE`,
          [requestedOrderUuid, sessionTokenHash]
        );
        if (existingOrderRows.length === 0) {
          const err = new Error('Draft order not found or session expired. Please upload again.');
          err.statusCode = 404;
          err.code = 'ORDER_NOT_FOUND';
          throw err;
        }
        const existingOrder = existingOrderRows[0];
        if (
          !['pending', 'failed'].includes(existingOrder.payment_status) ||
          !['draft', 'awaiting_payment'].includes(existingOrder.order_status)
        ) {
          const err = new Error('Cannot add files to an order that is already paid or closed');
          err.statusCode = 409;
          err.code = 'ORDER_LOCKED';
          throw err;
        }
        // Disallow mutating orders owned by an admin preloaded_job barcode
        const [preloadedRows] = await conn.execute(
          `SELECT id FROM print_barcodes WHERE order_id = ? AND barcode_type = 'preloaded_job' LIMIT 1`,
          [existingOrder.id]
        );
        if (preloadedRows.length > 0) {
          const err = new Error('Cannot modify files on a pre-loaded print barcode order');
          err.statusCode = 403;
          err.code = 'PRELOADED_ORDER_IMMUTABLE';
          throw err;
        }
        if (sourceBarcode && existingOrder.source_barcode_id && Number(existingOrder.source_barcode_id) !== Number(sourceBarcode.id)) {
          const err = new Error('Order does not match the active print barcode');
          err.statusCode = 400;
          err.code = 'BARCODE_MISMATCH';
          throw err;
        }
        if (!sourceBarcode && existingOrder.source_barcode_id) {
          const [pbRows] = await conn.execute(
            `SELECT * FROM print_barcodes WHERE id = ? LIMIT 1`,
            [existingOrder.source_barcode_id]
          );
          if (pbRows.length > 0) {
            sourceBarcode = pbRows[0];
          }
        }

        const [existingItems] = await conn.execute(
          `SELECT id, document_token, original_filename, file_size_bytes, total_pages, pdf_metadata_json
           FROM print_order_items
           WHERE order_id = ?
           ORDER BY id ASC`,
          [existingOrder.id]
        );
        if (existingItems.length >= maxFilesPerOrder) {
          const err = new Error(`Maximum ${maxFilesPerOrder} files allowed per order`);
          err.statusCode = 400;
          err.code = 'MAX_FILES_EXCEEDED';
          throw err;
        }

        const existingTotalPages = existingItems.reduce((sum, it) => sum + Number(it.total_pages || 0), 0);
        if (existingTotalPages + pdfMeta.pageCount > env.storage.maxPdfPages) {
          const err = new Error(
            `Combined page count exceeds maximum allowed limit (${env.storage.maxPdfPages} pages per order)`
          );
          err.statusCode = 422;
          err.code = 'PDF_TOO_MANY_PAGES';
          throw err;
        }

        effectiveColorMode = existingOrder.color_mode || defaultColorMode;
        effectivePaperSize = existingOrder.paper_size || defaultPaperSize;
        effectiveSides = existingOrder.sides || defaultSides;
        effectiveCopies = Number(existingOrder.copies || defaultCopies || 1);

        const itemPrintablePages = pdfMeta.pageCount * effectiveCopies;
        const itemPhysicalSheets =
          (effectiveSides === 'double' ? Math.ceil(pdfMeta.pageCount / 2) : pdfMeta.pageCount) * effectiveCopies;

        const [itemRes] = await conn.execute(
          `INSERT INTO print_order_items
            (order_id, document_token, original_filename, original_pdf_path, file_size_bytes, original_checksum,
             total_pages, page_range_spec, selected_pages_json, selected_page_count,
             color_mode, paper_size, sides, copies, printable_pages, physical_sheets, malware_scan_status, pdf_metadata_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'all', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            existingOrder.id,
            documentToken,
            safeFilename,
            storedPdfPath,
            pdfMeta.fileSizeBytes,
            pdfMeta.checksum,
            pdfMeta.pageCount,
            JSON.stringify(allPages),
            pdfMeta.pageCount,
            effectiveColorMode,
            effectivePaperSize,
            effectiveSides,
            effectiveCopies,
            itemPrintablePages,
            itemPhysicalSheets,
            scanResult.status,
            JSON.stringify(pdfMeta),
          ]
        );

        const combinedItems = [
          ...existingItems.map((it) => {
            let metaObj = {};
            try {
              metaObj = typeof it.pdf_metadata_json === 'string' ? JSON.parse(it.pdf_metadata_json) : it.pdf_metadata_json || {};
            } catch {
              metaObj = {};
            }
            return {
              id: it.id,
              documentToken: it.document_token,
              originalFilename: it.original_filename,
              fileSizeBytes: Number(it.file_size_bytes || 0),
              totalPages: Number(it.total_pages || 1),
              detectedPaperSize: metaObj.detectedPaperSize || 'A4',
              previewUrl: `/api/customer/documents/${it.document_token}/preview`,
            };
          }),
          {
            id: itemRes.insertId,
            documentToken,
            originalFilename: safeFilename,
            fileSizeBytes: pdfMeta.fileSizeBytes,
            totalPages: pdfMeta.pageCount,
            detectedPaperSize: pdfMeta.detectedPaperSize,
            previewUrl: `/api/customer/documents/${documentToken}/preview`,
          },
        ];

        const newTotalPdfPages = combinedItems.reduce((sum, it) => sum + it.totalPages, 0);
        const newPhysicalSheetsPerCopy = combinedItems.reduce(
          (sum, it) => sum + (effectiveSides === 'double' ? Math.ceil(it.totalPages / 2) : it.totalPages),
          0
        );

        // SECURITY (C-1): Adding a file invalidates any pending payment attempt & resets order back to draft
        await conn.execute(
          `UPDATE print_payments
           SET status = 'failed',
               failure_code = 'SUPERSEDED',
               failure_description = 'Order items modified before payment completion'
           WHERE order_id = ? AND status = 'created'`,
          [existingOrder.id]
        );

        await conn.execute(
          `UPDATE print_orders
           SET order_status = 'draft',
               page_range_spec = 'all',
               total_pdf_pages = ?,
               selected_page_count = ?,
               printable_pages = ?,
               physical_sheets = ?,
               total_amount = 0.00,
               pricing_snapshot_json = NULL,
               expires_at = DATE_ADD(NOW(), INTERVAL 30 MINUTE)
           WHERE id = ?`,
          [
            newTotalPdfPages,
            newTotalPdfPages,
            newTotalPdfPages * effectiveCopies,
            newPhysicalSheetsPerCopy * effectiveCopies,
            existingOrder.id,
          ]
        );

        orderUuid = existingOrder.order_uuid;
        orderItemsSnapshot = combinedItems;
      } else {
        await conn.execute(
          `INSERT INTO customers (kiosk_session_id) VALUES (?)
           ON DUPLICATE KEY UPDATE updated_at = CURRENT_TIMESTAMP`,
          [kioskSessionId]
        );
        const [custRows] = await conn.execute(
          'SELECT id FROM customers WHERE kiosk_session_id = ? LIMIT 1',
          [kioskSessionId]
        );
        const customerId = custRows[0].id;

        const [orderRes] = await conn.execute(
          `INSERT INTO print_orders
            (order_uuid, customer_id, session_token_hash, assigned_printer_id, source_barcode_id,
             color_mode, paper_size, sides, copies,
             page_range_spec, total_pdf_pages, selected_page_count, printable_pages, physical_sheets,
             payment_status, order_status, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'all', ?, ?, ?, ?, 'pending', 'draft', DATE_ADD(NOW(), INTERVAL 30 MINUTE))`,
          [
            orderUuid,
            customerId,
            sessionTokenHash,
            assignedPrinterId,
            sourceBarcode ? sourceBarcode.id : null,
            defaultColorMode,
            defaultPaperSize,
            defaultSides,
            defaultCopies,
            pdfMeta.pageCount,
            pdfMeta.pageCount,
            pdfMeta.pageCount * defaultCopies,
            (defaultSides === 'double' ? Math.ceil(pdfMeta.pageCount / 2) : pdfMeta.pageCount) * defaultCopies,
          ]
        );

        const [itemRes] = await conn.execute(
          `INSERT INTO print_order_items
            (order_id, document_token, original_filename, original_pdf_path, file_size_bytes, original_checksum,
             total_pages, page_range_spec, selected_pages_json, selected_page_count,
             color_mode, paper_size, sides, copies, printable_pages, physical_sheets, malware_scan_status, pdf_metadata_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'all', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            orderRes.insertId,
            documentToken,
            safeFilename,
            storedPdfPath,
            pdfMeta.fileSizeBytes,
            pdfMeta.checksum,
            pdfMeta.pageCount,
            JSON.stringify(allPages),
            pdfMeta.pageCount,
            defaultColorMode,
            defaultPaperSize,
            defaultSides,
            defaultCopies,
            pdfMeta.pageCount * defaultCopies,
            (defaultSides === 'double' ? Math.ceil(pdfMeta.pageCount / 2) : pdfMeta.pageCount) * defaultCopies,
            scanResult.status,
            JSON.stringify(pdfMeta),
          ]
        );

        orderItemsSnapshot = [
          {
            id: itemRes.insertId,
            documentToken,
            originalFilename: safeFilename,
            fileSizeBytes: pdfMeta.fileSizeBytes,
            totalPages: pdfMeta.pageCount,
            detectedPaperSize: pdfMeta.detectedPaperSize,
            previewUrl: `/api/customer/documents/${documentToken}/preview`,
          },
        ];
      }
    });

    persisted = true;

    // On Vercel serverless, unlink ephemeral /tmp file after persisting to MySQL stored_documents
    if (env.isVercel && storedPdfPath) {
      await fsp.unlink(storedPdfPath).catch(() => {});
    }

    const orderTotalPages = orderItemsSnapshot.reduce((sum, it) => sum + Number(it.totalPages || 0), 0);

    // Calculate initial pricing & printer compatibility directly across all order items
    const [breakdown, selectedPrinterResult] = await Promise.all([
        pricingService.calculateOrderPriceFromDb({
          items: orderItemsSnapshot.map((it) => ({
            id: it.id,
            document_token: it.documentToken,
            original_filename: it.originalFilename,
            total_pages: it.totalPages,
          })),
          pageRangeSpec: 'all',
          colorMode: effectiveColorMode,
          paperSize: effectivePaperSize,
          sides: effectiveSides,
          copies: effectiveCopies,
          customUnitPrice:
            sourceBarcode?.custom_unit_price != null && Number(sourceBarcode.custom_unit_price) > 0
              ? sourceBarcode.custom_unit_price
              : null,
          fixedAmount:
            sourceBarcode?.fixed_amount != null && Number(sourceBarcode.fixed_amount) > 0
              ? sourceBarcode.fixed_amount
              : null,
        }).catch(() => null),
        printerService
        .selectPrinterForJob({
          colorMode: effectiveColorMode,
          paperSize: effectivePaperSize,
          sides: effectiveSides,
          preferredPrinterId: sourceBarcode?.assigned_printer_id || assignedPrinterId || null,
        })
          .then((selected) => ({
            available: true,
            printer: {
              id: selected.id,
              displayName: selected.display_name,
              status: selected.status,
            },
            message: null,
          }))
          .catch((printerErr) => ({
            available: false,
            code: printerErr.code || 'PRINTER_UNAVAILABLE',
            printer: null,
            message: printerErr.message,
          })),
    ]);

    const initialCalculation = breakdown
      ? {
        breakdown,
        printerCompatibility: selectedPrinterResult,
      }
      : null;

    return res.status(201).json({
      orderUuid,
      documentToken,
      sourceBarcodeId: sourceBarcode ? sourceBarcode.id : null,
      barcodeCode: sourceBarcode ? sourceBarcode.barcode_code : null,
      originalFilename: safeFilename,
      fileSizeBytes: pdfMeta.fileSizeBytes,
      itemPages: pdfMeta.pageCount,
      totalPages: orderTotalPages,
      orderTotalPages,
      fileCount: orderItemsSnapshot.length,
      maxFilesPerOrder,
      items: orderItemsSnapshot,
      detectedPaperSize: pdfMeta.detectedPaperSize,
      recommendedPaperSize: effectivePaperSize,
      checksum: pdfMeta.checksum,
      malwareScanStatus: scanResult.status,
      previewUrl: `/api/customer/documents/${documentToken}/preview`,
      initialCalculation,
    });
  } catch (err) {
    if (tempPath && fs.existsSync(tempPath)) {
      await fsp.unlink(tempPath).catch(() => { });
    }
    if (!persisted && storedPdfPath && fs.existsSync(storedPdfPath)) {
      await fsp.unlink(storedPdfPath).catch(() => { });
    }
    if (!persisted && uploadedDocToken) {
      await documentStorageService.deleteStoredDocument(`upload:${uploadedDocToken}`).catch(() => {});
    }
    return next(err);
  }
}

async function removeOrderItem(req, res, next) {
  try {
    const { orderUuid, documentToken } = req.params;
    const kioskSessionId = req.headers['x-kiosk-session'] || getSignedCookieValue(req, KIOSK_COOKIE);
    if (!kioskSessionId) {
      return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Kiosk session required' });
    }
    const sessionTokenHash = sha256Hex(kioskSessionId);
    let pathsToCleanup = [];
    let removedToken = null;

    const result = await db.withTransaction(async (conn) => {
      const [orderRows] = await conn.execute(
        `SELECT * FROM print_orders
         WHERE order_uuid = ? AND session_token_hash = ?
         FOR UPDATE`,
        [orderUuid, sessionTokenHash]
      );
      if (orderRows.length === 0) {
        const err = new Error('Order not found or session expired');
        err.statusCode = 404;
        err.code = 'ORDER_NOT_FOUND';
        throw err;
      }
      const order = orderRows[0];
      if (!['pending', 'failed'].includes(order.payment_status) || !['draft', 'awaiting_payment'].includes(order.order_status)) {
        const err = new Error('Cannot remove files from an order that is already paid or closed');
        err.statusCode = 409;
        err.code = 'ORDER_LOCKED';
        throw err;
      }
      const [preloadedRows] = await conn.execute(
        `SELECT id FROM print_barcodes WHERE order_id = ? AND barcode_type = 'preloaded_job' LIMIT 1`,
        [order.id]
      );
      if (preloadedRows.length > 0) {
        const err = new Error('Cannot remove files from a pre-loaded print barcode order');
        err.statusCode = 403;
        err.code = 'PRELOADED_ORDER_IMMUTABLE';
        throw err;
      }

      // Supersede any pending created payments whenever items change
      await conn.execute(
        `UPDATE print_payments
         SET status = 'failed',
             failure_code = 'SUPERSEDED',
             failure_description = 'Order items modified before payment completion'
         WHERE order_id = ? AND status = 'created'`,
        [order.id]
      );

      const [targetRows] = await conn.execute(
        `SELECT * FROM print_order_items WHERE order_id = ? AND document_token = ? LIMIT 1`,
        [order.id, documentToken]
      );
      if (targetRows.length === 0) {
        const err = new Error('Document item not found in this order');
        err.statusCode = 404;
        err.code = 'DOCUMENT_NOT_FOUND';
        throw err;
      }
      const target = targetRows[0];
      removedToken = target.document_token;
      pathsToCleanup = [target.original_pdf_path, target.processed_pdf_path].filter(Boolean);

      await conn.execute(`DELETE FROM print_order_items WHERE id = ?`, [target.id]);

      const [remainingRows] = await conn.execute(
        `SELECT id, document_token, original_filename, file_size_bytes, total_pages, pdf_metadata_json
         FROM print_order_items
         WHERE order_id = ?
         ORDER BY id ASC`,
        [order.id]
      );

      if (remainingRows.length === 0) {
        await conn.execute(
          `UPDATE print_orders
           SET order_status = 'cancelled',
               total_pdf_pages = 0,
               selected_page_count = 0,
               printable_pages = 0,
               physical_sheets = 0,
               document_purged_at = NOW()
           WHERE id = ?`,
          [order.id]
        );
        return {
          removed: true,
          orderUuid: order.order_uuid,
          fileCount: 0,
          maxFilesPerOrder: env.storage.maxFilesPerOrder || 10,
          totalPages: 0,
          items: [],
        };
      }

      const remainingItems = remainingRows.map((it) => {
        let metaObj = {};
        try {
          metaObj = typeof it.pdf_metadata_json === 'string' ? JSON.parse(it.pdf_metadata_json) : it.pdf_metadata_json || {};
        } catch {
          metaObj = {};
        }
        return {
          id: it.id,
          documentToken: it.document_token,
          originalFilename: it.original_filename,
          fileSizeBytes: Number(it.file_size_bytes || 0),
          totalPages: Number(it.total_pages || 1),
          detectedPaperSize: metaObj.detectedPaperSize || 'A4',
          previewUrl: `/api/customer/documents/${it.document_token}/preview`,
        };
      });

      const copies = Number(order.copies || 1);
      const sides = order.sides || 'single';
      const totalPages = remainingItems.reduce((sum, it) => sum + it.totalPages, 0);
      const sheetsPerCopy = remainingItems.reduce(
        (sum, it) => sum + (sides === 'double' ? Math.ceil(it.totalPages / 2) : it.totalPages),
        0
      );

      await conn.execute(
        `UPDATE print_orders
         SET order_status = 'draft',
             page_range_spec = 'all',
             total_pdf_pages = ?,
             selected_page_count = ?,
             printable_pages = ?,
             physical_sheets = ?,
             total_amount = 0.00,
             pricing_snapshot_json = NULL
         WHERE id = ?`,
        [totalPages, totalPages, totalPages * copies, sheetsPerCopy * copies, order.id]
      );

      return {
        removed: true,
        orderUuid: order.order_uuid,
        fileCount: remainingItems.length,
        maxFilesPerOrder: env.storage.maxFilesPerOrder || 10,
        totalPages,
        items: remainingItems,
      };
    });

    // Clean up deleted item files/blobs outside transaction
    for (const p of pathsToCleanup) {
      await fsp.unlink(p).catch(() => { });
    }
    if (removedToken) {
      await Promise.all([
        documentStorageService.deleteStoredDocument(`upload:${removedToken}`),
        documentStorageService.deleteStoredDocument(`processed:${removedToken}`),
      ]).catch(() => { });
    }

    return res.json(result);
  } catch (err) {
    return next(err);
  }
}

async function uploadPdf(req, res, next) {
  return handlePdfUploadWithOptionalBarcode(req, res, next, null);
}

async function resolveBarcode(req, res, next) {
  try {
    ensureKioskSessionCookies(req, res);
    const result = await printBarcodeService.resolvePublicScannedCode(req.params.code);
    return res.json(result);
  } catch (err) {
    return next(err);
  }
}

async function uploadPdfForBarcode(req, res, next) {
  return handlePdfUploadWithOptionalBarcode(req, res, next, String(req.params.code || '').trim());
}

async function streamBarcodePreloadedPreview(req, res, next) {
  try {
    const code = String(req.params.code || '').trim();
    const pb = await printBarcodeService.getBarcodeByCode(code);
    if (!pb || pb.barcode_type !== 'preloaded_job' || !pb.order_id || !pb.is_active) {
      return res.status(404).json({ error: 'BARCODE_NOT_FOUND', message: 'Pre-loaded barcode document not found' });
    }
    if (pb.expires_at && new Date(pb.expires_at) < new Date()) {
      return res.status(410).json({ error: 'BARCODE_EXPIRED', message: 'Barcode has expired' });
    }
    if (pb.order_payment_status === 'paid' || (pb.max_uses !== null && Number(pb.use_count) >= Number(pb.max_uses))) {
      return res.status(410).json({ error: 'BARCODE_COMPLETED', message: 'Pre-loaded order is already paid' });
    }

    const rows = await db.query(
      `SELECT document_token, original_pdf_path FROM print_order_items WHERE order_id = ? ORDER BY id ASC LIMIT 1`,
      [pb.order_id]
    );
    const rawPath = rows[0]?.original_pdf_path;
    const docToken = rows[0]?.document_token;
    const previewHeaders = {
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'inline; filename="preview.pdf"',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store, private',
    };
    if (env.isVercel) {
      const buf = await documentStorageService.readStoredDocumentBuffer({
        filePath: rawPath,
        docKey: docToken ? `upload:${docToken}` : null,
      });
      if (!buf) {
        return res.status(410).json({ error: 'DOCUMENT_PURGED', message: 'Document is no longer available' });
      }
      res.set(previewHeaders);
      return res.send(buf);
    }

    const filePath = rawPath
      ? await documentStorageService.ensureLocalDocument({
        filePath: rawPath,
        docKey: docToken ? `upload:${docToken}` : null,
        kind: 'upload',
      })
      : null;
    if (!filePath || !fs.existsSync(filePath)) {
      return res.status(410).json({ error: 'DOCUMENT_PURGED', message: 'Document is no longer available' });
    }

    return res.sendFile(path.resolve(filePath), { headers: previewHeaders });
  } catch (err) {
    return next(err);
  }
}

async function streamDocumentPreview(req, res, next) {
  try {
    const { documentToken } = req.params;
    const kioskSessionId = req.headers['x-kiosk-session'] || getSignedCookieValue(req, KIOSK_COOKIE);
    if (!kioskSessionId) {
      return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Kiosk session required' });
    }
    const sessionTokenHash = sha256Hex(kioskSessionId);

    const rows = await db.query(
      `SELECT i.document_token, i.original_pdf_path, i.original_filename
       FROM print_order_items i
       JOIN print_orders o ON o.id = i.order_id
       WHERE i.document_token = ? AND o.session_token_hash = ?
       LIMIT 1`,
      [documentToken, sessionTokenHash]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: 'DOCUMENT_NOT_FOUND', message: 'Document not found or session expired' });
    }

    const rawPath = rows[0].original_pdf_path;
    const previewHeaders = {
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'inline; filename="preview.pdf"',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store, private',
    };
    if (env.isVercel) {
      const buf = await documentStorageService.readStoredDocumentBuffer({
        filePath: rawPath,
        docKey: `upload:${rows[0].document_token || documentToken}`,
      });
      if (!buf) {
        return res.status(410).json({ error: 'DOCUMENT_PURGED', message: 'Document is no longer available' });
      }
      res.set(previewHeaders);
      return res.send(buf);
    }

    const filePath = rawPath
      ? await documentStorageService.ensureLocalDocument({
        filePath: rawPath,
        docKey: `upload:${rows[0].document_token || documentToken}`,
        kind: 'upload',
      })
      : null;
    if (!filePath || !fs.existsSync(filePath)) {
      return res.status(410).json({ error: 'DOCUMENT_PURGED', message: 'Document is no longer available' });
    }

    const resolvedPath = path.resolve(filePath);
    return res.sendFile(resolvedPath, { headers: previewHeaders });
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  getKioskSession,
  invalidatePublicSessionCache,
  resetSession,
  uploadPdf,
  removeOrderItem,
  streamDocumentPreview,
  resolveBarcode,
  uploadPdfForBarcode,
  streamBarcodePreloadedPreview,
};

