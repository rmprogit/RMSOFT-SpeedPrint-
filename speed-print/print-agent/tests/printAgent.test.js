const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');

const { validatePrinterAndCapabilities } = require('../src/printer/printerSelector');
const {
  mapWindowsPrinterStatus,
  validateWindowsPrinterName,
  toPsBase64Expression,
} = require('../src/printer/capabilityInspector');
const {
  validateSpoolerJobId,
  buildControlPrinterScript,
  buildSinglePrinterHealthScript,
  buildSpoolerSnapshotScript,
  trackSpoolerCompletion,
} = require('../src/printer/windowsSpooler');
const { buildSumatraArgs } = require('../src/printer/sumatraRunner');
const { verifyFileChecksum, sha256File } = require('../src/services/checksumService');
const { createHealthRequestHandler } = require('../src/services/healthServer');
const WsClient = require('../src/services/wsClient');
const ApiClient = require('../src/services/apiClient');
const {
  validateBackendUrl,
  validateAgentCode,
  validateAgentToken,
  validateSumatraPath,
} = require('../src/register');
const {
  buildTestPagePdf,
  acquireSingleInstanceLock,
  releaseSingleInstanceLock,
} = require('../src/index');
const StateStore = require('../src/queue/stateStore');
const JobProcessor = require('../src/queue/jobProcessor');

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

test('PrinterSelector enforces exact printer match, driver capability checks, and never silently substitutes', () => {
  const installed = [
    {
      windowsPrinterName: 'Canon imageRUNNER 2870',
      status: 'online',
      supportsColor: false,
      supportsDuplex: true,
      supportedPaperSizes: ['A4', 'A3', 'Letter'],
    },
    {
      windowsPrinterName: 'Canon PIXMA G3730',
      status: 'online',
      supportsColor: true,
      supportsDuplex: false,
      supportedPaperSizes: ['A4', 'Letter'],
    },
  ];

  // Valid B&W A3 Duplex on imageRUNNER 2870
  const okBw = validatePrinterAndCapabilities(
    {
      windowsPrinterName: 'Canon imageRUNNER 2870',
      instructions: { colorMode: 'bw', sides: 'double', paperSize: 'A3', copies: 2 },
    },
    installed
  );
  assert.equal(okBw.ok, true);

  // Duplex rejected on Canon PIXMA G3730 (driver reports supportsDuplex=false)
  const badDuplex = validatePrinterAndCapabilities(
    {
      windowsPrinterName: 'Canon PIXMA G3730',
      instructions: { colorMode: 'color', sides: 'double', paperSize: 'A4', copies: 1 },
    },
    installed
  );
  assert.equal(badDuplex.ok, false);
  assert.equal(badDuplex.errorCode, 'CAPABILITY_MISMATCH_DUPLEX');

  // Missing printer must NOT substitute to another installed printer
  const missingPrinter = validatePrinterAndCapabilities(
    {
      windowsPrinterName: 'HP Missing Printer',
      instructions: { colorMode: 'bw', sides: 'single', paperSize: 'A4', copies: 1 },
    },
    installed
  );
  assert.equal(missingPrinter.ok, false);
  assert.equal(missingPrinter.errorCode, 'PRINTER_NOT_INSTALLED');
});

test('Win32 printer error mapping detects paper out, jam, offline, paused, and online', () => {
  assert.equal(mapWindowsPrinterStatus({ detectedErrorState: 4, workOffline: false }).status, 'paper_out');
  assert.equal(mapWindowsPrinterStatus({ detectedErrorState: 8, workOffline: false }).status, 'jam');
  assert.equal(mapWindowsPrinterStatus({ printerStatus: 3, workOffline: true }).status, 'offline');
  assert.equal(mapWindowsPrinterStatus({ printerStatus: 1, workOffline: false }).status, 'paused');
  assert.equal(mapWindowsPrinterStatus({ printerStatus: 3, detectedErrorState: 2, workOffline: false }).status, 'online');
});

