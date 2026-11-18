const os = require('os');
const fs = require('fs');
const path = require('path');
const config = require('./config/agentConfig');
const logger = require('./services/logger');
const ApiClient = require('./services/apiClient');
const WsClient = require('./services/wsClient');
const { startHealthServer } = require('./services/healthServer');
const { inspectLocalWindowsPrinters, inspectSingleWindowsPrinter } = require('./printer/capabilityInspector');
const windowsSpooler = require('./printer/windowsSpooler');
const { stopPowerShellSession } = require('./printer/psSession');
const StateStore = require('./queue/stateStore');
const JobProcessor = require('./queue/jobProcessor');
const sumatraRunner = require('./printer/sumatraRunner');

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to another user
    return err.code === 'EPERM';
  }
}

function acquireSingleInstanceLock(workDir = config.workDir) {
  fs.mkdirSync(workDir, { recursive: true });
  const lockPath = path.join(workDir, 'agent.pid.lock');

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const payload = JSON.stringify({
        pid: process.pid,
        startedAt: new Date().toISOString(),
        agentCode: config.agentCode,
      });
      fs.writeFileSync(lockPath, payload, { encoding: 'utf8', flag: 'wx' });
      return lockPath;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;

      let existingPid = null;
      try {
        const raw = fs.readFileSync(lockPath, 'utf8').trim();
        const parsed = JSON.parse(raw);
        existingPid = Number(parsed?.pid);
      } catch {
        // Corrupt or unreadable lockfile; treat as stale
      }

      if (existingPid && existingPid !== process.pid && isProcessAlive(existingPid)) {
        const lockErr = new Error(
          `Another print-agent instance is already running (PID ${existingPid}, lock: ${lockPath}).`
        );
        lockErr.code = 'AGENT_ALREADY_RUNNING';
        lockErr.existingPid = existingPid;
        throw lockErr;
      }

      logger.warn('Cleaning up stale print-agent PID lockfile', { lockPath, stalePid: existingPid });
      try {
        fs.unlinkSync(lockPath);
      } catch (unlinkErr) {
        if (unlinkErr.code !== 'ENOENT') throw unlinkErr;
      }
    }
  }

  throw new Error(`Unable to acquire single-instance lock at ${lockPath}`);
}

function releaseSingleInstanceLock(lockPath) {
  if (!lockPath) return;
  try {
    if (!fs.existsSync(lockPath)) return;
    const raw = fs.readFileSync(lockPath, 'utf8').trim();
    const parsed = JSON.parse(raw);
    if (Number(parsed?.pid) === process.pid) {
      fs.unlinkSync(lockPath);
    }
  } catch {
    // Ignore cleanup errors on exit
  }
}

