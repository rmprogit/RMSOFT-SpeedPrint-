const ExcelJS = require('exceljs');
const PDFDocument = require('pdfkit');
const db = require('../config/database');

function normalizeReportType(type, fallback = 'all') {
  const val = String(type || '').trim().toLowerCase();
  if (val === 'summary' || val === 'details' || val === 'all') return val;
  return fallback;
}

function isValidYmd(y, m, d) {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (y < 1970 || y > 2037 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function normalizeDateInput(val, fallback) {
  const s = String(val || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const [y, m, d] = s.split('-').map(Number);
    if (isValidYmd(y, m, d)) return s;
    if (y > 2037 && m >= 1 && m <= 12 && d >= 1 && d <= 31) return '2037-12-31';
    return fallback;
  }
  if (/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(s)) {
    const [d, m, y] = s.split('/').map(Number);
    if (isValidYmd(y, m, d)) {
      return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
    if (y > 2037 && m >= 1 && m <= 12 && d >= 1 && d <= 31) return '2037-12-31';
    return fallback;
  }
  return fallback;
}

function formatPaymentMethodLabel(method) {
  const m = String(method || '').trim().toLowerCase();
  if (m === 'cash_counter') return 'Cash at Counter';
  if (m === 'upi_counter') return 'UPI at Counter';
  if (!m || m === 'razorpay') return 'Razorpay Online';
  return `Razorpay (${m.toUpperCase()})`;
}

function fmtDateTimeIso(val) {
  if (!val) return '-';
  const d = val instanceof Date ? val : new Date(val);
  if (Number.isNaN(d.getTime())) return String(val);
  const pad = (n) => String(n).padStart(2, '0');
  const day = pad(d.getDate());
  const month = pad(d.getMonth() + 1);
  const year = d.getFullYear();
  let hours = d.getHours();
  const minutes = pad(d.getMinutes());
  const ampm = hours >= 12 ? 'PM' : 'AM';
  hours = hours % 12;
  const hoursStr = pad(hours ? hours : 12);
  return `${day}/${month}/${year}, ${hoursStr}:${minutes} ${ampm}`;
}

function fmtDateOnly(val) {
  if (!val) return '';
  const pad = (n) => String(n).padStart(2, '0');
  if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}/.test(val.trim())) {
    const [y, m, d] = val.trim().slice(0, 10).split('-');
    return `${d}/${m}/${y}`;
  }
  const d = val instanceof Date ? val : new Date(val);
  if (Number.isNaN(d.getTime())) return String(val);
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
}

function fmtMonthOnly(val) {
  if (!val) return '';
  const s = String(val).trim();
  if (/^\d{4}-\d{2}/.test(s)) {
    const [y, m] = s.slice(0, 7).split('-');
    return `${m}/${y}`;
  }
  return s;
}

function toNum(val) {
  const n = Number(val || 0);
  return Number.isFinite(n) ? n : 0;
}

function toMoneyStr(val) {
  return toNum(val).toFixed(2);
}

async function getShopMeta() {
  try {
    const rows = await db.query(
      `SELECT setting_key, setting_value
       FROM system_settings
       WHERE setting_key IN ('shop_name', 'shop_address', 'shop_gstin')`
    );
    const map = {};
    for (const r of rows || []) {
      map[r.setting_key] = r.setting_value;
    }
    return {
      shopName: map.shop_name || 'RMSoftSpeed',
      shopAddress: map.shop_address || '',
      shopGstin: map.shop_gstin || '',
    };
  } catch {
    return { shopName: 'RMSoftSpeed', shopAddress: '', shopGstin: '' };
  }
}

async function getSalesReport({ fromDate, toDate, type = 'all' } = {}) {
  const defaultTo = new Date().toISOString().slice(0, 10);
  const defaultFrom = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  let from = normalizeDateInput(fromDate, defaultFrom);
  let to = normalizeDateInput(toDate, defaultTo);
  if (from > to) {
    [from, to] = [to, from];
  }
  const fromTs = `${from} 00:00:00`;
  const toNextDate = new Date(`${to}T00:00:00Z`);
  toNextDate.setUTCDate(toNextDate.getUTCDate() + 1);
  const toExclusiveTs = `${toNextDate.toISOString().slice(0, 10)} 00:00:00`;
  const reportType = normalizeReportType(type, 'all');
  const includeSummary = reportType === 'summary' || reportType === 'all';
  const includeDetails = reportType === 'details' || reportType === 'all';

  const totalsPromise = db.query(
    `SELECT COUNT(*) AS orders_count,
            COALESCE(SUM(printable_pages), 0) AS total_pages,
            COALESCE(SUM(physical_sheets), 0) AS total_sheets,
            COALESCE(SUM(subtotal_amount), 0.00) AS total_subtotal,
            COALESCE(SUM(discount_amount), 0.00) AS total_discount,
            COALESCE(SUM(taxable_amount), 0.00) AS total_taxable,
            COALESCE(SUM(gst_amount), 0.00) AS total_gst,
            COALESCE(SUM(total_amount), 0.00) AS total_revenue
     FROM print_orders
     WHERE payment_status = 'paid'
       AND ((paid_at >= ? AND paid_at < ?) OR (paid_at IS NULL AND created_at >= ? AND created_at < ?))`,
    [fromTs, toExclusiveTs, fromTs, toExclusiveTs]
  );

  const summaryPromises = includeSummary
    ? [
        db.query(
          `SELECT DATE(COALESCE(paid_at, created_at)) AS sale_date,
                  COUNT(*) AS orders_count,
                  COALESCE(SUM(printable_pages), 0) AS pages_printed,
                  COALESCE(SUM(physical_sheets), 0) AS sheets_used,
                  COALESCE(SUM(taxable_amount), 0.00) AS taxable_total,
                  COALESCE(SUM(gst_amount), 0.00) AS gst_total,
                  COALESCE(SUM(total_amount), 0.00) AS revenue_total
           FROM print_orders
           WHERE payment_status = 'paid'
             AND ((paid_at >= ? AND paid_at < ?) OR (paid_at IS NULL AND created_at >= ? AND created_at < ?))
           GROUP BY DATE(COALESCE(paid_at, created_at))
           ORDER BY sale_date DESC`,
          [fromTs, toExclusiveTs, fromTs, toExclusiveTs]
        ),
        db.query(
          `SELECT DATE_FORMAT(COALESCE(paid_at, created_at), '%Y-%m') AS sale_month,
                  COUNT(*) AS orders_count,
                  COALESCE(SUM(printable_pages), 0) AS pages_printed,
                  COALESCE(SUM(physical_sheets), 0) AS sheets_used,
                  COALESCE(SUM(taxable_amount), 0.00) AS taxable_total,
                  COALESCE(SUM(gst_amount), 0.00) AS gst_total,
                  COALESCE(SUM(total_amount), 0.00) AS revenue_total
           FROM print_orders
           WHERE payment_status = 'paid'
             AND ((paid_at >= ? AND paid_at < ?) OR (paid_at IS NULL AND created_at >= ? AND created_at < ?))
           GROUP BY DATE_FORMAT(COALESCE(paid_at, created_at), '%Y-%m')
           ORDER BY sale_month DESC`,
          [fromTs, toExclusiveTs, fromTs, toExclusiveTs]
        ),
        db.query(
          `SELECT COALESCE(p.display_name, 'Unassigned') AS printer_name,
                  COALESCE(p.printer_type, o.color_mode) AS printer_type,
                  COUNT(o.id) AS orders_count,
                  COALESCE(SUM(o.printable_pages), 0) AS pages_printed,
                  COALESCE(SUM(o.physical_sheets), 0) AS sheets_used,
                  COALESCE(SUM(o.total_amount), 0.00) AS revenue_total
           FROM print_orders o
           LEFT JOIN printers p ON p.id = o.assigned_printer_id
           WHERE o.payment_status = 'paid'
             AND ((o.paid_at >= ? AND o.paid_at < ?) OR (o.paid_at IS NULL AND o.created_at >= ? AND o.created_at < ?))
           GROUP BY p.id, COALESCE(p.display_name, 'Unassigned'), COALESCE(p.printer_type, o.color_mode)
           ORDER BY revenue_total DESC`,
          [fromTs, toExclusiveTs, fromTs, toExclusiveTs]
        ),
        db.query(
          `SELECT color_mode,
                  COUNT(*) AS orders_count,
                  COALESCE(SUM(printable_pages), 0) AS pages_printed,
                  COALESCE(SUM(physical_sheets), 0) AS sheets_used,
                  COALESCE(SUM(total_amount), 0.00) AS revenue_total
           FROM print_orders
           WHERE payment_status = 'paid'
             AND ((paid_at >= ? AND paid_at < ?) OR (paid_at IS NULL AND created_at >= ? AND created_at < ?))
           GROUP BY color_mode`,
          [fromTs, toExclusiveTs, fromTs, toExclusiveTs]
        ),
        db.query(
          `SELECT COALESCE(pay.method, 'razorpay') AS payment_method,
                  COUNT(o.id) AS orders_count,
                  COALESCE(SUM(o.printable_pages), 0) AS pages_printed,
                  COALESCE(SUM(o.physical_sheets), 0) AS sheets_used,
                  COALESCE(SUM(o.total_amount), 0.00) AS revenue_total
           FROM print_orders o
           LEFT JOIN (
             SELECT p1.order_id, p1.method
             FROM print_payments p1
             INNER JOIN (
               SELECT order_id, MAX(id) AS max_id
               FROM print_payments
               WHERE status = 'captured'
               GROUP BY order_id
             ) pm ON pm.max_id = p1.id
           ) pay ON pay.order_id = o.id
           WHERE o.payment_status = 'paid'
             AND ((o.paid_at >= ? AND o.paid_at < ?) OR (o.paid_at IS NULL AND o.created_at >= ? AND o.created_at < ?))
           GROUP BY COALESCE(pay.method, 'razorpay')
           ORDER BY revenue_total DESC`,
          [fromTs, toExclusiveTs, fromTs, toExclusiveTs]
        ),
      ]
    : [Promise.resolve([]), Promise.resolve([]), Promise.resolve([]), Promise.resolve([]), Promise.resolve([])];

  const detailsPromise = includeDetails
    ? db.query(
        `SELECT o.id,
                o.order_number,
                o.order_uuid,
                o.paid_at,
                o.created_at,
                o.order_status,
                o.payment_status,
                c.name AS customer_name,
                c.phone AS customer_phone,
                COALESCE(p.display_name, 'Unassigned') AS printer_name,
                COALESCE(p.printer_type, o.color_mode) AS printer_type,
                o.color_mode,
                o.paper_size,
                o.sides,
                o.copies,
                o.page_range_spec,
                o.total_pdf_pages,
                o.selected_page_count,
                o.printable_pages,
                o.physical_sheets,
                o.pricing_unit,
                o.unit_price,
                o.subtotal_amount,
                o.discount_amount,
                o.min_order_adjustment,
                o.taxable_amount,
                o.gst_rate,
                o.gst_amount,
                o.total_amount,
                pb.barcode_code AS source_barcode_code,
                (SELECT i.original_filename
                 FROM print_order_items i
                 WHERE i.order_id = o.id
                 ORDER BY i.id ASC
                 LIMIT 1) AS original_filename,
                pay.method AS payment_method,
                pay.razorpay_payment_id AS payment_ref,
                pay.razorpay_order_id AS gateway_order_id,
                pay.verification_source
         FROM print_orders o
         JOIN customers c ON c.id = o.customer_id
         LEFT JOIN printers p ON p.id = o.assigned_printer_id
         LEFT JOIN print_barcodes pb ON pb.id = o.source_barcode_id
         LEFT JOIN (
           SELECT p1.order_id, p1.method, p1.razorpay_payment_id, p1.razorpay_order_id, p1.verification_source
           FROM print_payments p1
           INNER JOIN (
             SELECT order_id, MAX(id) AS max_id
             FROM print_payments
             WHERE status = 'captured'
             GROUP BY order_id
           ) pm ON pm.max_id = p1.id
         ) pay ON pay.order_id = o.id
         WHERE o.payment_status = 'paid'
           AND ((o.paid_at >= ? AND o.paid_at < ?) OR (o.paid_at IS NULL AND o.created_at >= ? AND o.created_at < ?))
         ORDER BY COALESCE(o.paid_at, o.created_at) DESC, o.id DESC
         LIMIT 5000`,
        [fromTs, toExclusiveTs, fromTs, toExclusiveTs]
      )
    : Promise.resolve([]);

  const [
    shopMeta,
    totals,
    dailySales,
    monthlySales,
    printerWise,
    colorVsBw,
    paymentMethodWise,
    detailedOrders,
  ] = await Promise.all([
    getShopMeta(),
    totalsPromise,
    ...summaryPromises,
    detailsPromise,
  ]);

  const rawSummary = totals[0] || {};
  const summary = {
    orders_count: Number(rawSummary.orders_count || 0),
    total_pages: Number(rawSummary.total_pages || 0),
    total_sheets: Number(rawSummary.total_sheets || 0),
    total_subtotal: toMoneyStr(rawSummary.total_subtotal),
    total_discount: toMoneyStr(rawSummary.total_discount),
    total_taxable: toMoneyStr(rawSummary.total_taxable),
    total_gst: toMoneyStr(rawSummary.total_gst),
    total_revenue: toMoneyStr(rawSummary.total_revenue),
  };

  return {
    reportType,
    shopMeta,
    range: { fromDate: from, toDate: to },
    summary,
    dailySales: dailySales || [],
    monthlySales: monthlySales || [],
    printerWise: printerWise || [],
    colorVsBw: colorVsBw || [],
    paymentMethodWise: (paymentMethodWise || []).map((r) => ({
      ...r,
      method_label: formatPaymentMethodLabel(r.payment_method),
    })),
    detailedOrders: (detailedOrders || []).map((o) => ({
      ...o,
      payment_method_label: formatPaymentMethodLabel(o.payment_method),
    })),
  };
}

// ============================================================================
// EXCEL (.xlsx) GENERATION
// ============================================================================

function styleExcelHeaderRow(row) {
  row.height = 22;
  row.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 10 };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
    cell.alignment = { vertical: 'middle', horizontal: cell.alignment?.horizontal || 'left' };
    cell.border = {
      top: { style: 'thin', color: { argb: 'FF0F172A' } },
      bottom: { style: 'thin', color: { argb: 'FF0F172A' } },
    };
  });
}

