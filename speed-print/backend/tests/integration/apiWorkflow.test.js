const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const request = require('supertest');
const mysql = require('mysql2/promise');
const { PDFDocument } = require('pdf-lib');
const dotenv = require('dotenv');

dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

process.env.NODE_ENV = 'test';
process.env.DB_NAME = process.env.TEST_DB_NAME || 'speed_print_test';
process.env.RAZORPAY_KEY_ID = 'rzp_test_speedprint_001';
process.env.RAZORPAY_KEY_SECRET = 'rzp_test_secret_1234567890abcdef';
process.env.RAZORPAY_WEBHOOK_SECRET = 'rzp_webhook_secret_1234567890';

const db = require('../../src/config/database');
const razorpayConfig = require('../../src/config/razorpay');
const app = require('../../src/app');
const { hmacSha256Hex, sha256Hex } = require('../../src/utils/crypto');
const bcrypt = require('bcryptjs');

let dbAvailable = false;
let tmpPdfPath = null;
let adminToken = '';
let operatorToken = '';
let auditorToken = '';
let agentToken = '';

test.before(async () => {
  // Build sample 4-page PDF
  const doc = await PDFDocument.create();
  for (let i = 0; i < 4; i += 1) doc.addPage([595.28, 841.89]);
  tmpPdfPath = path.join(os.tmpdir(), `sp-int-${Date.now()}.pdf`);
  await fsp.writeFile(tmpPdfPath, await doc.save());

  // Attempt connection to MySQL 8 test database
  try {
    const dbHost = process.env.DB_HOST || '127.0.0.1';
    const useSsl =
      process.env.DB_SSL === 'true' ||
      (process.env.DB_SSL !== 'false' && !['127.0.0.1', 'localhost'].includes(dbHost));
    const connCfg = {
      host: dbHost,
      port: Number(process.env.DB_PORT || 3306),
      user: process.env.DB_USER || 'root',
      password: process.env.DB_PASSWORD || '',
      multipleStatements: true,
    };
    if (useSsl) {
      connCfg.ssl = { rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED === 'true' };
    }
    const conn = await mysql.createConnection(connCfg);
    const dbName = process.env.DB_NAME;
    if (!/test/i.test(dbName)) {
      throw new Error(`Refusing to run destructive test setup on non-test database: ${dbName}`);
    }
    await conn.query(`DROP DATABASE IF EXISTS \`${dbName}\`; CREATE DATABASE \`${dbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;`);
    await conn.changeUser({ database: dbName });

    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../../migrations/001_initial_schema.sql'), 'utf8');
    const seedSql = fs.readFileSync(path.resolve(__dirname, '../../migrations/002_seed_defaults.sql'), 'utf8');
    const extSql = fs.readFileSync(path.resolve(__dirname, '../../migrations/003_admin_barcode_and_print_setup.sql'), 'utf8');
    await conn.query(schemaSql);
    await conn.query(seedSql);
    await conn.query(extSql);

    // Seed RBAC test users
    const passHash = await bcrypt.hash('TestPass!123', 6);
    await conn.query(
      `INSERT INTO users (full_name, email, password_hash, role, is_active) VALUES
       ('Test Admin', 'admin@test.local', ?, 'admin', 1),
       ('Test Operator', 'operator@test.local', ?, 'operator', 1),
       ('Test Auditor', 'auditor@test.local', ?, 'auditor', 1)`,
      [passHash, passHash, passHash]
    );
    await conn.end();

    dbAvailable = true;
  } catch (err) {
    console.warn(`[integration] Skipping live MySQL integration suite: ${err.message}`);
    dbAvailable = false;
  }

  // Razorpay Test Mode SDK Adapter (no live network calls in automated tests)
  let rzpSeq = 1;
  razorpayConfig.setTestClient({
    orders: {
      create: async (opts) => ({
        id: `order_rzptest_${rzpSeq++}`,
        amount: opts.amount,
        currency: opts.currency,
        receipt: opts.receipt,
        status: 'created',
      }),
      fetchPayments: async () => ({ items: [] }),
    },
    payments: {
      fetch: async (paymentId) => ({
        id: paymentId,
        status: 'captured',
        method: 'upi',
      }),
      refund: async (paymentId, opts) => ({
        id: `rfnd_test_${Date.now()}`,
        payment_id: paymentId,
        amount: opts.amount,
      }),
    },
  });
});

test.after(async () => {
  if (tmpPdfPath && fs.existsSync(tmpPdfPath)) {
    await fsp.unlink(tmpPdfPath).catch(() => { });
  }
  await db.closePool();
});

