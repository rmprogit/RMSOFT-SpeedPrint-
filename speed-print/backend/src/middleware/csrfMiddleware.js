const { generateToken, timingSafeEqualHex } = require('../utils/crypto');
const env = require('../config/env');

const CSRF_COOKIE = 'sp_csrf';
const KIOSK_COOKIE = 'sp_kiosk_session';

function isHttpsRequest(req) {
  if (env.httpsEnabled || env.isVercel) return true;
  if (!req) return false;
  if (req.secure) return true;
  const proto = req.headers?.['x-forwarded-proto'];
  return typeof proto === 'string' && proto.split(',')[0].trim() === 'https';
}

function ensureKioskSessionCookies(req, res) {
  let kioskSessionId = req.cookies?.[KIOSK_COOKIE];
  let csrfToken = req.cookies?.[CSRF_COOKIE];
  let rotated = false;

  if (!kioskSessionId || !/^[a-f0-9]{32,128}$/i.test(kioskSessionId)) {
    kioskSessionId = generateToken(24);
    rotated = true;
  }
  if (!csrfToken || !/^[a-f0-9]{32,128}$/i.test(csrfToken)) {
    csrfToken = generateToken(24);
  }

  const cookieOpts = {
    sameSite: 'lax',
    secure: isHttpsRequest(req),
    path: '/',
  };

  res.cookie(KIOSK_COOKIE, kioskSessionId, {
    ...cookieOpts,
    httpOnly: true,
    maxAge: 24 * 60 * 60 * 1000,
  });
  res.cookie(CSRF_COOKIE, csrfToken, {
    ...cookieOpts,
    httpOnly: false,
    maxAge: 24 * 60 * 60 * 1000,
  });

  return { kioskSessionId, csrfToken, rotated };
}

function resetKioskSessionCookies(res, req = null) {
  const kioskSessionId = generateToken(24);
  const csrfToken = generateToken(24);
  const cookieOpts = {
    sameSite: 'lax',
    secure: isHttpsRequest(req),
    path: '/',
  };
  res.cookie(KIOSK_COOKIE, kioskSessionId, { ...cookieOpts, httpOnly: true, maxAge: 24 * 60 * 60 * 1000 });
  res.cookie(CSRF_COOKIE, csrfToken, { ...cookieOpts, httpOnly: false, maxAge: 24 * 60 * 60 * 1000 });
  return { kioskSessionId, csrfToken };
}

/**
 * Enforces double-submit CSRF check whenever a browser cookie session is used on mutating endpoints.
 */
function requireCsrfIfCookieAuth(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    return next();
  }
  // Machine-to-machine or Bearer-JWT API calls are not vulnerable to ambient browser cookie CSRF
  if (req.headers.authorization?.startsWith('Bearer ')) {
    return next();
  }
  const hasCookieSession = Boolean(req.cookies?.[KIOSK_COOKIE] || req.cookies?.sp_admin_token);
  if (!hasCookieSession) {
    // Allow explicit header-based kiosk session API calls without ambient cookies
    return next();
  }
  const cookieToken = req.cookies?.[CSRF_COOKIE];
  const headerToken = req.headers['x-csrf-token'];
  if (!cookieToken || !headerToken || !timingSafeEqualHex(String(cookieToken), String(headerToken))) {
    return res.status(403).json({
      error: 'CSRF_TOKEN_INVALID',
      message: 'Missing or invalid CSRF token',
    });
  }
  return next();
}

module.exports = {
  CSRF_COOKIE,
  KIOSK_COOKIE,
  ensureKioskSessionCookies,
  resetKioskSessionCookies,
  requireCsrfIfCookieAuth,
};

