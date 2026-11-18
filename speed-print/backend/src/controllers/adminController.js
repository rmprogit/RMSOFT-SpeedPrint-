const fs = require('fs');
const fsp = fs.promises;
const bcrypt = require('bcryptjs');
const { z } = require('zod');
const db = require('../config/database');
const env = require('../config/env');
const razorpayConfig = require('../config/razorpay');
const { generateToken, sha256Hex } = require('../utils/crypto');
const { parseDecimalToPaise } = require('../utils/money');
const printerService = require('../services/printerService');
const pricingService = require('../services/pricingService');
const localPrinterService = require('../services/localPrinterService');
const orderService = require('../services/orderService');
const paymentService = require('../services/paymentService');
const razorpayService = require('../services/razorpayService');
const printBarcodeService = require('../services/printBarcodeService');
const { logAdminActivity, logPrintEvent } = require('../services/auditService');
const agentSocket = require('../ws/agentSocket');
const { invalidateAgentAuthCache } = require('../middleware/agentAuthMiddleware');
const { invalidateMaxPdfCache } = require('../middleware/uploadMiddleware');
const { invalidatePublicSessionCache } = require('./customerController');

function parsePositiveIntParam(raw, label = 'id') {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    const err = new Error(`Invalid ${label}`);
    err.statusCode = 400;
    err.code = 'INVALID_ID';
    throw err;
  }
  return n;
}

function parseBoolInput(v, defaultVal = false) {
  if (typeof v === 'boolean') return v;
  if (v === undefined || v === null || v === '') return defaultVal;
  return String(v).toLowerCase() === 'true' || String(v) === '1' || String(v).toLowerCase() === 'on';
}

function isHttpAgentOnline(agent) {
  if (!agent || agent.status !== 'active' || agent.is_paused || !agent.last_heartbeat_at) return false;
  const ts = new Date(agent.last_heartbeat_at).getTime();
  return Number.isFinite(ts) && Date.now() - ts <= 90000;
}

function parseOptionalInt(v) {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const n = Number(v);
  return Number.isInteger(n) ? n : NaN;
}

function parseOptionalPrice(v) {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const s = String(v).trim();
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return undefined;
  return s;
}

async function getDashboard(req, res, next) {
  try {
    const [
      orderAgg,
      todayAgg,
      jobAgg,
      pageAgg,
      printers,
      agents,
      dailyChart,
      recentOrders,
      counterPendingAgg,
      barcodeAgg,
      printSettings,
    ] = await Promise.all([
      db.query(
        `SELECT COUNT(*) AS total_orders,
                COALESCE(SUM(CASE WHEN payment_status = 'paid' THEN total_amount ELSE 0 END), 0.00) AS total_revenue
         FROM print_orders
         WHERE payment_status = 'paid'`
      ),
      db.query(
        `SELECT COUNT(*) AS today_orders,
                COALESCE(SUM(total_amount), 0.00) AS today_revenue
         FROM print_orders
         WHERE payment_status = 'paid' AND DATE(paid_at) = CURDATE()`
      ),
      db.query(
        `SELECT SUM(CASE WHEN status IN ('pending','claimed','downloading','spooling','printing') THEN 1 ELSE 0 END) AS pending_jobs,
                SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed_jobs,
                SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_jobs,
                SUM(CASE WHEN status = 'uncertain' THEN 1 ELSE 0 END) AS uncertain_jobs
         FROM print_jobs`
      ),
      db.query(
        `SELECT COALESCE(SUM(CASE WHEN color_mode = 'bw' THEN printable_pages ELSE 0 END), 0) AS bw_pages,
                COALESCE(SUM(CASE WHEN color_mode = 'color' THEN printable_pages ELSE 0 END), 0) AS color_pages
         FROM print_orders
         WHERE payment_status = 'paid'`
      ),
      printerService.listPrinters(),
      db.query(
        `SELECT id, agent_code, agent_name, hostname, token_prefix, status, is_paused, app_version, last_heartbeat_at
         FROM printer_agents
         ORDER BY id DESC`
      ),
      db.query(
        `SELECT DATE(paid_at) AS day, COUNT(*) AS orders, COALESCE(SUM(total_amount), 0.00) AS revenue
         FROM print_orders
         WHERE payment_status = 'paid' AND paid_at >= DATE_SUB(CURDATE(), INTERVAL 13 DAY)
         GROUP BY DATE(paid_at)
         ORDER BY day ASC`
      ),
      db.query(
        `SELECT o.id, o.order_number, o.order_uuid, o.color_mode, o.paper_size, o.sides, o.copies,
                o.printable_pages, o.total_amount, o.payment_status, o.order_status, o.created_at,
                p.display_name AS printer_name,
                (SELECT pay.method FROM print_payments pay WHERE pay.order_id = o.id ORDER BY (pay.status = 'captured') DESC, pay.id DESC LIMIT 1) AS payment_method
         FROM print_orders o
         LEFT JOIN printers p ON p.id = o.assigned_printer_id
         WHERE o.order_status NOT IN ('draft', 'cancelled')
         ORDER BY o.id DESC
         LIMIT 5`
      ),
      db.query(
        `SELECT COUNT(*) AS cnt
         FROM print_payments
         WHERE method IN ('upi_counter', 'cash_counter')
           AND (
             status = 'created'
             OR (method = 'cash_counter' AND status = 'captured' AND JSON_EXTRACT(raw_payload_json, '$.counterCashConfirmed') = false)
           )`
      ),
      db.query(
        `SELECT COUNT(*) AS total_barcodes,
                SUM(CASE WHEN is_active = 1 THEN 1 ELSE 0 END) AS active_barcodes
         FROM print_barcodes`
      ).catch(() => [{ total_barcodes: 0, active_barcodes: 0 }]),
      localPrinterService.getPrintSettingsMap().catch(() => ({
        printExecutionMode: 'hybrid',
        directSpoolerEnabled: false,
      })),
    ]);

    const creds = await razorpayService.ensureFreshRazorpayConfig();
    const mappedAgents = agents.map((a) => ({
      ...a,
      wsConnected: agentSocket.isAgentConnected(a.id),
      httpConnected: isHttpAgentOnline(a),
    }));

    return res.json({
      stats: {
        totalOrders: Number(orderAgg[0].total_orders || 0),
        todayOrders: Number(todayAgg[0].today_orders || 0),
        totalRevenue: String(orderAgg[0].total_revenue || '0.00'),
        todayRevenue: String(todayAgg[0].today_revenue || '0.00'),
        pendingJobs: Number(jobAgg[0].pending_jobs || 0),
        completedJobs: Number(jobAgg[0].completed_jobs || 0),
        failedJobs: Number(jobAgg[0].failed_jobs || 0),
        uncertainJobs: Number(jobAgg[0].uncertain_jobs || 0),
        bwPages: Number(pageAgg[0].bw_pages || 0),
        colorPages: Number(pageAgg[0].color_pages || 0),
        activeBarcodes: Number(barcodeAgg[0]?.active_barcodes || 0),
        pendingCounterApprovals: Number(counterPendingAgg[0]?.cnt || 0),
      },
      alerts: {
        razorpayConfigured: razorpayConfig.isConfigured(),
        razorpayMode: creds.mode,
        pendingCounterApprovals: Number(counterPendingAgg[0]?.cnt || 0),
        uncertainJobs: Number(jobAgg[0].uncertain_jobs || 0),
        failedJobs: Number(jobAgg[0].failed_jobs || 0),
        connectedAgentsCount: mappedAgents.filter((a) => a.wsConnected || a.httpConnected).length,
        directSpoolerEnabled: Boolean(printSettings.directSpoolerEnabled),
        printExecutionMode: printSettings.printExecutionMode || 'hybrid',
        hostPlatform: process.platform,
      },
      printers,
      agents: mappedAgents,
      dailyChart,
      recentOrders,
    });
  } catch (err) {
    return next(err);
  }
}

function normalizeDateQuery(val) {
  if (!val) return null;
  const s = String(val).trim();
  let y;
  let m;
  let d;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    [y, m, d] = s.split('-').map(Number);
  } else if (/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(s)) {
    [d, m, y] = s.split('/').map(Number);
  } else {
    const err = new Error(`Invalid date format: "${s}". Expected YYYY-MM-DD.`);
    err.statusCode = 400;
    err.code = 'INVALID_DATE';
    throw err;
  }
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    y < 1970 ||
    y > 2037 ||
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  ) {
    const err = new Error(`Invalid calendar date: "${s}".`);
    err.statusCode = 400;
    err.code = 'INVALID_DATE';
    throw err;
  }
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

