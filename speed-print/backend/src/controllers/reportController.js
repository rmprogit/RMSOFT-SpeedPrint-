const reportService = require('../services/reportService');

async function getReports(req, res, next) {
  try {
    const reportType = reportService.normalizeReportType(req.query.type, 'all');
    const data = await reportService.getSalesReport({
      fromDate: req.query.fromDate,
      toDate: req.query.toDate,
      type: reportType,
    });
    return res.json(data);
  } catch (err) {
    return next(err);
  }
}

async function exportReport(req, res, next) {
  try {
    const format = String(req.query.format || 'xlsx').trim().toLowerCase();
    const rawType = String(req.query.type || 'summary').trim().toLowerCase();
    const reportType = rawType === 'details' ? 'details' : 'summary';

    const data = await reportService.getSalesReport({
      fromDate: req.query.fromDate,
      toDate: req.query.toDate,
      type: reportType,
    });

    if (format === 'pdf') {
      const buf = await reportService.generatePdfReportBuffer(data, { type: reportType });
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="speed-print-${reportType}-report.pdf"`);
      return res.send(buf);
    }

    const buf = await reportService.generateExcelReportBuffer(data, { type: reportType });
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', `attachment; filename="speed-print-${reportType}-report.xlsx"`);
    return res.send(Buffer.from(buf));
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  getReports,
  exportReport,
};
