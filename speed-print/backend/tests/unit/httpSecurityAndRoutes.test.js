const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { PassThrough } = require('stream');
const http = require('http');

process.env.NODE_ENV = 'test';
process.env.RAZORPAY_KEY_ID = 'rzp_test_http';
process.env.RAZORPAY_KEY_SECRET = 'rzp_test_secret_http_1234567890';
process.env.RAZORPAY_WEBHOOK_SECRET = 'rzp_wh_secret_http_1234567890';

const db = require('../../src/config/database');
const app = require('../../src/app');
const serverEntry = require('../../src/server');
const { sha256Hex, hmacSha256Hex } = require('../../src/utils/crypto');

/**
 * Invokes the Express app in-process without binding TCP sockets,
 * allowing security/routing tests to run inside restricted sandboxes.
 */
function dispatchApp({ method = 'GET', url = '/', headers = {}, body = '' }) {
  return new Promise((resolve, reject) => {
    const socket = new PassThrough();
    socket.resume();
    const req = new http.IncomingMessage(socket);
    req.method = method;
    req.url = url;
    req.headers = {};
    for (const [k, v] of Object.entries(headers)) {
      req.headers[k.toLowerCase()] = v;
    }

    const res = new http.ServerResponse(req);
    res.assignSocket(socket);
    socket.on('drain', () => res.emit('drain'));
    const chunks = [];
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    res.write = (chunk, enc, cb) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, enc));
      return origWrite(chunk, enc, cb);
    };
    res.end = (chunk, enc, cb) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, enc));
      const rawBody = Buffer.concat(chunks);
      origEnd(chunk, enc, cb);
      res.detachSocket(socket);
      socket.destroy();
      const outHeaders = res.getHeaders();
      let json = null;
      if (String(outHeaders['content-type'] || '').includes('application/json')) {
        try {
          json = JSON.parse(rawBody.toString('utf8'));
        } catch {
          json = null;
        }
      }
      resolve({ status: res.statusCode, headers: outHeaders, body: json, rawBody, text: rawBody.toString('utf8') });
    };

    app.handle(req, res, (err) => {
      if (err) reject(err);
    });

    if (body) {
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
      req.push(buf);
    }
    req.push(null);
  });
}

