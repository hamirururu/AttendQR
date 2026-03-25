// app.js — AttendQR Frontend Application Logic
// Handles: auth, navigation, QR scanning (live camera only), QR generation, admin views
//
// ── CHANGES FROM ORIGINAL ─────────────────────────────────────────────────────
//  • onQRScanSuccess: now reads student_token from localStorage and, if present,
//    sends it as Authorization: Bearer <token> on the scan-attendance request.
//    The server's optionalStudentAuth middleware picks it up and cross-checks identity.
//  • Everything else is identical — no existing functionality removed or broken.
// ──────────────────────────────────────────────────────────────────────────────

const API = 'http://localhost:3000/api';

// ════════════════════════════════════════════════════════════════
// STATE
// ════════════════════════════════════════════════════════════════
let authToken = localStorage.getItem('qr_admin_token');
let authUser  = localStorage.getItem('qr_admin_user');
let currentView = 'dashboard';

// QR generator state
let qrGeneratorInterval = null;
let qrCountdownInterval = null;
let qrExpiresAt = 0;
let qrSelectedStudent = null;
const QR_VALIDITY_MS = 15_000;

// Scanner state
let html5QrScanner = null;
let scannerRunning = false;
let lastScanTime = 0;
const SCAN_DEBOUNCE_MS = 3000;

// Data caches
let allStudents = [];
let allLogs = [];

// ════════════════════════════════════════════════════════════════
// INIT
// ════════════════════════════════════════════════════════════════
document.addEventListener('DOMContentLoaded', () => {
  setInterval(() => {
    const el = document.getElementById('topbar-clock');
    if (el) el.textContent = new Date().toLocaleString('en-PH', {
      weekday: 'short', month: 'short', day: 'numeric',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
  }, 1000);

  document.getElementById('login-pass')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') doLogin();
  });

  if (authToken) showApp();
});

// ════════════════════════════════════════════════════════════════
// AUTH
// ════════════════════════════════════════════════════════════════
async function doLogin() {
  const username = document.getElementById('login-user').value.trim();
  const password = document.getElementById('login-pass').value;
  const errEl = document.getElementById('login-error');
  errEl.style.display = 'none';

  if (!username || !password) {
    errEl.textContent = 'Please enter username and password.';
    errEl.style.display = 'block';
    return;
  }

  try {
    const res = await fetch(`${API}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);

    authToken = data.token;
    authUser  = data.username;
    localStorage.setItem('qr_admin_token', authToken);
    localStorage.setItem('qr_admin_user',  authUser);
    showApp();
  } catch (err) {
    errEl.textContent = err.message || 'Login failed';
    errEl.style.display = 'block';
  }
}

function doLogout() {
  authToken = null; authUser = null;
  localStorage.removeItem('qr_admin_token');
  localStorage.removeItem('qr_admin_user');
  stopScanner();
  stopQrGenerator();
  document.getElementById('app').style.display = 'none';
  document.getElementById('login-screen').style.display = 'flex';
}

function showApp() {
  document.getElementById('login-screen').style.display = 'none';
  document.getElementById('app').style.display = 'flex';
  document.getElementById('sidebar-username').textContent = authUser || 'Admin';
  document.getElementById('sidebar-avatar').textContent = (authUser || 'A')[0].toUpperCase();
  showView('dashboard');
}

// ════════════════════════════════════════════════════════════════
// NAVIGATION
// ════════════════════════════════════════════════════════════════
const VIEW_TITLES = {
  dashboard: 'Dashboard',
  scanner:   'QR Scanner',
  generator: 'QR Generator',
  students:  'Students',
  logs:      'Attendance Logs',
};

function showView(name) {
  if (currentView === 'scanner'   && name !== 'scanner')   stopScanner();
  if (currentView === 'generator' && name !== 'generator') stopQrGenerator();

  currentView = name;

  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  document.getElementById(`view-${name}`)?.classList.add('active');

  document.querySelectorAll('.nav-item').forEach(b => b.classList.remove('active'));
  event?.currentTarget?.classList.add('active');

  document.getElementById('topbar-title').textContent = VIEW_TITLES[name] || name;

  switch (name) {
    case 'dashboard': loadDashboard();    break;
    case 'students':  loadStudents();     break;
    case 'generator': loadGenStudents();  break;
    case 'logs':      loadLogs();         break;
  }
}

// ════════════════════════════════════════════════════════════════
// API HELPERS
// ════════════════════════════════════════════════════════════════
async function apiFetch(path, options = {}) {
  const res = await fetch(`${API}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      'x-admin-token': authToken,
      ...(options.headers || {}),
    },
  });
  if (res.status === 401) { doLogout(); throw new Error('Session expired'); }
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

