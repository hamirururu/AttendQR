// utils/qr.js
// Handles creation and validation of time-limited, signed QR payloads

const crypto = require('crypto');

// Master secret for HMAC signing (in production: load from env variable)
const MASTER_SECRET = process.env.QR_SECRET || 'change-this-in-production-secret-key-32b';

// QR code validity window in milliseconds (15 seconds)
const QR_VALIDITY_MS = 15_000;

/**
 * Build the HMAC-signed payload embedded in each QR code.
 *
 * Payload structure (JSON → base64url):
 *   { sid, ts, nonce }
 *
 * Signature: HMAC-SHA256(payload, studentSeed XOR masterSecret)
 * Using a per-student seed means compromising one student's QR
 * doesn't expose all students.
 *
 * @param {string} studentId  - student UUID
 * @param {string} studentSeed - per-student secret seed
 * @returns {{ token: string, nonce: string, expiresAt: number }}
 */
function generateQRToken(studentId, studentSeed) {
  const nonce = crypto.randomBytes(16).toString('hex'); // 32-char unique nonce
  const ts = Date.now();

  const payload = Buffer.from(JSON.stringify({ sid: studentId, ts, nonce }))
    .toString('base64url');

  const signingKey = deriveSigningKey(studentSeed);
  const sig = hmacSign(payload, signingKey);

  return {
    token: `${payload}.${sig}`,
    nonce,
    expiresAt: ts + QR_VALIDITY_MS,
  };
}

/**
 * Validate an incoming QR token.
 * Returns { valid: true, studentId, nonce } or { valid: false, reason }
 *
 * @param {string} token        - "payload.sig" string from QR scan
 * @param {string} studentSeed  - seed looked up from DB for the student
 */
function verifyQRToken(token, studentSeed) {
  try {
    const [payload, sig] = token.split('.');
    if (!payload || !sig) return { valid: false, reason: 'Malformed token' };

    // 1. Re-derive signing key and verify signature first (constant-time compare)
    const signingKey = deriveSigningKey(studentSeed);
    const expectedSig = hmacSign(payload, signingKey);
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expectedSig))) {
      return { valid: false, reason: 'Invalid signature' };
    }

    // 2. Decode and parse payload
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    const { sid, ts, nonce } = data;

    // 3. Timestamp check — reject if expired
    const age = Date.now() - ts;
    if (age > QR_VALIDITY_MS) {
      return { valid: false, reason: `QR expired (age: ${(age / 1000).toFixed(1)}s)` };
    }
    if (age < 0) {
      return { valid: false, reason: 'QR timestamp is in the future (clock skew?)' };
    }

    return { valid: true, studentId: sid, nonce, ts };
  } catch (err) {
    return { valid: false, reason: 'Token parse error: ' + err.message };
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function deriveSigningKey(studentSeed) {
  // Mix student seed with master secret using HKDF-like derivation
  return crypto.createHmac('sha256', MASTER_SECRET)
    .update(studentSeed)
    .digest();
}

function hmacSign(data, key) {
  return crypto.createHmac('sha256', key).update(data).digest('base64url');
}

module.exports = { generateQRToken, verifyQRToken, QR_VALIDITY_MS };
