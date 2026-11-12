# SPEED PRINT – Security Controls & Hardening Guide

1. **Private File Storage**: `storage/uploads`, `storage/processed`, `storage/invoices`, and `storage/temp` reside outside static HTTP mounts. Uploaded PDFs are stored under UUID filenames and accessible only to the originating session cookie or the Print Agent that claimed the job.
2. **Strict File & Malware Validation**: Uploads enforce `.pdf` extension, `application/pdf` MIME, `50 MB` limit, `%PDF-` magic header check, structural parsing (`qpdf --check` + `pdf-lib`), encryption rejection, and optional ClamAV (`CLAMSCAN_ENABLED=true` with `clamdscan`).
3. **Razorpay Integrity**: Secret keys never leave the backend. Checkout signatures and raw webhook bodies are verified via constant-time `HMAC-SHA256` comparisons. Duplicate webhooks and replay events are blocked by `payment_webhook_events.event_id` uniqueness and transactional row locking (`FOR UPDATE`).
4. **Authentication & RBAC**: Passwords hashed with `bcryptjs` (12 rounds), brute-force account lockout (5 failures -> 15 min lock), JWT access tokens, granular role-permission enforcement (`super_admin`, `admin`, `operator`, `auditor`), and revocable SHA-256-hashed Print Agent bearer credentials.
5. **Transport & Web Protections**: Helmet CSP, rate limiting on auth/upload/payment endpoints, double-submit CSRF cookie validation, parameterized SQL queries (`mysql2` prepared statements), and automated temporary/completed file retention cleanup.