// ════════════════════════════════════════════════════════════════
// DASHBOARD
// ════════════════════════════════════════════════════════════════
async function loadDashboard() {
  try {
    const stats = await apiFetch('/stats');
    document.getElementById('stat-students').textContent = stats.totalStudents;
    document.getElementById('stat-today').textContent   = stats.todayLogs;
    document.getElementById('stat-total').textContent   = stats.totalLogs;

    const tbody = document.getElementById('recent-logs-body');
    if (!stats.recentLogs.length) {
      tbody.innerHTML = `<tr><td colspan="3" class="empty-state"><div class="emoji">📋</div><p>No attendance records yet</p></td></tr>`;
      return;
    }
    tbody.innerHTML = stats.recentLogs.map(l => `
      <tr>
        <td style="font-weight:600;">${esc(l.student_name)}</td>
        <td style="font-family:var(--mono);font-size:12px;">${fmtTime(l.timestamp)}</td>
        <td><span class="badge badge-green">${esc(l.status)}</span></td>
      </tr>
    `).join('');
  } catch (err) {
    toast('Failed to load dashboard: ' + err.message, 'error');
  }
}

// ════════════════════════════════════════════════════════════════
// QR SCANNER — LIVE CAMERA ONLY (anti-cheat)
// ════════════════════════════════════════════════════════════════
async function startScanner() {
  if (scannerRunning) return;

  const deviceInfo = buildDeviceFingerprint();

  document.getElementById('scanner-status').textContent = 'Requesting camera access…';

  try {
    html5QrScanner = new Html5Qrcode('reader', { verbose: false });

    const config = {
      fps: 10,
      qrbox: { width: 280, height: 280 },
      rememberLastUsedCamera: true,
    };

    await html5QrScanner.start(
      { facingMode: 'environment' },
      config,
      (decodedText) => onQRScanSuccess(decodedText, deviceInfo),
      () => {}
    );

    scannerRunning = true;
    document.getElementById('start-scan-btn').style.display = 'none';
    document.getElementById('stop-scan-btn').style.display  = '';
    document.getElementById('camera-badge').style.display   = 'flex';
    document.getElementById('scanner-status').textContent   = '🟢 Scanning for QR codes…';

    // ANTI-CHEAT: hide file-upload controls added by html5-qrcode
    setTimeout(() => {
      document.querySelectorAll('#reader input[type=file], #reader button').forEach(el => {
        el.style.display = 'none';
      });
      document.querySelectorAll('#reader__filescan_input, #html5-qrcode-button-file-selection').forEach(el => {
        el.style.display = 'none';
      });
    }, 500);

  } catch (err) {
    document.getElementById('scanner-status').textContent = '❌ Camera access denied: ' + err.message;
    toast('Camera error: ' + err.message, 'error');
  }
}

function stopScanner() {
  if (html5QrScanner && scannerRunning) {
    html5QrScanner.stop().catch(() => {});
    scannerRunning = false;
  }
  document.getElementById('start-scan-btn').style.display = '';
  document.getElementById('stop-scan-btn').style.display  = 'none';
  document.getElementById('camera-badge').style.display   = 'none';
  document.getElementById('scanner-status').textContent   = 'Camera stopped.';
}

