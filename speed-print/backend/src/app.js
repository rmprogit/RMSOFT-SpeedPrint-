const path = require('path');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const QRCode = require('qrcode');

const env = require('./config/env');
const db = require('./config/database');
const paymentController = require('./controllers/paymentController');
const authRoutes = require('./routes/authRoutes');
const customerRoutes = require('./routes/customerRoutes');
const printRoutes = require('./routes/printRoutes');
const paymentRoutes = require('./routes/paymentRoutes');
const orderRoutes = require('./routes/orderRoutes');
const printAgentRoutes = require('./routes/printAgentRoutes');
const adminRoutes = require('./routes/adminRoutes');
const { generalLimiter, webhookLimiter, qrLimiter } = require('./middleware/rateLimitMiddleware');
const { notFoundHandler, errorHandler } = require('./middleware/errorMiddleware');
const { ensureExtendedSchema } = require('./services/schemaBootstrapService');
const { refreshRazorpayConfigFromDb } = require('./services/razorpayService');
const retentionService = require('./services/retentionService');
const { timingSafeEqualHex } = require('./utils/crypto');

const app = express();

let bootstrapPromise = null;
function ensureBootstrapped() {
  if (env.isTest) {
    return Promise.resolve(true);
  }
  if (!bootstrapPromise) {
    bootstrapPromise = (async () => {
      const schemaOk = await ensureExtendedSchema();
      if (!schemaOk) {
        bootstrapPromise = null;
        return false;
      }
      await refreshRazorpayConfigFromDb();
      return true;
    })().catch((err) => {
      bootstrapPromise = null;
      throw err;
    });
  }
  return bootstrapPromise;
}

if (env.trustProxy) {
  app.set('trust proxy', 1);
}

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: [
          "'self'",
          'https://checkout.razorpay.com',
        ],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'blob:', 'https://*.razorpay.com'],
        connectSrc: ["'self'", 'https://api.razorpay.com', 'https://lumberjack.razorpay.com'],
        frameSrc: ["'self'", 'https://api.razorpay.com', 'https://checkout.razorpay.com'],
        workerSrc: ["'self'", 'blob:'],
        objectSrc: ["'none'"],
      },
    },
    crossOriginEmbedderPolicy: false,
  })
);

app.use(
  cors((req, cb) => {
    const origin = req.header('origin');
    const host = req.header('host');
    const sameHostAllowed =
      origin &&
      host &&
      (origin === `https://${host}` || (!env.isProd && !env.isVercel && origin === `http://${host}`));

    if (!origin || env.corsOrigins.includes(origin) || sameHostAllowed) {
      return cb(null, { origin: true, credentials: true });
    }
    return cb(null, { origin: false });
  })
);

// Lazy once-per-cold-start schema + payment gateway bootstrap (for serverless deployments)
app.use('/api', (req, _res, next) => {
  if (req.path === '/health') {
    return next();
  }
  return ensureBootstrapped()
    .then(() => next())
    .catch(next);
});

// Razorpay webhook MUST receive exact unparsed raw bytes before express.json()
app.post(
  '/api/payment/webhook',
  webhookLimiter,
  express.raw({ type: 'application/json', limit: '2mb' }),
  paymentController.handleWebhook
);

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: false, limit: '1mb' }));
// Vercel's @vercel/node runtime pre-defines a lazy `req.cookies` getter before Express runs.
// `cookie-parser` exits early when `req.cookies` is truthy without setting `req.secret` or
// populating `req.signedCookies`, which causes `res.cookie(..., { signed: true })` to throw 500.
app.use((req, _res, next) => {
  if (req.cookies && !req.signedCookies) {
    try {
      Object.defineProperty(req, 'cookies', {
        value: undefined,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    } catch {
      // Handled by fallback middleware immediately after cookieParser
    }
  }
  next();
});
app.use(cookieParser(env.auth.cookieSecret));
app.use((req, _res, next) => {
  if (!req.secret) {
    req.secret = env.auth.cookieSecret;
  }
  if (!req.signedCookies) {
    const rawCookies = req.cookies && typeof req.cookies === 'object' ? { ...req.cookies } : {};
    req.signedCookies = cookieParser.JSONCookies(
      cookieParser.signedCookies(rawCookies, env.auth.cookieSecret)
    );
  }
  next();
});
app.use('/api', generalLimiter);

// Health check (sanitized: never leaks env or raw internal DB errors to unauthenticated callers)
app.get('/api/health', async (_req, res) => {
  try {
    const dbOk = await db.healthCheck();
    return res.json({ status: 'ok', db: dbOk ? 'connected' : 'error' });
  } catch {
    return res.status(503).json({ status: 'degraded', db: 'disconnected' });
  }
});

// Scheduled cleanup endpoint for serverless/Vercel Cron (authenticated via CRON_SECRET)
async function handleInternalCleanup(req, res, next) {
  try {
    const secret = env.cronSecret;
    const authHeader = String(req.headers.authorization || '');
    const supplied = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!secret || !supplied || !timingSafeEqualHex(supplied, secret)) {
      return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Valid CRON_SECRET required' });
    }
    const result = await retentionService.runCleanupPass();
    return res.json({ ok: true, ...result });
  } catch (err) {
    return next(err);
  }
}
app.get('/api/internal/cleanup', handleInternalCleanup);
app.post('/api/internal/cleanup', handleInternalCleanup);

async function isAllowedQrText(text, req) {
  const val = String(text || '').trim();
  if (!val || val.length > 512) return false;
  // Allow internal order/barcode codes (SP..., SPK-..., SPP-...)
  if (/^(SP\d{8,16}|SP[KP]-[A-Z0-9_-]{4,40})$/i.test(val)) {
    return true;
  }
  // Allow same-origin / appBaseUrl links
  try {
    const parsed = new URL(val);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const host = req.header('host');
      const allowedOrigins = new Set(env.corsOrigins);
      try {
        allowedOrigins.add(new URL(env.appBaseUrl).origin);
      } catch {}
      if (host) {
        allowedOrigins.add(`https://${host}`);
        if (!env.isProd) allowedOrigins.add(`http://${host}`);
      }
      return allowedOrigins.has(parsed.origin);
    }
    // Allow UPI payment URIs ONLY when `pa` matches the shop's configured UPI VPA
    if (parsed.protocol === 'upi:' && parsed.hostname.toLowerCase() === 'pay') {
      const pa = (parsed.searchParams.get('pa') || '').trim().toLowerCase();
      if (!pa) return false;
      const rows = await db
        .query("SELECT setting_value FROM system_settings WHERE setting_key = 'upi_vpa' LIMIT 1")
        .catch(() => []);
      const configuredVpa = String(rows[0]?.setting_value || '').trim().toLowerCase();
      return Boolean(configuredVpa && pa === configuredVpa);
    }
  } catch {
    return false;
  }
  return false;
}

