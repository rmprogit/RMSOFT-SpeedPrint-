# SPEED PRINT – Windows Printer Integration & Driver Guide

## Target Printers
1. **Black & White Queue**: `Canon imageRUNNER 2870`
   - Driver capability verified via `Win32_Printer` + `Get-PrintConfiguration`.
   - Typically supports A4/A3/Letter; automatic duplex depends on whether the Finisher/Duplex Unit is installed and enabled under Windows *Printer Properties -> Device Settings*.
2. **Color Queue**: `Canon PIXMA G3730`
   - Inkjet color printer supporting A4/Letter. Does **not** support automatic duplex hardware (`supports_duplex = 0` by default) or A3 media.

## Driver Name Matching
The Print Agent discovers exact Windows queue names via `Get-CimInstance Win32_Printer`.
Ensure `printers.windows_printer_name` in the Admin Dashboard matches the Windows Printer Name **verbatim** (e.g., if Windows installed it as `Canon G3070 series`, update the printer record in Admin Dashboard -> Printers -> Edit).

## Reliability & Uncertainty Recovery
- The agent validates **Color**, **Duplex**, and **PaperSize** support before submitting to SumatraPDF CLI. Mismatches fail explicitly without silently printing wrong settings or substituting printers.
- After SumatraPDF runs, `windowsSpooler.js` polls `Get-PrintJob` and `Win32_Printer.DetectedErrorState` (Paper Out = 4, Jam = 8, Door Open = 7, Offline = 9).
- If a job's spooler state is ambiguous (timeout or agent crash mid-spool), it transitions to **`uncertain`** (`requires_manual_recovery = 1`) so an operator verifies physical output in Admin Dashboard before confirming completion or retrying.

