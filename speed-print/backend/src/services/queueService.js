const EventEmitter = require('events');
const { logPrintEvent } = require('./auditService');

const queueEvents = new EventEmitter();

/**
 * Enqueues a verified paid order item into print_queue and print_jobs inside a DB transaction.
 * Strictly guarded by idempotency_key UNIQUE constraint so duplicate jobs cannot be created.
 */
async function enqueuePrintJobInTx(conn, {
  order,
  orderItem,
  printer,
  isReprint = false,
  reprintLogId = null,
  extraPrintOptions = null,
  jobIndex = 1,
  totalJobsInOrder = 1,
}) {
  const idempotencyKey = isReprint
    ? `reprint:${reprintLogId}:${orderItem.id}`
    : `initial:${order.id}:${orderItem.id}`;

  const [existingQueue] = await conn.execute(
    'SELECT id FROM print_queue WHERE idempotency_key = ? LIMIT 1',
    [idempotencyKey]
  );
  if (existingQueue.length > 0) {
    const [existingJob] = await conn.execute(
      'SELECT * FROM print_jobs WHERE queue_id = ? LIMIT 1',
      [existingQueue[0].id]
    );
    return { created: false, queueId: existingQueue[0].id, job: existingJob[0] };
  }

  const [queueRes] = await conn.execute(
    `INSERT INTO print_queue
      (order_id, order_item_id, printer_id, priority, status, is_reprint, reprint_log_id, idempotency_key)
     VALUES (?, ?, ?, ?, 'queued', ?, ?, ?)`,
    [
      order.id,
      orderItem.id,
      printer.id,
      isReprint ? 2 : 5,
      isReprint ? 1 : 0,
      reprintLogId,
      idempotencyKey,
    ]
  );
  const queueId = queueRes.insertId;

  const suffix = isReprint
    ? totalJobsInOrder > 1 || jobIndex > 1
      ? `R${reprintLogId}-${jobIndex}`
      : `R${reprintLogId}`
    : `J${jobIndex}`;
  const jobNumber = `${order.order_number}-${suffix}`;
  const filePath = orderItem.processed_pdf_path || orderItem.original_pdf_path;
  const fileChecksum = orderItem.processed_checksum || orderItem.original_checksum;

  const printerProfile = printer?.capabilities_json?.printProfile || {};
  const mergedOptions = {
    scaling: extraPrintOptions?.scaling || printerProfile.scaling || 'fit',
    orientation: extraPrintOptions?.orientation || printerProfile.orientation || 'auto',
    duplexBinding: extraPrintOptions?.duplexBinding || printerProfile.duplexBinding || 'duplexlong',
    paperTray: extraPrintOptions?.paperTray || printerProfile.paperTray || '',
    collate:
      typeof extraPrintOptions?.collate === 'boolean'
        ? extraPrintOptions.collate
        : typeof printerProfile.collate === 'boolean'
          ? printerProfile.collate
          : true,
  };

  const instructions = {
    orderNumber: order.order_number,
    orderItemId: orderItem.id,
    documentToken: orderItem.document_token || null,
    originalFilename: orderItem.original_filename || null,
    itemIndex: jobIndex,
    totalItemsInOrder: totalJobsInOrder,
    printerId: printer.id,
    printerCode: printer.printer_code,
    windowsPrinterName: printer.windows_printer_name,
    printerType: printer.printer_type,
    colorMode: orderItem.color_mode,
    paperSize: orderItem.paper_size,
    sides: orderItem.sides,
    copies: Number(orderItem.copies),
    pageRangeSpec: orderItem.page_range_spec,
    selectedPageCount: Number(orderItem.selected_page_count),
    totalPhysicalSheets: Number(orderItem.physical_sheets),
    isReprint: Boolean(isReprint),
    scaling: mergedOptions.scaling,
    orientation: mergedOptions.orientation,
    duplexBinding: mergedOptions.duplexBinding,
    paperTray: mergedOptions.paperTray,
    collate: mergedOptions.collate,
    ignoreOfflineStatus: Boolean(printerProfile.ignoreOfflineStatus),
  };

  const [jobRes] = await conn.execute(
    `INSERT INTO print_jobs
      (queue_id, order_id, printer_id, job_number, file_path, file_checksum, instructions_json, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`,
    [
      queueId,
      order.id,
      printer.id,
      jobNumber,
      filePath,
      fileChecksum,
      JSON.stringify(instructions),
    ]
  );
  const jobId = jobRes.insertId;

  if (!isReprint) {
    await conn.execute(
      `UPDATE print_orders SET order_status = 'queued', assigned_printer_id = ? WHERE id = ?`,
      [printer.id, order.id]
    );
  } else if (reprintLogId) {
    await conn.execute(
      'UPDATE reprint_logs SET new_job_id = COALESCE(new_job_id, ?) WHERE id = ?',
      [jobId, reprintLogId]
    );
  }

  await logPrintEvent({
    printJobId: jobId,
    orderId: order.id,
    printerId: printer.id,
    eventType: isReprint ? 'REPRINT_JOB_QUEUED' : 'JOB_QUEUED',
    level: 'info',
    message: `Queued ${jobNumber} (${orderItem.original_filename || 'document'}) on ${printer.display_name} (${printer.windows_printer_name})`,
    details: instructions,
    conn,
  });

  const [createdJob] = await conn.execute('SELECT * FROM print_jobs WHERE id = ? LIMIT 1', [jobId]);
  return { created: true, queueId, job: createdJob[0] };
}

