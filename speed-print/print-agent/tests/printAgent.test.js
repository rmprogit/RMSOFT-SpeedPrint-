const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');

const { validatePrinterAndCapabilities } = require('../src/printer/printerSelector');
const { mapWindowsPrinterStatus } = require('../src/printer/capabilityInspector');
const { buildSumatraArgs } = require('../src/printer/sumatraRunner');
const { verifyFileChecksum, sha256File } = require('../src/services/checksumService');
const { sha256Hex } = require('../../backend/src/utils/crypto');
const StateStore = require('../src/queue/stateStore');
const JobProcessor = require('../src/queue/jobProcessor');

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

test('SumatraPDF argument builder constructs exact duplex/color/paper/copies switches', () => {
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
});

test('JobProcessor crash recovery reports uncertain when restart occurred mid-spool instead of reprinting', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sp-agent-test-'));
  try {
    const stateFile = path.join(tmpDir, 'agent-state.json');
    const store = new StateStore(stateFile);
    store.setJobPhase(42, 'spooling', { targetPrinterName: 'Canon imageRUNNER 2870' });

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
    });

    await processor.recoverCrashState();
    assert.equal(updates.length, 1);
    assert.equal(updates[0].jobId, 42);
    assert.equal(updates[0].payload.status, 'uncertain');
    assert.equal(updates[0].payload.requiresManualRecovery, true);
    assert.equal(store.getJob(42), null);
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

test('JobProcessor uses fresh cached printers and runs trackSpoolerCompletion concurrently with printing', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sp-job-fast-test-'));
  try {
    const stateFile = path.join(tmpDir, 'agent-state.json');
    const store = new StateStore(stateFile);
    const pdfPayload = Buffer.from('%PDF-1.4\nfast-test-bytes');
    const expectedHash = sha256Hex(pdfPayload);
    const statuses = [];
    let inspectCalls = 0;
    let printFinishedDuringTrack = false;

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
        statuses.push({ jobId, ...payload });
      },
      downloadJobFile: async (_jobId, destPath) => {
        await fsp.mkdir(path.dirname(destPath), { recursive: true });
        await fsp.writeFile(destPath, pdfPayload);
      },
    };

    const processor = new JobProcessor({
      apiClient: mockApi,
      stateStore: store,
      inspectPrinters: async () => {
        inspectCalls += 1;
        return [];
      },
      printRunner: {
        runSumatraPrint: async () => {
          await new Promise((r) => setTimeout(r, 40));
          return { ok: true };
        },
      },
      spooler: {
        getSpoolerJobs: async () => [],
        trackSpoolerCompletion: async ({ printPromise, onSpoolerJobDetected }) => {
          // Verify printPromise was passed immediately rather than awaited sequentially beforehand
          assert.ok(printPromise && typeof printPromise.then === 'function');
          if (onSpoolerJobDetected) await onSpoolerJobDetected(777);
          await printPromise;
          printFinishedDuringTrack = true;
          return { outcome: 'completed', spoolerJobId: 777 };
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
    assert.equal(inspectCalls, 0);
    assert.equal(printFinishedDuringTrack, true);
    assert.equal(statuses[statuses.length - 1].status, 'completed');
    assert.equal(statuses[statuses.length - 1].spoolerJobId, 777);
    assert.equal(store.getJob(99), null);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
