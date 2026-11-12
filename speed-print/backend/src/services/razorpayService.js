const db = require('../config/database');
const env = require('../config/env');
const razorpayConfig = require('../config/razorpay');
const { hmacSha256Hex, timingSafeEqualHex, decryptSecret, encryptSecret } = require('../utils/crypto');

function getSettingsCryptoKey() {
  return process.env.SETTINGS_ENCRYPTION_KEY || env.auth.cookieSecret;
}

async function refreshRazorpayConfigFromDb() {
  try {
    const rows = await db.query(
      `SELECT setting_key, setting_value
       FROM system_settings
       WHERE setting_key IN ('razorpay_key_id', 'razorpay_key_secret_enc', 'razorpay_webhook_secret_enc')`
    );
    const map = Object.fromEntries(rows.map((r) => [r.setting_key, r.setting_value]));
    const cryptoKey = getSettingsCryptoKey();
    razorpayConfig.setRuntimeCredentials({
      keyId: map.razorpay_key_id || '',
      keySecret: map.razorpay_key_secret_enc ? decryptSecret(map.razorpay_key_secret_enc, cryptoKey) : '',
      webhookSecret: map.razorpay_webhook_secret_enc
        ? decryptSecret(map.razorpay_webhook_secret_enc, cryptoKey)
        : '',
    });
  } catch {
    // Non-fatal in test mode or before DB initialization
  }
  return razorpayConfig.getEffectiveCredentials();
}

async function saveRazorpaySettingsToDb({ keyId, keySecret, webhookSecret }, userId) {
  const cryptoKey = getSettingsCryptoKey();
  if (keyId !== undefined) {
    await db.query(
      `INSERT INTO system_settings (setting_key, setting_value, value_type, description, is_public, updated_by)
       VALUES ('razorpay_key_id', ?, 'string', 'Razorpay public Key ID configured via Admin Settings', 0, ?)
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_by = VALUES(updated_by)`,
      [String(keyId).trim(), userId]
    );
  }
  if (keySecret !== undefined && String(keySecret).trim() !== '') {
    const enc = encryptSecret(String(keySecret).trim(), cryptoKey);
    await db.query(
      `INSERT INTO system_settings (setting_key, setting_value, value_type, description, is_public, updated_by)
       VALUES ('razorpay_key_secret_enc', ?, 'string', 'Encrypted Razorpay Key Secret stored in DB', 0, ?)
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_by = VALUES(updated_by)`,
      [enc, userId]
    );
  }
  if (webhookSecret !== undefined && String(webhookSecret).trim() !== '') {
    const enc = encryptSecret(String(webhookSecret).trim(), cryptoKey);
    await db.query(
      `INSERT INTO system_settings (setting_key, setting_value, value_type, description, is_public, updated_by)
       VALUES ('razorpay_webhook_secret_enc', ?, 'string', 'Encrypted Razorpay Webhook Secret stored in DB', 0, ?)
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_by = VALUES(updated_by)`,
      [enc, userId]
    );
  }
  return refreshRazorpayConfigFromDb();
}

function getEffectiveKeyId() {
  return razorpayConfig.getEffectiveCredentials().keyId;
}

function verifyCheckoutSignature({ razorpayOrderId, razorpayPaymentId, razorpaySignature }) {
  const keySecret = razorpayConfig.getEffectiveCredentials().keySecret;
  if (!keySecret) {
    const err = new Error('Razorpay secret key is not configured on server');
    err.statusCode = 503;
    err.code = 'PAYMENT_GATEWAY_NOT_CONFIGURED';
    throw err;
  }
  if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
    return false;
  }
  const payload = `${razorpayOrderId}|${razorpayPaymentId}`;
  const expected = hmacSha256Hex(keySecret, payload);
  return timingSafeEqualHex(expected, String(razorpaySignature));
}

function verifyWebhookSignature(rawBodyBuffer, signatureHeader) {
  const webhookSecret = razorpayConfig.getEffectiveCredentials().webhookSecret;
  if (!webhookSecret) {
    const err = new Error('Razorpay webhook secret is not configured on server');
    err.statusCode = 503;
    err.code = 'WEBHOOK_SECRET_NOT_CONFIGURED';
    throw err;
  }
  if (!rawBodyBuffer || !signatureHeader) {
    return false;
  }
  const expected = hmacSha256Hex(webhookSecret, rawBodyBuffer);
  return timingSafeEqualHex(expected, String(signatureHeader));
}

async function createRazorpayOrder({ amountPaise, currency = 'INR', receipt, notes = {} }) {
  const client = razorpayConfig.getClient();
  return client.orders.create({
    amount: amountPaise,
    currency,
    receipt,
    notes,
  });
}

async function fetchPaymentDetails(razorpayPaymentId) {
  const client = razorpayConfig.getClient();
  return client.payments.fetch(razorpayPaymentId);
}

async function fetchOrderPayments(razorpayOrderId) {
  const client = razorpayConfig.getClient();
  return client.orders.fetchPayments(razorpayOrderId);
}

async function createRefund(razorpayPaymentId, { amountPaise, notes = {} }) {
  const client = razorpayConfig.getClient();
  return client.payments.refund(razorpayPaymentId, {
    amount: amountPaise,
    notes,
  });
}

async function testRazorpayConnection() {
  const creds = razorpayConfig.getEffectiveCredentials();
  if (!creds.keyId || !creds.keySecret) {
    return {
      ok: false,
      configured: false,
      mode: 'unconfigured',
      message: 'Razorpay Key ID and Key Secret are required.',
    };
  }
  try {
    const client = razorpayConfig.getClient();
    await client.orders.all({ count: 1 });
    return {
      ok: true,
      configured: true,
      mode: creds.mode,
      source: creds.source,
      message: `Connected successfully to Razorpay (${creds.mode.toUpperCase()} mode).`,
    };
  } catch (err) {
    const rawMsg = err?.error?.description || err?.message || 'Razorpay API authentication failed';
    const message = /reading 'status'/.test(rawMsg)
      ? 'Unable to reach api.razorpay.com (check server internet/firewall access).'
      : rawMsg;
    return {
      ok: false,
      configured: true,
      mode: creds.mode,
      source: creds.source,
      message,
    };
  }
}

module.exports = {
  refreshRazorpayConfigFromDb,
  saveRazorpaySettingsToDb,
  getEffectiveKeyId,
  verifyCheckoutSignature,
  verifyWebhookSignature,
  createRazorpayOrder,
  fetchPaymentDetails,
  fetchOrderPayments,
  createRefund,
  testRazorpayConnection,
};
