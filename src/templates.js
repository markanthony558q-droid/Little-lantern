'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { escapeHtml: esc } = require('./telegram');
const hours = require('./hours');
const whatsapp = require('./whatsapp');

const DEFAULT_SITE_NAME = 'Little Lantern Gifting Cargo';
const LEGACY_SITE_NAMES = new Set(['Little Lantern', 'LittleLantern']);
const SITE_NAME = (() => {
  const fromEnv = String(process.env.SITE_NAME || '').trim();
  return !fromEnv || LEGACY_SITE_NAMES.has(fromEnv) ? DEFAULT_SITE_NAME : fromEnv;
})();
const CAMPAIGN = process.env.CAMPAIGN || 'Chinese New Year 2027';

/**
 * Cache-busting for the one stylesheet. Without this, a browser that has
 * seen an older /assets/styles.css keeps it for a day and new components
 * render unstyled.
 */
const ASSET_VERSION = (() => {
  try {
    return String(Math.floor(fs.statSync(path.join(__dirname, '..', 'public', 'styles.css')).mtimeMs));
  } catch {
    return '1';
  }
})();

const stylesHref = () => `/assets/styles.css?v=${ASSET_VERSION}`;

function langSwitcher(langLinks, locale) {
  if (!langLinks || !langLinks.length) return '';
  return `<nav class="langs" aria-label="Language">${langLinks
    .map(
      (l) =>
        `<a href="${esc(l.href)}"${l.code === locale ? ' class="on" aria-current="true"' : ''}>${esc(l.short)}</a>`
    )
    .join('')}</nav>`;
}

function header({ locale, t, langLinks, active }) {
  const link = (key, href) =>
    `<a href="${href}"${active === key ? ' aria-current="page"' : ''}>${esc(t(locale, `nav.${key}`))}</a>`;

  return `
<header class="site-header">
  <div class="wrap">
    <a class="brand" href="/"><img src="/assets/logo.svg" alt="" class="brand-logo" width="38" height="38"><span>${esc(SITE_NAME)}</span></a>
    <nav class="nav">
      ${link('home', '/')}
      ${link('destinations', '/destinations')}
      ${link('support', '/support')}
    </nav>
    ${langSwitcher(langLinks, locale)}
  </div>
</header>`;
}

function footer({ locale, t }) {
  return `
<footer class="site-footer">
  <div class="wrap">
    <span class="nofee">${esc(t(locale, 'footer.nofee'))}</span>
    <div>${esc(t(locale, 'footer.note'))}</div>
    <div class="small">
      ${esc(SITE_NAME)} · ${esc(CAMPAIGN)} · <a href="/support">${esc(t(locale, 'support.channels'))}</a> · <a href="/signup">Sign up</a> · <a href="/signup/login">Log in</a> · <a href="/my">Dashboard</a>
    </div>
  </div>
</footer>`;
}

function chatWidget({ locale, t }) {
  const wa = process.env.SUPPORT_WHATSAPP;
  const line = process.env.SUPPORT_LINE;
  const href = wa
    ? whatsapp.chatLink(wa, `Hello, I have a question about my gift (${SITE_NAME}).`)
    : (line ? (/^https?:\/\//i.test(line) ? line : `https://line.me/ti/p/${encodeURIComponent(line)}`) : '/support');
  const external = Boolean(wa || line);
  const care = hours.status(new Date(), null);
  const isOnline = care && care.state === 'online';
  const dotClass = isOnline ? 'chat-dot chat-dot-on' : 'chat-dot chat-dot-off';
  const label = isOnline ? 'Online — chat with us' : 'Message us';
  const sub = wa ? 'WhatsApp' : (line ? 'LINE' : (t(locale, 'support.title') || 'Support'));
  return `
  <a class="chat-float" href="${esc(href)}"${external ? ' target="_blank" rel="noopener"' : ''} aria-label="${esc(label)}">
    <span class="${dotClass}" aria-hidden="true"></span>
    <span class="chat-float-text">
      <strong>${esc(label)}</strong>
      <small>${esc(sub)}</small>
    </span>
  </a>`;
}

function layout({ locale, t, title, description, body, langLinks, active }) {
  return `<!doctype html>
<html lang="${esc(locale)}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(title || t(locale, 'meta.title'))}</title>
  <meta name="description" content="${esc(description || t(locale, 'meta.desc'))}">
  <link rel="stylesheet" href="${stylesHref()}">
  <link rel="alternate" hreflang="en" href="?lang=en">
</head>
<body>
${header({ locale, t, langLinks, active })}
<div class="marquee" aria-hidden="true"><div class="marquee-track"><span>Free delivery for families</span><span>No fees, no deposit, no customs money</span><span>Track your gift online</span><span>Careful delivery by air and sea</span><span>Happy free delivery</span><span>Free delivery for families</span><span>No fees, no deposit, no customs money</span><span>Track your gift online</span><span>Careful delivery by air and sea</span><span>Happy free delivery</span></div></div>
<main>
${body}
</main>
${footer({ locale, t })}
${chatWidget({ locale, t })}
</body>
</html>`;
}

const STATUS_CLASS = {
  reserved: 'badge',
  claimed: 'badge badge-warn',
  card_ready: 'badge badge-ok',
  delivered: 'badge badge-ok',
  cancelled: 'badge',
  draft: 'badge'
};

function statusBadge(locale, t, status) {
  const key = `status.${status}`;
  const label = t(locale, key);
  return `<span class="${STATUS_CLASS[status] || 'badge'}">${esc(label === key ? status : label)}</span>`;
}

/* ------------------------------ admin ------------------------------ */

function adminLayout({ title, staff, csrf, body }) {
  return `<!doctype html>
<html lang="en-GB">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(title)} · ${esc(SITE_NAME)} admin</title>
  <link rel="stylesheet" href="${stylesHref()}">
</head>
<body>
<div class="admin-bar">
  <div class="wrap">
    <strong>🏮 ${esc(SITE_NAME)}</strong>
    <a href="/admin">Dashboard</a>
    <a href="/admin/claims">Claims</a>
    <a href="/admin/signups">Signups</a>
    ${staff && (staff.role === 'admin' || staff.role === 'superadmin') ? '<a href="/admin/marketers">Marketers</a>' : ''}
    <a href="/admin/destinations">Destinations</a>
    <a href="/admin/messages">Messages</a>
    <a href="/admin/visits">Visitors</a>
    <a href="/admin/email">Email</a>
    <a href="/admin/hours">Hours</a>
    <a href="/admin/settings">Settings</a>
    <a href="/admin/audit">Audit</a>
    <span class="spacer"></span>
    <span class="who">${esc(staff.email)} · ${esc(staff.role)}</span>
    <form class="inline-form" method="post" action="/admin/logout">
      <input type="hidden" name="_csrf" value="${esc(csrf)}">
      <button class="btn btn-sm btn-ghost" type="submit">Sign out</button>
    </form>
  </div>
</div>
<main class="wrap admin-main">
${body}
</main>
</body>
</html>`;
}

function adminPage({ title, staff, csrf, body }) {
  return adminLayout({ title, staff, csrf, body });
}

function flash(query) {
  if (query.ok) return `<div class="notice"><strong>Done.</strong> ${esc(query.ok)}</div>`;
  if (query.err) return `<div class="notice notice-error"><strong>Problem.</strong> ${esc(query.err)}</div>`;
  return '';
}

module.exports = {
  esc,
  layout,
  adminPage,
  statusBadge,
  flash,
  SITE_NAME,
  CAMPAIGN,
  stylesHref,
  ASSET_VERSION
};
