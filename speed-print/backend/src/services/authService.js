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

// Pre-computed dummy bcrypt hash for constant-time comparison when an email does not exist
const DUMMY_BCRYPT_HASH = '$2a$12$C6UzMDM.H6dfI/f/IKcEeO2M1a4P5zJ/7T2Q7L3e7dK6J/1Q9v8.K';

async function loginUser({ email, password, ipAddress, userAgent }) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  const rows = await db.query('SELECT * FROM users WHERE email = ? LIMIT 1', [normalizedEmail]);
  if (rows.length === 0) {
    // Perform dummy bcrypt compare to prevent timing-based email enumeration
    await bcrypt.compare(String(password || ''), DUMMY_BCRYPT_HASH).catch(() => {});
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
    await bcrypt.compare(String(password || ''), user.password_hash).catch(() => {});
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
    // Return uniform 401 to avoid disclosing account existence/status to unauthenticated callers
    const err = new Error('Invalid email or password');
    err.statusCode = 401;
    err.code = 'INVALID_CREDENTIALS';
    throw err;
  }

  if (user.locked_until && new Date(user.locked_until) > new Date()) {
    await bcrypt.compare(String(password || ''), DUMMY_BCRYPT_HASH).catch(() => {});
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
    const err = new Error('Invalid email or password');
    err.statusCode = 401;
    err.code = 'INVALID_CREDENTIALS';
    throw err;
  }

  const valid = await bcrypt.compare(String(password || ''), user.password_hash);
  if (!valid) {
    // Atomic increment with MySQL left-to-right SET evaluation:
    // reset counter to 1 if a previous lockout already expired, and lock on the 5th failed attempt.
    await db.query(
      `UPDATE users
       SET failed_login_attempts = IF(locked_until IS NOT NULL AND locked_until <= NOW(), 1, failed_login_attempts + 1),
           locked_until = IF(failed_login_attempts >= 5, DATE_ADD(NOW(), INTERVAL 15 MINUTE), NULL)
       WHERE id = ?`,
      [user.id]
    );
    await logAdminActivity({
      userId: user.id,
      action: 'AUTH_LOGIN',
      entityType: 'user',
      entityId: user.id,
      ipAddress,
      userAgent,
      status: 'failure',
      details: { reason: 'bad_password' },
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

  const token = signAdminJwt(user);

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

function signAdminJwt(user) {
  return jwt.sign(
    {
      sub: String(user.id),
      email: user.email,
      role: user.role,
      name: user.full_name,
      tv: Number(user.token_version || 0),
    },
    env.auth.jwtAccessSecret,
    { algorithm: 'HS256', expiresIn: env.auth.jwtExpiresIn }
  );
}

function verifyJwtToken(token) {
  return jwt.verify(token, env.auth.jwtAccessSecret, { algorithms: ['HS256'] });
}

async function revokeUserTokens(userId) {
  await db.query('UPDATE users SET token_version = COALESCE(token_version, 0) + 1 WHERE id = ?', [userId]).catch(() => {});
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
  const nextVersion = Number(user.token_version || 0) + 1;
  await db.query('UPDATE users SET password_hash = ?, token_version = ? WHERE id = ?', [
    newHash,
    nextVersion,
    userId,
  ]);
  const freshToken = signAdminJwt({ ...user, token_version: nextVersion });
  await logAdminActivity({
    userId,
    action: 'AUTH_PASSWORD_CHANGED',
    entityType: 'user',
    entityId: userId,
    ipAddress,
    userAgent,
  });
  return { ok: true, token: freshToken };
}

module.exports = {
  ROLE_PERMISSIONS,
  hasPermission,
  loginUser,
  signAdminJwt,
  verifyJwtToken,
  revokeUserTokens,
  changeOwnPassword,
};
