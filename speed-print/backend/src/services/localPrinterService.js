const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { promisify } = require('util');
const PDFDocument = require('pdfkit');
const db = require('../config/database');
const env = require('../config/env');
const logger = require('../config/logger');
const { runPowerShell } = require('../utils/psSession');

const execFileAsync = promisify(execFile);

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function mapWindowsPrinterStatus({
  printerStatus,
  detectedErrorState,
  workOffline,
  printerState = null,
  spoolerPrinterStatus = null,
}) {
  const errCode = Number(detectedErrorState || 0);
  const spStatus = spoolerPrinterStatus ? String(spoolerPrinterStatus).trim().toLowerCase() : '';
  const hasStateBit = printerState !== null && printerState !== undefined && Number.isFinite(Number(printerState));
  const stateBits = hasStateBit ? Number(printerState) : 0;
  const spoolerReportsNormal =
    (spStatus === 'normal' || spStatus === 'printing' || spStatus === 'warmingup') &&
    (!hasStateBit || (stateBits & 0x80) === 0);

  if (errCode === 4) return { status: 'paper_out', statusMessage: 'Printer out of paper (Win32 DetectedErrorState=4)' };
  if (errCode === 8) return { status: 'jam', statusMessage: 'Paper jam detected (Win32 DetectedErrorState=8)' };
  if (errCode === 7) return { status: 'error', statusMessage: 'Printer cover/door open (Win32 DetectedErrorState=7)' };
  if (errCode === 6) return { status: 'error', statusMessage: 'Out of toner/ink (Win32 DetectedErrorState=6)' };
  if (errCode === 10) return { status: 'error', statusMessage: 'Printer service requested (Win32 DetectedErrorState=10)' };

  if (workOffline) {
    if (spoolerReportsNormal && (errCode === 0 || errCode === 2)) {
      return { status: 'online', statusMessage: spStatus === 'printing' ? 'Printing' : 'Ready' };
    }
    return { status: 'offline', statusMessage: 'Printer is set to Work Offline in Windows' };
  }

  if (errCode === 9) return { status: 'offline', statusMessage: 'Printer offline (Win32 DetectedErrorState=9)' };

  const st = Number(printerStatus || 0);
  if (st === 1 || st === 8) return { status: 'paused', statusMessage: 'Printer queue is paused' };
  if (st === 7) return { status: 'offline', statusMessage: 'Printer offline' };
  if (st === 2 && spoolerReportsNormal) {
    return { status: 'online', statusMessage: spStatus === 'printing' ? 'Printing' : 'Ready' };
  }
  if (st === 2 || st === 11) return { status: 'error', statusMessage: 'Printer error state' };
  if (st === 3 || st === 4 || st === 5 || st === 6) {
    return { status: 'online', statusMessage: st === 4 ? 'Printing' : 'Ready' };
  }
  if (spoolerReportsNormal) {
    return { status: 'online', statusMessage: spStatus === 'printing' ? 'Printing' : 'Ready' };
  }
  return { status: 'unknown', statusMessage: `Win32 PrinterStatus=${st}` };
}

function extractSupportedPaperSizes(paperNames = []) {
  const found = new Set();
  for (const name of paperNames || []) {
    const n = String(name).toUpperCase();
    if (n.includes('A4')) found.add('A4');
    if (n.includes('A3')) found.add('A3');
    if (n.includes('LETTER')) found.add('Letter');
  }
  return Array.from(found);
}

async function getPrintSettingsMap() {
  const rows = await db.query(
    `SELECT setting_key, setting_value
     FROM system_settings
     WHERE setting_key IN (
       'print_execution_mode', 'direct_spooler_enabled', 'sumatra_pdf_path',
       'default_print_scaling', 'default_print_orientation', 'default_duplex_binding',
       'spool_timeout_seconds', 'auto_discover_printers', 'shop_name'
     )`
  );
  const map = Object.fromEntries(rows.map((r) => [r.setting_key, r.setting_value]));
  return {
    printExecutionMode: map.print_execution_mode || 'hybrid',
    directSpoolerEnabled: String(map.direct_spooler_enabled ?? 'false').toLowerCase() === 'true',
    sumatraPdfPath:
      map.sumatra_pdf_path ||
      process.env.SUMATRA_PDF_PATH ||
      'C:\\Program Files\\SumatraPDF\\SumatraPDF.exe',
    defaultScaling: map.default_print_scaling || 'fit',
    defaultOrientation: map.default_print_orientation || 'auto',
    defaultDuplexBinding: map.default_duplex_binding || 'duplexlong',
    spoolTimeoutMs: Math.max(15000, Number(map.spool_timeout_seconds || 120) * 1000),
    autoDiscoverPrinters: String(map.auto_discover_printers ?? 'true').toLowerCase() === 'true',
    shopName: map.shop_name || 'RMSoftSpeed',
  };
}