test('SumatraPDF argument builder constructs exact duplex/color/paper/copies switches and rejects malicious inputs', () => {
  const args = buildSumatraArgs({
    windowsPrinterName: 'Canon imageRUNNER 2870',
    pdfPath: 'C:\\work\\job.pdf',
    instructions: { copies: 3, sides: 'double', colorMode: 'bw', paperSize: 'A4' },
  });
  assert.deepEqual(args, [
    '-print-to',
    'Canon imageRUNNER 2870',
    '-print-settings',
    '3x,duplexlong,monochrome,paper=A4,fit',
    '-silent',
    'C:\\work\\job.pdf',
  ]);

  // Unknown paperSize falls back to A4 allowlist
  const safePaper = buildSumatraArgs({
    windowsPrinterName: 'Canon imageRUNNER 2870',
    pdfPath: 'C:\\work\\job.pdf',
    instructions: { copies: 1, paperSize: 'A4,inject=1' },
  });
  assert.ok(safePaper[3].includes('paper=A4'));
  assert.ok(!safePaper[3].includes('inject'));

  // Rejects leading dash in printer name or PDF path
  assert.throws(() => buildSumatraArgs({ windowsPrinterName: '-evil', pdfPath: 'C:\\work\\a.pdf' }), /Invalid windowsPrinterName/);
  assert.throws(() => buildSumatraArgs({ windowsPrinterName: 'Canon', pdfPath: '-print-to' }), /Invalid pdfPath/);

  // Rejects invalid copies (NaN, 0, >500, float, boolean)
  for (const badCopies of [NaN, 0, -1, 501, 1.5, 'abc', true]) {
    assert.throws(
      () => buildSumatraArgs({ windowsPrinterName: 'Canon', pdfPath: 'C:\\work\\a.pdf', instructions: { copies: badCopies } }),
      /Invalid copies/
    );
  }
});

