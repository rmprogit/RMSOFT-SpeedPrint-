const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const mysql = require('mysql2/promise');
const db = require('../config/database');
const env = require('../config/env');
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
  ['cash_counter_auto_print', 'false', 'boolean', 'Auto-print cash counter orders immediately without waiting for staff approval', 1],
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

async function hasIndex(tableName, indexName) {
  const rows = await db.query(
    `SELECT 1 AS ok
     FROM INFORMATION_SCHEMA.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?
     LIMIT 1`,
    [tableName, indexName]
  );
  return rows.length > 0;
}

async function ensureCoreSchemaAndAdminSeed() {
  const coreCheck = await db.query(
    `SELECT COUNT(*) AS cnt
     FROM INFORMATION_SCHEMA.TABLES
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME IN ('users', 'system_settings', 'print_orders', 'print_pricing', 'printers')`
  );

  if (Number(coreCheck[0]?.cnt || 0) < 5) {
    const migrationsDir = path.resolve(__dirname, '../../migrations');
    const connConfig = {
      host: env.db.host,
      port: env.db.port,
      user: env.db.user,
      password: env.db.password,
      database: env.db.database,
      multipleStatements: true,
      timezone: 'Z',
    };
    if (env.db.ssl) {
      connConfig.ssl = {
        rejectUnauthorized: env.db.sslRejectUnauthorized,
        ...(env.db.sslCa ? { ca: env.db.sslCa } : {}),
      };
    }

    const conn = await mysql.createConnection(connConfig);
    try {
      for (const file of ['001_initial_schema.sql', '002_seed_defaults.sql']) {
        const sqlPath = path.join(migrationsDir, file);
        if (fs.existsSync(sqlPath)) {
          const sql = fs.readFileSync(sqlPath, 'utf8');
          await conn.query(sql);
        }
      }
      logger.info('Bootstrapped core SQL schema and default seeds');
    } finally {
      await conn.end();
    }
  }

  const userCountRows = await db.query(`SELECT COUNT(*) AS cnt FROM users`);
  if (Number(userCountRows[0]?.cnt || 0) === 0) {
    const email = (process.env.SEED_ADMIN_EMAIL || '').trim().toLowerCase();
    const password = process.env.SEED_ADMIN_PASSWORD || '';
    if (email && password) {
      const passwordHash = await bcrypt.hash(password, env.auth.bcryptRounds);
      await db.query(
        `INSERT IGNORE INTO users (full_name, email, password_hash, role, is_active)
         VALUES (?, ?, ?, 'super_admin', 1)`,
        ['RMSoftSpeed Administrator', email, passwordHash]
      );
      logger.info('Seeded initial super_admin account from environment', { email });
    }
  }
}

/**
 * Ensures core schema, migration 003/004 tables/columns, stored_documents table, and default settings exist cleanly at boot
 * even if deployed to a fresh database or started without running `npm run migrate`.
 */
const SCHEMA_BOOTSTRAP_VERSION = 'v3';

