// backend/middleware/authMiddleware.js

const jwt = require('jsonwebtoken');

const JWT_SECRET = process.env.JWT_SECRET;

if (!JWT_SECRET) {
  console.error('[AUTH] FATAL: JWT_SECRET is not set in .env — please set it and restart.');
  process.exit(1);
}

/**
 * requireStudentAuth
 *
 * Protects routes that only logged-in students may access.
 * Extracts JWT from:  Authorization: Bearer <token>
 * On success:  sets req.studentId and calls next()
 * On failure:  returns 401 with a clear error message
 */
function requireStudentAuth(req, res, next) {
  const header = req.headers['authorization'];

  if (!header) {
    return res.status(401).json({
      error: 'Missing Authorization header',
      hint:  'Include: Authorization: Bearer <token>',
    });
  }

  const parts = header.split(' ');
  if (parts.length !== 2 || parts[0].toLowerCase() !== 'bearer') {
    return res.status(401).json({
      error: 'Malformed Authorization header',
      hint:  'Expected format: Authorization: Bearer <token>',
    });
  }

  try {
    const payload = jwt.verify(parts[1], JWT_SECRET);
    if (!payload.student_id) {
      return res.status(401).json({ error: 'Token payload missing student_id' });
    }
    req.studentId = payload.student_id;
    next();
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      return res.status(401).json({ error: 'Token expired', expiredAt: err.expiredAt });
    }
    return res.status(401).json({ error: 'Invalid token' });
  }
}

/**
 * optionalStudentAuth
 *
 * Non-blocking version used on the QR scan endpoint.
 * Sets req.studentId if a valid JWT is present, otherwise null.
 * The route handler is always called — backward-compatible with unauthenticated scans.
 */
function optionalStudentAuth(req, res, next) {
  const header = req.headers['authorization'];
  req.studentId = null;

  if (!header) return next();

  const parts = header.split(' ');
  if (parts.length !== 2 || parts[0].toLowerCase() !== 'bearer') return next();

  try {
    const payload = jwt.verify(parts[1], JWT_SECRET);
    req.studentId = payload.student_id || null;
  } catch (_) {
    // Expired or invalid — treat as unauthenticated (backward compat)
  }

  next();
}

module.exports = { requireStudentAuth, optionalStudentAuth };