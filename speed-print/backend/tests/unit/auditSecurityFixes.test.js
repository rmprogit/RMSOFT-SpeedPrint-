const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const JSZip = require('jszip');

process.env.NODE_ENV = 'test';

const { encryptSecret, decryptSecret } = require('../../src/utils/crypto');
const { parsePercentToBasisPoints } = require('../../src/utils/money');
const authService = require('../../src/services/authService');
const fileConvertService = require('../../src/services/fileConvertService');
const localPrinterService = require('../../src/services/localPrinterService');
const { computeMultiItemPriceBreakdown } = require('../../src/services/pricingService');
const { getSignedCookieValue, KIOSK_COOKIE } = require('../../src/middleware/csrfMiddleware');
const db = require('../../src/config/database');
const app = require('../../src/app');
const { PassThrough } = require('stream');
const http = require('http');
const vercelHandler = require('../../../../api/index');

test('Crypto utility enforces non-empty key and enc:v1 envelope on decrypt', () => {
  assert.throws(() => encryptSecret('secret', ''), /Encryption key is required/);
  assert.throws(() => decryptSecret('plaintext_without_envelope', 'valid_secret_key_32_chars_min!!'), /missing expected enc:v1/);
  assert.equal(
    decryptSecret('plaintext_without_envelope', 'valid_secret_key_32_chars_min!!', { allowPlaintextFallback: true }),
    'plaintext_without_envelope'
  );
});

test('Money parsePercentToBasisPoints rounds half-up instead of truncating', () => {
  assert.equal(parsePercentToBasisPoints('18.00'), 1800);
  assert.equal(parsePercentToBasisPoints('12.345'), 1235);
  assert.equal(parsePercentToBasisPoints('12.344'), 1234);
});

test('RBAC restricts audit:clear to super_admin only', () => {
  assert.equal(authService.hasPermission('super_admin', 'audit:clear'), true);
  assert.equal(authService.hasPermission('admin', 'audit:clear'), false);
  assert.equal(authService.hasPermission('auditor', 'payments:approve'), false);
});

test('fileConvertService rejects legacy .doc, unsupported WebP/GIF, and enforces DOCX page limit', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sp-audit-conv-'));
  try {
    // Legacy OLE .doc rejected cleanly with 400
    const docPath = path.join(tmpDir, 'legacy.doc');
    await fsp.writeFile(docPath, Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0x00, 0x01, 0x02, 0x03]));
    await assert.rejects(
      () => fileConvertService.ensurePdf(docPath, 'legacy.doc', 'application/msword'),
      (err) => err.statusCode === 400 && err.code === 'LEGACY_DOC_UNSUPPORTED'
    );

    // Unsupported GIF rejected cleanly with 400 instead of pdfkit 500
    const gifPath = path.join(tmpDir, 'anim.gif');
    await fsp.writeFile(gifPath, Buffer.from('GIF89a\x01\x00\x01\x00'));
    await assert.rejects(
      () => fileConvertService.ensurePdf(gifPath, 'anim.gif', 'image/gif'),
      (err) => err.statusCode === 400 && err.code === 'UNSUPPORTED_IMAGE_FORMAT'
    );

    // DOCX exceeding page limit rejected cleanly
    const zip = new JSZip();
    const breaks = '<w:p><w:r><w:t>P</w:t></w:r><w:r><w:br w:type="page"/></w:r></w:p>'.repeat(1005);
    zip.file(
      'word/document.xml',
      `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${breaks}</w:body></w:document>`
    );
    const hugeDocxBuf = await zip.generateAsync({ type: 'nodebuffer' });
    await assert.rejects(
      () => fileConvertService.convertDocxToPdf(hugeDocxBuf),
      (err) => err.statusCode === 422 && err.code === 'PDF_TOO_MANY_PAGES'
    );
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('localPrinterService blocks UNC Sumatra paths, non-Sumatra binaries, and CLI flag injection', () => {
  const unc = localPrinterService.resolveSumatraBinary('\\\\attacker\\share\\SumatraPDF.exe');
  assert.notEqual(unc.path, '\\\\attacker\\share\\SumatraPDF.exe');

  const cmd = localPrinterService.resolveSumatraBinary('C:\\Windows\\System32\\cmd.exe');
  assert.notEqual(cmd.path, 'C:\\Windows\\System32\\cmd.exe');

  assert.throws(
    () =>
      localPrinterService.buildSumatraArgs({
        windowsPrinterName: '-evil-flag',
        pdfPath: 'C:\\temp\\a.pdf',
        instructions: { copies: 1 },
      }),
    /cannot start with/
  );

  // Paper size injection stripped/ignored
  const safeArgs = localPrinterService.buildSumatraArgs({
    windowsPrinterName: 'Canon BW',
    pdfPath: 'C:\\temp\\a.pdf',
    instructions: { copies: 'NaN', paperSize: 'A4,50x,color', sides: 'single', colorMode: 'bw' },
  });
  assert.equal(safeArgs[3], '1x,simplex,monochrome,fit');
});

