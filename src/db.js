'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const GIFT_DIR = path.join(DATA_DIR, 'gifts');

let _db = null;
let _mode = 'node';

function wrapNodeDb(nodeDb) {
  return {
    _mode: 'node',
    exec(sql) { nodeDb.exec(sql); },
    prepare(sql) {
      const stmt = nodeDb.prepare(sql);
      return {
        get(...args) { return stmt.get(...args); },
        all(...args) { return stmt.all(...args); },
        run(...args) { return stmt.run(...args); }
      };
    }
  };
}

function wrapD1(d1) {
  const wrapStmt = (stmt) => ({
    async get(...args) { return await stmt.bind(...args).first(); },
    async all(...args) { const r = await stmt.bind(...args).all(); return (r && r.results) || []; },
    async run(...args) { return await stmt.bind(...args).run(); }
  });
  return {
    _mode: 'd1',
    async exec(sql) { await d1.exec(sql); },
    prepare(sql) { return wrapStmt(d1.prepare(sql)); }
  };
}

function initNodeDb() {
  if (_db) return _db;
  const { DatabaseSync } = require('node:sqlite');
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(GIFT_DIR, { recursive: true });
  const nodeDb = new DatabaseSync(path.join(DATA_DIR, 'app.db'));
  nodeDb.exec('PRAGMA journal_mode = WAL;');
  nodeDb.exec('PRAGMA foreign_keys = ON;');
  nodeDb.exec('PRAGMA busy_timeout = 5000;');
  _db = wrapNodeDb(nodeDb);
  _mode = 'node';
  return _db;
}

function initD1(d1) {
  _db = wrapD1(d1);
  _mode = 'd1';
  return _db;
}

function getDb() {
  if (_db) return _db;
  return initNodeDb();
}

function isD1() { return _mode === 'd1'; }

const db = new Proxy({}, {
  get(_, prop) {
    const real = getDb();
    const v = real[prop];
    if (typeof v === 'function') return v.bind(real);
    return v;
  }
});



