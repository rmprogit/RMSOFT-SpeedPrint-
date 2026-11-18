const db = require('../config/database');

async function listPrinters({ onlyEnabled = false } = {}) {
  const sql = onlyEnabled
    ? `SELECT * FROM printers WHERE is_enabled = 1 ORDER BY printer_type ASC, is_default DESC, id ASC`
    : `SELECT * FROM printers ORDER BY printer_type ASC, is_default DESC, id ASC`;
  const rows = await db.query(sql);
  return rows.map(normalizePrinterRow);
}

function normalizePrinterRow(row) {
  if (!row) return null;
  let paperSizes = row.supported_paper_sizes;
  if (typeof paperSizes === 'string') {
    try {
      paperSizes = JSON.parse(paperSizes);
    } catch {
      paperSizes = [];
    }
  }
  let capabilities = row.capabilities_json;
  if (typeof capabilities === 'string') {
    try {
      capabilities = JSON.parse(capabilities);
    } catch {
      capabilities = null;
    }
  }
  return {
    ...row,
    supports_color: Boolean(row.supports_color),
    supports_duplex: Boolean(row.supports_duplex),
    is_enabled: Boolean(row.is_enabled),
    is_default: Boolean(row.is_default),
    supported_paper_sizes: Array.isArray(paperSizes) ? paperSizes : [],
    capabilities_json: capabilities,
  };
}

/**
 * Selects the strict matching printer for the requested colorMode, paperSize, and sides.
 * Never silently substitutes a B&W printer for Color or forces unsupported duplex/paper size.
 */
async function selectPrinterForJob({ colorMode, paperSize, sides, preferredPrinterId = null, conn = null }) {
  const execQuery = async (sql, params = []) =>
    conn ? (await conn.execute(sql, params))[0] : db.query(sql, params);

  let rows;
  if (colorMode === 'color') {
    rows = await execQuery(
      `SELECT * FROM printers
       WHERE printer_type IN ('color', 'all') AND is_enabled = 1
       ORDER BY (id = ?) DESC, (printer_type = 'color') DESC, is_default DESC, id ASC`,
      [Number(preferredPrinterId) || 0]
    );
  } else {
    // Query all enabled printers ordered by B&W -> All -> Color fallback so offline/incapable B&W falls back to online Color
    rows = await execQuery(
      `SELECT * FROM printers
       WHERE is_enabled = 1
       ORDER BY (id = ?) DESC, (printer_type = 'bw') DESC, (printer_type = 'all') DESC, is_default DESC, id ASC`,
      [Number(preferredPrinterId) || 0]
    );
  }
  const candidates = rows.map(normalizePrinterRow);

  if (candidates.length === 0) {
    const err = new Error(`No enabled ${colorMode === 'color' ? 'Color' : 'Black & White'} printer is configured.`);
    err.statusCode = 503;
    err.code = 'NO_PRINTER_AVAILABLE';
    throw err;
  }

  const unhealthyStatuses = new Set(['offline', 'paper_out', 'jam', 'error', 'paused']);
  const onlineOrReady = candidates.filter((p) => {
    if (p.status === 'offline' && Boolean(p.capabilities_json?.printProfile?.ignoreOfflineStatus)) {
      return true;
    }
    return !unhealthyStatuses.has(p.status);
  });

  if (onlineOrReady.length === 0) {
    const reasons = candidates.map((p) => `${p.display_name}: ${p.status}${p.status_message ? ` (${p.status_message})` : ''}`).join('; ');
    const err = new Error(`Target printer unavailable (${reasons})`);
    err.statusCode = 503;
    err.code = 'PRINTER_OFFLINE_OR_ERROR';
    throw err;
  }

  const colorCapable = onlineOrReady.filter((p) =>
    colorMode === 'color' ? Boolean(p.supports_color) : true
  );
  if (colorCapable.length === 0) {
    const err = new Error('Selected Color printer does not report color capability in its driver.');
    err.statusCode = 400;
    err.code = 'COLOR_NOT_SUPPORTED';
    throw err;
  }

  const paperCapable = colorCapable.filter((p) => p.supported_paper_sizes.includes(paperSize));
  if (paperCapable.length === 0) {
    const printerNames = colorCapable.map((p) => p.display_name).join(', ');
    const err = new Error(`Paper size ${paperSize} is not supported by ${printerNames}.`);
    err.statusCode = 400;
    err.code = 'PAPER_SIZE_NOT_SUPPORTED';
    throw err;
  }

  if (sides === 'double') {
    const duplexCapable = paperCapable.filter((p) => p.supports_duplex);
    if (duplexCapable.length === 0) {
      const printerNames = paperCapable.map((p) => p.display_name).join(', ');
      const err = new Error(`Double-sided printing is not supported by ${printerNames}. Please select Single Side.`);
      err.statusCode = 400;
      err.code = 'DUPLEX_NOT_SUPPORTED';
      throw err;
    }
    return duplexCapable[0];
  }

  return paperCapable[0];
}

module.exports = {
  listPrinters,
  normalizePrinterRow,
  selectPrinterForJob,
};

