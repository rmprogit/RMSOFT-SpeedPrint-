const fs = require('fs');
const { execFile } = require('child_process');
const { promisify } = require('util');
const config = require('../config/agentConfig');

const execFileAsync = promisify(execFile);

function buildSumatraArgs({ windowsPrinterName, pdfPath, instructions = {} }) {
  const settings = [];
  const copies = Math.max(1, Number(instructions.copies || 1));
  settings.push(`${copies}x`);

  if (instructions.sides === 'double') {
    settings.push(instructions.duplexBinding === 'duplexshort' ? 'duplexshort' : 'duplexlong');
  } else {
    settings.push('simplex');
  }

  settings.push(instructions.colorMode === 'color' ? 'color' : 'monochrome');

  if (instructions.paperSize) {
    settings.push(`paper=${instructions.paperSize}`);
  }

  const scaling = ['fit', 'shrink', 'noscale'].includes(instructions.scaling)
    ? instructions.scaling
    : 'fit';
  settings.push(scaling);

  if (['portrait', 'landscape'].includes(instructions.orientation)) {
    settings.push(instructions.orientation);
  }

  if (instructions.paperTray && String(instructions.paperTray).trim().toLowerCase() !== 'auto') {
    settings.push(`bin=${String(instructions.paperTray).replace(/,/g, '')}`);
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
  const { stdout, stderr } = await execFileAsync(config.sumatraPdfPath, args, {
    timeout: 60000,
    windowsHide: true,
  });
  return { args, stdout, stderr };
}

module.exports = {
  buildSumatraArgs,
  runSumatraPrint,
};