async function onQRScanSuccess(token, deviceInfo) {
  const now = Date.now();
  if (now - lastScanTime < SCAN_DEBOUNCE_MS) return;
  lastScanTime = now;

  const scanStatus = document.getElementById('scanner-status');
  scanStatus.textContent = '⏳ Validating QR…';

  // ── NEW: attach student JWT if the student is currently logged in ──────────
  // The server's optionalStudentAuth middleware reads this and cross-checks that
  // the logged-in student matches the QR owner.  If not logged in, header is absent
  // and the endpoint behaves exactly as before (backward compatible).
  const studentToken = localStorage.getItem('student_token');
  const extraHeaders = studentToken
    ? { 'Authorization': `Bearer ${studentToken}` }
    : {};
  // ──────────────────────────────────────────────────────────────────────────

  try {
    const res = await fetch(`${API}/scan-attendance`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...extraHeaders },
      body: JSON.stringify({ token, deviceInfo }),
    });
    const data = await res.json();

    if (res.ok && data.success) {
      const authLabel = data.authenticated ? ' (authenticated)' : '';
      scanStatus.textContent = `✅ Logged: ${data.studentName}${authLabel}`;
      addScanResult(true, data.studentName, data.timestamp, null);
      toast(`✅ ${data.studentName} — Attendance recorded!`, 'success');
    } else {
      const reason = data.error || 'Scan rejected';
      scanStatus.textContent = `❌ ${reason}`;
      addScanResult(false, 'Unknown', null, reason);
      toast(`❌ ${reason}`, 'error');
    }
  } catch (err) {
    const msg = 'Network error: ' + err.message;
    scanStatus.textContent = msg;
    addScanResult(false, '?', null, msg);
  }
}

function addScanResult(success, name, timestamp, error) {
  const feed = document.getElementById('scan-feed');
  if (feed.children[0]?.style?.color === 'var(--muted)' || feed.textContent.includes('results will appear')) {
    feed.innerHTML = '';
  }

  const card = document.createElement('div');
  card.className = `scan-result-card ${success ? 'success' : 'error'}`;
  card.innerHTML = `
    <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;">
      <span style="font-size:18px;">${success ? '✅' : '❌'}</span>
      <div class="scan-result-title" style="color:${success ? 'var(--green)' : 'var(--red)'};">
        ${success ? esc(name) : (error || 'Scan Failed')}
      </div>
    </div>
    ${success ? `<div class="scan-result-meta">${fmtTime(timestamp)}</div>` : ''}
    ${!success ? `<div class="scan-result-meta" style="color:var(--red);">${esc(error || '')}</div>` : ''}
  `;
  feed.prepend(card);
  while (feed.children.length > 10) feed.lastChild.remove();
}

// ════════════════════════════════════════════════════════════════
// QR GENERATOR
// ════════════════════════════════════════════════════════════════
let genAllStudents = [];

async function loadGenStudents() {
  try {
    genAllStudents = await apiFetch('/students');
    renderGenStudents(genAllStudents);
  } catch (err) {
    toast('Failed to load students: ' + err.message, 'error');
  }
}

function filterGenStudents() {
  const q = document.getElementById('gen-search').value.toLowerCase();
  renderGenStudents(genAllStudents.filter(s => s.name.toLowerCase().includes(q)));
}

function renderGenStudents(list) {
  const tbody = document.getElementById('gen-students-body');
  if (!list.length) {
    tbody.innerHTML = `<tr><td colspan="3" style="text-align:center;color:var(--muted);padding:24px;">No students found</td></tr>`;
    return;
  }
  tbody.innerHTML = list.map(s => `
    <tr>
      <td style="font-weight:600;">${esc(s.name)}</td>
      <td style="font-size:12px;color:var(--muted);">${esc(s.email || '—')}</td>
      <td>
        <button class="btn btn-primary btn-sm" onclick="selectStudentForQR('${esc(s.id)}', '${esc(s.name)}')">
          Generate QR
        </button>
      </td>
    </tr>
  `).join('');
}

function selectStudentForQR(id, name) {
  qrSelectedStudent = { id, name };
  stopQrGenerator();
  startQrGenerator();
}

function startQrGenerator() {
  if (!qrSelectedStudent) return;
  fetchAndShowQR();
  qrGeneratorInterval = setInterval(fetchAndShowQR, QR_VALIDITY_MS);
}

function stopQrGenerator() {
  clearInterval(qrGeneratorInterval);
  clearInterval(qrCountdownInterval);
  qrGeneratorInterval = null;
  qrCountdownInterval = null;
}

async function fetchAndShowQR() {
  if (!qrSelectedStudent) return;
  try {
    const data = await apiFetch(`/generate-qr/${qrSelectedStudent.id}`);
    displayQR(data);
  } catch (err) {
    toast('QR generation failed: ' + err.message, 'error');
  }
}

