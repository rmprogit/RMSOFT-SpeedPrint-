const reportService = require('../services/reportService');

async function getReports(req, res, next) {
  try {
    const data = await reportService.getSalesReport({
      fromDate: req.query.fromDate,
      toDate: req.query.toDate,
    });
    return res.json(data);
  } catch (err) {
    return next(err);
  }
}

async function exportReport(req, res, next) {
  try {
    const format = (req.query.format || 'xlsx').toLowerCase();
    const data = await reportService.getSalesReport({
      fromDate: req.query.fromDate,
      toDate: req.query.toDate,
    });

    if (format === 'pdf') {
      const buf = await reportService.generatePdfReportBuffer(data);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', 'attachment; filename="speed-print-report.pdf"');
      return res.send(buf);
    }

    const buf = await reportService.generateExcelReportBuffer(data);
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', 'attachment; filename="speed-print-report.xlsx"');
    return res.send(Buffer.from(buf));
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  getReports,
  exportReport,
};