function styleExcelTotalRow(row) {
  row.height = 21;
  row.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FF0F172A' }, size: 10 };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } };
    cell.border = {
      top: { style: 'thin', color: { argb: 'FF94A3B8' } },
      bottom: { style: 'double', color: { argb: 'FF0F172A' } },
    };
  });
}

function addWorksheetBanner(sheet, title, subtitle, colCount) {
  const endCol = sheet.getColumn(Math.max(1, colCount)).letter;
  sheet.mergeCells(`A1:${endCol}1`);
  const titleCell = sheet.getCell('A1');
  titleCell.value = title;
  titleCell.font = { bold: true, size: 14, color: { argb: 'FF0F172A' } };
  titleCell.alignment = { vertical: 'middle' };
  sheet.getRow(1).height = 24;

  sheet.mergeCells(`A2:${endCol}2`);
  const subCell = sheet.getCell('A2');
  subCell.value = subtitle;
  subCell.font = { size: 10, color: { argb: 'FF475569' } };
  subCell.alignment = { vertical: 'middle' };
  sheet.getRow(2).height = 18;
}

function buildTableWorksheet(workbook, { name, title, subtitle, columns, rows, totalRow }) {
  const sheet = workbook.addWorksheet(name);
  sheet.columns = columns.map((c) => ({ key: c.key, width: c.width || 16 }));
  addWorksheetBanner(sheet, title, subtitle, columns.length);

  const headerRowIdx = 4;
  const headerRow = sheet.getRow(headerRowIdx);
  columns.forEach((c, idx) => {
    const cell = headerRow.getCell(idx + 1);
    cell.value = c.header;
    cell.alignment = { vertical: 'middle', horizontal: c.align || 'left' };
  });
  styleExcelHeaderRow(headerRow);

  rows.forEach((r, rIdx) => {
    const row = sheet.addRow(r);
    columns.forEach((c, idx) => {
      const cell = row.getCell(idx + 1);
      if (c.numFmt) cell.numFmt = c.numFmt;
      if (c.align) cell.alignment = { vertical: 'middle', horizontal: c.align };
      if (rIdx % 2 === 1) {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
      }
    });
  });

  if (totalRow) {
    const tRow = sheet.addRow(totalRow);
    columns.forEach((c, idx) => {
      const cell = tRow.getCell(idx + 1);
      if (c.numFmt) cell.numFmt = c.numFmt;
      if (c.align) cell.alignment = { vertical: 'middle', horizontal: c.align };
    });
    styleExcelTotalRow(tRow);
  }

  sheet.views = [{ state: 'frozen', ySplit: headerRowIdx }];
  sheet.autoFilter = {
    from: { row: headerRowIdx, column: 1 },
    to: { row: headerRowIdx, column: columns.length },
  };
  return sheet;
}

