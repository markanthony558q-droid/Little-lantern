'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { db, DATA_DIR, GIFT_DIR } = require('./db');
const { makeZip, readZip } = require('./zip');

const TABLES = ['settings', 'marketers', 'signups', 'claims', 'support_messages'];
const SNAPSHOT_PATH = path.join(DATA_DIR, 'last-backup.json');
const MAX_TELEGRAM_BYTES = 45 * 1024 * 1024; // bot upload limit is 50 MB

function buildBackup() {
  return {
    exported_at: new Date().toISOString(),
    settings: db.prepare('SELECT * FROM settings').all(),
    marketers: db.prepare('SELECT * FROM marketers').all(),
    signups: db.prepare('SELECT * FROM signups').all(),
    claims: db.prepare('SELECT * FROM claims').all(),
    support_messages: db.prepare('SELECT * FROM support_messages').all()
  };
}

function backupBuffer() {
  return Buffer.from(JSON.stringify(buildBackup(), null, 2));
}

/* ------------------------------ local snapshot ---------------------- */

function writeSnapshot() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(SNAPSHOT_PATH, backupBuffer());
    return true;
  } catch (err) {
    console.error('[backup] snapshot write failed:', err.message);
    return false;
  }
}

function hasSnapshot() {
  try {
    return fs.existsSync(SNAPSHOT_PATH) && fs.statSync(SNAPSHOT_PATH).size > 2;
  } catch {
    return false;
  }
}

function readSnapshot() {
  return JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8'));
}

/* ------------------------------ restore ----------------------------- */

/**
 * Restore a parsed backup object into the live database.
 * Returns how many rows were written. Safe to call repeatedly (upsert).
 */
function restoreFromJson(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('That file is not a Little Lantern backup');
  }
  const known = TABLES.some((t) => Array.isArray(data[t]));
  if (!known) throw new Error('That file is not a Little Lantern backup');

  let restored = 0;
  for (const table of TABLES) {
    const rows = Array.isArray(data[table]) ? data[table] : [];
    for (const row of rows) {
      try {
        const cols = Object.keys(row || {});
        if (!cols.length) continue;
        const placeholders = cols.map(() => '?').join(',');
        db.prepare(`INSERT OR REPLACE INTO ${table} (${cols.join(',')}) VALUES (${placeholders})`).run(
          ...cols.map((c) => row[c])
        );
        restored += 1;
      } catch (err) {
        console.error(`[backup] restore row failed (${table}):`, err.message);
      }
    }
  }
  return restored;
}

/* ------------------------------ uploads ZIP ------------------------- */

function walkFiles(dir, base = dir, out = []) {
  let items = [];
  try {
    items = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const item of items) {
    const full = path.join(dir, item.name);
    if (item.isDirectory()) walkFiles(full, base, out);
    else if (item.isFile()) out.push(full);
  }
  return out;
}

/** ZIP of uploaded gift images. Returns null when nothing has been uploaded. */
function uploadsZipBuffer() {
  const files = walkFiles(GIFT_DIR);
  if (!files.length) return null;
  const entries = files.map((full) => ({
    name: 'gifts/' + path.relative(GIFT_DIR, full).split(path.sep).join('/'),
    data: fs.readFileSync(full),
    mtime: fs.statSync(full).mtime
  }));
  return makeZip(entries);
}

/** Write gift files from a ZIP back into the uploads folder. */
function restoreUploadsZip(buffer) {
  const entries = readZip(buffer);
  let restored = 0;
  for (const entry of entries) {
    const base = path.basename(entry.name.replace(/\\/g, '/'));
    if (!base || base === '.' || base === '..') continue;
    if (!/\.(png|jpe?g|gif|webp|svg|pdf)$/i.test(base)) continue;
    try {
      fs.mkdirSync(GIFT_DIR, { recursive: true });
      fs.writeFileSync(path.join(GIFT_DIR, base), entry.data);
      restored += 1;
    } catch (err) {
      console.error('[backup] uploads restore failed:', err.message);
    }
  }
  return restored;
}

/* ------------------------------ telegram ---------------------------- */

function stamp() {
  return new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
}

function sendTelegramBackup(reason = 'Automatic') {
  try {
    const telegram = require('./telegram');
    const buf = backupBuffer();
    writeSnapshot();
    if (!telegram.isConfigured()) return;
    telegram
      .sendDocument(
        buf,
        `little-lantern-backup-${stamp()}.json`,
        `${reason} Little Lantern backup. Restore in Admin  Settings or forward this file back to the bot.`,
        { mime: 'application/json' }
      )
      .catch((err) => console.error('[backup] telegram send failed:', err.message));
  } catch (err) {
    console.error('[backup] build failed:', err.message);
  }
}

function sendTelegramUploads(reason = 'Automatic') {
  try {
    const telegram = require('./telegram');
    const zip = uploadsZipBuffer();
    if (!zip) {
      console.log('[backup] no uploaded files to send');
      return { ok: false, reason: 'no-files' };
    }
    if (zip.length > MAX_TELEGRAM_BYTES) {
      console.warn('[backup] uploads ZIP too large for Telegram:', zip.length);
      telegram.notify('⚠️ Uploaded files backup is too large to send through Telegram (' + Math.round(zip.length / 1048576) + ' MB). Download it from Admin → Settings → Download uploads ZIP.').catch(() => {});
      return { ok: false, reason: 'too-large' };
    }
    if (!telegram.isConfigured()) return { ok: false, reason: 'not-configured' };
    telegram
      .sendDocument(
        zip,
        `little-lantern-files-${stamp()}.zip`,
        `${reason} Little Lantern uploaded files (${Math.round(zip.length / 1024)} KB). Forward this file back to the bot to restore the images.`,
        { mime: 'application/zip' }
      )
      .catch((err) => console.error('[backup] telegram uploads send failed:', err.message));
    return { ok: true, bytes: zip.length };
  } catch (err) {
    console.error('[backup] uploads build failed:', err.message);
    return { ok: false, reason: err.message };
  }
}

async function fetchRemoteBackup(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error('Backup download failed: ' + res.status);
  return JSON.parse(await res.text());
}

/** Restore the most recent local snapshot (same disk). Returns rows restored. */
function restoreLocalSnapshot() {
  if (!hasSnapshot()) return 0;
  return restoreFromJson(readSnapshot());
}

module.exports = {
  TABLES,
  SNAPSHOT_PATH,
  buildBackup,
  backupBuffer,
  writeSnapshot,
  hasSnapshot,
  readSnapshot,
  restoreFromJson,
  restoreLocalSnapshot,
  uploadsZipBuffer,
  restoreUploadsZip,
  sendTelegramBackup,
  sendTelegramUploads,
  fetchRemoteBackup
};
