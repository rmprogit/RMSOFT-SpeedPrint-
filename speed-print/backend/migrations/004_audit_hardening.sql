-- Migration 004: Security, Performance & Schema Alignment Hardening
-- Aligns SQL migrations with runtime schemaBootstrapService (v3).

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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Add users.token_version for immediate JWT revocation on logout/password reset
SET @has_token_ver := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'token_version'
);
SET @sql_token_ver := IF(
  @has_token_ver = 0,
  'ALTER TABLE users ADD COLUMN token_version INT UNSIGNED NOT NULL DEFAULT 0 AFTER is_active',
  'SELECT 1'
);
PREPARE stmt_tv FROM @sql_token_ver;
EXECUTE stmt_tv;
DEALLOCATE PREPARE stmt_tv;

-- Expand verification_source and status (adds refund_pending lock state)
ALTER TABLE print_payments
  MODIFY COLUMN verification_source VARCHAR(64) NULL,
  MODIFY COLUMN status ENUM('created','authorized','captured','failed','refund_pending','refunded') NOT NULL DEFAULT 'created';

-- Composite indexes for reporting, retention sweeps, and reprint status tracking
SET @has_idx_reprint := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'reprint_logs' AND INDEX_NAME = 'idx_reprint_logs_new_job_id'
);
SET @sql_idx_reprint := IF(@has_idx_reprint = 0, 'ALTER TABLE reprint_logs ADD KEY idx_reprint_logs_new_job_id (new_job_id)', 'SELECT 1');
PREPARE stmt_r FROM @sql_idx_reprint; EXECUTE stmt_r; DEALLOCATE PREPARE stmt_r;

SET @has_idx_paid := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'print_orders' AND INDEX_NAME = 'idx_orders_payment_paid_at'
);
SET @sql_idx_paid := IF(@has_idx_paid = 0, 'ALTER TABLE print_orders ADD KEY idx_orders_payment_paid_at (payment_status, paid_at)', 'SELECT 1');
PREPARE stmt_p FROM @sql_idx_paid; EXECUTE stmt_p; DEALLOCATE PREPARE stmt_p;

SET @has_idx_purge := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'print_orders' AND INDEX_NAME = 'idx_orders_purge_status'
);
SET @sql_idx_purge := IF(@has_idx_purge = 0, 'ALTER TABLE print_orders ADD KEY idx_orders_purge_status (document_purged_at, order_status, payment_status)', 'SELECT 1');
PREPARE stmt_u FROM @sql_idx_purge; EXECUTE stmt_u; DEALLOCATE PREPARE stmt_u;

INSERT IGNORE INTO system_settings (setting_key, setting_value, value_type, description, is_public) VALUES
('cash_counter_auto_print', 'false', 'boolean', 'Auto-print cash counter orders immediately without waiting for staff approval', 1);
