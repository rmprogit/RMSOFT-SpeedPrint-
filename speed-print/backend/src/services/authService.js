const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('../config/database');
const env = require('../config/env');
const { logAdminActivity } = require('./auditService');

const ROLE_PERMISSIONS = {
  super_admin: new Set([
    'dashboard:read',
    'orders:read',
    'orders:reprint',
    'orders:recover',
    'printers:read',
    'printers:write',
    'printers:test',
    'agents:read',
    'agents:write',
    'pricing:read',
    'pricing:write',
    'barcodes:read',
    'barcodes:write',
    'payments:read',
    'payments:approve',
    'payments:refund',
    'reports:read',
    'reports:export',
    'audit:read',
    'audit:clear',
    'settings:write',
    'users:read',
    'users:write',
  ]),
  admin: new Set([
    'dashboard:read',
    'orders:read',
    'orders:reprint',
    'orders:recover',
    'printers:read',
    'printers:write',
    'printers:test',
    'agents:read',
    'agents:write',
    'pricing:read',
    'pricing:write',
    'barcodes:read',
    'barcodes:write',
    'payments:read',
    'payments:approve',
    'payments:refund',
    'reports:read',
    'reports:export',
    'audit:read',
    'audit:clear',
    'settings:write',
  ]),
  operator: new Set([
    'dashboard:read',
    'orders:read',
    'orders:reprint',
    'orders:recover',
    'printers:read',
    'printers:test',
    'agents:read',
    'pricing:read',
    'barcodes:read',
    'payments:read',
    'reports:read',
    'reports:export',
  ]),
  auditor: new Set([
    'dashboard:read',
    'orders:read',
    'printers:read',
    'pricing:read',
    'barcodes:read',
    'payments:read',
    'reports:read',
    'reports:export',
    'audit:read',
  ]),
};

function hasPermission(role, permission) {
  const set = ROLE_PERMISSIONS[role];
  return Boolean(set && set.has(permission));
}

async function loginUser({ email, password, ipAddress, userAgent }) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  const rows = await db.query('SELECT * FROM users WHERE email = ? LIMIT 1', [normalizedEmail]);
  if (rows.length === 0) {
    await logAdminActivity({
      action: 'AUTH_LOGIN',
      entityType: 'user',
      entityId: normalizedEmail,
      ipAddress,
      userAgent,
      status: 'failure',
      details: { reason: 'user_not_found' },
    });
    const err = new Error('Invalid email or password');
    err.statusCode = 401;
    err.code = 'INVALID_CREDENTIALS';
    throw err;
  }

  const user = rows[0];
  if (!user.is_active) {
    await logAdminActivity({
      userId: user.id,
      action: 'AUTH_LOGIN',
      entityType: 'user',
      entityId: user.id,
      ipAddress,
      userAgent,
      status: 'denied',
      details: { reason: 'account_disabled' },
    });
    const err = new Error('Account is disabled');
    err.statusCode = 403;
    err.code = 'ACCOUNT_DISABLED';
    throw err;
  }

  if (user.locked_until && new Date(user.locked_until) > new Date()) {
    await logAdminActivity({
      userId: user.id,
      action: 'AUTH_LOGIN',
      entityType: 'user',
      entityId: user.id,
      ipAddress,
      userAgent,
      status: 'denied',
      details: { reason: 'account_locked' },
    });
    const err = new Error('Account temporarily locked due to repeated failed logins. Try again later.');
    err.statusCode = 423;
    err.code = 'ACCOUNT_LOCKED';
    throw err;
  }

  const valid = await bcrypt.compare(String(password || ''), user.password_hash);
  if (!valid) {
    const attempts = Number(user.failed_login_attempts || 0) + 1;
    const shouldLock = attempts >= 5;
    await db.query(
      `UPDATE users
       SET failed_login_attempts = ?,
           locked_until = ${shouldLock ? 'DATE_ADD(NOW(), INTERVAL 15 MINUTE)' : 'NULL'}
       WHERE id = ?`,
      [attempts, user.id]
    );
    await logAdminActivity({
      userId: user.id,
      action: 'AUTH_LOGIN',
      entityType: 'user',
      entityId: user.id,
      ipAddress,
      userAgent,
      status: 'failure',
      details: { reason: 'bad_password', attempts },
    });
    const err = new Error('Invalid email or password');
    err.statusCode = 401;
    err.code = 'INVALID_CREDENTIALS';
    throw err;
  }

  await db.query(
    `UPDATE users
     SET failed_login_attempts = 0, locked_until = NULL, last_login_at = NOW(), last_login_ip = ?
     WHERE id = ?`,
    [ipAddress || null, user.id]
  );

  const token = jwt.sign(
    {
      sub: String(user.id),
      email: user.email,
      role: user.role,
      name: user.full_name,
    },
    env.auth.jwtAccessSecret,
    { expiresIn: env.auth.jwtExpiresIn }
  );

  await logAdminActivity({
    userId: user.id,
    action: 'AUTH_LOGIN',
    entityType: 'user',
    entityId: user.id,
    ipAddress,
    userAgent,
    status: 'success',
    details: { role: user.role },
  });

  return {
    token,
    user: {
      id: user.id,
      fullName: user.full_name,
      email: user.email,
      role: user.role,
      permissions: Array.from(ROLE_PERMISSIONS[user.role] || []),
    },
  };
}

function verifyJwtToken(token) {
  return jwt.verify(token, env.auth.jwtAccessSecret);
}

async function changeOwnPassword({ userId, currentPassword, newPassword, ipAddress, userAgent }) {
  const rows = await db.query('SELECT * FROM users WHERE id = ? LIMIT 1', [userId]);
  if (rows.length === 0) {
    const err = new Error('User not found');
    err.statusCode = 404;
    throw err;
  }
  const user = rows[0];
  const ok = await bcrypt.compare(String(currentPassword || ''), user.password_hash);
  if (!ok) {
    const err = new Error('Current password is incorrect');
    err.statusCode = 400;
    err.code = 'INVALID_CURRENT_PASSWORD';
    throw err;
  }
  const newHash = await bcrypt.hash(String(newPassword), env.auth.bcryptRounds);
  await db.query('UPDATE users SET password_hash = ? WHERE id = ?', [newHash, userId]);
  await logAdminActivity({
    userId,
    action: 'AUTH_PASSWORD_CHANGED',
    entityType: 'user',
    entityId: userId,
    ipAddress,
    userAgent,
  });
  return { ok: true };
}

module.exports = {
  ROLE_PERMISSIONS,
  hasPermission,
  loginUser,
  verifyJwtToken,
  changeOwnPassword,
};
