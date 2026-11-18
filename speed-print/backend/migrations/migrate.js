require('dotenv').config({ path: require('path').resolve(__dirname, '../../.env') });
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

async function runMigrations() {
  const dbName = process.env.DB_NAME || 'speed_print';
  const dbHost = process.env.DB_HOST || '127.0.0.1';
  const useSsl =
    process.env.DB_SSL === 'true' ||
    (process.env.DB_SSL !== 'false' && !['127.0.0.1', 'localhost'].includes(dbHost));

  const connConfig = {
    host: dbHost,
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    multipleStatements: true,
    timezone: 'Z',
  };
  if (useSsl) {
    connConfig.ssl = {
      rejectUnauthorized:
        process.env.DB_SSL_REJECT_UNAUTHORIZED === 'true' ||
        (process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'false' && Boolean(process.env.DB_SSL_CA)),
      ...(process.env.DB_SSL_CA ? { ca: process.env.DB_SSL_CA.replace(/\\n/g, '\n') } : {}),
    };
  }
  const connection = await mysql.createConnection(connConfig);

  try {
    await connection.query(
      `CREATE DATABASE IF NOT EXISTS \`${dbName.replace(/`/g, '')}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
    );
    await connection.changeUser({ database: dbName });

    await connection.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        filename VARCHAR(191) NOT NULL,
        applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY uk_migration_filename (filename)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    const [appliedRows] = await connection.query('SELECT filename FROM schema_migrations');
    const appliedSet = new Set(appliedRows.map((r) => r.filename));

    const migrationFiles = fs
      .readdirSync(__dirname)
      .filter((f) => /^\d+.*\.sql$/i.test(f))
      .sort();

    for (const file of migrationFiles) {
      if (appliedSet.has(file)) {
        console.log(`[migrate] Skipping already applied: ${file}`);
        continue;
      }
      const sql = fs.readFileSync(path.join(__dirname, file), 'utf8');
      console.log(`[migrate] Applying: ${file}`);
      await connection.beginTransaction();
      try {
        await connection.query(sql);
        await connection.query('INSERT INTO schema_migrations (filename) VALUES (?)', [file]);
        await connection.commit();
        console.log(`[migrate] Applied: ${file}`);
      } catch (err) {
        await connection.rollback();
        throw err;
      }
    }
    console.log('[migrate] All migrations complete.');
  } finally {
    await connection.end();
  }
}

if (require.main === module) {
  runMigrations().catch((err) => {
    console.error('[migrate] Failed:', err.message);
    process.exit(1);
  });
}

module.exports = { runMigrations };

