const test = require('node:test');
const assert = require('node:assert/strict');

const { computeMultiItemPriceBreakdown } = require('../../src/services/pricingService');
const { normalizeDateInput } = require('../../src/services/reportService');
const { generateOrderInvoicePdfBuffer } = require('../../src/utils/invoicePdf');
const { selectPrinterForJob } = require('../../src/services/printerService');
const db = require('../../src/config/database');

test('Multi-item fixedAmount uses cumulative rounding and never yields negative line subtotals', () => {
  const result = computeMultiItemPriceBreakdown({
    items: [
      { totalPages: 1 },
      { totalPages: 1 },
      { totalPages: 1 },
      { totalPages: 1 },
      { totalPages: 1 },
    ],
    colorMode: 'bw',
    paperSize: 'A4',
    sides: 'single',
    copies: 1,
    pageRangeSpec: 'all',
    pricingRule: null,
    fixedAmount: 0.01,
    taxSettings: {
      gstEnabled: false,
      gstRatePercent: 0,
      globalMinOrderAmount: 0,
      globalDiscountPercent: 0,
      maxCopies: 200,
    },
  });

  assert.equal(result.totalAmount, '0.01');
  assert.equal(result.itemBreakdowns.length, 5);
  let sumPaise = 0;
  for (const it of result.itemBreakdowns) {
    assert.ok(it.lineSubtotalPaise >= 0, `lineSubtotalPaise must be >= 0, got ${it.lineSubtotalPaise}`);
    sumPaise += it.lineSubtotalPaise;
  }
  assert.equal(sumPaise, result.subtotalPaise);
});

test('reportService.normalizeDateInput rejects invalid calendar dates and caps year at 2037', () => {
  assert.equal(normalizeDateInput('2026-02-31', '2026-01-01'), '2026-01-01');
  assert.equal(normalizeDateInput('2026-04-31', '2026-01-01'), '2026-01-01');
  assert.equal(normalizeDateInput('2026-02-28', '2026-01-01'), '2026-02-28');
  assert.equal(normalizeDateInput('2099-12-31', '2026-01-01'), '2037-12-31');
});

test('invoicePdf paginates cleanly across 20 line items without overlapping or throwing', async () => {
  const items = Array.from({ length: 20 }, (_, i) => ({
    original_filename: `Very-Long-Document-Name-Number-${i + 1}-For-Pagination-Testing.pdf`,
    color_mode: i % 2 === 0 ? 'bw' : 'color',
    paper_size: 'A4',
    sides: 'single',
    page_range_spec: 'all',
    selected_page_count: 3,
    copies: 1,
    unit_price: '2.00',
    line_subtotal: '6.00',
  }));
  const buf = await generateOrderInvoicePdfBuffer({
    order: {
      order_number: 'SP202611180099',
      created_at: new Date('2026-11-18T10:00:00Z'),
      customer_name: 'Test Customer',
      customer_phone: '9999999999',
      payment_status: 'paid',
      color_mode: 'bw',
      paper_size: 'A4',
      sides: 'single',
      copies: 1,
      printable_pages: 60,
      physical_sheets: 60,
      subtotal_amount: '120.00',
      discount_amount: '0.00',
      taxable_amount: '120.00',
      gst_rate_percent: '18.00',
      gst_amount: '21.60',
      total_amount: '141.60',
    },
    items,
    payment: { method: 'cash_counter', status: 'captured', razorpay_payment_id: 'counter_cash_1' },
    shop: { shop_name: 'RMSoftSpeed', shop_address: 'Main Road', shop_gstin: '19ABCDE1234F1Z5' },
  });
  assert.ok(Buffer.isBuffer(buf) && buf.length > 1000);
  assert.equal(buf.subarray(0, 5).toString('latin1'), '%PDF-');
});

test('printerService falls back to online Color printer for B&W job when B&W printer is offline and respects ignoreOfflineStatus', async () => {
  db.setPool({
    execute: async () => [[
      {
        id: 1,
        printer_code: 'BW-OFFLINE',
        display_name: 'BW Printer Offline',
        windows_printer_name: 'HP Mono',
        printer_type: 'bw',
        supports_color: 0,
        supports_duplex: 1,
        supported_paper_sizes: '["A4"]',
        capabilities_json: null,
        is_enabled: 1,
        is_default: 1,
        status: 'offline',
      },
      {
        id: 2,
        printer_code: 'COLOR-READY',
        display_name: 'Canon G3030 Color',
        windows_printer_name: 'Canon G3030',
        printer_type: 'color',
        supports_color: 1,
        supports_duplex: 0,
        supported_paper_sizes: '["A4"]',
        capabilities_json: JSON.stringify({ printProfile: { ignoreOfflineStatus: true } }),
        is_enabled: 1,
        is_default: 0,
        status: 'offline',
      },
    ]],
    query: async () => [[]],
  });

  try {
    const printer = await selectPrinterForJob({ colorMode: 'bw', paperSize: 'A4', sides: 'single' });
    assert.ok(printer);
    assert.equal(printer.id, 2);
  } finally {
    db.setPool(null);
  }
});
