require('dotenv').config({ path: require('path').resolve(__dirname, '../../.env') });
const bcrypt = require('bcryptjs');
const mysql = require('mysql2/promise');

async function seedAdminUser() {
  const dbName = process.env.DB_NAME || 'speed_print';
  const dbHost = process.env.DB_HOST || '127.0.0.1';
  const useSsl =
    process.env.DB_SSL === 'true' ||
    (process.env.DB_SSL !== 'false' && !['127.0.0.1', 'localhost'].includes(dbHost));
  const email = (process.env.SEED_ADMIN_EMAIL || 'admin@speedprint.local').trim().toLowerCase();
  const password = process.env.SEED_ADMIN_PASSWORD || 'ChangeMe!Admin123';
  const rounds = Number(process.env.BCRYPT_ROUNDS || 12);

  const connConfig = {
    host: dbHost,
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: dbName,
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
    const [existing] = await connection.query('SELECT id, email FROM users WHERE email = ? LIMIT 1', [email]);
    if (existing.length > 0) {
      console.log(`[seed] Admin user already exists: ${email}`);
      return;
    }

    const passwordHash = await bcrypt.hash(password, rounds);
    await connection.query(
      `INSERT INTO users (full_name, email, password_hash, role, is_active)
       VALUES (?, ?, ?, 'super_admin', 1)`,
      ['RMSoftSpeed Administrator', email, passwordHash]
    );
    console.log(`[seed] Created initial super_admin user: ${email}`);
    console.log('[seed] IMPORTANT: Change SEED_ADMIN_PASSWORD immediately in production!');
  } finally {
    await connection.end();
  }
}

if (require.main === module) {
  seedAdminUser().catch((err) => {
    console.error('[seed] Failed:', err.message);
    process.exit(1);
  });
}

module.exports = { seedAdminUser };