function resolveSumatraBinary(configuredPath) {
  const isSafeSumatraPath = (p) => {
    if (!p || typeof p !== 'string') return false;
    const trimmed = p.trim();
    // Reject UNC network paths (\\server\share) and non-Sumatra executables
    if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) return false;
    const base = path.basename(trimmed).toLowerCase();
    return base === 'sumatrapdf.exe';
  };

  const candidates = [
    process.env.SUMATRA_PDF_PATH,
    isSafeSumatraPath(configuredPath) ? configuredPath : null,
    'C:\\Program Files\\SumatraPDF\\SumatraPDF.exe',
    'C:\\Program Files (x86)\\SumatraPDF\\SumatraPDF.exe',
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'SumatraPDF', 'SumatraPDF.exe')
      : null,
  ].filter(Boolean);

  const unique = [...new Set(candidates)];
  for (const p of unique) {
    if (!isSafeSumatraPath(p)) continue;
    try {
      if (fs.existsSync(p)) {
        return { found: true, path: p, candidates: unique };
      }
    } catch {
      // Ignore permission errors on probe paths
    }
  }
  return { found: false, path: unique[0] || '', candidates: unique };
}

function validateWindowsPrinterName(name) {
  const s = String(name || '').trim();
  if (!s || s.length > 200 || /[\r\n\0]/.test(s)) {
    const err = new Error('Invalid Windows printer name');
    err.statusCode = 400;
    err.code = 'INVALID_PRINTER_NAME';
    throw err;
  }
  return s;
}

function psPrinterNamePrelude(windowsPrinterName) {
  const safeName = validateWindowsPrinterName(windowsPrinterName);
  const b64 = Buffer.from(safeName, 'utf8').toString('base64');
  return `$printerName = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}'))`;
}