async function listOrders(req, res, next) {
  try {
    const rawPage = Number.parseInt(String(req.query.page ?? '1'), 10);
    const rawLimit = Number.parseInt(String(req.query.limit ?? '20'), 10);
    const page = Number.isInteger(rawPage) && rawPage >= 1 ? rawPage : 1;
    const limit = Number.isInteger(rawLimit) && rawLimit >= 1 ? Math.min(100, rawLimit) : 20;
    const offset = (page - 1) * limit;

    const conditions = ["o.order_status != 'draft'"];
    const params = [];

    // Hide abandoned ₹0 upload-only drafts that expired into 'cancelled' unless admin explicitly filters for cancelled
    if (!req.query.orderStatus || String(req.query.orderStatus).trim().toLowerCase() !== 'cancelled') {
      conditions.push(
        "NOT (o.order_status = 'cancelled' AND o.payment_status = 'pending' AND o.total_amount = 0 AND NOT EXISTS (SELECT 1 FROM print_payments pp WHERE pp.order_id = o.id))"
      );
    }

    if (req.query.search) {
      const rawSearch = String(req.query.search).trim();
      const cleanSearch = rawSearch.replace(/^[#]/, '').trim();
      const q = `%${cleanSearch || rawSearch}%`;
      conditions.push(
        `(o.order_number LIKE ? OR o.order_uuid LIKE ? OR c.phone LIKE ? OR c.name LIKE ? OR c.email LIKE ? OR
          EXISTS (SELECT 1 FROM barcode_records br WHERE br.order_id = o.id AND br.barcode_value LIKE ?) OR
          EXISTS (SELECT 1 FROM print_barcodes pb2 WHERE pb2.id = o.source_barcode_id AND (pb2.barcode_code LIKE ? OR pb2.title LIKE ?)) OR
          EXISTS (SELECT 1 FROM print_order_items poi WHERE poi.order_id = o.id AND poi.original_filename LIKE ?) OR
          EXISTS (SELECT 1 FROM print_payments pay WHERE pay.order_id = o.id AND (pay.razorpay_payment_id LIKE ? OR pay.razorpay_order_id LIKE ? OR pay.raw_payload_json LIKE ?)))`
      );
      params.push(q, q, q, q, q, q, q, q, q, q, q, q);
    }
    if (req.query.paymentStatus) {
      conditions.push('o.payment_status = ?');
      params.push(req.query.paymentStatus);
    }
    if (req.query.orderStatus) {
      const os = String(req.query.orderStatus).trim().toLowerCase();
      if (os === 'uncertain') {
        conditions.push(
          "(o.order_status = 'uncertain' OR EXISTS (SELECT 1 FROM print_jobs pj WHERE pj.order_id = o.id AND (pj.status = 'uncertain' OR pj.requires_manual_recovery = 1)))"
        );
      } else if (os === 'queued') {
        conditions.push(
          "(o.order_status = 'queued' OR EXISTS (SELECT 1 FROM print_jobs pj WHERE pj.order_id = o.id AND pj.status IN ('pending', 'claimed', 'downloading', 'spooling', 'queued')))"
        );
      } else if (os === 'awaiting_payment') {
        conditions.push("(o.order_status IN ('awaiting_payment', 'draft') OR (o.payment_status = 'pending' AND o.order_status != 'cancelled'))");
      } else if (os === 'completed') {
        conditions.push("o.order_status = 'completed'");
      } else {
        conditions.push('o.order_status = ?');
        params.push(req.query.orderStatus);
      }
    }
    if (req.query.colorMode) {
      conditions.push('o.color_mode = ?');
      params.push(req.query.colorMode);
    }
    if (req.query.fromDate) {
      conditions.push('DATE(o.created_at) >= ?');
      params.push(normalizeDateQuery(req.query.fromDate));
    }
    if (req.query.toDate) {
      conditions.push('DATE(o.created_at) <= ?');
      params.push(normalizeDateQuery(req.query.toDate));
    }

    const whereClause = `WHERE ${conditions.join(' AND ')}`;

    const [countRows, rows] = await Promise.all([
      db.query(
        `SELECT COUNT(*) AS total
         FROM print_orders o
         LEFT JOIN customers c ON c.id = o.customer_id
         ${whereClause}`,
        params
      ),
      db.query(
        `SELECT o.*, c.name AS customer_name, c.phone AS customer_phone, c.email AS customer_email,
                p.display_name AS printer_name, b.barcode_value,
                pb.barcode_code AS source_barcode_code,
                (SELECT j.id FROM print_jobs j WHERE j.order_id = o.id ORDER BY j.id DESC LIMIT 1) AS latest_job_id,
                (SELECT j.status FROM print_jobs j WHERE j.order_id = o.id ORDER BY j.id DESC LIMIT 1) AS latest_job_status,
                (SELECT j.requires_manual_recovery FROM print_jobs j WHERE j.order_id = o.id ORDER BY j.id DESC LIMIT 1) AS requires_manual_recovery
         FROM print_orders o
         LEFT JOIN customers c ON c.id = o.customer_id
         LEFT JOIN printers p ON p.id = o.assigned_printer_id
         LEFT JOIN barcode_records b ON b.order_id = o.id
         LEFT JOIN print_barcodes pb ON pb.id = o.source_barcode_id
         ${whereClause}
         ORDER BY o.id DESC
         LIMIT ${Number(limit)} OFFSET ${Number(offset)}`,
        params
      ),
    ]);

    return res.json({
      orders: rows,
      pagination: {
        page,
        limit,
        total: Number(countRows[0].total || 0),
        totalPages: Math.ceil(Number(countRows[0].total || 0) / limit),
      },
    });
  } catch (err) {
    return next(err);
  }
}

async function getOrderDetails(req, res, next) {
  try {
    const idOrRef = req.params.orderId;
    const rows = await db.query(
      `SELECT o.*, c.name AS customer_name, c.phone AS customer_phone, c.email AS customer_email,
              p.display_name AS printer_name, p.windows_printer_name,
              b.barcode_value, b.qr_payload, b.scan_count,
              pb.barcode_code AS source_barcode_code, pb.title AS source_barcode_title
       FROM print_orders o
       JOIN customers c ON c.id = o.customer_id
       LEFT JOIN printers p ON p.id = o.assigned_printer_id
       LEFT JOIN barcode_records b ON b.order_id = o.id
       LEFT JOIN print_barcodes pb ON pb.id = o.source_barcode_id
       WHERE o.id = ? OR o.order_number = ? OR o.order_uuid = ?
       LIMIT 1`,
      [Number(idOrRef) || 0, idOrRef, idOrRef]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: 'ORDER_NOT_FOUND', message: 'Order not found' });
    }
    const order = rows[0];
    const [items, payments, jobs, logs, reprints] = await Promise.all([
      db.query('SELECT * FROM print_order_items WHERE order_id = ?', [order.id]),
      db.query('SELECT * FROM print_payments WHERE order_id = ? ORDER BY id DESC', [order.id]),
      db.query('SELECT * FROM print_jobs WHERE order_id = ? ORDER BY id DESC', [order.id]),
      db.query('SELECT * FROM print_logs WHERE order_id = ? ORDER BY id DESC LIMIT 50', [order.id]),
      db.query(
        `SELECT r.*, u.full_name AS approved_by_name
         FROM reprint_logs r JOIN users u ON u.id = r.approved_by
         WHERE r.order_id = ? ORDER BY r.id DESC`,
        [order.id]
      ),
    ]);

    return res.json({ order, items, payments, jobs, logs, reprints });
  } catch (err) {
    return next(err);
  }
}

