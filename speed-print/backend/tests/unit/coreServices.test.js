const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { PDFDocument } = require('pdf-lib');

process.env.NODE_ENV = 'test';
process.env.RAZORPAY_KEY_SECRET = 'test_rzp_secret_1234567890abcdef';
process.env.RAZORPAY_WEBHOOK_SECRET = 'test_webhook_secret_1234567890';

const {
  parseDecimalToPaise,
  paiseToDecimalString,
  applyPercentagePaise,
  multiplyPaise,
} = require('../../src/utils/money');
const { parsePageRange } = require('../../src/utils/pageRange');
const { computePriceBreakdown } = require('../../src/services/pricingService');
const pdfService = require('../../src/services/pdfService');
const razorpayService = require('../../src/services/razorpayService');
const authService = require('../../src/services/authService');
const localPrinterService = require('../../src/services/localPrinterService');
const { generatePrintBarcodeCode } = require('../../src/services/printBarcodeService');
const { hmacSha256Hex, encryptSecret, decryptSecret } = require('../../src/utils/crypto');

test('Money utility performs exact integer paise math without IEEE-754 drift', () => {
  assert.equal(parseDecimalToPaise('19.99'), 1999);
  assert.equal(parseDecimalToPaise('0.10') + parseDecimalToPaise('0.20'), 30);
  assert.equal(paiseToDecimalString(30), '0.30');
  // 18% GST on 15.00 -> 2.70
  assert.equal(applyPercentagePaise(1500, '18.00'), 270);
  // Half-up rounding: 18% of 10.03 (1003 paise) = 180.54 -> 181 paise
  assert.equal(applyPercentagePaise(1003, '18.00'), 181);
  assert.equal(multiplyPaise(300, 7), 2100);
});

test('Page range parser handles all, single, ranges, lists and rejects invalid inputs', () => {
  const all = parsePageRange('all', 10);
  assert.equal(all.pageCount, 10);
  assert.equal(all.normalizedSpec, '1-10');

  const custom = parsePageRange('1-3, 5, 8-10, 2', 10);
  assert.deepEqual(custom.pages, [1, 2, 3, 5, 8, 9, 10]);
  assert.equal(custom.pageCount, 7);
  assert.equal(custom.normalizedSpec, '1-3,5,8-10');

  assert.throws(() => parsePageRange('1-11', 10), /exceeds PDF page count/);
  assert.throws(() => parsePageRange('5-2', 10), /descending/);
  assert.throws(() => parsePageRange('abc', 10), /Invalid page range/);
});

test('Pricing engine accurately calculates per-page, per-sheet, physical sheets, copies, discount, min order, and GST', () => {
  const bwSingleRule = {
    color_mode: 'bw',
    sides: 'single',
    paper_size: 'A4',
    pricing_unit: 'per_page',
    unit_price: '2.00',
    min_order_amount: '0.00',
    discount_percent: '0.00',
    is_active: 1,
  };
  const bwDoubleRule = {
    color_mode: 'bw',
    sides: 'double',
    paper_size: 'A4',
    pricing_unit: 'per_sheet',
    unit_price: '3.00',
    min_order_amount: '0.00',
    discount_percent: '0.00',
    is_active: 1,
  };
  const taxSettings = {
    gstEnabled: true,
    gstRatePercent: '18.00',
    globalMinOrderAmount: '0.00',
    globalDiscountPercent: '0.00',
    maxCopies: 200,
  };

  // Case 1: B&W single-sided, 5 pages, 3 copies -> 15 printable pages, 15 sheets @ ₹2 = ₹30 + 18% GST (₹5.40) = ₹35.40
  const r1 = computePriceBreakdown({
    totalPdfPages: 10,
    pageRangeSpec: '1-5',
    colorMode: 'bw',
    paperSize: 'A4',
    sides: 'single',
    copies: 3,
    pricingRule: bwSingleRule,
    taxSettings,
  });
  assert.equal(r1.selectedPageCount, 5);
  assert.equal(r1.totalPrintablePages, 15);
  assert.equal(r1.totalPhysicalSheets, 15);
  assert.equal(r1.subtotalAmount, '30.00');
  assert.equal(r1.gstAmount, '5.40');
  assert.equal(r1.totalAmount, '35.40');

  // Case 2: B&W double-sided, 5 pages, 2 copies -> 10 printable pages, ceil(5/2)*2 = 6 physical sheets @ ₹3/sheet = ₹18 + 18% GST (3.24) = ₹21.24
  const r2 = computePriceBreakdown({
    totalPdfPages: 10,
    pageRangeSpec: '1-5',
    colorMode: 'bw',
    paperSize: 'A4',
    sides: 'double',
    copies: 2,
    pricingRule: bwDoubleRule,
    taxSettings,
  });
  assert.equal(r2.physicalSheetsPerCopy, 3);
  assert.equal(r2.totalPrintablePages, 10);
  assert.equal(r2.totalPhysicalSheets, 6);
  assert.equal(r2.subtotalAmount, '18.00');
  assert.equal(r2.gstAmount, '3.24');
  assert.equal(r2.totalAmount, '21.24');

  // Case 3: Minimum order amount & discount
  const r3 = computePriceBreakdown({
    totalPdfPages: 2,
    pageRangeSpec: '1',
    colorMode: 'bw',
    paperSize: 'A4',
    sides: 'single',
    copies: 1,
    pricingRule: { ...bwSingleRule, discount_percent: '10.00' },
    taxSettings: { ...taxSettings, globalMinOrderAmount: '10.00' },
  });
  // Subtotal ₹2.00 - 10% (₹0.20) = ₹1.80 -> min order adj ₹8.20 -> taxable ₹10.00 -> GST ₹1.80 -> total ₹11.80
  assert.equal(r3.subtotalAmount, '2.00');
  assert.equal(r3.discountAmount, '0.20');
  assert.equal(r3.minOrderAdjustment, '8.20');
  assert.equal(r3.taxableAmount, '10.00');
  assert.equal(r3.totalAmount, '11.80');
});

