const express = require('express');
const db = require('../config/database');
const authService = require('../services/authService');
const orderController = require('../controllers/orderController');
const { requireAdminAuth } = require('../middleware/authMiddleware');
const { ADMIN_COOKIE } = require('../middleware/csrfMiddleware');

const router = express.Router();

// Optionally populate req.user from Bearer header OR HttpOnly admin cookie on invoice download
async function optionalAdminAuth(req, res, next) {
  if (req.headers.authorization?.startsWith('Bearer ')) {
    return requireAdminAuth(req, res, next);
  }
  const cookieToken = req.cookies?.[ADMIN_COOKIE];
  if (cookieToken) {
    try {
      const decoded = authService.verifyJwtToken(cookieToken);
      const rows = await db.query(
        'SELECT id, full_name, email, role, is_active, token_version FROM users WHERE id = ? LIMIT 1',
        [Number(decoded.sub)]
      );
      if (
        rows.length > 0 &&
        rows[0].is_active &&
        decoded.tv !== undefined &&
        Number(decoded.tv) === Number(rows[0].token_version || 0)
      ) {
        req.user = {
          id: rows[0].id,
          fullName: rows[0].full_name,
          email: rows[0].email,
          role: rows[0].role,
        };
      }
    } catch {
      // Ignore expired/revoked admin cookie so customer session or ?token= still works on the same browser
    }
  }
  return next();
}

router.get('/:orderId', orderController.getOrder);
router.get('/:orderId/invoice', optionalAdminAuth, orderController.downloadInvoice);

module.exports = router;

