const express = require('express');
const authController = require('../controllers/authController');
const { requireAdminAuth } = require('../middleware/authMiddleware');
const { authLimiter } = require('../middleware/rateLimitMiddleware');

const router = express.Router();

router.post('/login', authLimiter, authController.login);
router.get('/me', requireAdminAuth, authController.me);
router.post('/logout', requireAdminAuth, authController.logout);
router.post('/change-password', requireAdminAuth, authController.changePassword);

module.exports = router;