test('PDF inspection counts pages, rejects non-PDF spoofed headers, and extracts page ranges', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sp-pdf-test-'));
  try {
    // Create real 5-page A4 PDF
    const doc = await PDFDocument.create();
    for (let i = 0; i < 5; i += 1) {
      doc.addPage([595.28, 841.89]);
    }
    const samplePdfPath = path.join(tmpDir, 'sample.pdf');
    await fsp.writeFile(samplePdfPath, await doc.save());

    const meta = await pdfService.inspectPdf(samplePdfPath);
    assert.equal(meta.pageCount, 5);
    assert.equal(meta.detectedPaperSize, 'A4');
    assert.equal(meta.checksum.length, 64);

    // Extract pages 2, 4, 5
    const extractedPath = path.join(tmpDir, 'extracted.pdf');
    const extracted = await pdfService.extractPagesToPdf(samplePdfPath, extractedPath, [2, 4, 5], 5);
    assert.equal(extracted.pageCount, 3);
    const extractedMeta = await pdfService.inspectPdf(extractedPath);
    assert.equal(extractedMeta.pageCount, 3);

    // Spoofed executable disguised with .pdf extension
    const fakePdfPath = path.join(tmpDir, 'fake.pdf');
    await fsp.writeFile(fakePdfPath, 'MZThis is not a PDF file');
    await assert.rejects(() => pdfService.inspectPdf(fakePdfPath), (err) => err.code === 'INVALID_PDF_HEADER');
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Razorpay checkout & webhook HMAC-SHA256 signature verification', () => {
  const orderId = 'order_test_001';
  const paymentId = 'pay_test_001';
  const validSig = hmacSha256Hex(process.env.RAZORPAY_KEY_SECRET, `${orderId}|${paymentId}`);

  assert.equal(
    razorpayService.verifyCheckoutSignature({
      razorpayOrderId: orderId,
      razorpayPaymentId: paymentId,
      razorpaySignature: validSig,
    }),
    true
  );
  assert.equal(
    razorpayService.verifyCheckoutSignature({
      razorpayOrderId: orderId,
      razorpayPaymentId: paymentId,
      razorpaySignature: validSig.replace(/^./, validSig[0] === 'a' ? 'b' : 'a'),
    }),
    false
  );

  const webhookBuf = Buffer.from(JSON.stringify({ event: 'payment.captured', id: 'evt_1' }));
  const whSig = hmacSha256Hex(process.env.RAZORPAY_WEBHOOK_SECRET, webhookBuf);
  assert.equal(razorpayService.verifyWebhookSignature(webhookBuf, whSig), true);
  assert.equal(razorpayService.verifyWebhookSignature(webhookBuf, 'bad_signature'), false);
});