async function ensureExtendedSchema() {
  try {
    // 1. Auto-seed standard print pricing rules if table was truncated or empty
    const pricingRows = await db.query('SELECT COUNT(*) AS cnt FROM print_pricing').catch(() => [{ cnt: 0 }]);
    if (Number(pricingRows[0]?.cnt || 0) === 0) {
      await db.query(`
        INSERT INTO print_pricing (
          color_mode, sides, paper_size, pricing_unit, unit_price, min_order_amount, discount_percent, is_active
        ) VALUES
        ('bw',    'single', 'A4',     'per_page',  2.00,  0.00, 0.00, 1),
        ('color', 'single', 'A4',     'per_page',  10.00, 0.00, 0.00, 1),
        ('bw',    'double', 'A4',     'per_sheet', 3.00,  0.00, 0.00, 1),
        ('color', 'double', 'A4',     'per_sheet', 15.00, 0.00, 0.00, 1),
        ('bw',    'single', 'Letter', 'per_page',  2.00,  0.00, 0.00, 1),
        ('color', 'single', 'Letter', 'per_page',  10.00, 0.00, 0.00, 1),
        ('bw',    'double', 'Letter', 'per_sheet', 3.00,  0.00, 0.00, 1),
        ('color', 'double', 'Letter', 'per_sheet', 15.00, 0.00, 0.00, 1),
        ('bw',    'single', 'A3',     'per_page',  4.00,  0.00, 0.00, 1),
        ('color', 'single', 'A3',     'per_page',  20.00, 0.00, 0.00, 1),
        ('bw',    'double', 'A3',     'per_sheet', 6.00,  0.00, 0.00, 1),
        ('color', 'double', 'A3',     'per_sheet', 30.00, 0.00, 0.00, 1)
        ON DUPLICATE KEY UPDATE color_mode = VALUES(color_mode)
      `).catch((err) => logger.warn('Failed to seed print pricing', { error: err.message }));
      logger.info('Auto-seeded default print pricing rules');
    }

    try {
      const markerRows = await db.query(
        `SELECT setting_value FROM system_settings WHERE setting_key = 'schema_bootstrap_version' LIMIT 1`
      );
      if (markerRows[0]?.setting_value === SCHEMA_BOOTSTRAP_VERSION) {
        return true;
      }
    } catch {
      // Fresh database or table not yet created; proceed with full bootstrap
    }

    await ensureCoreSchemaAndAdminSeed();

    await Promise.all([
      db.query(`
        CREATE TABLE IF NOT EXISTS stored_documents (
          doc_key VARCHAR(128) NOT NULL,
          kind ENUM('upload', 'processed') NOT NULL,
          mime_type VARCHAR(64) NOT NULL DEFAULT 'application/pdf',
          byte_size INT UNSIGNED NOT NULL,
          sha256 CHAR(64) NOT NULL,
          content LONGBLOB NOT NULL,
          created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (doc_key),
          KEY idx_stored_docs_kind_created (kind, created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `),
      db.query(`
        CREATE TABLE IF NOT EXISTS print_barcodes (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          barcode_code VARCHAR(40) NOT NULL,
          title VARCHAR(120) NOT NULL,
          description VARCHAR(255) NULL,
          barcode_type ENUM('pricing_preset', 'preloaded_job') NOT NULL DEFAULT 'pricing_preset',
          pricing_rule_id BIGINT UNSIGNED NULL,
          assigned_printer_id BIGINT UNSIGNED NULL,
          color_mode ENUM('bw', 'color', 'all') NOT NULL DEFAULT 'bw',
          paper_size ENUM('A4', 'A3', 'Letter') NOT NULL DEFAULT 'A4',
          sides ENUM('single', 'double', 'all') NOT NULL DEFAULT 'single',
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
      `),
    ]);

    const [hasOrderCol, hasAgentCol, hasUserTokenVer, hasReprintJobIdx, hasOrdersPaidIdx, hasOrdersPurgeIdx] =
      await Promise.all([
        hasColumn('print_orders', 'source_barcode_id'),
        hasColumn('printer_agents', 'discovered_printers_json'),
        hasColumn('users', 'token_version'),
        hasIndex('reprint_logs', 'idx_reprint_logs_new_job_id'),
        hasIndex('print_orders', 'idx_orders_payment_paid_at'),
        hasIndex('print_orders', 'idx_orders_purge_status'),
      ]);

    // Execute DDL changes sequentially so partial failure never commits schema_bootstrap_version
    if (!hasOrderCol) {
      await db.query(`
        ALTER TABLE print_orders
        ADD COLUMN source_barcode_id BIGINT UNSIGNED NULL AFTER assigned_printer_id,
        ADD KEY idx_orders_source_barcode (source_barcode_id)
      `);
    }
    if (!hasAgentCol) {
      await db.query(`
        ALTER TABLE printer_agents
        ADD COLUMN discovered_printers_json JSON NULL AFTER app_version
      `);
    }
    if (!hasUserTokenVer) {
      await db.query(`
        ALTER TABLE users
        ADD COLUMN token_version INT UNSIGNED NOT NULL DEFAULT 0 AFTER is_active
      `);
    }
    if (!hasReprintJobIdx) {
      await db.query(`ALTER TABLE reprint_logs ADD KEY idx_reprint_logs_new_job_id (new_job_id)`).catch(() => { });
    }
    if (!hasOrdersPaidIdx) {
      await db.query(`ALTER TABLE print_orders ADD KEY idx_orders_payment_paid_at (payment_status, paid_at)`).catch(() => { });
    }
    if (!hasOrdersPurgeIdx) {
      await db
        .query(`ALTER TABLE print_orders ADD KEY idx_orders_purge_status (document_purged_at, order_status, payment_status)`)
        .catch(() => { });
    }

    await db.query(`ALTER TABLE print_payments MODIFY COLUMN verification_source VARCHAR(64) NULL`).catch(() => { });
    await db
      .query(`ALTER TABLE print_payments MODIFY COLUMN status ENUM('created','authorized','captured','failed','refund_pending','refunded') NOT NULL DEFAULT 'created'`)
      .catch(() => { });
    await db.query(`ALTER TABLE printers MODIFY COLUMN printer_type ENUM('bw', 'color', 'all') NOT NULL`).catch(() => { });
    await db
      .query(`
        ALTER TABLE print_barcodes
        MODIFY COLUMN color_mode ENUM('bw', 'color', 'all') NOT NULL DEFAULT 'bw',
        MODIFY COLUMN sides ENUM('single', 'double', 'all') NOT NULL DEFAULT 'single'
      `)
      .catch(() => { });

    // NEVER overwrite existing setting values (protects live Razorpay keys, UPI VPA, and admin settings!)
    const placeholders = DEFAULT_EXTENDED_SETTINGS.map(() => '(?, ?, ?, ?, ?)').join(', ');
    await db.query(
      `INSERT IGNORE INTO system_settings (setting_key, setting_value, value_type, description, is_public)
       VALUES ${placeholders}`,
      DEFAULT_EXTENDED_SETTINGS.flat()
    );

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

    // Stamp bootstrap version ONLY after all DDL and default inserts succeeded
    await db.query(
      `INSERT INTO system_settings (setting_key, setting_value, value_type, description, is_public)
       VALUES ('schema_bootstrap_version', ?, 'string', 'Internal schema bootstrap marker', 0)
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
      [SCHEMA_BOOTSTRAP_VERSION]
    );

    return true;
  } catch (err) {
    logger.warn('Extended schema bootstrap check skipped/failed', { error: err.message });
    return false;
  }
}

module.exports = {
  ensureExtendedSchema,
};