async function generateSummaryExcelBuffer(reportData) {
  const workbook = new ExcelJS.Workbook();
  const shopName = reportData.shopMeta?.shopName || 'RMSoftSpeed';
  workbook.creator = shopName;
  workbook.created = new Date();

  const periodText = `Period: ${fmtDateOnly(reportData.range.fromDate)} to ${fmtDateOnly(reportData.range.toDate)} | Generated: ${fmtDateTimeIso(new Date())}`;
  const s = reportData.summary || {};

  // 1. Overview Sheet
  const ovSheet = workbook.addWorksheet('Summary Overview');
  ovSheet.columns = [
    { width: 30 },
    { width: 22 },
    { width: 16 },
    { width: 16 },
    { width: 18 },
  ];
  addWorksheetBanner(ovSheet, `${shopName} — Sales Summary Report`, periodText, 5);

  const kpiHeader = ovSheet.getRow(4);
  kpiHeader.getCell(1).value = 'Key Metric';
  kpiHeader.getCell(2).value = 'Value';
  kpiHeader.getCell(2).alignment = { horizontal: 'right' };
  styleExcelHeaderRow(ovSheet.getRow(4));
  // Only style cols 1-2 for KPI block
  for (let c = 3; c <= 5; c++) {
    kpiHeader.getCell(c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFFFF' } };
    kpiHeader.getCell(c).border = {};
  }

  const kpiRows = [
    ['Total Paid Orders', Number(s.orders_count || 0), '#,##0'],
    ['Total Printable Pages', Number(s.total_pages || 0), '#,##0'],
    ['Total Physical Sheets', Number(s.total_sheets || 0), '#,##0'],
    ['Subtotal (INR)', toNum(s.total_subtotal), '#,##0.00'],
    ['Discount (INR)', toNum(s.total_discount), '#,##0.00'],
    ['Taxable Value (INR)', toNum(s.total_taxable), '#,##0.00'],
    ['GST Total (INR)', toNum(s.total_gst), '#,##0.00'],
    ['Grand Total Revenue (INR)', toNum(s.total_revenue), '#,##0.00'],
  ];
  kpiRows.forEach(([label, val, fmt], idx) => {
    const r = ovSheet.getRow(5 + idx);
    r.getCell(1).value = label;
    r.getCell(2).value = val;
    r.getCell(2).numFmt = fmt;
    r.getCell(2).alignment = { horizontal: 'right' };
    if (idx === kpiRows.length - 1) {
      r.getCell(1).font = { bold: true };
      r.getCell(2).font = { bold: true };
      r.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } };
      r.getCell(2).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } };
    }
  });

  // Payment Method Breakdown below KPIs
  const pmStartRow = 15;
  ovSheet.getCell(`A${pmStartRow - 1}`).value = 'Payment Method Breakdown';
  ovSheet.getCell(`A${pmStartRow - 1}`).font = { bold: true, size: 12, color: { argb: 'FF0F172A' } };
  const pmHeader = ovSheet.getRow(pmStartRow);
  ['Payment Method', 'Orders', 'Pages', 'Sheets', 'Revenue (INR)'].forEach((h, i) => {
    const cell = pmHeader.getCell(i + 1);
    cell.value = h;
    cell.alignment = { horizontal: i === 0 ? 'left' : 'right' };
  });
  styleExcelHeaderRow(pmHeader);

  const pmRows = reportData.paymentMethodWise || [];
  let pmIdx = pmStartRow + 1;
  for (const r of pmRows) {
    const row = ovSheet.getRow(pmIdx++);
    row.getCell(1).value = r.method_label || formatPaymentMethodLabel(r.payment_method);
    row.getCell(2).value = Number(r.orders_count || 0);
    row.getCell(2).numFmt = '#,##0';
    row.getCell(2).alignment = { horizontal: 'right' };
    row.getCell(3).value = Number(r.pages_printed || 0);
    row.getCell(3).numFmt = '#,##0';
    row.getCell(3).alignment = { horizontal: 'right' };
    row.getCell(4).value = Number(r.sheets_used || 0);
    row.getCell(4).numFmt = '#,##0';
    row.getCell(4).alignment = { horizontal: 'right' };
    row.getCell(5).value = toNum(r.revenue_total);
    row.getCell(5).numFmt = '#,##0.00';
    row.getCell(5).alignment = { horizontal: 'right' };
  }

  // 2. Daily Sales Sheet
  const dailyRows = (reportData.dailySales || []).map((r) => ({
    sale_date: fmtDateOnly(r.sale_date),
    orders_count: Number(r.orders_count || 0),
    pages_printed: Number(r.pages_printed || 0),
    sheets_used: Number(r.sheets_used || 0),
    taxable_total: toNum(r.taxable_total),
    gst_total: toNum(r.gst_total),
    revenue_total: toNum(r.revenue_total),
  }));
  buildTableWorksheet(workbook, {
    name: 'Daily Sales',
    title: `${shopName} — Daily Sales Summary`,
    subtitle: periodText,
    columns: [
      { header: 'Date', key: 'sale_date', width: 16 },
      { header: 'Orders', key: 'orders_count', width: 12, align: 'right', numFmt: '#,##0' },
      { header: 'Pages Printed', key: 'pages_printed', width: 15, align: 'right', numFmt: '#,##0' },
      { header: 'Sheets Used', key: 'sheets_used', width: 15, align: 'right', numFmt: '#,##0' },
      { header: 'Taxable (INR)', key: 'taxable_total', width: 16, align: 'right', numFmt: '#,##0.00' },
      { header: 'GST (INR)', key: 'gst_total', width: 14, align: 'right', numFmt: '#,##0.00' },
      { header: 'Revenue (INR)', key: 'revenue_total', width: 16, align: 'right', numFmt: '#,##0.00' },
    ],
    rows: dailyRows,
    totalRow: {
      sale_date: 'TOTAL',
      orders_count: dailyRows.reduce((a, r) => a + r.orders_count, 0),
      pages_printed: dailyRows.reduce((a, r) => a + r.pages_printed, 0),
      sheets_used: dailyRows.reduce((a, r) => a + r.sheets_used, 0),
      taxable_total: dailyRows.reduce((a, r) => a + r.taxable_total, 0),
      gst_total: dailyRows.reduce((a, r) => a + r.gst_total, 0),
      revenue_total: dailyRows.reduce((a, r) => a + r.revenue_total, 0),
    },
  });

  // 3. Monthly Sales Sheet
  const monthlyRows = (reportData.monthlySales || []).map((r) => ({
    sale_month: fmtMonthOnly(r.sale_month),
    orders_count: Number(r.orders_count || 0),
    pages_printed: Number(r.pages_printed || 0),
    sheets_used: Number(r.sheets_used || 0),
    taxable_total: toNum(r.taxable_total),
    gst_total: toNum(r.gst_total),
    revenue_total: toNum(r.revenue_total),
  }));
  buildTableWorksheet(workbook, {
    name: 'Monthly Sales',
    title: `${shopName} — Monthly Sales Summary`,
    subtitle: periodText,
    columns: [
      { header: 'Month', key: 'sale_month', width: 16 },
      { header: 'Orders', key: 'orders_count', width: 12, align: 'right', numFmt: '#,##0' },
      { header: 'Pages Printed', key: 'pages_printed', width: 15, align: 'right', numFmt: '#,##0' },
      { header: 'Sheets Used', key: 'sheets_used', width: 15, align: 'right', numFmt: '#,##0' },
      { header: 'Taxable (INR)', key: 'taxable_total', width: 16, align: 'right', numFmt: '#,##0.00' },
      { header: 'GST (INR)', key: 'gst_total', width: 14, align: 'right', numFmt: '#,##0.00' },
      { header: 'Revenue (INR)', key: 'revenue_total', width: 16, align: 'right', numFmt: '#,##0.00' },
    ],
    rows: monthlyRows,
    totalRow: {
      sale_month: 'TOTAL',
      orders_count: monthlyRows.reduce((a, r) => a + r.orders_count, 0),
      pages_printed: monthlyRows.reduce((a, r) => a + r.pages_printed, 0),
      sheets_used: monthlyRows.reduce((a, r) => a + r.sheets_used, 0),
      taxable_total: monthlyRows.reduce((a, r) => a + r.taxable_total, 0),
      gst_total: monthlyRows.reduce((a, r) => a + r.gst_total, 0),
      revenue_total: monthlyRows.reduce((a, r) => a + r.revenue_total, 0),
    },
  });

  // 4. Printer Wise Sheet
  const printerRows = (reportData.printerWise || []).map((r) => ({
    printer_name: r.printer_name || 'Unassigned',
    printer_type: String(r.printer_type || '').toUpperCase(),
    orders_count: Number(r.orders_count || 0),
    pages_printed: Number(r.pages_printed || 0),
    sheets_used: Number(r.sheets_used || 0),
    revenue_total: toNum(r.revenue_total),
  }));
  buildTableWorksheet(workbook, {
    name: 'Printer Wise',
    title: `${shopName} — Printer-Wise Summary`,
    subtitle: periodText,
    columns: [
      { header: 'Printer', key: 'printer_name', width: 28 },
      { header: 'Type', key: 'printer_type', width: 12 },
      { header: 'Orders', key: 'orders_count', width: 12, align: 'right', numFmt: '#,##0' },
      { header: 'Pages', key: 'pages_printed', width: 14, align: 'right', numFmt: '#,##0' },
      { header: 'Sheets', key: 'sheets_used', width: 14, align: 'right', numFmt: '#,##0' },
      { header: 'Revenue (INR)', key: 'revenue_total', width: 16, align: 'right', numFmt: '#,##0.00' },
    ],
    rows: printerRows,
    totalRow: {
      printer_name: 'TOTAL',
      printer_type: '',
      orders_count: printerRows.reduce((a, r) => a + r.orders_count, 0),
      pages_printed: printerRows.reduce((a, r) => a + r.pages_printed, 0),
      sheets_used: printerRows.reduce((a, r) => a + r.sheets_used, 0),
      revenue_total: printerRows.reduce((a, r) => a + r.revenue_total, 0),
    },
  });

  // 5. Color vs BW Sheet
  const modeRows = (reportData.colorVsBw || []).map((r) => ({
    color_mode: String(r.color_mode || '').toUpperCase(),
    orders_count: Number(r.orders_count || 0),
    pages_printed: Number(r.pages_printed || 0),
    sheets_used: Number(r.sheets_used || 0),
    revenue_total: toNum(r.revenue_total),
  }));
  buildTableWorksheet(workbook, {
    name: 'Color vs BW',
    title: `${shopName} — Color vs B&W Summary`,
    subtitle: periodText,
    columns: [
      { header: 'Mode', key: 'color_mode', width: 14 },
      { header: 'Orders', key: 'orders_count', width: 12, align: 'right', numFmt: '#,##0' },
      { header: 'Pages', key: 'pages_printed', width: 14, align: 'right', numFmt: '#,##0' },
      { header: 'Sheets', key: 'sheets_used', width: 14, align: 'right', numFmt: '#,##0' },
      { header: 'Revenue (INR)', key: 'revenue_total', width: 16, align: 'right', numFmt: '#,##0.00' },
    ],
    rows: modeRows,
    totalRow: {
      color_mode: 'TOTAL',
      orders_count: modeRows.reduce((a, r) => a + r.orders_count, 0),
      pages_printed: modeRows.reduce((a, r) => a + r.pages_printed, 0),
      sheets_used: modeRows.reduce((a, r) => a + r.sheets_used, 0),
      revenue_total: modeRows.reduce((a, r) => a + r.revenue_total, 0),
    },
  });

  return workbook.xlsx.writeBuffer();
}

