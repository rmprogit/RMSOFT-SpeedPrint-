const env = require('../config/env');
const { generateToken } = require('../utils/crypto');

function formatDateYyyymmdd(date = new Date()) {
  // Use local shop calendar date or IST (+05:30) / configurable; standard Date UTC/local parts:
  const yyyy = String(date.getFullYear());
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${yyyy}${mm}${dd}`;
}

/**
 * Generates an atomic, collision-free daily sequential order number / barcode:
 * Example: SP202611110001
 * Must be called inside an open MySQL transaction.
 */
async function generateNextOrderBarcodeInTx(conn, now = new Date()) {
  const dateStr = formatDateYyyymmdd(now);
  const seqKey = `daily_order_seq_${dateStr}`;

  // Lock row if present
  const [rows] = await conn.execute(
    'SELECT id, setting_value FROM system_settings WHERE setting_key = ? FOR UPDATE',
    [seqKey]
  );

  let nextSeq = 1;
  if (rows.length === 0) {
    // Also inspect existing max order_number for this date in case of reset
    const prefix = `SP${dateStr}`;
    const [existingMax] = await conn.execute(
      `SELECT order_number FROM print_orders WHERE order_number LIKE ? ORDER BY order_number DESC LIMIT 1`,
      [`${prefix}%`]
    );
    if (existingMax.length > 0 && existingMax[0].order_number) {
      const tail = Number(existingMax[0].order_number.slice(prefix.length)) || 0;
      nextSeq = tail + 1;
    }
    await conn.execute(
      `INSERT INTO system_settings (setting_key, setting_value, value_type, description, is_public)
       VALUES (?, ?, 'number', ?, 0)`,
      [seqKey, String(nextSeq), `Atomic daily order sequence for ${dateStr}`]
    );
  } else {
    nextSeq = Number(rows[0].setting_value || 0) + 1;
    await conn.execute('UPDATE system_settings SET setting_value = ? WHERE id = ?', [
      String(nextSeq),
      rows[0].id,
    ]);
  }

  return `SP${dateStr}${String(nextSeq).padStart(4, '0')}`;
}

async function createBarcodeRecordInTx(conn, { orderId, barcodeValue }) {
  const [existing] = await conn.execute(
    'SELECT * FROM barcode_records WHERE order_id = ? LIMIT 1',
    [orderId]
  );
  if (existing.length > 0) {
    return existing[0];
  }

  const trackingToken = generateToken(24);
  const qrPayload = `${env.appBaseUrl}/track.html?code=${encodeURIComponent(barcodeValue)}&token=${encodeURIComponent(trackingToken)}`;

  await conn.execute(
    `INSERT INTO barcode_records (order_id, barcode_value, barcode_format, qr_payload, tracking_token)
     VALUES (?, ?, 'CODE128', ?, ?)`,
    [orderId, barcodeValue, qrPayload, trackingToken]
  );

  const [created] = await conn.execute('SELECT * FROM barcode_records WHERE order_id = ? LIMIT 1', [orderId]);
  return created[0];
}

module.exports = {
  formatDateYyyymmdd,
  generateNextOrderBarcodeInTx,
  createBarcodeRecordInTx,
};

