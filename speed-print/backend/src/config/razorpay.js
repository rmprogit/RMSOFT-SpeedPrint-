const Razorpay = require('razorpay');
const env = require('./env');

let customClient = null;
let runtimeOverride = {
  keyId: '',
  keySecret: '',
  webhookSecret: '',
};

function setRuntimeCredentials({ keyId = '', keySecret = '', webhookSecret = '' } = {}) {
  runtimeOverride = {
    keyId: String(keyId || '').trim(),
    keySecret: String(keySecret || '').trim(),
    webhookSecret: String(webhookSecret || '').trim(),
  };
}

function getEffectiveCredentials() {
  const hasRuntimeOverride = Boolean(runtimeOverride.keyId);
  const keyId = hasRuntimeOverride ? runtimeOverride.keyId : env.razorpay.keyId || '';
  const keySecret = hasRuntimeOverride ? runtimeOverride.keySecret : env.razorpay.keySecret || '';
  const webhookSecret = hasRuntimeOverride
    ? runtimeOverride.webhookSecret
    : runtimeOverride.webhookSecret || env.razorpay.webhookSecret || '';
  return {
    keyId,
    keySecret,
    webhookSecret,
    source: hasRuntimeOverride ? 'admin_settings' : env.razorpay.keyId ? 'env' : 'none',
    mode: keyId.startsWith('rzp_live_') ? 'live' : keyId.startsWith('rzp_test_') ? 'test' : 'unconfigured',
  };
}

function isConfigured() {
  const creds = getEffectiveCredentials();
  return Boolean(creds.keyId && creds.keySecret);
}

function getClient() {
  if (customClient) {
    return customClient;
  }
  const creds = getEffectiveCredentials();
  if (!creds.keyId || !creds.keySecret) {
    const err = new Error(
      'Razorpay gateway is not configured on this server. Configure Razorpay keys in Admin Settings -> Payment Gateway or .env.'
    );
    err.statusCode = 503;
    err.code = 'PAYMENT_GATEWAY_NOT_CONFIGURED';
    throw err;
  }
  return new Razorpay({
    key_id: creds.keyId,
    key_secret: creds.keySecret,
  });
}

function setTestClient(client) {
  if (!env.isTest) {
    throw new Error('setTestClient is only allowed in test environment');
  }
  customClient = client;
}

module.exports = {
  isConfigured,
  getClient,
  setTestClient,
  setRuntimeCredentials,
  getEffectiveCredentials,
};
