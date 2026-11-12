# SPEED PRINT – Automated Testing & Verification Report

## Executed Automated Tests (All Verified)

### 1. Backend Unit & HTTP Security Suite (`npm run test:unit`)
- **Result**: **7 / 7 PASSED** (`0 failed`, `0 skipped`)
- Covered assertions:
  1. **Monetary Integer Paise Math** (`src/utils/money.js`): Exact decimal parsing, GST half-up rounding, zero IEEE-754 drift.
  2. **Page Range Parser** (`src/utils/pageRange.js`): `all`, ranges/lists (`1-3, 5, 8-10, 2`), bounds rejection, descending/malformed rejection.
  3. **Pricing Engine** (`src/services/pricingService.js`): Per-page vs per-sheet pricing, physical sheets calculation (`ceil(pages/2) * copies`), copy multiplication, discount, minimum order adjustment, and GST.
  4. **PDF Inspection & Extraction** (`src/services/pdfService.js`): Real multi-page PDF parsing with `pdf-lib`, `%PDF-` magic header check rejecting spoofed files, exact page-range extraction, and SHA-256 verification.
  5. **Razorpay Signatures** (`src/services/razorpayService.js`): Constant-time HMAC-SHA256 verification for checkout signatures and raw webhook payloads.
  6. **Role-Based Permissions** (`src/services/authService.js`): `super_admin`, `admin`, `operator`, `auditor` permission checks.
  7. **HTTP Security & Routes** (`tests/unit/httpSecurityAndRoutes.test.js`): Storage URL isolation (`/storage/*` returns `404`), Helmet CSP/`X-Content-Type-Options: nosniff`, `/api/health`, `/api/qr.svg`, unauthenticated admin `401`, revoked print-agent `403`, and webhook raw-body HMAC check (`401` on invalid, `200` on valid).

### 2. Local Windows Print Agent Suite (`print-agent` -> `npm test`)
- **Result**: **5 / 5 PASSED** (`0 failed`, `0 skipped`)
- Covered assertions:
  1. **Printer & Driver Capability Validation** (`src/printer/printerSelector.js`): Rejects duplex on non-duplex color printer (`Canon PIXMA G3730`), rejects missing printer without silent substitution.
  2. **Win32 Error Code Mapping** (`src/printer/capabilityInspector.js`): Maps `paper_out`, `jam`, `offline`, `paused`, and `online` accurately.
  3. **SumatraPDF Argument Construction** (`src/printer/sumatraRunner.js`): Verifies `-print-to`, `-print-settings`, `-silent` switches.
  4. **Crash Recovery Idempotency** (`src/queue/jobProcessor.js`): Reports interrupted mid-spool jobs as `uncertain` (`requiresManualRecovery: true`) rather than blindly re-printing.
  5. **File Checksum Verification** (`src/services/checksumService.js`): Detects modified/corrupted PDF downloads before spooling.

### 3. Live MySQL 8 End-to-End Integration Suite (`npm run test:integration`)
- **Database**: Remote Aiven Cloud MySQL 8 over TLS (`speed_print_test` schema)
- **Result**: **1 / 1 PASSED** (`24.2s`, `0 failed`, `0 skipped`)
- Covered assertions:
  - JWT login & RBAC denial checks (`operator` blocked from pricing edits, `auditor` blocked from reprints)
  - Print agent registration, bearer auth, and printer heartbeat updates
  - PDF upload, page counting, non-PDF rejection, private storage isolation, cross-session preview blocking
  - Printer duplex capability rejection on `Canon PIXMA G3730`
  - Backend Razorpay order creation (no secret exposure), invalid signature rejection (no queue created), valid HMAC verification generating `SPYYYYMMDDXXXX` barcode + single print job
  - Duplicate `/api/payment/verify` and duplicate Razorpay `payment.captured` webhook (`X-Razorpay-Event-Id`) idempotency (zero duplicate print jobs)
  - Print agent atomic job claim (`409` on concurrent second claim), SHA-256 download verification, job status completion
  - Admin barcode scan lookup, authorized reprint audit logging, and immediate `403` rejection after agent revocation

### 4. Live Concurrent Kiosk Load Test (`tests/load/runLoadSuite.js`)
- **Result**: **10 / 10 concurrent customer workflows PASSED** (`0 failed`, `3168ms` total elapsed, `3034ms` avg flow)
- Live HTTP probes: `/api/health` -> `200`, `/` (Customer Kiosk) -> `200`, `/admin/` (Admin Dashboard) -> `200`.

### 5. Database Migrations & Seed (`rmspeedprint`)
- Applied `001_initial_schema.sql` and `002_seed_defaults.sql` to `rmspeedprint`.
- Seeded initial `super_admin` (`admin@speedprint.local`).

## Remaining Production Prerequisites
1. **Razorpay Keys**: Set `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, and `RAZORPAY_WEBHOOK_SECRET` in `.env` before live payments.
2. **Shop PC Windows Hardware**: Install `SumatraPDF.exe`, attach/verify `Canon imageRUNNER 2870` and `Canon PIXMA G3730` queues, register the Print Agent in Admin Dashboard, and run a Test Print + ₹1 Razorpay Test Mode order.
3. **Optional Security/PDF Binaries**: Install `qpdf` and `ClamAV` (`CLAMSCAN_ENABLED=true`) if desired on the host server.
4. **Rotate Default Admin Password**: Log in to `/admin/` and update credentials / `.env` secrets before shop launch.
