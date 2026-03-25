# AttendQR — Local QR Attendance System

A fully local, anti-cheat QR code attendance system with live camera scanning, time-limited QR codes, nonce replay prevention, and device fingerprinting.

---

## 📁 Folder Structure

```
attendance-system/
├── backend/
│   ├── db/
│   │   └── database.js        # SQLite init & schema
│   ├── utils/
│   │   └── qr.js              # QR token generation & HMAC verification
│   ├── server.js              # Express API server
│   └── package.json
├── frontend/
│   ├── index.html             # Single-page app (all views)
│   └── app.js                 # All frontend logic
├── package.json               # Root convenience scripts
└── README.md
```

---

## 🚀 Quick Setup

### Prerequisites
- **Node.js** v18+ ([nodejs.org](https://nodejs.org))
- **npm** (comes with Node.js)

### 1. Install dependencies

```bash
cd attendance-system/backend
npm install
```

### 2. Start the server

```bash
node server.js
# OR for auto-reload during development:
npx nodemon server.js
```

### 3. Open the app

Visit: **http://localhost:3000**

Default admin credentials:
- **Username:** `admin`
- **Password:** `admin123`

---

## 📋 How to Use

### Step 1 — Add Students
1. Login as admin
2. Go to **Students** → click **+ Add Student**
3. Enter name and optional email → Save

### Step 2 — Display QR Code (Instructor)
1. Go to **QR Generator**
2. Click **Generate QR** next to a student's name
3. The QR code rotates automatically every 15 seconds

### Step 3 — Scan Attendance (Student)
1. Go to **QR Scanner**
2. Click **▶ Start Camera** — allow camera access
3. Point camera at the displayed QR code
4. Success/failure feedback appears immediately

### Step 4 — View Logs
- **Dashboard**: Today's summary
- **Attendance Logs**: Full history, filterable by date, exportable as CSV

---

## 🔒 Anti-Cheat Mechanisms

| Mechanism | Implementation |
|-----------|---------------|
| **Live camera only** | File upload buttons are hidden; only `getUserMedia` stream is processed |
| **Time-limited QR** | Tokens expire after 15 seconds (configurable in `utils/qr.js`) |
| **HMAC signatures** | Each QR payload is signed with a per-student seed + master secret |
| **Nonce replay prevention** | One-time nonce stored in DB on first use; duplicates rejected with 409 |
| **Timestamp validation** | Server rejects tokens older than the validity window |
| **Rate limiting** | Max 5 scan attempts per IP per 10-second window |
| **Rapid-scan detection** | Same IP must wait 3 seconds between scans |
| **Device fingerprinting** | Browser metadata captured and stored with each log |
| **Input sanitization** | All inputs validated and HTML-escaped before rendering |

---

## 🗄️ Database Schema

SQLite database at `backend/db/attendance.db`

```sql
students (id, name, email, qr_seed, registered_device, created_at)
attendance_logs (id, student_id, timestamp, status, device_info, ip_address)
used_nonces (nonce, student_id, used_at)
admins (id, username, password_hash, created_at)
```

---

## ⚙️ Configuration

Edit environment variables (or hardcode in `server.js` for local use):

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3000` | Server port |
| `QR_SECRET` | `change-this-in-production...` | HMAC master secret |
| `SESSION_SECRET` | `session-secret-key` | Session token signing key |

For production, set these as real environment variables and change the default admin password.

---

## 🔧 Troubleshooting

**Camera not working?**
- Ensure you're accessing via `http://localhost:3000` (not a file path)
- Check browser camera permissions in Settings

**"Student not found" on scan?**
- Make sure the student was added via the Students page

**Database errors?**
- Delete `backend/db/attendance.db` to reset (loses all data)
- Re-run `node server.js` to recreate schema

---

## ⚠️ Limitations & Honest Notes

This system significantly reduces common attendance fraud, but no QR-based system is 100% tamper-proof:

- A student could share their QR screen in real-time to someone else in the room
- For maximum security, combine with: **GPS validation**, **face recognition**, or **institutional WiFi restriction**
- Device binding (`registered_device`) is optional but greatly reduces proxy scanning

---

## 📦 Dependencies

| Package | Purpose |
|---------|---------|
| `express` | HTTP server framework |
| `better-sqlite3` | Fast synchronous SQLite driver |
| `jsonwebtoken` | JWT utilities (available for extension) |
| `qrcode` | Server-side QR PNG generation |
| `uuid` | UUID generation for IDs and nonces |
| `express-rate-limit` | Scan rate limiting |
| `cors` | Cross-origin resource sharing |
