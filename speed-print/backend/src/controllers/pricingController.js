const { z } = require('zod');
const db = require('../config/database');
const pricingService = require('../services/pricingService');
const printerService = require('../services/printerService');
const printBarcodeService = require('../services/printBarcodeService');
const { sha256Hex } = require('../utils/crypto');
const { KIOSK_COOKIE, getSignedCookieValue } = require('../middleware/csrfMiddleware');

const calcSchema = z.object({
  orderUuid: z.string().uuid().optional(),
  barcodeCode: z.string().max(40).optional().nullable(),
  totalPdfPages: z.number().int().min(1).max(1000).optional(),
  pageRangeSpec: z.string().max(120).default('all'),
  colorMode: z.enum(['bw', 'color']),
  paperSize: z.enum(['A4', 'A3', 'Letter']),
  sides: z.enum(['single', 'double']),
  copies: z.number().int().min(1).max(500),
});

async function calculatePrice(req, res, next) {
  try {
    const input = calcSchema.parse(req.body);
    let totalPdfPages = input.totalPdfPages;
    let orderItems = null;
    let orderSourceBarcodeId = null;
    let orderAssignedPrinterId = null;
    let orderPageRangeSpec = null;
    let orderCopies = null;

    if (input.orderUuid) {
      const kioskSessionId = req.headers['x-kiosk-session'] || getSignedCookieValue(req, KIOSK_COOKIE);
      if (!kioskSessionId) {
        return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Kiosk session required' });
      }
      let rows = await db.query(
        `SELECT id, total_pdf_pages, source_barcode_id, assigned_printer_id, page_range_spec, copies
         FROM print_orders
         WHERE order_uuid = ? AND session_token_hash = ?
         LIMIT 1`,
        [input.orderUuid, sha256Hex(kioskSessionId)]
      );
      if (rows.length === 0 && input.barcodeCode) {
        const pb = await printBarcodeService.getBarcodeByCode(input.barcodeCode);
        if (pb && pb.is_active && pb.barcode_type === 'preloaded_job' && pb.order_uuid === input.orderUuid) {
          rows = [
            {
              id: pb.order_id,
              total_pdf_pages: pb.total_pages,
              source_barcode_id: pb.id,
              assigned_printer_id: pb.assigned_printer_id,
              page_range_spec: pb.page_range_spec,
              copies: pb.copies,
            },
          ];
        }
      }
      if (rows.length === 0) {
        return res.status(404).json({ error: 'ORDER_NOT_FOUND', message: 'Draft order not found' });
      }
      totalPdfPages = Number(rows[0].total_pdf_pages);
      orderSourceBarcodeId = rows[0].source_barcode_id || null;
      orderAssignedPrinterId = rows[0].assigned_printer_id || null;
      orderPageRangeSpec = rows[0].page_range_spec || null;
      orderCopies = rows[0].copies != null ? Number(rows[0].copies) : null;
      if (rows[0].id) {
        const fetchedItems = await db.query(
          `SELECT id, document_token, original_filename, total_pages
           FROM print_order_items
           WHERE order_id = ?
           ORDER BY id ASC`,
          [rows[0].id]
        );
        if (fetchedItems.length > 0) {
          orderItems = fetchedItems;
        }
      }
    }

      if (!totalPdfPages && (!orderItems || orderItems.length === 0)) {
        return res.status(400).json({ error: 'MISSING_PAGE_COUNT', message: 'Provide orderUuid or totalPdfPages' });
      }

      let customUnitPrice = null;
      let fixedAmount = null;
      let colorMode = input.colorMode;
      let paperSize = input.paperSize;
      let sides = input.sides;
      let copies = input.copies;
      let pageRangeSpec = input.pageRangeSpec;
      let preferredPrinterId = orderAssignedPrinterId;

      let activePb = null;
      if (input.barcodeCode) {
        activePb = await printBarcodeService.getBarcodeByCode(input.barcodeCode);
      } else if (orderSourceBarcodeId) {
        const pbRows = await db.query(`SELECT barcode_code FROM print_barcodes WHERE id = ? LIMIT 1`, [
          orderSourceBarcodeId,
        ]);
        if (pbRows.length > 0) {
          activePb = await printBarcodeService.getBarcodeByCode(pbRows[0].barcode_code);
        }
      }

      if (activePb && activePb.is_active) {
        const isExpired = activePb.expires_at && new Date(activePb.expires_at) < new Date();
        const isExhausted = activePb.max_uses !== null && Number(activePb.use_count) >= Number(activePb.max_uses);
        if (!isExpired && !isExhausted) {
          customUnitPrice =
            activePb.custom_unit_price != null && Number(activePb.custom_unit_price) > 0
              ? activePb.custom_unit_price
              : null;
          fixedAmount =
            activePb.fixed_amount != null && Number(activePb.fixed_amount) > 0
              ? activePb.fixed_amount
              : null;
          if (activePb.assigned_printer_id) {
            preferredPrinterId = activePb.assigned_printer_id;
          }
          if (!activePb.allow_customer_config) {
            if (activePb.color_mode && activePb.color_mode !== 'all') colorMode = activePb.color_mode;
            if (activePb.paper_size && activePb.paper_size !== 'all') paperSize = activePb.paper_size;
            if (activePb.sides && activePb.sides !== 'all') sides = activePb.sides;
            if (activePb.barcode_type === 'preloaded_job') {
              copies = Number(activePb.copies || orderCopies || 1);
              pageRangeSpec = orderItems && orderItems.length > 1 ? 'all' : orderPageRangeSpec || 'all';
            }
          }
        }
      }

      const effectiveItems =
        orderItems && orderItems.length > 0
          ? orderItems
          : [{ id: null, document_token: null, original_filename: 'document.pdf', total_pages: totalPdfPages }];

      const [breakdown, selectedPrinterResult] = await Promise.all([
          pricingService.calculateOrderPriceFromDb({
            items: effectiveItems,
            pageRangeSpec,
            colorMode,
            paperSize,
            sides,
            copies,
            customUnitPrice,
            fixedAmount,
          }),
          printerService
        .selectPrinterForJob({
            colorMode,
            paperSize,
            sides,
            preferredPrinterId,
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
              message: printerErr.message,
            })),
    ]);

      return res.json({
        breakdown,
        printerCompatibility: selectedPrinterResult,
      });
    } catch (err) {
      return next(err);
    }
  }

module.exports = {
    calculatePrice,
  };
