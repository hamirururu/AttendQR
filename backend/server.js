// server.js
require('dotenv').config();

const express   = require('express');
const cors      = require('cors');
const crypto    = require('crypto');
const { v4: uuidv4 } = require('uuid');
const QRCode    = require('qrcode');
const rateLimit = require('express-rate-limit');
const path      = require('path');

const { getDb, ensureDb }                                  = require('./db/database');
const { generateQRToken, verifyQRToken, QR_VALIDITY_MS }   = require('./utils/qr');

const authRoutes = require('./routes/auth');
const { optionalStudentAuth, requireStudentAuth } = require('./middleware/authMiddleware');

const app  = express();
const PORT = process.env.PORT || 3000;

// ── Middleware ─────────────────────────────────────────────────────────────────

app.use(cors({ origin: '*' }));
app.use(express.json());
app.use(express.static(path.join(__dirname, '../frontend')));

// ── Rate limiters ──────────────────────────────────────────────────────────────

const scanLimiter = rateLimit({
  windowMs: 10_000,
  max: 5,
  message: { error: 'Too many scan attempts. Slow down.' },
  standardHeaders: true,
  legacyHeaders: false,
});

const authLimiter = rateLimit({
  windowMs: 60_000,
  max: 10,
  message: { error: 'Too many login attempts.' },
});

const lastScanByIp = new Map();

// ── Admin Auth Middleware ──────────────────────────────────────────────────────

function requireAdmin(req, res, next) {
  const token = req.headers['x-admin-token'];
  if (!token) return res.status(401).json({ error: 'No token provided' });

  try {
    const [payload, sig] = token.split('.');
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
    const expectedSig = crypto
      .createHmac('sha256', process.env.SESSION_SECRET || 'session-secret-key')
      .update(payload)
      .digest('base64url');

    if (sig !== expectedSig) return res.status(401).json({ error: 'Invalid token' });
    if (Date.now() > data.exp) return res.status(401).json({ error: 'Token expired' });

    req.admin = data;
    next();
  } catch {
    return res.status(401).json({ error: 'Malformed token' });
  }
}

function createSessionToken(adminId, username) {
  const payload = Buffer.from(JSON.stringify({
    id: adminId,
    username,
    exp: Date.now() + 8 * 60 * 60 * 1000,
  })).toString('base64url');
  const sig = crypto
    .createHmac('sha256', process.env.SESSION_SECRET || 'session-secret-key')
    .update(payload)
    .digest('base64url');
  return `${payload}.${sig}`;
}

// ════════════════════════════════════════════════════════════════════════════
// ── API ROUTES (all before the catch-all) ───────────────────────────────────
// ════════════════════════════════════════════════════════════════════════════

// ── Student auth: register / login / profile ──────────────────────────────────
// POST /api/student-register
// POST /api/student-login
// GET  /api/student-profile
app.use('/api', authRoutes);   // ← THIS WAS MISSING

// ── GET /api/student/generate-qr ─────────────────────────────────────────────
app.get('/api/student/generate-qr', requireStudentAuth, async (req, res) => {
  try {
    const db = getDb();
    const student = db.prepare('SELECT * FROM students WHERE id = ?').get(req.studentId);

    if (!student) return res.status(404).json({ error: 'Student not found' });

    const { token, expiresAt } = generateQRToken(student.id, student.qr_seed);

    const qrDataUrl = await QRCode.toDataURL(token, {
      errorCorrectionLevel: 'M',
      width: 300,
      margin: 2,
      color: { dark: '#000000', light: '#ffffff' },
    });

    res.json({
      studentId:   student.id,
      studentName: student.name,
      qrDataUrl,
      expiresAt,
      validForMs:  QR_VALIDITY_MS,
    });
  } catch (err) {
    console.error('QR GENERATION ERROR:', err);
    res.status(500).json({ error: 'Failed to generate QR' });
  }
});

// ── POST /api/login  (admin) ──────────────────────────────────────────────────
app.post('/api/login', authLimiter, (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.status(400).json({ error: 'Missing credentials' });

  const db = getDb();
  const admin = db.prepare('SELECT * FROM admins WHERE username = ?').get(username.trim());
  if (!admin) return res.status(401).json({ error: 'Invalid credentials' });

  const hash = crypto.createHash('sha256').update(password).digest('hex');
  if (!crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(admin.password_hash))) {
    return res.status(401).json({ error: 'Invalid credentials' });
  }

  const token = createSessionToken(admin.id, admin.username);
  res.json({ token, username: admin.username });
});

// ── GET /api/students ─────────────────────────────────────────────────────────
app.get('/api/students', requireAdmin, (req, res) => {
  const db = getDb();
  const students = db.prepare(
    'SELECT id, name, email, registered_device, created_at FROM students ORDER BY name'
  ).all();
  res.json(students);
});

// ── POST /api/students ────────────────────────────────────────────────────────
app.post('/api/students', requireAdmin, (req, res) => {
  const { name, email } = req.body;
  if (!name || name.trim().length < 2) {
    return res.status(400).json({ error: 'Name must be at least 2 characters' });
  }

  const db      = getDb();
  const id      = uuidv4();
  const qr_seed = crypto.randomBytes(32).toString('hex');

  try {
    db.prepare('INSERT INTO students (id, name, email, qr_seed) VALUES (?, ?, ?, ?)')
      .run(id, name.trim(), email?.trim() || null, qr_seed);
    res.status(201).json({ id, name: name.trim(), email: email?.trim() || null });
  } catch (err) {
    if (err.message.includes('UNIQUE')) {
      return res.status(409).json({ error: 'Email already registered' });
    }
    throw err;
  }
});