async function discoverWindowsPrinters() {
  if (process.platform !== 'win32') {
    return {
      supported: false,
      platform: process.platform,
      hostname: os.hostname(),
      printers: [],
      error: `Direct Windows WMI printer discovery requires Windows (current host OS: ${process.platform}). Use a Windows Print Agent on the printer PC.`,
    };
  }

  const psScript = `
$ErrorActionPreference = 'SilentlyContinue'
$wmi = Get-CimInstance -ClassName Win32_Printer
if (-not $wmi) { Write-Output '[]'; return }
$results = @()
foreach ($p in $wmi) {
  $cfg = Get-PrintConfiguration -PrinterName $p.Name
  $gp = Get-Printer -Name $p.Name
  $jobs = @(Get-PrintJob -PrinterName $p.Name)
  $results += [PSCustomObject]@{
    Name = $p.Name
    DriverName = $p.DriverName
    PortName = $p.PortName
    PrinterStatus = $p.PrinterStatus
    PrinterState = $p.PrinterState
    DetectedErrorState = $p.DetectedErrorState
    WorkOffline = [bool]$p.WorkOffline
    SpoolerPrinterStatus = if ($gp) { [string]$gp.PrinterStatus } else { $null }
    Shared = [bool]$p.Shared
    Default = [bool]$p.Default
    Location = $p.Location
    Comment = $p.Comment
    Capabilities = @($p.Capabilities)
    PrinterPaperNames = @($p.PrinterPaperNames)
    JobCount = $jobs.Count
    ConfigColor = if ($cfg) { [bool]$cfg.Color } else { $null }
    ConfigDuplexingMode = if ($cfg) { [string]$cfg.DuplexingMode } else { $null }
    ConfigPaperSize = if ($cfg) { [string]$cfg.PaperSize } else { $null }
  }
}
$results | ConvertTo-Json -Depth 4 -Compress
`;

  try {
    const stdout = await runPowerShell(psScript, 15000);
    const trimmed = (stdout || '').trim();
    if (!trimmed) {
      return {
        supported: true,
        platform: process.platform,
        hostname: os.hostname(),
        printers: [],
        error: null,
      };
    }
    const parsed = JSON.parse(trimmed);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    const printers = list.map((item) => {
      const caps = Array.isArray(item.Capabilities) ? item.Capabilities.map(Number) : [];
      const mapped = mapWindowsPrinterStatus({
        printerStatus: item.PrinterStatus,
        detectedErrorState: item.DetectedErrorState,
        workOffline: item.WorkOffline,
        printerState: item.PrinterState,
        spoolerPrinterStatus: item.SpoolerPrinterStatus,
      });
      const supportsColor =
        typeof item.ConfigColor === 'boolean' ? item.ConfigColor || caps.includes(2) : caps.includes(2);
      const supportsDuplex =
        caps.includes(3) ||
        (item.ConfigDuplexingMode &&
          ['TwoSidedLongEdge', 'TwoSidedShortEdge'].includes(item.ConfigDuplexingMode));
      const paperSizes = extractSupportedPaperSizes(item.PrinterPaperNames);

      return {
        windowsPrinterName: item.Name,
        driverName: item.DriverName || null,
        portName: item.PortName || null,
        status: mapped.status,
        statusMessage: mapped.statusMessage,
        supportsColor: Boolean(supportsColor),
        supportsDuplex: Boolean(supportsDuplex),
        supportedPaperSizes: paperSizes.length > 0 ? paperSizes : ['A4'],
        jobCount: Number(item.JobCount || 0),
        isOsDefault: Boolean(item.Default),
        isShared: Boolean(item.Shared),
        location: item.Location || null,
        capabilities: {
          win32Capabilities: caps,
          paperNames: item.PrinterPaperNames || [],
          configColor: item.ConfigColor,
          configDuplexingMode: item.ConfigDuplexingMode,
          configPaperSize: item.ConfigPaperSize,
        },
      };
    });

    return {
      supported: true,
      platform: process.platform,
      hostname: os.hostname(),
      printers,
      error: null,
    };
  } catch (err) {
    return {
      supported: true,
      platform: process.platform,
      hostname: os.hostname(),
      printers: [],
      error: err.message,
    };
  }
}

async function getSpoolerJobs(windowsPrinterName) {
  if (process.platform !== 'win32') return [];
  const ps = `
$ErrorActionPreference = 'SilentlyContinue'
${psPrinterNamePrelude(windowsPrinterName)}
$jobs = Get-PrintJob -PrinterName $printerName
if ($jobs) {
  $jobs | Select-Object Id, DocumentName, UserName, JobStatus, TotalPages, PagesPrinted, Size, SubmittedTime | ConvertTo-Json -Compress
}
`;
  const stdout = await runPowerShell(ps, 10000);
  const trimmed = (stdout || '').trim();
  if (!trimmed) return [];
  const parsed = JSON.parse(trimmed);
  return Array.isArray(parsed) ? parsed : [parsed];
}

async function getSinglePrinterHealth(windowsPrinterName) {
  if (process.platform !== 'win32') {
    return { status: 'unknown', statusMessage: `Non-Windows host (${process.platform})` };
  }
  const ps = `
$ErrorActionPreference = 'SilentlyContinue'
${psPrinterNamePrelude(windowsPrinterName)}
$p = Get-CimInstance -ClassName Win32_Printer | Where-Object { $_.Name -eq $printerName } | Select-Object -First 1
if ($p) {
  $gp = Get-Printer -Name $p.Name
  [PSCustomObject]@{
    PrinterStatus = $p.PrinterStatus
    PrinterState = $p.PrinterState
    DetectedErrorState = $p.DetectedErrorState
    WorkOffline = [bool]$p.WorkOffline
    SpoolerPrinterStatus = if ($gp) { [string]$gp.PrinterStatus } else { $null }
  } | ConvertTo-Json -Compress
}
`;
  const stdout = await runPowerShell(ps, 10000);
  const trimmed = (stdout || '').trim();
  if (!trimmed) return { status: 'offline', statusMessage: 'Printer not found in Windows Spooler' };
  const data = JSON.parse(trimmed);
  return mapWindowsPrinterStatus({
    printerStatus: data.PrinterStatus,
    detectedErrorState: data.DetectedErrorState,
    workOffline: data.WorkOffline,
    printerState: data.PrinterState,
    spoolerPrinterStatus: data.SpoolerPrinterStatus,
  });
}

