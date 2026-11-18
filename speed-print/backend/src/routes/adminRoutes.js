const express = require('express');
const adminController = require('../controllers/adminController');
const reportController = require('../controllers/reportController');
const { requireAdminAuth, requirePermission } = require('../middleware/authMiddleware');
const { requireCsrfIfCookieAuth } = require('../middleware/csrfMiddleware');
const { pdfUpload } = require('../middleware/uploadMiddleware');

const router = express.Router();

router.use(requireCsrfIfCookieAuth);
router.use(requireAdminAuth);

router.get('/dashboard', requirePermission('dashboard:read'), adminController.getDashboard);

// Orders, receipt barcode lookup, reprint, recovery
router.get('/orders', requirePermission('orders:read'), adminController.listOrders);
router.get('/orders/barcode/:barcodeValue', requirePermission('orders:read'), adminController.scanBarcode);
router.get('/orders/:orderId', requirePermission('orders:read'), adminController.getOrderDetails);
router.post('/orders/:orderId/reprint', requirePermission('orders:reprint'), adminController.reprintOrder);
router.post('/jobs/:jobId/recover', requirePermission('orders:recover'), adminController.recoverJob);

// Printers, real OS/Agent discovery, Spooler Queue control & Print Setup
router.get('/printers', requirePermission('printers:read'), adminController.listPrinters);
router.get('/printers/diagnostics', requirePermission('printers:read'), adminController.getPrintDiagnostics);
router.post('/printers/discover', requirePermission('printers:write'), adminController.discoverPrinters);
router.post('/printers/test', requirePermission('printers:test'), adminController.testPrinter);
router.get('/printers/:id/spooler', requirePermission('printers:read'), adminController.getPrinterSpooler);
router.post('/printers/:id/spooler/action', requirePermission('printers:write'), adminController.controlPrinterSpooler);
router.post('/printers', requirePermission('printers:write'), adminController.createPrinter);
router.put('/printers/:id', requirePermission('printers:write'), adminController.updatePrinter);
router.delete('/printers/:id', requirePermission('printers:write'), adminController.deletePrinter);

// Print Agents
router.get('/agents', requirePermission('agents:read'), adminController.listAgents);
router.post('/agents', requirePermission('agents:write'), adminController.registerAgent);
router.post('/agents/:id/:action', requirePermission('agents:write'), adminController.setAgentState);

// Pricing & System Settings
router.get('/pricing', requirePermission('pricing:read'), adminController.getPricingAndSettings);
router.post('/pricing', requirePermission('pricing:write'), adminController.createPricingRule);
router.put('/pricing/bulk', requirePermission('pricing:write'), adminController.bulkUpdatePricing);
router.put('/pricing/:id', requirePermission('pricing:write'), adminController.updatePricingRule);
router.put('/settings', requirePermission('settings:write'), adminController.updateSystemSettings);

// Payment Gateway Settings
router.get('/settings/payment', requirePermission('payments:read'), adminController.getPaymentGatewaySettings);
router.put('/settings/payment', requirePermission('settings:write'), adminController.updatePaymentGatewaySettings);
router.post('/settings/payment/test', requirePermission('settings:write'), adminController.testPaymentGateway);

// Print & Payment Barcodes (QR + Code128 generation for scan -> pay -> auto-print)
router.get('/barcodes', requirePermission('barcodes:read'), adminController.listBarcodes);
router.post('/barcodes', requirePermission('barcodes:write'), pdfUpload.single('pdf'), adminController.createBarcode);
router.put('/barcodes/:id', requirePermission('barcodes:write'), adminController.updateBarcode);
router.delete('/barcodes/:id', requirePermission('barcodes:write'), adminController.deleteBarcode);

// Payments, UPI Counter Approval, Reconcile & Refunds
router.get('/payments', requirePermission('payments:read'), adminController.listPayments);
router.post('/payments/:id/approve-counter', requirePermission('payments:approve'), adminController.approveCounterPayment);
router.post('/payments/:id/reconcile', requirePermission('payments:approve'), adminController.reconcilePayment);
router.post('/payments/:id/refund', requirePermission('payments:refund'), adminController.refundPayment);

// Reports & Exports
router.get('/reports', requirePermission('reports:read'), reportController.getReports);
router.get('/reports/export', requirePermission('reports:export'), reportController.exportReport);

// Staff Users & Audit
router.get('/users', requirePermission('users:read'), adminController.listUsers);
router.post('/users', requirePermission('users:write'), adminController.createUser);
router.put('/users/:id', requirePermission('users:write'), adminController.updateUser);
router.get('/audit-logs', requirePermission('audit:read'), adminController.getAuditLogs);
router.post('/audit-logs/clear', requirePermission('audit:clear'), adminController.clearAuditLogs);
router.delete('/audit-logs', requirePermission('audit:clear'), adminController.clearAuditLogs);

module.exports = router;