test('JobProcessor crash recovery reports uncertain when restart occurred mid-spool and deletes customer PDF', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sp-agent-test-'));
  try {
    const stateFile = path.join(tmpDir, 'agent-state.json');
    const leftoverPdf = path.join(tmpDir, 'SP-42.pdf');
    await fsp.writeFile(leftoverPdf, '%PDF-1.4\nconfidential');

    const store = new StateStore(stateFile);
    store.setJobPhase(42, 'spooling', {
      targetPrinterName: 'Canon imageRUNNER 2870',
      localPdfPath: leftoverPdf,
    });

    const updates = [];
    const mockApi = {
      updateJobStatus: async (jobId, payload) => {
        updates.push({ jobId, payload });
      },
    };

    const processor = new JobProcessor({
      apiClient: mockApi,
      stateStore: store,
      inspectPrinters: async () => [],
      workDir: tmpDir,
      unlinkRetryDelayMs: 10,
    });

    await processor.recoverCrashState();
    assert.equal(updates.length, 1);
    assert.equal(updates[0].jobId, 42);
    assert.equal(updates[0].payload.status, 'uncertain');
    assert.equal(updates[0].payload.requiresManualRecovery, true);
    assert.equal(store.getJob(42), null);
    assert.equal(fs.existsSync(leftoverPdf), false);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Checksum verification detects tampered PDF files', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sp-cs-test-'));
  try {
    const f = path.join(tmpDir, 'doc.pdf');
    await fsp.writeFile(f, '%PDF-1.4\nhello');
    const expected = await sha256File(f);
    const ok = await verifyFileChecksum(f, expected);
    assert.equal(ok.match, true);

    await fsp.writeFile(f, '%PDF-1.4\ntampered');
    const bad = await verifyFileChecksum(f, expected);
    assert.equal(bad.match, false);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('JobProcessor uses fresh cached printers, fast-path printing, and never lets intermediate status overwrite completed', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sp-job-fast-test-'));
  try {
    const stateFile = path.join(tmpDir, 'agent-state.json');
    const store = new StateStore(stateFile);
    const pdfPayload = Buffer.from('%PDF-1.4\nfast-test-bytes');
    const expectedHash = sha256Hex(pdfPayload);
    const statuses = [];
    let inspectCalls = 0;
    let printCalled = false;
    let spoolerTracked = false;

    const mockApi = {
      claimJob: async () => ({
        job: {
          id: 99,
          jobNumber: 'SP-FAST-01',
          fileChecksum: expectedHash,
          windowsPrinterName: 'Canon imageRUNNER 2870',
          instructions: { colorMode: 'bw', sides: 'single', paperSize: 'A4', copies: 1 },
        },
      }),
      updateJobStatus: async (jobId, payload) => {
        // Simulate slow network for intermediate updates to verify strict ordering before 'completed'
        if (payload.status === 'downloading' || payload.status === 'spooling') {
          await new Promise((r) => setTimeout(r, 60));
        }
        statuses.push({ jobId, ...payload });
      },
      downloadJobFile: async (_jobId, destPath) => {
        await fsp.mkdir(path.dirname(destPath), { recursive: true });
        await fsp.writeFile(destPath, pdfPayload);
        return { destPath, expectedChecksum: expectedHash };
      },
    };

    const processor = new JobProcessor({
      apiClient: mockApi,
      stateStore: store,
      workDir: tmpDir,
      retryBaseDelayMs: 10,
      inspectPrinters: async () => {
        inspectCalls += 1;
        return [];
      },
      printRunner: {
        runSumatraPrint: async () => {
          printCalled = true;
          await new Promise((r) => setTimeout(r, 20));
          return { ok: true };
        },
      },
      spooler: {
        getSpoolerJobs: async () => [],
        trackSpoolerCompletion: async ({ printPromise, onSpoolerJobDetected }) => {
          spoolerTracked = true;
          if (onSpoolerJobDetected) await onSpoolerJobDetected(101, { Id: 101 });
          await printPromise;
          return { outcome: 'completed', spoolerJobId: 101 };
        },
      },
    });

    processor.setCachedPrinters([
      {
        windowsPrinterName: 'Canon imageRUNNER 2870',
        status: 'online',
        supportsColor: false,
        supportsDuplex: true,
        supportedPaperSizes: ['A4'],
      },
    ]);

    await processor.executeSingleJob({ id: 99 });
    // Wait briefly to prove no stray background status updates fire after executeSingleJob resolves
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(inspectCalls, 0);
    assert.equal(printCalled, true);
    assert.equal(spoolerTracked, true);
    assert.equal(statuses[statuses.length - 1].status, 'completed');
    assert.equal(statuses[statuses.length - 1].spoolerJobId, 101);
    assert.equal(statuses.filter((s) => s.status === 'printing').length, 0);
    assert.equal(store.getJob(99), null);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('C-4: PowerShell spooler scripts Base64-encode printer names, avoid -Filter injection, and validate spoolerJobId', () => {
  // Smart quotes & PowerShell injection payloads must never appear raw in generated PS scripts
  const hostileName = "Canon\u2019; Start-Process calc; '";
  assert.equal(validateWindowsPrinterName(hostileName), hostileName);

  const healthPs = buildSinglePrinterHealthScript(hostileName);
  const snapshotPs = buildSpoolerSnapshotScript(hostileName);
  const pausePs = buildControlPrinterScript({ windowsPrinterName: hostileName, action: 'pause' });

  for (const script of [healthPs, snapshotPs, pausePs]) {
    assert.ok(script.includes('FromBase64String('));
    assert.ok(!script.includes('Start-Process'));
    assert.ok(!script.includes('-Filter "Name='));
  }
  assert.ok(healthPs.includes('Where-Object { $_.Name -eq $printerName }'));
  assert.ok(snapshotPs.includes('Where-Object { $_.Name -eq $printerName }'));
  assert.ok(pausePs.includes('Suspend-Printer -Name $printerName'));

  // Control chars / newlines rejected
  assert.throws(() => validateWindowsPrinterName('Canon\nEvil'), /control characters/);
  assert.throws(() => validateWindowsPrinterName('Canon\r\nEvil'), /control characters/);
  assert.throws(() => validateWindowsPrinterName(''), /empty/);

  // spoolerJobId strictly positive safe integer
  assert.equal(validateSpoolerJobId(42), 42);
  assert.equal(validateSpoolerJobId('7'), 7);
  for (const badId of [0, -5, 1.5, '1; calc', '', null, undefined, true, NaN]) {
    assert.throws(() => validateSpoolerJobId(badId), /Invalid spoolerJobId/);
  }
  const cancelPs = buildControlPrinterScript({ windowsPrinterName: 'Canon', action: 'cancel_job', spoolerJobId: 12 });
  assert.ok(cancelPs.includes('-ID 12'));
  assert.ok(toPsBase64Expression('test').includes('FromBase64String'));
});

test('C-5: register.js validators strictly reject unsafe URLs, codes, tokens, and newline injections', () => {
  assert.equal(validateBackendUrl('https://rmsoftkioskprint.vercel.app/'), 'https://rmsoftkioskprint.vercel.app');
  assert.equal(validateBackendUrl('http://localhost:4000'), 'http://localhost:4000');
  assert.equal(validateBackendUrl('http://127.0.0.1:4000'), 'http://127.0.0.1:4000');

  assert.throws(() => validateBackendUrl('http://example.com'), /https/);
  assert.throws(() => validateBackendUrl('https://example.com\nAGENT_TOKEN=evil'), /forbidden/);
  assert.throws(() => validateBackendUrl('https://user:pass@example.com'), /credentials/);

  assert.equal(validateAgentCode('SHOP-PC_01.a'), 'SHOP-PC_01.a');
  assert.throws(() => validateAgentCode('BAD CODE\nINJECT=1'), /Invalid Agent Code/);

  assert.equal(validateAgentToken('abcdef1234567890_.-XYZ'), 'abcdef1234567890_.-XYZ');
  assert.throws(() => validateAgentToken('short'), /Invalid AGENT_TOKEN/);
  assert.throws(() => validateAgentToken('validtoken1234567890\nEVIL=1'), /Invalid AGENT_TOKEN/);

  assert.throws(() => validateSumatraPath('C:\\Sumatra.exe\nEVIL=1'), /forbidden/);
});

test('H-18: JobProcessor never reports failed after spooling succeeds and persists pending_ack until backend acknowledges', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sp-post-spool-test-'));
  try {
    const stateFile = path.join(tmpDir, 'agent-state.json');
    const store = new StateStore(stateFile);
    const pdfPayload = Buffer.from('%PDF-1.4\npost-spool-bytes');
    const expectedHash = sha256Hex(pdfPayload);
    const reportedStatuses = [];
    let allowAck = false;

    const mockApi = {
      claimJob: async () => ({
        job: {
          id: 77,
          jobNumber: 'SP-ACK-77',
          fileChecksum: expectedHash,
          windowsPrinterName: 'Canon imageRUNNER 2870',
          instructions: { colorMode: 'bw', sides: 'single', paperSize: 'A4', copies: 1 },
        },
      }),
      updateJobStatus: async (_jobId, payload) => {
        reportedStatuses.push(payload.status);
        if (payload.status === 'completed' && !allowAck) {
          throw new Error('Backend temporary 503');
        }
      },
      downloadJobFile: async (_jobId, destPath) => {
        await fsp.mkdir(path.dirname(destPath), { recursive: true });
        await fsp.writeFile(destPath, pdfPayload);
        return { destPath, expectedChecksum: expectedHash };
      },
    };

    const processor = new JobProcessor({
      apiClient: mockApi,
      stateStore: store,
      workDir: tmpDir,
      retryBaseDelayMs: 5,
      unlinkRetryDelayMs: 5,
      inspectPrinters: async () => [],
      printRunner: {
        runSumatraPrint: async () => ({ ok: true }),
      },
      spooler: {
        getSpoolerJobs: async () => [],
        trackSpoolerCompletion: async ({ printPromise }) => {
          await printPromise;
          return { outcome: 'completed', spoolerJobId: null };
        },
      },
    });

    processor.setCachedPrinters([
      {
        windowsPrinterName: 'Canon imageRUNNER 2870',
        status: 'online',
        supportsColor: false,
        supportsDuplex: true,
        supportedPaperSizes: ['A4'],
      },
    ]);

    await processor.executeSingleJob({ id: 77 });

    // Must NEVER report 'failed' after spooling succeeded
    assert.equal(reportedStatuses.includes('failed'), false);
    assert.equal(reportedStatuses.filter((s) => s === 'completed').length, 3);

    // Must remain in stateStore as 'pending_ack' until acknowledged
    const persisted = store.getJob(77);
    assert.ok(persisted);
    assert.equal(persisted.phase, 'pending_ack');
    assert.equal(persisted.pendingStatusPayload.status, 'completed');

    // Periodic retry succeeds once backend recovers and then clears stateStore
    allowAck = true;
    await processor.retryPendingJobs();
    assert.equal(store.getJob(77), null);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('H-18: JobProcessor fails with PRINTER_INSPECTION_FAILED when inspection fails and no fresh cache exists (no synthetic fallback)', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sp-no-fake-test-'));
  try {
    const store = new StateStore(path.join(tmpDir, 'agent-state.json'));
    const pdfPayload = Buffer.from('%PDF-1.4\ncheck-bytes');
    const expectedHash = sha256Hex(pdfPayload);
    const terminalUpdates = [];

    const mockApi = {
      claimJob: async () => ({
        job: {
          id: 55,
          jobNumber: 'SP-55',
          fileChecksum: expectedHash,
          windowsPrinterName: 'Canon imageRUNNER 2870',
          instructions: { colorMode: 'bw', sides: 'single', paperSize: 'A4', copies: 1 },
        },
      }),
      updateJobStatus: async (_jobId, payload) => {
        terminalUpdates.push(payload);
      },
      downloadJobFile: async (_jobId, destPath) => {
        await fsp.writeFile(destPath, pdfPayload);
        return { destPath, expectedChecksum: expectedHash };
      },
    };

    const processor = new JobProcessor({
      apiClient: mockApi,
      stateStore: store,
      workDir: tmpDir,
      retryBaseDelayMs: 5,
      inspectSinglePrinter: async () => {
        throw new Error('WMI unavailable');
      },
      inspectPrinters: async () => {
        throw new Error('WMI unavailable');
      },
      printRunner: {
        runSumatraPrint: async () => {
          throw new Error('Should never attempt to print when inspection fails');
        },
      },
    });

    await processor.executeSingleJob({ id: 55 });
    const finalStatus = terminalUpdates[terminalUpdates.length - 1];
    assert.equal(finalStatus.status, 'failed');
    assert.equal(finalStatus.errorCode, 'PRINTER_INSPECTION_FAILED');
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('H-18: Path traversal neutralization, stale PDF sweep, and spooler uncertain check when job unobserved', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sp-path-sweep-test-'));
  try {
    // Path traversal attempt falls back safely to job-<id>.pdf inside workDir
    const safePath = JobProcessor.resolveSafeJobPdfPath(tmpDir, 123, '../../Windows/System32/evil');
    assert.equal(safePath, path.resolve(tmpDir, 'job-123.pdf'));
    assert.ok(safePath.startsWith(path.resolve(tmpDir) + path.sep));

    // Stale PDF sweep deletes untracked PDFs and leaves non-PDF files untouched
    const stalePdf = path.join(tmpDir, 'stale-customer.pdf');
    const lockFile = path.join(tmpDir, 'agent.pid.lock');
    await fsp.writeFile(stalePdf, '%PDF-1.4\nstale');
    await fsp.writeFile(lockFile, '{"pid":1}');

    const store = new StateStore(path.join(tmpDir, 'state.json'));
    const processor = new JobProcessor({
      apiClient: { updateJobStatus: async () => {} },
      stateStore: store,
      workDir: tmpDir,
      unlinkRetryDelayMs: 5,
    });
    await processor.sweepStaleWorkFiles(0);
    assert.equal(fs.existsSync(stalePdf), false);
    assert.equal(fs.existsSync(lockFile), true);

    // Local pause is preserved even when remote pause toggles off
    processor.setLocalPaused(true);
    processor.setRemotePaused(false);
    assert.equal(processor.paused, true);
    processor.setLocalPaused(false);
    assert.equal(processor.paused, false);

    // trackSpoolerCompletion returns uncertain if job unobserved and printer is offline/paused/error
    const uncertainOffline = await trackSpoolerCompletion({
      windowsPrinterName: 'Canon',
      preExistingJobIds: new Set(),
      timeoutMs: 200,
      postPrintGraceMs: 10,
      pollIntervalMs: 10,
      printPromise: Promise.resolve(),
      _getSpoolerJobs: async () => [],
      _getSinglePrinterHealth: async () => ({ status: 'offline', statusMessage: 'Offline' }),
    });
    assert.equal(uncertainOffline.outcome, 'uncertain');
    assert.equal(uncertainOffline.errorCode, 'PRINTER_OFFLINE');
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('H-18: HealthServer enforces Host header, rejects Origin header, and requires Bearer/X-Agent-Control-Token on /pause and /resume', () => {
  let paused = false;
  const controlToken = 'test-local-control-token-123456';
  const port = 4100;
  const handler = createHealthRequestHandler({
    port,
    controlToken,
    getStatus: () => ({ status: paused ? 'paused' : 'running' }),
    onPause: () => { paused = true; },
    onResume: () => { paused = false; },
  });

  const invoke = ({ method, urlPath, headers = {} }) => {
    const normalizedHeaders = {};
    for (const [k, v] of Object.entries(headers)) {
      normalizedHeaders[k.toLowerCase()] = v;
    }
    const resHeaders = {};
    let statusCode = 0;
    let body = '';
    const req = { method, url: urlPath, headers: normalizedHeaders };
    const res = {
      setHeader(k, v) { resHeaders[k.toLowerCase()] = v; },
      writeHead(code) { statusCode = code; },
      end(chunk) { body = String(chunk || ''); },
    };
    handler(req, res);
    return { status: statusCode, headers: resHeaders, body };
  };

  // Valid GET /health
  const okHealth = invoke({ method: 'GET', urlPath: '/health', headers: { Host: `127.0.0.1:${port}` } });
  assert.equal(okHealth.status, 200);

  // Spoofed Host header -> 403
  const badHost = invoke({ method: 'GET', urlPath: '/health', headers: { Host: 'evil.com:4100' } });
  assert.equal(badHost.status, 403);

  // Non-empty Origin header -> 403
  const badOrigin = invoke({
    method: 'POST',
    urlPath: '/pause',
    headers: { Host: `127.0.0.1:${port}`, Origin: 'https://evil.example', Authorization: `Bearer ${controlToken}` },
  });
  assert.equal(badOrigin.status, 403);

  // Missing token on POST /pause -> 401
  const noAuth = invoke({ method: 'POST', urlPath: '/pause', headers: { Host: `127.0.0.1:${port}` } });
  assert.equal(noAuth.status, 401);
  assert.equal(paused, false);

  // Valid Bearer token on POST /pause -> 200
  const okPause = invoke({
    method: 'POST',
    urlPath: '/pause',
    headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${controlToken}` },
  });
  assert.equal(okPause.status, 200);
  assert.equal(paused, true);

  // Valid X-Agent-Control-Token on POST /resume -> 200
  const okResume = invoke({
    method: 'POST',
    urlPath: '/resume',
    headers: { Host: `127.0.0.1:${port}`, 'X-Agent-Control-Token': controlToken },
  });
  assert.equal(okResume.status, 200);
  assert.equal(paused, false);
});

test('M-9: WsClient strips query token, uses Authorization header, stops permanently on HTTP 401/403, and respects wsEnabled=false', () => {
  const constructed = [];
  class FakeWs extends EventEmitter {
    constructor(url, opts) {
      super();
      this.url = url;
      this.opts = opts;
      this.readyState = 1;
      this.terminated = false;
      constructed.push(this);
    }
    terminate() { this.terminated = true; }
    close() { this.readyState = 3; }
  }

  // Disabled via wsEnabled=false -> never connects
  const disabledClient = new WsClient({
    wsUrl: 'wss://example.com/ws/print-agent',
    agentToken: 'secret-token-1234567890',
    wsEnabled: false,
    WebSocketImpl: FakeWs,
  });
  disabledClient.connect();
  assert.equal(constructed.length, 0);

  // Strips ?token= from URL and passes Authorization header
  const client = new WsClient({
    wsUrl: 'wss://example.com/ws/print-agent?token=leaked',
    agentToken: 'secret-token-1234567890',
    wsEnabled: true,
    WebSocketImpl: FakeWs,
  });
  client.connect();
  assert.equal(constructed.length, 1);
  assert.equal(constructed[0].url, 'wss://example.com/ws/print-agent');
  assert.equal(constructed[0].opts.headers.Authorization, 'Bearer secret-token-1234567890');

  // HTTP 503 unexpected-response must NOT wedge in CONNECTING; must terminate & schedule reconnect
  const retryClient = new WsClient({
    wsUrl: 'wss://example.com/ws/print-agent',
    agentToken: 'secret-token-1234567890',
    wsEnabled: true,
    WebSocketImpl: FakeWs,
  });
  retryClient.connect();
  assert.equal(constructed.length, 2);
  let resumed = false;
  let destroyed = false;
  constructed[1].emit(
    'unexpected-response',
    { destroy: () => { destroyed = true; } },
    { statusCode: 503, resume: () => { resumed = true; } }
  );
  assert.equal(retryClient.stopped, false);
  assert.equal(retryClient.ws, null);
  assert.equal(constructed[1].terminated, true);
  assert.equal(resumed, true);
  assert.equal(destroyed, true);
  assert.ok(retryClient.reconnectTimer, 'Should schedule reconnect timer on transient 503');
  retryClient.stop();

  // HTTP 401 unexpected-response stops reconnecting permanently
  constructed[0].emit('unexpected-response', {}, { statusCode: 401 });
  assert.equal(client.stopped, true);
  assert.equal(constructed[0].terminated, true);
});

test('M-14 & L-10: StateStore corrupt recovery, single-instance lockfile, ApiClient streaming cap, and exact PDF xref generation', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sp-m14-test-'));
  try {
    // 1. StateStore recovers corrupted JSON and backs it up
    const stateFile = path.join(tmpDir, 'agent-state.json');
    await fsp.writeFile(stateFile, '{corrupt json!!!');
    const store = new StateStore(stateFile);
    assert.deepEqual(store.getAllJobs(), []);
    const dirEntries = await fsp.readdir(tmpDir);
    assert.ok(dirEntries.some((f) => f.startsWith('agent-state.json.corrupt.')));

    // 2. Single-instance lockfile cleans stale dead PID and prevents duplicate acquisition
    const lockDir = path.join(tmpDir, 'lock-test');
    await fsp.mkdir(lockDir, { recursive: true });
    await fsp.writeFile(path.join(lockDir, 'agent.pid.lock'), JSON.stringify({ pid: 99999999 }));
    const lockPath = acquireSingleInstanceLock(lockDir);
    assert.ok(fs.existsSync(lockPath));
    releaseSingleInstanceLock(lockPath);
    assert.equal(fs.existsSync(lockPath), false);

    // 3. ApiClient streaming download enforces byte cap and removes partial file
    const mockStreamFetch = async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/pdf' }),
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(600).fill(0x41));
          controller.enqueue(new Uint8Array(600).fill(0x42));
          controller.close();
        },
      }),
    });
    const api = new ApiClient({
      backendUrl: 'http://127.0.0.1:4000',
      agentToken: 'valid-agent-token-1234567890',
      maxDownloadBytes: 1024,
      fetchImpl: mockStreamFetch,
    });
    const dest = path.join(tmpDir, 'oversize.pdf');
    await assert.rejects(() => api.downloadJobFile(1, dest), (err) => err.code === 'PDF_TOO_LARGE');
    assert.equal(fs.existsSync(dest), false);

    // 4. buildTestPagePdf generates exact /Length and valid xref offsets
    const pdfBuf = buildTestPagePdf('Canon imageRUNNER 2870 (Shop #1)');
    const pdfText = pdfBuf.toString('latin1');
    assert.ok(pdfText.startsWith('%PDF-1.4\n'));
    const startXrefMatch = pdfText.match(/startxref\n(\d+)\n%%EOF/);
    assert.ok(startXrefMatch);
    const xrefOffset = Number(startXrefMatch[1]);
    assert.equal(pdfText.slice(xrefOffset, xrefOffset + 4), 'xref');
    const lenMatch = pdfText.match(/\/Length (\d+) >> stream\n([\s\S]*?)\nendstream/);
    assert.ok(lenMatch);
    assert.equal(Number(lenMatch[1]), Buffer.byteLength(lenMatch[2], 'latin1'));
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Windows false WorkOffline handling, set_online script, and ignoreOfflineStatus bypass', async () => {
  // 1. Stale WMI WorkOffline=true with Get-Printer Normal and PrinterState=0 resolves to online
  assert.equal(
    mapWindowsPrinterStatus({
      printerStatus: 3,
      detectedErrorState: 0,
      workOffline: true,
      printerState: 0,
      spoolerPrinterStatus: 'Normal',
    }).status,
    'online'
  );

  // 2. Genuine WorkOffline=true with Offline state bit (0x80) stays offline
  assert.equal(
    mapWindowsPrinterStatus({
      printerStatus: 3,
      detectedErrorState: 0,
      workOffline: true,
      printerState: 128,
      spoolerPrinterStatus: 'Offline',
    }).status,
    'offline'
  );

  // 3. PrinterStatus=2 (Unknown) with Get-Printer Normal resolves to online
  assert.equal(
    mapWindowsPrinterStatus({
      printerStatus: 2,
      detectedErrorState: 0,
      workOffline: false,
      printerState: 0,
      spoolerPrinterStatus: 'Normal',
    }).status,
    'online'
  );

  // 4. set_online and resume scripts clear WorkOffline=$false and resume printer
  const setOnlinePs = buildControlPrinterScript({
    windowsPrinterName: 'Canon G3030 series HTTP',
    action: 'set_online',
  });
  assert.ok(setOnlinePs.includes('WorkOffline = $false'));
  assert.ok(setOnlinePs.includes('Resume-Printer'));

  // 5. PrinterSelector allows offline printer ONLY when ignoreOfflineStatus=true (still blocks paper_out/jam)
  const offlinePrinter = [
    {
      windowsPrinterName: 'Canon G3030 series HTTP',
      status: 'offline',
      statusMessage: 'Printer is set to Work Offline in Windows',
      supportsColor: true,
      supportsDuplex: false,
      supportedPaperSizes: ['A4'],
    },
  ];
  const blocked = validatePrinterAndCapabilities(
    {
      windowsPrinterName: 'Canon G3030 series HTTP',
      instructions: { colorMode: 'color', sides: 'single', paperSize: 'A4', copies: 1 },
    },
    offlinePrinter
  );
  assert.equal(blocked.ok, false);
  assert.equal(blocked.errorCode, 'PRINTER_OFFLINE');

  const bypassed = validatePrinterAndCapabilities(
    {
      windowsPrinterName: 'Canon G3030 series HTTP',
      instructions: { colorMode: 'color', sides: 'single', paperSize: 'A4', copies: 1, ignoreOfflineStatus: true },
    },
    offlinePrinter
  );
  assert.equal(bypassed.ok, true);

  const paperOutStillBlocked = validatePrinterAndCapabilities(
    {
      windowsPrinterName: 'Canon G3030 series HTTP',
      instructions: { colorMode: 'color', sides: 'single', paperSize: 'A4', copies: 1, ignoreOfflineStatus: true },
    },
    [{ ...offlinePrinter[0], status: 'paper_out' }]
  );
  assert.equal(paperOutStillBlocked.ok, false);
  assert.equal(paperOutStillBlocked.errorCode, 'PRINTER_PAPER_OUT');

  // 6. trackSpoolerCompletion succeeds when ignoreOfflineStatus=true and WMI still reports offline
  const trackRes = await trackSpoolerCompletion({
    windowsPrinterName: 'Canon G3030 series HTTP',
    printPromise: Promise.resolve(),
    postPrintGraceMs: 10,
    pollIntervalMs: 5,
    ignoreOfflineStatus: true,
    _getSpoolerJobs: async () => [],
    _getSinglePrinterHealth: async () => ({ status: 'offline', statusMessage: 'Printer is set to Work Offline in Windows' }),
  });
  assert.equal(trackRes.outcome, 'completed');
});

test('Full Audit: trackSpoolerCompletion rejects when printPromise rejects, and permanent 404 clears pending_ack state', async () => {
  await assert.rejects(
    () =>
      trackSpoolerCompletion({
        windowsPrinterName: 'Canon G3030 series HTTP',
        printPromise: Promise.reject(new Error('SumatraPDF exited with code 1')),
        postPrintGraceMs: 10,
        pollIntervalMs: 5,
        _getSpoolerJobs: async () => [],
        _getSinglePrinterHealth: async () => ({ status: 'online', statusMessage: 'Ready' }),
      }),
    /SumatraPDF exited with code 1/
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-audit-404-'));
  const statePath = path.join(tmpDir, 'agent-state.json');
  const store = new StateStore(statePath);
  store.setJobPhase(999, 'pending_ack', {
    jobNumber: 'SP-999',
    pendingStatusPayload: { status: 'completed' },
  });
  assert.ok(store.getJob(999));

  const proc = new JobProcessor({
    apiClient: {
      updateJobStatus: async () => {
        const err = new Error('Job not found');
        err.status = 404;
        throw err;
      },
    },
    stateStore: store,
    workDir: tmpDir,
  });

  await proc.retryPendingJobs();
  assert.equal(store.getJob(999), null, 'Permanent 404 must clear pending_ack from stateStore');
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
