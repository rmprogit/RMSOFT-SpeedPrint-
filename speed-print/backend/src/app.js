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
const { generalLimiter } = require('./middleware/rateLimitMiddleware');
const { notFoundHandler, errorHandler } = require('./middleware/errorMiddleware');
const { ensureExtendedSchema } = require('./services/schemaBootstrapService');
const { refreshRazorpayConfigFromDb } = require('./services/razorpayService');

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
      origin && host && (origin === `https://${host}` || origin === `http://${host}`);

    if (!origin || !env.isProd || env.corsOrigins.includes(origin) || sameHostAllowed) {
      return cb(null, { origin: true, credentials: true });
    }
    return cb(new Error('Not allowed by CORS'));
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
  express.raw({ type: 'application/json', limit: '2mb' }),
  paymentController.handleWebhook
);

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: false, limit: '1mb' }));
app.use(cookieParser(env.auth.cookieSecret));
app.use('/api', generalLimiter);

// Health check
app.get('/api/health', async (_req, res) => {
  try {
    const dbOk = await db.healthCheck();
    return res.json({ status: 'ok', db: dbOk ? 'connected' : 'error', env: env.nodeEnv });
  } catch (err) {
    return res.status(503).json({ status: 'degraded', db: 'disconnected', error: err.message });
  }
});

// QR image helpers (SVG + PNG) for Kiosk Welcome, Scan Stickers, and Order Receipts
app.get('/api/qr.svg', async (req, res, next) => {
  try {
    const text = String(req.query.text || env.appBaseUrl).slice(0, 512);
    const width = Math.min(800, Math.max(80, Number(req.query.width || 220) || 220));
    const svg = await QRCode.toString(text, { type: 'svg', margin: 1, width });
    res.setHeader('Content-Type', 'image/svg+xml');
    res.setHeader('Cache-Control', 'public, max-age=300');
    return res.send(svg);
  } catch (err) {
    return next(err);
  }
});

app.get('/api/qr.png', async (req, res, next) => {
  try {
    const text = String(req.query.text || env.appBaseUrl).slice(0, 512);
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

