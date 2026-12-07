'use strict';

/**
 * Seed realistic demo data so the admin console and claim pages have
 * something to look at.
 *
 *   npm run demo:seed
 *   npm run demo:reset     # remove it all again
 *
 * The seeded card image is generated here (a red/gold gradient with a
 * lantern), so nothing is copied from anywhere and no assets ship with
 * the repo.
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const optoutToken = () => crypto.randomBytes(18).toString('base64url');

function loadEnv() {
  const file = path.join(__dirname, '..', '.env');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line || line.trim().startsWith('#')) continue;
    const m = /^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (!m) continue;
    const value = m[2].replace(/^["']|["']$/g, '');
    if (process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
}
loadEnv();

const {
  db,
  GIFT_DIR,
  now,
  audit,
  newRef,
  newToken,
  hashToken,
  encryptToken,
  addEvent
} = require('../src/db');

/* ------------------------------------------------------------------ *
 * Tiny PNG writer (no dependencies)
 * ------------------------------------------------------------------ */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgb) {
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    rgb.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

function makeCardPng(width = 960, height = 640) {
  const rgb = Buffer.alloc(width * height * 3);

  const top = [0x8f, 0x1d, 0x16];
  const bottom = [0x4d, 0x0f, 0x0b];
  const gold = [0xd9, 0xa4, 0x41];
  const glow = [0xff, 0xc9, 0x6b];

  const cx = width / 2;
  const cy = height / 2;
  const radius = Math.min(width, height) * 0.22;

  for (let y = 0; y < height; y++) {
    const t = y / (height - 1);
    for (let x = 0; x < width; x++) {
      let r = top[0] + (bottom[0] - top[0]) * t;
      let g = top[1] + (bottom[1] - top[1]) * t;
      let b = top[2] + (bottom[2] - top[2]) * t;

      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.sqrt(dx * dx + dy * dy);

      // warm halo around the lantern
      can: {
        if (dist < radius * 2.6) {
          const strength = Math.pow(1 - dist / (radius * 2.6), 2.4) * 0.55;
          r = r + (glow[0] - r) * strength;
          g = g + (glow[1] - g) * strength;
          b = b + (glow[2] - b) * strength;
        }
      }

      // lantern body: gold ring
      const ring = Math.abs(dist - radius);
      if (ring < 4) {
        const a = 1 - ring / 4;
        r = r + (gold[0] - r) * a;
        g = g + (gold[1] - g) * a;
        b = b + (gold[2] - b) * a;
      }

      // vertical ribs
      if (dist < radius && Math.abs(Math.abs(dx) - radius * 0.45) < 2.2) {
        r = r * 0.72 + gold[0] * 0.28;
        g = g * 0.72 + gold[1] * 0.28;
        b = b * 0.72 + gold[2] * 0.28;
      }

      // horizontal ribs
      if (dist < radius && Math.abs(Math.abs(dy) - radius * 0.42) < 2.2) {
        r = r * 0.72 + gold[0] * 0.28;
        g = g * 0.72 + gold[1] * 0.28;
        b = b * 0.72 + gold[2] * 0.28;
      }

      // hanging cord above
      if (Math.abs(dx) < 2 && y < cy - radius - 6 && y > cy - radius - 70) {
        r = gold[0];
        g = gold[1];
        b = gold[2];
      }

      // thin gold border
      if (x < 10 || y < 10 || x > width - 11 || y > height - 11) {
        r = gold[0] * 0.85 + r * 0.15;
        g = gold[1] * 0.85 + g * 0.15;
        b = gold[2] * 0.85 + b * 0.15;
      }

      const i = (y * width + x) * 3;
      rgb[i] = Math.max(0, Math.min(255, Math.round(r)));
      rgb[i + 1] = Math.max(0, Math.min(255, Math.round(g)));
      rgb[i + 2] = Math.max(0, Math.min(255, Math.round(b)));
    }
  }

  return encodePng(width, height, rgb);
}

/* ------------------------------------------------------------------ *
 * Seed
 * ------------------------------------------------------------------ */

const destId = (code) => {
  const row = db.prepare('SELECT id FROM destinations WHERE UPPER(country_code) = ?').get(code);
  return row ? row.id : null;
};

const SAMPLES = [
  {
    country: 'TH',
    family: 'Nok Chaiyaporn',
    phone: '+66 81 234 5678',
    email: 'nok.chaiyaporn@example.com',
    city: 'Bangkok',
    locale: 'th',
    status: 'card_ready',
    gift: true,
    note: 'Happy New Year from England — wishing your family a warm and peaceful year.'
  },
  {
    country: 'MY',
    family: 'Aisyah Rahman',
    phone: '+60 12 345 6789',
    email: 'aisyah.rahman@example.com',
    city: 'Kuala Lumpur',
    locale: 'ms',
    status: 'claimed',
    gift: false
  },
  {
    country: 'MM',
    family: 'Aye Chan',
    phone: '+95 9 1234 5678',
    email: '',
    city: 'Yangon',
    locale: 'my',
    status: 'reserved',
    gift: false
  },
  {
    country: 'ID',
    family: 'Siti Rahmawati',
    phone: '+62 812 3456 7890',
    email: 'siti.rahmawati@example.com',
    city: 'Jakarta',
    locale: 'id',
    status: 'delivered',
    gift: true,
    note: 'Terima kasih — semoga tahun baru ini membawa kebahagiaan untuk keluarga Anda.'
  }
];

function seed() {
  const existing = db.prepare('SELECT COUNT(*) AS c FROM claims').get().c;
  if (existing > 0) {
    console.log(`\nThere are already ${existing} claims. Run "npm run demo:reset" first if you want a clean seed.\n`);
    return;
  }

  const cardFile = 'sample-card.png';
  fs.writeFileSync(path.join(GIFT_DIR, cardFile), makeCardPng());

  const insertClaim = db.prepare(
    `INSERT INTO claims (ref, token_hash, token_enc, destination_id, family_name, phone, email, city, locale,
                         status, gift_path, gift_note, optout_token, created_at, expires_at, claimed_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );

  const nowIso = now();
  const expires = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString();
  const links = [];

  for (const s of SAMPLES) {
    const ref = newRef();
    const token = newToken();

    const result = insertClaim.run(
      ref,
      hashToken(token),
      encryptToken(token),
      destId(s.country),
      s.family,
      s.phone,
      s.email || null,
      s.city,
      s.locale,
      s.status,
      s.gift ? cardFile : null,
      s.note || null,
      optoutToken(),
      nowIso,
      expires,
      s.status === 'reserved' ? null : nowIso,
      nowIso
    );

    const id = Number(result.lastInsertRowid);
    addEvent(id, 'reserved', null);
    if (s.status !== 'reserved') addEvent(id, 'claimed', null);
    if (s.status === 'card_ready' || s.status === 'delivered') addEvent(id, 'card_ready', null);
    if (s.status === 'delivered') addEvent(id, 'delivered', 'Handed over in person.');

    links.push({ ref, family: s.family, country: s.country, status: s.status, token });
  }

  const insertMessage = db.prepare(
    `INSERT INTO support_messages (name, email, message, locale, channel, handle, direction, status, created_at)
     VALUES (?, ?, ?, ?, 'web', ?, 'in', 'new', ?)`
  );
  insertMessage.run(
    'Aisyah Rahman',
    'aisyah@example.com',
    'Hello — I received a link and just want to confirm it is really from you before I enter my details.',
    'ms',
    'aisyah@example.com',
    nowIso
  );
  insertMessage.run(
    'Siti Rahmawati',
    'siti@example.com',
    'Terima kasih, kartunya sudah saya lihat. Sangat indah. Apakah ini benar-benar gratis?',
    'id',
    'siti@example.com',
    nowIso
  );

  audit({ action: 'system.demo_seed', detail: `${links.length} claims, 2 messages` });

  const base = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/+$/, '');

  console.log('\nDemo data seeded.\n');
  for (const l of links) {
    console.log(`  ${l.country}  ${l.status.padEnd(10)} ${l.family}`);
    console.log(`       ${base}/g/${l.token}\n`);
  }
  console.log('  Agent login: ' + base + '/admin');
  console.log('  2 support messages are waiting in the admin inbox.\n');
  console.log('  Remove everything with: npm run demo:reset\n');
}

seed();
