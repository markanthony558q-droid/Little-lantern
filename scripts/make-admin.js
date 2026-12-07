'use strict';

/**
 * Create or reset an admin account.
 *
 *   npm run admin:reset -- --email you@example.com --password "something long"
 *
 * With no arguments it generates a strong password for the default email.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function loadEnv() {
  const file = path.join(__dirname, '..', '.env');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line || line.trim().startsWith('#')) continue;
    const m = /^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (!m) continue;
    let value = m[2].replace(/^["']|["']$/g, '');
    if (process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
}
loadEnv();

const { db, now, audit } = require('../src/db');
const auth = require('../src/auth');

function arg(name, fallback = null) {
  const idx = process.argv.indexOf(`--${name}`);
  if (idx === -1) return fallback;
  return process.argv[idx + 1] || fallback;
}

const email = String(arg('email', process.env.ADMIN_EMAIL || 'admin@littlelantern.local')).toLowerCase();
const password = arg('password', '') || crypto.randomBytes(12).toString('base64url');
const role = String(arg('role', 'superadmin'));

const { salt, hash } = auth.hashPassword(password);
const existing = db.prepare('SELECT id FROM staff WHERE email = ?').get(email);

if (existing) {
  db.prepare('UPDATE staff SET password_hash = ?, salt = ?, role = ? WHERE id = ?').run(hash, salt, role, existing.id);
  console.log(`\nPassword reset for ${email} (role: ${role}).`);
} else {
  db.prepare(
    'INSERT INTO staff (email, password_hash, salt, role, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run(email, hash, salt, role, now());
  console.log(`\nAdmin created: ${email} (role: ${role}).`);
}

audit({ action: existing ? 'staff.password_reset' : 'staff.create', entity: 'staff', entityId: email });

console.log(`  Password: ${password}`);
console.log('  Save it now — it is not stored anywhere in plain text.\n');