function sanitizeExcelCell(val) {
  if (typeof val !== 'string') return val;
  // Prevent CWE-1236 spreadsheet formula injection
  return /^[=+\-@\t\r]/.test(val) ? `'${val}` : val;
}

async function generateDetailsExcelBuffer(reportData) {
  const workbook = new ExcelJS.Workbook();
  const shopName = reportData.shopMeta?.shopName || 'RMSoftSpeed';
  workbook.creator = shopName;
  workbook.created = new Date();

  const orders = reportData.detailedOrders || [];
  const s = reportData.summary || {};
  const subtitle = `Period: ${fmtDateOnly(reportData.range.fromDate)} to ${fmtDateOnly(reportData.range.toDate)} | Orders: ${orders.length} | Total Revenue: INR ${s.total_revenue || '0.00'} | Generated: ${fmtDateTimeIso(new Date())}`;

  const detailRows = orders.map((o, idx) => ({
    sno: idx + 1,
    paid_at: fmtDateTimeIso(o.paid_at || o.created_at),
    order_number: sanitizeExcelCell(o.order_number || o.order_uuid),
    order_status: sanitizeExcelCell(String(o.order_status || '').toUpperCase()),
    customer_name: sanitizeExcelCell(o.customer_name || 'Walk-in'),
    customer_phone: sanitizeExcelCell(o.customer_phone || '-'),
    original_filename: sanitizeExcelCell(o.original_filename || '-'),
    printer_name: sanitizeExcelCell(o.printer_name || 'Unassigned'),
    color_mode: sanitizeExcelCell(String(o.color_mode || '').toUpperCase()),
    paper_size: sanitizeExcelCell(o.paper_size || 'A4'),
    sides: sanitizeExcelCell(o.sides || 'single'),
    copies: Number(o.copies || 1),
    page_range_spec: sanitizeExcelCell(o.page_range_spec || 'all'),
    printable_pages: Number(o.printable_pages || 0),
    physical_sheets: Number(o.physical_sheets || 0),
    unit_price: toNum(o.unit_price),
    subtotal_amount: toNum(o.subtotal_amount),
    discount_amount: toNum(o.discount_amount),
    taxable_amount: toNum(o.taxable_amount),
    gst_amount: toNum(o.gst_amount),
    total_amount: toNum(o.total_amount),
    payment_method: sanitizeExcelCell(o.payment_method_label || formatPaymentMethodLabel(o.payment_method)),
    payment_ref: sanitizeExcelCell(o.payment_ref || o.gateway_order_id || '-'),
    source_barcode_code: sanitizeExcelCell(o.source_barcode_code || '-'),
  }));

  buildTableWorksheet(workbook, {
    name: 'Order Details',
    title: `${shopName} — Detailed Sales & Order Report`,
    subtitle,
    columns: [
      { header: '#', key: 'sno', width: 7, align: 'center', numFmt: '#,##0' },
      { header: 'Paid Date & Time', key: 'paid_at', width: 22 },
      { header: 'Order Number', key: 'order_number', width: 18 },
      { header: 'Order Status', key: 'order_status', width: 14 },
      { header: 'Customer Name', key: 'customer_name', width: 20 },
      { header: 'Customer Phone', key: 'customer_phone', width: 15 },
      { header: 'Document Filename', key: 'original_filename', width: 28 },
      { header: 'Printer', key: 'printer_name', width: 22 },
      { header: 'Mode', key: 'color_mode', width: 9 },
      { header: 'Paper', key: 'paper_size', width: 9 },
      { header: 'Sides', key: 'sides', width: 10 },
      { header: 'Copies', key: 'copies', width: 9, align: 'right', numFmt: '#,##0' },
      { header: 'Page Range', key: 'page_range_spec', width: 13 },
      { header: 'Pages', key: 'printable_pages', width: 10, align: 'right', numFmt: '#,##0' },
      { header: 'Sheets', key: 'physical_sheets', width: 10, align: 'right', numFmt: '#,##0' },
      { header: 'Rate (INR)', key: 'unit_price', width: 12, align: 'right', numFmt: '#,##0.00' },
      { header: 'Subtotal (INR)', key: 'subtotal_amount', width: 14, align: 'right', numFmt: '#,##0.00' },
      { header: 'Discount (INR)', key: 'discount_amount', width: 14, align: 'right', numFmt: '#,##0.00' },
      { header: 'Taxable (INR)', key: 'taxable_amount', width: 14, align: 'right', numFmt: '#,##0.00' },
      { header: 'GST (INR)', key: 'gst_amount', width: 12, align: 'right', numFmt: '#,##0.00' },
      { header: 'Total (INR)', key: 'total_amount', width: 15, align: 'right', numFmt: '#,##0.00' },
      { header: 'Payment Method', key: 'payment_method', width: 18 },
      { header: 'Payment Ref / ID', key: 'payment_ref', width: 24 },
      { header: 'Source Barcode', key: 'source_barcode_code', width: 16 },
    ],
    rows: detailRows,
    totalRow: {
      sno: '',
      paid_at: 'GRAND TOTAL',
      order_number: `${detailRows.length} Orders`,
      order_status: '',
      customer_name: '',
      customer_phone: '',
      original_filename: '',
      printer_name: '',
      color_mode: '',
      paper_size: '',
      sides: '',
      copies: '',
      page_range_spec: '',
      printable_pages: detailRows.reduce((a, r) => a + r.printable_pages, 0),
      physical_sheets: detailRows.reduce((a, r) => a + r.physical_sheets, 0),
      unit_price: '',
      subtotal_amount: detailRows.reduce((a, r) => a + r.subtotal_amount, 0),
      discount_amount: detailRows.reduce((a, r) => a + r.discount_amount, 0),
      taxable_amount: detailRows.reduce((a, r) => a + r.taxable_amount, 0),
      gst_amount: detailRows.reduce((a, r) => a + r.gst_amount, 0),
      total_amount: detailRows.reduce((a, r) => a + r.total_amount, 0),
      payment_method: '',
      payment_ref: '',
      source_barcode_code: '',
    },
  });

  return workbook.xlsx.writeBuffer();
}

