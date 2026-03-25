// backend/routes/auth.js

const express  = require('express');
const bcrypt   = require('bcrypt');
const jwt      = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
const { v4: uuidv4 } = require('uuid');
const crypto   = require('crypto');

const { getDb }             = require('../db/database');
const { requireStudentAuth } = require('../middleware/authMiddleware');

const router = express.Router();

const JWT_SECRET        = process.env.JWT_SECRET;
const BCRYPT_ROUNDS     = 12;   // ≥ 10 as required
const TOKEN_EXPIRY      = '2h';

// ── Rate limiters ─────────────────────────────────────────────────────────────

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,   // 15-minute window
  max: 10,                     // 10 attempts per IP
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many login attempts. Try again in 15 minutes.' },
});

const registerLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many registration attempts. Try again later.' },
});

// ── Input validators ──────────────────────────────────────────────────────────

function isValidEmail(v) {
  return typeof v === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim());
}
function isValidPassword(v) {
  return typeof v === 'string' && v.length >= 8;
}
function isValidName(v) {
  return typeof v === 'string' && v.trim().length >= 2 && v.trim().length <= 100;
}

// ── POST /api/student-register ────────────────────────────────────────────────
/**
 * Register a new student account.
 * Body: { name, email, password }
 * Returns 201: { message, student_id }
 */
router.post('/student-register', registerLimiter, async (req, res) => {
  try {
    const { name, email, password } = req.body || {};

    // Validate
    const errors = [];
    if (!isValidName(name))     errors.push('name must be 2–100 characters');
    if (!isValidEmail(email))   errors.push('a valid email is required');
    if (!isValidPassword(password)) errors.push('password must be at least 8 characters');
    if (errors.length) return res.status(400).json({ error: 'Validation failed', details: errors });

    const cleanEmail = email.trim().toLowerCase();
    const cleanName  = name.trim();
    const db = getDb();

    // Duplicate check — prepared statement prevents SQL injection
    const existing = db.prepare('SELECT id FROM students WHERE email = ?').get(cleanEmail);
    if (existing) {
      return res.status(409).json({ error: 'An account with this email already exists' });
    }

    // Hash password with bcrypt (12 rounds)
    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);

    // Create student — generates a fresh qr_seed so QR functionality still works
    const studentId = uuidv4();
    const qrSeed    = crypto.randomBytes(32).toString('hex');

    db.prepare(`
      INSERT INTO students (id, name, email, password_hash, qr_seed, created_at)
      VALUES (?, ?, ?, ?, ?, datetime('now'))
    `).run(studentId, cleanName, cleanEmail, passwordHash, qrSeed);

    console.log(`[AUTH] Registered: ${cleanEmail} (${studentId})`);

    return res.status(201).json({ message: 'Account created successfully', student_id: studentId });
  } catch (err) {
    console.error('[AUTH] register error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// ── POST /api/student-login ───────────────────────────────────────────────────
/**
 * Authenticate a student, update last_login, return a JWT.
 * Body: { email, password }
 * Returns 200: { token, student: { id, name, email } }
 */
router.post('/student-login', loginLimiter, async (req, res) => {
  try {
    const { email, password } = req.body || {};

    if (!isValidEmail(email) || typeof password !== 'string') {
      return res.status(400).json({ error: 'Invalid email or password format' });
    }

    const cleanEmail = email.trim().toLowerCase();
    const db = getDb();

    const student = db.prepare(
      'SELECT id, name, email, password_hash FROM students WHERE email = ?'
    ).get(cleanEmail);

    // Constant-time path to prevent timing oracle even on miss
    const hashToCompare = student?.password_hash
      || '$2b$12$invalidhashfortimingprotectionXXXXXXXXXXXXXXXXXXXXXX';

    const match = await bcrypt.compare(password, hashToCompare);

    if (!student || !student.password_hash || !match) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    // Update last_login
    db.prepare(`UPDATE students SET last_login = datetime('now') WHERE id = ?`).run(student.id);

    // Sign JWT
    const token = jwt.sign({ student_id: student.id }, JWT_SECRET, { expiresIn: TOKEN_EXPIRY });

    console.log(`[AUTH] Login: ${cleanEmail} (${student.id})`);

    return res.json({
      token,
      student: { id: student.id, name: student.name, email: student.email },
    });
  } catch (err) {
    console.error('[AUTH] login error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// ── GET /api/student-profile ──────────────────────────────────────────────────
/**
 * Fetch the authenticated student's profile + attendance summary.
 * Requires: Authorization: Bearer <token>
 * Returns 200: { student, attendance: { summary, recent_logs } }
 */
router.get('/student-profile', requireStudentAuth, (req, res) => {
  try {
    const db = getDb();
    const { studentId } = req;

    const student = db.prepare(
      'SELECT id, name, email, last_login, created_at FROM students WHERE id = ?'
    ).get(studentId);

    if (!student) return res.status(404).json({ error: 'Student not found' });

    const logs = db.prepare(`
      SELECT id, timestamp, status, ip_address
      FROM attendance_logs
      WHERE student_id = ?
      ORDER BY timestamp DESC
      LIMIT 50
    `).all(studentId);

    const summary = db.prepare(`
      SELECT
        COUNT(*) as total,
        SUM(CASE WHEN status = 'present' THEN 1 ELSE 0 END) as present,
        SUM(CASE WHEN status = 'late'    THEN 1 ELSE 0 END) as late
      FROM attendance_logs WHERE student_id = ?
    `).get(studentId);

    return res.json({
      student: {
        id:         student.id,
        name:       student.name,
        email:      student.email,
        last_login: student.last_login,
        created_at: student.created_at,
      },
      attendance: {
        summary: {
          total:   Number(summary?.total   || 0),
          present: Number(summary?.present || 0),
          late:    Number(summary?.late    || 0),
        },
        recent_logs: logs,
      },
    });
  } catch (err) {
    console.error('[AUTH] profile error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;