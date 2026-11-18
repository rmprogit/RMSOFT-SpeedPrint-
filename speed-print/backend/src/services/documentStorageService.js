const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const db = require('../config/database');
const env = require('../config/env');
const logger = require('../config/logger');
const { sha256File, sha256Hex } = require('../utils/crypto');

function dbStorageEnabled() {
  return !env.isTest || process.env.FORCE_DB_DOC_STORAGE === 'true';
}

async function moveFileSafe(srcPath, destPath) {
  await fsp.mkdir(path.dirname(destPath), { recursive: true });
  try {
    await fsp.rename(srcPath, destPath);
  } catch (err) {
    if (err && err.code === 'EXDEV') {
      await fsp.copyFile(srcPath, destPath);
      await fsp.unlink(srcPath).catch(() => { });
      return;
    }
    throw err;
  }
}

async function saveStoredDocument({ docKey, kind, filePath, contentBuffer = null, sha256 = null }) {
  if (!docKey || (!filePath && !contentBuffer) || !dbStorageEnabled()) {
    return false;
  }
  try {
    const content = contentBuffer || (await fsp.readFile(filePath));
    const digest = sha256 || (contentBuffer ? sha256Hex(content) : await sha256File(filePath));
    await db.query(
      `INSERT INTO stored_documents (doc_key, kind, mime_type, byte_size, sha256, content)
       VALUES (?, ?, 'application/pdf', ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         kind = VALUES(kind),
         byte_size = VALUES(byte_size),
         sha256 = VALUES(sha256),
         content = VALUES(content),
         updated_at = CURRENT_TIMESTAMP`,
      [docKey, kind === 'processed' ? 'processed' : 'upload', content.length, digest, content]
    );
    return true;
  } catch (err) {
    logger.warn('Failed to persist PDF bytes to stored_documents', {
      docKey,
      kind,
      error: err.message,
    });
    if (env.isVercel) {
      throw err;
    }
    return false;
  }
}

function resolveTargetLocalPath({ filePath, docKey, kind }) {
  const baseDir = path.resolve(kind === 'processed' ? env.storage.processedDir : env.storage.uploadsDir);
  const storageRootResolved = path.resolve(env.storage.root);
  if (filePath) {
    const resolved = path.resolve(filePath);
    if (resolved.startsWith(storageRootResolved + path.sep)) {
      return resolved;
    }
  }
  const fallbackName = `${String(docKey || 'document').replace(/[^a-zA-Z0-9._-]/g, '_')}.pdf`;
  const normalizedPath = filePath ? String(filePath).replace(/\\/g, '/') : '';
  const fileName = normalizedPath ? path.basename(normalizedPath) : fallbackName;
  return path.join(baseDir, fileName || fallbackName);
}

async function readStoredDocumentBuffer({
  filePath = null,
  docKey,
  fallbackDocKey = null,
  fallbackDocKeys = [],
  conn = null,
}) {
  if (filePath && fs.existsSync(filePath)) {
    return fsp.readFile(filePath);
  }
  if (!dbStorageEnabled()) {
    return null;
  }
  const keysToTry = Array.from(
    new Set([docKey, fallbackDocKey, ...(Array.isArray(fallbackDocKeys) ? fallbackDocKeys : [])].filter(Boolean))
  );
  for (const key of keysToTry) {
    try {
      const rows = conn
        ? (await conn.execute(`SELECT content FROM stored_documents WHERE doc_key = ? LIMIT 1`, [key]))[0]
        : await db.query(`SELECT content FROM stored_documents WHERE doc_key = ? LIMIT 1`, [key]);
      if (rows.length > 0 && rows[0].content) {
        return Buffer.isBuffer(rows[0].content) ? rows[0].content : Buffer.from(rows[0].content);
      }
    } catch (err) {
      logger.warn('Failed to read PDF buffer from stored_documents', { docKey: key, error: err.message });
    }
  }
  return null;
}

async function ensureLocalDocument({
  filePath,
  docKey,
  fallbackDocKey = null,
  fallbackDocKeys = [],
  kind = 'upload',
  conn = null,
}) {
  if (filePath && fs.existsSync(filePath)) {
    return filePath;
  }
  if (!dbStorageEnabled()) {
    return null;
  }

  const keysToTry = Array.from(
    new Set([docKey, fallbackDocKey, ...(Array.isArray(fallbackDocKeys) ? fallbackDocKeys : [])].filter(Boolean))
  );
  for (const key of keysToTry) {
    try {
      const rows = conn
        ? (await conn.execute(`SELECT content FROM stored_documents WHERE doc_key = ? LIMIT 1`, [key]))[0]
        : await db.query(`SELECT content FROM stored_documents WHERE doc_key = ? LIMIT 1`, [key]);
      if (rows.length === 0 || !rows[0].content) {
        continue;
      }

      const buf = Buffer.isBuffer(rows[0].content)
        ? rows[0].content
        : Buffer.from(rows[0].content);

      const targetPath = resolveTargetLocalPath({ filePath, docKey: key, kind });
      await fsp.mkdir(path.dirname(targetPath), { recursive: true });
      const tmpWritePath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
      await fsp.writeFile(tmpWritePath, buf);
      await moveFileSafe(tmpWritePath, targetPath);
      return targetPath;
    } catch (err) {
      logger.warn('Failed to materialize PDF from stored_documents', {
        docKey: key,
        error: err.message,
      });
    }
  }

  return null;
}

async function deleteStoredDocument(docKey) {
  if (!docKey || !dbStorageEnabled()) {
    return false;
  }
  try {
    const res = await db.query(`DELETE FROM stored_documents WHERE doc_key = ?`, [docKey]);
    return Number(res?.affectedRows || 0) > 0;
  } catch (err) {
    logger.warn('Failed to delete stored_documents row', { docKey, error: err.message });
    return false;
  }
}

module.exports = {
  moveFileSafe,
  saveStoredDocument,
  readStoredDocumentBuffer,
  ensureLocalDocument,
  deleteStoredDocument,
};
