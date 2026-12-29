'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT) || 3000;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'cherie.db');
const HTML_PATH = path.join(__dirname, 'public', 'index.html');
const MAX_BODY_BYTES = 15 * 1024 * 1024;
const STATE_KEY = 'cherie2';
const COLLECTIONS = ['dolap', 'kombin', 'gorev', 'alis', 'regl', 'belirti', 'urun', 'rutin', 'gunluk', 'falnot'];
const COLLECTION_SET = new Set(COLLECTIONS);

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec(`
  CREATE TABLE IF NOT EXISTS app_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`);
for (const name of COLLECTIONS) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${name} (
      id TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      sort_order INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
}

const stmtGetState = db.prepare('SELECT value, updated_at FROM app_state WHERE key = ?');
const stmtUpsertState = db.prepare(`
  INSERT INTO app_state (key, value, updated_at)
  VALUES (?, ?, ?)
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
`);
const stmtDeleteAll = Object.fromEntries(COLLECTIONS.map(n => [n, db.prepare(`DELETE FROM ${n}`)]));
const stmtInsertRow = Object.fromEntries(COLLECTIONS.map(n => [n, db.prepare(`INSERT OR REPLACE INTO ${n} (id, data, sort_order, updated_at) VALUES (?, ?, ?, ?)`)]));
const stmtCount = Object.fromEntries(COLLECTIONS.map(n => [n, db.prepare(`SELECT COUNT(*) AS c FROM ${n}`)]));
const stmtList = Object.fromEntries(COLLECTIONS.map(n => [n, db.prepare(`SELECT data FROM ${n} ORDER BY sort_order ASC`)]));

function saveAll(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Geçersiz veri biçimi.');
  }
  const now = new Date().toISOString();
  const raw = JSON.stringify(payload);
  db.exec('BEGIN IMMEDIATE');
  try {
    stmtUpsertState.run(STATE_KEY, raw, now);
    for (const name of COLLECTIONS) {
      stmtDeleteAll[name].run();
      const items = Array.isArray(payload[name]) ? payload[name] : [];
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const id = item && item.id != null ? String(item.id) : `${Date.now()}-${i}`;
        stmtInsertRow[name].run(id, JSON.stringify(item), i, now);
      }
    }
    db.exec('COMMIT');
    return now;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('İstek boyutu sınırı aşıldı.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || `${HOST}:${PORT}`}`);
    const pathname = url.pathname;

    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html' || pathname === '/chery.html')) {
      const html = fs.readFileSync(HTML_PATH);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(html);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/health') {
      const tables = {};
      for (const name of COLLECTIONS) tables[name] = stmtCount[name].get().c;
      const stateRow = stmtGetState.get(STATE_KEY);
      sendJson(res, 200, { ok: true, db: 'sqlite', path: path.basename(DB_PATH), updatedAt: stateRow ? stateRow.updated_at : null, tables });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/data') {
      const row = stmtGetState.get(STATE_KEY);
      if (!row) {
        sendJson(res, 200, { empty: true, data: null, updatedAt: null });
        return;
      }
      sendJson(res, 200, { empty: false, data: JSON.parse(row.value), updatedAt: row.updated_at });
      return;
    }

    if ((req.method === 'PUT' || req.method === 'POST') && pathname === '/api/data') {
      const raw = await readBody(req);
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        sendJson(res, 400, { ok: false, error: 'Geçersiz JSON.' });
        return;
      }
      const updatedAt = saveAll(parsed);
      sendJson(res, 200, { ok: true, updatedAt });
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/api/table/')) {
      const name = pathname.slice('/api/table/'.length);
      if (!COLLECTION_SET.has(name)) {
        sendJson(res, 404, { ok: false, error: 'Tablo bulunamadı.' });
        return;
      }
      const rows = stmtList[name].all().map(r => JSON.parse(r.data));
      sendJson(res, 200, { ok: true, table: name, count: rows.length, rows });
      return;
    }

    sendJson(res, 404, { ok: false, error: 'Bulunamadı.' });
  } catch (err) {
    const status = err && err.status ? err.status : 500;
    sendJson(res, status, { ok: false, error: status === 500 ? 'Sunucu hatası.' : err.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`CHÉRIE çalışıyor: http://${HOST}:${PORT}`);
  console.log(`SQLite veritabanı: ${DB_PATH}`);
});

function shutdown() {
  server.close(() => {
    try { db.close(); } catch {}
    process.exit(0);
  });
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
