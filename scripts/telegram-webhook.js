'use strict';

/**
 * Register the Telegram webhook with the deployed URL.
 *
 *   1. Deploy the site (or expose it with a tunnel) so it has a public
 *      HTTPS URL, e.g. https://littlelantern.workers.dev
 *   2. Set BASE_URL and TELEGRAM_WEBHOOK_SECRET in .env
 *   3. npm run telegram:webhook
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
    const value = m[2].replace(/^["']|["']$/g, '');
    if (process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
}
loadEnv();

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const BASE_URL = (process.env.BASE_URL || '').replace(/\/+$/, '');
let secret = process.env.TELEGRAM_WEBHOOK_SECRET || '';

if (!TOKEN) {
  console.error('TELEGRAM_BOT_TOKEN is not set in .env');
  process.exit(1);
}
if (!BASE_URL || !/^https:\/\//.test(BASE_URL)) {
  console.error('BASE_URL must be a public https:// URL (Telegram will not call http://localhost).');
  process.exit(1);
}
if (!secret) {
  secret = crypto.randomBytes(16).toString('base64url');
  console.log(`Generated TELEGRAM_WEBHOOK_SECRET: ${secret}`);
  console.log('Add it to .env so the server accepts the webhook.\n');
}

async function main() {
  const url = `${BASE_URL}/telegram/webhook/${secret}`;
  const res = await fetch(`https://api.telegram.org/bot${TOKEN}/setWebhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url,
      allowed_updates: ['message', 'callback_query'],
      drop_pending_updates: false
    })
  });
  const data = await res.json();
  console.log(JSON.stringify(data, null, 2));
  if (data.ok) {
    console.log(`\nWebhook set to: ${url}`);
    console.log('Message your bot with /start to test the menu.');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
