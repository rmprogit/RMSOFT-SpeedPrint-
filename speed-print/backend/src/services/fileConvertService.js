const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const JSZip = require('jszip');
const PDFDocument = require('pdfkit');
const env = require('../config/env');
const logger = require('../config/logger');

const MAX_DOCX_XML_BYTES = 20 * 1024 * 1024; // 20 MB decompressed XML cap against ZIP bombs

function decodeXmlEntities(text) {
  if (!text) return '';
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function detectFileType(buffer, originalName = '', mimeType = '') {
  const ext = path.extname(originalName || '').toLowerCase();
  const mime = String(mimeType || '').toLowerCase();

  // 1. PDF detection (require %PDF- magic bytes at offset 0)
  if (buffer.length >= 5 && buffer.subarray(0, 5).toString('latin1') === '%PDF-') {
    return 'pdf';
  }

  // 2. Supported Image magic bytes (JPEG & PNG only — pdfkit natively decodes JPEG/PNG)
  if (buffer.length >= 4) {
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image'; // JPEG
    if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image'; // PNG
    if (
      (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46) || // GIF
      (buffer[0] === 0x42 && buffer[1] === 0x4d) || // BMP
      (buffer.length >= 12 &&
        buffer.subarray(0, 4).toString('latin1') === 'RIFF' &&
        buffer.subarray(8, 12).toString('latin1') === 'WEBP')
    ) {
      return 'unsupported_image';
    }
  }

  // 3. Word DOCX detection (ZIP PK magic header)
  if (
    buffer.length >= 4 &&
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    buffer[2] === 0x03 &&
    buffer[3] === 0x04 &&
    (ext === '.docx' ||
      ext === '.upload' ||
      mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
      !ext)
  ) {
    return 'docx';
  }

  // 4. Legacy Word DOC detection (OLE/CFBF)
  if (
    (buffer.length >= 4 && buffer[0] === 0xd0 && buffer[1] === 0xcf && buffer[2] === 0x11 && buffer[3] === 0xe0) ||
    ext === '.doc' ||
    mime === 'application/msword'
  ) {
    return 'doc';
  }

  return 'unknown';
}

function readZipEntryWithLimit(zipEntry, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const stream = zipEntry.nodeStream('nodebuffer');
    stream.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        stream.destroy();
        const err = new Error('Word document exceeds maximum safe decompressed XML size');
        err.statusCode = 422;
        err.code = 'DOCX_TOO_LARGE';
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    stream.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

async function convertImageToPdf(imageBuffer) {
  return new Promise((resolve, reject) => {
    try {
      const pdfDoc = new PDFDocument({ autoFirstPage: false });
      const chunks = [];
      pdfDoc.on('data', (c) => chunks.push(c));
      pdfDoc.on('end', () => resolve(Buffer.concat(chunks)));
      pdfDoc.on('error', reject);

      let img;
      try {
        img = pdfDoc.openImage(imageBuffer);
      } catch (err) {
        return reject(new Error(`Unable to decode image: ${err.message}`));
      }

      const isLandscape = img.width > img.height;
      const pageLayout = isLandscape ? 'landscape' : 'portrait';
      const margin = 20;

      // A4 dimensions in points: portrait [595.28, 841.89], landscape [841.89, 595.28]
      const pageWidth = isLandscape ? 841.89 : 595.28;
      const pageHeight = isLandscape ? 595.28 : 841.89;
      const maxW = pageWidth - margin * 2;
      const maxH = pageHeight - margin * 2;

      pdfDoc.addPage({ size: 'A4', layout: pageLayout, margin });
      pdfDoc.image(img, margin, margin, {
        fit: [maxW, maxH],
        align: 'center',
        valign: 'center',
      });

      pdfDoc.end();
    } catch (err) {
      reject(err);
    }
  });
}

async function convertDocxToPdf(docxBuffer) {
  const zip = await JSZip.loadAsync(docxBuffer);
  const docXmlFile = zip.file('word/document.xml');
  if (!docXmlFile) {
    const err = new Error('Invalid Word document: word/document.xml not found');
    err.statusCode = 422;
    err.code = 'INVALID_DOCX';
    throw err;
  }
  const xml = await readZipEntryWithLimit(docXmlFile, MAX_DOCX_XML_BYTES);
  const maxPages = env.storage.maxPdfPages || 1000;

  return new Promise((resolve, reject) => {
    let aborted = false;
    try {
      const pdfDoc = new PDFDocument({
        size: 'A4',
        margin: 40,
        autoFirstPage: true,
        info: {
          Title: 'Document',
          Creator: 'RMSoftSpeed Print Kiosk',
        },
      });

      let renderedPages = 1;
      pdfDoc.on('pageAdded', () => {
        renderedPages += 1;
        if (renderedPages > maxPages && !aborted) {
          aborted = true;
          const err = new Error(`Document exceeds maximum allowed page limit (${maxPages} pages)`);
          err.statusCode = 422;
          err.code = 'PDF_TOO_MANY_PAGES';
          reject(err);
        }
      });

      const chunks = [];
      pdfDoc.on('data', (c) => {
        if (!aborted) chunks.push(c);
      });
      pdfDoc.on('end', () => {
        if (!aborted) resolve(Buffer.concat(chunks));
      });
      pdfDoc.on('error', (err) => {
        if (!aborted) {
          aborted = true;
          reject(err);
        }
      });

      const bodyMatch = xml.match(/<w:body[^>]*>([\s\S]*?)<\/w:body>/);
      const bodyXml = bodyMatch ? bodyMatch[1] : xml;

      const elementRegex = /(<w:p\b[^>]*>[\s\S]*?<\/w:p>|<w:tbl\b[^>]*>[\s\S]*?<\/w:tbl>)/g;
      let match;
      let hasRenderedSomething = false;

      while (!aborted && (match = elementRegex.exec(bodyXml)) !== null) {
        const block = match[0];

        if (block.startsWith('<w:tbl')) {
          // Table rendering
          const rows = block.match(/<w:tr\b[^>]*>[\s\S]*?<\/w:tr>/g) || [];
          for (const row of rows) {
            const cells = row.match(/<w:tc\b[^>]*>[\s\S]*?<\/w:tc>/g) || [];
            const cellTexts = [];
            for (const cell of cells) {
              const texts = (cell.match(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g) || []).map((t) => {
                const m = t.match(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/);
                return m ? decodeXmlEntities(m[1]) : '';
              });
              cellTexts.push(texts.join(' ').trim());
            }
            if (cellTexts.some((c) => c.length > 0)) {
              pdfDoc.font('Helvetica').fontSize(10);
              pdfDoc.text(cellTexts.join('  |  '), { align: 'left' });
              hasRenderedSomething = true;
            }
          }
          pdfDoc.moveDown(0.5);
        } else if (block.startsWith('<w:p')) {
          // Explicit page break check
          if (block.includes('<w:br w:type="page"/>') || block.includes('<w:lastRenderedPageBreak')) {
            if (hasRenderedSomething) {
              pdfDoc.addPage();
            }
          }

          const pPrMatch = block.match(/<w:pPr\b[^>]*>([\s\S]*?)<\/w:pPr>/);
          const pPr = pPrMatch ? pPrMatch[1] : '';

          let isHeading = false;
          let headingLevel = 0;
          if (/Heading1/i.test(pPr) || /Title/i.test(pPr)) {
            isHeading = true;
            headingLevel = 1;
          } else if (/Heading2/i.test(pPr)) {
            isHeading = true;
            headingLevel = 2;
          } else if (/Heading3/i.test(pPr)) {
            isHeading = true;
            headingLevel = 3;
          }

          let align = 'left';
          if (/<w:jc\b[^>]*w:val="center"/i.test(pPr)) align = 'center';
          else if (/<w:jc\b[^>]*w:val="right"/i.test(pPr)) align = 'right';
          else if (/<w:jc\b[^>]*w:val="both"/i.test(pPr)) align = 'justify';

          const isBullet = /<w:numPr\b/i.test(pPr);

          // Extract runs <w:r>
          const runRegex = /<w:r\b[^>]*>([\s\S]*?)<\/w:r>/g;
          let rMatch;
          const runs = [];

          while ((rMatch = runRegex.exec(block)) !== null) {
            const runContent = rMatch[1];
            const rPrMatch = runContent.match(/<w:rPr\b[^>]*>([\s\S]*?)<\/w:rPr>/);
            const rPr = rPrMatch ? rPrMatch[1] : '';

            const isBold = /<w:b(?:\s|>|\/)/i.test(rPr) && !/<w:b\s+w:val="(?:0|false)"/i.test(rPr);
            const isItalic = /<w:i(?:\s|>|\/)/i.test(rPr) && !/<w:i\s+w:val="(?:0|false)"/i.test(rPr);
            const isUnderline = /<w:u(?:\s|>|\/)/i.test(rPr) && !/<w:u\s+w:val="(?:none|0|false)"/i.test(rPr);

            let sz = null;
            const szMatch = rPr.match(/<w:sz\b[^>]*w:val="(\d+)"/i);
            if (szMatch) {
              sz = Math.round(parseInt(szMatch[1], 10) / 2);
            }

            const textMatches = runContent.match(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g) || [];
            for (const tm of textMatches) {
              const inner = tm.match(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/);
              if (inner) {
                const textVal = decodeXmlEntities(inner[1]);
                runs.push({
                  text: textVal,
                  bold: isBold,
                  italic: isItalic,
                  underline: isUnderline,
                  size: sz,
                });
              }
            }

            if (/<w:br(?:\s|\/|>)/i.test(runContent) && !/<w:br\s+w:type="page"/i.test(runContent)) {
              runs.push({ text: '\n', isLineBreak: true });
            }
          }

          if (runs.length === 0) {
            pdfDoc.moveDown(0.3);
            continue;
          }

          if (isBullet) {
            runs.unshift({ text: '•  ', bold: true });
          }

          let baseFontSize = 11;
          if (isHeading) {
            baseFontSize = headingLevel === 1 ? 18 : headingLevel === 2 ? 14 : 12;
            pdfDoc.moveDown(0.3);
          }

          for (let i = 0; i < runs.length; i++) {
            const run = runs[i];
            const isLast = i === runs.length - 1;

            if (run.isLineBreak) {
              pdfDoc.text('', { continued: !isLast });
              continue;
            }

            let font = 'Helvetica';
            const bold = run.bold || (isHeading && headingLevel <= 2);
            const italic = run.italic;
            if (bold && italic) font = 'Helvetica-BoldOblique';
            else if (bold) font = 'Helvetica-Bold';
            else if (italic) font = 'Helvetica-Oblique';

            const fontSize = run.size || baseFontSize;
            pdfDoc.font(font).fontSize(fontSize);

            pdfDoc.text(run.text, {
              continued: !isLast,
              align: align,
              underline: run.underline,
            });
          }

          if (isHeading) {
            pdfDoc.moveDown(0.4);
          } else {
            pdfDoc.moveDown(0.3);
          }
          hasRenderedSomething = true;
        }
      }

      if (aborted) return;

      if (!hasRenderedSomething) {
        pdfDoc.font('Helvetica').fontSize(12).text('Empty document');
      }

      pdfDoc.end();
    } catch (err) {
      if (!aborted) reject(err);
    }
  });
}

async function convertDocToPdf() {
  const err = new Error(
    'Legacy binary Word (.doc) format is not supported for direct printing. Please save the file as .docx or .pdf and upload again.'
  );
  err.statusCode = 400;
  err.code = 'LEGACY_DOC_UNSUPPORTED';
  throw err;
}

/**
 * Ensures that the uploaded file is in PDF format.
 * If it is an image or Word document, converts it to standard A4 PDF.
 * Returns the final path of the PDF.
 */
async function ensurePdf(filePath, originalName = '', mimeType = '') {
  const buffer = await fsp.readFile(filePath);
  if (buffer.length === 0) {
    const err = new Error('Uploaded file is empty');
    err.statusCode = 400;
    err.code = 'EMPTY_FILE';
    throw err;
  }

  const type = detectFileType(buffer, originalName, mimeType);

  if (type === 'pdf') {
    return filePath;
  }

  logger.info(`[fileConvertService] Converting uploaded file "${originalName}" (${type}) to PDF...`);

  let convertedPdfBuffer = null;
  if (type === 'image') {
    convertedPdfBuffer = await convertImageToPdf(buffer);
  } else if (type === 'docx') {
    convertedPdfBuffer = await convertDocxToPdf(buffer);
  } else if (type === 'doc') {
    convertedPdfBuffer = await convertDocToPdf(buffer);
  } else if (type === 'unsupported_image') {
    const err = new Error(
      'Unsupported image format (WebP/GIF/BMP). Please upload JPEG (.jpg/.jpeg), PNG (.png), DOCX, or PDF.'
    );
    err.statusCode = 400;
    err.code = 'UNSUPPORTED_IMAGE_FORMAT';
    throw err;
  } else {
    const err = new Error(
      'Unsupported file format. Please upload a PDF (.pdf), Word (.docx), or Image (.jpg, .png).'
    );
    err.statusCode = 400;
    err.code = 'INVALID_FILE_TYPE';
    throw err;
  }

  // Write converted PDF to new file and clean up original non-pdf temp file
  const convertedPath = `${filePath}.converted.pdf`;
  await fsp.writeFile(convertedPath, convertedPdfBuffer);
  await fsp.unlink(filePath).catch(() => {});

  logger.info(`[fileConvertService] Successfully converted "${originalName}" to PDF (${convertedPdfBuffer.length} bytes).`);
  return convertedPath;
}

module.exports = {
  detectFileType,
  convertImageToPdf,
  convertDocxToPdf,
  convertDocToPdf,
  ensurePdf,
};

