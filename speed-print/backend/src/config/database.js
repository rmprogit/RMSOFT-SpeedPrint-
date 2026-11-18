const mysql = require('mysql2/promise');
const env = require('./env');
const logger = require('./logger');

let pool = null;

function getPool() {
  if (!pool) {
    const poolConfig = {
      host: env.db.host,
      port: env.db.port,
      user: env.db.user,
      password: env.db.password,
      database: env.db.database,
      waitForConnections: true,
      connectionLimit: env.db.connectionLimit,
      maxIdle: env.isVercel ? 5 : 10,
      idleTimeout: 60000,
      enableKeepAlive: true,
      keepAliveInitialDelay: 0,
      queueLimit: 0,
      decimalNumbers: false, // Keep DECIMAL as exact strings to prevent float precision loss
      timezone: 'Z',
    };
    if (env.db.ssl) {
      poolConfig.ssl = {
        rejectUnauthorized: env.db.sslRejectUnauthorized,
        ...(env.db.sslCa ? { ca: env.db.sslCa } : {}),
      };
    }
    pool = mysql.createPool(poolConfig);
  }
  return pool;
}

function setPool(customPool) {
  pool = customPool;
}

async function query(sql, params = []) {
  const [rows] = await getPool().execute(sql, params);
  return rows;
}

async function withTransaction(fn, maxRetries = 2) {
  let attempt = 0;
  while (true) {
    const conn = await getPool().getConnection();
    try {
      await conn.beginTransaction();
      const result = await fn(conn);
      await conn.commit();
      conn.release();
      return result;
    } catch (err) {
      let rollbackOk = false;
      try {
        await conn.rollback();
        rollbackOk = true;
      } catch (rbErr) {
        logger.error('Transaction rollback failed', { error: rbErr.message });
      }
      if (rollbackOk) {
        conn.release();
      } else if (typeof conn.destroy === 'function') {
        conn.destroy();
      } else {
        conn.release();
      }
      if (err && err.code === 'ER_LOCK_DEADLOCK' && attempt < maxRetries) {
        attempt += 1;
        continue;
      }
      throw err;
    }
  }
}

async function healthCheck() {
  const [rows] = await getPool().query('SELECT 1 AS ok');
  return rows[0]?.ok === 1;
}

async function closePool() {
  if (pool) {
    await pool.end();
    pool = null;
  }
}

module.exports = {
  getPool,
  setPool,
  query,
  withTransaction,
  healthCheck,
  closePool,
};

