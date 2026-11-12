# SPEED PRINT – Automated Barcode PDF Printing Management System

Production-ready self-service PDF printing system featuring a mobile-first Customer Kiosk, Enterprise Admin Dashboard, MySQL 8 transactional schema, Razorpay payment & webhook verification, Code 128 + QR barcode management, and a Windows Print Spooler Agent.

## Project Layout
- `frontend/customer/` – Customer Kiosk UI (`index.html`) + QR Order Tracker (`track.html`)
- `frontend/admin/` – Enterprise Admin Dashboard (`/admin/`)
- `backend/` – Node.js / Express REST API, WebSocket hub, MySQL 8 migrations, tests
- `print-agent/` – Local Windows Print Agent (SumatraPDF + Win32 Spooler verification)
- `storage/` – Private PDF & invoice directories (never mounted publicly)
- `documentation/` – Architecture, ER diagram, Database, API, Security, Printer docs
- `deployment/` – Nginx config, PM2 ecosystem, MySQL setup, HTTPS guide

## Quick Start

### 1. Database Setup (MySQL 8)
```sql
SOURCE deployment/mysql-setup.sql;
```
Copy `.env.example` to `.env` in `speed-print/` and configure `DB_*`, `JWT_*`, and `RAZORPAY_*` keys.

### 2. Install & Migrate Backend
```bash
cd backend
npm install
npm run migrate
npm run seed
npm start
```
- Customer Kiosk: `http://localhost:4000/`
- Admin Dashboard: `http://localhost:4000/admin/` (log in with `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD` from `.env`)

### 3. Setup Windows Print Agent (on Shop PC)
1. Install SumatraPDF (`C:\Program Files\SumatraPDF\SumatraPDF.exe`).
2. In Admin Dashboard -> **Printers & Agents**, register an agent and copy the one-time `AGENT_TOKEN`.
3. Configure and start the agent:
```powershell
cd print-agent
npm install
npm run register
npm start
```
To auto-start on Windows logon: run `.\installer\install-startup-task.ps1` as Administrator.

### 4. Automated Testing
```bash
cd backend
npm run test:unit
npm run test:integration   # Requires MySQL 8 connection in env (creates speed_print_test)
npm run test:load          # Concurrent load test against running server

cd ../print-agent
npm test
```