// --- schema (node local only; D1 uses schema.sql) ---
function initSchema() {
  if (_mode === 'd1') return;
  const d = getDb();
  d.exec(`
CREATE TABLE IF NOT EXISTS staff (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  salt          TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'support',
  last_login    TEXT,
  created_at    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id         TEXT PRIMARY KEY,
  staff_id   INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  csrf       TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  ip         TEXT,
  ua         TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS login_attempts (
  id  INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL,
  ts  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_login_attempts ON login_attempts(key, ts);
CREATE TABLE IF NOT EXISTS destinations (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  country_code TEXT NOT NULL UNIQUE,
  flag         TEXT NOT NULL DEFAULT '',
  eligible     INTEGER NOT NULL DEFAULT 1,
  sort_order   INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS destination_translations (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  destination_id INTEGER NOT NULL REFERENCES destinations(id) ON DELETE CASCADE,
  locale         TEXT NOT NULL,
  name           TEXT NOT NULL,
  blurb          TEXT NOT NULL DEFAULT '',
  cities         TEXT NOT NULL DEFAULT '',
  UNIQUE (destination_id, locale)
);
CREATE TABLE IF NOT EXISTS claims (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  ref            TEXT NOT NULL UNIQUE,
  token_hash     TEXT NOT NULL UNIQUE,
  token_enc      TEXT,
  destination_id INTEGER REFERENCES destinations(id),
  family_name    TEXT,
  phone          TEXT,
  city           TEXT,
  locale         TEXT NOT NULL DEFAULT 'en',
  status         TEXT NOT NULL DEFAULT 'reserved',
  gift_path      TEXT,
  gift_note      TEXT,
  created_at     TEXT NOT NULL,
  expires_at     TEXT,
  claimed_at     TEXT,
  updated_at     TEXT NOT NULL,
  created_by     INTEGER REFERENCES staff(id)
);
CREATE INDEX IF NOT EXISTS idx_claims_status ON claims(status);
CREATE TABLE IF NOT EXISTS claim_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  claim_id   INTEGER NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  status     TEXT NOT NULL,
  note       TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS support_messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT,
  email      TEXT,
  message    TEXT NOT NULL,
  locale     TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS translations (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  locale TEXT NOT NULL,
  key    TEXT NOT NULL,
  value  TEXT NOT NULL,
  UNIQUE (locale, key)
);
CREATE TABLE IF NOT EXISTS audit_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  staff_id   INTEGER,
  action     TEXT NOT NULL,
  entity     TEXT,
  entity_id  TEXT,
  detail     TEXT,
  ip         TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log(created_at DESC);
CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`);

  // additive migrations (node only; D1 schema.sql already includes)
  const cols = (table) => new Set(d.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
  const addColumn = (table, col, def) => { if (!cols(table).has(col)) d.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`); };
  addColumn('support_messages', 'channel', "TEXT NOT NULL DEFAULT 'web'");
  addColumn('support_messages', 'handle', 'TEXT');
  addColumn('support_messages', 'direction', "TEXT NOT NULL DEFAULT 'in'");
  addColumn('support_messages', 'staff_id', 'INTEGER');
  addColumn('support_messages', 'status', "TEXT NOT NULL DEFAULT 'new'");
  addColumn('claims', 'email', 'TEXT');
  addColumn('claims', 'email_optout', 'INTEGER NOT NULL DEFAULT 0');
  addColumn('claims', 'optout_token', 'TEXT');
  addColumn('claims', 'tracking_number', 'TEXT');
  addColumn('claims', 'tracking_carrier', 'TEXT');
  addColumn('claims', 'tracking_url', 'TEXT');
  addColumn('claims', 'tracking_status', 'TEXT');
  addColumn('claims', 'tracking_note', 'TEXT');
  addColumn('claims', 'gift_preference', 'TEXT');
  addColumn('claims', 'tracking_location', 'TEXT');
  addColumn('claims', 'tracking_eta', 'TEXT');
  addColumn('claims', 'tracking_updated_at', 'TEXT');
  addColumn('claims', 'tracking_code', 'TEXT');
  for (const sql of [
`CREATE TABLE IF NOT EXISTS emails (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  claim_id   INTEGER REFERENCES claims(id),
  kind       TEXT NOT NULL DEFAULT 'direct',
  to_name    TEXT,
  to_email   TEXT NOT NULL,
  subject    TEXT NOT NULL,
  body       TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'pending',
  error      TEXT,
  provider   TEXT,
  staff_id   INTEGER REFERENCES staff(id),
  created_at TEXT NOT NULL,
  sent_at    TEXT
)`,
`CREATE INDEX IF NOT EXISTS idx_emails_created ON emails(created_at DESC)`,
`CREATE INDEX IF NOT EXISTS idx_emails_to ON emails(to_email)`,
`CREATE TABLE IF NOT EXISTS visits (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  visitor_id   TEXT,
  ip           TEXT,
  country_code TEXT,
  country_name TEXT,
  flag         TEXT,
  city         TEXT,
  region       TEXT,
  timezone     TEXT,
  path         TEXT,
  referrer     TEXT,
  user_agent   TEXT,
  locale       TEXT,
  created_at   TEXT NOT NULL
)`,
`CREATE INDEX IF NOT EXISTS idx_visits_created ON visits(created_at)`,
`CREATE INDEX IF NOT EXISTS idx_visits_visitor ON visits(visitor_id)`
  ]) { try { d.exec(sql); } catch {} }
  try { d.exec(`
CREATE TABLE IF NOT EXISTS signups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ref TEXT NOT NULL UNIQUE,
  name TEXT,
  phone TEXT,
  email TEXT,
  city TEXT,
  country TEXT,
  locale TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  verify_code TEXT,
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_signups_status ON signups(status);
CREATE INDEX IF NOT EXISTS idx_signups_ref ON signups(ref);
`); } catch {}
  try {
    const colsS = (table) => new Set(d.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
    const addS = (table, col, def) => { if (!colsS(table).has(col)) d.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`); };
    addS('signups','gift_path','TEXT');
    addS('signups','gift_note','TEXT');
    addS('signups','approved_at','TEXT');
    addS('signups','password_salt','TEXT');
    addS('signups','password_hash','TEXT');
    addS('signups','id_type','TEXT');
    addS('signups','id_value','TEXT');
    addS('signups','ref_code','TEXT');
    addS('signups','marketer_id','INTEGER');
    addS('signups','referral_type','TEXT');
    addS('signups','session_version','INTEGER NOT NULL DEFAULT 0');
    addS('signups','delivery_date','TEXT');
    addS('signups','delivery_location','TEXT');
    addS('signups','delivery_note','TEXT');
    addS('signups','admin_progress','TEXT');
    addS('signups','tracking_number','TEXT');
    addS('signups','tracking_carrier','TEXT');
    addS('signups','tracking_status','TEXT');
    addS('signups','tracking_link','TEXT');
    addS('signups','tracking_note','TEXT');
    addS('signups','tracking_eta','TEXT');
    addS('signups','cargo_type','TEXT');
    addS('signups','shipment_weight','TEXT');
    addS('signups','destination','TEXT');
    addS('signups','charges','TEXT');
    addS('signups','payment_status','TEXT');
    addS('signups','invoice_note','TEXT');
  } catch {}
  try {
    d.exec(`
CREATE TABLE IF NOT EXISTS marketers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT,
  phone TEXT,
  country TEXT,
  note TEXT,
  code TEXT NOT NULL UNIQUE,
  active INTEGER NOT NULL DEFAULT 1,
  clicks INTEGER NOT NULL DEFAULT 0,
  last_click_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_marketers_code ON marketers(code);
CREATE INDEX IF NOT EXISTS idx_signups_marketer ON signups(marketer_id);
`);
  } catch {}
  // Email is optional for legacy accounts but unique when present, because
  // members now log in with email + password.
  try {
    d.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_signups_email_unique ON signups(LOWER(email)) WHERE email IS NOT NULL AND trim(email) <> ''");
  } catch {
    try { d.exec("CREATE INDEX IF NOT EXISTS idx_signups_email ON signups(email)"); } catch {}
  }
  try {
    const row = d.prepare("SELECT value FROM settings WHERE key='signups_open'").get();
    if (!row) d.prepare("INSERT OR IGNORE INTO settings(key,value) VALUES ('signups_open','1')").run();
  } catch {}
  // Keep the stored site name in step with the official business name.
  try {
    const row = d.prepare("SELECT value FROM settings WHERE key='site_name'").get();
    const legacy = !row || row.value === 'Little Lantern' || row.value === 'LittleLantern';
    if (legacy) {
      d.prepare(
        "INSERT INTO settings(key,value) VALUES ('site_name','Little Lantern Gifting Cargo') " +
          "ON CONFLICT(key) DO UPDATE SET value='Little Lantern Gifting Cargo'"
      ).run();
    }
  } catch {}
  // Same for the giveaway post that used the old short brand name.
  try {
    d.prepare(
      "UPDATE settings SET value='Little Lantern Gifting Cargo gift package' " +
        "WHERE key='give3_title' AND value IN ('Little Lantern gift package','LittleLantern gift package')"
    ).run();
  } catch {}
  // fill optout tokens
  try {
    const missing = d.prepare('SELECT id FROM claims WHERE optout_token IS NULL').all();
    if (missing.length) {
      for (const row of missing) d.prepare('UPDATE claims SET optout_token = ? WHERE id = ?').run(crypto.randomBytes(18).toString('base64url'), row.id);
    }
  } catch {}
}

