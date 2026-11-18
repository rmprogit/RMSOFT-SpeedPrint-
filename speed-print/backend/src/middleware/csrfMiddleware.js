const { generateToken, timingSafeEqualHex } = require('../utils/crypto');
const env = require('../config/env');

const CSRF_COOKIE = 'sp_csrf';
const KIOSK_COOKIE = 'sp_kiosk_session';
const ADMIN_COOKIE = 'sp_admin_token';

function isHttpsRequest(req) {
  if (env.httpsEnabled || env.isVercel) return true;
  if (!req) return false;
  if (req.secure) return true;
  if (env.trustProxy) {
    const proto = req.headers?.['x-forwarded-proto'];
    return typeof proto === 'string' && proto.split(',')[0].trim() === 'https';
  }
  return false;
}

function getCookieValue(req, name) {
  return req.signedCookies?.[name] || req.cookies?.[name] || null;
}

function getSignedCookieValue(req, name) {
  return req.signedCookies?.[name] || null;
}

function ensureCsrfCookie(req, res) {
  let csrfToken = req.cookies?.[CSRF_COOKIE];
  if (!csrfToken || !/^[a-f0-9]{32,128}$/i.test(csrfToken)) {
    csrfToken = generateToken(24);
  }
  res.cookie(CSRF_COOKIE, csrfToken, {
    sameSite: 'lax',
    secure: isHttpsRequest(req),
    path: '/',
    httpOnly: false,
    maxAge: 24 * 60 * 60 * 1000,
  });
  return csrfToken;
}

function setAdminAuthCookies(req, res, jwtToken) {
  const csrfToken = generateToken(24);
  const cookieOpts = {
    sameSite: 'lax',
    secure: isHttpsRequest(req),
    path: '/',
  };
  res.cookie(ADMIN_COOKIE, jwtToken, {
    ...cookieOpts,
    httpOnly: true,
    maxAge: 8 * 60 * 60 * 1000,
  });
  res.cookie(CSRF_COOKIE, csrfToken, {
    ...cookieOpts,
    httpOnly: false,
    maxAge: 24 * 60 * 60 * 1000,
  });
  return { csrfToken };
}

function clearAdminAuthCookies(req, res) {
  const cookieOpts = {
    sameSite: 'lax',
    secure: isHttpsRequest(req),
    path: '/',
  };
  res.clearCookie(ADMIN_COOKIE, { ...cookieOpts, httpOnly: true });
}

function ensureKioskSessionCookies(req, res) {
  let kioskSessionId = getSignedCookieValue(req, KIOSK_COOKIE);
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
    signed: true,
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
  res.cookie(KIOSK_COOKIE, kioskSessionId, {
    ...cookieOpts,
    httpOnly: true,
    signed: true,
    maxAge: 24 * 60 * 60 * 1000,
  });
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
  const hasKioskCookie = Boolean(req.signedCookies?.[KIOSK_COOKIE] || req.cookies?.[KIOSK_COOKIE]);
  const hasAdminCookie = Boolean(req.cookies?.[ADMIN_COOKIE]);
  // Only skip CSRF for Bearer-authenticated API/admin clients when NOT relying on an admin/kiosk cookie
  const isVerifiedBearerRoute =
    req.baseUrl?.startsWith('/api/admin') || req.baseUrl?.startsWith('/api/auth');
  if (isVerifiedBearerRoute && req.headers.authorization?.startsWith('Bearer ') && !hasAdminCookie) {
    return next();
  }
  const hasCookieSession = hasKioskCookie || hasAdminCookie;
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
  ADMIN_COOKIE,
  getCookieValue,
  getSignedCookieValue,
  ensureCsrfCookie,
  setAdminAuthCookies,
  clearAdminAuthCookies,
  ensureKioskSessionCookies,
  resetKioskSessionCookies,
  requireCsrfIfCookieAuth,
};