async function generateExcelReportBuffer(reportData, { type = 'summary' } = {}) {
  const reportType = normalizeReportType(type, 'summary');
  if (reportType === 'details') {
    return generateDetailsExcelBuffer(reportData);
  }
  return generateSummaryExcelBuffer(reportData);
}

// ============================================================================
// PDF (.pdf) GENERATION
// ============================================================================

function drawPdfHeader(doc, { shopMeta, reportTitle, fromDate, toDate }) {
  const startX = doc.page.margins.left;
  const usableW = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const shopName = shopMeta?.shopName || 'RMSoftSpeed';

  doc.font('Helvetica-Bold').fontSize(16).fillColor('#0f172a').text(`${shopName} — ${reportTitle}`, startX, doc.y);
  const metaParts = [
    shopMeta?.shopAddress,
    shopMeta?.shopGstin ? `GSTIN: ${shopMeta.shopGstin}` : '',
  ].filter(Boolean);
  if (metaParts.length > 0) {
    doc.font('Helvetica').fontSize(8.5).fillColor('#475569').text(metaParts.join(' | '));
  }
  doc.font('Helvetica').fontSize(9).fillColor('#475569').text(
    `Period: ${fmtDateOnly(fromDate)} to ${fmtDateOnly(toDate)}   |   Generated: ${fmtDateTimeIso(new Date())}`
  );
  doc.moveDown(0.35);
  doc.moveTo(startX, doc.y).lineTo(startX + usableW, doc.y).strokeColor('#cbd5e1').lineWidth(1).stroke();
  doc.moveDown(0.6);
}

