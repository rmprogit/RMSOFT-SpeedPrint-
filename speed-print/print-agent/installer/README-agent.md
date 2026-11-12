# SPEED PRINT – Local Windows Print Agent Guide

## Prerequisites on Shop Windows PC
1. Node.js 20+ installed (`node -v`).
2. Windows printer drivers installed and verified via `Get-Printer`:
   - `Canon imageRUNNER 2870` (B&W)
   - `Canon PIXMA G3730` (Color)
3. [SumatraPDF](https://www.sumatrapdfreader.org/) installed at `C:\Program Files\SumatraPDF\SumatraPDF.exe` (or set `SUMATRA_PDF_PATH`).

## Registration
1. Log into the SPEED PRINT Admin Dashboard -> **Printers & Agents** -> **Register Print Agent**.
2. Copy the generated one-time `AGENT_TOKEN`.
3. Run:
   ```powershell
   cd print-agent
   npm install
   npm run register
   ```
4. Test interactively:
   ```powershell
   npm start
   ```
5. Inspect local agent status anytime at `http://127.0.0.1:4100/health` (pause via `POST /pause`, resume via `POST /resume`).

## Auto-Start with Windows
Run PowerShell as Administrator:
```powershell
.\installer\install-startup-task.ps1
```
(Recommended over LocalSystem services when Canon queues are installed in a shop desktop session.)

