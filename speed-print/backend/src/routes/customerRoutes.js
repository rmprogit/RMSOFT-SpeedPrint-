const express = require('express');
const customerController = require('../controllers/customerController');
const { pdfUpload } = require('../middleware/uploadMiddleware');
const { uploadLimiter } = require('../middleware/rateLimitMiddleware');
const { requireCsrfIfCookieAuth } = require('../middleware/csrfMiddleware');

const router = express.Router();

router.get('/session', customerController.getKioskSession);
router.post('/session/reset', requireCsrfIfCookieAuth, customerController.resetSession);
router.post(
  '/upload-pdf',
  uploadLimiter,
  requireCsrfIfCookieAuth,
  pdfUpload.single('pdf'),
  customerController.uploadPdf
);
router.post(
  '/upload-document',
  uploadLimiter,
  requireCsrfIfCookieAuth,
  pdfUpload.single('file'),
  customerController.uploadPdf
);
router.get('/barcodes/:code', customerController.resolveBarcode);
router.post(
  '/barcodes/:code/upload-pdf',
  uploadLimiter,
  requireCsrfIfCookieAuth,
  pdfUpload.single('pdf'),
  customerController.uploadPdfForBarcode
);
router.delete(
  '/orders/:orderUuid/items/:documentToken',
  requireCsrfIfCookieAuth,
  customerController.removeOrderItem
);
router.get('/barcodes/:code/preview', customerController.streamBarcodePreloadedPreview);
router.get('/documents/:documentToken/preview', customerController.streamDocumentPreview);

module.exports = router;

