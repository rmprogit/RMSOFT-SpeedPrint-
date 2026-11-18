const fs = require('fs');
const path = require('path');
const multer = require('multer');
const db = require('../config/database');
const env = require('../config/env');
const { generateUuid } = require('../utils/crypto');

let cachedMaxPdfMb = env.storage.maxPdfSizeMb;
let cachedMaxPdfExpiresAt = 0;

async function getEffectiveMaxPdfSizeMb() {
  if (env.isTest) return env.storage.maxPdfSizeMb;
  const now = Date.now();
  if (now < cachedMaxPdfExpiresAt) return cachedMaxPdfMb;
  try {
    const rows = await db.query(
      `SELECT setting_value FROM system_settings WHERE setting_key = 'max_pdf_size_mb' LIMIT 1`
    );
    const val = Number(rows[0]?.setting_value);
    cachedMaxPdfMb = Number.isFinite(val) && val >= 1 && val <= 200 ? val : env.storage.maxPdfSizeMb;
    cachedMaxPdfExpiresAt = now + 30000;
  } catch {
    cachedMaxPdfMb = env.storage.maxPdfSizeMb;
    cachedMaxPdfExpiresAt = now + 10000;
  }
  return cachedMaxPdfMb;
}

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
  filename: (_req, _file, cb) => {
    // Always write temp files with fixed non-executable .upload extension
    cb(null, `${generateUuid()}.upload`);
  },
});

const ALLOWED_EXTS = new Set([
  '.pdf',
  '.docx',
  '.jpg',
  '.jpeg',
  '.png',
]);

const ALLOWED_MIMES = new Set([
  'application/pdf',
  'application/x-pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'image/jpeg',
  'image/pjpeg',
  'image/png',
]);

function fileFilter(_req, file, cb) {
  const ext = path.extname(file.originalname || '').toLowerCase();
  const mime = (file.mimetype || '').toLowerCase();
  // Require allowlisted extension AND (matching allowlisted MIME or empty/generic browser MIME only for valid extensions)
  const extAllowed = ALLOWED_EXTS.has(ext);
  const mimeAllowed = ALLOWED_MIMES.has(mime);
  if (!extAllowed || (mime && !mimeAllowed && mime !== 'application/octet-stream')) {
    const err = new Error(
      'Only PDF (.pdf), Word (.docx), and Image (.jpg, .jpeg, .png) files are accepted'
    );
    err.statusCode = 400;
    err.code = 'INVALID_FILE_TYPE';
    return cb(err, false);
  }
  return cb(null, true);
}

const pdfUpload = {
  single: (primaryField = 'pdf') => {
    return async (req, res, next) => {
      const maxMb = await getEffectiveMaxPdfSizeMb();
      req.effectiveMaxPdfSizeMb = maxMb;
      const upload = multer({
        storage,
        fileFilter,
        limits: {
          fileSize: maxMb * 1024 * 1024,
          files: 1,
        },
      });
      upload.fields([
        { name: primaryField, maxCount: 1 },
        { name: 'pdf', maxCount: 1 },
        { name: 'file', maxCount: 1 },
        { name: 'document', maxCount: 1 },
      ])(req, res, (err) => {
        if (err) {
          if (err.code === 'LIMIT_FILE_SIZE') {
            err.maxFileSizeMb = maxMb;
          }
          return next(err);
        }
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
  invalidateMaxPdfCache: () => {
    cachedMaxPdfExpiresAt = 0;
  },
};