async function getSpoolerSnapshot(windowsPrinterName) {
  if (process.platform !== 'win32') {
    return { jobs: [], health: { status: 'unknown', statusMessage: `Non-Windows host (${process.platform})` } };
  }
  const ps = `
$ErrorActionPreference = 'SilentlyContinue'
${psPrinterNamePrelude(windowsPrinterName)}
$jobs = @(Get-PrintJob -PrinterName $printerName | Select-Object Id, DocumentName, UserName, JobStatus, TotalPages, PagesPrinted, Size, SubmittedTime)
$p = Get-CimInstance -ClassName Win32_Printer | Where-Object { $_.Name -eq $printerName } | Select-Object -First 1
$gp = if ($p) { Get-Printer -Name $p.Name } else { $null }
$healthObj = if ($p) {
  [PSCustomObject]@{
    PrinterStatus = $p.PrinterStatus
    PrinterState = $p.PrinterState
    DetectedErrorState = $p.DetectedErrorState
    WorkOffline = [bool]$p.WorkOffline
    SpoolerPrinterStatus = if ($gp) { [string]$gp.PrinterStatus } else { $null }
  }
} else { $null }
[PSCustomObject]@{
  jobs = $jobs
  health = $healthObj
} | ConvertTo-Json -Depth 4 -Compress
`;
  const stdout = await runPowerShell(ps, 10000);
  const trimmed = (stdout || '').trim();
  if (!trimmed) {
    return { jobs: [], health: { status: 'offline', statusMessage: 'Printer not found in Windows Spooler' } };
  }
  const parsed = JSON.parse(trimmed);
  const jobs = Array.isArray(parsed.jobs) ? parsed.jobs : parsed.jobs ? [parsed.jobs] : [];
  const health = parsed.health
    ? mapWindowsPrinterStatus({
      printerStatus: parsed.health.PrinterStatus,
      detectedErrorState: parsed.health.DetectedErrorState,
      workOffline: parsed.health.WorkOffline,
      printerState: parsed.health.PrinterState,
      spoolerPrinterStatus: parsed.health.SpoolerPrinterStatus,
    })
    : { status: 'offline', statusMessage: 'Printer not found in Windows Spooler' };
  return { jobs, health };
}