test('Pricing engine multiplies fixed-amount by copies and reconciles multi-item line subtotals', () => {
  const rule = {
    color_mode: 'bw',
    sides: 'single',
    paper_size: 'A4',
    pricing_unit: 'per_page',
    unit_price: '2.00',
    min_order_amount: '0.00',
    discount_percent: '0.00',
    is_active: 1,
  };
  const tax = {
    gstEnabled: true,
    gstRatePercent: '18.00',
    globalMinOrderAmount: '0.00',
    globalDiscountPercent: '0.00',
    maxCopies: 200,
  };
  const res = computeMultiItemPriceBreakdown({
    items: [
      { id: 1, document_token: 't1', original_filename: 'a.pdf', total_pages: 2 },
      { id: 2, document_token: 't2', original_filename: 'b.pdf', total_pages: 3 },
    ],
    colorMode: 'bw',
    paperSize: 'A4',
    sides: 'single',
    copies: 2,
    pricingRule: rule,
    taxSettings: tax,
    fixedAmount: '59.00',
  });
  assert.equal(res.totalAmount, '118.00');
  assert.equal(res.taxableAmount, '100.00');
  const sumLinePaise = res.itemBreakdowns.reduce((a, b) => a + b.lineSubtotalPaise, 0);
  assert.equal(sumLinePaise, res.taxablePaise);
});

test('Vercel api/index.js wrapper blocks path traversal and direct invocation', () => {
  const callWrapper = (url) => {
    const res = {
      statusCode: 200,
      body: null,
      setHeader() {},
      end(chunk) {
        try {
          this.body = JSON.parse(String(chunk || ''));
        } catch {
          this.body = String(chunk || '');
        }
      },
    };
    vercelHandler({ url, headers: {} }, res);
    return { statusCode: res.statusCode, body: res.body };
  };

  assert.equal(callWrapper('/api/index.js?__path=../admin/users').statusCode, 400);
  assert.equal(callWrapper('/api/index.js?__path=admin/users?foo=1').statusCode, 400);
  assert.equal(callWrapper('/api/index.js').statusCode, 404);
});

function dispatchInProcess({ method = 'GET', url = '/', headers = {}, body = '' }) {
  return new Promise((resolve, reject) => {
    const socket = new PassThrough();
    socket.resume();
    const req = new http.IncomingMessage(socket);
    req.method = method;
    req.url = url;
    req.headers = {};
    for (const [k, v] of Object.entries(headers)) req.headers[k.toLowerCase()] = v;
    const res = new http.ServerResponse(req);
    res.assignSocket(socket);
    socket.on('drain', () => res.emit('drain'));
    const chunks = [];
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    res.write = (c, e, cb) => {
      if (c) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c, e));
      return origWrite(c, e, cb);
    };
    res.end = (c, e, cb) => {
      if (c) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c, e));
      const rawBody = Buffer.concat(chunks);
      origEnd(c, e, cb);
      res.detachSocket(socket);
      socket.destroy();
      const outHeaders = res.getHeaders();
      let json = null;
      if (String(outHeaders['content-type'] || '').includes('application/json')) {
        try {
          json = JSON.parse(rawBody.toString('utf8'));
        } catch {}
      }
      resolve({ status: res.statusCode, headers: outHeaders, body: json, rawBody });
    };
    app.handle(req, res, (err) => {
      if (err) reject(err);
    });
    if (body) req.push(Buffer.isBuffer(body) ? body : Buffer.from(body));
    req.push(null);
  });
}

