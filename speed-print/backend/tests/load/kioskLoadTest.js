/**
 * Concurrent Kiosk Load Test
 * Simulates N simultaneous kiosk customers uploading PDFs and calculating prices.
 * Usage: node tests/load/kioskLoadTest.js [baseUrl] [concurrency]
 */
const http = require('http');
const { PDFDocument } = require('pdf-lib');

const BASE_URL = process.argv[2] || 'http://127.0.0.1:4000';
const CONCURRENCY = Number(process.argv[3] || 15);

async function makeSamplePdfBuffer(pages = 3) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i += 1) {
    doc.addPage([595.28, 841.89]);
  }
  return Buffer.from(await doc.save());
}

async function simulateCustomer(id, pdfBuffer) {
  const started = Date.now();
  const sessResp = await fetch(`${BASE_URL}/api/customer/session`);
  if (!sessResp.ok) throw new Error(`Customer ${id} session failed: ${sessResp.status}`);
  const sessJson = await sessResp.json();
  const setCookies = sessResp.headers.getSetCookie ? sessResp.headers.getSetCookie() : [];
  const cookieHeader = setCookies.map((c) => c.split(';')[0]).join('; ');

  const fd = new FormData();
  fd.append('pdf', new Blob([pdfBuffer], { type: 'application/pdf' }), `load-${id}.pdf`);

  const uploadResp = await fetch(`${BASE_URL}/api/customer/upload-pdf`, {
    method: 'POST',
    headers: {
      Cookie: cookieHeader,
      'X-CSRF-Token': sessJson.csrfToken,
    },
    body: fd,
  });
  if (!uploadResp.ok) {
    const t = await uploadResp.text();
    throw new Error(`Customer ${id} upload failed (${uploadResp.status}): ${t}`);
  }
  const uploaded = await uploadResp.json();

  const priceResp = await fetch(`${BASE_URL}/api/print/calculate-price`, {
    method: 'POST',
    headers: {
      Cookie: cookieHeader,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      orderUuid: uploaded.orderUuid,
      pageRangeSpec: '1-2',
      colorMode: id % 2 === 0 ? 'bw' : 'color',
      paperSize: 'A4',
      sides: 'single',
      copies: 2,
    }),
  });
  if (!priceResp.ok) throw new Error(`Customer ${id} price calc failed: ${priceResp.status}`);
  const priced = await priceResp.json();

  return {
    id,
    durationMs: Date.now() - started,
    totalPages: uploaded.totalPages,
    totalAmount: priced.breakdown.totalAmount,
  };
}

async function run() {
  console.log(`Running SPEED PRINT concurrent load test against ${BASE_URL} (concurrency=${CONCURRENCY})...`);
  const pdfBuffer = await makeSamplePdfBuffer(4);
  const t0 = Date.now();
  const results = await Promise.allSettled(
    Array.from({ length: CONCURRENCY }, (_, idx) => simulateCustomer(idx + 1, pdfBuffer))
  );
  const elapsed = Date.now() - t0;

  const passed = results.filter((r) => r.status === 'fulfilled').map((r) => r.value);
  const failed = results.filter((r) => r.status === 'rejected').map((r) => r.reason.message);

  const avgMs =
    passed.length > 0 ? Math.round(passed.reduce((s, r) => s + r.durationMs, 0) / passed.length) : 0;

  console.log({
    concurrency: CONCURRENCY,
    totalElapsedMs: elapsed,
    succeeded: passed.length,
    failed: failed.length,
    avgCustomerFlowMs: avgMs,
    errors: failed.slice(0, 5),
  });

  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

run().catch((err) => {
  console.error('Load test error:', err);
  process.exit(1);
});

