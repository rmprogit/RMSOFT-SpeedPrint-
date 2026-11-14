const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const JSZip = require('jszip');
const fileConvertService = require('../../src/services/fileConvertService');
const pdfService = require('../../src/services/pdfService');

test('fileConvertService detects and converts Images, Word DOCX, and preserves PDFs', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'convert-test-'));

  await t.test('detectFileType accurately identifies formats', () => {
    assert.equal(fileConvertService.detectFileType(Buffer.from('%PDF-1.4\n'), 'file.pdf'), 'pdf');
    assert.equal(
      fileConvertService.detectFileType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), 'photo.jpg', 'image/jpeg'),
      'image'
    );
    assert.equal(
      fileConvertService.detectFileType(Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'pic.png', 'image/png'),
      'image'
    );
    assert.equal(
      fileConvertService.detectFileType(Buffer.from('PK\x03\x04'), 'doc.docx'),
      'docx'
    );
  });

  await t.test('converts PNG image into valid A4 PDF', async () => {
    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64'
    );
    const pngPath = path.join(tmpDir, 'test.png');
    await fsp.writeFile(pngPath, tinyPng);

    const pdfPath = await fileConvertService.ensurePdf(pngPath, 'test.png', 'image/png');
    assert.ok(pdfPath.endsWith('.converted.pdf'));
    assert.ok(fs.existsSync(pdfPath));

    const meta = await pdfService.inspectPdf(pdfPath);
    assert.equal(meta.pageCount, 1);
    assert.equal(meta.detectedPaperSize, 'A4');
    await fsp.unlink(pdfPath);
  });

  await t.test('converts Word DOCX into valid A4 PDF with headings and text', async () => {
    const zip = new JSZip();
    const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>
        <w:p>
          <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
          <w:r><w:rPr><w:b/><w:sz w:val="32"/></w:rPr><w:t>Unit Test Document</w:t></w:r>
        </w:p>
        <w:p>
          <w:r><w:t>Sample paragraph text for testing docx to pdf conversion.</w:t></w:r>
        </w:p>
      </w:body>
    </w:document>`;
    zip.file('word/document.xml', xml);
    const docxBuf = await zip.generateAsync({ type: 'nodebuffer' });
    const docxPath = path.join(tmpDir, 'test.docx');
    await fsp.writeFile(docxPath, docxBuf);

    const pdfPath = await fileConvertService.ensurePdf(docxPath, 'test.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    assert.ok(pdfPath.endsWith('.converted.pdf'));
    assert.ok(fs.existsSync(pdfPath));

    const meta = await pdfService.inspectPdf(pdfPath);
    assert.equal(meta.pageCount, 1);
    assert.equal(meta.detectedPaperSize, 'A4');
    await fsp.unlink(pdfPath);
  });

  await t.test('preserves valid PDF without conversion', async () => {
    // Generate a minimal valid PDF
    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64'
    );
    const initialPdf = await fileConvertService.convertImageToPdf(tinyPng);
    const originalPdfPath = path.join(tmpDir, 'original.pdf');
    await fsp.writeFile(originalPdfPath, initialPdf);

    const resultPath = await fileConvertService.ensurePdf(originalPdfPath, 'original.pdf', 'application/pdf');
    assert.equal(resultPath, originalPdfPath);
    await fsp.unlink(originalPdfPath);
  });

  await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
});