test('RBAC permission checks enforce strict role boundaries', () => {
  assert.equal(authService.hasPermission('super_admin', 'pricing:write'), true);
  assert.equal(authService.hasPermission('admin', 'orders:reprint'), true);
  assert.equal(authService.hasPermission('operator', 'orders:reprint'), true);
  assert.equal(authService.hasPermission('operator', 'pricing:write'), false);
  assert.equal(authService.hasPermission('auditor', 'audit:read'), true);
  assert.equal(authService.hasPermission('auditor', 'orders:reprint'), false);
  assert.equal(authService.hasPermission('auditor', 'printers:write'), false);
  assert.equal(authService.hasPermission('admin', 'barcodes:write'), true);
  assert.equal(authService.hasPermission('admin', 'payments:approve'), true);
  assert.equal(authService.hasPermission('operator', 'barcodes:read'), true);
  assert.equal(authService.hasPermission('operator', 'barcodes:write'), false);
});

test('AES-256-GCM secret encryption round-trip and tamper rejection', () => {
  const key = 'master_cookie_secret_for_tests_32chars';
  const encrypted = encryptSecret('rzp_live_secret_xyz987', key);
  assert.ok(encrypted.startsWith('enc:v1:'));
  assert.notEqual(encrypted.includes('rzp_live_secret_xyz987'), true);
  assert.equal(decryptSecret(encrypted, key), 'rzp_live_secret_xyz987');
  assert.equal(encryptSecret('', key), '');

  assert.throws(() => decryptSecret(encrypted, 'wrong_secret_key'));
  const tampered = encrypted.slice(0, -4) + (encrypted.endsWith('0000') ? 'ffff' : '0000');
  assert.throws(() => decryptSecret(tampered, key));
});

test('Pricing engine supports barcode customUnitPrice and fixedAmount with exact GST back-calculation', () => {
  const bwSingleRule = {
    color_mode: 'bw',
    sides: 'single',
    paper_size: 'A4',
    pricing_unit: 'per_page',
    unit_price: '2.00',
    min_order_amount: '0.00',
    discount_percent: '0.00',
    is_active: 1,
  };
  const taxSettings = {
    gstEnabled: true,
    gstRatePercent: '18.00',
    globalMinOrderAmount: '0.00',
    globalDiscountPercent: '0.00',
    maxCopies: 200,
  };

  // Custom unit price override ₹4.50/page * 4 pages = ₹18.00 + ₹3.24 GST = ₹21.24
  const customRes = computePriceBreakdown({
    totalPdfPages: 4,
    pageRangeSpec: 'all',
    colorMode: 'bw',
    paperSize: 'A4',
    sides: 'single',
    copies: 1,
    pricingRule: bwSingleRule,
    taxSettings,
    customUnitPrice: '4.50',
  });
  assert.equal(customRes.pricingOverride, 'custom_unit_price');
  assert.equal(customRes.unitPrice, '4.50');
  assert.equal(customRes.subtotalAmount, '18.00');
  assert.equal(customRes.gstAmount, '3.24');
  assert.equal(customRes.totalAmount, '21.24');

  // Fixed amount ₹59.00 inclusive of 18% GST -> ₹50.00 taxable + ₹9.00 GST = ₹59.00
  const fixedRes = computePriceBreakdown({
    totalPdfPages: 12,
    pageRangeSpec: 'all',
    colorMode: 'bw',
    paperSize: 'A4',
    sides: 'single',
    copies: 1,
    pricingRule: bwSingleRule,
    taxSettings,
    fixedAmount: '59.00',
  });
  assert.equal(fixedRes.pricingOverride, 'fixed_barcode_amount');
  assert.equal(fixedRes.taxableAmount, '50.00');
  assert.equal(fixedRes.gstAmount, '9.00');
  assert.equal(fixedRes.totalAmount, '59.00');
  assert.equal(fixedRes.totalPaise, 5900);
});

test('Local SumatraPDF argument builder applies print profile & barcode flags', () => {
  const args = localPrinterService.buildSumatraArgs({
    windowsPrinterName: 'Canon imageRUNNER 2870',
    pdfPath: 'C:\\temp\\job.pdf',
    instructions: {
      copies: 3,
      sides: 'double',
      duplexBinding: 'duplexshort',
      colorMode: 'bw',
      paperSize: 'A4',
      scaling: 'shrink',
      orientation: 'landscape',
      paperTray: 'Tray 2',
      collate: true,
    },
  });
  assert.deepEqual(args, [
    '-print-to',
    'Canon imageRUNNER 2870',
    '-print-settings',
    '3x,duplexshort,monochrome,paper=A4,shrink,landscape,bin=Tray 2,collate',
    '-silent',
    'C:\\temp\\job.pdf',
  ]);

  const spk = generatePrintBarcodeCode('SPK');
  const spp = generatePrintBarcodeCode('SPP');
  assert.match(spk, /^SPK-[0-9A-F]{8}$/);
  assert.match(spp, /^SPP-[0-9A-F]{8}$/);
});