function drawPdfTable(doc, { sectionTitle, columns, rows, totalRow, emptyText = 'No records in selected date range.' }) {
  const startX = doc.page.margins.left;
  const usableW = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const pageBottom = doc.page.height - doc.page.margins.bottom - 24;
  const headerH = 20;

  const renderColumnHeaders = () => {
    const y = doc.y;
    doc.save();
    doc.rect(startX, y, usableW, headerH).fill('#0f172a');
    doc.restore();
    doc.font('Helvetica-Bold').fontSize(8).fillColor('#ffffff');
    let x = startX;
    for (const col of columns) {
      doc.text(col.label, x + 4, y + 6, {
        width: col.width - 8,
        align: col.align || 'left',
        lineBreak: false,
        ellipsis: true,
      });
      x += col.width;
    }
    doc.y = y + headerH;
  };

  if (doc.y + 50 > pageBottom) {
    doc.addPage();
  }

  if (sectionTitle) {
    doc.font('Helvetica-Bold').fontSize(11).fillColor('#0f172a').text(sectionTitle, startX, doc.y);
    doc.moveDown(0.25);
  }

  if (!rows || rows.length === 0) {
    doc.font('Helvetica').fontSize(9).fillColor('#64748b').text(emptyText, startX, doc.y);
    doc.moveDown(0.7);
    return;
  }

  renderColumnHeaders();

  for (let rIdx = 0; rIdx < rows.length; rIdx += 1) {
    const row = rows[rIdx];
    doc.font('Helvetica').fontSize(8);
    let maxTextH = 11;
    for (const col of columns) {
      const val = String(row[col.key] ?? '');
      const h = doc.heightOfString(val, { width: Math.max(10, col.width - 8) });
      if (h > maxTextH) maxTextH = h;
    }
    const rowH = Math.max(18, maxTextH + 7);

    if (doc.y + rowH > pageBottom) {
      doc.addPage();
      if (sectionTitle) {
        doc.font('Helvetica-Bold').fontSize(10).fillColor('#0f172a').text(`${sectionTitle} (cont.)`, startX, doc.y);
        doc.moveDown(0.2);
      }
      renderColumnHeaders();
    }

    const y = doc.y;
    if (rIdx % 2 === 1) {
      doc.save();
      doc.rect(startX, y, usableW, rowH).fill('#f8fafc');
      doc.restore();
    }

    doc.font('Helvetica').fontSize(8).fillColor('#1e293b');
    let x = startX;
    for (const col of columns) {
      const val = String(row[col.key] ?? '');
      doc.text(val, x + 4, y + 4, {
        width: Math.max(10, col.width - 8),
        align: col.align || 'left',
      });
      x += col.width;
    }

    doc.moveTo(startX, y + rowH).lineTo(startX + usableW, y + rowH).strokeColor('#e2e8f0').lineWidth(0.5).stroke();
    doc.y = y + rowH;
  }

  if (totalRow) {
    const tH = 20;
    if (doc.y + tH > pageBottom) {
      doc.addPage();
      renderColumnHeaders();
    }
    const y = doc.y;
    doc.save();
    doc.rect(startX, y, usableW, tH).fill('#e2e8f0');
    doc.restore();
    doc.font('Helvetica-Bold').fontSize(8.2).fillColor('#0f172a');
    let x = startX;
    for (const col of columns) {
      const val = String(totalRow[col.key] ?? '');
      doc.text(val, x + 4, y + 6, {
        width: Math.max(10, col.width - 8),
        align: col.align || 'left',
        lineBreak: false,
      });
      x += col.width;
    }
    doc.moveTo(startX, y + tH).lineTo(startX + usableW, y + tH).strokeColor('#94a3b8').lineWidth(1).stroke();
    doc.y = y + tH;
  }

  doc.moveDown(0.8);
}

