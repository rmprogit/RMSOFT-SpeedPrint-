const {
  mapWindowsPrinterStatus,
  validateWindowsPrinterName,
  toPsBase64Expression,
} = require('./capabilityInspector');
const { runPowerShell } = require('./psSession');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function validateSpoolerJobId(spoolerJobId) {
  if (
    typeof spoolerJobId === 'boolean' ||
    spoolerJobId === null ||
    spoolerJobId === undefined ||
    String(spoolerJobId).trim() === ''
  ) {
    throw new Error(`Invalid spoolerJobId: ${spoolerJobId}`);
  }
  const idNum = Number(spoolerJobId);
  if (!Number.isInteger(idNum) || !Number.isSafeInteger(idNum) || idNum <= 0) {
    throw new Error(`Invalid spoolerJobId: ${spoolerJobId}`);
  }
  return idNum;
}

function buildGetSpoolerJobsScript(windowsPrinterName) {
  const safeName = validateWindowsPrinterName(windowsPrinterName);
  return `
$ErrorActionPreference = 'SilentlyContinue'
$printerName = ${toPsBase64Expression(safeName)}
$jobs = Get-PrintJob -PrinterName $printerName
if ($jobs) {
  $jobs | Select-Object Id, DocumentName, UserName, JobStatus, TotalPages, PagesPrinted, Size, SubmittedTime | ConvertTo-Json -Compress
}
`;
}

async function getSpoolerJobs(windowsPrinterName) {
  if (process.platform !== 'win32') return [];
  const ps = buildGetSpoolerJobsScript(windowsPrinterName);
  const stdout = await runPowerShell(ps, 10000);
  const trimmed = (stdout || '').trim();
  if (!trimmed) return [];
  const parsed = JSON.parse(trimmed);
  return Array.isArray(parsed) ? parsed : [parsed];
}

function buildControlPrinterScript({ windowsPrinterName, action, spoolerJobId, defaults }) {
  const safeName = validateWindowsPrinterName(windowsPrinterName);
  const preamble = `$printerName = ${toPsBase64Expression(safeName)}\n`;

  if (action === 'pause') {
    return `${preamble}Suspend-Printer -Name $printerName -ErrorAction Stop`;
  }
  if (action === 'resume') {
    return `${preamble}$p = Get-CimInstance -ClassName Win32_Printer | Where-Object { $_.Name -eq $printerName } | Select-Object -First 1\nif ($p -and $p.WorkOffline) { Set-CimInstance -InputObject $p -Property @{ WorkOffline = $false } -ErrorAction SilentlyContinue }\nResume-Printer -Name $printerName -ErrorAction Stop`;
  }
  if (action === 'set_online') {
    return `${preamble}$p = Get-CimInstance -ClassName Win32_Printer | Where-Object { $_.Name -eq $printerName } | Select-Object -First 1\nif ($p) { Set-CimInstance -InputObject $p -Property @{ WorkOffline = $false } -ErrorAction SilentlyContinue }\nResume-Printer -Name $printerName -ErrorAction SilentlyContinue`;
  }
  if (action === 'purge') {
    return `${preamble}Get-PrintJob -PrinterName $printerName -ErrorAction SilentlyContinue | Remove-PrintJob -ErrorAction Stop`;
  }
  if (action === 'cancel_job') {
    const validId = validateSpoolerJobId(spoolerJobId);
    return `${preamble}Remove-PrintJob -PrinterName $printerName -ID ${validId} -ErrorAction Stop`;
  }
  if (action === 'set_defaults') {
    const args = ['-PrinterName $printerName'];
    if (defaults && typeof defaults.color === 'boolean') args.push(`-Color $${defaults.color ? 'true' : 'false'}`);
    if (defaults && ['OneSided', 'TwoSidedLongEdge', 'TwoSidedShortEdge'].includes(defaults.duplexingMode)) {
      args.push(`-DuplexingMode '${defaults.duplexingMode}'`);
    }
    if (defaults && ['A4', 'A3', 'Letter', 'Legal'].includes(defaults.paperSize)) {
      args.push(`-PaperSize '${defaults.paperSize}'`);
    }
    return `${preamble}Set-PrintConfiguration ${args.join(' ')} -ErrorAction Stop`;
  }
  throw new Error(`Unsupported spooler action: ${action}`);
}

async function controlWindowsPrinter({ windowsPrinterName, action, spoolerJobId, defaults }) {
  if (process.platform !== 'win32') {
    throw new Error('Windows Spooler commands require Windows host');
  }
  const ps = buildControlPrinterScript({ windowsPrinterName, action, spoolerJobId, defaults });
  await runPowerShell(ps, 15000);
  return { ok: true, action, windowsPrinterName };
}

