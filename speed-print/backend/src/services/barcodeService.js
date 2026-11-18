const env = require('../config/env');
const { generateToken } = require('../utils/crypto');

function formatDateYyyymmdd(date = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: env.shopTimezone || 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date);
    const yyyy = parts.find((p) => p.type === 'year')?.value;
    const mm = parts.find((p) => p.type === 'month')?.value;
    const dd = parts.find((p) => p.type === 'day')?.value;
    if (yyyy && mm && dd) return `${yyyy}${mm}${dd}`;
  } catch {
    // Fallback to local calendar parts if timezone unsupported
  }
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
  const prefix = `SP${dateStr}`;

  // Atomic upsert eliminates ER_DUP_ENTRY race on first two concurrent orders of a new day
  await conn.execute(
    `INSERT INTO system_settings (setting_key, setting_value, value_type, description, is_public)
     VALUES (?, '0', 'number', ?, 0)
     ON DUPLICATE KEY UPDATE setting_key = VALUES(setting_key)`,
    [seqKey, `Atomic daily order sequence for ${dateStr}`]
  );

  // Lock the guaranteed-existing sequence row inside the transaction
  const [rows] = await conn.execute(
    'SELECT id, setting_value FROM system_settings WHERE setting_key = ? FOR UPDATE',
    [seqKey]
  );

  let currentSeq = Number(rows[0]?.setting_value || 0);
  if (currentSeq === 0) {
    // Inspect existing max numeric tail for this date in case of reset (supports > 9999/day)
    const [existingMax] = await conn.execute(
      `SELECT MAX(CAST(SUBSTRING(order_number, ?) AS UNSIGNED)) AS max_tail
       FROM print_orders
       WHERE order_number LIKE ?`,
      [prefix.length + 1, `${prefix}%`]
    );
    const maxTail = Number(existingMax[0]?.max_tail || 0);
    if (maxTail > currentSeq) {
      currentSeq = maxTail;
    }
  }

  const nextSeq = currentSeq + 1;
  await conn.execute('UPDATE system_settings SET setting_value = ? WHERE id = ?', [
    String(nextSeq),
    rows[0].id,
  ]);

  return `${prefix}${String(nextSeq).padStart(4, '0')}`;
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

