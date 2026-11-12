const fs = require('fs');
const path = require('path');
const winston = require('winston');
const env = require('./env');

const redactSecrets = winston.format((info) => {
  const sensitiveKeys = ['password', 'token', 'secret', 'razorpay_signature', 'authorization'];
  const clean = { ...info };
  for (const key of Object.keys(clean)) {
    if (sensitiveKeys.some((s) => key.toLowerCase().includes(s))) {
      clean[key] = '[REDACTED]';
    }
  }
  return clean;
});

const transports = [];
if (!env.isVercel) {
  try {
    const logDir = path.resolve(__dirname, '../../logs');
    fs.mkdirSync(logDir, { recursive: true });
    transports.push(
      new winston.transports.File({ filename: path.join(logDir, 'error.log'), level: 'error' }),
      new winston.transports.File({ filename: path.join(logDir, 'combined.log') })
    );
  } catch {
    // Read-only filesystem fallback to Console transport below
  }
}

if (!env.isTest || transports.length === 0) {
  transports.push(
    new winston.transports.Console({
      format: winston.format.combine(
        winston.format.colorize(),
        winston.format.printf(({ level, message, timestamp, ...meta }) => {
          const rest = Object.keys(meta).length ? ` ${JSON.stringify(meta)}` : '';
          return `${timestamp} [${level}]: ${message}${rest}`;
        })
      ),
    })
  );
}

const logger = winston.createLogger({
  level: env.isTest ? 'warn' : process.env.LOG_LEVEL || 'info',
  format: winston.format.combine(
    redactSecrets(),
    winston.format.timestamp(),
    winston.format.errors({ stack: true }),
    winston.format.json()
  ),
  defaultMeta: { service: 'speed-print-backend' },
  transports,
});

module.exports = logger;

