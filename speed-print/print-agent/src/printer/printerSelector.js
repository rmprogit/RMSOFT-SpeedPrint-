/**
 * Strictly validates that the exact configured Windows printer exists, is healthy,
 * and supports the job's color, duplex, and paper size instructions.
 * Never silently substitutes a different printer.
 */
function validatePrinterAndCapabilities(job, discoveredPrinters) {
  const instructions = job.instructions || {};
  const targetQueueName = job.windowsPrinterName || instructions.windowsPrinterName;

  if (!targetQueueName) {
    return {
      ok: false,
      errorCode: 'MISSING_PRINTER_NAME',
      errorMessage: 'Job instructions missing windowsPrinterName',
    };
  }

  const matched = discoveredPrinters.find(
    (p) => p.windowsPrinterName.trim().toLowerCase() === targetQueueName.trim().toLowerCase()
  );

  if (!matched) {
    return {
      ok: false,
      errorCode: 'PRINTER_NOT_INSTALLED',
      errorMessage: `Configured Windows printer "${targetQueueName}" is not installed on this PC. Never substituting another printer.`,
    };
  }

  const allowOfflineBypass = Boolean(instructions.ignoreOfflineStatus);
  if (matched.status !== 'online' && !(allowOfflineBypass && matched.status === 'offline')) {
    return {
      ok: false,
      errorCode: `PRINTER_${matched.status.toUpperCase()}`,
      errorMessage: `Printer "${matched.windowsPrinterName}" is ${matched.status}: ${matched.statusMessage || 'Unavailable'}`,
    };
  }

  if (instructions.colorMode === 'color' && !matched.supportsColor) {
    return {
      ok: false,
      errorCode: 'CAPABILITY_MISMATCH_COLOR',
      errorMessage: `Driver for "${matched.windowsPrinterName}" reports no color capability for a Color print job.`,
    };
  }

  if (instructions.sides === 'double' && !matched.supportsDuplex) {
    return {
      ok: false,
      errorCode: 'CAPABILITY_MISMATCH_DUPLEX',
      errorMessage: `Driver for "${matched.windowsPrinterName}" does not support automatic duplex printing.`,
    };
  }

  if (
    instructions.paperSize &&
    Array.isArray(matched.supportedPaperSizes) &&
    !matched.supportedPaperSizes.includes(instructions.paperSize)
  ) {
    return {
      ok: false,
      errorCode: 'CAPABILITY_MISMATCH_PAPER',
      errorMessage: `Driver for "${matched.windowsPrinterName}" does not report support for paper size ${instructions.paperSize}.`,
    };
  }

  const copies = Number(instructions.copies || 0);
  if (!Number.isInteger(copies) || copies < 1 || copies > 500) {
    return {
      ok: false,
      errorCode: 'INVALID_COPIES_INSTRUCTION',
      errorMessage: `Invalid copy count in job instructions: ${instructions.copies}`,
    };
  }

  return { ok: true, printer: matched };
}

module.exports = {
  validatePrinterAndCapabilities,
};

