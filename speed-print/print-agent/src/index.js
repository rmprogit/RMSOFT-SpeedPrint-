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

async function main() {
  if (!config.agentToken) {
    logger.error('Missing AGENT_TOKEN in print-agent/.env. Run Admin Dashboard -> Register Agent first.');
    process.exit(1);
  }

  fs.mkdirSync(config.workDir, { recursive: true });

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
      }
    },
  });

  let lastHeartbeat = null;
  let lastPrinters = [];
  let lastPrinterInspectionAt = 0;
  const PRINTER_INSPECTION_INTERVAL_MS = 30 * 1000; // Refresh Windows printer health every 30s in background

  async function sendHeartbeat() {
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
      processor.paused = Boolean(hb.paused);
      lastHeartbeat = new Date().toISOString();
    } catch (err) {
      logger.warn('Heartbeat failed', { error: err.message });
    }
  }

  async function handleTestPrint(payload) {
    const opts = payload.testOptions || payload;
    const testFile = path.join(config.workDir, `test-page-${Date.now()}.pdf`);
    const minimalPdf = `%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj
4 0 obj << /Length 84 >> stream
BT /F1 18 Tf 72 740 Td (RMSoftSpeed - PRINTER TEST PAGE) Tj 0 -28 Td /F1 12 Tf (Queue: ${String(payload.windowsPrinterName || '').replace(/[()\\]/g, '')}) Tj ET
endstream endobj
5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj
xref
0 6
0000000000 65535 f 
0000000009 00000 n 
0000000058 00000 n 
0000000115 00000 n 
0000000241 00000 n 
0000000375 00000 n 
trailer << /Size 6 /Root 1 0 R >>
startxref
445
%%EOF`;
    fs.writeFileSync(testFile, minimalPdf);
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
      logger.info('Executed test print command', payload);
      return { ok: true, windowsPrinterName: payload.windowsPrinterName };
    } finally {
      fs.unlink(testFile, () => { });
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
        processor.paused = true;
        logger.warn('Agent paused by admin command');
      } else if (msg.type === 'command:resume') {
        processor.paused = false;
        logger.info('Agent resumed by admin command');
        processor.processAvailableJobs();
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
        handleWsRpc(msg, () => windowsSpooler.controlWindowsPrinter(msg.payload));
      }
    },
  });

  startHealthServer({
    port: config.healthPort,
    getStatus: () => ({
      status: processor.paused ? 'paused' : 'running',
      agentCode: config.agentCode,
      lastHeartbeat,
      printers: lastPrinters,
      wsConnected: Boolean(wsClient.ws && wsClient.ws.readyState === 1),
    }),
    onPause: () => {
      processor.paused = true;
      logger.warn('Agent manually paused via local HTTP control');
    },
    onResume: () => {
      processor.paused = false;
      logger.info('Agent manually resumed via local HTTP control');
      processor.processAvailableJobs();
    },
  });

  await processor.recoverCrashState();
  await sendHeartbeat();
  wsClient.connect();
  await processor.processAvailableJobs();

  const hbTimer = setInterval(sendHeartbeat, config.heartbeatIntervalMs);
  const pollTimer = setInterval(() => processor.processAvailableJobs(), config.pollIntervalMs);

  const shutdown = () => {
    logger.info('Shutting down RMSoftSpeed agent...');
    clearInterval(hbTimer);
    clearInterval(pollTimer);
    wsClient.stop();
    stopPowerShellSession();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  logger.error('Fatal print-agent error', { error: err.message });
  process.exit(1);
});
