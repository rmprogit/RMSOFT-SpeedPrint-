# SPEED PRINT – System Architecture

## Overview
SPEED PRINT is a production-grade automated self-service PDF printing management system engineered for real print shop operations.

```
[Customer Phone / Kiosk Browser]
        │  HTTPS + CSRF + Session Cookie
        ▼
[Express.js API + Static Frontend] ◄────► [MySQL 8 (InnoDB + Transactions)]
   │         ▲        │
   │         │        └──► [Private Storage: storage/uploads, processed, invoices]
   │         │
   │         └── Razorpay Checkout + Verified Webhook (HMAC-SHA256)
   │
   └──► [WebSocket (/ws/print-agent) + HTTPS Polling API]
               │
               ▼
     [Local Windows Print Agent] (Shop Windows PC)
        ├── Inspects real Win32_Printer & PrintConfiguration
        ├── Downloads & verifies SHA-256 checksum
        ├── Spools via SumatraPDF CLI
        └── Tracks Windows Print Spooler queue (Get-PrintJob)
               │
               ├──► Canon imageRUNNER 2870 (B&W Queue)
               └──► Canon PIXMA G3730 (Color Queue)
```

## Core Design Principles
1. **Strict Payment-Before-Print Invariant**: Print queue entries (`print_queue` and `print_jobs`) are created ONLY inside the atomic MySQL transaction that records a verified captured payment (`callback`, `webhook`, or `reconcile`).
2. **Zero Floating-Point Money Math**: All pricing and tax arithmetic runs in exact integer paise in Node.js (`src/utils/money.js`) and persists to `DECIMAL(10, 2)` columns in MySQL.
3. **Server-Side Authoritative Page Extraction**: Requested page ranges are extracted into `storage/processed/` before payment capture and checksummed (`SHA-256`), ensuring the Windows Print Agent downloads and prints ONLY the paid pages.
4. **Hardware-Truth Print Agent**: The Local Windows Print Agent queries `Win32_Printer` and `Get-PrintConfiguration` to verify driver capabilities (`Duplex`, `Color`, `PaperSizes`) and tracks `Get-PrintJob` in the Windows Print Spooler rather than assuming CLI exit code 0 equals physical ink-on-paper.
5. **Private Storage & Retention**: Customer PDFs are stored outside web roots and streamed strictly to authorized kiosk sessions or claimed print agents, then purged automatically by `retentionService`.