async function scanBarcode(req, res, next) {
  try {
    const result = await orderService.scanBarcodeForAdmin({
      barcodeValue: String(req.params.barcodeValue || '').trim(),
      adminUserId: req.user.id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    return res.json(result);
  } catch (err) {
    return next(err);
  }
}

const reprintSchema = z.object({
  reason: z.string().trim().min(3).max(255),
});

async function reprintOrder(req, res, next) {
  try {
    const { reason } = reprintSchema.parse(req.body);
    const result = await orderService.authorizeReprint({
      orderIdentifier: req.params.orderId,
      adminUserId: req.user.id,
      reason,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    return res.status(201).json(result);
  } catch (err) {
    return next(err);
  }
}

const recoverSchema = z.object({
  action: z.enum(['confirm_printed', 'retry_print', 'mark_failed']),
  note: z.string().trim().max(255).optional(),
});

async function recoverJob(req, res, next) {
  try {
    const body = recoverSchema.parse(req.body);
    const result = await orderService.recoverUncertainJob({
      jobId: parsePositiveIntParam(req.params.jobId, 'jobId'),
      action: body.action,
      note: body.note,
      adminUserId: req.user.id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    return res.json(result);
  } catch (err) {
    return next(err);
  }
}

// ============================================================================
// PRINTERS, HARDWARE DISCOVERY, SPOOLER CONTROL & REAL PRINT SETUP
// ============================================================================

async function listPrinters(req, res, next) {
  try {
    const printers = await printerService.listPrinters();
    return res.json({ printers });
  } catch (err) {
    return next(err);
  }
}

async function getPrintDiagnostics(req, res, next) {
  try {
    const [diagnostics, agents] = await Promise.all([
      localPrinterService.getPrintDiagnostics(),
      db.query(
        `SELECT id, agent_code, agent_name, hostname, status, is_paused, app_version, last_heartbeat_at
         FROM printer_agents ORDER BY id DESC`
      ),
    ]);
    const enrichedAgents = agents.map((a) => ({
      ...a,
      wsConnected: agentSocket.isAgentConnected(a.id),
      httpConnected: isHttpAgentOnline(a),
    }));
    return res.json({
      diagnostics,
      agents: enrichedAgents,
      connectedAgentCount: enrichedAgents.filter((a) => a.wsConnected || a.httpConnected).length,
    });
  } catch (err) {
    return next(err);
  }
}

async function discoverPrinters(req, res, next) {
  try {
    const [hostDiscovery, agents, configured] = await Promise.all([
      localPrinterService.discoverWindowsPrinters(),
      db.query(
        `SELECT id, agent_code, agent_name, hostname, status, is_paused, discovered_printers_json, last_heartbeat_at
         FROM printer_agents ORDER BY id DESC`
      ),
      printerService.listPrinters(),
    ]);

    const byWinName = new Map(
      configured.map((p) => [String(p.windows_printer_name || '').trim().toLowerCase(), p])
    );

    const annotate = (list = []) =>
      list.map((dp) => {
        const key = String(dp.windowsPrinterName || '').trim().toLowerCase();
        const match = byWinName.get(key);
        return {
          ...dp,
          alreadyConfigured: Boolean(match),
          configuredPrinterId: match ? match.id : null,
          configuredDisplayName: match ? match.display_name : null,
        };
      });

    const agentDiscoveries = [];
    for (const agent of agents) {
      const wsConnected = agentSocket.isAgentConnected(agent.id);
      let printers = [];
      let liveRefreshed = false;
      let agentError = null;

      if (wsConnected) {
        try {
          const resp = await agentSocket.requestAgentCommand(agent.id, 'command:discover_printers', {}, 8000);
          printers = Array.isArray(resp?.printers) ? resp.printers : [];
          liveRefreshed = true;
          await db.query(
            `UPDATE printer_agents SET discovered_printers_json = ? WHERE id = ? `,
            [JSON.stringify(printers), agent.id]
          ).catch(() => { });
        } catch (e) {
          agentError = e.message;
        }
      }

      if (!liveRefreshed && agent.discovered_printers_json) {
        try {
          const parsed =
            typeof agent.discovered_printers_json === 'string'
              ? JSON.parse(agent.discovered_printers_json)
              : agent.discovered_printers_json;
          if (Array.isArray(parsed)) printers = parsed;
        } catch {
          printers = [];
        }
      }

      agentDiscoveries.push({
        agentId: agent.id,
        agentCode: agent.agent_code,
        agentName: agent.agent_name,
        hostname: agent.hostname,
        wsConnected,
        httpConnected: isHttpAgentOnline(agent),
        liveRefreshed,
        error: agentError,
        lastHeartbeatAt: agent.last_heartbeat_at,
        printers: annotate(printers),
      });
    }

    return res.json({
      hostDiscovery: {
        ...hostDiscovery,
        printers: annotate(hostDiscovery.printers || []),
      },
      agentDiscoveries,
      configuredPrinters: configured,
    });
  } catch (err) {
    return next(err);
  }
}

async function getPrinterSpooler(req, res, next) {
  try {
    const id = parsePositiveIntParam(req.params.id, 'id');
    const rows = await db.query('SELECT * FROM printers WHERE id = ? LIMIT 1', [id]);
    if (rows.length === 0) {
      return res.status(404).json({ error: 'PRINTER_NOT_FOUND', message: 'Printer not found' });
    }
    const printer = printerService.normalizePrinterRow(rows[0]);
    const connectedIds = agentSocket.getConnectedAgentIds();

    if (connectedIds.length > 0) {
      try {
        const data = await agentSocket.requestAgentCommand(
          connectedIds[0],
          'command:get_spooler',
          { windowsPrinterName: printer.windows_printer_name },
          8000
        );
        return res.json({
          printer,
          source: 'agent',
          agentId: connectedIds[0],
          jobs: data?.jobs || [],
          health: data?.health || null,
          error: null,
        });
      } catch (e) {
        // Fallback below if host is Windows
        if (process.platform !== 'win32') {
          return res.json({
            printer,
            source: 'agent_error',
            jobs: [],
            health: null,
            error: e.message,
          });
        }
      }
    }

    if (process.platform === 'win32') {
      try {
        const [jobs, health] = await Promise.all([
          localPrinterService.getSpoolerJobs(printer.windows_printer_name),
          localPrinterService.getSinglePrinterHealth(printer.windows_printer_name),
        ]);
        return res.json({
          printer,
          source: 'local_host',
          jobs,
          health,
          error: null,
        });
      } catch (e) {
        return res.json({
          printer,
          source: 'local_host_error',
          jobs: [],
          health: null,
          error: e.message,
        });
      }
    }

    return res.json({
      printer,
      source: 'unavailable',
      jobs: [],
      health: null,
      error: 'No connected Windows Print Agent and host OS is not Windows.',
    });
  } catch (err) {
    return next(err);
  }
}

const spoolerActionSchema = z.object({
  action: z.enum(['pause', 'resume', 'set_online', 'purge', 'cancel_job', 'set_defaults']),
  spoolerJobId: z.number().int().positive().optional(),
  defaults: z
    .object({
      color: z.boolean().optional(),
      duplexingMode: z.enum(['OneSided', 'TwoSidedLongEdge', 'TwoSidedShortEdge']).optional(),
      paperSize: z.enum(['A4', 'A3', 'Letter']).optional(),
    })
    .optional(),
});

async function controlPrinterSpooler(req, res, next) {
  try {
    const id = parsePositiveIntParam(req.params.id, 'printerId');
    const body = spoolerActionSchema.parse(req.body);
    const rows = await db.query('SELECT * FROM printers WHERE id = ? LIMIT 1', [id]);
    if (rows.length === 0) {
      return res.status(404).json({ error: 'PRINTER_NOT_FOUND', message: 'Printer not found' });
    }
    const printer = printerService.normalizePrinterRow(rows[0]);
    const connectedIds = agentSocket.getConnectedAgentIds();
    let result;

    if (connectedIds.length > 0) {
      result = await agentSocket.requestAgentCommand(
        connectedIds[0],
        'command:spooler_action',
        {
          windowsPrinterName: printer.windows_printer_name,
          action: body.action,
          spoolerJobId: body.spoolerJobId,
          defaults: body.defaults,
        },
        10000
      );
    } else if (process.platform === 'win32') {
      result = await localPrinterService.controlWindowsPrinter({
        windowsPrinterName: printer.windows_printer_name,
        action: body.action,
        spoolerJobId: body.spoolerJobId,
        defaults: body.defaults,
      });
    } else {
      // HTTP poll fallback for serverless deployments (e.g., Vercel) where WebSockets are unavailable
      const activeAgents = await db.query(
        `SELECT id, agent_name, status, is_paused, last_heartbeat_at
         FROM printer_agents
         WHERE status = 'active' AND is_paused = 0
         ORDER BY last_heartbeat_at DESC LIMIT 5`
      );
      const httpAgent = activeAgents.find((a) => isHttpAgentOnline(a));
      if (!httpAgent) {
        return res.status(503).json({
          error: 'NO_AGENT_CONNECTED',
          message: 'No active Print Agent connected (WebSocket or HTTP) and host is not Windows.',
        });
      }
      const cmd = {
        id: `cmd_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        agentId: httpAgent.id,
        type: 'command:spooler_action',
        payload: {
          windowsPrinterName: printer.windows_printer_name,
          action: body.action,
          spoolerJobId: body.spoolerJobId,
          defaults: body.defaults,
        },
        createdAt: new Date().toISOString(),
      };
      await db.withTransaction(async (conn) => {
        const [existingRows] = await conn.execute(
          `SELECT setting_value FROM system_settings WHERE setting_key = 'pending_agent_commands' FOR UPDATE`
        );
        let list = [];
        if (existingRows.length > 0 && existingRows[0].setting_value) {
          try {
            const parsed = JSON.parse(existingRows[0].setting_value);
            if (Array.isArray(parsed)) list = parsed;
          } catch {
            list = [];
          }
        }
        const cutoff = Date.now() - 5 * 60 * 1000;
        list = list.filter((c) => new Date(c.createdAt || 0).getTime() >= cutoff).slice(-19);
        list.push(cmd);
        await conn.execute(
          `INSERT INTO system_settings(setting_key, setting_value, value_type, description, is_public)
           VALUES('pending_agent_commands', ?, 'json', 'Pending HTTP poll commands for counter print agents', 0)
           ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
          [JSON.stringify(list)]
        );
      });
      result = { ok: true, queuedViaHttpAgent: true, agentId: httpAgent.id, action: body.action };
    }

    if (body.action === 'pause') {
      await db.query(
        `UPDATE printers SET status = 'paused', status_message = 'Paused via Admin Spooler Control' WHERE id = ? `,
        [id]
      );
      invalidatePublicSessionCache();
    } else if (body.action === 'resume' || body.action === 'set_online') {
      await db.query(
        `UPDATE printers SET status = 'online', status_message = ? WHERE id = ? `,
        [
          body.action === 'set_online'
            ? 'Online (Cleared Work Offline via Admin)'
            : 'Resumed via Admin Spooler Control',
          id,
        ]
      );
      invalidatePublicSessionCache();
    }

    await logPrintEvent({
      printerId: id,
      eventType: `SPOOLER_${body.action.toUpperCase()}`,
      level: 'info',
      message: `Executed spooler action "${body.action}" on ${printer.windows_printer_name}`,
      details: body,
    });

    await logAdminActivity({
      userId: req.user.id,
      action: `PRINTER_SPOOLER_${body.action.toUpperCase()}`,
      entityType: 'printer',
      entityId: id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      details: body,
    });

    return res.json({ ok: true, result });
  } catch (err) {
    return next(err);
  }
}

const printProfileSchema = z
  .object({
    scaling: z.enum(['fit', 'shrink', 'noscale']).optional(),
    orientation: z.enum(['auto', 'portrait', 'landscape']).optional(),
    duplexBinding: z.enum(['duplexlong', 'duplexshort']).optional(),
    paperTray: z.string().trim().max(64).optional().or(z.literal('')),
    collate: z.boolean().optional(),
    dpiQuality: z.string().trim().max(32).optional().or(z.literal('')),
    maxPagesPerJob: z.number().int().min(1).max(2000).optional().nullable(),
    ignoreOfflineStatus: z.boolean().optional(),
    notes: z.string().trim().max(255).optional().or(z.literal('')),
  })
  .optional()
  .nullable();

const printerSchema = z.object({
  printerCode: z.string().trim().min(2).max(40),
  displayName: z.string().trim().min(2).max(120),
  windowsPrinterName: z
    .string()
    .trim()
    .min(2)
    .max(200)
    .regex(/^[^\r\n\0`$|;&<>"]+$/, 'Printer name contains forbidden shell metacharacters'),
  driverName: z.string().trim().max(200).optional().nullable(),
  portName: z.string().trim().max(120).optional().nullable(),
  printerType: z.enum(['bw', 'color', 'all']),
  supportsColor: z.boolean(),
  supportsDuplex: z.boolean(),
  supportedPaperSizes: z.array(z.enum(['A4', 'A3', 'Letter'])).min(1),
  isEnabled: z.boolean().default(true),
  isDefault: z.boolean().default(false),
  printProfile: printProfileSchema,
});

async function createPrinter(req, res, next) {
  try {
    const body = printerSchema.parse(req.body);
    const capabilities = body.printProfile ? { printProfile: body.printProfile } : null;

    const insertedId = await db.withTransaction(async (conn) => {
      if (body.isDefault) {
        await conn.execute(`UPDATE printers SET is_default = 0 WHERE printer_type = ? `, [body.printerType]);
      }
      const initialStatus = body.printProfile?.ignoreOfflineStatus ? 'online' : 'unknown';
      const initialStatusMessage = body.printProfile?.ignoreOfflineStatus
        ? 'Ready (Windows offline check bypassed)'
        : null;
      const [result] = await conn.execute(
        `INSERT INTO printers
        (printer_code, display_name, windows_printer_name, driver_name, port_name, printer_type,
          supports_color, supports_duplex, supported_paper_sizes, capabilities_json, status, status_message, is_enabled, is_default)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          body.printerCode,
          body.displayName,
          body.windowsPrinterName,
          body.driverName || null,
          body.portName || null,
          body.printerType,
          body.supportsColor ? 1 : 0,
          body.supportsDuplex ? 1 : 0,
          JSON.stringify(body.supportedPaperSizes),
          capabilities ? JSON.stringify(capabilities) : null,
          initialStatus,
          initialStatusMessage,
          body.isEnabled ? 1 : 0,
          body.isDefault ? 1 : 0,
        ]
      );
      return result.insertId;
    });

    invalidatePublicSessionCache();

    await logAdminActivity({
      userId: req.user.id,
      action: 'PRINTER_CREATED',
      entityType: 'printer',
      entityId: insertedId,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      details: body,
    });
    const rows = await db.query('SELECT * FROM printers WHERE id = ?', [insertedId]);
    return res.status(201).json({ printer: printerService.normalizePrinterRow(rows[0]) });
  } catch (err) {
    return next(err);
  }
}

async function updatePrinter(req, res, next) {
  try {
    const id = parsePositiveIntParam(req.params.id, 'id');
    const body = printerSchema.partial().parse(req.body);
    const existing = await db.query('SELECT * FROM printers WHERE id = ? LIMIT 1', [id]);
    if (existing.length === 0) {
      return res.status(404).json({ error: 'PRINTER_NOT_FOUND', message: 'Printer not found' });
    }
    const cur = printerService.normalizePrinterRow(existing[0]);
    const nextType = body.printerType ?? cur.printer_type;
    let nextCaps = cur.capabilities_json && typeof cur.capabilities_json === 'object' ? { ...cur.capabilities_json } : {};
    if (body.printProfile !== undefined) {
      nextCaps.printProfile = {
        ...(nextCaps.printProfile || {}),
        ...(body.printProfile || {}),
      };
    }

    const shouldPromoteOnline =
      Boolean(nextCaps?.printProfile?.ignoreOfflineStatus) &&
      (cur.status === 'offline' || cur.status === 'unknown');
    const nextStatus = shouldPromoteOnline ? 'online' : cur.status;
    const nextStatusMessage = shouldPromoteOnline
      ? 'Ready (Windows offline check bypassed)'
      : cur.status_message;

    await db.withTransaction(async (conn) => {
      if (body.isDefault === true) {
        await conn.execute(`UPDATE printers SET is_default = 0 WHERE printer_type = ? AND id != ? `, [nextType, id]);
      }
      await conn.execute(
        `UPDATE printers
         SET printer_code = ?, display_name = ?, windows_printer_name = ?, driver_name = ?, port_name = ?,
      printer_type = ?, supports_color = ?, supports_duplex = ?,
      supported_paper_sizes = ?, capabilities_json = ?, status = ?, status_message = ?, is_enabled = ?, is_default = ?
        WHERE id = ? `,
        [
          body.printerCode ?? cur.printer_code,
          body.displayName ?? cur.display_name,
          body.windowsPrinterName ?? cur.windows_printer_name,
          body.driverName !== undefined ? body.driverName : cur.driver_name,
          body.portName !== undefined ? body.portName : cur.port_name,
          nextType,
          body.supportsColor !== undefined ? (body.supportsColor ? 1 : 0) : cur.supports_color ? 1 : 0,
          body.supportsDuplex !== undefined ? (body.supportsDuplex ? 1 : 0) : cur.supports_duplex ? 1 : 0,
          body.supportedPaperSizes ? JSON.stringify(body.supportedPaperSizes) : JSON.stringify(cur.supported_paper_sizes),
          Object.keys(nextCaps).length > 0 ? JSON.stringify(nextCaps) : null,
          nextStatus,
          nextStatusMessage,
          body.isEnabled !== undefined ? (body.isEnabled ? 1 : 0) : cur.is_enabled ? 1 : 0,
          body.isDefault !== undefined ? (body.isDefault ? 1 : 0) : cur.is_default ? 1 : 0,
          id,
        ]
      );
    });

    invalidatePublicSessionCache();

    await logAdminActivity({
      userId: req.user.id,
      action: 'PRINTER_UPDATED',
      entityType: 'printer',
      entityId: id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      details: body,
    });
    const updated = await db.query('SELECT * FROM printers WHERE id = ?', [id]);
    return res.json({ printer: printerService.normalizePrinterRow(updated[0]) });
  } catch (err) {
    return next(err);
  }
}

async function deletePrinter(req, res, next) {
  try {
    const id = parsePositiveIntParam(req.params.id, 'id');
    const activeJobs = await db.query(
      `SELECT COUNT(*) AS cnt FROM print_jobs WHERE printer_id = ? AND status IN('pending', 'claimed', 'downloading', 'spooling', 'printing')`,
      [id]
    );
    if (Number(activeJobs[0]?.cnt || 0) > 0) {
      return res.status(409).json({
        error: 'PRINTER_HAS_ACTIVE_JOBS',
        message: 'Cannot delete printer while print jobs are queued or printing.',
      });
    }

    try {
      const delRes = await db.query('DELETE FROM printers WHERE id = ?', [id]);
      if (delRes.affectedRows === 0) {
        return res.status(404).json({ error: 'PRINTER_NOT_FOUND', message: 'Printer not found' });
      }
    } catch (err) {
      if (err.code === 'ER_ROW_IS_REFERENCED_2') {
        return res.status(409).json({
          error: 'PRINTER_IN_HISTORY',
          message: 'This printer has historical print jobs in the audit archive and cannot be deleted. Disable it instead.',
        });
      }
      throw err;
    }

    await logAdminActivity({
      userId: req.user.id,
      action: 'PRINTER_DELETED',
      entityType: 'printer',
      entityId: id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    invalidatePublicSessionCache();
    return res.json({ ok: true });
  } catch (err) {
    return next(err);
  }
}

const testPrintSchema = z.object({
  printerId: z.number().int().positive(),
  paperSize: z.enum(['A4', 'A3', 'Letter']).optional(),
  colorMode: z.enum(['bw', 'color']).optional(),
  sides: z.enum(['single', 'double']).optional(),
  scaling: z.enum(['fit', 'shrink', 'noscale']).optional(),
});

async function testPrinter(req, res, next) {
  try {
    const body = testPrintSchema.parse(req.body);
    const rows = await db.query('SELECT * FROM printers WHERE id = ? LIMIT 1', [body.printerId]);
    if (rows.length === 0) {
      return res.status(404).json({ error: 'PRINTER_NOT_FOUND', message: 'Printer not found' });
    }
    const printer = printerService.normalizePrinterRow(rows[0]);
    const printSettings = await localPrinterService.getPrintSettingsMap().catch(() => ({
      printExecutionMode: 'hybrid',
      directSpoolerEnabled: false,
    }));

    const resolvedTestColorMode =
      body.colorMode ||
      (printer.printer_type === 'color' || (printer.printer_type === 'all' && printer.supports_color) ? 'color' : 'bw');
    const testOptions = {
      paperSize: body.paperSize || 'A4',
      colorMode: resolvedTestColorMode,
      sides: body.sides || 'single',
      scaling: body.scaling || printer.capabilities_json?.printProfile?.scaling || 'fit',
    };

    const connectedIds = agentSocket.getConnectedAgentIds();
    const useAgentFirst = printSettings.printExecutionMode !== 'direct_local' && connectedIds.length > 0;

    if (useAgentFirst) {
      // Target the specific WS agent hosting this printer if known, otherwise broadcast
      let targetWsAgentId = null;
      if (connectedIds.length > 1) {
        const wsAgentRows = await db.query(
          `SELECT id, discovered_printers_json FROM printer_agents WHERE id IN (${connectedIds.map(() => '?').join(',')})`,
          connectedIds
        );
        const targetWinLower = String(printer.windows_printer_name || '').trim().toLowerCase();
        for (const row of wsAgentRows) {
          let list = row.discovered_printers_json;
          if (typeof list === 'string') {
            try { list = JSON.parse(list); } catch { list = []; }
          }
          if (Array.isArray(list) && list.some((dp) => String(dp?.windowsPrinterName || '').trim().toLowerCase() === targetWinLower)) {
            targetWsAgentId = row.id;
            break;
          }
        }
      } else if (connectedIds.length === 1) {
        targetWsAgentId = connectedIds[0];
      }

      const cmdMsg = {
        type: 'command:test_print',
        payload: {
          printerId: printer.id,
          windowsPrinterName: printer.windows_printer_name,
          requestedBy: req.user.email,
          testOptions,
        },
      };
      const sentCount = targetWsAgentId
        ? (agentSocket.sendToAgent(targetWsAgentId, cmdMsg) ? 1 : 0)
        : agentSocket.sendCommandToAgents(cmdMsg);
      await logPrintEvent({
        printerId: printer.id,
        eventType: 'TEST_PRINT_REQUESTED',
        level: 'info',
        message: `Sent test print for ${printer.windows_printer_name} to ${sentCount} Print Agent(s)`,
        details: testOptions,
      });
      await logAdminActivity({
        userId: req.user.id,
        action: 'PRINTER_TEST_PRINT',
        entityType: 'printer',
        entityId: printer.id,
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
        status: 'success',
        details: { windowsPrinterName: printer.windows_printer_name, mode: 'agent', sentCount, testOptions },
      });
      return res.json({
        ok: true,
        mode: 'agent',
        message: `Test print command dispatched to ${printer.windows_printer_name} via Print Agent.`,
      });
    }

    if (printSettings.printExecutionMode !== 'direct_local') {
      const httpAgents = await db.query(
        `SELECT id, agent_code, agent_name, status, is_paused, last_heartbeat_at
         FROM printer_agents
         WHERE status = 'active' AND is_paused = 0
         ORDER BY last_heartbeat_at DESC`
      );
      const httpAgent = httpAgents.find((a) => isHttpAgentOnline(a));
      if (httpAgent) {
        const cmd = {
          id: generateToken(8),
          agentId: httpAgent.id,
          type: 'command:test_print',
          payload: {
            printerId: printer.id,
            windowsPrinterName: printer.windows_printer_name,
            requestedBy: req.user.email,
            testOptions,
          },
          createdAt: new Date().toISOString(),
        };
        await db.withTransaction(async (conn) => {
          const [existingRows] = await conn.execute(
            `SELECT setting_value FROM system_settings WHERE setting_key = 'pending_agent_commands' FOR UPDATE`
          );
          let list = [];
          if (existingRows.length > 0 && existingRows[0].setting_value) {
            try {
              const parsed = JSON.parse(existingRows[0].setting_value);
              if (Array.isArray(parsed)) list = parsed;
            } catch {
              list = [];
            }
          }
          const cutoff = Date.now() - 5 * 60 * 1000;
          list = list.filter((c) => new Date(c.createdAt || 0).getTime() >= cutoff).slice(-19);
          list.push(cmd);
          await conn.execute(
            `INSERT INTO system_settings(setting_key, setting_value, value_type, description, is_public)
    VALUES('pending_agent_commands', ?, 'json', 'Pending HTTP poll commands for counter print agents', 0)
             ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
            [JSON.stringify(list)]
          );
        });
        await logPrintEvent({
          printerId: printer.id,
          agentId: httpAgent.id,
          eventType: 'TEST_PRINT_REQUESTED',
          level: 'info',
          message: `Queued HTTP test print for ${printer.windows_printer_name} on Print Agent ${httpAgent.agent_name} `,
          details: testOptions,
        });
        await logAdminActivity({
          userId: req.user.id,
          action: 'PRINTER_TEST_PRINT',
          entityType: 'printer',
          entityId: printer.id,
          ipAddress: req.ip,
          userAgent: req.headers['user-agent'],
          status: 'success',
          details: { windowsPrinterName: printer.windows_printer_name, mode: 'agent_http', agentId: httpAgent.id, testOptions },
        });
        return res.json({
          ok: true,
          mode: 'agent_http',
          message: `Test print queued for ${printer.windows_printer_name} via ${httpAgent.agent_name}. It will print within ~4 seconds.`,
        });
      }
    }

    if (printSettings.directSpoolerEnabled && process.platform === 'win32') {
      try {
        const localRes = await localPrinterService.runLocalTestPrint({ printer, testOptions });
        await logPrintEvent({
          printerId: printer.id,
          eventType: 'TEST_PRINT_LOCAL_SENT',
          level: 'info',
          message: `Executed local host test print for ${printer.windows_printer_name}`,
          details: localRes,
        });
        await logAdminActivity({
          userId: req.user.id,
          action: 'PRINTER_TEST_PRINT',
          entityType: 'printer',
          entityId: printer.id,
          ipAddress: req.ip,
          userAgent: req.headers['user-agent'],
          status: 'success',
          details: { windowsPrinterName: printer.windows_printer_name, mode: 'local_host', testOptions },
        });
        return res.json({
          ok: true,
          mode: 'local_host',
          message: `Test page sent directly to ${printer.windows_printer_name} via SumatraPDF.`,
        });
      } catch (err) {
        await logPrintEvent({
          printerId: printer.id,
          eventType: 'TEST_PRINT_FAILED',
          level: 'error',
          message: `Local host test print failed: ${err.message} `,
        });
        err.statusCode = 500;
        throw err;
      }
    }

    await logPrintEvent({
      printerId: printer.id,
      eventType: 'TEST_PRINT_REQUESTED',
      level: 'warn',
      message: `Test print failed: no active Print Agent connected and Direct Spooler unavailable`,
    });
    await logAdminActivity({
      userId: req.user.id,
      action: 'PRINTER_TEST_PRINT',
      entityType: 'printer',
      entityId: printer.id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      status: 'failure',
      details: { windowsPrinterName: printer.windows_printer_name, sentCount: 0 },
    });

    return res.status(503).json({
      error: 'NO_AGENT_CONNECTED',
      message:
        'No active Print Agent is connected, and Direct Server Printing is disabled (or not running on Windows). Connect a Print Agent or enable Direct Server Printing in Print Setup.',
    });
  } catch (err) {
    return next(err);
  }
}

async function listAgents(req, res, next) {
  try {
    const agents = await db.query(
      `SELECT id, agent_code, agent_name, hostname, token_prefix, status, is_paused,
      app_version, discovered_printers_json, last_ip, last_heartbeat_at, revoked_at, created_at
       FROM printer_agents
       ORDER BY id DESC`
    );
    return res.json({
      agents: agents.map((a) => {
        let discovered = [];
        if (a.discovered_printers_json) {
          try {
            discovered =
              typeof a.discovered_printers_json === 'string'
                ? JSON.parse(a.discovered_printers_json)
                : a.discovered_printers_json;
          } catch {
            discovered = [];
          }
        }
        return {
          ...a,
          discovered_printers_json: Array.isArray(discovered) ? discovered : [],
          wsConnected: agentSocket.isAgentConnected(a.id),
          httpConnected: isHttpAgentOnline(a),
        };
      }),
    });
  } catch (err) {
    return next(err);
  }
}

const registerAgentSchema = z.object({
  agentCode: z
    .string()
    .trim()
    .min(2)
    .max(64)
    .regex(/^[A-Za-z0-9._-]+$/, 'Agent code may only contain letters, digits, dots, underscores, and hyphens'),
  agentName: z.string().trim().min(2).max(120),
});

async function registerAgent(req, res, next) {
  try {
    const body = registerAgentSchema.parse(req.body);
    const rawToken = `sp_agent_${generateToken(24)}`;
    const tokenHash = sha256Hex(rawToken);
    const tokenPrefix = rawToken.slice(0, 14);

    const result = await db.query(
      `INSERT INTO printer_agents(agent_code, agent_name, token_prefix, token_hash, status, created_by)
    VALUES(?, ?, ?, ?, 'active', ?)`,
      [body.agentCode, body.agentName, tokenPrefix, tokenHash, req.user.id]
    );

    await logAdminActivity({
      userId: req.user.id,
      action: 'AGENT_REGISTERED',
      entityType: 'printer_agent',
      entityId: result.insertId,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      details: { agentCode: body.agentCode, tokenPrefix },
    });

    return res.status(201).json({
      agentId: result.insertId,
      agentCode: body.agentCode,
      agentName: body.agentName,
      agentToken: rawToken, // Shown ONCE at creation
      note: 'Store this AGENT_TOKEN securely in print-agent/.env. It will not be shown again.',
    });
  } catch (err) {
    return next(err);
  }
}

async function setAgentState(req, res, next) {
  try {
    const agentId = parsePositiveIntParam(req.params.id, 'agentId');
    const mode = req.params.action; // 'pause' | 'resume' | 'revoke'
    if (mode === 'pause') {
      await db.query(`UPDATE printer_agents SET is_paused = 1, status = 'paused' WHERE id = ? AND status != 'revoked'`, [agentId]);
      invalidateAgentAuthCache(agentId);
      agentSocket.sendToAgent(agentId, { type: 'command:pause' });
    } else if (mode === 'resume') {
      await db.query(`UPDATE printer_agents SET is_paused = 0, status = 'active' WHERE id = ? AND status != 'revoked'`, [agentId]);
      invalidateAgentAuthCache(agentId);
      agentSocket.sendToAgent(agentId, { type: 'command:resume' });
    } else if (mode === 'revoke') {
      await db.query(
        `UPDATE printer_agents SET status = 'revoked', revoked_at = NOW(), revoked_by = ? WHERE id = ? `,
        [req.user.id, agentId]
      );
      invalidateAgentAuthCache(agentId);
      agentSocket.disconnectAgent(agentId);
    } else {
      return res.status(400).json({ error: 'INVALID_ACTION', message: 'Invalid agent action' });
    }

    await logAdminActivity({
      userId: req.user.id,
      action: `AGENT_${mode.toUpperCase()}`,
      entityType: 'printer_agent',
      entityId: agentId,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    return res.json({ ok: true, agentId, action: mode });
  } catch (err) {
    return next(err);
  }
}

// ============================================================================
// PRICING, SYSTEM SETTINGS & PRINT/PAYMENT BARCODES
// ============================================================================

async function getPricingAndSettings(req, res, next) {
  try {
    const [pricing, settings] = await Promise.all([
      db.query('SELECT * FROM print_pricing ORDER BY paper_size, color_mode, sides'),
      db.query(
        `SELECT id, setting_key, setting_value, value_type, description, is_public, updated_at
         FROM system_settings
         WHERE setting_key NOT LIKE 'daily_order_seq_%'
           AND setting_key NOT LIKE '%_enc'
           AND setting_key != 'pending_agent_commands'
         ORDER BY id`
      ),
    ]);
    const creds = await razorpayService.ensureFreshRazorpayConfig();
    return res.json({
      pricing,
      settings,
      paymentGateway: {
        configured: razorpayConfig.isConfigured(),
        keyId: creds.keyId || '',
        hasKeySecret: Boolean(creds.keySecret),
        hasWebhookSecret: Boolean(creds.webhookSecret),
        mode: creds.mode,
        source: creds.source,
      },
    });
  } catch (err) {
    return next(err);
  }
}

const priceDecimalSchema = z
  .string()
  .regex(/^\d+(\.\d{1,2})?$/)
  .refine((v) => Number(v) <= 99999999.99, 'Amount exceeds maximum allowed value');
const discountDecimalSchema = z
  .string()
  .regex(/^\d+(\.\d{1,2})?$/)
  .refine((v) => Number(v) <= 100, 'Discount percent cannot exceed 100');

const createPricingSchema = z.object({
  colorMode: z.enum(['bw', 'color']),
  sides: z.enum(['single', 'double']),
  paperSize: z.enum(['A4', 'A3', 'Letter']),
  pricingUnit: z.enum(['per_page', 'per_sheet']),
  unitPrice: priceDecimalSchema,
  minOrderAmount: priceDecimalSchema.default('0.00'),
  discountPercent: discountDecimalSchema.default('0.00'),
  isActive: z.boolean().default(true),
});

async function createPricingRule(req, res, next) {
  try {
    const body = createPricingSchema.parse(req.body);
    try {
      const resInsert = await db.query(
        `INSERT INTO print_pricing
      (color_mode, sides, paper_size, pricing_unit, unit_price, min_order_amount, discount_percent, is_active, updated_by)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          body.colorMode,
          body.sides,
          body.paperSize,
          body.pricingUnit,
          body.unitPrice,
          body.minOrderAmount,
          body.discountPercent,
          body.isActive ? 1 : 0,
          req.user.id,
        ]
      );
      await logAdminActivity({
        userId: req.user.id,
        action: 'PRICING_CREATED',
        entityType: 'print_pricing',
        entityId: resInsert.insertId,
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
        details: body,
      });
      pricingService.invalidatePricingCache();
      const rows = await db.query('SELECT * FROM print_pricing WHERE id = ?', [resInsert.insertId]);
      return res.status(201).json({ rule: rows[0] });
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') {
        return res.status(409).json({
          error: 'PRICING_RULE_EXISTS',
          message: `A rule for ${body.paperSize} ${body.colorMode.toUpperCase()} (${body.sides}) already exists.Edit the existing row instead.`,
        });
      }
      throw err;
    }
  } catch (err) {
    return next(err);
  }
}

const updatePricingSchema = z.object({
  pricingUnit: z.enum(['per_page', 'per_sheet']),
  unitPrice: priceDecimalSchema,
  minOrderAmount: priceDecimalSchema,
  discountPercent: discountDecimalSchema,
  isActive: z.boolean(),
});

async function updatePricingRule(req, res, next) {
  try {
    const id = parsePositiveIntParam(req.params.id, 'id');
    const body = updatePricingSchema.parse(req.body);
    const updRes = await db.query(
      `UPDATE print_pricing
       SET pricing_unit = ?, unit_price = ?, min_order_amount = ?, discount_percent = ?, is_active = ?, updated_by = ?
      WHERE id = ? `,
      [
        body.pricingUnit,
        body.unitPrice,
        body.minOrderAmount,
        body.discountPercent,
        body.isActive ? 1 : 0,
        req.user.id,
        id,
      ]
    );
    if (!updRes || updRes.affectedRows === 0) {
      return res.status(404).json({ error: 'PRICING_RULE_NOT_FOUND', message: 'Pricing rule not found' });
    }
    await logAdminActivity({
      userId: req.user.id,
      action: 'PRICING_UPDATED',
      entityType: 'print_pricing',
      entityId: id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      details: body,
    });
    pricingService.invalidatePricingCache();
    const rows = await db.query('SELECT * FROM print_pricing WHERE id = ?', [id]);
    return res.json({ rule: rows[0] });
  } catch (err) {
    return next(err);
  }
}

const bulkPricingSchema = z.object({
  rules: z.array(updatePricingSchema.extend({ id: z.number().int().positive() })).min(1),
});

async function bulkUpdatePricing(req, res, next) {
  try {
    const { rules } = bulkPricingSchema.parse(req.body);
    await db.withTransaction(async (conn) => {
      for (const r of rules) {
        await conn.execute(
          `UPDATE print_pricing
           SET pricing_unit = ?, unit_price = ?, min_order_amount = ?, discount_percent = ?, is_active = ?, updated_by = ?
      WHERE id = ? `,
          [
            r.pricingUnit,
            r.unitPrice,
            r.minOrderAmount,
            r.discountPercent,
            r.isActive ? 1 : 0,
            req.user.id,
            r.id,
          ]
        );
      }
      await logAdminActivity({
        userId: req.user.id,
        action: 'PRICING_BULK_UPDATED',
        entityType: 'print_pricing',
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
        details: { updatedCount: rules.length },
        conn,
      });
    });
    pricingService.invalidatePricingCache();
    return res.json({ ok: true, updatedCount: rules.length });
  } catch (err) {
    return next(err);
  }
}

const boolLike = z.union([z.boolean(), z.enum(['true', 'false'])]).transform((v) => String(v === true || v === 'true'));
const percentLike = z.coerce.number().min(0).max(100).transform((v) => v.toFixed(2));
const moneyLike = z.coerce.number().min(0).max(100000).transform((v) => v.toFixed(2));
const intRange = (min, max) => z.coerce.number().int().min(min).max(max).transform((v) => String(v));

// Strict per-key typed schema (NOTE: sumatra_pdf_path is intentionally NOT web-editable to prevent RCE)
const systemSettingsUpdateSchema = z
  .object({
    shop_name: z.string().trim().min(1).max(120).optional(),
    shop_tagline: z.string().trim().max(200).optional(),
    shop_gstin: z.string().trim().max(32).optional(),
    shop_address: z.string().trim().max(300).optional(),
    gst_enabled: boolLike.optional(),
    gst_rate_percent: percentLike.optional(),
    global_min_order_amount: moneyLike.optional(),
    global_discount_percent: percentLike.optional(),
    kiosk_idle_timeout_seconds: intRange(15, 3600).optional(),
    max_pdf_size_mb: intRange(1, 200).optional(),
    max_copies: intRange(1, 500).optional(),
    unpaid_retention_minutes: intRange(5, 10080).optional(),
    paid_retention_hours: intRange(1, 720).optional(),
    print_execution_mode: z.enum(['agent_only', 'hybrid', 'direct_local']).optional(),
    direct_spooler_enabled: boolLike.optional(),
    default_print_scaling: z.enum(['fit', 'shrink', 'noscale']).optional(),
    default_print_orientation: z.enum(['auto', 'portrait', 'landscape']).optional(),
    default_duplex_binding: z.enum(['duplexlong', 'duplexshort']).optional(),
    spool_timeout_seconds: intRange(30, 600).optional(),
    auto_discover_printers: boolLike.optional(),
    cash_counter_enabled: boolLike.optional(),
    cash_counter_auto_print: boolLike.optional(),
    upi_fallback_enabled: boolLike.optional(),
    upi_vpa: z.string().trim().max(120).optional(),
    upi_merchant_name: z.string().trim().max(120).optional(),
  })
  .strict();

async function updateSystemSettings(req, res, next) {
  try {
    // Strip unknown/disallowed keys (like sumatra_pdf_path) before strict typed validation
    const raw = req.body && typeof req.body === 'object' ? req.body : {};
    const filtered = {};
    for (const key of Object.keys(systemSettingsUpdateSchema.shape)) {
      if (Object.prototype.hasOwnProperty.call(raw, key) && raw[key] !== undefined) {
        filtered[key] = raw[key];
      }
    }
    const updates = systemSettingsUpdateSchema.parse(filtered);
    const settingUpdateTasks = [];
    const booleanSettingKeys = new Set([
      'gst_enabled',
      'direct_spooler_enabled',
      'auto_discover_printers',
      'cash_counter_enabled',
      'cash_counter_auto_print',
      'upi_fallback_enabled',
    ]);
    const numberSettingKeys = new Set([
      'gst_rate_percent',
      'global_min_order_amount',
      'global_discount_percent',
      'kiosk_idle_timeout_seconds',
      'max_pdf_size_mb',
      'max_copies',
      'unpaid_retention_minutes',
      'paid_retention_hours',
      'spool_timeout_seconds',
    ]);
    const publicSettingKeys = new Set([
      'shop_name',
      'shop_tagline',
      'shop_gstin',
      'shop_address',
      'gst_enabled',
      'gst_rate_percent',
      'global_min_order_amount',
      'global_discount_percent',
      'kiosk_idle_timeout_seconds',
      'max_pdf_size_mb',
      'max_copies',
      'cash_counter_enabled',
      'cash_counter_auto_print',
      'upi_fallback_enabled',
      'upi_vpa',
      'upi_merchant_name',
    ]);
    for (const [k, v] of Object.entries(updates)) {
      const valueType = booleanSettingKeys.has(k) ? 'boolean' : numberSettingKeys.has(k) ? 'number' : 'string';
      const isPublic = publicSettingKeys.has(k) ? 1 : 0;
      settingUpdateTasks.push(
        db.query(
          `INSERT INTO system_settings (setting_key, setting_value, value_type, is_public, updated_by)
           VALUES (?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_by = VALUES(updated_by)`,
          [k, String(v), valueType, isPublic, req.user.id]
        )
      );
    }
    if (settingUpdateTasks.length > 0) {
      await Promise.all(settingUpdateTasks);
    }
    pricingService.invalidatePricingCache();
    invalidatePublicSessionCache();
    invalidateMaxPdfCache();
    await logAdminActivity({
      userId: req.user.id,
      action: 'SETTINGS_UPDATED',
      entityType: 'system_settings',
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      details: updates,
    });
    return res.json({ ok: true });
  } catch (err) {
    return next(err);
  }
}

// ============================================================================
// ADMIN PRINT & PAYMENT BARCODES (SPK / SPP)
// ============================================================================

async function listBarcodes(req, res, next) {
  try {
    const barcodes = await printBarcodeService.listPrintBarcodes();
    return res.json({ barcodes });
  } catch (err) {
    return next(err);
  }
}

const createBarcodeBodySchema = z.object({
  title: z.string().trim().min(2).max(120),
  description: z.string().trim().max(255).optional().nullable(),
  barcodeType: z.enum(['pricing_preset', 'preloaded_job']).default('pricing_preset'),
  colorMode: z.enum(['bw', 'color', 'all']).default('bw'),
  paperSize: z.enum(['A4', 'A3', 'Letter']).default('A4'),
  sides: z.enum(['single', 'double', 'all']).default('single'),
  copies: z.number().int().min(1).max(200).default(1),
  pageRangeSpec: z.string().trim().max(120).default('all'),
  assignedPrinterId: z.number().int().positive().nullable().optional(),
  allowCustomerConfig: z.boolean().default(false),
  customUnitPrice: z.string().regex(/^\d+(\.\d{1,2})?$/).nullable().optional(),
  fixedAmount: z.string().regex(/^\d+(\.\d{1,2})?$/).nullable().optional(),
  autoPrintOnPay: z.boolean().default(true),
  maxUses: z.number().int().positive().nullable().optional(),
  expiresAt: z.string().trim().max(32).nullable().optional(),
  printOptions: z
    .object({
      scaling: z.enum(['fit', 'shrink', 'noscale']).optional(),
      orientation: z.enum(['auto', 'portrait', 'landscape']).optional(),
      duplexBinding: z.enum(['duplexlong', 'duplexshort']).optional(),
      paperTray: z.string().max(64).optional(),
    })
    .optional(),
});

async function createBarcode(req, res, next) {
  const tempPath = req.file?.path;
  try {
    const raw = req.body || {};
    let parsedPrintOptions = {};
    if (raw.printOptions) {
      if (typeof raw.printOptions === 'string') {
        try {
          parsedPrintOptions = JSON.parse(raw.printOptions);
        } catch {
          const err = new Error('Invalid JSON in printOptions');
          err.statusCode = 400;
          err.code = 'INVALID_PRINT_OPTIONS';
          throw err;
        }
      } else {
        parsedPrintOptions = raw.printOptions;
      }
    }

    let normalizedExpiresAt = null;
    if (raw.expiresAt && String(raw.expiresAt).trim() !== '') {
      const expStr = String(raw.expiresAt).trim();
      const parsedDate = new Date(expStr);
      if (Number.isNaN(parsedDate.getTime())) {
        const err = new Error('Invalid expiresAt date/time format');
        err.statusCode = 400;
        err.code = 'INVALID_EXPIRES_AT';
        throw err;
      }
      normalizedExpiresAt = parsedDate.toISOString().slice(0, 19).replace('T', ' ');
    }

    const customUnitPrice = parseOptionalPrice(raw.customUnitPrice);
    const fixedAmount = parseOptionalPrice(raw.fixedAmount);
    if (customUnitPrice === undefined) {
      const err = new Error('Invalid customUnitPrice decimal format');
      err.statusCode = 400;
      throw err;
    }
    if (fixedAmount === undefined) {
      const err = new Error('Invalid fixedAmount decimal format');
      err.statusCode = 400;
      throw err;
    }

    const validated = createBarcodeBodySchema.parse({
      title: raw.title,
      description: raw.description || null,
      barcodeType: raw.barcodeType || 'pricing_preset',
      colorMode: raw.colorMode || 'bw',
      paperSize: raw.paperSize || 'A4',
      sides: raw.sides || 'single',
      copies: Number(raw.copies || 1),
      pageRangeSpec: raw.pageRangeSpec || 'all',
      assignedPrinterId: parseOptionalInt(raw.assignedPrinterId),
      allowCustomerConfig:
        parseBoolInput(raw.allowCustomerConfig, false) ||
        raw.colorMode === 'all' ||
        raw.sides === 'all',
      customUnitPrice,
      fixedAmount,
      autoPrintOnPay: parseBoolInput(raw.autoPrintOnPay, true),
      maxUses: parseOptionalInt(raw.maxUses),
      expiresAt: normalizedExpiresAt,
      printOptions: parsedPrintOptions,
    });

    const barcode = await printBarcodeService.createPrintBarcode({
      ...validated,
      uploadedFile: req.file || null,
      adminUserId: req.user.id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    return res.status(201).json({ barcode });
  } catch (err) {
    if (tempPath && fs.existsSync(tempPath)) {
      await fsp.unlink(tempPath).catch(() => { });
    }
    return next(err);
  }
}

const updateBarcodeSchema = z.object({
  title: z.string().trim().min(2).max(120).optional(),
  description: z.string().trim().max(255).nullable().optional(),
  isActive: z.boolean().optional(),
  allowCustomerConfig: z.boolean().optional(),
  autoPrintOnPay: z.boolean().optional(),
  customUnitPrice: z.string().regex(/^\d+(\.\d{1,2})?$/).nullable().optional(),
  fixedAmount: z.string().regex(/^\d+(\.\d{1,2})?$/).nullable().optional(),
  maxUses: z.number().int().positive().nullable().optional(),
});

async function updateBarcode(req, res, next) {
  try {
    const id = parsePositiveIntParam(req.params.id, 'id');
    const body = updateBarcodeSchema.parse(req.body);
    const existing = await db.query('SELECT * FROM print_barcodes WHERE id = ? LIMIT 1', [id]);
    if (existing.length === 0) {
      return res.status(404).json({ error: 'BARCODE_NOT_FOUND', message: 'Barcode not found' });
    }
    const cur = existing[0];

    await db.query(
      `UPDATE print_barcodes
       SET title = ?, description = ?, is_active = ?, allow_customer_config = ?, auto_print_on_pay = ?,
      custom_unit_price = ?, fixed_amount = ?, max_uses = ?
        WHERE id = ? `,
      [
        body.title ?? cur.title,
        body.description !== undefined ? body.description : cur.description,
        body.isActive !== undefined ? (body.isActive ? 1 : 0) : cur.is_active,
        body.allowCustomerConfig !== undefined
          ? body.allowCustomerConfig
            ? 1
            : 0
          : cur.allow_customer_config,
        body.autoPrintOnPay !== undefined ? (body.autoPrintOnPay ? 1 : 0) : cur.auto_print_on_pay,
        body.customUnitPrice !== undefined ? body.customUnitPrice : cur.custom_unit_price,
        body.fixedAmount !== undefined ? body.fixedAmount : cur.fixed_amount,
        cur.barcode_type === 'preloaded_job'
          ? 1
          : body.maxUses !== undefined
            ? body.maxUses
            : cur.max_uses,
        id,
      ]
    );

    await logAdminActivity({
      userId: req.user.id,
      action: 'PRINT_BARCODE_UPDATED',
      entityType: 'print_barcode',
      entityId: cur.barcode_code,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      details: body,
    });

    const updated = await printBarcodeService.getBarcodeByCode(cur.barcode_code);
    return res.json({ barcode: updated });
  } catch (err) {
    return next(err);
  }
}

async function deleteBarcode(req, res, next) {
  try {
    const id = parsePositiveIntParam(req.params.id, 'id');
    const existing = await db.query('SELECT * FROM print_barcodes WHERE id = ? LIMIT 1', [id]);
    if (existing.length === 0) {
      return res.status(404).json({ error: 'BARCODE_NOT_FOUND', message: 'Barcode not found' });
    }
    await db.query('DELETE FROM print_barcodes WHERE id = ?', [id]);
    await logAdminActivity({
      userId: req.user.id,
      action: 'PRINT_BARCODE_DELETED',
      entityType: 'print_barcode',
      entityId: existing[0].barcode_code,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    return res.json({ ok: true });
  } catch (err) {
    return next(err);
  }
}

// ============================================================================
// PAYMENT GATEWAY SETTINGS, PAYMENTS & COUNTER APPROVALS
// ============================================================================

async function getPaymentGatewaySettings(req, res, next) {
  try {
    const creds = await razorpayService.ensureFreshRazorpayConfig();
    const rows = await db.query(
      `SELECT setting_key, setting_value
       FROM system_settings
       WHERE setting_key IN('cash_counter_enabled', 'upi_fallback_enabled', 'upi_vpa', 'upi_merchant_name')`
    );
    const upi = Object.fromEntries(rows.map((r) => [r.setting_key, r.setting_value]));
    return res.json({
      razorpay: {
        configured: razorpayConfig.isConfigured(),
        keyId: creds.keyId || '',
        hasKeySecret: Boolean(creds.keySecret),
        hasWebhookSecret: Boolean(creds.webhookSecret),
        mode: creds.mode,
        source: creds.source,
        webhookUrl: `${env.appBaseUrl.replace(/\/+$/, '')}/api/payment/webhook`,
      },
      cash: {
        enabled:
          upi.cash_counter_enabled === undefined
            ? true
            : String(upi.cash_counter_enabled).toLowerCase() !== 'false',
      },
      upi: {
        enabled: String(upi.upi_fallback_enabled || 'false').toLowerCase() === 'true',
        vpa: upi.upi_vpa || '',
        merchantName: upi.upi_merchant_name || 'RMSoftSpeed',
      },
    });
  } catch (err) {
    return next(err);
  }
}

const paymentGatewaySchema = z.object({
  keyId: z.string().trim().max(128).optional(),
  keySecret: z.string().trim().max(255).optional(),
  webhookSecret: z.string().trim().max(255).optional(),
  cashCounterEnabled: z.boolean().optional(),
  upiFallbackEnabled: z.boolean().optional(),
  upiVpa: z.string().trim().max(120).optional(),
  upiMerchantName: z.string().trim().max(120).optional(),
});

async function updatePaymentGatewaySettings(req, res, next) {
  try {
    const body = paymentGatewaySchema.parse(req.body);
    const creds = await razorpayService.saveRazorpaySettingsToDb(
      {
        keyId: body.keyId,
        keySecret: body.keySecret,
        webhookSecret: body.webhookSecret,
      },
      req.user.id
    );

    if (body.cashCounterEnabled !== undefined) {
      await db.query(
        `INSERT INTO system_settings(setting_key, setting_value, value_type, description, is_public, updated_by)
    VALUES('cash_counter_enabled', ?, 'boolean', 'Enable pay-by-cash at shop counter with staff confirmation', 1, ?)
         ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_by = VALUES(updated_by)`,
        [String(Boolean(body.cashCounterEnabled)), req.user.id]
      );
    }
    if (body.upiFallbackEnabled !== undefined) {
      await db.query(
        `INSERT INTO system_settings(setting_key, setting_value, value_type, description, is_public, updated_by)
    VALUES('upi_fallback_enabled', ?, 'boolean', 'Enable merchant UPI QR fallback', 1, ?)
         ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_by = VALUES(updated_by)`,
        [String(Boolean(body.upiFallbackEnabled)), req.user.id]
      );
    }
    if (body.upiVpa !== undefined) {
      await db.query(
        `INSERT INTO system_settings(setting_key, setting_value, value_type, description, is_public, updated_by)
    VALUES('upi_vpa', ?, 'string', 'Merchant UPI VPA ID', 1, ?)
         ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_by = VALUES(updated_by)`,
        [body.upiVpa, req.user.id]
      );
    }
    if (body.upiMerchantName !== undefined) {
      await db.query(
        `INSERT INTO system_settings(setting_key, setting_value, value_type, description, is_public, updated_by)
    VALUES('upi_merchant_name', ?, 'string', 'Merchant display name on UPI QR', 1, ?)
         ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_by = VALUES(updated_by)`,
        [body.upiMerchantName, req.user.id]
      );
    }

    invalidatePublicSessionCache();

    await logAdminActivity({
      userId: req.user.id,
      action: 'PAYMENT_GATEWAY_UPDATED',
      entityType: 'system_settings',
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      details: {
        keyId: creds.keyId,
        mode: creds.mode,
        updatedSecret: Boolean(body.keySecret),
        updatedWebhook: Boolean(body.webhookSecret),
        cashCounterEnabled: body.cashCounterEnabled,
        upiFallbackEnabled: body.upiFallbackEnabled,
        upiVpa: body.upiVpa,
      },
    });

    return res.json({
      ok: true,
      configured: razorpayConfig.isConfigured(),
      mode: creds.mode,
      keyId: creds.keyId,
      hasKeySecret: Boolean(creds.keySecret),
      hasWebhookSecret: Boolean(creds.webhookSecret),
    });
  } catch (err) {
    return next(err);
  }
}

async function testPaymentGateway(req, res, next) {
  try {
    const result = await razorpayService.testRazorpayConnection();
    return res.status(result.ok ? 200 : 400).json(result);
  } catch (err) {
    return next(err);
  }
}

async function listPayments(req, res, next) {
  try {
    const statusFilter = req.query.status ? 'WHERE p.status = ?' : '';
    const params = req.query.status ? [req.query.status] : [];
    const [payments, webhooks] = await Promise.all([
      db.query(
        `SELECT p.*, o.order_number, o.order_uuid, o.order_status, o.payment_status AS order_payment_status,
      c.name AS customer_name, c.phone AS customer_phone
         FROM print_payments p
         JOIN print_orders o ON o.id = p.order_id
         LEFT JOIN customers c ON c.id = o.customer_id
         ${statusFilter}
         ORDER BY p.id DESC
         LIMIT 120`,
        params
      ),
      db.query(
        `SELECT id, event_id, event_type, razorpay_order_id, razorpay_payment_id,
      signature_valid, processing_status, error_message, processed_at, created_at
         FROM payment_webhook_events
         ORDER BY id DESC
         LIMIT 50`
      ),
    ]);
    return res.json({ payments, webhooks });
  } catch (err) {
    return next(err);
  }
}

const approveCounterSchema = z.object({
  note: z.string().trim().max(255).optional(),
});

async function approveCounterPayment(req, res, next) {
  try {
    const paymentId = parsePositiveIntParam(req.params.id, 'paymentId');
    const body = approveCounterSchema.parse(req.body || {});
    const result = await paymentService.approveCounterPayment({
      paymentId,
      adminUserId: req.user.id,
      note: body.note || '',
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    return res.json({ ok: true, ...result });
  } catch (err) {
    return next(err);
  }
}

async function reconcilePayment(req, res, next) {
  try {
    const paymentId = parsePositiveIntParam(req.params.id, 'paymentId');
    const rows = await db.query(
      `SELECT o.order_uuid FROM print_payments p JOIN print_orders o ON o.id = p.order_id WHERE p.id = ? LIMIT 1`,
      [paymentId]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: 'PAYMENT_NOT_FOUND', message: 'Payment record not found' });
    }
    const result = await paymentService.reconcileOrderPayment(rows[0].order_uuid, { paymentId });
    await logAdminActivity({
      userId: req.user.id,
      action: 'PAYMENT_RECONCILE_CHECK',
      entityType: 'print_payment',
      entityId: paymentId,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      details: { resolved: Boolean(result) },
    });
    return res.json({ ok: true, resolved: Boolean(result), result });
  } catch (err) {
    return next(err);
  }
}

async function refundPayment(req, res, next) {
  try {
    const paymentId = parsePositiveIntParam(req.params.id, 'paymentId');

    // Atomically lock and transition captured -> refund_pending before calling external Razorpay API (prevents double-refund race)
    const lockedPayment = await db.withTransaction(async (conn) => {
      const [rows] = await conn.execute('SELECT * FROM print_payments WHERE id = ? FOR UPDATE', [paymentId]);
      if (rows.length === 0) {
        const err = new Error('Payment record not found');
        err.statusCode = 404;
        err.code = 'PAYMENT_NOT_FOUND';
        throw err;
      }
      const p = rows[0];
      if (p.status !== 'captured' || !p.razorpay_payment_id || String(p.razorpay_payment_id).startsWith('counter_')) {
        const err = new Error(
          p.status === 'refund_pending' || p.status === 'refunded'
            ? 'Refund is already in progress or completed for this payment'
            : 'Only captured Razorpay payments can be refunded online'
        );
        err.statusCode = 409;
        err.code = 'REFUND_NOT_ELIGIBLE';
        throw err;
      }
      await conn.execute(`UPDATE print_payments SET status = 'refund_pending' WHERE id = ?`, [p.id]);
      return p;
    });

    const amountPaise = parseDecimalToPaise(lockedPayment.amount);
    let refund;
    try {
      refund = await razorpayService.createRefund(lockedPayment.razorpay_payment_id, {
        amountPaise,
        notes: { initiated_by: req.user.email, payment_db_id: String(lockedPayment.id) },
      });
    } catch (rzpErr) {
      // Revert lock state so operator can retry if Razorpay rejected the refund
      await db
        .query(`UPDATE print_payments SET status = 'captured' WHERE id = ? AND status = 'refund_pending'`, [
          lockedPayment.id,
        ])
        .catch(() => {});
      throw rzpErr;
    }

    await db.withTransaction(async (conn) => {
      await conn.execute(
        `UPDATE print_payments
         SET status = 'refunded', refund_id = ?, refund_amount = ?, refunded_at = NOW()
         WHERE id = ? `,
        [refund.id, lockedPayment.amount, lockedPayment.id]
      );
      // Only cancel order & print jobs if NO other captured payment remains (protects original payment when refunding DUPLICATE_PAYMENT)
      const [otherCaptured] = await conn.execute(
        `SELECT COUNT(*) AS cnt FROM print_payments WHERE order_id = ? AND status = 'captured'`,
        [lockedPayment.order_id]
      );
      if (Number(otherCaptured[0]?.cnt || 0) === 0) {
        await conn.execute(
          `UPDATE print_orders
           SET payment_status = 'refunded',
               order_status = IF(order_status IN ('paid', 'queued', 'draft', 'awaiting_payment'), 'cancelled', order_status)
           WHERE id = ? `,
          [lockedPayment.order_id]
        );
        await conn.execute(
          `UPDATE print_jobs
           SET status = 'cancelled', error_code = 'ORDER_REFUNDED', error_message = 'Order refunded by admin'
           WHERE order_id = ? AND status IN ('pending', 'claimed', 'downloading')`,
          [lockedPayment.order_id]
        );
        await conn.execute(
          `UPDATE print_queue
           SET status = 'cancelled'
           WHERE order_id = ? AND status IN ('queued', 'claimed')`,
          [lockedPayment.order_id]
        );
      }
      await logAdminActivity({
        userId: req.user.id,
        action: 'PAYMENT_REFUNDED',
        entityType: 'print_payment',
        entityId: lockedPayment.razorpay_payment_id,
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
        details: { refundId: refund.id, amount: lockedPayment.amount },
        conn,
      });
    });

    return res.json({ ok: true, refund });
  } catch (err) {
    return next(err);
  }
}

// ============================================================================
// STAFF USERS & AUDIT LOGS
// ============================================================================

async function listUsers(req, res, next) {
  try {
    const users = await db.query(
      `SELECT id, full_name, email, role, is_active, failed_login_attempts,
      locked_until, last_login_at, last_login_ip, created_at
       FROM users
       ORDER BY id ASC`
    );
    return res.json({ users });
  } catch (err) {
    return next(err);
  }
}

const createUserSchema = z.object({
  fullName: z.string().trim().min(2).max(120),
  email: z.string().trim().email().max(191),
  password: z.string().min(8).max(128),
  role: z.enum(['super_admin', 'admin', 'operator', 'auditor']),
  isActive: z.boolean().default(true),
});

async function createUser(req, res, next) {
  try {
    const body = createUserSchema.parse(req.body);
    const normalizedEmail = body.email.toLowerCase();
    const passHash = await bcrypt.hash(body.password, env.auth.bcryptRounds);
    let insertId;
    try {
      const result = await db.query(
        `INSERT INTO users(full_name, email, password_hash, role, is_active) VALUES(?, ?, ?, ?, ?)`,
        [body.fullName, normalizedEmail, passHash, body.role, body.isActive ? 1 : 0]
      );
      insertId = result.insertId;
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') {
        return res.status(409).json({ error: 'EMAIL_EXISTS', message: 'A staff account with this email already exists' });
      }
      throw err;
    }

    await logAdminActivity({
      userId: req.user.id,
      action: 'USER_CREATED',
      entityType: 'user',
      entityId: insertId,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      details: { email: normalizedEmail, role: body.role },
    });

    const rows = await db.query(
      `SELECT id, full_name, email, role, is_active, created_at FROM users WHERE id = ? LIMIT 1`,
      [insertId]
    );
    return res.status(201).json({ user: rows[0] });
  } catch (err) {
    return next(err);
  }
}

const updateUserSchema = z.object({
  fullName: z.string().trim().min(2).max(120).optional(),
  role: z.enum(['super_admin', 'admin', 'operator', 'auditor']).optional(),
  isActive: z.boolean().optional(),
  unlock: z.boolean().optional(),
  newPassword: z.string().min(8).max(128).optional().or(z.literal('')),
});

async function updateUser(req, res, next) {
  try {
    const id = parsePositiveIntParam(req.params.id, 'id');
    const body = updateUserSchema.parse(req.body);
    const rows = await db.query('SELECT * FROM users WHERE id = ? LIMIT 1', [id]);
    if (rows.length === 0) {
      return res.status(404).json({ error: 'USER_NOT_FOUND', message: 'User not found' });
    }
    const target = rows[0];

    if (id === req.user.id) {
      if (body.isActive === false) {
        return res.status(400).json({ error: 'SELF_DEACTIVATE', message: 'You cannot deactivate your own active session.' });
      }
      if (body.role && body.role !== target.role) {
        return res.status(400).json({ error: 'SELF_ROLE_CHANGE', message: 'You cannot change your own role.' });
      }
    }

    let nextHash = target.password_hash;
    let shouldRevokeSessions = false;
    if (body.newPassword && body.newPassword.length >= 8) {
      nextHash = await bcrypt.hash(body.newPassword, env.auth.bcryptRounds);
      shouldRevokeSessions = true;
    }
    if (body.isActive === false || (body.role && body.role !== target.role)) {
      shouldRevokeSessions = true;
    }

    await db.query(
      `UPDATE users
       SET full_name = ?, role = ?, is_active = ?, password_hash = ?,
           token_version = IF(? = 1, COALESCE(token_version, 0) + 1, COALESCE(token_version, 0)),
           failed_login_attempts = IF(? = 1, 0, failed_login_attempts),
           locked_until = IF(? = 1, NULL, locked_until)
       WHERE id = ? `,
      [
        body.fullName ?? target.full_name,
        body.role ?? target.role,
        body.isActive !== undefined ? (body.isActive ? 1 : 0) : target.is_active,
        nextHash,
        shouldRevokeSessions ? 1 : 0,
        body.unlock ? 1 : 0,
        body.unlock ? 1 : 0,
        id,
      ]
    );

    await logAdminActivity({
      userId: req.user.id,
      action: 'USER_UPDATED',
      entityType: 'user',
      entityId: id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      details: {
        role: body.role,
        isActive: body.isActive,
        unlocked: Boolean(body.unlock),
        passwordReset: Boolean(body.newPassword),
      },
    });

    const updated = await db.query(
      `SELECT id, full_name, email, role, is_active, failed_login_attempts, locked_until, last_login_at
       FROM users WHERE id = ? LIMIT 1`,
      [id]
    );
    return res.json({ user: updated[0] });
  } catch (err) {
    return next(err);
  }
}

async function getAuditLogs(req, res, next) {
  try {
    const type = req.query.type || 'admin';
    if (type === 'login') {
      const logs = await db.query(
        `SELECT a.*, u.full_name, u.email
         FROM admin_activity_logs a
         LEFT JOIN users u ON u.id = a.user_id
         WHERE a.action IN('AUTH_LOGIN', 'AUTH_LOGOUT', 'AUTH_PASSWORD_CHANGED')
         ORDER BY a.id DESC LIMIT 100`
      );
      return res.json({ logs });
    }
    if (type === 'reprint') {
      const logs = await db.query(
        `SELECT r.*, o.order_number, u.full_name AS approved_by_name
         FROM reprint_logs r
         JOIN print_orders o ON o.id = r.order_id
         JOIN users u ON u.id = r.approved_by
         ORDER BY r.id DESC LIMIT 100`
      );
      return res.json({ logs });
    }
    if (type === 'payment') {
      const logs = await db.query(
        `SELECT p.*, o.order_number
         FROM print_payments p
         JOIN print_orders o ON o.id = p.order_id
         ORDER BY p.id DESC LIMIT 100`
      );
      return res.json({ logs });
    }
    if (type === 'print_failures') {
      const logs = await db.query(
        `SELECT l.*, o.order_number, pr.display_name AS printer_name
         FROM print_logs l
         LEFT JOIN print_orders o ON o.id = l.order_id
         LEFT JOIN printers pr ON pr.id = l.printer_id
         WHERE l.level IN('warn', 'error')
         ORDER BY l.id DESC LIMIT 100`
      );
      return res.json({ logs });
    }
    const logs = await db.query(
      `SELECT a.*, u.full_name, u.email
       FROM admin_activity_logs a
       LEFT JOIN users u ON u.id = a.user_id
       ORDER BY a.id DESC LIMIT 150`
    );
    return res.json({ logs });
  } catch (err) {
    return next(err);
  }
}

const clearAuditSchema = z.object({
  type: z.enum(['all', 'admin', 'login', 'reprint', 'payment', 'print_failures']).optional().default('all'),
  timeframe: z.enum(['all', 'older_7_days', 'older_30_days', 'older_90_days']).optional().default('all'),
  onlyFailedPayments: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .transform((v) => v === true || v === 'true')
    .optional()
    .default(true),
});

async function clearAuditLogs(req, res, next) {
  try {
    const payload = clearAuditSchema.parse({
      ...(req.query || {}),
      ...(req.body || {}),
    });
    const { type, timeframe, onlyFailedPayments } = payload;

    let timeClause = '';
    if (timeframe === 'older_7_days') {
      timeClause = ' AND created_at < TIMESTAMPADD(DAY, -7, NOW())';
    } else if (timeframe === 'older_30_days') {
      timeClause = ' AND created_at < TIMESTAMPADD(DAY, -30, NOW())';
    } else if (timeframe === 'older_90_days') {
      timeClause = ' AND created_at < TIMESTAMPADD(DAY, -90, NOW())';
    }

    const deletedCounts = {
      adminActivity: 0,
      loginHistory: 0,
      reprints: 0,
      printFailures: 0,
      payments: 0,
    };

    if (type === 'admin') {
      const resDel = await db.query(
        `DELETE FROM admin_activity_logs
         WHERE action NOT IN ('AUTH_LOGIN', 'AUTH_LOGOUT', 'AUTH_PASSWORD_CHANGED')${timeClause}`
      );
      deletedCounts.adminActivity = resDel.affectedRows || 0;
    } else if (type === 'login') {
      const resDel = await db.query(
        `DELETE FROM admin_activity_logs
         WHERE action IN ('AUTH_LOGIN', 'AUTH_LOGOUT', 'AUTH_PASSWORD_CHANGED')${timeClause}`
      );
      deletedCounts.loginHistory = resDel.affectedRows || 0;
    } else if (type === 'reprint') {
      const resDel = await db.query(
        `DELETE FROM reprint_logs WHERE 1=1${timeClause}`
      );
      deletedCounts.reprints = resDel.affectedRows || 0;
    } else if (type === 'print_failures') {
      const resDel = await db.query(
        `DELETE FROM print_logs WHERE level IN ('warn', 'error')${timeClause}`
      );
      deletedCounts.printFailures = resDel.affectedRows || 0;
    } else if (type === 'payment') {
      // FINANCIAL INTEGRITY: Never delete captured, refund_pending, refunded, or active (<24h) created payment records!
      const sql = onlyFailedPayments
        ? `DELETE FROM print_payments WHERE status = 'failed'${timeClause}`
        : `DELETE FROM print_payments
           WHERE (status = 'failed' OR (status = 'created' AND created_at < TIMESTAMPADD(HOUR, -24, NOW())))${timeClause}`;
      const resDel = await db.query(sql);
      deletedCounts.payments = resDel.affectedRows || 0;
    } else if (type === 'all') {
      const rAdmin = await db.query(`DELETE FROM admin_activity_logs WHERE 1=1${timeClause}`);
      deletedCounts.adminActivity = rAdmin.affectedRows || 0;

      const rReprint = await db.query(`DELETE FROM reprint_logs WHERE 1=1${timeClause}`);
      deletedCounts.reprints = rReprint.affectedRows || 0;

      const rPrint = await db.query(`DELETE FROM print_logs WHERE 1=1${timeClause}`);
      deletedCounts.printFailures = rPrint.affectedRows || 0;
    }

    const totalDeleted = Object.values(deletedCounts).reduce((a, b) => a + b, 0);

    await logAdminActivity({
      userId: req.user?.id || null,
      action: 'AUDIT_LOGS_CLEARED',
      entityType: 'audit_logs',
      entityId: type,
      ipAddress: req.ip,
      userAgent: req.headers ? req.headers['user-agent'] : null,
      details: {
        type,
        timeframe,
        deletedCounts,
        totalDeleted,
      },
    });

    return res.json({
      ok: true,
      type,
      timeframe,
      deletedCounts,
      totalDeleted,
      message: `Successfully cleared ${totalDeleted} log record(s).`,
    });
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  getDashboard,
  listOrders,
  getOrderDetails,
  scanBarcode,
  reprintOrder,
  recoverJob,
  listPrinters,
  getPrintDiagnostics,
  discoverPrinters,
  getPrinterSpooler,
  controlPrinterSpooler,
  createPrinter,
  updatePrinter,
  deletePrinter,
  testPrinter,
  listAgents,
  registerAgent,
  setAgentState,
  getPricingAndSettings,
  createPricingRule,
  updatePricingRule,
  bulkUpdatePricing,
  updateSystemSettings,
  listBarcodes,
  createBarcode,
  updateBarcode,
  deleteBarcode,
  getPaymentGatewaySettings,
  updatePaymentGatewaySettings,
  testPaymentGateway,
  listPayments,
  approveCounterPayment,
  reconcilePayment,
  refundPayment,
  listUsers,
  createUser,
  updateUser,
  getAuditLogs,
  clearAuditLogs,
};
