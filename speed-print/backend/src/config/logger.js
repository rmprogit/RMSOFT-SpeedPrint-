const fs = require('fs');
const path = require('path');
const winston = require('winston');
const env = require('./env');

const SENSITIVE_KEY_PATTERNS = [
  'password',
  'token',
  'secret',
  'signature',
  'authorization',
  'cookie',
  'apikey',
  'api_key',
  'x-kiosk-session',
  'x-csrf-token',
  'phone',
  'email',
];

function isSensitiveKey(key) {
  const lower = String(key || '').toLowerCase();
  return SENSITIVE_KEY_PATTERNS.some((p) => lower.includes(p));
}

function deepRedact(value, seen = new WeakSet(), depth = 0) {
  if (depth > 8 || value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (value instanceof Error) {
    return { name: value.name, message: value.message };
  }
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => deepRedact(item, seen, depth + 1));
  }
  const out = {};
  for (const key of Object.keys(value)) {
    if (isSensitiveKey(key)) {
      out[key] = '[REDACTED]';
    } else {
      out[key] = deepRedact(value[key], seen, depth + 1);
    }
  }
  return out;
}

const redactSecrets = winston.format((info) => {
  const seen = new WeakSet();
  for (const key of Object.keys(info)) {
    if (key === 'level' || key === 'message' || key === 'timestamp' || key === 'service') continue;
    if (isSensitiveKey(key)) {
      info[key] = '[REDACTED]';
    } else if (info[key] && typeof info[key] === 'object') {
      info[key] = deepRedact(info[key], seen, 1);
    }
  }
  return info;
});

const transports = [];
if (!env.isVercel) {
  try {
    const logDir = path.resolve(__dirname, '../../logs');
    fs.mkdirSync(logDir, { recursive: true });
    transports.push(
      new winston.transports.File({
        filename: path.join(logDir, 'error.log'),
        level: 'error',
        maxsize: 5 * 1024 * 1024,
        maxFiles: 5,
        tailable: true,
      }),
      new winston.transports.File({
        filename: path.join(logDir, 'combined.log'),
        maxsize: 10 * 1024 * 1024,
        maxFiles: 5,
        tailable: true,
      })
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

