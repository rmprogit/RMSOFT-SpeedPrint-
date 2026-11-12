const express = require('express');
const paymentController = require('../controllers/paymentController');
const { paymentLimiter } = require('../middleware/rateLimitMiddleware');
const { requireCsrfIfCookieAuth } = require('../middleware/csrfMiddleware');

const router = express.Router();

// Note: /webhook is mounted directly in app.js with express.raw() before express.json()
router.post('/create-order', paymentLimiter, requireCsrfIfCookieAuth, paymentController.createOrder);
router.post('/create-cash-order', paymentLimiter, requireCsrfIfCookieAuth, paymentController.createCashOrder);
router.post('/create-upi-order', paymentLimiter, requireCsrfIfCookieAuth, paymentController.createUpiOrder);
router.post('/upi-utr', paymentLimiter, requireCsrfIfCookieAuth, paymentController.submitUpiUtr);
router.post('/verify', paymentLimiter, requireCsrfIfCookieAuth, paymentController.verifyPayment);
router.post('/failed', paymentLimiter, requireCsrfIfCookieAuth, paymentController.reportFailure);

module.exports = router;

