const db = require('../config/database');
const logger = require('../config/logger');

const DEFAULT_EXTENDED_SETTINGS = [
  ['print_execution_mode', 'hybrid', 'string', 'Print execution mode: agent_only, hybrid, or direct_local', 0],
  ['direct_spooler_enabled', 'false', 'boolean', 'Allow backend host PC to execute Windows print jobs directly when no Print Agent is connected', 0],
  ['sumatra_pdf_path', 'C:\\Program Files\\SumatraPDF\\SumatraPDF.exe', 'string', 'Absolute path to SumatraPDF.exe on Windows print host', 0],
  ['default_print_scaling', 'fit', 'string', 'Default PDF page scaling (fit, shrink, noscale)', 0],
  ['default_print_orientation', 'auto', 'string', 'Default PDF orientation (auto, portrait, landscape)', 0],
  ['default_duplex_binding', 'duplexlong', 'string', 'Default duplex edge binding (duplexlong, duplexshort)', 0],
  ['spool_timeout_seconds', '120', 'number', 'Seconds to monitor Windows Spooler before marking job uncertain', 0],
  ['auto_discover_printers', 'true', 'boolean', 'Automatically discover installed OS printers during diagnostics/heartbeat', 0],
  ['razorpay_key_id', '', 'string', 'Razorpay public Key ID configured via Admin Settings', 0],
  ['razorpay_key_secret_enc', '', 'string', 'Encrypted Razorpay Key Secret stored in DB', 0],
  ['razorpay_webhook_secret_enc', '', 'string', 'Encrypted Razorpay Webhook Secret stored in DB', 0],
  ['cash_counter_enabled', 'true', 'boolean', 'Enable pay-by-cash at shop counter with staff confirmation', 1],
  ['upi_fallback_enabled', 'false', 'boolean', 'Enable merchant UPI QR fallback with counter payment confirmation', 1],
  ['upi_vpa', '', 'string', 'Merchant UPI VPA ID (e.g. shop@upi) for fallback QR', 1],
  ['upi_merchant_name', 'RMSoftSpeed', 'string', 'Merchant display name on UPI QR', 1],
];

async function hasColumn(tableName, columnName) {
  const rows = await db.query(
    `SELECT 1 AS ok
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?
     LIMIT 1`,
    [tableName, columnName]
  );
  return rows.length > 0;
}

/**
 * Ensures migration 003 tables, columns, and default settings exist cleanly at boot
 * even if the operator restarted the server without running `npm run migrate`.
 */
async function ensureExtendedSchema() {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS print_barcodes (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        barcode_code VARCHAR(40) NOT NULL,
        title VARCHAR(120) NOT NULL,
        description VARCHAR(255) NULL,
        barcode_type ENUM('pricing_preset', 'preloaded_job') NOT NULL DEFAULT 'pricing_preset',
        pricing_rule_id BIGINT UNSIGNED NULL,
        assigned_printer_id BIGINT UNSIGNED NULL,
        color_mode ENUM('bw', 'color') NOT NULL DEFAULT 'bw',
        paper_size ENUM('A4', 'A3', 'Letter') NOT NULL DEFAULT 'A4',
        sides ENUM('single', 'double') NOT NULL DEFAULT 'single',
        copies INT UNSIGNED NOT NULL DEFAULT 1,
        allow_customer_config TINYINT(1) NOT NULL DEFAULT 0,
        custom_unit_price DECIMAL(10, 2) NULL,
        fixed_amount DECIMAL(10, 2) NULL,
        auto_print_on_pay TINYINT(1) NOT NULL DEFAULT 1,
        order_id BIGINT UNSIGNED NULL,
        print_options_json JSON NULL,
        is_active TINYINT(1) NOT NULL DEFAULT 1,
        max_uses INT UNSIGNED NULL,
        use_count INT UNSIGNED NOT NULL DEFAULT 0,
        scan_count INT UNSIGNED NOT NULL DEFAULT 0,
        expires_at DATETIME NULL,
        created_by BIGINT UNSIGNED NULL,
        last_used_at DATETIME NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY uk_print_barcodes_code (barcode_code),
        KEY idx_print_barcodes_active (is_active, barcode_type),
        CONSTRAINT fk_pb_pricing FOREIGN KEY (pricing_rule_id) REFERENCES print_pricing(id) ON DELETE SET NULL,
        CONSTRAINT fk_pb_printer FOREIGN KEY (assigned_printer_id) REFERENCES printers(id) ON DELETE SET NULL,
        CONSTRAINT fk_pb_order FOREIGN KEY (order_id) REFERENCES print_orders(id) ON DELETE SET NULL,
        CONSTRAINT fk_pb_created_by FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    if (!(await hasColumn('print_orders', 'source_barcode_id'))) {
      await db.query(`
        ALTER TABLE print_orders
        ADD COLUMN source_barcode_id BIGINT UNSIGNED NULL AFTER assigned_printer_id,
        ADD KEY idx_orders_source_barcode (source_barcode_id)
      `);
    }

    if (!(await hasColumn('printer_agents', 'discovered_printers_json'))) {
      await db.query(`
        ALTER TABLE printer_agents
        ADD COLUMN discovered_printers_json JSON NULL AFTER app_version
      `);
    }

    await db.query(`
      ALTER TABLE print_payments
      MODIFY COLUMN verification_source ENUM('callback', 'webhook', 'reconcile', 'admin_counter') NULL
    `).catch(() => { });

    for (const [k, v, t, d, pub] of DEFAULT_EXTENDED_SETTINGS) {
      await db.query(
        `INSERT IGNORE INTO system_settings (setting_key, setting_value, value_type, description, is_public)
         VALUES (?, ?, ?, ?, ?)`,
        [k, v, t, d, pub]
      );
    }

    await db.query(
      `UPDATE system_settings
       SET setting_value = 'RMSoftSpeed'
       WHERE setting_key IN ('shop_name', 'upi_merchant_name') AND UPPER(TRIM(setting_value)) = 'SPEED PRINT'`
    );
    await db.query(
      `UPDATE system_settings
       SET setting_value = 'RMSoftSpeed Kiosk Center'
       WHERE setting_key = 'shop_address' AND LOWER(TRIM(setting_value)) = 'speed print kiosk center'`
    );
  } catch (err) {
    logger.warn('Extended schema bootstrap check skipped/failed', { error: err.message });
  }
}

module.exports = {
  ensureExtendedSchema,
};

