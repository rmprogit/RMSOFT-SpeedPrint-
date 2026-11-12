const express = require('express');
const orderController = require('../controllers/orderController');
const { requireAdminAuth } = require('../middleware/authMiddleware');

const router = express.Router();

// Optionally populate req.user if admin Bearer header is supplied on invoice download
function optionalAdminAuth(req, res, next) {
  if (req.headers.authorization?.startsWith('Bearer ')) {
    return requireAdminAuth(req, res, next);
  }
  return next();
}

router.get('/:orderId', orderController.getOrder);
router.get('/:orderId/invoice', optionalAdminAuth, orderController.downloadInvoice);

module.exports = router;

