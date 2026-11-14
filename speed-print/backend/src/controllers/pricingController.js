const { z } = require('zod');
const db = require('../config/database');
const pricingService = require('../services/pricingService');
const printerService = require('../services/printerService');
const printBarcodeService = require('../services/printBarcodeService');
const { sha256Hex } = require('../utils/crypto');
const { KIOSK_COOKIE } = require('../middleware/csrfMiddleware');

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

    if (input.orderUuid) {
      const kioskSessionId = req.headers['x-kiosk-session'] || req.cookies?.[KIOSK_COOKIE];
      if (!kioskSessionId) {
        return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Kiosk session required' });
      }
      let rows = await db.query(
        `SELECT total_pdf_pages FROM print_orders WHERE order_uuid = ? AND session_token_hash = ? LIMIT 1`,
        [input.orderUuid, sha256Hex(kioskSessionId)]
      );
      if (rows.length === 0 && input.barcodeCode) {
        const pb = await printBarcodeService.getBarcodeByCode(input.barcodeCode);
        if (pb && pb.is_active && pb.barcode_type === 'preloaded_job' && pb.order_uuid === input.orderUuid) {
          rows = [{ total_pdf_pages: pb.total_pages }];
        }
      }
      if (rows.length === 0) {
        return res.status(404).json({ error: 'ORDER_NOT_FOUND', message: 'Draft order not found' });
      }
      totalPdfPages = Number(rows[0].total_pdf_pages);
    }

    if (!totalPdfPages) {
      return res.status(400).json({ error: 'MISSING_PAGE_COUNT', message: 'Provide orderUuid or totalPdfPages' });
    }

    let customUnitPrice = null;
    let fixedAmount = null;
    let colorMode = input.colorMode;
    let paperSize = input.paperSize;
    let sides = input.sides;

    if (input.barcodeCode) {
      const pb = await printBarcodeService.getBarcodeByCode(input.barcodeCode);
      if (pb && pb.is_active) {
        customUnitPrice = pb.custom_unit_price;
        fixedAmount = pb.fixed_amount;
        if (!pb.allow_customer_config) {
          if (pb.color_mode && pb.color_mode !== 'all') colorMode = pb.color_mode;
          if (pb.paper_size && pb.paper_size !== 'all') paperSize = pb.paper_size;
          if (pb.sides && pb.sides !== 'all') sides = pb.sides;
        }
      }
    }

    const [breakdown, selectedPrinterResult] = await Promise.all([
      pricingService.calculatePriceFromDb({
        totalPdfPages,
        pageRangeSpec: input.pageRangeSpec,
        colorMode,
        paperSize,
        sides,
        copies: input.copies,
        customUnitPrice,
        fixedAmount,
      }),
      printerService
        .selectPrinterForJob({
          colorMode,
          paperSize,
          sides,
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
