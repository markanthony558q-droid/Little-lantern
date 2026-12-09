'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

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

/** Same data without the changing timestamp, used to detect real changes. */
function canonicalBackup() {
  const copy = buildBackup();
  delete copy.exported_at;
  return Buffer.from(JSON.stringify(copy));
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

/* ------------------------------ GitHub backup ----------------------- */

let githubBusy = false;

let lastRestoreInfo = null;

function noteRestore(info) {
  lastRestoreInfo = Object.assign({ at: new Date().toISOString() }, info || {});
  console.log('[restore] result:', JSON.stringify(lastRestoreInfo));
}

function getLastRestore() {
  return lastRestoreInfo;
}

function githubConfig() {
  return {
    token: process.env.BACKUP_GH_TOKEN || '',
    repo: process.env.BACKUP_GH_REPO || 'markanthony558q-droid/Little-lantern',
    path: process.env.BACKUP_GH_PATH || 'latest.enc.json',
    branch: process.env.BACKUP_GH_BRANCH || 'backups'
  };
}

function githubEnabled() {
  return Boolean(process.env.BACKUP_GH_TOKEN && (process.env.BACKUP_KEY || process.env.TELEGRAM_BOT_TOKEN));
}

function backupKey() {
  // BACKUP_KEY is preferred. If it is missing, derive one from the Telegram bot
  // token so the encrypted GitHub copy still works with one less setting.
  // Note: rotating the bot token makes older encrypted backups unreadable.
  const secret = process.env.BACKUP_KEY || process.env.TELEGRAM_BOT_TOKEN;
  if (!secret) return null;
  return crypto.createHash('sha256').update(String(secret)).digest();
}

function encryptBuffer(buf) {
  const key = backupKey();
  if (!key) throw new Error('No backup encryption key (set BACKUP_KEY or TELEGRAM_BOT_TOKEN)');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(buf), cipher.final()]);
  return Buffer.from(
    JSON.stringify({ v: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') }),
    'utf8'
  );
}

function decryptBuffer(buf) {
  const key = backupKey();
  if (!key) throw new Error('No backup encryption key (set BACKUP_KEY or TELEGRAM_BOT_TOKEN)');
  const envelope = JSON.parse(buf.toString('utf8'));
  if (!envelope || !envelope.data || !envelope.iv) throw new Error('Not an encrypted backup file');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(envelope.data, 'base64')), decipher.final()]);
}

function githubHeaders(cfg, extra = {}) {
  return Object.assign(
    { Authorization: 'Bearer ' + cfg.token, Accept: 'application/vnd.github+json', 'User-Agent': 'little-lantern' },
    extra
  );
}

function apiPath(cfg) {
  return cfg.path.split('/').map(encodeURIComponent).join('/');
}

async function ensureBranch(cfg) {
  const refUrl = 'https://api.github.com/repos/' + cfg.repo + '/git/ref/heads/' + encodeURIComponent(cfg.branch);
  const existing = await fetch(refUrl, { headers: githubHeaders(cfg) });
  if (existing.ok) return;
  if (existing.status !== 404) throw new Error('GitHub branch check failed: ' + existing.status);
  const base = await fetch('https://api.github.com/repos/' + cfg.repo + '/git/ref/heads/' + encodeURIComponent(process.env.BACKUP_GH_BASE || 'main'), { headers: githubHeaders(cfg) });
  if (!base.ok) throw new Error('GitHub base branch missing: ' + base.status);
  const baseData = await base.json();
  const created = await fetch('https://api.github.com/repos/' + cfg.repo + '/git/refs', {
    method: 'POST',
    headers: githubHeaders(cfg, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ ref: 'refs/heads/' + cfg.branch, sha: baseData.object.sha })
  });
  if (!created.ok && created.status !== 422) throw new Error('GitHub branch create failed: ' + created.status);
}

