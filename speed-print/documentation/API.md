# SPEED PRINT – REST API Reference

Base URL: `/api`

## Authentication
| Method | Endpoint | Auth | Description |
|---|---|---|---|
| POST | `/api/auth/login` | Public (rate-limited) | Email/password login -> JWT & user permissions |
| GET | `/api/auth/me` | Admin JWT | Current authenticated user profile |
| POST | `/api/auth/logout` | Admin JWT | Logs logout event |

## Customer Kiosk
| Method | Endpoint | Auth | Description |
|---|---|---|---|
| GET | `/api/customer/session` | Public | Issues HTTP-only session + CSRF cookie, returns pricing, settings, printer status |
| POST | `/api/customer/session/reset` | Session + CSRF | Rotates session cookie to isolate consecutive kiosk customers |
| POST | `/api/customer/upload-pdf` | Session + CSRF | Multipart `pdf` upload, ClamAV scan, PDF inspection, page count |
| GET | `/api/customer/documents/:documentToken/preview` | Matching Session | Streams PDF for PDF.js preview (`nosniff`, `no-store`) |
| POST | `/api/print/calculate-price` | Session | Authoritative price breakdown & printer capability check |

## Razorpay Payments & Orders
| Method | Endpoint | Auth | Description |
|---|---|---|---|
| POST | `/api/payment/create-order` | Session + CSRF | Extracts pages, calculates total, creates Razorpay order |
| POST | `/api/payment/verify` | Session + CSRF | Verifies HMAC signature, generates `SP...` barcode, queues print job |
| POST | `/api/payment/failed` | Session + CSRF | Records cancelled/failed checkout attempt |
| POST | `/api/payment/webhook` | Razorpay HMAC | Raw-body webhook handler (`payment.captured`, `order.paid`, `payment.failed`) |
| GET | `/api/orders/:orderId` | Session or `?token=` | Live order status, barcode, QR payload, print job steps |
| GET | `/api/orders/:orderId/invoice` | Session, `?token=`, or Admin JWT | Downloads generated Tax Invoice PDF |

## Local Windows Print Agent
| Method | Endpoint | Auth | Description |
|---|---|---|---|
| POST | `/api/print-agent/heartbeat` | Agent Bearer | Reports local Windows printer statuses/capabilities |
| GET | `/api/print-agent/jobs` | Agent Bearer | Fetches queued jobs for verified paid orders |
| POST | `/api/print-agent/jobs/:jobId/claim` | Agent Bearer | Atomically claims a pending job |
| GET | `/api/print-agent/jobs/:jobId/file` | Agent Bearer (claiming agent) | Streams processed PDF with `X-File-Checksum` |
| POST | `/api/print-agent/jobs/:jobId/status` | Agent Bearer | Reports `downloading`, `spooling`, `printing`, `completed`, `failed`, `uncertain` |

## Admin Dashboard (RBAC Protected)
- `GET /api/admin/dashboard`
- `GET /api/admin/orders` | `GET /api/admin/orders/:orderId` | `GET /api/admin/orders/barcode/:barcodeValue`
- `POST /api/admin/orders/:orderId/reprint`
- `POST /api/admin/jobs/:jobId/recover`
- `GET /api/admin/printers` | `POST /api/admin/printers` | `PUT /api/admin/printers/:id` | `POST /api/admin/printers/test`
- `GET /api/admin/agents` | `POST /api/admin/agents` | `POST /api/admin/agents/:id/:action` (`pause|resume|revoke`)
- `GET /api/admin/pricing` | `PUT /api/admin/pricing/:id` | `PUT /api/admin/settings`
- `GET /api/admin/payments` | `POST /api/admin/payments/:id/refund`
- `GET /api/admin/reports` | `GET /api/admin/reports/export?format=xlsx|pdf`
- `GET /api/admin/audit-logs?type=admin|login|reprint|payment|print_failures`

