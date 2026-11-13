const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { PDFDocument } = require('pdf-lib');
const env = require('../config/env');
const logger = require('../config/logger');
const { sha256File, sha256Hex } = require('../utils/crypto');

const execFileAsync = promisify(execFile);
let qpdfAvailableCache = env.isVercel ? false : null; // On Vercel serverless, qpdf is absent; avoid subprocess check latency

function classifyPageDimensions(widthPt, heightPt) {
  const w = Math.min(widthPt, heightPt);
  const h = Math.max(widthPt, heightPt);
  const near = (a, b, tol = 18) => Math.abs(a - b) <= tol;
  if (near(w, 595.28) && near(h, 841.89)) return 'A4';
  if (near(w, 841.89) && near(h, 1190.55)) return 'A3';
  if (near(w, 612) && near(h, 792)) return 'Letter';
  return 'Custom';
}

async function hasPdfMagicHeader(filePath) {
  const fd = await fsp.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(1024);
    const { bytesRead } = await fd.read(buf, 0, 1024, 0);
    const head = buf.subarray(0, bytesRead).toString('latin1');
    const idx = head.indexOf('%PDF-');
    return idx >= 0 && idx <= 64;
  } finally {
    await fd.close();
  }
}

async function tryQpdfCheck(filePath) {
  if (qpdfAvailableCache === false) {
    return { usedQpdf: false, warning: null };
  }
  try {
    await execFileAsync(env.bins.qpdf, ['--check', filePath], { timeout: 15000 });
    qpdfAvailableCache = true;
    return { usedQpdf: true, warning: null };
  } catch (err) {
    if (err.code === 'ENOENT') {
      qpdfAvailableCache = false;
      return { usedQpdf: false, warning: null };
    }
    // Exit code 3 from qpdf means succeeded with warnings
    if (err.code === 3) {
      qpdfAvailableCache = true;
      return { usedQpdf: true, warning: (err.stdout || err.stderr || '').trim() };
    }
    const detail = (err.stderr || err.stdout || err.message || '').trim();
    if (/password|encrypted/i.test(detail)) {
      const e = new Error('Password-protected or encrypted PDFs are not supported. Please upload an unlocked PDF.');
      e.statusCode = 422;
      e.code = 'PDF_ENCRYPTED';
      throw e;
    }
    const e = new Error(`Uploaded PDF failed structural validation: ${detail || 'corrupt PDF'}`);
    e.statusCode = 422;
    e.code = 'PDF_CORRUPT';
    throw e;
  }
}

async function inspectPdf(filePath) {
  const bytes = await fsp.readFile(filePath);
  if (bytes.length === 0) {
    const e = new Error('Uploaded PDF file is empty');
    e.statusCode = 400;
    e.code = 'PDF_EMPTY';
    throw e;
  }

  const head = bytes.subarray(0, 1024).toString('latin1');
  const magicIdx = head.indexOf('%PDF-');
  if (magicIdx < 0 || magicIdx > 64) {
    const e = new Error('Invalid file format: file does not start with a valid %PDF- header');
    e.statusCode = 400;
    e.code = 'INVALID_PDF_HEADER';
    throw e;
  }

  const [qpdfCheck, pdfDoc] = await Promise.all([
    tryQpdfCheck(filePath),
    PDFDocument.load(bytes, {
      ignoreEncryption: false,
      throwOnInvalidObject: false,
    }).catch((err) => {
      if (/encrypted/i.test(err.message)) {
        const e = new Error('Password-protected or encrypted PDFs are not supported. Please upload an unlocked PDF.');
        e.statusCode = 422;
        e.code = 'PDF_ENCRYPTED';
        throw e;
      }
      const e = new Error('Unable to parse PDF document. Please verify the file is not corrupted.');
      e.statusCode = 422;
      e.code = 'PDF_INVALID';
      throw e;
    }),
  ]);

  const pageCount = pdfDoc.getPageCount();
  if (pageCount < 1) {
    const e = new Error('PDF contains 0 pages');
    e.statusCode = 422;
    e.code = 'PDF_NO_PAGES';
    throw e;
  }
  if (pageCount > env.storage.maxPdfPages) {
    const e = new Error(`PDF exceeds maximum allowed page limit (${env.storage.maxPdfPages} pages)`);
    e.statusCode = 422;
    e.code = 'PDF_TOO_MANY_PAGES';
    throw e;
  }

  const firstPage = pdfDoc.getPage(0);
  const { width, height } = firstPage.getSize();
  const detectedSize = classifyPageDimensions(width, height);
  const checksum = sha256Hex(bytes);

  const meta = {
    pageCount,
    fileSizeBytes: bytes.length,
    checksum,
    firstPageWidthPt: Math.round(width * 100) / 100,
    firstPageHeightPt: Math.round(height * 100) / 100,
    detectedPaperSize: detectedSize,
    qpdfVerified: qpdfCheck.usedQpdf,
    qpdfWarning: qpdfCheck.warning,
  };
  Object.defineProperty(meta, '_buffer', { value: bytes, enumerable: false });
  return meta;
}