function displayQR(data) {
  const container = document.getElementById('qr-image-container');
  container.innerHTML = `<img src="${data.qrDataUrl}" alt="QR Code" style="width:100%;height:100%;object-fit:contain;" />`;

  document.getElementById('qr-student-name').textContent  = data.studentName;
  document.getElementById('qr-student-id').textContent    = 'ID: ' + data.studentId.slice(0, 8) + '…';
  document.getElementById('qr-refresh-label').textContent = 'Auto-refreshes every 15 seconds';

  qrExpiresAt = data.expiresAt;

  clearInterval(qrCountdownInterval);
  qrCountdownInterval = setInterval(() => {
    const remaining = Math.max(0, qrExpiresAt - Date.now());
    const pct  = (remaining / QR_VALIDITY_MS) * 100;
    const secs = Math.ceil(remaining / 1000);

    document.getElementById('qr-countdown').textContent = secs;
    const fill = document.getElementById('qr-progress-fill');
    fill.style.width     = pct + '%';
    fill.className       = 'progress-fill' + (pct < 30 ? ' danger' : '');

    if (remaining <= 0) clearInterval(qrCountdownInterval);
  }, 200);
}

// ════════════════════════════════════════════════════════════════
// STUDENTS
// ════════════════════════════════════════════════════════════════
async function loadStudents() {
  try {
    allStudents = await apiFetch('/students');
    renderStudents(allStudents);
  } catch (err) {
    toast('Failed to load students: ' + err.message, 'error');
  }
}

function filterStudents() {
  const q = document.getElementById('student-search').value.toLowerCase();
  renderStudents(allStudents.filter(s => s.name.toLowerCase().includes(q)));
}

function renderStudents(list) {
  const tbody = document.getElementById('students-body');
  if (!list.length) {
    tbody.innerHTML = `<tr><td colspan="5" style="text-align:center;padding:48px;color:var(--muted);">No students yet. Add one above.</td></tr>`;
    return;
  }
  tbody.innerHTML = list.map(s => `
    <tr>
      <td style="font-weight:600;">${esc(s.name)}</td>
      <td style="color:var(--muted);font-size:12px;">${esc(s.email || '—')}</td>
      <td style="font-family:var(--mono);font-size:11px;">${fmtDate(s.created_at)}</td>
      <td><span class="badge ${s.registered_device ? 'badge-green' : 'badge-amber'}">${s.registered_device ? 'Bound' : 'Any'}</span></td>
      <td>
        <button class="btn btn-danger btn-sm" onclick="deleteStudent('${esc(s.id)}', '${esc(s.name)}')">Delete</button>
      </td>
    </tr>
  `).join('');
}

function toggleAddStudent() {
  const panel = document.getElementById('add-student-panel');
  panel.style.display = panel.style.display === 'none' ? 'block' : 'none';
}

async function addStudent() {
  const name  = document.getElementById('new-name').value.trim();
  const email = document.getElementById('new-email').value.trim();
  if (!name) { toast('Name is required', 'error'); return; }

  try {
    await apiFetch('/students', {
      method: 'POST',
      body: JSON.stringify({ name, email }),
    });
    document.getElementById('new-name').value  = '';
    document.getElementById('new-email').value = '';
    toggleAddStudent();
    toast(`Student "${name}" added!`, 'success');
    loadStudents();
  } catch (err) {
    toast('Add failed: ' + err.message, 'error');
  }
}

async function deleteStudent(id, name) {
  if (!confirm(`Delete "${name}"? This cannot be undone.`)) return;
  try {
    await apiFetch(`/students/${id}`, { method: 'DELETE' });
    toast(`Deleted ${name}`, 'success');
    loadStudents();
  } catch (err) {
    toast('Delete failed: ' + err.message, 'error');
  }
}

// ════════════════════════════════════════════════════════════════
// ATTENDANCE LOGS
// ════════════════════════════════════════════════════════════════
async function loadLogs() {
  const date = document.getElementById('log-date-filter').value;
  try {
    allLogs = await apiFetch(`/attendance${date ? `?date=${date}` : ''}`);
    renderLogs(allLogs);
  } catch (err) {
    toast('Failed to load logs: ' + err.message, 'error');
  }
}