test('HTTP security, static isolation, webhook raw signature, and auth boundaries', async () => {
  const originalPool = db.getPool();
  db.setPool({
    execute: async (sql) => {
      if (sql.includes('FROM printer_agents')) {
        return [[{ id: 1, agent_code: 'AGENT-1', status: 'revoked', token_hash: sha256Hex('revoked_tok') }]];
      }
      if (sql.includes('FROM payment_webhook_events')) {
        return [[]];
      }
      return [[]];
    },
    query: async (sql) => {
      if (
        String(sql).includes('FROM system_settings') ||
        String(sql).includes('FROM pricing_rules') ||
        String(sql).includes('FROM printers')
      ) {
        return [[]];
      }
      return [[{ ok: 1 }]];
    },
  });

  try {
    // 1. Server entrypoint exports Express app with start/createServer helpers (Vercel + CLI compatible)
    assert.equal(typeof serverEntry, 'function');
    assert.equal(typeof serverEntry.start, 'function');
    assert.equal(typeof serverEntry.createServer, 'function');

    // 1b. Storage paths must never be publicly accessible
    const s1 = await dispatchApp({ url: '/storage/uploads/secret.pdf' });
    assert.equal(s1.status, 404);
    const s2 = await dispatchApp({ url: '/storage/processed/secret.pdf' });
    assert.equal(s2.status, 404);

    // 2. Security headers applied by Helmet
    const health = await dispatchApp({ url: '/api/health' });
    assert.equal(health.status, 200);
    assert.equal(health.body.status, 'ok');
    assert.equal(health.headers['x-content-type-options'], 'nosniff');
    assert.ok(health.headers['content-security-policy']);

    // 3. QR SVG & PNG generation + /scan route
    const qrRes = await dispatchApp({ url: '/api/qr.svg?text=SP202611110001' });
    assert.equal(qrRes.status, 200);
    assert.match(String(qrRes.headers['content-type']), /svg/);
    assert.ok(qrRes.text.includes('<svg'));

    const qrPngRes = await dispatchApp({ url: '/api/qr.png?text=SPK-AABBCCDD' });
    assert.equal(qrPngRes.status, 200);
    assert.match(String(qrPngRes.headers['content-type']), /png/);
    assert.deepEqual([...qrPngRes.rawBody.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);

    const kioskRes = await dispatchApp({ url: '/' });
    assert.equal(kioskRes.status, 200);
    assert.ok(kioskRes.text.includes('RMSoftSpeed'));
    assert.ok(kioskRes.text.includes('id="btnProceedToPay"'));
    assert.ok(kioskRes.text.includes('id="btnProceedCash"'));
    assert.ok(kioskRes.text.includes('id="kioskCashBox"'));

    const scanRes = await dispatchApp({ url: '/scan' });
    assert.equal(scanRes.status, 200);
    assert.ok(scanRes.text.includes('RMSoftSpeed'));
    assert.ok(scanRes.text.includes('Scan Shop Print Barcode'));
    assert.ok(scanRes.text.includes('id="btnScanPayRazorpay"'));
    assert.ok(scanRes.text.includes('id="btnScanPayCash"'));
    assert.ok(scanRes.text.includes('id="scanCashBox"'));

    const sessRes = await dispatchApp({ url: '/api/customer/session' });
    assert.equal(sessRes.status, 200);
    assert.equal(sessRes.body.paymentCapabilities.cashCounterEnabled, true);
    assert.equal(sessRes.body.paymentCapabilities.upiMerchantName, 'RMSoftSpeed');

    // Separate Admin Console routes (.html and extensionless clean URLs)
    const adminRoutes = [
      ['/admin/', 'data-page="overview"'],
      ['/admin/orders.html', 'data-page="orders"'],
      ['/admin/orders', 'data-page="orders"'],
      ['/admin/printers.html', 'data-page="printers"'],
      ['/admin/print-setup.html', 'data-page="print-setup"'],
      ['/admin/print-setup', 'data-page="print-setup"'],
      ['/admin/barcodes.html', 'data-page="barcodes"'],
      ['/admin/barcodes', 'data-page="barcodes"'],
      ['/admin/pricing.html', 'data-page="pricing"'],
      ['/admin/gateway.html', 'data-page="gateway"'],
      ['/admin/payments.html', 'data-page="payments"'],
      ['/admin/reports.html', 'data-page="reports"'],
      ['/admin/settings.html', 'data-page="settings"'],
      ['/admin/staff.html', 'data-page="staff"'],
      ['/admin/audit.html', 'data-page="audit"'],
    ];
    for (const [routeUrl, expectedAttr] of adminRoutes) {
      const r = await dispatchApp({ url: routeUrl });
      assert.equal(r.status, 200, `Expected HTTP 200 for ${routeUrl}`);
      assert.ok(r.text.includes(expectedAttr), `Expected ${expectedAttr} in ${routeUrl}`);
      assert.ok(r.text.includes('/admin/js/admin-shell.js'), `Expected admin-shell.js in ${routeUrl}`);
    }

    // Ensure zero inline <script> blocks across ALL customer & admin HTML pages (strict Helmet CSP)
    const adminHtmlFiles = fs
      .readdirSync(path.resolve(__dirname, '../../../frontend/admin'))
      .filter((name) => name.endsWith('.html'))
      .map((name) => path.resolve(__dirname, '../../../frontend/admin', name));
    const htmlPages = [
      path.resolve(__dirname, '../../../frontend/customer/index.html'),
      path.resolve(__dirname, '../../../frontend/customer/scan.html'),
      path.resolve(__dirname, '../../../frontend/customer/track.html'),
      ...adminHtmlFiles,
    ];
    for (const file of htmlPages) {
      const html = fs.readFileSync(file, 'utf8');
      assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), false, `Inline script detected in ${file}`);
      assert.equal(/\sonclick\s*=/i.test(html), false, `Inline onclick detected in ${file}`);
    }

    // 4. Unauthenticated admin access rejected across protected routes
    for (const protectedPath of [
      '/api/admin/dashboard',
      '/api/admin/printers/diagnostics',
      '/api/admin/printers/discover',
      '/api/admin/barcodes',
      '/api/admin/settings/payment',
      '/api/admin/users',
    ]) {
      const unauth = await dispatchApp({ url: protectedPath });
      assert.equal(unauth.status, 401, `Expected 401 for unauthenticated ${protectedPath}`);
    }

    // 4b. Unauthenticated cash counter order creation rejected cleanly
    const cashOrderBody = JSON.stringify({
      orderUuid: '11111111-1111-4111-8111-111111111111',
      colorMode: 'bw',
      paperSize: 'A4',
      sides: 'single',
      copies: 1,
      pageRangeSpec: 'all',
    });
    const unauthCash = await dispatchApp({
      method: 'POST',
      url: '/api/payment/create-cash-order',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(cashOrderBody)),
      },
      body: cashOrderBody,
    });
    assert.equal(unauthCash.status, 401);
    assert.equal(unauthCash.body.error, 'UNAUTHORIZED');

    // 5. Revoked print agent rejected
    const agentRevoked = await dispatchApp({
      url: '/api/print-agent/jobs',
      headers: { Authorization: 'Bearer revoked_tok' },
    });
    assert.equal(agentRevoked.status, 403);

    // 6. Webhook rejects forged HMAC signature on raw JSON body
    const forgedBody = '{"id":"evt_bad","event":"payment.captured"}';
    const whBad = await dispatchApp({
      method: 'POST',
      url: '/api/payment/webhook',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(forgedBody)),
        'X-Razorpay-Signature': 'forged_sig',
      },
      body: forgedBody,
    });
    assert.equal(whBad.status, 401);

    // 7. Webhook verifies exact raw body bytes signature when valid
    const rawBody = '{"id":"evt_ok","event":"ping"}';
    const validSig = hmacSha256Hex(process.env.RAZORPAY_WEBHOOK_SECRET, Buffer.from(rawBody));
    const whOk = await dispatchApp({
      method: 'POST',
      url: '/api/payment/webhook',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(rawBody)),
        'X-Razorpay-Signature': validSig,
        'X-Razorpay-Event-Id': 'evt_ok',
      },
      body: rawBody,
    });
    assert.equal(whOk.status, 200);
    assert.equal(whOk.body.ok, true);
  } finally {
    db.setPool(originalPool);
  }
});