/**
 * Extracts exact 1-based selectedPages into a standalone print-ready PDF.
 * Prefers qpdf when available; uses pdf-lib reliably otherwise.
 */
async function extractPagesToPdf(sourcePath, outputPath, selectedPages, totalPages, expectedSourceChecksum = null) {
  await fsp.mkdir(path.dirname(outputPath), { recursive: true });

  const isAllPages =
    selectedPages.length === totalPages &&
    selectedPages.every((p, idx) => p === idx + 1);

  if (isAllPages) {
    await fsp.copyFile(sourcePath, outputPath);
    const checksum = expectedSourceChecksum || (await sha256File(outputPath));
    return { outputPath, checksum, pageCount: totalPages, engine: 'copy' };
  }

  // Try qpdf first if available on host
  if (qpdfAvailableCache !== false) {
    const rangeArg = compressForQpdf(selectedPages);
    try {
      await execFileAsync(
        env.bins.qpdf,
        [sourcePath, '--pages', sourcePath, rangeArg, '--', outputPath],
        { timeout: 30000 }
      );
      qpdfAvailableCache = true;
      const checksum = await sha256File(outputPath);
      return { outputPath, checksum, pageCount: selectedPages.length, engine: 'qpdf' };
    } catch (err) {
      if (err.code === 'ENOENT') {
        qpdfAvailableCache = false;
      } else {
        logger.warn('qpdf page extraction failed; falling back to pdf-lib', { error: err.message });
      }
    }
  }

  const srcBytes = await fsp.readFile(sourcePath);
  const srcDoc = await PDFDocument.load(srcBytes);
  const destDoc = await PDFDocument.create();
  const zeroBasedIndices = selectedPages.map((p) => p - 1);
  const copiedPages = await destDoc.copyPages(srcDoc, zeroBasedIndices);
  for (const page of copiedPages) {
    destDoc.addPage(page);
  }
  const outBytes = await destDoc.save();
  await fsp.writeFile(outputPath, outBytes);
  const checksum = sha256Hex(outBytes);
  return { outputPath, checksum, pageCount: selectedPages.length, engine: 'pdf-lib' };
}

function compressForQpdf(sortedPages) {
  const parts = [];
  let start = sortedPages[0];
  let prev = sortedPages[0];
  for (let i = 1; i < sortedPages.length; i += 1) {
    if (sortedPages[i] === prev + 1) {
      prev = sortedPages[i];
    } else {
      parts.push(start === prev ? `${start}` : `${start}-${prev}`);
      start = sortedPages[i];
      prev = sortedPages[i];
    }
  }
  parts.push(start === prev ? `${start}` : `${start}-${prev}`);
  return parts.join(',');
}

module.exports = {
  inspectPdf,
  extractPagesToPdf,
  classifyPageDimensions,
};