initNodeDb();
initSchema();
function ensureVN(){
  try {
    const d=_db || initNodeDb();
    const vnFlag = String.fromCodePoint(0x1F1FB, 0x1F1F3);
    const exists = d.prepare("SELECT id FROM destinations WHERE country_code='VN'").get();
    if (exists) {
      d.prepare("UPDATE destinations SET flag=? WHERE country_code='VN' AND (flag IS NULL OR flag='' OR flag LIKE '%?%')").run(vnFlag);
      return;
    }
    const info=d.prepare("INSERT INTO destinations (country_code, flag, eligible, sort_order) VALUES ('VN',?,1,5)").run(vnFlag);
    const id=Number(info.lastInsertRowid);
    const rows=[
      ['en','Vietnam','Free personalised gifts for families in Vietnam. No fees to the family.','Ho Chi Minh City, Hanoi'],
      ['th','เวียดนาม','ของขวัญส่วนตัวฟรีสำหรับครอบครัวในเวียดนาม ไม่มีค่าใช้จ่ายสำหรับครอบครัว','โฮจิมินห์, ฮานอย'],
      ['ms','Vietnam','Hadiah peribadi percuma untuk keluarga di Vietnam. Tiada bayaran untuk keluarga.','Ho Chi Minh City, Hanoi'],
      ['my','ဗီယက်နမ်','ဗီယက်နမ်ရှိ မိသားစုများအတွက် အခမဲ့ ကိုယ်ပိုင်လက်ဆောင်များ။ မိသားစုအတွက် ကြေးမရှိပါ။','ဟိုချီမင်းစီးတီး၊ ဟနွိုင်း'],
      ['id','Vietnam','Hadiah personal gratis untuk keluarga di Vietnam. Tanpa biaya untuk keluarga.','Kota Ho Chi Minh, Hanoi']
    ];
    for(const [loc,name,blurb,cities] of rows){
      d.prepare("INSERT INTO destination_translations (destination_id, locale, name, blurb, cities) VALUES (?,?,?,?,?)").run(id,loc,name,blurb,cities);
    }
  } catch {}
}
ensureVN();
/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