function filterLogs() {
  const q = document.getElementById('log-search').value.toLowerCase();
  renderLogs(allLogs.filter(l => l.student_name.toLowerCase().includes(q)));
}

function renderLogs(list) {
  const tbody = document.getElementById('logs-body');
  if (!list.length) {
    tbody.innerHTML = `<tr><td colspan="6" style="text-align:center;padding:48px;color:var(--muted);">No logs found.</td></tr>`;
    return;
  }
  tbody.innerHTML = list.map(l => {
    let ua = '—';
    try {
      const di = JSON.parse(l.device_info || '{}');
      ua = di.userAgent ? di.userAgent.slice(0, 40) + '…' : '—';
    } catch {}
    return `
      <tr>
        <td style="font-weight:600;">${esc(l.student_name)}</td>
        <td style="font-family:var(--mono);font-size:12px;">${fmtTime(l.timestamp)}</td>
        <td><span class="badge badge-green">${esc(l.status)}</span></td>
        <td style="font-family:var(--mono);font-size:11px;color:var(--muted);">${esc(l.ip_address || '—')}</td>
        <td style="font-size:11px;color:var(--muted);max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${esc(ua)}">${esc(ua)}</td>
        <td>
          <button class="btn btn-danger btn-sm" onclick="deleteLog('${esc(l.id)}')">×</button>
        </td>
      </tr>
    `;
  }).join('');
}

function clearLogFilters() {
  document.getElementById('log-date-filter').value = '';
  document.getElementById('log-search').value = '';
  loadLogs();
}

async function deleteLog(id) {
  if (!confirm('Delete this attendance record?')) return;
  try {
    await apiFetch(`/attendance/${id}`, { method: 'DELETE' });
    toast('Record deleted', 'success');
    loadLogs();
  } catch (err) {
    toast('Delete failed: ' + err.message, 'error');
  }
}

function exportCSV() {
  if (!allLogs.length) { toast('No logs to export', 'error'); return; }
  const rows = [
    ['Student', 'Timestamp', 'Status', 'IP'],
    ...allLogs.map(l => [l.student_name, l.timestamp, l.status, l.ip_address || '']),
  ];
  const csv = rows.map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\n');
  const blob = new Blob([csv], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `attendance_${new Date().toISOString().slice(0,10)}.csv`;
  a.click();
}

// ════════════════════════════════════════════════════════════════
// DEVICE FINGERPRINTING (anti-cheat)
// ════════════════════════════════════════════════════════════════
function buildDeviceFingerprint() {
  const nav = window.navigator;
  const scr = window.screen;

  const raw = [
    nav.userAgent,
    nav.language,
    scr.width + 'x' + scr.height,
    scr.colorDepth,
    nav.hardwareConcurrency || '',
    nav.platform || '',
    Intl.DateTimeFormat().resolvedOptions().timeZone,
  ].join('|');

  let hash = 0;
  for (let i = 0; i < raw.length; i++) {
    hash = ((hash << 5) - hash + raw.charCodeAt(i)) | 0;
  }

  return {
    fingerprint: Math.abs(hash).toString(16),
    userAgent:   nav.userAgent,
    screen:      `${scr.width}x${scr.height}`,
    language:    nav.language,
    timezone:    Intl.DateTimeFormat().resolvedOptions().timeZone,
    platform:    nav.platform || 'unknown',
    timestamp:   Date.now(),
  };
}

// ════════════════════════════════════════════════════════════════
// UTILITIES
// ════════════════════════════════════════════════════════════════
function esc(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtTime(isoStr) {
  if (!isoStr) return '—';
  return new Date(isoStr).toLocaleString('en-PH', {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
}

function fmtDate(isoStr) {
  if (!isoStr) return '—';
  return new Date(isoStr).toLocaleDateString('en-PH', { year: 'numeric', month: 'short', day: 'numeric' });
}

function toast(msg, type = 'success') {
  const container = document.getElementById('toast-container');
  const el = document.createElement('div');
  el.className = `toast toast-${type}`;
  el.textContent = msg;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.3s';
    setTimeout(() => el.remove(), 300);
  }, 3500);
}