function stampPdfPageFooters(doc, footerLabel) {
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i += 1) {
    doc.switchToPage(i);
    const prevBottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    const y = doc.page.height - 20;
    const x = doc.page.margins.left;
    const w = doc.page.width - doc.page.margins.left - doc.page.margins.right;
    doc.font('Helvetica').fontSize(7.5).fillColor('#64748b');
    doc.text(footerLabel, x, y, { width: w * 0.7, align: 'left', lineBreak: false });
    doc.text(`Page ${i + 1} of ${range.count}`, x + w * 0.7, y, { width: w * 0.3, align: 'right', lineBreak: false });
    doc.page.margins.bottom = prevBottom;
  }
}

function generateSummaryPdfBuffer(reportData) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 36, bufferPages: true });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    drawPdfHeader(doc, {
      shopMeta: reportData.shopMeta,
      reportTitle: 'SALES SUMMARY REPORT',
      fromDate: reportData.range.fromDate,
      toDate: reportData.range.toDate,
    });

    const s = reportData.summary || {};
    const startX = doc.page.margins.left;
    const usableW = doc.page.width - doc.page.margins.left - doc.page.margins.right;

    // KPI Summary Box
    const boxY = doc.y;
    const boxH = 54;
    doc.save();
    doc.roundedRect(startX, boxY, usableW, boxH, 6).fillAndStroke('#f8fafc', '#cbd5e1');
    doc.restore();

    const kpis = [
      ['Paid Orders', String(s.orders_count || 0)],
      ['Pages Printed', String(s.total_pages || 0)],
      ['Sheets Used', String(s.total_sheets || 0)],
      ['Taxable (INR)', toMoneyStr(s.total_taxable)],
      ['GST (INR)', toMoneyStr(s.total_gst)],
      ['Total Revenue (INR)', toMoneyStr(s.total_revenue)],
    ];
    const colW = usableW / kpis.length;
    kpis.forEach(([lbl, val], idx) => {
      const kx = startX + idx * colW;
      doc.font('Helvetica').fontSize(7.5).fillColor('#64748b').text(lbl, kx + 6, boxY + 10, { width: colW - 12, lineBreak: false });
      doc.font('Helvetica-Bold').fontSize(11).fillColor('#0f172a').text(val, kx + 6, boxY + 25, { width: colW - 12, lineBreak: false });
    });
    doc.y = boxY + boxH + 14;

    // 1. Payment Method Breakdown (523 pt usable)
    const pmRows = (reportData.paymentMethodWise || []).map((r) => ({
      method: r.method_label || formatPaymentMethodLabel(r.payment_method),
      orders: String(r.orders_count || 0),
      pages: String(r.pages_printed || 0),
      sheets: String(r.sheets_used || 0),
      revenue: toMoneyStr(r.revenue_total),
    }));
    drawPdfTable(doc, {
      sectionTitle: 'Payment Method Breakdown',
      columns: [
        { key: 'method', label: 'Payment Method', width: 203 },
        { key: 'orders', label: 'Orders', width: 70, align: 'right' },
        { key: 'pages', label: 'Pages', width: 75, align: 'right' },
        { key: 'sheets', label: 'Sheets', width: 75, align: 'right' },
        { key: 'revenue', label: 'Revenue (INR)', width: 100, align: 'right' },
      ],
      rows: pmRows,
    });

    // 2. Color vs B&W Breakdown
    const modeRows = (reportData.colorVsBw || []).map((r) => ({
      mode: String(r.color_mode || '').toUpperCase(),
      orders: String(r.orders_count || 0),
      pages: String(r.pages_printed || 0),
      sheets: String(r.sheets_used || 0),
      revenue: toMoneyStr(r.revenue_total),
    }));
    drawPdfTable(doc, {
      sectionTitle: 'Color vs Black & White Breakdown',
      columns: [
        { key: 'mode', label: 'Color Mode', width: 203 },
        { key: 'orders', label: 'Orders', width: 70, align: 'right' },
        { key: 'pages', label: 'Pages', width: 75, align: 'right' },
        { key: 'sheets', label: 'Sheets', width: 75, align: 'right' },
        { key: 'revenue', label: 'Revenue (INR)', width: 100, align: 'right' },
      ],
      rows: modeRows,
    });

    // 3. Printer-Wise Report
    const prRows = (reportData.printerWise || []).map((r) => ({
      printer: r.printer_name || 'Unassigned',
      type: String(r.printer_type || '').toUpperCase(),
      orders: String(r.orders_count || 0),
      pages: String(r.pages_printed || 0),
      sheets: String(r.sheets_used || 0),
      revenue: toMoneyStr(r.revenue_total),
    }));
    drawPdfTable(doc, {
      sectionTitle: 'Printer-Wise Summary',
      columns: [
        { key: 'printer', label: 'Printer', width: 173 },
        { key: 'type', label: 'Type', width: 55 },
        { key: 'orders', label: 'Orders', width: 65, align: 'right' },
        { key: 'pages', label: 'Pages', width: 65, align: 'right' },
        { key: 'sheets', label: 'Sheets', width: 65, align: 'right' },
        { key: 'revenue', label: 'Revenue (INR)', width: 100, align: 'right' },
      ],
      rows: prRows,
    });

    // 4. Monthly Sales Summary
    const monRows = (reportData.monthlySales || []).map((r) => ({
      month: fmtMonthOnly(r.sale_month),
      orders: String(r.orders_count || 0),
      pages: String(r.pages_printed || 0),
      taxable: toMoneyStr(r.taxable_total),
      gst: toMoneyStr(r.gst_total),
      revenue: toMoneyStr(r.revenue_total),
    }));
    if (monRows.length > 0) {
      drawPdfTable(doc, {
        sectionTitle: 'Monthly Sales Summary',
        columns: [
          { key: 'month', label: 'Month', width: 103 },
          { key: 'orders', label: 'Orders', width: 70, align: 'right' },
          { key: 'pages', label: 'Pages', width: 75, align: 'right' },
          { key: 'taxable', label: 'Taxable (INR)', width: 95, align: 'right' },
          { key: 'gst', label: 'GST (INR)', width: 80, align: 'right' },
          { key: 'revenue', label: 'Revenue (INR)', width: 100, align: 'right' },
        ],
        rows: monRows,
      });
    }

    // 5. Daily Sales Ledger
    const dayRows = (reportData.dailySales || []).map((r) => ({
      date: fmtDateOnly(r.sale_date),
      orders: String(r.orders_count || 0),
      pages: String(r.pages_printed || 0),
      sheets: String(r.sheets_used || 0),
      taxable: toMoneyStr(r.taxable_total),
      gst: toMoneyStr(r.gst_total),
      revenue: toMoneyStr(r.revenue_total),
    }));
    drawPdfTable(doc, {
      sectionTitle: 'Daily Sales Ledger',
      columns: [
        { key: 'date', label: 'Date', width: 93 },
        { key: 'orders', label: 'Orders', width: 60, align: 'right' },
        { key: 'pages', label: 'Pages', width: 65, align: 'right' },
        { key: 'sheets', label: 'Sheets', width: 65, align: 'right' },
        { key: 'taxable', label: 'Taxable (INR)', width: 80, align: 'right' },
        { key: 'gst', label: 'GST (INR)', width: 70, align: 'right' },
        { key: 'revenue', label: 'Total (INR)', width: 90, align: 'right' },
      ],
      rows: dayRows,
      totalRow: {
        date: 'TOTAL',
        orders: String(s.orders_count || 0),
        pages: String(s.total_pages || 0),
        sheets: String(s.total_sheets || 0),
        taxable: toMoneyStr(s.total_taxable),
        gst: toMoneyStr(s.total_gst),
        revenue: toMoneyStr(s.total_revenue),
      },
    });

    stampPdfPageFooters(doc, `${reportData.shopMeta?.shopName || 'RMSoftSpeed'} — Sales Summary Report`);
    doc.end();
  });
}