function buildSinglePrinterHealthScript(windowsPrinterName) {
  const safeName = validateWindowsPrinterName(windowsPrinterName);
  return `
$ErrorActionPreference = 'SilentlyContinue'
$printerName = ${toPsBase64Expression(safeName)}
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
}

async function getSinglePrinterHealth(windowsPrinterName) {
  if (process.platform !== 'win32') return { status: 'unknown', statusMessage: 'Non-Windows host' };
  const ps = buildSinglePrinterHealthScript(windowsPrinterName);
  const stdout = await runPowerShell(ps, 10000);
  const trimmed = (stdout || '').trim();
  if (!trimmed) return { status: 'offline', statusMessage: 'Printer removed from spooler' };
  const data = JSON.parse(trimmed);
  return mapWindowsPrinterStatus({
    printerStatus: data.PrinterStatus,
    detectedErrorState: data.DetectedErrorState,
    workOffline: data.WorkOffline,
    printerState: data.PrinterState,
    spoolerPrinterStatus: data.SpoolerPrinterStatus,
  });
}

function buildSpoolerSnapshotScript(windowsPrinterName) {
  const safeName = validateWindowsPrinterName(windowsPrinterName);
  return `
$ErrorActionPreference = 'SilentlyContinue'
$printerName = ${toPsBase64Expression(safeName)}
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
}

async function getSpoolerSnapshot(windowsPrinterName) {
  if (process.platform !== 'win32') {
    return { jobs: [], health: { status: 'unknown', statusMessage: 'Non-Windows host' } };
  }
  const ps = buildSpoolerSnapshotScript(windowsPrinterName);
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
      printerState: parsed.health.PrinterState,
      spoolerPrinterStatus: parsed.health.SpoolerPrinterStatus,
    })
    : { status: 'offline', statusMessage: 'Printer removed from spooler' };
  return { jobs, health };
}

async function trackSpoolerCompletion({
  windowsPrinterName,
  preExistingJobIds = new Set(),
  timeoutMs = 120000,
  onSpoolerJobDetected,
  printPromise = null,
  postPrintGraceMs: customGraceMs = null,
  pollIntervalMs = 200,
  ignoreOfflineStatus = false,
  _getSpoolerJobs = getSpoolerJobs,
  _getSinglePrinterHealth = getSinglePrinterHealth,
  _getSpoolerSnapshot = getSpoolerSnapshot,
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

  const postPrintGraceMs = customGraceMs !== null ? customGraceMs : Math.min(4000, timeoutMs);
  while (Date.now() - startTime < timeoutMs) {
    if (printErr && !trackedJobId) {
      throw printErr;
    }

    const jobs = await _getSpoolerJobs(windowsPrinterName);
    const created = jobs.find((j) => !preExistingJobIds.has(j.Id));
    if (created) {
      trackedJobId = created.Id;
      if (onSpoolerJobDetected) await onSpoolerJobDetected(trackedJobId, created);
      break;
    }

    if (printDone && printFinishedAt !== null && Date.now() - printFinishedAt >= postPrintGraceMs) {
      break;
    }
    await sleep(pollIntervalMs);
  }

  if (!trackedJobId) {
    if (printErr) throw printErr;
    const health = await _getSinglePrinterHealth(windowsPrinterName);
    const blockingNoJobStates = ignoreOfflineStatus
      ? ['paper_out', 'jam', 'error', 'paused']
      : ['paper_out', 'jam', 'offline', 'error', 'paused'];
    if (blockingNoJobStates.includes(health.status)) {
      return {
        outcome: 'uncertain',
        spoolerJobId: null,
        errorCode: `PRINTER_${health.status.toUpperCase()}`,
        errorMessage: `Printer is in ${health.status} state (${health.statusMessage}) and spooler job was not observed cleanly.`,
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
      errorMessage: `Spooler job was not observed cleanly (printer status: ${health.status}, ${health.statusMessage || 'unknown'}). Manual verification required.`,
    };
  }

  while (Date.now() - startTime < timeoutMs) {
    const { jobs, health } = await _getSpoolerSnapshot(windowsPrinterName);

    const blockingPrintStates = ignoreOfflineStatus
      ? ['paper_out', 'jam', 'error']
      : ['paper_out', 'jam', 'offline', 'error'];
    if (blockingPrintStates.includes(health.status)) {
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

    await sleep(Math.max(pollIntervalMs, 350));
  }

  return {
    outcome: 'uncertain',
    spoolerJobId: trackedJobId,
    errorCode: 'SPOOLER_MONITOR_TIMEOUT',
    errorMessage: `Spooler job #${trackedJobId} did not finish within ${Math.round(timeoutMs / 1000)}s; manual check required.`,
  };
}

module.exports = {
  validateSpoolerJobId,
  buildGetSpoolerJobsScript,
  buildControlPrinterScript,
  buildSinglePrinterHealthScript,
  buildSpoolerSnapshotScript,
  getSpoolerJobs,
  controlWindowsPrinter,
  getSinglePrinterHealth,
  getSpoolerSnapshot,
  trackSpoolerCompletion,
};
