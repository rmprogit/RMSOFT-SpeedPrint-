const db = require('../config/database');
const { sha256Hex } = require('../utils/crypto');
const { KIOSK_COOKIE } = require('../middleware/csrfMiddleware');
const orderService = require('../services/orderService');
const paymentService = require('../services/paymentService');
const { generateOrderInvoicePdfBuffer } = require('../utils/invoicePdf');

async function getOrder(req, res, next) {
  try {
    const { orderId } = req.params;
    const kioskSessionId = req.headers['x-kiosk-session'] || req.cookies?.[KIOSK_COOKIE];
    const trackingToken = req.query.token || req.headers['x-tracking-token'] || null;

    // If order is still pending, attempt safe payment reconciliation for delayed webhook cases
    await paymentService.reconcileOrderPayment(orderId).catch(() => { });

    const status = await orderService.getCustomerOrderStatus({
      orderIdentifier: orderId,
      sessionTokenHash: kioskSessionId ? sha256Hex(kioskSessionId) : null,
      trackingToken: trackingToken ? String(trackingToken) : null,
    });

    return res.json(status);
  } catch (err) {
    return next(err);
  }
}

async function downloadInvoice(req, res, next) {
  try {
    const { orderId } = req.params;
    const kioskSessionId = req.headers['x-kiosk-session'] || req.cookies?.[KIOSK_COOKIE];
    const trackingToken = req.query.token || null;

    const rows = await db.query(
      `SELECT o.*, c.name AS customer_name, c.phone AS customer_phone, c.email AS customer_email,
              b.tracking_token
       FROM print_orders o
       JOIN customers c ON c.id = o.customer_id
       LEFT JOIN barcode_records b ON b.order_id = o.id
       WHERE o.order_uuid = ? OR o.order_number = ? OR o.id = ?
       LIMIT 1`,
      [orderId, orderId, Number(orderId) || 0]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: 'ORDER_NOT_FOUND', message: 'Order not found' });
    }
    const order = rows[0];

    const isAdmin = Boolean(req.user);
    const isSessionOwner = kioskSessionId && order.session_token_hash === sha256Hex(kioskSessionId);
    const isTrackingOwner = trackingToken && order.tracking_token === trackingToken;

    if (!isAdmin && !isSessionOwner && !isTrackingOwner) {
      return res.status(403).json({ error: 'FORBIDDEN', message: 'Not authorized to download invoice' });
    }

    const [items, payments, settingRows] = await Promise.all([
      db.query('SELECT * FROM print_order_items WHERE order_id = ?', [order.id]),
      db.query('SELECT * FROM print_payments WHERE order_id = ? ORDER BY id DESC LIMIT 1', [order.id]),
      db.query(
        `SELECT setting_key, setting_value FROM system_settings
         WHERE setting_key IN ('shop_name', 'shop_address', 'shop_gstin')`
      ),
    ]);
    const settings = Object.fromEntries(settingRows.map((s) => [s.setting_key, s.setting_value]));

    const pdfBuffer = await generateOrderInvoicePdfBuffer({
      order,
      items,
      payment: payments[0] || null,
      settings,
    });

    const filename = `RMSoftSpeed-${order.order_number || order.order_uuid}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send(pdfBuffer);
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  getOrder,
  downloadInvoice,
};

