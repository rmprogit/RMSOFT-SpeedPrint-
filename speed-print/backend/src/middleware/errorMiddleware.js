const logger = require('../config/logger');
const env = require('../config/env');

function notFoundHandler(req, res) {
  res.status(404).json({
    error: 'NOT_FOUND',
    message: `Route ${req.method} ${req.originalUrl} not found`,
  });
}

function errorHandler(err, req, res, _next) {
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    const limitMb = err.maxFileSizeMb || req.effectiveMaxPdfSizeMb || env.storage.maxPdfSizeMb;
    return res.status(413).json({
      error: 'FILE_TOO_LARGE',
      message: `PDF exceeds maximum allowed file size of ${limitMb} MB`,
    });
  }
  if (err && err.name === 'MulterError') {
    return res.status(400).json({
      error: err.code || 'UPLOAD_ERROR',
      message: err.message,
    });
  }
  if (err && err.name === 'ZodError') {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      message: 'Request validation failed',
      details: err.issues?.map((i) => ({ path: i.path.join('.'), message: i.message })) || [],
    });
  }

  const status = err.statusCode || 500;
  if (status >= 500) {
    logger.error('Unhandled request error', {
      method: req.method,
      path: req.originalUrl,
      status,
      error: err.message,
      stack: err.stack,
    });
  }

  const isExplicitOperational503 = status === 503 && Boolean(err.code);
  const exposeMessage =
    status < 500 || !env.isProd || Boolean(err.isOperational) || isExplicitOperational503;

  return res.status(status).json({
    error: err.code || (status >= 500 ? 'INTERNAL_SERVER_ERROR' : 'REQUEST_ERROR'),
    message: exposeMessage ? err.message || 'Request failed' : 'An internal server error occurred',
  });
}

module.exports = {
  notFoundHandler,
  errorHandler,
};