function generateDetailsPdfBuffer(reportData) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 28, bufferPages: true });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    drawPdfHeader(doc, {
      shopMeta: reportData.shopMeta,
      reportTitle: 'DETAILED SALES & ORDER REPORT',
      fromDate: reportData.range.fromDate,
      toDate: reportData.range.toDate,
    });

    const s = reportData.summary || {};
    const orders = reportData.detailedOrders || [];
    const expPages = orders.reduce((a, o) => a + Number(o.printable_pages || 0), 0);
    const expSheets = orders.reduce((a, o) => a + Number(o.physical_sheets || 0), 0);
    const expTaxable = orders.reduce((a, o) => a + toNum(o.taxable_amount), 0);
    const expGst = orders.reduce((a, o) => a + toNum(o.gst_amount), 0);
    const expRevenue = orders.reduce((a, o) => a + toNum(o.total_amount), 0);
    const isTruncated = Number(s.orders_count || 0) > orders.length;
    const startX = doc.page.margins.left;
    const usableW = doc.page.width - doc.page.margins.left - doc.page.margins.right;

    // Compact summary strip
    const barY = doc.y;
    doc.save();
    doc.roundedRect(startX, barY, usableW, 24, 4).fillAndStroke('#f8fafc', '#cbd5e1');
    doc.restore();
    const orderCountLabel = isTruncated ? `${orders.length} of ${s.orders_count} (capped)` : `${orders.length}`;
    doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#0f172a').text(
      `Orders: ${orderCountLabel}   |   Pages Printed: ${expPages}   |   Sheets Used: ${expSheets}   |   Taxable: INR ${toMoneyStr(expTaxable)}   |   GST: INR ${toMoneyStr(expGst)}   |   Total Revenue: INR ${toMoneyStr(expRevenue)}`,
      startX + 10,
      barY + 7,
      { width: usableW - 20, lineBreak: false }
    );
    doc.y = barY + 32;

    const rows = orders.map((o, idx) => ({
      sno: String(idx + 1),
      paidAt: fmtDateTimeIso(o.paid_at || o.created_at),
      orderNo: o.order_number || String(o.order_uuid || '').slice(0, 10),
      customer: o.customer_phone
        ? `${o.customer_name || 'Walk-in'}\n${o.customer_phone}`
        : (o.customer_name || 'Walk-in'),
      spec: `${o.original_filename || '-'}\n${String(o.color_mode || '').toUpperCase()} | ${o.paper_size || 'A4'} | ${o.sides || 'single'} | ${o.copies || 1}x | pg:${o.page_range_spec || 'all'}`,
      printer: o.printer_name || 'Unassigned',
      pgSh: `${o.printable_pages || 0}p/${o.physical_sheets || 0}s`,
      method: o.payment_method_label || formatPaymentMethodLabel(o.payment_method),
      taxable: toMoneyStr(o.taxable_amount),
      gst: toMoneyStr(o.gst_amount),
      total: toMoneyStr(o.total_amount),
    }));

    // Usable landscape width = 841.89 - 56 = 785.89 -> columns sum to 785 pt
    drawPdfTable(doc, {
      sectionTitle: '',
      columns: [
        { key: 'sno', label: '#', width: 24, align: 'center' },
        { key: 'paidAt', label: 'Paid Date & Time', width: 74 },
        { key: 'orderNo', label: 'Order #', width: 78 },
        { key: 'customer', label: 'Customer', width: 80 },
        { key: 'spec', label: 'Document & Print Spec', width: 165 },
        { key: 'printer', label: 'Printer', width: 82 },
        { key: 'pgSh', label: 'Pg / Sh', width: 44, align: 'right' },
        { key: 'method', label: 'Method', width: 72 },
        { key: 'taxable', label: 'Taxable', width: 54, align: 'right' },
        { key: 'gst', label: 'GST', width: 46, align: 'right' },
        { key: 'total', label: 'Total (INR)', width: 66, align: 'right' },
      ],
      rows,
      totalRow: {
        sno: '',
        paidAt: 'GRAND TOTAL',
        orderNo: `${orders.length} Orders`,
        customer: '',
        spec: '',
        printer: '',
        pgSh: `${expPages}p/${expSheets}s`,
        method: '',
        taxable: toMoneyStr(expTaxable),
        gst: toMoneyStr(expGst),
        total: toMoneyStr(expRevenue),
      },
      emptyText: 'No paid orders found in selected date range.',
    });

    stampPdfPageFooters(doc, `${reportData.shopMeta?.shopName || 'RMSoftSpeed'} — Detailed Sales & Order Report`);
    doc.end();
  });
}

function generatePdfReportBuffer(reportData, { type = 'summary' } = {}) {
  const reportType = normalizeReportType(type, 'summary');
  if (reportType === 'details') {
    return generateDetailsPdfBuffer(reportData);
  }
  return generateSummaryPdfBuffer(reportData);
}

module.exports = {
  getSalesReport,
  generateExcelReportBuffer,
  generatePdfReportBuffer,
  normalizeDateInput,
  normalizeReportType,
  formatPaymentMethodLabel,
};