async function controlWindowsPrinter({ windowsPrinterName, action, spoolerJobId, defaults }) {
  if (process.platform !== 'win32') {
    const err = new Error('Direct Windows spooler control requires Windows host or connected Windows Print Agent.');
    err.statusCode = 501;
    err.code = 'UNSUPPORTED_PLATFORM';
    throw err;
  }

  const prelude = psPrinterNamePrelude(windowsPrinterName);
  let ps = '';

  if (action === 'pause') {
    ps = `${prelude}\nSuspend-Printer -Name $printerName -ErrorAction Stop`;
  } else if (action === 'resume') {
    ps = `${prelude}\n$p = Get-CimInstance -ClassName Win32_Printer | Where-Object { $_.Name -eq $printerName } | Select-Object -First 1\nif ($p -and $p.WorkOffline) { Set-CimInstance -InputObject $p -Property @{ WorkOffline = $false } -ErrorAction SilentlyContinue }\nResume-Printer -Name $printerName -ErrorAction Stop`;
  } else if (action === 'set_online') {
    ps = `${prelude}\n$p = Get-CimInstance -ClassName Win32_Printer | Where-Object { $_.Name -eq $printerName } | Select-Object -First 1\nif ($p) { Set-CimInstance -InputObject $p -Property @{ WorkOffline = $false } -ErrorAction SilentlyContinue }\nResume-Printer -Name $printerName -ErrorAction SilentlyContinue`;
  } else if (action === 'purge') {
    ps = `${prelude}\nGet-PrintJob -PrinterName $printerName -ErrorAction SilentlyContinue | Remove-PrintJob -ErrorAction Stop`;
  } else if (action === 'cancel_job') {
    const jobIdNum = Number(spoolerJobId);
    if (!Number.isInteger(jobIdNum) || jobIdNum <= 0) {
      const err = new Error('Valid numeric spoolerJobId is required to cancel a job');
      err.statusCode = 400;
      throw err;
    }
    ps = `${prelude}\nRemove-PrintJob -PrinterName $printerName -ID ${jobIdNum} -ErrorAction Stop`;
  } else if (action === 'set_defaults') {
    const args = ['-PrinterName $printerName'];
    if (defaults && typeof defaults.color === 'boolean') {
      args.push(`-Color $${defaults.color ? 'true' : 'false'}`);
    }
    if (defaults && ['OneSided', 'TwoSidedLongEdge', 'TwoSidedShortEdge'].includes(defaults.duplexingMode)) {
      args.push(`-DuplexingMode '${defaults.duplexingMode}'`);
    }
    if (defaults && ['A4', 'A3', 'Letter'].includes(defaults.paperSize)) {
      args.push(`-PaperSize '${defaults.paperSize}'`);
    }
    ps = `${prelude}\nSet-PrintConfiguration ${args.join(' ')} -ErrorAction Stop`;
  } else {
    const err = new Error(`Unsupported spooler action: ${action}`);
    err.statusCode = 400;
    throw err;
  }

  await runPowerShell(ps, 15000);
  return { ok: true, action, windowsPrinterName };
}

function buildSumatraArgs({ windowsPrinterName, pdfPath, instructions = {} }) {
  const safePrinter = validateWindowsPrinterName(windowsPrinterName);
  if (safePrinter.startsWith('-')) {
    throw new Error('Printer name cannot start with "-"');
  }
  const safePdf = String(pdfPath || '').trim();
  if (!safePdf || safePdf.startsWith('-')) {
    throw new Error('Invalid PDF path for printing');
  }

  const settings = [];
  const rawCopies = Number(instructions.copies);
  const copies = Number.isFinite(rawCopies) ? Math.min(500, Math.max(1, Math.trunc(rawCopies))) : 1;
  settings.push(`${copies}x`);

  if (instructions.sides === 'double') {
    settings.push(instructions.duplexBinding === 'duplexshort' ? 'duplexshort' : 'duplexlong');
  } else {
    settings.push('simplex');
  }

  settings.push(instructions.colorMode === 'color' ? 'color' : 'monochrome');

  if (instructions.paperSize && ['A4', 'A3', 'Letter', 'Legal'].includes(String(instructions.paperSize))) {
    settings.push(`paper=${instructions.paperSize}`);
  }

  const scaling = ['fit', 'shrink', 'noscale'].includes(instructions.scaling)
    ? instructions.scaling
    : 'fit';
  settings.push(scaling);

  if (['portrait', 'landscape'].includes(instructions.orientation)) {
    settings.push(instructions.orientation);
  }

  if (instructions.paperTray && String(instructions.paperTray).trim().toLowerCase() !== 'auto') {
    const cleanTray = String(instructions.paperTray).replace(/[,;\r\n]/g, '').trim();
    if (cleanTray) settings.push(`bin=${cleanTray}`);
  }

  if (copies > 1 && typeof instructions.collate === 'boolean') {
    settings.push(instructions.collate ? 'collate' : 'nocollate');
  }

  return [
    '-print-to',
    safePrinter,
    '-print-settings',
    settings.join(','),
    '-silent',
    safePdf,
  ];
}