async function githubRead(cfg) {
  if (!cfg.token) return null;
  const res = await fetch('https://api.github.com/repos/' + cfg.repo + '/contents/' + apiPath(cfg) + '?ref=' + encodeURIComponent(cfg.branch), {
    headers: githubHeaders(cfg)
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error('GitHub read failed: ' + res.status);
  return res.json();
}

/** Save an encrypted copy of the backup into the GitHub repo. */
async function pushBackupToGitHub(reason = 'Automatic') {
  const cfg = githubConfig();
  if (!cfg.token) return { ok: false, reason: 'no-token' };
  if (!backupKey()) return { ok: false, reason: 'no-key' };
  if (githubBusy) return { ok: false, reason: 'busy' };
  githubBusy = true;
  try {
    await ensureBranch(cfg);
    const plain = canonicalBackup();
    const existing = await githubRead(cfg);
    if (existing && existing.content) {
      try {
        const old = decryptBuffer(Buffer.from(existing.content, 'base64'));
        let oldCopy = JSON.parse(old.toString('utf8'));
        delete oldCopy.exported_at;
        if (Buffer.from(JSON.stringify(oldCopy)).equals(plain)) {
          return { ok: true, changed: false };
        }
      } catch {
        /* old or unreadable file: replace it */
      }
    }
    const body = {
      message: 'Backup ' + new Date().toISOString() + ' (' + reason + ')',
      content: encryptBuffer(plain).toString('base64'),
      branch: cfg.branch
    };
    if (existing && existing.sha) body.sha = existing.sha;
    const res = await fetch('https://api.github.com/repos/' + cfg.repo + '/contents/' + apiPath(cfg), {
      method: 'PUT',
      headers: githubHeaders(cfg, { 'Content-Type': 'application/json' }),
      body: JSON.stringify(body)
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error('GitHub write failed: ' + res.status + ' ' + text.slice(0, 120));
    }
    return { ok: true, changed: true };
  } catch (err) {
    console.error('[backup] GitHub push failed:', err.message);
    return { ok: false, reason: err.message };
  } finally {
    githubBusy = false;
  }
}

/** Download + decrypt the GitHub copy and put it back into the database. */
async function restoreFromGitHub() {
  const cfg = githubConfig();
  let raw;
  if (cfg.token) {
    const file = await githubRead(cfg);
    if (!file || !file.content) throw new Error('No backup stored in GitHub yet');
    raw = Buffer.from(file.content, 'base64');
  } else {
    const url = 'https://raw.githubusercontent.com/' + cfg.repo + '/' + encodeURIComponent(cfg.branch) + '/' + apiPath(cfg);
    const res = await fetch(url, { headers: { 'User-Agent': 'little-lantern' } });
    if (!res.ok) throw new Error('GitHub backup not found: ' + res.status);
    raw = Buffer.from(await res.arrayBuffer());
  }
  let plain;
  try {
    plain = decryptBuffer(raw);
  } catch {
    plain = raw; // allow a plain JSON file if someone put one there
  }
  return restoreFromJson(JSON.parse(plain.toString('utf8')));
}

/* ------------------------------ telegram ---------------------------- */

let lastAutoHash = null;

/** Every tick: save a copy only when the data actually changed. */
function autoBackupTick(reason = '30-second auto') {
  try {
    const buf = canonicalBackup();
    const hash = crypto.createHash('sha256').update(buf).digest('hex');
    if (hash === lastAutoHash) return { ok: true, changed: false };
    lastAutoHash = hash;
    writeSnapshot();
    pushBackupToGitHub(reason).catch(() => {});
    return { ok: true, changed: true };
  } catch (err) {
    console.error('[backup] auto tick failed:', err.message);
    return { ok: false, reason: err.message };
  }
}

function hasData() {
  try {
    const row = db
      .prepare("SELECT (SELECT COUNT(*) FROM signups) + (SELECT COUNT(*) FROM claims) + (SELECT COUNT(*) FROM marketers) AS c")
      .get();
    return Boolean(row && row.c > 0);
  } catch {
    return false;
  }
}

/** Encrypted backup bytes, safe to serve over a public link. */
function encryptedBackupBuffer() {
  return encryptBuffer(backupBuffer());
}

function stamp() {
  return new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
}

function sendTelegramBackup(reason = 'Automatic') {
  try {
    const telegram = require('./telegram');
    const buf = backupBuffer();
    writeSnapshot();
    pushBackupToGitHub(reason).catch(() => {});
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
  autoBackupTick,
  noteRestore,
  getLastRestore,
  encryptedBackupBuffer,
  hasData,
  githubConfig,
  githubEnabled,
  pushBackupToGitHub,
  restoreFromGitHub,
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
