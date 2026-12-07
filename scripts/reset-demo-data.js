'use strict';

/**
 * Clear demo/test data but keep the site configuration:
 * staff accounts, destinations and their translations survive.
 *
 *   npm run demo:reset
 */

const fs = require('node:fs');
const path = require('node:path');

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

const { db, GIFT_DIR, audit } = require('../src/db');

const counts = {};
const one = (sql) => db.prepare(sql).get().c;

counts.events = one('SELECT COUNT(*) AS c FROM claim_events');
counts.claims = one('SELECT COUNT(*) AS c FROM claims');
counts.messages = one('SELECT COUNT(*) AS c FROM support_messages');
counts.audit = one('SELECT COUNT(*) AS c FROM audit_log');
counts.sessions = one('SELECT COUNT(*) AS c FROM sessions');
counts.attempts = one('SELECT COUNT(*) AS c FROM login_attempts');

db.exec(`
  DELETE FROM claim_events;
  DELETE FROM claims;
  DELETE FROM support_messages;
  DELETE FROM audit_log;
  DELETE FROM sessions;
  DELETE FROM login_attempts;
`);

let removedFiles = 0;
if (fs.existsSync(GIFT_DIR)) {
  for (const name of fs.readdirSync(GIFT_DIR)) {
    fs.unlinkSync(path.join(GIFT_DIR, name));
    removedFiles++;
  }
}

audit({ action: 'system.demo_reset', detail: JSON.stringify(counts) });

console.log('\nDemo data cleared.');
console.log(`  claims removed:          ${counts.claims}`);
console.log(`  events removed:          ${counts.events}`);
console.log(`  support messages removed: ${counts.messages}`);
console.log(`  audit rows removed:      ${counts.audit}`);
console.log(`  uploaded files removed:  ${removedFiles}`);
console.log('\nKept: staff accounts, destinations, translations, settings.\n');
