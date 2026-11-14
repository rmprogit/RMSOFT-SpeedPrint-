const logger = require('../services/logger');
const { runPowerShell } = require('./psSession');

/**
 * Maps Win32_Printer PrinterStatus & DetectedErrorState codes into Speed Print status enums.
 */
function mapWindowsPrinterStatus({ printerStatus, detectedErrorState, workOffline }) {
  if (workOffline) {
    return { status: 'offline', statusMessage: 'Printer is set to Work Offline in Windows' };
  }
  // DetectedErrorState codes (Win32_Printer):
  // 0=Unknown, 1=Other, 2=NoError, 3=LowPaper, 4=NoPaper, 5=LowToner, 6=NoToner, 7=DoorOpen, 8=Jammed, 9=Offline, 10=ServiceRequested
  const errCode = Number(detectedErrorState || 0);
  if (errCode === 4) return { status: 'paper_out', statusMessage: 'Printer out of paper (Win32 DetectedErrorState=4)' };
  if (errCode === 8) return { status: 'jam', statusMessage: 'Paper jam detected (Win32 DetectedErrorState=8)' };
  if (errCode === 7) return { status: 'error', statusMessage: 'Printer cover/door open (Win32 DetectedErrorState=7)' };
  if (errCode === 6) return { status: 'error', statusMessage: 'Out of toner/ink (Win32 DetectedErrorState=6)' };
  if (errCode === 9) return { status: 'offline', statusMessage: 'Printer offline (Win32 DetectedErrorState=9)' };
  if (errCode === 10) return { status: 'error', statusMessage: 'Printer service requested (Win32 DetectedErrorState=10)' };

  const st = Number(printerStatus || 0);
  if (st === 1 || st === 8) return { status: 'paused', statusMessage: 'Printer queue is paused' };
  if (st === 7) return { status: 'offline', statusMessage: 'Printer offline' };
  if (st === 2 || st === 11) return { status: 'error', statusMessage: 'Printer error state' };
  if (st === 3 || st === 4 || st === 5 || st === 6) {
    return { status: 'online', statusMessage: st === 4 ? 'Printing' : 'Ready' };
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

function mapRawWmiPrinterItem(item) {
  const caps = Array.isArray(item.Capabilities) ? item.Capabilities.map(Number) : [];
  const mapped = mapWindowsPrinterStatus({
    printerStatus: item.PrinterStatus,
    detectedErrorState: item.DetectedErrorState,
    workOffline: item.WorkOffline,
  });

  // Win32_Printer.Capabilities: 2 = Color Printing, 3 = Duplex Printing
  const supportsColor =
    typeof item.ConfigColor === 'boolean' ? item.ConfigColor || caps.includes(2) : caps.includes(2);
  const supportsDuplex =
    caps.includes(3) ||
    (item.ConfigDuplexingMode &&
      ['OneSided', 'TwoSidedLongEdge', 'TwoSidedShortEdge'].includes(item.ConfigDuplexingMode));

  const paperSizes = extractSupportedPaperSizes(item.PrinterPaperNames);

  return {
    windowsPrinterName: item.Name,
    driverName: item.DriverName || null,
    portName: item.PortName ? String(item.PortName).slice(0, 120) : null,
    status: mapped.status,
    statusMessage: mapped.statusMessage,
    supportsColor: Boolean(supportsColor),
    supportsDuplex: Boolean(supportsDuplex),
    supportedPaperSizes: paperSizes.length > 0 ? paperSizes : ['A4'],
    capabilities: {
      win32Capabilities: caps,
      paperNames: item.PrinterPaperNames || [],
      configColor: item.ConfigColor,
      configDuplexingMode: item.ConfigDuplexingMode,
      configPaperSize: item.ConfigPaperSize,
    },
  };
}

/**
 * Inspects a single Windows Print Spooler queue & driver capabilities via persistent PowerShell.
 */
async function inspectSingleWindowsPrinter(windowsPrinterName) {
  if (process.platform !== 'win32' || !windowsPrinterName) {
    return null;
  }
  const escaped = String(windowsPrinterName).replace(/'/g, "''");
  const psScript = `
$ErrorActionPreference = 'SilentlyContinue'
$p = Get-CimInstance -ClassName Win32_Printer -Filter "Name='${escaped}'" | Select-Object -First 1
if ($p) {
  $cfg = Get-PrintConfiguration -PrinterName $p.Name
  [PSCustomObject]@{
    Name = $p.Name
    DriverName = $p.DriverName
    PortName = $p.PortName
    PrinterStatus = $p.PrinterStatus
    DetectedErrorState = $p.DetectedErrorState
    WorkOffline = [bool]$p.WorkOffline
    Capabilities = @($p.Capabilities)
    PrinterPaperNames = @($p.PrinterPaperNames)
    ConfigColor = if ($cfg) { [bool]$cfg.Color } else { $null }
    ConfigDuplexingMode = if ($cfg) { [string]$cfg.DuplexingMode } else { $null }
    ConfigPaperSize = if ($cfg) { [string]$cfg.PaperSize } else { $null }
  } | ConvertTo-Json -Depth 4 -Compress
}
`;
  try {
    const stdout = await runPowerShell(psScript, 10000);
    const trimmed = (stdout || '').trim();
    if (!trimmed) return null;
    const item = JSON.parse(trimmed);
    return mapRawWmiPrinterItem(item);
  } catch (err) {
    logger.warn('Failed single Windows printer inspection', { windowsPrinterName, error: err.message });
    return null;
  }
}

/**
 * Inspects locally installed Windows Print Spooler queues & driver capabilities via PowerShell.
 */
async function inspectLocalWindowsPrinters() {
  if (process.platform !== 'win32') {
    return [];
  }

  const psScript = `
$ErrorActionPreference = 'SilentlyContinue'
$wmi = Get-CimInstance -ClassName Win32_Printer
$results = @()
foreach ($p in $wmi) {
  $cfg = Get-PrintConfiguration -PrinterName $p.Name
  $results += [PSCustomObject]@{
    Name = $p.Name
    DriverName = $p.DriverName
    PortName = $p.PortName
    PrinterStatus = $p.PrinterStatus
    DetectedErrorState = $p.DetectedErrorState
    WorkOffline = [bool]$p.WorkOffline
    Capabilities = @($p.Capabilities)
    PrinterPaperNames = @($p.PrinterPaperNames)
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
    if (!trimmed) return [];
    const parsed = JSON.parse(trimmed);
    const list = Array.isArray(parsed) ? parsed : [parsed];

    return list.map(mapRawWmiPrinterItem);
  } catch (err) {
    logger.error('Failed to inspect Windows printers via PowerShell', { error: err.message });
    return [];
  }
}

module.exports = {
  inspectLocalWindowsPrinters,
  inspectSingleWindowsPrinter,
  mapWindowsPrinterStatus,
  extractSupportedPaperSizes,
};

