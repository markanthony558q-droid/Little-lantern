'use strict';

/**
 * Outbound email, free tier, no npm dependencies.
 *
 * Providers (first configured wins):
 *   brevo   — 300 messages/day free, and it accepts a *verified sender
 *             address*, so it works without owning a domain. Recommended.
 *   resend  — 3,000/month free, but requires a verified domain.
 *   console — no provider configured: messages are written to the log and
 *             to the outbox so you can see exactly what would have gone out.
 *
 * Inbound replies need an MX record, which needs a domain. Until then every
 * message carries a Reply-To you control and a one-tap WhatsApp link, and
 * the site's support form is the route that lands back in this inbox.
 */

const crypto = require('node:crypto');

const { db, now } = require('./db');

const BASE_URL = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/+$/, '');
const DEFAULT_SITE = 'Little Lantern Gifting Cargo';
const legacyNames = new Set(['Little Lantern', 'LittleLantern']);
const envSite = String(process.env.SITE_NAME || '').trim();
const SITE = !envSite || legacyNames.has(envSite) ? DEFAULT_SITE : envSite;
const FROM = process.env.EMAIL_FROM || `${DEFAULT_SITE} <no-reply@localhost>`;
const REPLY_TO = process.env.EMAIL_REPLY_TO || process.env.SUPPORT_EMAIL || '';
const DAILY_CAP = Number(process.env.EMAIL_DAILY_CAP || 250);

function enabled() {
  return String(process.env.EMAIL_ENABLED || 'false').toLowerCase() === 'true';
}

function provider() {
  if (process.env.BREVO_API_KEY) return 'brevo';
  if (process.env.RESEND_API_KEY) return 'resend';
  return 'console';
}

function configured() {
  return enabled() && provider() !== 'console';
}

/** Human-readable reason the compose screen shows when it is off. */
function status() {
  if (!enabled()) return { on: false, provider: provider(), reason: 'EMAIL_ENABLED is false' };
  if (provider() === 'console') return { on: false, provider: 'console', reason: 'No BREVO_API_KEY or RESEND_API_KEY set' };
  return { on: true, provider: provider(), reason: '' };
}

function optoutToken() {
  return crypto.randomBytes(18).toString('base64url');
}

function optoutLink(claim) {
  return claim && claim.optout_token ? `${BASE_URL}/u/${claim.optout_token}` : `${BASE_URL}/support`;
}

function claimLink(claim) {
  // The short code is the credential; admin screens already print it.
  return claim && claim.ref ? `${BASE_URL}/g/${claim.ref}` : BASE_URL;
}

/* ------------------------------------------------------------------ *
 * Templates — plain HTML, inline styles (email clients ignore CSS files)
 * ------------------------------------------------------------------ */

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function paragraphs(text) {
  return String(text || '')
    .split(/\n{2,}/)
    .map((p) => `<p style="margin:0 0 16px;line-height:1.6">${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
    .join('');
}

function render({ subject, body, claim, whatsappLink }) {
  const name = claim && claim.family_name ? claim.family_name : '';
  const greeting = name ? `${escapeHtml(name)},` : 'Hello,';

  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:0;background:#f6efe4;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#2b1b14">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6efe4;padding:24px 12px">
<tr><td align="center">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#fffdf8;border-radius:14px;overflow:hidden;border:1px solid #eadfcd">
    <tr><td style="background:#8f1d16;padding:22px 26px;color:#f7e6c4">
      <div style="font-size:20px;font-weight:700;letter-spacing:.2px">🏮 ${escapeHtml(SITE)}</div>
      <div style="font-size:13px;opacity:.85;margin-top:4px">${escapeHtml(process.env.CAMPAIGN || '')}</div>
    </td></tr>
    <tr><td style="padding:26px">
      <p style="margin:0 0 16px;font-weight:600">${greeting}</p>
      ${paragraphs(body)}
      <table role="presentation" cellpadding="0" cellspacing="0" style="margin:24px 0 8px">
        <tr><td style="background:#d9a441;border-radius:10px">
          <a href="${escapeHtml(claimLink(claim))}" style="display:inline-block;padding:13px 22px;color:#3a1c05;font-weight:700;text-decoration:none">Open your card page</a>
        </td></tr>
      </table>
      <p style="margin:16px 0 0;font-size:13px;color:#6b5a4c">
        Your private code: <strong>${escapeHtml((claim && claim.ref) || '—')}</strong>
      </p>
      ${whatsappLink ? `<p style="margin:16px 0 0;font-size:13px;color:#6b5a4c">Prefer to chat? <a href="${escapeHtml(whatsappLink)}" style="color:#8f1d16">Message us on WhatsApp</a>.</p>` : ''}
    </td></tr>
    <tr><td style="padding:18px 26px;background:#fbf6ec;border-top:1px solid #eadfcd;font-size:12px;color:#6b5a4c;line-height:1.6">
      <strong style="color:#8f1d16">There is nothing to pay — ever.</strong>
      We never ask for a deposit, bank details, delivery charge or customs money.
      <br><br>
      You are receiving this because a card was reserved for your family.
      <a href="${escapeHtml(optoutLink(claim))}" style="color:#6b5a4c">Stop emailing me</a>.
    </td></tr>
  </table>
  <div style="max-width:560px;margin:14px auto 0;font-size:11px;color:#8a7868;text-align:center">
    ${escapeHtml(SITE)} · ${escapeHtml(BASE_URL)}
  </div>
</td></tr></table>
</body></html>`;

  const text = [
    name ? `${name},` : 'Hello,',
    '',
    String(body || ''),
    '',
    `Open your card page: ${claimLink(claim)}`,
    (claim && claim.ref) ? `Your private code: ${claim.ref}` : '',
    whatsappLink ? `Message us on WhatsApp: ${whatsappLink}` : '',
    '',
    'There is nothing to pay — ever.',
    `Stop emailing me: ${optoutLink(claim)}`
  ]
    .filter((l) => l !== null)
    .join('\n');

  return { html, text };
}

/* ------------------------------------------------------------------ *
 * Personalisation
 * ------------------------------------------------------------------ */

function fill(template, claim) {
  const name = String((claim && claim.family_name) || '').trim() || 'friend';
  const firstName = name.split(/\s+/)[0];
  const map = {
    '{name}': name,
    '{first_name}': firstName,
    '{city}': (claim && claim.city) || '',
    '{ref}': (claim && claim.ref) || '',
    '{link}': claimLink(claim),
    '{site}': SITE
  };
  return String(template || '').replace(/\{[a-z_]+\}/gi, (token) => (token in map ? map[token] : token));
}

/* ------------------------------------------------------------------ *
 * Providers
 * ------------------------------------------------------------------ */

async function sendBrevo({ to, subject, html, text, replyTo }) {
  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'api-key': process.env.BREVO_API_KEY,
      'content-type': 'application/json',
      accept: 'application/json'
    },
    body: JSON.stringify({
      sender: parseSender(FROM),
      to: [{ email: to }],
      subject,
      htmlContent: html,
      textContent: text,
      ...(replyTo ? { replyTo: { email: replyTo } } : {})
    }),
    signal: AbortSignal.timeout(20000)
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`Brevo ${res.status}: ${detail.slice(0, 300)}`);
  }
  return true;
}