function generateTestPrintPdfBuffer({ shopName = 'RMSoftSpeed', printer, testOptions = {} }) {
  return new Promise((resolve, reject) => {
    const paperSize = ['A4', 'A3', 'Letter'].includes(testOptions.paperSize) ? testOptions.paperSize : 'A4';
    const doc = new PDFDocument({ size: paperSize, margin: 44 });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    doc.fontSize(22).fillColor('#0f172a').text(`${shopName} — HARDWARE TEST PAGE`);
    doc.fontSize(10).fillColor('#475569').text(`Generated at: ${new Date().toLocaleString('en-IN')}`);
    doc.moveDown(0.8);
    doc.moveTo(44, doc.y).lineTo(540, doc.y).strokeColor('#cbd5e1').stroke();
    doc.moveDown(0.8);

    doc.fontSize(11).fillColor('#0f172a');
    doc.text(`Display Name: ${printer.display_name}`);
    doc.text(`Windows Spooler Queue: ${printer.windows_printer_name}`);
    doc.text(`Driver: ${printer.driver_name || 'Auto / System'}`);
    doc.text(`Port: ${printer.port_name || 'Auto'}`);
    doc.text(`Printer Type: ${String(printer.printer_type).toUpperCase()}`);
    doc.text(`Requested Mode: ${String(testOptions.colorMode || printer.printer_type).toUpperCase()}`);
    doc.text(`Requested Paper: ${paperSize} | Sides: ${testOptions.sides || 'single'} | Scaling: ${testOptions.scaling || 'fit'}`);
    doc.moveDown(1);

    if ((testOptions.colorMode || printer.printer_type) === 'color') {
      doc.fontSize(10).fillColor('#0f172a').text('CMYK / RGB Color Calibration Bars:');
      doc.moveDown(0.4);
      const y = doc.y;
      const colors = ['#06b6d4', '#ec4899', '#eab308', '#0f172a', '#2563eb', '#16a34a'];
      colors.forEach((hex, idx) => {
        doc.rect(44 + idx * 78, y, 70, 32).fill(hex);
      });
      doc.y = y + 48;
    }

    doc.fontSize(9.5).fillColor('#334155').text(
      'If this page printed cleanly with sharp margins and expected color/duplex settings, the printer spooler pipeline is verified ready for automated customer print jobs.'
    );
    doc.end();
  });
}

