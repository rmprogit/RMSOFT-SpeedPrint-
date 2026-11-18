const rateLimit = require('express-rate-limit');
const env = require('../config/env');

const skipInTest = () => env.isTest && process.env.ENABLE_RATE_LIMIT_IN_TEST !== 'true';

const generalLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: Number(process.env.RATE_LIMIT_GENERAL_MAX || 300),
  standardHeaders: true,
  legacyHeaders: false,
  skip: skipInTest,
  message: { error: 'RATE_LIMITED', message: 'Too many requests, please wait a moment.' },
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.RATE_LIMIT_AUTH_MAX || 20),
  standardHeaders: true,
  legacyHeaders: false,
  skip: skipInTest,
  message: { error: 'AUTH_RATE_LIMITED', message: 'Too many login attempts. Please try again in 15 minutes.' },
});

const uploadLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: Number(process.env.RATE_LIMIT_UPLOAD_MAX || 180),
  standardHeaders: true,
  legacyHeaders: false,
  skip: skipInTest,
  message: { error: 'UPLOAD_RATE_LIMITED', message: 'Too many PDF uploads from this terminal. Please slow down.' },
});

const paymentLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: Number(process.env.RATE_LIMIT_PAYMENT_MAX || 60),
  standardHeaders: true,
  legacyHeaders: false,
  skip: skipInTest,
  message: { error: 'PAYMENT_RATE_LIMITED', message: 'Too many payment requests. Please wait.' },
});

const webhookLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: Number(process.env.RATE_LIMIT_WEBHOOK_MAX || 120),
  standardHeaders: true,
  legacyHeaders: false,
  skip: skipInTest,
  message: { error: 'WEBHOOK_RATE_LIMITED', message: 'Too many webhook deliveries.' },
});

const qrLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: Number(process.env.RATE_LIMIT_QR_MAX || 60),
  standardHeaders: true,
  legacyHeaders: false,
  skip: skipInTest,
  message: { error: 'QR_RATE_LIMITED', message: 'Too many QR generation requests.' },
});

module.exports = {
  generalLimiter,
  authLimiter,
  uploadLimiter,
  paymentLimiter,
  webhookLimiter,
  qrLimiter,
};

