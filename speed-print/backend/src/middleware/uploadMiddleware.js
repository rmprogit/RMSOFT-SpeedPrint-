const fs = require('fs');
const path = require('path');
const multer = require('multer');
const env = require('../config/env');
const { generateUuid } = require('../utils/crypto');

fs.mkdirSync(env.storage.tempDir, { recursive: true });
fs.mkdirSync(env.storage.uploadsDir, { recursive: true });
fs.mkdirSync(env.storage.processedDir, { recursive: true });
fs.mkdirSync(env.storage.invoicesDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    cb(null, env.storage.tempDir);
  },
  filename: (_req, _file, cb) => {
    cb(null, `${generateUuid()}.pdf`);
  },
});

function fileFilter(_req, file, cb) {
  const ext = path.extname(file.originalname || '').toLowerCase();
  const mime = (file.mimetype || '').toLowerCase();
  const allowedMimes = ['application/pdf', 'application/x-pdf'];
  if (ext !== '.pdf' || !allowedMimes.includes(mime)) {
    const err = new Error('Only valid PDF files (.pdf, application/pdf) are accepted');
    err.statusCode = 400;
    err.code = 'INVALID_FILE_TYPE';
    return cb(err, false);
  }
  return cb(null, true);
}

const pdfUpload = multer({
  storage,
  fileFilter,
  limits: {
    fileSize: env.storage.maxPdfSizeMb * 1024 * 1024,
    files: 1,
  },
});

module.exports = {
  pdfUpload,
};

