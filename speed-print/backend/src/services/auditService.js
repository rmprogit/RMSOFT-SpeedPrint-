const db = require('../config/database');
const logger = require('../config/logger');

async function logAdminActivity({
  userId = null,
  action,
  entityType = null,
  entityId = null,
  ipAddress = null,
  userAgent = null,
  status = 'success',
  details = null,
  conn = null,
}) {
  const executor = conn || db.getPool();
  try {
    await executor.execute(
      `INSERT INTO admin_activity_logs
        (user_id, action, entity_type, entity_id, ip_address, user_agent, status, details_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        userId,
        action,
        entityType,
        entityId !== null && entityId !== undefined ? String(entityId).slice(0, 64) : null,
        ipAddress,
        userAgent ? String(userAgent).slice(0, 255) : null,
        status,
        details ? JSON.stringify(details) : null,
      ]
    );
  } catch (err) {
    logger.error('Failed to persist admin_activity_logs entry', { action, error: err.message });
  }
}

async function logPrintEvent({
  printJobId = null,
  orderId = null,
  printerId = null,
  agentId = null,
  eventType,
  level = 'info',
  message,
  details = null,
  conn = null,
}) {
  const executor = conn || db.getPool();
  try {
    await executor.execute(
      `INSERT INTO print_logs
        (print_job_id, order_id, printer_id, agent_id, event_type, level, message, details_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        printJobId,
        orderId,
        printerId,
        agentId,
        eventType,
        level,
        String(message).slice(0, 500),
        details ? JSON.stringify(details) : null,
      ]
    );
  } catch (err) {
    logger.error('Failed to persist print_logs entry', { eventType, error: err.message });
  }
}

module.exports = {
  logAdminActivity,
  logPrintEvent,
};