async function trackSpoolerCompletion({
  windowsPrinterName,
  preExistingJobIds,
  timeoutMs = 120000,
  onSpoolerJobDetected,
  printPromise = null,
  signal = null,
  ignoreOfflineStatus = false,
}) {
  const startTime = Date.now();
  let trackedJobId = null;
  let printDone = !printPromise;
  let printErr = null;
  let printFinishedAt = printPromise ? null : startTime;

  if (printPromise) {
    Promise.resolve(printPromise).then(
      () => {
        printDone = true;
        printFinishedAt = Date.now();
      },
      (err) => {
        printDone = true;
        printErr = err;
        printFinishedAt = Date.now();
      }
    );
  }

  const postPrintGraceMs = Math.min(4000, timeoutMs);
  while (Date.now() - startTime < timeoutMs) {
    if (signal?.aborted) {
      return { outcome: 'failed', spoolerJobId: trackedJobId, errorCode: 'ABORTED', errorMessage: 'Spooler tracking aborted' };
    }
    if (printErr && !trackedJobId) {
      throw printErr;
    }

    const jobs = await getSpoolerJobs(windowsPrinterName);
    const created = jobs.find((j) => !preExistingJobIds.has(j.Id));
    if (created) {
      trackedJobId = created.Id;
      if (onSpoolerJobDetected && !signal?.aborted) await onSpoolerJobDetected(trackedJobId, created);
      break;
    }

    if (printDone && printFinishedAt !== null && Date.now() - printFinishedAt >= postPrintGraceMs) {
      break;
    }
    await sleep(200);
  }

  if (!trackedJobId) {
    if (printErr) throw printErr;
    const health = await getSinglePrinterHealth(windowsPrinterName);
    if (health.status !== 'online' && !(ignoreOfflineStatus && health.status === 'offline')) {
      return {
        outcome: 'failed',
        spoolerJobId: null,
        errorCode: `PRINTER_${health.status.toUpperCase()}`,
        errorMessage: `Printer entered ${health.status} state (${health.statusMessage}) and spool job was not confirmed.`,
      };
    }
    if (printDone && !printErr && (health.status === 'online' || (ignoreOfflineStatus && health.status === 'offline'))) {
      return {
        outcome: 'completed',
        spoolerJobId: null,
      };
    }
    return {
      outcome: 'uncertain',
      spoolerJobId: null,
      errorCode: 'SPOOLER_JOB_NOT_OBSERVED',
      errorMessage:
        'Print command exited, but spooler job ID disappeared before observation. Operator verification required.',
    };
  }

  while (Date.now() - startTime < timeoutMs) {
    if (signal?.aborted) {
      return { outcome: 'failed', spoolerJobId: trackedJobId, errorCode: 'ABORTED', errorMessage: 'Spooler tracking aborted' };
    }
    const { jobs, health } = await getSpoolerSnapshot(windowsPrinterName);

    const blockingStates = ignoreOfflineStatus
      ? ['paper_out', 'jam', 'error']
      : ['paper_out', 'jam', 'offline', 'error'];
    if (blockingStates.includes(health.status)) {
      return {
        outcome: 'failed',
        spoolerJobId: trackedJobId,
        errorCode: `PRINTER_${health.status.toUpperCase()}`,
        errorMessage: `Printer hardware/driver error during print: ${health.statusMessage}`,
      };
    }

    const current = jobs.find((j) => j.Id === trackedJobId);
    if (!current) {
      if (!printDone && printPromise) {
        try {
          await printPromise;
        } catch (err) {
          return {
            outcome: 'uncertain',
            spoolerJobId: trackedJobId,
            errorCode: err.code || 'SUMATRA_EXIT_ERROR',
            errorMessage: `Print command exited with error after spooling job #${trackedJobId}: ${err.message}`,
          };
        }
      }
      if (printErr) {
        return {
          outcome: 'uncertain',
          spoolerJobId: trackedJobId,
          errorCode: printErr.code || 'SUMATRA_EXIT_ERROR',
          errorMessage: `Print command exited with error after spooling job #${trackedJobId}: ${printErr.message}`,
        };
      }
      return { outcome: 'completed', spoolerJobId: trackedJobId };
    }

    const jobStatusText = String(current.JobStatus || '');
    const jobErrRe = ignoreOfflineStatus
      ? /error|blocked|userintervention|paperout/i
      : /error|blocked|userintervention|paperout|offline/i;
    if (jobErrRe.test(jobStatusText)) {
      return {
        outcome: 'failed',
        spoolerJobId: trackedJobId,
        errorCode: 'SPOOLER_JOB_ERROR',
        errorMessage: `Windows Spooler reported "${jobStatusText}" for job #${trackedJobId}`,
      };
    }
    if (/printed|complete/i.test(jobStatusText)) {
      if (!printDone && printPromise) {
        try {
          await printPromise;
        } catch (err) {
          return {
            outcome: 'uncertain',
            spoolerJobId: trackedJobId,
            errorCode: err.code || 'SUMATRA_EXIT_ERROR',
            errorMessage: `Print command exited with error after spooling job #${trackedJobId}: ${err.message}`,
          };
        }
      }
      if (printErr) {
        return {
          outcome: 'uncertain',
          spoolerJobId: trackedJobId,
          errorCode: printErr.code || 'SUMATRA_EXIT_ERROR',
          errorMessage: `Print command exited with error after spooling job #${trackedJobId}: ${printErr.message}`,
        };
      }
      return { outcome: 'completed', spoolerJobId: trackedJobId };
    }

    await sleep(350);
  }

  return {
    outcome: 'uncertain',
    spoolerJobId: trackedJobId,
    errorCode: 'SPOOLER_MONITOR_TIMEOUT',
    errorMessage: `Spooler job #${trackedJobId} did not finish within ${Math.round(timeoutMs / 1000)}s; manual check required.`,
  };
}

