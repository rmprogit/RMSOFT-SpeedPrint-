const fs = require('fs');
const path = require('path');
const multer = require('multer');
const env = require('../config/env');
const { generateUuid } = require('../utils/crypto');

function ensureStorageDirs() {
  for (const dir of [
    env.storage.tempDir,
    env.storage.uploadsDir,
    env.storage.processedDir,
    env.storage.invoicesDir,
  ]) {
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      // Deferred creation on first write if unavailable at module load
    }
  }
}

ensureStorageDirs();

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    ensureStorageDirs();
    cb(null, env.storage.tempDir);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    cb(null, `${generateUuid()}${ext || '.tmp'}`);
  },
});

const ALLOWED_EXTS = new Set([
  '.pdf',
  '.doc',
  '.docx',
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.bmp',
  '.gif',
]);

const ALLOWED_MIMES = new Set([
  'application/pdf',
  'application/x-pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'image/jpeg',
  'image/pjpeg',
  'image/png',
  'image/webp',
  'image/bmp',
  'image/gif',
  'application/octet-stream',
]);

function fileFilter(_req, file, cb) {
  const ext = path.extname(file.originalname || '').toLowerCase();
  const mime = (file.mimetype || '').toLowerCase();
  if (!ALLOWED_EXTS.has(ext) && !ALLOWED_MIMES.has(mime) && !mime.startsWith('image/')) {
    const err = new Error(
      'Only PDF, Word (.doc, .docx), and Image (.jpg, .png, etc.) files are accepted'
    );
    err.statusCode = 400;
    err.code = 'INVALID_FILE_TYPE';
    return cb(err, false);
  }
  return cb(null, true);
}

const baseUpload = multer({
  storage,
  fileFilter,
  limits: {
    fileSize: env.storage.maxPdfSizeMb * 1024 * 1024,
    files: 1,
  },
});

const pdfUpload = {
  single: (primaryField = 'pdf') => {
    return (req, res, next) => {
      baseUpload.fields([
        { name: primaryField, maxCount: 1 },
        { name: 'pdf', maxCount: 1 },
        { name: 'file', maxCount: 1 },
        { name: 'document', maxCount: 1 },
      ])(req, res, (err) => {
        if (err) return next(err);
        if (req.files) {
          req.file =
            req.files[primaryField]?.[0] ||
            req.files.pdf?.[0] ||
            req.files.file?.[0] ||
            req.files.document?.[0] ||
            null;
        }
        next();
      });
    };
  },
};

module.exports = {
  pdfUpload,
};
