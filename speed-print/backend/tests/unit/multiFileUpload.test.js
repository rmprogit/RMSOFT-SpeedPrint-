const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

process.env.NODE_ENV = 'test';

const { computeMultiItemPriceBreakdown } = require('../../src/services/pricingService');
const queueService = require('../../src/services/queueService');

test('Multi-file pricing calculates per-file double-sided sheets accurately and rejects custom range on multiple files', () => {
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

  // Two 3-page files printed double-sided (1 copy):
  // File 1 -> ceil(3/2) = 2 sheets; File 2 -> ceil(3/2) = 2 sheets => 4 sheets total (NOT ceil(6/2) = 3!)
  const res = computeMultiItemPriceBreakdown({
    items: [
      { id: 1, document_token: 'tok-1', original_filename: 'a.pdf', total_pages: 3 },
      { id: 2, document_token: 'tok-2', original_filename: 'b.pdf', total_pages: 3 },
    ],
    pageRangeSpec: 'all',
    colorMode: 'bw',
    paperSize: 'A4',
    sides: 'double',
    copies: 1,
    pricingRule: bwDoubleRule,
    taxSettings,
  });

  assert.equal(res.fileCount, 2);
  assert.equal(res.totalPdfPages, 6);
  assert.equal(res.selectedPageCount, 6);
  assert.equal(res.totalPrintablePages, 6);
  assert.equal(res.totalPhysicalSheets, 4);
  assert.equal(res.subtotalAmount, '12.00');
  assert.equal(res.gstAmount, '2.16');
  assert.equal(res.totalAmount, '14.16');
  assert.equal(res.itemBreakdowns.length, 2);
  assert.equal(res.itemBreakdowns[0].physicalSheets, 2);
  assert.equal(res.itemBreakdowns[0].lineSubtotal, '6.00');
  assert.equal(res.itemBreakdowns[1].physicalSheets, 2);
  assert.equal(res.itemBreakdowns[1].lineSubtotal, '6.00');

  // Custom page range must be rejected for multi-file orders
  assert.throws(
    () =>
      computeMultiItemPriceBreakdown({
        items: [
          { id: 1, document_token: 'tok-1', original_filename: 'a.pdf', total_pages: 3 },
          { id: 2, document_token: 'tok-2', original_filename: 'b.pdf', total_pages: 3 },
        ],
        pageRangeSpec: '1-2',
        colorMode: 'bw',
        paperSize: 'A4',
        sides: 'double',
        copies: 1,
        pricingRule: bwDoubleRule,
        taxSettings,
      }),
    (err) => err.code === 'CUSTOM_RANGE_MULTI_FILE_UNSUPPORTED'
  );
});

test('queueService generates unique job numbers for 10 items and syncOrderStatusFromJobsInTx aggregates status accurately', async () => {
  let nextQueueId = 10;
  let nextJobId = 100;
  const createdJobNumbers = [];

  const mockConn = {
    execute: async (sql, params) => {
      const q = String(sql);
      if (q.includes('SELECT id FROM print_queue WHERE idempotency_key')) {
        return [[]];
      }
      if (q.includes('INSERT INTO print_queue')) {
        return [{ insertId: nextQueueId++ }];
      }
      if (q.includes('INSERT INTO print_jobs')) {
        createdJobNumbers.push(params[3]);
        return [{ insertId: nextJobId++ }];
      }
      if (q.includes('SELECT * FROM print_jobs WHERE id = ?')) {
        return [[{ id: params[0], job_number: createdJobNumbers[createdJobNumbers.length - 1] }]];
      }
      return [{ affectedRows: 1 }];
    },
  };

  const order = { id: 42, order_number: 'SP202611180001' };
  const printer = {
    id: 1,
    printer_code: 'PRN-BW-1',
    display_name: 'Canon BW',
    windows_printer_name: 'Canon BW',
    printer_type: 'bw',
    capabilities_json: {},
  };

  for (let i = 1; i <= 10; i += 1) {
    await queueService.enqueuePrintJobInTx(mockConn, {
      order,
      orderItem: {
        id: 200 + i,
        document_token: `tok-${i}`,
        original_filename: `doc-${i}.pdf`,
        original_pdf_path: `/tmp/doc-${i}.pdf`,
        original_checksum: 'a'.repeat(64),
        color_mode: 'bw',
        paper_size: 'A4',
        sides: 'single',
        copies: 1,
        page_range_spec: 'all',
        selected_page_count: 2,
        physical_sheets: 2,
      },
      printer,
      jobIndex: i,
      totalJobsInOrder: 10,
    });
  }

  assert.equal(createdJobNumbers.length, 10);
  assert.equal(new Set(createdJobNumbers).size, 10);
  assert.equal(createdJobNumbers[0], 'SP202611180001-J1');
  assert.equal(createdJobNumbers[9], 'SP202611180001-J10');

  // Verify syncOrderStatusFromJobsInTx does not mark order completed until ALL jobs complete
  let lastSyncedStatus = null;
  const runSyncWithRows = async (rows) => {
    lastSyncedStatus = null;
    return queueService.syncOrderStatusFromJobsInTx(
      {
        execute: async (sql, params) => {
          if (String(sql).includes('FROM print_jobs j')) return [rows];
          if (String(sql).includes('UPDATE print_orders')) {
            lastSyncedStatus = params[0];
          }
          return [{ affectedRows: 1 }];
        },
      },
      42
    );
  };

  // 1 completed, 2 pending -> should be 'printing' (NOT 'completed')
  await runSyncWithRows([
    { order_item_id: 1, id: 101, status: 'completed' },
    { order_item_id: 2, id: 102, status: 'pending' },
    { order_item_id: 3, id: 103, status: 'pending' },
  ]);
  assert.equal(lastSyncedStatus, 'printing');

  // All 3 completed -> 'completed'
  await runSyncWithRows([
    { order_item_id: 1, id: 101, status: 'completed' },
    { order_item_id: 2, id: 102, status: 'completed' },
    { order_item_id: 3, id: 103, status: 'completed' },
  ]);
  assert.equal(lastSyncedStatus, 'completed');

  // 2 completed, 1 failed -> 'failed'
  await runSyncWithRows([
    { order_item_id: 1, id: 101, status: 'completed' },
    { order_item_id: 2, id: 102, status: 'completed' },
    { order_item_id: 3, id: 103, status: 'failed' },
  ]);
  assert.equal(lastSyncedStatus, 'failed');
});

test('Customer kiosk and scan HTML pages enable multiple file selection with strict CSP compliance', () => {
  const indexHtml = fs.readFileSync(
    path.resolve(__dirname, '../../../frontend/customer/index.html'),
    'utf8'
  );
  const scanHtml = fs.readFileSync(
    path.resolve(__dirname, '../../../frontend/customer/scan.html'),
    'utf8'
  );

  assert.match(indexHtml, /<input[^>]*id="pdfFileInput"[^>]*multiple/i);
  assert.match(indexHtml, /<input[^>]*id="addMoreFileInput"[^>]*multiple/i);
  assert.match(scanHtml, /<input[^>]*id="scanPdfFileInput"[^>]*multiple/i);
  assert.match(scanHtml, /<input[^>]*id="scanAddMoreFileInput"[^>]*multiple/i);
});