test('Signed sp_kiosk_session works in calculate-price, unsigned cookie is rejected, and HttpOnly admin cookie authorizes invoice PDF', async () => {
  // 1. getSignedCookieValue never accepts unsigned req.cookies
  assert.equal(getSignedCookieValue({ cookies: { [KIOSK_COOKIE]: 'forged_unsigned_val' }, signedCookies: {} }, KIOSK_COOKIE), null);
  assert.equal(getSignedCookieValue({ cookies: {}, signedCookies: { [KIOSK_COOKIE]: 'signed_valid_val' } }, KIOSK_COOKIE), 'signed_valid_val');

  const adminToken = authService.signAdminJwt({
    id: 7,
    email: 'admin@example.com',
    role: 'super_admin',
    full_name: 'Super Admin',
    token_version: 2,
  });

  db.setPool({
    execute: async (sql) => {
      const q = String(sql);
      if (q.includes('FROM users WHERE id = ?')) {
        return [[{ id: 7, full_name: 'Super Admin', email: 'admin@example.com', role: 'super_admin', is_active: 1, token_version: 2 }]];
      }
      if (q.includes('FROM print_orders o') && q.includes('JOIN customers c')) {
        return [[{
          id: 99,
          order_uuid: '11111111-1111-4111-8111-111111111111',
          order_number: 'SP202611180001',
          session_token_hash: 'other_customer_hash',
          tracking_token: 'other_tracking_token',
          customer_name: 'Customer A',
          customer_phone: '9999999999',
          customer_email: 'c@example.com',
          color_mode: 'bw',
          paper_size: 'A4',
          sides: 'single',
          copies: 1,
          printable_pages: 2,
          physical_sheets: 2,
          unit_price: '2.00',
          subtotal_amount: '4.00',
          discount_amount: '0.00',
          taxable_amount: '4.00',
          gst_rate: '18.00',
          gst_amount: '0.72',
          total_amount: '4.72',
          payment_status: 'paid',
          order_status: 'completed',
          created_at: new Date(),
        }]];
      }
      if (q.includes('FROM print_order_items WHERE order_id')) {
        return [[{
          id: 1,
          original_filename: 'doc.pdf',
          color_mode: 'bw',
          paper_size: 'A4',
          sides: 'single',
          page_range_spec: 'all',
          total_pages: 2,
          selected_page_count: 2,
          printable_pages: 2,
          physical_sheets: 2,
          copies: 1,
          unit_price: '2.00',
          line_subtotal: '4.00',
        }]];
      }
      if (q.includes('FROM print_payments WHERE order_id')) {
        return [[{ razorpay_payment_id: 'pay_123', method: 'upi', status: 'captured' }]];
      }
      if (q.includes('FROM print_orders WHERE order_uuid = ? AND session_token_hash = ?')) {
        return [[{ id: 55, total_pdf_pages: 4 }]];
      }
      if (q.includes('FROM print_pricing')) {
        return [[{ id: 1, color_mode: 'bw', sides: 'single', paper_size: 'A4', pricing_unit: 'per_page', unit_price: '2.00', min_order_amount: '0.00', discount_percent: '0.00', is_active: 1 }]];
      }
      if (q.includes('FROM printers')) {
        return [[{ id: 1, display_name: 'Canon BW', printer_type: 'bw', supports_color: 0, supports_duplex: 1, supported_paper_sizes: '["A4"]', is_enabled: 1, is_default: 1, status: 'online' }]];
      }
      if (q.includes('FROM system_settings')) {
        return [[]];
      }
      return [[]];
    },
    query: async () => [[]],
  });

  try {
    // 2. Obtain real signed sp_kiosk_session + sp_csrf cookies from /api/customer/session
    const sess = await dispatchInProcess({ url: '/api/customer/session' });
    assert.equal(sess.status, 200);
    const setCookies = Array.isArray(sess.headers['set-cookie']) ? sess.headers['set-cookie'] : [sess.headers['set-cookie']];
    const cookieHeader = setCookies.map((c) => String(c).split(';')[0]).join('; ');
    const csrfToken = sess.body.csrfToken;

    const calcBody = JSON.stringify({
      orderUuid: '11111111-1111-4111-8111-111111111111',
      colorMode: 'bw',
      paperSize: 'A4',
      sides: 'single',
      copies: 1,
      pageRangeSpec: 'all',
    });

    // 2a. Signed cookie + valid CSRF succeeds (200)
    const okCalc = await dispatchInProcess({
      method: 'POST',
      url: '/api/print/calculate-price',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(calcBody)),
        Cookie: cookieHeader,
        'X-CSRF-Token': csrfToken,
      },
      body: calcBody,
    });
    assert.equal(okCalc.status, 200);
    assert.equal(okCalc.body.breakdown.totalAmount, '9.44');

    // 2b. Unsigned forged sp_kiosk_session cookie is rejected with 401
    const badCalc = await dispatchInProcess({
      method: 'POST',
      url: '/api/print/calculate-price',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(calcBody)),
        Cookie: `sp_kiosk_session=${'a'.repeat(48)}; sp_csrf=${csrfToken}`,
        'X-CSRF-Token': csrfToken,
      },
      body: calcBody,
    });
    assert.equal(badCalc.status, 401);

    // 3. Admin invoice download succeeds using HttpOnly sp_admin_token cookie (no Bearer header!)
    const invRes = await dispatchInProcess({
      url: '/api/orders/SP202611180001/invoice',
      headers: { Cookie: `sp_admin_token=${adminToken}` },
    });
    assert.equal(invRes.status, 200);
    assert.equal(invRes.headers['content-type'], 'application/pdf');
    assert.equal(invRes.rawBody.subarray(0, 5).toString('latin1'), '%PDF-');
  } finally {
    db.setPool(null);
  }
});