test('Full End-to-End API Workflow: Auth, RBAC, Upload, Security, Pricing, Razorpay, Webhook Idempotency, Agent & Reprint', async (t) => {
  if (!dbAvailable) {
    t.skip('MySQL 8 test database not reachable in current environment');
    return;
  }

  // 1. Login RBAC users
  const adminLogin = await request(app)
    .post('/api/auth/login')
    .send({ email: 'admin@test.local', password: 'TestPass!123' })
    .expect(200);
  adminToken = adminLogin.body.token;

  const opLogin = await request(app)
    .post('/api/auth/login')
    .send({ email: 'operator@test.local', password: 'TestPass!123' })
    .expect(200);
  operatorToken = opLogin.body.token;

  const audLogin = await request(app)
    .post('/api/auth/login')
    .send({ email: 'auditor@test.local', password: 'TestPass!123' })
    .expect(200);
  auditorToken = audLogin.body.token;

  // Verify RBAC restrictions
  await request(app)
    .put('/api/admin/pricing/1')
    .set('Authorization', `Bearer ${operatorToken}`)
    .send({ pricingUnit: 'per_page', unitPrice: '5.00', minOrderAmount: '0.00', discountPercent: '0.00', isActive: true })
    .expect(403);

  await request(app)
    .post('/api/admin/orders/SP000/reprint')
    .set('Authorization', `Bearer ${auditorToken}`)
    .send({ reason: 'test' })
    .expect(403);

  // 2. Register Print Agent and verify auth + heartbeat
  const regAgent = await request(app)
    .post('/api/admin/agents')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ agentCode: 'TEST-PC-01', agentName: 'Integration Test PC' })
    .expect(201);
  agentToken = regAgent.body.agentToken;

  await request(app)
    .post('/api/print-agent/heartbeat')
    .set('Authorization', `Bearer ${agentToken}`)
    .send({
      hostname: 'SHOP-PC',
      appVersion: '1.0.0',
      printers: [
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
      ],
    })
    .expect(200);

  // 3. Customer A uploads PDF
  const customerA = request.agent(app);
  const sessA = await customerA.get('/api/customer/session').expect(200);
  const csrfA = sessA.body.csrfToken;

  const uploadRes = await customerA
    .post('/api/customer/upload-pdf')
    .set('X-CSRF-Token', csrfA)
    .attach('pdf', tmpPdfPath)
    .expect(201);

  assert.equal(uploadRes.body.totalPages, 4);
  const { orderUuid, documentToken, previewUrl } = uploadRes.body;

  // File security: Customer B cannot preview Customer A's PDF; storage path not public
  const customerB = request.agent(app);
  await customerB.get('/api/customer/session').expect(200);
  await customerB.get(previewUrl).expect(404);
  await customerA.get(previewUrl).expect(200);
  await request(app).get(`/storage/uploads/${documentToken}.pdf`).expect(404);

  // 4. Reject non-PDF upload
  const badBuf = Buffer.from('NOT_A_PDF');
  await customerA
    .post('/api/customer/upload-pdf')
    .set('X-CSRF-Token', csrfA)
    .attach('pdf', badBuf, { filename: 'evil.pdf', contentType: 'application/pdf' })
    .expect(400);

  // 5. Reject unsupported duplex on Color printer (PIXMA G3730)
  const compatRes = await customerA
    .post('/api/print/calculate-price')
    .send({
      orderUuid,
      pageRangeSpec: '1-3',
      colorMode: 'color',
      paperSize: 'A4',
      sides: 'double',
      copies: 1,
    })
    .expect(200);
  assert.equal(compatRes.body.printerCompatibility.available, false);

  // 6. Create Razorpay Order for B&W Double-sided (pages 1-3, 2 copies -> 2 sheets/copy * 2 = 4 sheets @ ₹3 = ₹12 + 18% GST ₹2.16 = ₹14.16)
  const createPay = await customerA
    .post('/api/payment/create-order')
    .set('X-CSRF-Token', csrfA)
    .send({
      orderUuid,
      colorMode: 'bw',
      paperSize: 'A4',
      sides: 'double',
      copies: 2,
      pageRangeSpec: '1-3',
    })
    .expect(201);

  assert.equal(createPay.body.amount, '14.16');
  assert.equal(createPay.body.amountPaise, 1416);
  assert.equal(createPay.body.keySecret, undefined);
  const rzpOrderId = createPay.body.razorpayOrderId;

  // 7. Reject tampered signature and verify NO print job exists yet
  await customerA
    .post('/api/payment/verify')
    .set('X-CSRF-Token', csrfA)
    .send({
      razorpay_order_id: rzpOrderId,
      razorpay_payment_id: 'pay_test_tampered',
      razorpay_signature: '0'.repeat(64),
    })
    .expect(400);

  const jobsBeforePay = await request(app)
    .get('/api/print-agent/jobs')
    .set('Authorization', `Bearer ${agentToken}`)
    .expect(200);
  assert.equal(jobsBeforePay.body.jobs.length, 0);

  // 8. Verify valid Razorpay signature -> generates SPYYYYMMDDXXXX barcode & single print job
  const rzpPayId = 'pay_test_valid_001';
  const validSig = hmacSha256Hex(process.env.RAZORPAY_KEY_SECRET, `${rzpOrderId}|${rzpPayId}`);
  const verifyRes = await customerA
    .post('/api/payment/verify')
    .set('X-CSRF-Token', csrfA)
    .send({
      razorpay_order_id: rzpOrderId,
      razorpay_payment_id: rzpPayId,
      razorpay_signature: validSig,
    })
    .expect(200);

  assert.match(verifyRes.body.orderNumber, /^SP\d{8}\d{4}$/);
  const orderNumber = verifyRes.body.orderNumber;

  // 9. Idempotent duplicate verification & duplicate webhook MUST NOT create a 2nd print job
  const dupVerify = await customerA
    .post('/api/payment/verify')
    .set('X-CSRF-Token', csrfA)
    .send({
      razorpay_order_id: rzpOrderId,
      razorpay_payment_id: rzpPayId,
      razorpay_signature: validSig,
    })
    .expect(200);
  assert.equal(dupVerify.body.alreadyProcessed, true);

  const whPayload = JSON.stringify({
    id: 'evt_dup_001',
    event: 'payment.captured',
    payload: { payment: { entity: { id: rzpPayId, order_id: rzpOrderId, amount: 1416, status: 'captured' } } },
  });
  const whSig = hmacSha256Hex(process.env.RAZORPAY_WEBHOOK_SECRET, Buffer.from(whPayload));

  await request(app)
    .post('/api/payment/webhook')
    .set('Content-Type', 'application/json')
    .set('X-Razorpay-Signature', whSig)
    .set('X-Razorpay-Event-Id', 'evt_dup_001')
    .send(whPayload)
    .expect(200);

  const whDup = await request(app)
    .post('/api/payment/webhook')
    .set('Content-Type', 'application/json')
    .set('X-Razorpay-Signature', whSig)
    .set('X-Razorpay-Event-Id', 'evt_dup_001')
    .send(whPayload)
    .expect(200);
  assert.equal(whDup.body.duplicate, true);

  // 10. Print Agent fetches exactly 1 job, claims atomically, second claim fails 409, downloads & completes
  const jobsRes = await request(app)
    .get('/api/print-agent/jobs')
    .set('Authorization', `Bearer ${agentToken}`)
    .expect(200);
  assert.equal(jobsRes.body.jobs.length, 1);
  const jobId = jobsRes.body.jobs[0].id;

  await request(app)
    .post(`/api/print-agent/jobs/${jobId}/claim`)
    .set('Authorization', `Bearer ${agentToken}`)
    .expect(200);

  await request(app)
    .post(`/api/print-agent/jobs/${jobId}/claim`)
    .set('Authorization', `Bearer ${agentToken}`)
    .expect(409);

  const fileDl = await request(app)
    .get(`/api/print-agent/jobs/${jobId}/file`)
    .set('Authorization', `Bearer ${agentToken}`)
    .expect(200);
  assert.equal(sha256Hex(fileDl.body), jobsRes.body.jobs[0].file_checksum);

  await request(app)
    .post(`/api/print-agent/jobs/${jobId}/status`)
    .set('Authorization', `Bearer ${agentToken}`)
    .send({ status: 'completed', spoolerJobId: 101 })
    .expect(200);

  // 11. Admin Barcode scan & Authorized Reprint
  const scanRes = await request(app)
    .get(`/api/admin/orders/barcode/${orderNumber}`)
    .set('Authorization', `Bearer ${adminToken}`)
    .expect(200);
  assert.equal(scanRes.body.order.payment_status, 'paid');

  const reprintRes = await request(app)
    .post(`/api/admin/orders/${orderNumber}/reprint`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ reason: 'Customer page creased at exit tray' })
    .expect(201);
  assert.ok(reprintRes.body.job.job_number.includes('-R'));

  // 12. Admin Print Barcode Studio + Customer Scan-to-UPI-Counter-AutoPrint Flow
  await request(app)
    .put('/api/admin/settings/payment')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ upiFallbackEnabled: true, upiVpa: 'speedprint@okaxis', upiMerchantName: 'RMSoftSpeed' })
    .expect(200);

  const createdBarcode = await request(app)
    .post('/api/admin/barcodes')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({
      title: 'A4 B&W Express Pass',
      barcodeType: 'pricing_preset',
      colorMode: 'bw',
      paperSize: 'A4',
      sides: 'single',
      copies: 1,
      allowCustomerConfig: false,
      autoPrintOnPay: true,
    })
    .expect(201);
  const spkCode = createdBarcode.body.barcode.barcode_code;
  assert.match(spkCode, /^SPK-[0-9A-F]{8}$/);

  const customerScan = request.agent(app);
  const scanSess = await customerScan.get('/api/customer/session').expect(200);
  const resolved = await customerScan.get(`/api/customer/barcodes/${spkCode}`).expect(200);
  assert.equal(resolved.body.kind, 'print_barcode');

  const scanUpload = await customerScan
    .post(`/api/customer/barcodes/${spkCode}/upload-pdf`)
    .set('X-CSRF-Token', scanSess.body.csrfToken)
    .attach('pdf', tmpPdfPath)
    .expect(201);

  const upiOrder = await customerScan
    .post('/api/payment/create-upi-order')
    .set('X-CSRF-Token', scanSess.body.csrfToken)
    .send({
      orderUuid: scanUpload.body.orderUuid,
      barcodeCode: spkCode,
      colorMode: 'bw',
      paperSize: 'A4',
      sides: 'single',
      copies: 1,
      pageRangeSpec: 'all',
    })
    .expect(201);
  assert.ok(upiOrder.body.upiUri.includes('speedprint@okaxis'));

  await customerScan
    .post('/api/payment/upi-utr')
    .set('X-CSRF-Token', scanSess.body.csrfToken)
    .send({
      orderUuid: upiOrder.body.orderUuid,
      gatewayOrderId: upiOrder.body.gatewayOrderId,
      utr: '412345678901',
    })
    .expect(200);

  const paymentsList = await request(app)
    .get('/api/admin/payments?status=created')
    .set('Authorization', `Bearer ${adminToken}`)
    .expect(200);
  const pendingUpi = paymentsList.body.payments.find(
    (p) => p.razorpay_order_id === upiOrder.body.gatewayOrderId
  );
  assert.ok(pendingUpi);

  const approved = await request(app)
    .post(`/api/admin/payments/${pendingUpi.id}/approve-counter`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ note: 'Verified GPay alert' })
    .expect(200);
  assert.match(approved.body.orderNumber, /^SP\d{8}\d{4}$/);

  const jobsAfterCounter = await request(app)
    .get('/api/print-agent/jobs')
    .set('Authorization', `Bearer ${agentToken}`)
    .expect(200);
  assert.ok(jobsAfterCounter.body.jobs.length >= 1);

  // 12b. Customer Pay Cash at Counter -> Staff Approval -> Auto-Print & Invoice Flow
  const customerCash = request.agent(app);
  const cashSess = await customerCash.get('/api/customer/session').expect(200);
  assert.equal(cashSess.body.paymentCapabilities.cashCounterEnabled, true);

  const cashUpload = await customerCash
    .post('/api/customer/upload-pdf')
    .set('X-CSRF-Token', cashSess.body.csrfToken)
    .attach('pdf', tmpPdfPath)
    .expect(201);

  const cashOrder = await customerCash
    .post('/api/payment/create-cash-order')
    .set('X-CSRF-Token', cashSess.body.csrfToken)
    .send({
      orderUuid: cashUpload.body.orderUuid,
      colorMode: 'bw',
      paperSize: 'A4',
      sides: 'single',
      copies: 1,
      pageRangeSpec: 'all',
    })
    .expect(201);
  assert.equal(cashOrder.body.paymentMode, 'cash_counter');
  assert.match(cashOrder.body.cashCode, /^CASH-[0-9A-F]{4}$/);

  const cashPaymentsList = await request(app)
    .get('/api/admin/payments?status=created')
    .set('Authorization', `Bearer ${adminToken}`)
    .expect(200);
  const pendingCash = cashPaymentsList.body.payments.find(
    (p) => p.razorpay_order_id === cashOrder.body.gatewayOrderId
  );
  assert.ok(pendingCash);
  assert.equal(pendingCash.method, 'cash_counter');

  const cashApproved = await request(app)
    .post(`/api/admin/payments/${pendingCash.id}/approve-counter`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ note: 'Cash collected at desk' })
    .expect(200);
  assert.match(cashApproved.body.orderNumber, /^SP\d{8}\d{4}$/);

  const cashStatus = await customerCash
    .get(`/api/orders/${cashUpload.body.orderUuid}`)
    .expect(200);
  assert.equal(cashStatus.body.paymentStatus, 'paid');
  assert.equal(cashStatus.body.paymentMethod, 'cash_counter');

  // 13. Revoked agent is blocked immediately
  await request(app)
    .post(`/api/admin/agents/${regAgent.body.agentId}/revoke`)
    .set('Authorization', `Bearer ${adminToken}`)
    .expect(200);

  await request(app)
    .get('/api/print-agent/jobs')
    .set('Authorization', `Bearer ${agentToken}`)
    .expect(403);
});

