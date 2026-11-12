const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../../.env') });

process.env.NODE_ENV = 'test';
process.env.PORT = '3999';
process.env.DB_NAME = process.env.TEST_DB_NAME || 'speed_print_test';
process.env.APP_BASE_URL = 'http://127.0.0.1:3999';

const { start } = require('../../src/server');
const db = require('../../src/config/database');
const { PDFDocument } = require('pdf-lib');

async function makeSamplePdfBuffer(pages = 3) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i += 1) {
    doc.addPage([595.28, 841.89]);
  }
  return Buffer.from(await doc.save());
}

async function simulateCustomer(id, baseUrl, pdfBuffer) {
  const started = Date.now();
  const sessResp = await fetch(`${baseUrl}/api/customer/session`);
  if (!sessResp.ok) throw new Error(`Customer ${id} session failed: ${sessResp.status}`);
  const sessJson = await sessResp.json();
  const setCookies = sessResp.headers.getSetCookie ? sessResp.headers.getSetCookie() : [];
  const cookieHeader = setCookies.map((c) => c.split(';')[0]).join('; ');

  const fd = new FormData();
  fd.append('pdf', new Blob([pdfBuffer], { type: 'application/pdf' }), `load-${id}.pdf`);

  const uploadResp = await fetch(`${baseUrl}/api/customer/upload-pdf`, {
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

  const priceResp = await fetch(`${baseUrl}/api/print/calculate-price`, {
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

async function main() {
  const server = await start();
  const baseUrl = 'http://127.0.0.1:3999';
  const concurrency = 10;

  try {
    const [healthRes, kioskRes, adminRes] = await Promise.all([
      fetch(`${baseUrl}/api/health`),
      fetch(`${baseUrl}/`),
      fetch(`${baseUrl}/admin/`),
    ]);
    if (!healthRes.ok || !kioskRes.ok || !adminRes.ok) {
      throw new Error(`Probe failed: health=${healthRes.status}, kiosk=${kioskRes.status}, admin=${adminRes.status}`);
    }

    const pdfBuffer = await makeSamplePdfBuffer(4);
    const t0 = Date.now();
    const results = await Promise.allSettled(
      Array.from({ length: concurrency }, (_, i) => simulateCustomer(i + 1, baseUrl, pdfBuffer))
    );
    const elapsed = Date.now() - t0;

    const passed = results.filter((r) => r.status === 'fulfilled').map((r) => r.value);
    const failed = results.filter((r) => r.status === 'rejected').map((r) => r.reason.message);
    const avgMs = passed.length ? Math.round(passed.reduce((s, r) => s + r.durationMs, 0) / passed.length) : 0;

    console.log(
      JSON.stringify(
        {
          probes: { health: healthRes.status, kiosk: kioskRes.status, admin: adminRes.status },
          concurrency,
          totalElapsedMs: elapsed,
          succeeded: passed.length,
          failed: failed.length,
          avgCustomerFlowMs: avgMs,
          errors: failed,
        },
        null,
        2
      )
    );
    if (failed.length > 0) process.exitCode = 1;
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await db.closePool();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

