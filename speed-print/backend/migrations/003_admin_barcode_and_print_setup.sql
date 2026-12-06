-- ============================================================================
-- SPEED PRINT - Migration 003:
--   1. Admin Pricing & Payment Barcodes (print_barcodes)
--   2. Discovered Printers JSON on printer_agents
--   3. Source Barcode tracking on print_orders
--   4. Counter Verification enum on print_payments
--   5. Production Print Setup & Payment Gateway system_settings defaults
-- ============================================================================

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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

SET @has_src_barcode := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'print_orders' AND COLUMN_NAME = 'source_barcode_id'
);
SET @sql_src_barcode := IF(
  @has_src_barcode = 0,
  'ALTER TABLE print_orders ADD COLUMN source_barcode_id BIGINT UNSIGNED NULL AFTER assigned_printer_id',
  'SELECT 1'
);
PREPARE stmt_sb FROM @sql_src_barcode;
EXECUTE stmt_sb;
DEALLOCATE PREPARE stmt_sb;

SET @has_idx_src_barcode := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'print_orders' AND INDEX_NAME = 'idx_orders_source_barcode'
);
SET @sql_idx_src_barcode := IF(
  @has_idx_src_barcode = 0,
  'ALTER TABLE print_orders ADD KEY idx_orders_source_barcode (source_barcode_id)',
  'SELECT 1'
);
PREPARE stmt_sb_idx FROM @sql_idx_src_barcode;
EXECUTE stmt_sb_idx;
DEALLOCATE PREPARE stmt_sb_idx;

SET @has_disc_printers := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'printer_agents' AND COLUMN_NAME = 'discovered_printers_json'
);
SET @sql_disc_printers := IF(
  @has_disc_printers = 0,
  'ALTER TABLE printer_agents ADD COLUMN discovered_printers_json JSON NULL AFTER app_version',
  'SELECT 1'
);
PREPARE stmt_dp FROM @sql_disc_printers;
EXECUTE stmt_dp;
DEALLOCATE PREPARE stmt_dp;

ALTER TABLE print_payments
  MODIFY COLUMN verification_source VARCHAR(64) NULL;

INSERT INTO system_settings (setting_key, setting_value, value_type, description, is_public) VALUES
('print_execution_mode', 'hybrid', 'string', 'Print execution mode: agent_only, hybrid, or direct_local', 0),
('direct_spooler_enabled', 'false', 'boolean', 'Allow backend host PC to execute Windows print jobs directly when no Print Agent is connected', 0),
('sumatra_pdf_path', 'C:\\Program Files\\SumatraPDF\\SumatraPDF.exe', 'string', 'Absolute path to SumatraPDF.exe on Windows print host', 0),
('default_print_scaling', 'fit', 'string', 'Default PDF page scaling (fit, shrink, noscale)', 0),
('default_print_orientation', 'auto', 'string', 'Default PDF orientation (auto, portrait, landscape)', 0),
('default_duplex_binding', 'duplexlong', 'string', 'Default duplex edge binding (duplexlong, duplexshort)', 0),
('spool_timeout_seconds', '120', 'number', 'Seconds to monitor Windows Spooler before marking job uncertain', 0),
('auto_discover_printers', 'true', 'boolean', 'Automatically discover installed OS printers during diagnostics/heartbeat', 0),
('razorpay_key_id', '', 'string', 'Razorpay public Key ID configured via Admin Settings', 0),
('razorpay_key_secret_enc', '', 'string', 'Encrypted Razorpay Key Secret stored in DB', 0),
('razorpay_webhook_secret_enc', '', 'string', 'Encrypted Razorpay Webhook Secret stored in DB', 0),
('cash_counter_enabled', 'true', 'boolean', 'Enable pay-by-cash at shop counter with staff confirmation', 1),
('upi_fallback_enabled', 'false', 'boolean', 'Enable merchant UPI QR fallback with counter payment confirmation', 1),
('upi_vpa', '', 'string', 'Merchant UPI VPA ID (e.g. shop@upi) for fallback QR', 1),
('upi_merchant_name', 'RMSoftSpeed', 'string', 'Merchant display name on UPI QR', 1)
ON DUPLICATE KEY UPDATE
  setting_key = VALUES(setting_key);

