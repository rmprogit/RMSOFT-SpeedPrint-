const fs = require('fs');
const { execFile } = require('child_process');
const { promisify } = require('util');
const config = require('../config/agentConfig');

const execFileAsync = promisify(execFile);

const ALLOWED_PAPER_SIZES = ['A4', 'A3', 'Letter', 'Legal'];

function buildSumatraArgs({ windowsPrinterName, pdfPath, instructions = {} }) {
  if (
    typeof windowsPrinterName !== 'string' ||
    !windowsPrinterName.trim() ||
    windowsPrinterName.trim().startsWith('-') ||
    /[\x00-\x1F\x7F]/.test(windowsPrinterName)
  ) {
    const err = new Error('Invalid windowsPrinterName for SumatraPDF');
    err.code = 'INVALID_PRINTER_NAME';
    throw err;
  }

  if (
    typeof pdfPath !== 'string' ||
    !pdfPath.trim() ||
    pdfPath.trim().startsWith('-') ||
    /[\x00-\x1F\x7F]/.test(pdfPath)
  ) {
    const err = new Error('Invalid pdfPath for SumatraPDF');
    err.code = 'INVALID_PDF_PATH';
    throw err;
  }

  const rawCopies = instructions.copies === undefined ? 1 : instructions.copies;
  const copies = Number(rawCopies);
  if (
    typeof rawCopies === 'boolean' ||
    rawCopies === null ||
    String(rawCopies).trim() === '' ||
    !Number.isInteger(copies) ||
    copies < 1 ||
    copies > 500
  ) {
    const err = new Error(`Invalid copies value for SumatraPDF: ${instructions.copies}`);
    err.code = 'INVALID_COPIES';
    throw err;
  }

  const settings = [];
  settings.push(`${copies}x`);

  if (instructions.sides === 'double') {
    settings.push(instructions.duplexBinding === 'duplexshort' ? 'duplexshort' : 'duplexlong');
  } else {
    settings.push('simplex');
  }

  settings.push(instructions.colorMode === 'color' ? 'color' : 'monochrome');

  const paperSize = ALLOWED_PAPER_SIZES.includes(instructions.paperSize)
    ? instructions.paperSize
    : 'A4';
  settings.push(`paper=${paperSize}`);

  const scaling = ['fit', 'shrink', 'noscale'].includes(instructions.scaling)
    ? instructions.scaling
    : 'fit';
  settings.push(scaling);

  if (['portrait', 'landscape'].includes(instructions.orientation)) {
    settings.push(instructions.orientation);
  }

  if (instructions.paperTray && String(instructions.paperTray).trim().toLowerCase() !== 'auto') {
    const safeTray = String(instructions.paperTray)
      .replace(/[^A-Za-z0-9 _.-]/g, '')
      .trim()
      .slice(0, 64);
    if (safeTray) {
      settings.push(`bin=${safeTray}`);
    }
  }

  if (copies > 1 && typeof instructions.collate === 'boolean') {
    settings.push(instructions.collate ? 'collate' : 'nocollate');
  }

  return [
    '-print-to',
    windowsPrinterName,
    '-print-settings',
    settings.join(','),
    '-silent',
    pdfPath,
  ];
}

async function runSumatraPrint({ windowsPrinterName, pdfPath, instructions }) {
  if (!fs.existsSync(config.sumatraPdfPath)) {
    const err = new Error(
      `SumatraPDF CLI binary not found at "${config.sumatraPdfPath}". Install SumatraPDF or configure SUMATRA_PDF_PATH.`
    );
    err.code = 'SUMATRA_NOT_INSTALLED';
    throw err;
  }

  const args = buildSumatraArgs({ windowsPrinterName, pdfPath, instructions });
  const timeoutMs = Number(config.spoolTimeoutMs) > 0 ? Number(config.spoolTimeoutMs) : 120000;
  const { stdout, stderr } = await execFileAsync(config.sumatraPdfPath, args, {
    timeout: timeoutMs,
    windowsHide: true,
  });
  return { args, stdout, stderr };
}

module.exports = {
  ALLOWED_PAPER_SIZES,
  buildSumatraArgs,
  runSumatraPrint,
};