// QR image helpers (SVG + PNG) restricted to app URLs, kiosk codes, and configured shop UPI VPA
app.get('/api/qr.svg', qrLimiter, async (req, res, next) => {
  try {
    const text = String(req.query.text || env.appBaseUrl).slice(0, 512);
    if (!(await isAllowedQrText(text, req))) {
      return res.status(400).json({ error: 'INVALID_QR_TEXT', message: 'QR content is not permitted' });
    }
    const width = Math.min(800, Math.max(80, Number(req.query.width || 220) || 220));
    const svg = await QRCode.toString(text, { type: 'svg', margin: 1, width });
    res.setHeader('Content-Type', 'image/svg+xml');
    res.setHeader('Cache-Control', 'public, max-age=300');
    return res.send(svg);
  } catch (err) {
    return next(err);
  }
});

app.get('/api/qr.png', qrLimiter, async (req, res, next) => {
  try {
    const text = String(req.query.text || env.appBaseUrl).slice(0, 512);
    if (!(await isAllowedQrText(text, req))) {
      return res.status(400).json({ error: 'INVALID_QR_TEXT', message: 'QR content is not permitted' });
    }
    const width = Math.min(1000, Math.max(100, Number(req.query.width || 320) || 320));
    const png = await QRCode.toBuffer(text, { type: 'png', margin: 2, width });
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=300');
    return res.send(png);
  } catch (err) {
    return next(err);
  }
});

// API Routes
app.use('/api/auth', authRoutes);
app.use('/api/customer', customerRoutes);
app.use('/api/print', printRoutes);
app.use('/api/payment', paymentRoutes);
app.use('/api/orders', orderRoutes);
app.use('/api/print-agent', printAgentRoutes);
app.use('/api/admin', adminRoutes);

// Self-hosted vendor frontend assets from backend/node_modules
const nmDir = path.resolve(__dirname, '../node_modules');
app.use('/vendor/bootstrap/css', express.static(path.join(nmDir, 'bootstrap/dist/css')));
app.use('/vendor/bootstrap/js', express.static(path.join(nmDir, 'bootstrap/dist/js')));
app.use('/vendor/pdfjs', express.static(path.join(nmDir, 'pdfjs-dist/build')));
app.use('/vendor/jsbarcode', express.static(path.join(nmDir, 'jsbarcode/dist')));
app.use('/vendor/chartjs', express.static(path.join(nmDir, 'chart.js/dist')));

// Static Frontends (Customer Kiosk at /, Admin Dashboard at /admin)
// Note: storage/ directory is intentionally NEVER mounted statically!
const frontendRoot = path.resolve(__dirname, '../../frontend');
const publicDownloadsDir = path.resolve(__dirname, '../../../public/downloads');
app.get('/scan', (_req, res) => res.sendFile(path.join(frontendRoot, 'customer/scan.html')));
app.use('/downloads', express.static(publicDownloadsDir));
app.use('/assets', express.static(path.join(frontendRoot, 'assets')));
app.use('/admin', express.static(path.join(frontendRoot, 'admin'), { extensions: ['html'] }));
app.use('/', express.static(path.join(frontendRoot, 'customer')));

app.use(notFoundHandler);
app.use(errorHandler);

module.exports = app;