async function runLocalSumatraPrint({
  windowsPrinterName,
  pdfPath,
  instructions,
  configuredSumatraPath,
  timeoutMs = 120000,
}) {
  if (process.platform !== 'win32') {
    const err = new Error(`Local host printing requires Windows (host is ${process.platform}).`);
    err.code = 'UNSUPPORTED_PLATFORM';
    throw err;
  }

  const sumatra = resolveSumatraBinary(configuredSumatraPath);
  if (!sumatra.found) {
    const err = new Error(
      `SumatraPDF.exe not found (checked: ${sumatra.candidates.join(', ')}). Install SumatraPDF or configure SUMATRA_PDF_PATH.`
    );
    err.code = 'SUMATRA_NOT_INSTALLED';
    throw err;
  }

  const args = buildSumatraArgs({ windowsPrinterName, pdfPath, instructions });
  const { stdout, stderr } = await execFileAsync(sumatra.path, args, {
    timeout: Math.max(30000, Number(timeoutMs || 120000)),
    windowsHide: true,
  });
  return { args, stdout, stderr, sumatraPath: sumatra.path };
}

async function runLocalTestPrint({ printer, testOptions = {} }) {
  const settings = await getPrintSettingsMap();
  const pdfBuf = await generateTestPrintPdfBuffer({
    shopName: settings.shopName,
    printer,
    testOptions,
  });
  const tmpFile = path.join(env.storage.tempDir, `test-print-${printer.id}-${Date.now()}.pdf`);
  await fsp.mkdir(env.storage.tempDir, { recursive: true });
  await fsp.writeFile(tmpFile, pdfBuf);

  try {
    const profile = printer.capabilities_json?.printProfile || {};
    const instructions = {
      copies: 1,
      sides: testOptions.sides || 'single',
      colorMode: testOptions.colorMode || (printer.printer_type === 'color' ? 'color' : 'bw'),
      paperSize: testOptions.paperSize || 'A4',
      scaling: testOptions.scaling || profile.scaling || settings.defaultScaling || 'fit',
      orientation: testOptions.orientation || profile.orientation || settings.defaultOrientation || 'auto',
      duplexBinding: profile.duplexBinding || settings.defaultDuplexBinding || 'duplexlong',
      paperTray: profile.paperTray || '',
    };
    const res = await runLocalSumatraPrint({
      windowsPrinterName: printer.windows_printer_name,
      pdfPath: tmpFile,
      instructions,
      configuredSumatraPath: settings.sumatraPdfPath,
    });
    return { ok: true, mode: 'local_host', args: res.args, sumatraPath: res.sumatraPath };
  } finally {
    await fsp.unlink(tmpFile).catch(() => { });
  }
}

async function getPrintDiagnostics() {
  const settings = await getPrintSettingsMap();
  const sumatra = resolveSumatraBinary(settings.sumatraPdfPath);

  let qpdfInstalled = false;
  let qpdfVersion = null;
  try {
    const { stdout } = await execFileAsync(env.bins.qpdf, ['--version'], { timeout: 5000 });
    qpdfInstalled = true;
    qpdfVersion = (stdout || '').split('\n')[0].trim();
  } catch {
    qpdfInstalled = false;
  }

  let spoolerAccessible = false;
  let spoolerError = null;
  let localPrinterCount = 0;
  if (process.platform === 'win32') {
    const disc = await discoverWindowsPrinters();
    spoolerAccessible = !disc.error;
    spoolerError = disc.error;
    localPrinterCount = disc.printers.length;
  } else {
    spoolerError = `Host OS is ${process.platform}; local Windows Spooler disabled.`;
  }

  return {
    platform: process.platform,
    hostname: os.hostname(),
    nodeVersion: process.version,
    settings,
    sumatra,
    qpdf: { installed: qpdfInstalled, version: qpdfVersion, bin: env.bins.qpdf },
    spooler: {
      accessible: spoolerAccessible,
      localPrinterCount,
      error: spoolerError,
    },
  };
}

module.exports = {
  mapWindowsPrinterStatus,
  extractSupportedPaperSizes,
  getPrintSettingsMap,
  resolveSumatraBinary,
  discoverWindowsPrinters,
  getSpoolerJobs,
  getSinglePrinterHealth,
  getSpoolerSnapshot,
  controlWindowsPrinter,
  buildSumatraArgs,
  generateTestPrintPdfBuffer,
  trackSpoolerCompletion,
  runLocalSumatraPrint,
  runLocalTestPrint,
  getPrintDiagnostics,
};

