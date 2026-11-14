const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const db = require('../config/database');
const env = require('../config/env');
const razorpayConfig = require('../config/razorpay');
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
  ensureKioskSessionCookies,
  resetKioskSessionCookies,
} = require('../middleware/csrfMiddleware');

function resolveKioskSessionId(req, res) {
  const headerSession = req.headers['x-kiosk-session'];
  if (headerSession && /^[a-zA-Z0-9_-]{16,128}$/.test(headerSession)) {
    return headerSession;
  }
  const cookieSession = req.cookies?.[KIOSK_COOKIE];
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

      const creds = razorpayConfig.getEffectiveCredentials();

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

    // 1. Optional ClamAV malware scan
    const scanResult = await clamavService.scanFile(tempPath);
    if (scanResult.status === 'infected') {
      await fsp.unlink(tempPath).catch(() => { });
      const err = new Error('Uploaded file failed malware screening and was rejected');
      err.statusCode = 422;
      err.code = 'MALWARE_DETECTED';
      throw err;
    }

    // 2. Convert Image or Word document to standard A4 PDF if necessary
    tempPath = await fileConvertService.ensurePdf(tempPath, req.file.originalname, req.file.mimetype);

    // 3. Inspect PDF structure, magic header, encryption, page count, dimensions
    const pdfMeta = await pdfService.inspectPdf(tempPath);

    // 4. Move to private uploads storage using generated UUID filename
    const documentToken = generateUuid();
    const orderUuid = generateUuid();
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

    // Run MySQL order insert AND stored_documents upload in parallel (passing pre-read PDF buffer to avoid second disk read)
    const txPromise = db.withTransaction(async (conn) => {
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

      await conn.execute(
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
    });

    const blobPromise = documentStorageService.saveStoredDocument({
      docKey: `upload:${documentToken}`,
      kind: 'upload',
      filePath: storedPdfPath,
      contentBuffer: pdfMeta._buffer || null,
      sha256: pdfMeta.checksum,
    });

    await Promise.all([txPromise, blobPromise]);
    persisted = true;

    // Calculate initial pricing & printer compatibility directly to avoid extra client round-trip
    const [breakdown, selectedPrinterResult] = await Promise.all([
      pricingService.calculatePriceFromDb({
        totalPdfPages: pdfMeta.pageCount,
        pageRangeSpec: 'all',
        colorMode: defaultColorMode,
        paperSize: defaultPaperSize,
        sides: defaultSides,
        copies: defaultCopies,
        customUnitPrice: sourceBarcode ? sourceBarcode.custom_unit_price : null,
        fixedAmount: sourceBarcode ? sourceBarcode.fixed_amount : null,
      }).catch(() => null),
      printerService.selectPrinterForJob({
        colorMode: defaultColorMode,
        paperSize: defaultPaperSize,
        sides: defaultSides,
      }).catch(() => null),
    ]);

    const initialCalculation = breakdown ? {
      breakdown,
      printerCompatibility: {
        available: selectedPrinterResult ? (!selectedPrinterResult.noPrintersConfigured && !selectedPrinterResult.allOffline) : true,
        printer: selectedPrinterResult?.printer ? {
          id: selectedPrinterResult.printer.id,
          displayName: selectedPrinterResult.printer.displayName || selectedPrinterResult.printer.display_name,
          status: selectedPrinterResult.printer.status,
        } : null,
        message: selectedPrinterResult?.offlineReason || null,
      },
    } : null;

    return res.status(201).json({
      orderUuid,
      documentToken,
      sourceBarcodeId: sourceBarcode ? sourceBarcode.id : null,
      barcodeCode: sourceBarcode ? sourceBarcode.barcode_code : null,
      originalFilename: safeFilename,
      fileSizeBytes: pdfMeta.fileSizeBytes,
      totalPages: pdfMeta.pageCount,
      detectedPaperSize: pdfMeta.detectedPaperSize,
      recommendedPaperSize: defaultPaperSize,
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

    return res.sendFile(path.resolve(filePath), {
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': 'inline; filename="preview.pdf"',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store, private',
      },
    });
  } catch (err) {
    return next(err);
  }
}

async function streamDocumentPreview(req, res, next) {
  try {
    const { documentToken } = req.params;
    const kioskSessionId = req.headers['x-kiosk-session'] || req.cookies?.[KIOSK_COOKIE];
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
    return res.sendFile(resolvedPath, {
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': 'inline; filename="preview.pdf"',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store, private',
      },
    });
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  getKioskSession,
  invalidatePublicSessionCache,
  resetSession,
  uploadPdf,
  streamDocumentPreview,
  resolveBarcode,
  uploadPdfForBarcode,
  streamBarcodePreloadedPreview,
};

