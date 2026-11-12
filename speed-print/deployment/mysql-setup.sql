-- Run as MySQL root to provision dedicated least-privilege Speed Print database user
CREATE DATABASE IF NOT EXISTS speed_print CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS 'speedprint'@'127.0.0.1' IDENTIFIED BY 'CHANGE_ME_STRONG_DB_PASSWORD';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, REFERENCES ON speed_print.* TO 'speedprint'@'127.0.0.1';
FLUSH PRIVILEGES;