const now = () => new Date().toISOString();

async function getSetting(key, fallback = null) {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

async function setSetting(key, value) {
  await db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, String(value));
}

async function audit({ staffId = null, action, entity = null, entityId = null, detail = null, ip = null }) {
  await db.prepare(
    `INSERT INTO audit_log (staff_id, action, entity, entity_id, detail, ip, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(staffId, action, entity, entityId === null ? null : String(entityId), detail, ip, now());
}

/* ------------------------------------------------------------------ *
 * Seed destinations
 * ------------------------------------------------------------------ */

const SEED_DESTINATIONS = [
  {
    code: 'TH', flag: 'ðŸ‡¹ðŸ‡­', order: 1,
    names: { en: 'Thailand', th: 'à¸›à¸£à¸°à¹€à¸—à¸¨à¹„à¸—à¸¢', ms: 'Thailand', id: 'Thailand', my: 'á€‘á€­á€¯á€„á€ºá€¸á€”á€­á€¯á€„á€ºá€„á€¶' },
    cities: {
      en: 'Bangkok, Chiang Mai',
      th: 'à¸à¸£à¸¸à¸‡à¹€à¸—à¸žà¸¯, à¹€à¸Šà¸µà¸¢à¸‡à¹ƒà¸«à¸¡à¹ˆ',
      ms: 'Bangkok, Chiang Mai',
      id: 'Bangkok, Chiang Mai',
      my: 'á€˜á€”á€ºá€€á€±á€¬á€€á€ºáŠ á€á€»á€„á€ºá€¸á€™á€­á€¯á€„á€º'
    }
  },
  {
    code: 'MY', flag: 'ðŸ‡²ðŸ‡¾', order: 2,
    names: { en: 'Malaysia', th: 'à¸¡à¸²à¹€à¸¥à¹€à¸‹à¸µà¸¢', ms: 'Malaysia', id: 'Malaysia', my: 'á€™á€œá€±á€¸á€›á€¾á€¬á€¸' },
    cities: {
      en: 'Kuala Lumpur, Penang',
      th: 'à¸à¸±à¸§à¸¥à¸²à¸¥à¸±à¸¡à¹€à¸›à¸­à¸£à¹Œ, à¸›à¸µà¸™à¸±à¸‡',
      ms: 'Kuala Lumpur, Pulau Pinang',
      id: 'Kuala Lumpur, Penang',
      my: 'á€€á€½á€¬á€œá€¬á€œá€™á€ºá€•á€°áŠ á€•á€®á€”á€”á€º'
    }
  },
  {
    code: 'MM', flag: 'ðŸ‡²ðŸ‡²', order: 3,
    names: { en: 'Myanmar', th: 'à¹€à¸¡à¸µà¸¢à¸™à¸¡à¸²', ms: 'Myanmar', id: 'Myanmar', my: 'á€™á€¼á€”á€ºá€™á€¬' },
    cities: {
      en: 'Yangon, Mandalay',
      th: 'à¸¢à¹ˆà¸²à¸‡à¸à¸¸à¹‰à¸‡, à¸¡à¸±à¸“à¸‘à¸°à¹€à¸¥à¸¢à¹Œ',
      ms: 'Yangon, Mandalay',
      id: 'Yangon, Mandalay',
      my: 'á€›á€”á€ºá€€á€¯á€”á€ºáŠ á€™á€”á€¹á€á€œá€±á€¸'
    }
  },
  {
    code: 'ID', flag: 'ðŸ‡®ðŸ‡©', order: 4,
    names: { en: 'Indonesia', th: 'à¸­à¸´à¸™à¹‚à¸”à¸™à¸µà¹€à¸‹à¸µà¸¢', ms: 'Indonesia', id: 'Indonesia', my: 'á€¡á€„á€ºá€’á€­á€¯á€”á€®á€¸á€›á€¾á€¬á€¸' },
    cities: {
      en: 'Jakarta, Surabaya',
      th: 'à¸ˆà¸²à¸à¸²à¸£à¹Œà¸•à¸², à¸ªà¸¸à¸£à¸²à¸šà¸²à¸¢à¸²',
      ms: 'Jakarta, Surabaya',
      id: 'Jakarta, Surabaya',
      my: 'á€‚á€»á€€á€¬á€á€¬áŠ á€†á€°á€›á€¬á€˜á€¬á€šá€¬'
    }
  }
];

function seedDestinations() {
  const insertDest = db.prepare(
    'INSERT INTO destinations (country_code, flag, eligible, sort_order) VALUES (?, ?, 1, ?)'
  );
  const insertTr = db.prepare(
    `INSERT INTO destination_translations (destination_id, locale, name, blurb, cities)
     VALUES (?, ?, ?, ?, ?)`
  );

  for (const d of SEED_DESTINATIONS) {
    const exists = db.prepare('SELECT id FROM destinations WHERE country_code = ?').get(d.code);
    if (exists) continue;
    const res = insertDest.run(d.code, d.flag, d.order);
    const id = Number(res.lastInsertRowid);
    for (const locale of ['en', 'th', 'ms', 'my', 'id']) {
      insertTr.run(id, locale, d.names[locale] || d.names.en, '', d.cities[locale] || d.cities.en);
    }
  }
}

/* ------------------------------------------------------------------ *
 * Claim helpers
 * ------------------------------------------------------------------ */

const REF_ALPHABET = 'ACDEFGHJKLMNPQRTUVWXY34679';

function newRef() {
  let out = 'LL-';
  for (let i = 0; i < 6; i++) {
    out += REF_ALPHABET[crypto.randomInt(0, REF_ALPHABET.length)];
  }
  return out;
}

function newToken() {
  return crypto.randomBytes(18).toString('base64url');
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

/* ------------------------------------------------------------------ *
 * Token custody
 *
 * Claim links are looked up by SHA-256 hash. To let an admin re-open a
 * claim link later, the raw token is stored encrypted with AES-256-GCM
 * under a key kept outside the database (data/secret.key). A stolen
 * copy of app.db alone is therefore not enough to use the links.
 * ------------------------------------------------------------------ */

function loadSecretKey() {
  const file = path.join(DATA_DIR, 'secret.key');
  if (fs.existsSync(file)) {
    const hex = fs.readFileSync(file, 'utf8').trim();
    if (hex.length === 64) return Buffer.from(hex, 'hex');
  }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(file, key.toString('hex'), { mode: 0o600 });
  return key;
}

const SECRET_KEY = loadSecretKey();

function encryptToken(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', SECRET_KEY, iv);
  const ciphertext = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ciphertext]).toString('base64url');
}

function decryptToken(payload) {
  try {
    const raw = Buffer.from(String(payload), 'base64url');
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const ciphertext = raw.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', SECRET_KEY, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

function addEvent(claimId, status, note = null) {
  db.prepare(
    'INSERT INTO claim_events (claim_id, status, note, created_at) VALUES (?, ?, ?, ?)'
  ).run(claimId, status, note, now());
}

seedDestinations();

module.exports = {
  db,
  ROOT,
  DATA_DIR,
  GIFT_DIR,
  now,
  getSetting,
  setSetting,
  audit,
  newRef,
  newToken,
  hashToken,
  encryptToken,
  decryptToken,
  addEvent
};

