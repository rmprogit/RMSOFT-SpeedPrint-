-- Run as MySQL root to provision separated least-privilege Speed Print database accounts:
--   1. speedprint_app      : Runtime application account (DML only: SELECT, INSERT, UPDATE, DELETE)
--   2. speedprint_migrator : Schema migration account (DDL + DML, used ONLY during deployments)
--
-- IMPORTANT: Never use a static default password.
-- Before sourcing this file, generate two distinct strong random passwords (>= 24 chars, e.g. `openssl rand -base64 32`)
-- and set them in your MySQL root session:
--
--   SET @RUNTIME_PASSWORD  = '<STRONG_RANDOM_RUNTIME_PASSWORD>';
--   SET @MIGRATOR_PASSWORD = '<STRONG_RANDOM_MIGRATOR_PASSWORD>';
--   SOURCE deployment/mysql-setup.sql;

CREATE DATABASE IF NOT EXISTS speed_print CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- 1. Least-privilege runtime account (NO DDL privileges)
SET @sql_create_runtime = CONCAT(
  'CREATE USER IF NOT EXISTS ''speedprint_app''@''127.0.0.1'' IDENTIFIED BY ',
  QUOTE(@RUNTIME_PASSWORD)
);
PREPARE stmt_runtime FROM @sql_create_runtime;
EXECUTE stmt_runtime;
DEALLOCATE PREPARE stmt_runtime;

GRANT SELECT, INSERT, UPDATE, DELETE ON speed_print.* TO 'speedprint_app'@'127.0.0.1';

-- 2. Separate schema migration account (with DDL privileges for migrations only)
SET @sql_create_migrator = CONCAT(
  'CREATE USER IF NOT EXISTS ''speedprint_migrator''@''127.0.0.1'' IDENTIFIED BY ',
  QUOTE(@MIGRATOR_PASSWORD)
);
PREPARE stmt_migrator FROM @sql_create_migrator;
EXECUTE stmt_migrator;
DEALLOCATE PREPARE stmt_migrator;

GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, REFERENCES, DROP ON speed_print.* TO 'speedprint_migrator'@'127.0.0.1';

FLUSH PRIVILEGES;

