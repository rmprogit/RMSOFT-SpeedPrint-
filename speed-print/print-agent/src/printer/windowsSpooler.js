const { mapWindowsPrinterStatus } = require('./capabilityInspector');
const { runPowerShell } = require('./psSession');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function getSpoolerJobs(windowsPrinterName) {
  if (process.platform !== 'win32') return [];
  const escaped = String(windowsPrinterName || '').replace(/'/g, "''");
  const ps = `
$ErrorActionPreference = 'SilentlyContinue'
$jobs = Get-PrintJob -PrinterName '${escaped}'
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

async function controlWindowsPrinter({ windowsPrinterName, action, spoolerJobId, defaults }) {
  if (process.platform !== 'win32') {
    throw new Error('Windows Spooler commands require Windows host');
  }
  const escaped = String(windowsPrinterName || '').replace(/'/g, "''");
  let ps = '';
  if (action === 'pause') {
    ps = `Suspend-Printer -Name '${escaped}' -ErrorAction Stop`;
  } else if (action === 'resume') {
    ps = `Resume-Printer -Name '${escaped}' -ErrorAction Stop`;
  } else if (action === 'purge') {
    ps = `Get-PrintJob -PrinterName '${escaped}' -ErrorAction SilentlyContinue | Remove-PrintJob -ErrorAction Stop`;
  } else if (action === 'cancel_job') {
    ps = `Remove-PrintJob -PrinterName '${escaped}' -ID ${Number(spoolerJobId)} -ErrorAction Stop`;
  } else if (action === 'set_defaults') {
    const args = [`-PrinterName '${escaped}'`];
    if (defaults && typeof defaults.color === 'boolean') args.push(`-Color $${defaults.color ? 'true' : 'false'}`);
    if (defaults && ['OneSided', 'TwoSidedLongEdge', 'TwoSidedShortEdge'].includes(defaults.duplexingMode)) {
      args.push(`-DuplexingMode '${defaults.duplexingMode}'`);
    }
    if (defaults && ['A4', 'A3', 'Letter'].includes(defaults.paperSize)) {
      args.push(`-PaperSize '${defaults.paperSize}'`);
    }
    ps = `Set-PrintConfiguration ${args.join(' ')} -ErrorAction Stop`;
  } else {
    throw new Error(`Unsupported spooler action: ${action}`);
  }
  await runPowerShell(ps, 15000);
  return { ok: true, action, windowsPrinterName };
}

async function getSinglePrinterHealth(windowsPrinterName) {
  if (process.platform !== 'win32') return { status: 'unknown', statusMessage: 'Non-Windows host' };
  const escaped = String(windowsPrinterName || '').replace(/'/g, "''");
  const ps = `
$ErrorActionPreference = 'SilentlyContinue'
$p = Get-CimInstance -ClassName Win32_Printer -Filter "Name='${escaped}'"
if ($p) {
  [PSCustomObject]@{
    PrinterStatus = $p.PrinterStatus
    DetectedErrorState = $p.DetectedErrorState
    WorkOffline = [bool]$p.WorkOffline
  } | ConvertTo-Json -Compress
}
`;
  const stdout = await runPowerShell(ps, 10000);
  const trimmed = (stdout || '').trim();
  if (!trimmed) return { status: 'offline', statusMessage: 'Printer removed from spooler' };
  const data = JSON.parse(trimmed);
  return mapWindowsPrinterStatus({
    printerStatus: data.PrinterStatus,
    detectedErrorState: data.DetectedErrorState,
    workOffline: data.WorkOffline,
  });
}

async function getSpoolerSnapshot(windowsPrinterName) {
  if (process.platform !== 'win32') {
    return { jobs: [], health: { status: 'unknown', statusMessage: 'Non-Windows host' } };
  }
  const escaped = String(windowsPrinterName || '').replace(/'/g, "''");
  const ps = `
$ErrorActionPreference = 'SilentlyContinue'
$jobs = @(Get-PrintJob -PrinterName '${escaped}' | Select-Object Id, DocumentName, UserName, JobStatus, TotalPages, PagesPrinted, Size, SubmittedTime)
$p = Get-CimInstance -ClassName Win32_Printer -Filter "Name='${escaped}'" | Select-Object -First 1
$healthObj = if ($p) {
  [PSCustomObject]@{
    PrinterStatus = $p.PrinterStatus
    DetectedErrorState = $p.DetectedErrorState
    WorkOffline = [bool]$p.WorkOffline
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
    return { jobs: [], health: { status: 'offline', statusMessage: 'Printer removed from spooler' } };
  }
  const parsed = JSON.parse(trimmed);
  const jobs = Array.isArray(parsed.jobs) ? parsed.jobs : parsed.jobs ? [parsed.jobs] : [];
  const health = parsed.health
    ? mapWindowsPrinterStatus({
      printerStatus: parsed.health.PrinterStatus,
      detectedErrorState: parsed.health.DetectedErrorState,
      workOffline: parsed.health.WorkOffline,
    })
    : { status: 'offline', statusMessage: 'Printer removed from spooler' };
  return { jobs, health };
}

async function trackSpoolerCompletion({
  windowsPrinterName,
  preExistingJobIds,
  timeoutMs = 120000,
  onSpoolerJobDetected,
  printPromise = null,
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
    if (printErr && !trackedJobId) {
      throw printErr;
    }

    const jobs = await getSpoolerJobs(windowsPrinterName);
    const created = jobs.find((j) => !preExistingJobIds.has(j.Id));
    if (created) {
      trackedJobId = created.Id;
      if (onSpoolerJobDetected) await onSpoolerJobDetected(trackedJobId, created);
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
    if (health.status !== 'online') {
      return {
        outcome: 'failed',
        spoolerJobId: null,
        errorCode: `PRINTER_${health.status.toUpperCase()}`,
        errorMessage: `Printer entered ${health.status} state (${health.statusMessage}) and spool job was not confirmed.`,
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
    const { jobs, health } = await getSpoolerSnapshot(windowsPrinterName);

    if (['paper_out', 'jam', 'offline', 'error'].includes(health.status)) {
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
        await printPromise;
      }
      return { outcome: 'completed', spoolerJobId: trackedJobId };
    }

    const jobStatusText = String(current.JobStatus || '');
    if (/error|blocked|userintervention|paperout|offline/i.test(jobStatusText)) {
      return {
        outcome: 'failed',
        spoolerJobId: trackedJobId,
        errorCode: 'SPOOLER_JOB_ERROR',
        errorMessage: `Windows Spooler reported "${jobStatusText}" for job #${trackedJobId}`,
      };
    }
    if (/printed|complete/i.test(jobStatusText)) {
      if (!printDone && printPromise) {
        await printPromise;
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

module.exports = {
  getSpoolerJobs,
  controlWindowsPrinter,
  getSinglePrinterHealth,
  getSpoolerSnapshot,
  trackSpoolerCompletion,
};
