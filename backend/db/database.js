// db/database.js
const initSqlJs = require('sql.js');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');

const DB_PATH = path.join(__dirname, 'attendance.db');

let db = null;
let SQL = null;
let dbProxy = null;
let initPromise = null;

function save() {
  const data = db.export();
  fs.writeFileSync(DB_PATH, Buffer.from(data));
}

function makeStmt(sql) {
  return {
    run(...params) {
      db.run(sql, params);
      save();
      return { changes: db.getRowsModified() };
    },
    get(...params) {
      const stmt = db.prepare(sql);
      stmt.bind(params);
      if (stmt.step()) {
        const row = stmt.getAsObject();
        stmt.free();
        return row;
      }
      stmt.free();
      return undefined;
    },
    all(...params) {
      const stmt = db.prepare(sql);
      const rows = [];
      stmt.bind(params);
      while (stmt.step()) rows.push(stmt.getAsObject());
      stmt.free();
      return rows;
    },
  };
}

function makeDbProxy() {
  return {
    prepare: (sql) => makeStmt(sql),
    exec: (sql) => { db.run(sql); save(); },
    pragma: () => {},
    transaction: (fn) => {
      return (...args) => {
        db.run('BEGIN');
        try {
          const result = fn(...args);
          db.run('COMMIT');
          save();
          return result;
        } catch (err) {
          db.run('ROLLBACK');
          throw err;
        }
      };
    },
  };
}

async function initDb() {
  SQL = await initSqlJs();
  if (fs.existsSync(DB_PATH)) {
    const fileBuffer = fs.readFileSync(DB_PATH);
    db = new SQL.Database(fileBuffer);
    console.log('[DB] Loaded existing database');
  } else {
    db = new SQL.Database();
    console.log('[DB] Created new database');
  }
  dbProxy = makeDbProxy();
  initializeSchema();
  runMigrations();   // ← safely adds new columns to existing DBs
  return dbProxy;
}

function initializeSchema() {
  // Students table now includes password_hash + last_login for new installs.
  // Existing installs get these via runMigrations() below.
  db.run(`
    CREATE TABLE IF NOT EXISTS students (
      id                TEXT PRIMARY KEY,
      name              TEXT NOT NULL,
      email             TEXT UNIQUE,
      password_hash     TEXT,
      last_login        DATETIME,
      qr_seed           TEXT NOT NULL UNIQUE,
      registered_device TEXT,
      created_at        TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS attendance_logs (
      id          TEXT PRIMARY KEY,
      student_id  TEXT NOT NULL,
      timestamp   TEXT NOT NULL,
      status      TEXT DEFAULT 'present',
      device_info TEXT,
      ip_address  TEXT
    );
    CREATE TABLE IF NOT EXISTS used_nonces (
      nonce       TEXT PRIMARY KEY,
      student_id  TEXT NOT NULL,
      used_at     TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS admins (
      id            TEXT PRIMARY KEY,
      username      TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      created_at    TEXT DEFAULT (datetime('now'))
    );
  `);
  save();

  const stmt = db.prepare('SELECT COUNT(*) as cnt FROM admins');
  stmt.step();
  const { cnt } = stmt.getAsObject();
  stmt.free();

  if (Number(cnt) === 0) {
    const hash = crypto.createHash('sha256').update('admin123').digest('hex');
    db.run('INSERT INTO admins (id, username, password_hash) VALUES (?, ?, ?)',
      [uuidv4(), 'admin', hash]);
    save();
    console.log('[DB] Default admin created → username: admin  password: admin123');
  }
}

/**
 * Safe migrations: add new columns to existing databases.
 * sql.js throws if a column already exists — we catch and ignore that.
 */
function runMigrations() {
  const migrations = [
    `ALTER TABLE students ADD COLUMN password_hash TEXT`,
    `ALTER TABLE students ADD COLUMN last_login DATETIME`,
  ];
  for (const sql of migrations) {
    try {
      db.run(sql);
      save();
    } catch (_) {
      // Column already present — safe to ignore
    }
  }
  console.log('[DB] Migrations complete');
}

function getDb() {
  if (!dbProxy) throw new Error('Database not initialized. Await ensureDb() first.');
  return dbProxy;
}

async function ensureDb() {
  if (!initPromise) initPromise = initDb();
  await initPromise;
}

module.exports = { getDb, ensureDb };