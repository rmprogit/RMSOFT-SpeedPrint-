const ExcelJS = require('exceljs');
const PDFDocument = require('pdfkit');
const db = require('../config/database');

async function getSalesReport({ fromDate, toDate }) {
  const from = fromDate || '2000-01-01';
  const to = toDate || '2099-12-31';

  const [dailySales, monthlySales, printerWise, colorVsBw, totals] = await Promise.all([
    db.query(
      `SELECT DATE(paid_at) AS sale_date,
              COUNT(*) AS orders_count,
              COALESCE(SUM(printable_pages), 0) AS pages_printed,
              COALESCE(SUM(physical_sheets), 0) AS sheets_used,
              COALESCE(SUM(taxable_amount), 0.00) AS taxable_total,
              COALESCE(SUM(gst_amount), 0.00) AS gst_total,
              COALESCE(SUM(total_amount), 0.00) AS revenue_total
       FROM print_orders
       WHERE payment_status = 'paid' AND DATE(paid_at) BETWEEN ? AND ?
       GROUP BY DATE(paid_at)
       ORDER BY sale_date DESC`,
      [from, to]
    ),
    db.query(
      `SELECT DATE_FORMAT(paid_at, '%Y-%m') AS sale_month,
              COUNT(*) AS orders_count,
              COALESCE(SUM(printable_pages), 0) AS pages_printed,
              COALESCE(SUM(total_amount), 0.00) AS revenue_total
       FROM print_orders
       WHERE payment_status = 'paid' AND DATE(paid_at) BETWEEN ? AND ?
       GROUP BY DATE_FORMAT(paid_at, '%Y-%m')
       ORDER BY sale_month DESC`,
      [from, to]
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
       WHERE o.payment_status = 'paid' AND DATE(o.paid_at) BETWEEN ? AND ?
       GROUP BY p.id, p.display_name, p.printer_type, o.color_mode
       ORDER BY revenue_total DESC`,
      [from, to]
    ),
    db.query(
      `SELECT color_mode,
              COUNT(*) AS orders_count,
              COALESCE(SUM(printable_pages), 0) AS pages_printed,
              COALESCE(SUM(physical_sheets), 0) AS sheets_used,
              COALESCE(SUM(total_amount), 0.00) AS revenue_total
       FROM print_orders
       WHERE payment_status = 'paid' AND DATE(paid_at) BETWEEN ? AND ?
       GROUP BY color_mode`,
      [from, to]
    ),
    db.query(
      `SELECT COUNT(*) AS orders_count,
              COALESCE(SUM(printable_pages), 0) AS total_pages,
              COALESCE(SUM(physical_sheets), 0) AS total_sheets,
              COALESCE(SUM(total_amount), 0.00) AS total_revenue
       FROM print_orders
       WHERE payment_status = 'paid' AND DATE(paid_at) BETWEEN ? AND ?`,
      [from, to]
    ),
  ]);

  return {
    range: { fromDate: from, toDate: to },
    summary: totals[0],
    dailySales,
    monthlySales,
    printerWise,
    colorVsBw,
  };
}

async function generateExcelReportBuffer(reportData) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'RMSoftSpeed';
  workbook.created = new Date();

  const dailySheet = workbook.addWorksheet('Daily Sales');
  dailySheet.columns = [
    { header: 'Date', key: 'sale_date', width: 16 },
    { header: 'Orders', key: 'orders_count', width: 12 },
    { header: 'Pages Printed', key: 'pages_printed', width: 15 },
    { header: 'Sheets Used', key: 'sheets_used', width: 15 },
    { header: 'Taxable (INR)', key: 'taxable_total', width: 16 },
    { header: 'GST (INR)', key: 'gst_total', width: 14 },
    { header: 'Revenue (INR)', key: 'revenue_total', width: 16 },
  ];
  dailySheet.addRows(
    reportData.dailySales.map((r) => ({
      ...r,
      sale_date: r.sale_date ? new Date(r.sale_date).toISOString().slice(0, 10) : '',
    }))
  );
  dailySheet.getRow(1).font = { bold: true };

  const printerSheet = workbook.addWorksheet('Printer Wise');
  printerSheet.columns = [
    { header: 'Printer', key: 'printer_name', width: 28 },
    { header: 'Type', key: 'printer_type', width: 12 },
    { header: 'Orders', key: 'orders_count', width: 12 },
    { header: 'Pages', key: 'pages_printed', width: 14 },
    { header: 'Sheets', key: 'sheets_used', width: 14 },
    { header: 'Revenue (INR)', key: 'revenue_total', width: 16 },
  ];
  printerSheet.addRows(reportData.printerWise);
  printerSheet.getRow(1).font = { bold: true };

  const modeSheet = workbook.addWorksheet('Color vs BW');
  modeSheet.columns = [
    { header: 'Mode', key: 'color_mode', width: 14 },
    { header: 'Orders', key: 'orders_count', width: 12 },
    { header: 'Pages', key: 'pages_printed', width: 14 },
    { header: 'Sheets', key: 'sheets_used', width: 14 },
    { header: 'Revenue (INR)', key: 'revenue_total', width: 16 },
  ];
  modeSheet.addRows(reportData.colorVsBw);
  modeSheet.getRow(1).font = { bold: true };

  return workbook.xlsx.writeBuffer();
}

function generatePdfReportBuffer(reportData) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 40 });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    doc.fontSize(18).fillColor('#0f172a').text('RMSoftSpeed - SALES & PRINTER REPORT');
    doc.fontSize(10).fillColor('#475569').text(
      `Period: ${reportData.range.fromDate} to ${reportData.range.toDate} | Generated: ${new Date().toISOString()}`
    );
    doc.moveDown(0.8);

    const s = reportData.summary;
    doc.fontSize(11).fillColor('#0f172a').text(
      `Total Paid Orders: ${s.orders_count}   |   Total Pages: ${s.total_pages}   |   Total Revenue: INR ${s.total_revenue}`
    );
    doc.moveDown(1);

    doc.fontSize(12).text('Color vs Black & White Breakdown', { underline: true });
    doc.moveDown(0.3);
    doc.fontSize(9.5);
    for (const row of reportData.colorVsBw) {
      doc.text(
        `${String(row.color_mode).toUpperCase()}: ${row.orders_count} orders, ${row.pages_printed} pages, ${row.sheets_used} sheets, INR ${row.revenue_total}`
      );
    }

    doc.moveDown(0.8);
    doc.fontSize(12).text('Printer-Wise Report', { underline: true });
    doc.moveDown(0.3);
    doc.fontSize(9.5);
    for (const row of reportData.printerWise) {
      doc.text(
        `${row.printer_name} (${row.printer_type}): ${row.orders_count} orders, ${row.pages_printed} pages, INR ${row.revenue_total}`
      );
    }

    doc.moveDown(0.8);
    doc.fontSize(12).text('Daily Sales', { underline: true });
    doc.moveDown(0.3);
    doc.fontSize(9.5);
    for (const row of reportData.dailySales.slice(0, 31)) {
      const d = row.sale_date ? new Date(row.sale_date).toISOString().slice(0, 10) : '';
      doc.text(
        `${d} — ${row.orders_count} orders | ${row.pages_printed} pages | Taxable INR ${row.taxable_total} | GST INR ${row.gst_total} | Total INR ${row.revenue_total}`
      );
    }

    doc.end();
  });
}

module.exports = {
  getSalesReport,
  generateExcelReportBuffer,
  generatePdfReportBuffer,
};