/**
 * Computes aggregate print_orders.order_status from the latest job per order item.
 * Prevents marking a multi-file order 'completed' when only 1 of N files has finished printing.
 */
async function syncOrderStatusFromJobsInTx(conn, orderId) {
  // Lock parent print_orders row first to prevent REPEATABLE READ lost-update races on concurrent multi-file completions
  await conn.execute('SELECT id FROM print_orders WHERE id = ? FOR UPDATE', [orderId]).catch(() => {});

  const [rows] = await conn.execute(
    `SELECT q.order_item_id, j.id, j.status
     FROM print_jobs j
     JOIN print_queue q ON q.id = j.queue_id
     WHERE j.order_id = ? AND j.status != 'cancelled'
     ORDER BY j.id DESC`,
    [orderId]
  );

  if (rows.length === 0) {
    return null;
  }

  // Keep only the latest job status per order_item_id
  const latestByItem = new Map();
  for (const row of rows) {
    const key = row.order_item_id || row.id;
    if (!latestByItem.has(key)) {
      latestByItem.set(key, String(row.status));
    }
  }

  const statuses = Array.from(latestByItem.values());
  const allCompleted = statuses.every((s) => s === 'completed');
  const anyActive = statuses.some((s) => ['claimed', 'downloading', 'spooling', 'printing'].includes(s));
  const anyPending = statuses.some((s) => s === 'pending');
  const anyCompleted = statuses.some((s) => s === 'completed');
  const anyUncertain = statuses.some((s) => s === 'uncertain');
  const anyFailed = statuses.some((s) => s === 'failed');

  let orderStatus = 'queued';
  if (allCompleted) {
    orderStatus = 'completed';
  } else if (anyActive || (anyPending && anyCompleted)) {
    orderStatus = 'printing';
  } else if (anyPending) {
    orderStatus = 'queued';
  } else if (anyUncertain) {
    orderStatus = 'uncertain';
  } else if (anyFailed) {
    orderStatus = 'failed';
  }

  await conn.execute(
    `UPDATE print_orders
     SET order_status = ?,
         completed_at = IF(? = 'completed', COALESCE(completed_at, NOW()), completed_at)
     WHERE id = ?`,
    [orderStatus, orderStatus, orderId]
  );

  return orderStatus;
}

function notifyAgentsJobAvailable(job) {
  queueEvents.emit('job:available', job);
}

module.exports = {
  queueEvents,
  enqueuePrintJobInTx,
  syncOrderStatusFromJobsInTx,
  notifyAgentsJobAvailable,
};
