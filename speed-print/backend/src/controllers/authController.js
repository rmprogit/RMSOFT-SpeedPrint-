const { z } = require('zod');
const authService = require('../services/authService');
const { logAdminActivity } = require('../services/auditService');
const {
  setAdminAuthCookies,
  clearAdminAuthCookies,
  ensureCsrfCookie,
} = require('../middleware/csrfMiddleware');

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const changePassSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(8).max(128),
});

async function login(req, res, next) {
  try {
    const { email, password } = loginSchema.parse(req.body);
    const result = await authService.loginUser({
      email,
      password,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    const { csrfToken } = setAdminAuthCookies(req, res, result.token);
    return res.json({ ...result, csrfToken });
  } catch (err) {
    return next(err);
  }
}

async function me(req, res) {
  const csrfToken = ensureCsrfCookie(req, res);
  return res.json({
    csrfToken,
    user: {
      ...req.user,
      permissions: Array.from(authService.ROLE_PERMISSIONS[req.user.role] || []),
    },
  });
}

async function logout(req, res) {
  clearAdminAuthCookies(req, res);
  if (req.user) {
    await authService.revokeUserTokens(req.user.id);
    await logAdminActivity({
      userId: req.user.id,
      action: 'AUTH_LOGOUT',
      entityType: 'user',
      entityId: req.user.id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
  }
  return res.json({ ok: true });
}

async function changePassword(req, res, next) {
  try {
    const { currentPassword, newPassword } = changePassSchema.parse(req.body);
    const result = await authService.changeOwnPassword({
      userId: req.user.id,
      currentPassword,
      newPassword,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    const { csrfToken } = setAdminAuthCookies(req, res, result.token);
    return res.json({ ok: true, token: result.token, csrfToken });
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  login,
  me,
  logout,
  changePassword,
};
