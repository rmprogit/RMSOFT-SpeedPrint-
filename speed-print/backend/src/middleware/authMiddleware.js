const db = require('../config/database');
const authService = require('../services/authService');
const { logAdminActivity } = require('../services/auditService');

async function requireAdminAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    let token = null;
    if (authHeader.startsWith('Bearer ')) {
      token = authHeader.slice(7).trim();
    } else if (req.cookies && req.cookies.sp_admin_token) {
      token = req.cookies.sp_admin_token;
    }

    if (!token) {
      return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Authentication token required' });
    }

    let decoded;
    try {
      decoded = authService.verifyJwtToken(token);
    } catch {
      return res.status(401).json({ error: 'INVALID_TOKEN', message: 'Invalid or expired authentication token' });
    }

    const rows = await db.query(
      'SELECT id, full_name, email, role, is_active, token_version FROM users WHERE id = ? LIMIT 1',
      [Number(decoded.sub)]
    );

    if (rows.length === 0 || !rows[0].is_active) {
      return res.status(401).json({ error: 'UNAUTHORIZED', message: 'User account inactive or missing' });
    }

    const dbTokenVersion = Number(rows[0].token_version || 0);
    if (decoded.tv === undefined || Number(decoded.tv) !== dbTokenVersion) {
      return res.status(401).json({ error: 'TOKEN_REVOKED', message: 'Session has been revoked; please log in again' });
    }

    req.user = {
      id: rows[0].id,
      fullName: rows[0].full_name,
      email: rows[0].email,
      role: rows[0].role,
    };
    return next();
  } catch (err) {
    return next(err);
  }
}

function requirePermission(permission) {
  return async (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Authentication required' });
    }
    if (!authService.hasPermission(req.user.role, permission)) {
      await logAdminActivity({
        userId: req.user.id,
        action: 'PERMISSION_DENIED',
        entityType: 'route',
        entityId: `${req.method} ${req.originalUrl}`,
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
        status: 'denied',
        details: { requiredPermission: permission, role: req.user.role },
      });
      return res.status(403).json({
        error: 'FORBIDDEN',
        message: `Role "${req.user.role}" does not have permission "${permission}"`,
      });
    }
    return next();
  };
}

module.exports = {
  requireAdminAuth,
  requirePermission,
};