function buildTestPagePdf(windowsPrinterName) {
  const safePrinter = String(windowsPrinterName || 'Unknown')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/[()\\]/g, '')
    .slice(0, 80);
  const streamContent = `BT /F1 18 Tf 72 740 Td (RMSoftSpeed - PRINTER TEST PAGE) Tj 0 -28 Td /F1 12 Tf (Queue: ${safePrinter}) Tj ET`;
  const streamLen = Buffer.byteLength(streamContent, 'latin1');

  const header = '%PDF-1.4\n';
  const objects = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n',
    `4 0 obj << /Length ${streamLen} >> stream\n${streamContent}\nendstream endobj\n`,
    '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n',
  ];

  let body = header;
  const offsets = [];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, 'latin1'));
    body += obj;
  }

  const xrefOffset = Buffer.byteLength(body, 'latin1');
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) {
    xref += `${String(offset).padStart(10, '0')} 00000 n \n`;
  }
  const trailer = `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(body + xref + trailer, 'latin1');
}

async function main() {
  if (!config.agentToken) {
    logger.error('Missing AGENT_TOKEN in print-agent/.env. Run Admin Dashboard -> Register Agent first.');
    process.exit(1);
  }

  fs.mkdirSync(config.workDir, { recursive: true });
  const lockPath = acquireSingleInstanceLock(config.workDir);
  process.on('exit', () => releaseSingleInstanceLock(lockPath));

  const apiClient = new ApiClient();
  const stateStore = new StateStore();
  const processor = new JobProcessor({
    apiClient,
    stateStore,
    inspectPrinters: inspectLocalWindowsPrinters,
    inspectSinglePrinter: inspectSingleWindowsPrinter,
    onCommand: async (cmd) => {
      if (cmd?.type === 'command:test_print' && cmd.payload) {
        await handleTestPrint(cmd.payload);
      } else if (cmd?.type === 'command:spooler_action' && cmd.payload) {
        await windowsSpooler.controlWindowsPrinter(cmd.payload);
        lastPrinterInspectionAt = 0; // Force printer health refresh on next heartbeat
        sendHeartbeat().catch(() => {});
        logger.info('Executed polled spooler action command', cmd.payload);
      }
    },
  });

  let localPaused = false;
  let remotePaused = false;
  function syncPausedState() {
    processor.setLocalPaused(localPaused);
    processor.setRemotePaused(remotePaused);
  }

  let lastHeartbeat = null;
  let lastPrinters = [];
  let lastPrinterInspectionAt = 0;
  let heartbeatInFlight = false;
  const PRINTER_INSPECTION_INTERVAL_MS = 30 * 1000; // Refresh Windows printer health every 30s in background

  async function sendHeartbeat() {
    if (heartbeatInFlight) return;
    heartbeatInFlight = true;
    try {
      const now = Date.now();
      if (!lastPrinters || lastPrinters.length === 0 || now - lastPrinterInspectionAt > PRINTER_INSPECTION_INTERVAL_MS) {
        try {
          const printers = await inspectLocalWindowsPrinters();
          if (Array.isArray(printers) && printers.length > 0) {
            lastPrinters = printers;
            lastPrinterInspectionAt = now;
            processor.setCachedPrinters(printers);
          }
        } catch (inspErr) {
          logger.warn('Non-fatal printer discovery failed during heartbeat', { error: inspErr.message });
        }
      }
      const hb = await apiClient.heartbeat({
        hostname: os.hostname(),
        appVersion: config.appVersion,
        printers: lastPrinters,
      });
      // Update remotePaused only — never overwrite localPaused set via local HTTP control
      remotePaused = Boolean(hb.paused);
      syncPausedState();
      lastHeartbeat = new Date().toISOString();
    } catch (err) {
      logger.warn('Heartbeat failed', { error: err.message });
    } finally {
      heartbeatInFlight = false;
    }
  }

  async function handleTestPrint(payload) {
    const opts = payload.testOptions || payload;
    const testFile = path.join(config.workDir, `test-page-${Date.now()}.pdf`);
    const pdfBytes = buildTestPagePdf(payload.windowsPrinterName);
    fs.writeFileSync(testFile, pdfBytes);
    try {
      await sumatraRunner.runSumatraPrint({
        windowsPrinterName: payload.windowsPrinterName,
        pdfPath: testFile,
        instructions: {
          copies: 1,
          sides: opts.sides || 'single',
          colorMode: opts.colorMode || 'bw',
          paperSize: opts.paperSize || 'A4',
          scaling: opts.scaling || 'fit',
        },
      });
      // If a test print succeeded, clear any stale Windows WorkOffline flag and refresh printer status immediately
      windowsSpooler
        .controlWindowsPrinter({ windowsPrinterName: payload.windowsPrinterName, action: 'set_online' })
        .catch(() => {});
      lastPrinterInspectionAt = 0;
      sendHeartbeat().catch(() => {});
      logger.info('Executed test print command', payload);
      return { ok: true, windowsPrinterName: payload.windowsPrinterName };
    } finally {
      await processor.safeUnlink(testFile);
    }
  }

  let wsClient;
  async function handleWsRpc(msg, handler) {
    try {
      const data = await handler();
      if (msg.requestId) {
        wsClient.send({ type: 'command:response', requestId: msg.requestId, ok: true, data });
      }
    } catch (err) {
      logger.error('WS command failed', { type: msg.type, error: err.message });
      if (msg.requestId) {
        wsClient.send({ type: 'command:response', requestId: msg.requestId, ok: false, error: err.message });
      }
    }
  }

  wsClient = new WsClient({
    onMessage: (msg) => {
      if (msg.type === 'job:available') {
        processor.processAvailableJobs();
      } else if (msg.type === 'command:pause') {
        remotePaused = true;
        syncPausedState();
        logger.warn('Agent paused by admin command');
      } else if (msg.type === 'command:resume') {
        remotePaused = false;
        syncPausedState();
        logger.info('Agent resumed by admin command');
        if (!processor.paused) {
          processor.processAvailableJobs();
        }
      } else if (msg.type === 'command:test_print') {
        handleWsRpc(msg, () => handleTestPrint(msg.payload));
      } else if (msg.type === 'command:discover_printers') {
        handleWsRpc(msg, async () => {
          const printers = await inspectLocalWindowsPrinters();
          lastPrinters = printers;
          lastPrinterInspectionAt = Date.now();
          processor.setCachedPrinters(printers);
          return { hostname: os.hostname(), platform: process.platform, printers };
        });
      } else if (msg.type === 'command:get_spooler') {
        handleWsRpc(msg, () => windowsSpooler.getSpoolerSnapshot(msg.payload.windowsPrinterName));
      } else if (msg.type === 'command:spooler_action') {
        handleWsRpc(msg, async () => {
          const result = await windowsSpooler.controlWindowsPrinter(msg.payload);
          lastPrinterInspectionAt = 0;
          sendHeartbeat().catch(() => {});
          return result;
        });
      }
    },
  });

  const healthServer = startHealthServer({
    port: config.healthPort,
    controlToken: config.agentToken,
    getStatus: () => ({
      status: processor.paused ? 'paused' : 'running',
      localPaused,
      remotePaused,
      agentCode: config.agentCode,
      lastHeartbeat,
      printers: lastPrinters,
      wsConnected: Boolean(wsClient.ws && wsClient.ws.readyState === 1),
    }),
    onPause: () => {
      localPaused = true;
      syncPausedState();
      logger.warn('Agent manually paused via local HTTP control');
    },
    onResume: () => {
      localPaused = false;
      syncPausedState();
      logger.info('Agent manually resumed via local HTTP control');
      if (!processor.paused) {
        processor.processAvailableJobs();
      }
    },
  });

  await processor.recoverCrashState();
  await processor.sweepStaleWorkFiles(0);
  await sendHeartbeat();
  wsClient.connect();
  await processor.processAvailableJobs();

  const hbTimer = setInterval(sendHeartbeat, config.heartbeatIntervalMs);
  const pollTimer = setInterval(() => processor.processAvailableJobs(), config.pollIntervalMs);
  const recoveryTimer = setInterval(() => processor.retryPendingJobs(), 30000);
  const sweepTimer = setInterval(() => processor.sweepStaleWorkFiles(), 5 * 60 * 1000);

  const shutdown = () => {
    logger.info('Shutting down RMSoftSpeed agent...');
    clearInterval(hbTimer);
    clearInterval(pollTimer);
    clearInterval(recoveryTimer);
    clearInterval(sweepTimer);
    wsClient.stop();
    stopPowerShellSession();
    try {
      healthServer.close();
    } catch {
      // Ignore close error
    }
    releaseSingleInstanceLock(lockPath);
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (require.main === module) {
  main().catch((err) => {
    logger.error('Fatal print-agent error', { error: err.message });
    process.exit(1);
  });
}

module.exports = {
  buildTestPagePdf,
  acquireSingleInstanceLock,
  releaseSingleInstanceLock,
  isProcessAlive,
};