// ── DELETE /api/students/:id ──────────────────────────────────────────────────
app.delete('/api/students/:id', requireAdmin, (req, res) => {
  const db   = getDb();
  const info = db.prepare('DELETE FROM students WHERE id = ?').run(req.params.id);
  if (info.changes === 0) return res.status(404).json({ error: 'Student not found' });
  res.json({ success: true });
});

// ── POST /api/scan-attendance ─────────────────────────────────────────────────
app.post('/api/scan-attendance', scanLimiter, optionalStudentAuth, (req, res) => {
  const { token, deviceInfo } = req.body;
  const ip = req.ip || req.connection.remoteAddress;

  if (!token || typeof token !== 'string' || token.length > 512) {
    return res.status(400).json({ error: 'Invalid token format' });
  }

  const lastScan = lastScanByIp.get(ip);
  if (lastScan && Date.now() - lastScan < 3000) {
    return res.status(429).json({ error: 'Scanning too fast. Wait a moment.' });
  }
  lastScanByIp.set(ip, Date.now());
  if (lastScanByIp.size > 1000) {
    const cutoff = Date.now() - 60_000;
    for (const [k, v] of lastScanByIp) if (v < cutoff) lastScanByIp.delete(k);
  }

  const db = getDb();

  let studentId;
  try {
    const [payload] = token.split('.');
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    studentId = data.sid;
  } catch {
    return res.status(400).json({ error: 'Cannot decode token payload' });
  }

  const student = db.prepare('SELECT * FROM students WHERE id = ?').get(studentId);
  if (!student) return res.status(404).json({ error: 'Student not found' });

  const result = verifyQRToken(token, student.qr_seed);
  if (!result.valid) return res.status(400).json({ error: result.reason });

  const existingNonce = db.prepare('SELECT nonce FROM used_nonces WHERE nonce = ?').get(result.nonce);
  if (existingNonce) {
    return res.status(409).json({ error: 'QR code already used (replay attack prevented)' });
  }

  if (student.registered_device && deviceInfo?.fingerprint) {
    if (student.registered_device !== deviceInfo.fingerprint) {
      return res.status(403).json({
        error: 'Device mismatch. Attendance must be submitted from your registered device.',
      });
    }
  }

  if (req.studentId && req.studentId !== studentId) {
    return res.status(403).json({
      error: 'Authenticated student does not match QR code owner.',
    });
  }

  const logAttendance = db.transaction(() => {
    db.prepare('INSERT INTO used_nonces (nonce, student_id) VALUES (?, ?)')
      .run(result.nonce, student.id);

    const logId = uuidv4();
    const now   = new Date().toISOString();
    db.prepare(`
      INSERT INTO attendance_logs (id, student_id, timestamp, status, device_info, ip_address)
      VALUES (?, ?, ?, 'present', ?, ?)
    `).run(logId, student.id, now, JSON.stringify(deviceInfo || {}), ip);

    return { logId, timestamp: now };
  });

  const { logId, timestamp } = logAttendance();

  res.json({
    success:       true,
    studentName:   student.name,
    studentId:     student.id,
    timestamp,
    logId,
    message:       `Attendance recorded for ${student.name}`,
    authenticated: !!req.studentId,
  });
});

// ── GET /api/attendance ───────────────────────────────────────────────────────
app.get('/api/attendance', requireAdmin, (req, res) => {
  const db = getDb();
  const { date, studentId } = req.query;

  let query = `
    SELECT al.id, al.timestamp, al.status, al.device_info, al.ip_address,
           s.name as student_name, s.id as student_id
    FROM attendance_logs al
    JOIN students s ON s.id = al.student_id
    WHERE 1=1
  `;
  const params = [];
  if (date)      { query += ' AND date(al.timestamp) = ?'; params.push(date); }
  if (studentId) { query += ' AND al.student_id = ?';      params.push(studentId); }
  query += ' ORDER BY al.timestamp DESC LIMIT 500';

  res.json(db.prepare(query).all(...params));
});

// ── DELETE /api/attendance/:id ────────────────────────────────────────────────
app.delete('/api/attendance/:id', requireAdmin, (req, res) => {
  const db   = getDb();
  const info = db.prepare('DELETE FROM attendance_logs WHERE id = ?').run(req.params.id);
  if (info.changes === 0) return res.status(404).json({ error: 'Log not found' });
  res.json({ success: true });
});

// ── GET /api/stats ────────────────────────────────────────────────────────────
app.get('/api/stats', requireAdmin, (req, res) => {
  const db = getDb();
  const totalStudents = db.prepare('SELECT COUNT(*) as cnt FROM students').get().cnt;
  const todayLogs     = db.prepare(
    "SELECT COUNT(*) as cnt FROM attendance_logs WHERE date(timestamp) = date('now')"
  ).get().cnt;
  const totalLogs  = db.prepare('SELECT COUNT(*) as cnt FROM attendance_logs').get().cnt;
  const recentLogs = db.prepare(`
    SELECT al.timestamp, s.name as student_name, al.status
    FROM attendance_logs al JOIN students s ON s.id = al.student_id
    ORDER BY al.timestamp DESC LIMIT 5
  `).all();

  res.json({ totalStudents, todayLogs, totalLogs, recentLogs });
});

// ── Catch-all: serve frontend (MUST be last) ──────────────────────────────────
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'API route not found' });
  }
  res.sendFile(path.join(__dirname, '../frontend/index.html'));
});

// ── Start server ──────────────────────────────────────────────────────────────
ensureDb().then(() => {
  app.listen(PORT, () => {
    console.log(`\n✅ QR Attendance System running at http://localhost:${PORT}`);
    console.log(`   Admin login:   admin / admin123`);
    console.log(`   Student login: /pages/login.html\n`);
  });
}).catch(err => {
  console.error('Failed to initialize database:', err);
  process.exit(1);
});