async function sendResend({ to, subject, html, text, replyTo }) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      'content-type': 'application/json'
    },
    body: JSON.stringify({
      from: FROM,
      to: [to],
      subject,
      html,
      text,
      ...(replyTo ? { reply_to: replyTo } : {})
    }),
    signal: AbortSignal.timeout(20000)
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`Resend ${res.status}: ${detail.slice(0, 300)}`);
  }
  return true;
}

function parseSender(value) {
  const s = String(value || '').trim();
  const m = /^(.*)<([^>]+)>$/.exec(s);
  if (m) return { name: m[1].trim().replace(/^"|"$/g, '') || SITE, email: m[2].trim() };
  return { name: SITE, email: s };
}

/* ------------------------------------------------------------------ *
 * Send one message
 * ------------------------------------------------------------------ */

async function sendOne({ claim = null, to, subject, body, segment = 'manual', staffId = null, whatsappLink = null, dryRun = false }) {
  const recipient = String(to || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(recipient)) {
    return { ok: false, error: 'invalid-address', to: recipient };
  }

  const rendered = render({ subject, body, claim, whatsappLink });
  const record = db.prepare(
    `INSERT INTO emails (claim_id, to_email, subject, body, provider, status, segment, staff_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );

  const queued = record.run(
    claim ? claim.id : null,
    recipient,
    subject,
    String(body).slice(0, 4000),
    provider(),
    dryRun ? 'dry-run' : 'queued',
    segment,
    staffId,
    now()
  );
  const id = Number(queued.lastInsertRowid);

  if (dryRun) return { ok: true, id, dryRun: true, to: recipient };

  if (!configured()) {
    db.prepare(`UPDATE emails SET status = 'skipped', error = ? WHERE id = ?`).run(status().reason, id);
    console.log(`[email:disabled] To: ${recipient} | ${subject}\n${rendered.text}\n`);
    return { ok: false, id, error: status().reason, skipped: true, to: recipient };
  }

  try {
    if (provider() === 'brevo') {
      await sendBrevo({ to: recipient, subject, html: rendered.html, text: rendered.text, replyTo: REPLY_TO });
    } else {
      await sendResend({ to: recipient, subject, html: rendered.html, text: rendered.text, replyTo: REPLY_TO });
    }
    db.prepare(`UPDATE emails SET status = 'sent', sent_at = ? WHERE id = ?`).run(now(), id);
    return { ok: true, id, to: recipient, provider: provider() };
  } catch (err) {
    db.prepare(`UPDATE emails SET status = 'failed', error = ? WHERE id = ?`).run(
      String(err.message).slice(0, 400),
      id
    );
    return { ok: false, id, error: err.message, to: recipient };
  }
}

/** How many we have actually sent in the last 24h, against the free-tier cap. */
function sentToday() {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  return db.prepare(`SELECT COUNT(*) AS c FROM emails WHERE status = 'sent' AND created_at > ?`).get(since).c;
}

function remainingToday() {
  return Math.max(0, DAILY_CAP - sentToday());
}

async function sendTransactional({ to, subject, html, text }) {
  const recipient = String(to || '').trim().toLowerCase();
  if (!/^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$/.test(recipient)) {
    return { ok: false, error: 'invalid-address', to: recipient };
  }
  if (!configured()) return { ok: false, error: status().reason, skipped: true, to: recipient };
  try {
    const payload = { to: recipient, subject: String(subject || SITE).slice(0, 180), html: String(html || ''), text: String(text || ''), replyTo: REPLY_TO };
    if (provider() === 'brevo') await sendBrevo(payload);
    else await sendResend(payload);
    return { ok: true, to: recipient, provider: provider() };
  } catch (err) {
    return { ok: false, error: String(err.message || err).slice(0, 400), to: recipient };
  }
}

/** Send a one-time transactional message without pretending it is a marketing email. */
module.exports = {
  enabled,
  configured,
  status,
  provider,
  optoutToken,
  optoutLink,
  claimLink,
  fill,
  render,
  sendOne,
  sendTransactional,
  sentToday,
  remainingToday,
  DAILY_CAP
};
