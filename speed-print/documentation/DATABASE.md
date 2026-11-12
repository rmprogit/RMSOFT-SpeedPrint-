# SPEED PRINT – Database Schema Documentation (MySQL 8)

## Conventions
- Engine: `InnoDB`, Charset: `utf8mb4`, Collation: `utf8mb4_unicode_ci`.
- Monetary values: `DECIMAL(10, 2)` (stored alongside `DECIMAL(5, 2)` rates for GST and discounts).
- Timestamps: `created_at` and `updated_at` on all 16 domain tables.
- Transactional locking: `SELECT ... FOR UPDATE` protects barcode sequence generation, payment finalization, and agent job claiming.

## Tables Summary
1. `users`: Admin, super_admin, operator, and auditor accounts with bcrypt hashes and brute-force lockout counters.
2. `customers`: Ephemeral kiosk session records and optional customer receipt contact info.
3. `printers`: Configured physical shop printers (`windows_printer_name`, `printer_type`, capabilities JSON, live status).
4. `printer_agents`: Shop PC Print Agent device registrations (`token_hash`, `status`: `active|paused|revoked`, heartbeat).
5. `print_pricing`: Configurable rates keyed uniquely by `(color_mode, sides, paper_size)` supporting `per_page` and `per_sheet` units.
6. `print_orders`: Order master record storing specs, monetary totals, payment status, print lifecycle status, and `order_number` (`SPYYYYMMDDXXXX`).
7. `print_order_items`: Uploaded PDF metadata, private storage paths, original/processed SHA-256 checksums, malware scan status.
8. `print_payments`: Razorpay order/payment IDs, signature, capture status, verification source, and refund tracking.
9. `payment_webhook_events`: Raw webhook audit log keyed by unique `event_id` for replay/duplicate webhook idempotency.
10. `print_queue`: Scheduled print queue entries guarded by unique `idempotency_key` (`initial:<order>:<item>` or `reprint:<id>:<item>`).
11. `print_jobs`: Dispatched jobs assigned to an agent, tracking `spooler_job_id`, error details, and `requires_manual_recovery`.
12. `barcode_records`: Unique Code 128 barcode (`SPYYYYMMDDXXXX`), QR URL payload, tracking token, and counter scan metrics.
13. `print_logs`: Granular lifecycle and spooler diagnostic logs per job/printer/agent.
14. `reprint_logs`: Authorized reprint audit trail linking original job, new job, reason, approving user, and payment verification flag.
15. `admin_activity_logs`: Immutable security audit trail of logins, permission denials, pricing edits, refunds, and barcode scans.
16. `system_settings`: Shop configuration (GST, discounts, minimum order, retention timers, and atomic daily sequence counters).

See [ER_DIAGRAM.md](ER_DIAGRAM.md) for visual entity relationships.

