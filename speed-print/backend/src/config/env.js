const os = require('os');
const path = require('path');
const crypto = require('crypto');
const dotenv = require('dotenv');

const rootEnvPath = path.resolve(__dirname, '../../../.env');
const backendEnvPath = path.resolve(__dirname, '../../.env');
dotenv.config({ path: rootEnvPath });
dotenv.config({ path: backendEnvPath, override: false });

const NODE_ENV = process.env.NODE_ENV || 'development';
const isTest = NODE_ENV === 'test';
const isProd = NODE_ENV === 'production';
const isVercel = process.env.VERCEL === '1' || Boolean(process.env.VERCEL_ENV);

function requireSecret(name) {
  const val = process.env[name];
  if (val && !val.startsWith('CHANGE_ME_') && val.length >= 24) {
    return val;
  }
  if (isProd) {
    throw new Error(`FATAL: Missing or insecure ${name} environment variable in production`);
  }
  // High-entropy ephemeral secret for local development / automated testing only
  return crypto.randomBytes(32).toString('hex');
}

const rawStorageRoot = process.env.STORAGE_ROOT;
const configuredStorageRoot = rawStorageRoot
  ? path.resolve(__dirname, '../../', rawStorageRoot)
  : '';
const storageRoot =
  isVercel && (!configuredStorageRoot || !configuredStorageRoot.startsWith(os.tmpdir()))
    ? path.join(os.tmpdir(), 'speed-print-storage')
    : configuredStorageRoot || path.resolve(__dirname, '../../', '../storage');

const vercelOrigins = [
  process.env.VERCEL_PROJECT_PRODUCTION_URL,
  process.env.VERCEL_URL,
  process.env.VERCEL_BRANCH_URL,
]
  .map((h) => String(h || '').trim())
  .filter(Boolean)
  .map((h) => (h.startsWith('http://') || h.startsWith('https://') ? h : `https://${h}`));

const defaultBaseUrl = vercelOrigins[0] || 'http://localhost:4000';
const rawAppBaseUrl = (process.env.APP_BASE_URL || '').trim().replace(/\/+$/, '');
const isPlaceholderUrl = /^https?:\/\/your-domain\.com$/i.test(rawAppBaseUrl);
const resolvedBaseUrl = (!rawAppBaseUrl || (isVercel && isPlaceholderUrl)) ? defaultBaseUrl : rawAppBaseUrl;
const configuredCorsOrigins = (
  process.env.CORS_ORIGINS || 'http://localhost:4000,https://localhost:4000'
)
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

function parseMysqlUrl(rawUrl) {
  if (!rawUrl) return {};
  try {
    const u = new URL(rawUrl);
    return {
      host: u.hostname || undefined,
      port: u.port ? Number(u.port) : undefined,
      user: u.username ? decodeURIComponent(u.username) : undefined,
      password: u.password ? decodeURIComponent(u.password) : undefined,
      database: u.pathname ? u.pathname.replace(/^\/+/, '') || undefined : undefined,
    };
  } catch {
    return {};
  }
}

const parsedMysqlUrl = parseMysqlUrl(process.env.MYSQL_URL);
const dbHost = process.env.DB_HOST || parsedMysqlUrl.host || '127.0.0.1';

const env = {
  nodeEnv: NODE_ENV,
  isTest,
  isProd,
  isVercel,
  port: Number(process.env.PORT || 4000),
  host: process.env.HOST || '0.0.0.0',
  appBaseUrl: resolvedBaseUrl,
  corsOrigins: Array.from(new Set([...configuredCorsOrigins, ...vercelOrigins, resolvedBaseUrl])),
  trustProxy: process.env.TRUST_PROXY === 'true' || isVercel,

  httpsEnabled: process.env.HTTPS_ENABLED === 'true',
  tlsKeyPath: process.env.TLS_KEY_PATH || '',
  tlsCertPath: process.env.TLS_CERT_PATH || '',

  db: {
    host: dbHost,
    port: Number(process.env.DB_PORT || parsedMysqlUrl.port || 3306),
    user: process.env.DB_USER || parsedMysqlUrl.user || 'root',
    password: process.env.DB_PASSWORD || parsedMysqlUrl.password || '',
    database: process.env.DB_NAME || parsedMysqlUrl.database || 'speed_print',
    connectionLimit: Number(process.env.DB_CONNECTION_LIMIT || (isVercel ? 5 : 20)),
    ssl:
      process.env.DB_SSL === 'true' ||
      (process.env.DB_SSL !== 'false' &&
        Boolean(dbHost && !['127.0.0.1', 'localhost'].includes(dbHost))),
    sslRejectUnauthorized:
      process.env.DB_SSL_REJECT_UNAUTHORIZED === 'true' ||
      (process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'false' && Boolean(process.env.DB_SSL_CA)),
    sslCa: process.env.DB_SSL_CA ? process.env.DB_SSL_CA.replace(/\\n/g, '\n') : '',
  },

  auth: {
    jwtAccessSecret: requireSecret('JWT_ACCESS_SECRET'),
    jwtRefreshSecret: requireSecret('JWT_REFRESH_SECRET'),
    jwtExpiresIn: process.env.JWT_EXPIRES_IN || '8h',
    cookieSecret: requireSecret('COOKIE_SECRET'),
    sessionSecret: requireSecret('SESSION_SECRET'),
    settingsEncryptionKey: process.env.SETTINGS_ENCRYPTION_KEY || '',
    bcryptRounds: Number(process.env.BCRYPT_ROUNDS || (isTest ? 6 : 12)),
  },

  cronSecret: process.env.CRON_SECRET || '',
  shopTimezone: process.env.SHOP_TIMEZONE || 'Asia/Kolkata',

  razorpay: {
    keyId: process.env.RAZORPAY_KEY_ID || '',
    keySecret: process.env.RAZORPAY_KEY_SECRET || '',
    webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET || '',
  },

  storage: {
    root: storageRoot,
    uploadsDir: path.join(storageRoot, 'uploads'),
    processedDir: path.join(storageRoot, 'processed'),
    invoicesDir: path.join(storageRoot, 'invoices'),
    tempDir: path.join(storageRoot, 'temp'),
    maxPdfSizeMb: Number(process.env.MAX_PDF_SIZE_MB || 50),
    maxPdfPages: Number(process.env.MAX_PDF_PAGES || 1000),
    maxFilesPerOrder: Number(process.env.MAX_FILES_PER_ORDER || 10),
  },

  bins: {
    qpdf: process.env.QPDF_BIN || 'qpdf',
    pdfinfo: process.env.PDFINFO_BIN || 'pdfinfo',
    clamscanEnabled: process.env.CLAMSCAN_ENABLED === 'true',
    clamscan: process.env.CLAMSCAN_BIN || 'clamdscan',
  },

  retention: {
    unpaidMinutes: Number(process.env.UNPAID_RETENTION_MINUTES || 30),
    paidHours: Number(process.env.PAID_RETENTION_HOURS || 24),
    cleanupIntervalMinutes: Number(process.env.CLEANUP_INTERVAL_MINUTES || 10),
  },

  kioskIdleTimeoutSeconds: Number(process.env.KIOSK_IDLE_TIMEOUT_SECONDS || 90),
};

module.exports = env;

