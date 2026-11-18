const { z } = require('zod');
const { sha256Hex } = require('../utils/crypto');
const { KIOSK_COOKIE, getSignedCookieValue } = require('../middleware/csrfMiddleware');
const paymentService = require('../services/paymentService');

const createOrderSchema = z.object({
  orderUuid: z.string().uuid(),
  barcodeCode: z.string().trim().max(40).optional().nullable(),
  colorMode: z.enum(['bw', 'color']),
  paperSize: z.enum(['A4', 'A3', 'Letter']),
  sides: z.enum(['single', 'double']),
  copies: z.number().int().min(1).max(500),
  pageRangeSpec: z.string().max(120).default('all'),
  customerName: z.string().trim().max(120).optional().or(z.literal('')),
  customerPhone: z.string().trim().max(24).optional().or(z.literal('')),
  customerEmail: z.string().trim().email().optional().or(z.literal('')),
});

const upiUtrSchema = z.object({
  orderUuid: z.string().uuid(),
  gatewayOrderId: z.string().min(4).max(64),
  utr: z.string().trim().min(4).max(64),
});

const verifySchema = z.object({
  razorpay_order_id: z.string().min(4).max(64),
  razorpay_payment_id: z.string().min(4).max(64),
  razorpay_signature: z.string().min(16).max(255),
});

const failedSchema = z.object({
  razorpay_order_id: z.string().min(4).max(64),
  razorpay_payment_id: z.string().max(64).optional(),
  error_code: z.string().max(80).optional(),
  error_description: z.string().max(255).optional(),
});

function resolveKioskSessionId(req) {
  return req.headers['x-kiosk-session'] || getSignedCookieValue(req, KIOSK_COOKIE);
}

async function createOrder(req, res, next) {
  try {
    const body = createOrderSchema.parse(req.body);
    const kioskSessionId = resolveKioskSessionId(req);
    if (!kioskSessionId) {
      return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Kiosk session required' });
    }

    const result = await paymentService.createPaymentOrder({
      ...body,
      kioskSessionTokenHash: sha256Hex(kioskSessionId),
    });
    return res.status(201).json(result);
  } catch (err) {
    return next(err);
  }
}

async function verifyPayment(req, res, next) {
  try {
    const body = verifySchema.parse(req.body);
    const result = await paymentService.verifyCheckoutPayment({
      razorpayOrderId: body.razorpay_order_id,
      razorpayPaymentId: body.razorpay_payment_id,
      razorpaySignature: body.razorpay_signature,
    });
    return res.json(result);
  } catch (err) {
    return next(err);
  }
}

async function reportFailure(req, res, next) {
  try {
    const body = failedSchema.parse(req.body);
    const kioskSessionId = resolveKioskSessionId(req);
    if (!kioskSessionId) {
      return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Kiosk session required' });
    }
    await paymentService.recordPaymentFailure({
      razorpayOrderId: body.razorpay_order_id,
      razorpayPaymentId: body.razorpay_payment_id || null,
      failureCode: body.error_code || 'CUSTOMER_CANCELLED',
      failureDescription: body.error_description || 'Payment failed or cancelled by customer',
      kioskSessionTokenHash: sha256Hex(kioskSessionId),
      requireOwnership: true,
    });
    return res.json({ recorded: true });
  } catch (err) {
    return next(err);
  }
}

async function handleWebhook(req, res, next) {
  try {
    const signatureHeader = req.headers['x-razorpay-signature'];
    const eventIdHeader = req.headers['x-razorpay-event-id'];
    const rawBodyBuffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body || {}));

    const result = await paymentService.processWebhookEvent({
      rawBodyBuffer,
      signatureHeader,
      eventIdHeader,
    });
    return res.status(200).json({ ok: true, ...result });
  } catch (err) {
    return next(err);
  }
}

async function createCashOrder(req, res, next) {
  try {
    const body = createOrderSchema.parse(req.body);
    const kioskSessionId = resolveKioskSessionId(req);
    if (!kioskSessionId) {
      return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Kiosk session required' });
    }
    const result = await paymentService.createCashCounterOrder({
      ...body,
      kioskSessionTokenHash: sha256Hex(kioskSessionId),
    });
    return res.status(201).json(result);
  } catch (err) {
    return next(err);
  }
}

async function createUpiOrder(req, res, next) {
  try {
    const body = createOrderSchema.parse(req.body);
    const kioskSessionId = resolveKioskSessionId(req);
    if (!kioskSessionId) {
      return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Kiosk session required' });
    }
    const result = await paymentService.createUpiCounterOrder({
      ...body,
      kioskSessionTokenHash: sha256Hex(kioskSessionId),
    });
    return res.status(201).json(result);
  } catch (err) {
    return next(err);
  }
}

async function submitUpiUtr(req, res, next) {
  try {
    const body = upiUtrSchema.parse(req.body);
    const kioskSessionId = resolveKioskSessionId(req);
    if (!kioskSessionId) {
      return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Kiosk session required' });
    }
    const result = await paymentService.submitUpiUtrClaim({
      ...body,
      kioskSessionTokenHash: sha256Hex(kioskSessionId),
    });
    return res.json(result);
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  createOrder,
  createCashOrder,
  createUpiOrder,
  submitUpiUtr,
  verifyPayment,
  reportFailure,
  handleWebhook,
};

