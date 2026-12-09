'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

/* ------------------------------------------------------------------ *
 * .env loading (no dependency)
 * ------------------------------------------------------------------ */

function loadEnv() {
  const file = path.join(__dirname, '..', '.env');
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.trim().startsWith('#')) continue;
    const m = /^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (!m) continue;
    let value = m[2];
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
}

loadEnv();

/* ------------------------------------------------------------------ *
 * App modules (loaded after env so config is correct)
 * ------------------------------------------------------------------ */

const { db, ROOT, now } = require('./db');
const auth = require('./auth');
const { SESSION_COOKIE, LANG_COOKIE } = auth;
const { Router } = require('./router');
const i18n = require('./i18n');
const { t, negotiate, LOCALES, LOCALE_CODES } = i18n;
const {
  applySecurityHeaders,
  sendHtml,
  sendText,
  sendJson,
  sendFile,
  redirect,
  parseCookies,
  cookie,
  readBody
} = require('./http');
const { esc, SITE_NAME, layout, stylesHref } = require('./templates');
const telegramWebhook = require('./telegramWebhook');
const telegram = require('./telegram');
const whatsapp = require('./whatsapp');
const visitors = require('./visitors');

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(ROOT, 'public');
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');

/* ------------------------------------------------------------------ *
 * First-run admin bootstrap
 * ------------------------------------------------------------------ */

function ensureAdmin() {
  const count = db.prepare('SELECT COUNT(*) AS c FROM staff').get().c;
  if (count > 0) return;

  const email = String(process.env.ADMIN_EMAIL || 'admin@littlelantern.local').toLowerCase();
  let password = process.env.ADMIN_PASSWORD || '';
  let generated = false;

  if (!password) {
    password = crypto.randomBytes(9).toString('base64url');
    generated = true;
  }

  const { salt, hash } = auth.hashPassword(password);
  db.prepare(
    'INSERT INTO staff (email, password_hash, salt, role, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run(email, hash, salt, 'superadmin', now());

  console.log('\n  ┌─────────────────────────────────────────────────────┐');
  console.log('  │  First-run admin account created                    │');
  console.log('  └─────────────────────────────────────────────────────┘');
  console.log(`     Email:    ${email}`);
  console.log(`     Password: ${generated ? password : '(from ADMIN_PASSWORD)'}`);
  if (generated) {
    console.log('     This password is printed once. Save it now,');
    console.log('     or run:  npm run admin:reset');
  }
  console.log('');
}

/* ------------------------------------------------------------------ *
 * Router
 * ------------------------------------------------------------------ */

const router = new Router();
require('./publicRoutes').register(router);
require('./claimRoutes').register(router);
require('./adminRoutes').register(router);

router.get('/healthz', (ctx) => sendJson(ctx.res, 200, { ok: true, at: now() }));

// Encrypted backup for the free GitHub Actions copy. No personal data in clear.
router.get('/backup/encrypted', (ctx) => {
  if (process.env.BACKUP_PUBLIC === '0') return sendJson(ctx.res, 404, { ok: false });
  const backup = require('./backup');
  if (!backup.hasData()) return sendJson(ctx.res, 503, { ok: false, reason: 'no-data-yet' });
  let buf;
  try {
    buf = backup.encryptedBackupBuffer();
  } catch (err) {
    return sendJson(ctx.res, 500, { ok: false, reason: 'no-key' });
  }
  ctx.res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': String(buf.length)
  });
  ctx.res.end(buf);
});

/* ------------------------------------------------------------------ *
 * WhatsApp Cloud API webhook (optional — only used if you connect a
 * Meta app; the site works without it)
 * ------------------------------------------------------------------ */

router.get('/webhooks/whatsapp', (ctx) => {
  if (whatsapp.verifyWebhook(ctx.query)) {
    return sendText(ctx.res, 200, String(ctx.query['hub.challenge'] || ''));
  }
  return sendText(ctx.res, 403, 'Forbidden');
});

router.post('/webhooks/whatsapp', async (ctx) => {
  let payload = {};
  try {
    payload = JSON.parse((await readBody(ctx.req, 1024 * 1024)).toString('utf8'));
  } catch {
    return sendText(ctx.res, 400, 'Bad JSON');
  }

  const messages = whatsapp.parseWebhook(payload);

  for (const m of messages) {
    db.prepare(
      `INSERT INTO support_messages (name, email, message, locale, channel, handle, direction, status, created_at)
       VALUES (?, NULL, ?, 'en', 'whatsapp', ?, 'in', 'new', ?)`
    ).run(m.name || null, m.text, m.from, m.at || now());

    await telegram.notify(
      `<b>WhatsApp message</b>\n` +
        `From: ${telegram.escapeHtml(m.name || whatsapp.pretty(m.from))}\n` +
        `Number: ${telegram.escapeHtml(whatsapp.mask(m.from))}\n\n` +
        telegram.escapeHtml(m.text.slice(0, 1200)) +
        `\n\n<a href="${BASE_URL}/admin/messages">Open the inbox</a>`
    );
  }

  // Meta retries on non-2xx, so always acknowledge a well-formed request.
  return sendJson(ctx.res, 200, { ok: true, accepted: messages.length });
});

/* ------------------------------------------------------------------ *
 * One-click email opt-out
 * ------------------------------------------------------------------ */

router.get('/u/:token', (ctx) => {
  const token = String(ctx.params.token || '');
  const claim = token
    ? db.prepare('SELECT id, ref, email, email_optout FROM claims WHERE optout_token = ?').get(token)
    : null;

  if (!claim) {
    return sendHtml(
      ctx.res,
      404,
      layout({
        locale: 'en',
        t,
        title: 'Link not recognised',
        body: `<section class="section"><div class="wrap"><div class="panel">
          <h1>That link is not valid</h1>
          <p>If you keep receiving email you did not ask for, please <a href="/support">contact us</a> and we will stop it.</p>
        </div></div></section>`,
        langLinks: []
      })
    );
  }

  db.prepare('UPDATE claims SET email_optout = 1 WHERE id = ?').run(claim.id);
  db.prepare(
    `INSERT INTO audit_log (staff_id, action, entity, entity_id, detail, ip, created_at)
     VALUES (NULL, 'email.optout', 'claim', ?, NULL, ?, ?)`
  ).run(claim.ref, ctx.ip, now());

  return sendHtml(
    ctx.res,
    200,
    layout({
      locale: 'en',
      t,
      title: 'You have been unsubscribed',
      body: `<section class="section"><div class="wrap"><div class="panel">
        <h1>Done — you will not be emailed again</h1>
        <p>We have stopped email to ${esc(claim.email || 'your address')}.</p>
        <p class="muted">Your card page still works if you want to visit it. Nothing has been deleted.</p>
        <p><a class="btn" href="/">Back to the site</a></p>
      </div></div></section>`,
      langLinks: []
    })
  );
});

/* ------------------------------------------------------------------ *
 * Request handling
 * ------------------------------------------------------------------ */

function notFoundPage(locale, langLinks) {
  return `<!doctype html><html lang="${esc(locale)}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>404</title><link rel="stylesheet" href="${stylesHref()}"></head>
<body><div class="wrap standalone-center">
<h1>404</h1><p>${esc(t(locale, 'claim.invalid_sub'))}</p>
<p><a class="btn" href="/">${esc(t(locale, 'common.back'))}</a></p>
</div></body></html>`;
}

async function handle(req, res) {
  const isHttps =
    req.headers['x-forwarded-proto'] === 'https' || Boolean(req.socket && req.socket.encrypted);
  applySecurityHeaders(res, isHttps);

  if (req.method !== 'GET' && req.method !== 'POST' && req.method !== 'HEAD') {
    return sendText(res, 405, 'Method not allowed');
  }

  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return sendText(res, 400, 'Bad request');
  }

  /* ---- static assets ---- */
  if (pathname.startsWith('/assets/')) {
    const name = path.basename(pathname);
    return sendFile(res, path.join(PUBLIC_DIR, name), { cache: 'public, max-age=86400' });
  }

  /* ---- Telegram webhook ---- */
  const webhookMatch = /^\/telegram\/webhook\/([A-Za-z0-9_-]+)$/.exec(pathname);
  if (webhookMatch) {
    const expected = process.env.TELEGRAM_WEBHOOK_SECRET || '';
    if (!expected || webhookMatch[1] !== expected) return sendText(res, 403, 'Forbidden');
    if (req.method !== 'POST') return sendText(res, 405, 'Method not allowed');

    let update = {};
    try {
      update = JSON.parse((await readBody(req, 2 * 1024 * 1024)).toString('utf8'));
    } catch {
      return sendText(res, 400, 'Bad JSON');
    }
    const result = await telegramWebhook.handleUpdate(update);
    return sendJson(res, 200, result);
  }

  /* ---- locale prefix (/th/..., /ms/...) ---- */
  let prefixLang = null;
  // Avoid conflict: /my is Myanmar locale prefix but also used as dashboard path.
  const myDashboard = pathname === '/my' || /^\/my\/(gift|logout|profile|password|id)(?:\/|$)/.test(pathname);
  if (myDashboard) {
    pathname = pathname.replace(/^\/my/, '/account');
  }
  const segments = pathname.split('/').filter(Boolean);
  if (!myDashboard && segments.length && LOCALE_CODES.includes(segments[0])) {
    prefixLang = segments[0];
    pathname = `/${segments.slice(1).join('/')}`;
    if (pathname === '/') pathname = '/';
  }

  const cookies = parseCookies(req);
  const queryLang = url.searchParams.get('lang');
  const locale = negotiate({
    queryLang,
    prefixLang,
    cookieLang: cookies[LANG_COOKIE],
    country: req.headers['cf-ipcountry'] || null,
    acceptLanguage: req.headers['accept-language']
  });

  const extraHeaders = {};
  if (queryLang && LOCALE_CODES.includes(queryLang) && cookies[LANG_COOKIE] !== queryLang) {
    extraHeaders['Set-Cookie'] = cookie(LANG_COOKIE, queryLang, { maxAge: 60 * 60 * 24 * 365, httpOnly: false });
  }

  const basePath = pathname === '/' ? '/' : pathname;
  const langLinks = LOCALES.map((l) => ({ ...l, href: `${basePath}?lang=${l.code}` }));

  const visitorId = visitors.identify(req, res, cookies);

  const ctx = {
    req,
    res,
    url,
    query: Object.fromEntries(url.searchParams.entries()),
    params: {},
    locale,
    explicitLocale: Boolean(queryLang || prefixLang || cookies[LANG_COOKIE]),
    t,
    langLinks,
    cookies,
    visitorId,
    ip:
      (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
      (req.socket && req.socket.remoteAddress) ||
      'unknown',
    extraHeaders
  };

  const matched = router.match(req.method === 'HEAD' ? 'GET' : req.method, pathname);

  if (!matched) {
    return sendHtml(res, 404, notFoundPage(locale, langLinks));
  }

  ctx.params = matched.params;

  if (Object.keys(extraHeaders).length) {
    for (const [k, v] of Object.entries(extraHeaders)) res.appendHeader(k, v);
  }

  await matched.handler(ctx);

  // Recorded after the response starts so a slow geo lookup never delays a page.
  visitors
    .record(req, {
      path: pathname,
      locale,
      ip: ctx.ip,
      visitorId
    })
    .catch((err) => console.error('[visitors] failed:', err.message));
}

/* ------------------------------------------------------------------ *
 * Boot
 * ------------------------------------------------------------------ */

ensureAdmin();
auth.purgeExpiredSessions(db);
visitors.purgeOld();

telegram.registerCommands().catch(()=>{});

// Automatic Telegram backup + auto-restore (helps recover from Render free-tier resets).
const backup = require('./backup');
const BACKUP_INTERVAL_HOURS = Math.max(1, Number(process.env.BACKUP_INTERVAL_HOURS || 6));
const BACKUP_AUTO_SECONDS = Math.max(10, Number(process.env.BACKUP_AUTO_SECONDS || 30));
// Silent safety copy every 30 seconds (local snapshot + encrypted GitHub copy when data changed).
setInterval(() => backup.autoBackupTick(), BACKUP_AUTO_SECONDS * 1000).unref();
setTimeout(() => backup.sendTelegramBackup('Startup'), 30 * 1000).unref();
setInterval(() => backup.sendTelegramBackup('Automatic ' + BACKUP_INTERVAL_HOURS + '-hour'), BACKUP_INTERVAL_HOURS * 60 * 60 * 1000).unref();

// Uploaded files (images) ZIP: once a day on the configured days (default Monday-Saturday).
function scheduleFilesBackup() {
  const filesHour = Math.min(23, Math.max(0, Number(process.env.BACKUP_FILES_HOUR || 9)));
  const configuredDays = String(process.env.BACKUP_FILES_DAYS || '1,2,3,4,5,6')
    .split(',')
    .map((n) => Number(String(n).trim()))
    .filter((n) => n >= 0 && n <= 6);
  const allowedDays = configuredDays.length ? configuredDays : [1, 2, 3, 4, 5, 6];
  const run = () => {
    if (!allowedDays.includes(new Date().getDay())) return;
    backup.sendTelegramUploads('Daily files');
  };
  const delay = Math.max(1000, (() => {
    const next = new Date();
    next.setHours(filesHour, 0, 0, 0);
    if (next.getTime() <= Date.now()) next.setDate(next.getDate() + 1);
    return next.getTime() - Date.now();
  })());
  setTimeout(() => {
    run();
    setInterval(run, 24 * 60 * 60 * 1000).unref();
  }, delay).unref();
}
scheduleFilesBackup();

async function detectWipeAndAutoRestore() {
  try {
    const counts = {
      signups: db.prepare('SELECT COUNT(*) AS c FROM signups').get().c,
      claims: db.prepare('SELECT COUNT(*) AS c FROM claims').get().c,
      marketers: db.prepare('SELECT COUNT(*) AS c FROM marketers').get().c,
      messages: db.prepare('SELECT COUNT(*) AS c FROM support_messages').get().c
    };
    if (!Object.values(counts).every((v) => !v)) return;

    let restored = 0;
    let source = '';
    try {
      restored = backup.restoreLocalSnapshot();
      if (restored) source = 'backup stored on this server';
    } catch (err) {
      console.error('[restore] local snapshot failed:', err.message);
    }
    if (!restored) {
      try {
        restored = await backup.restoreFromGitHub();
        if (restored) source = 'encrypted GitHub backup';
      } catch (err) {
        console.error('[restore] GitHub backup failed:', err.message);
      }
    }
    if (!restored && process.env.BACKUP_RESTORE_URL) {
      try {
        const data = await backup.fetchRemoteBackup(process.env.BACKUP_RESTORE_URL);
        restored = backup.restoreFromJson(data);
        if (restored) source = 'BACKUP_RESTORE_URL';
      } catch (err) {
        console.error('[restore] remote backup failed:', err.message);
      }
    }

    if (restored) {
      backup.noteRestore({ ok: true, rows: restored, source });
      console.log('[restore] auto-restored', restored, 'rows from', source);
      backup.sendTelegramBackup('After auto-restore');
      telegram.sendMessage('<b>\u267B\uFE0F Automatic restore complete</b>\n\nThe database was empty (Render free reset), so I uploaded <b>' + restored + '</b> rows back into the site from the ' + source + '.\n\nCheck Admin \u2192 Signups / Marketers.').catch(() => {});
      return;
    }

    backup.noteRestore({ ok: false, reason: 'no backup available at startup' });
    if (!telegram.isConfigured()) return;
    await telegram.sendMessage(
      '<b>\u26A0\uFE0F WARNING: Little Lantern database looks empty</b>\n\nSignups: 0 | Claims: 0 | Marketers: 0 | Messages: 0\n\nThis happens after a Render free reset/wipe.\n\n<b>To restore:</b> forward the latest <code>little-lantern-backup-....json</code> file to this chat. I will upload it back into the site automatically. If you have the <code>little-lantern-files-....zip</code>, forward that too to restore the uploaded images.\n\nNo backup was found on this server, so I cannot restore by myself.',
      {
        replyMarkup: {
          inline_keyboard: [[
            { text: '\u267B\uFE0F Try restore again', callback_data: 'admin:restore' },
            { text: '\u{1F4BE} Backup now', callback_data: 'admin:backup' }
          ]]
        }
      }
    );
  } catch (err) {
    console.error('[restore] wipe check failed:', err.message);
  }
}
setTimeout(detectWipeAndAutoRestore, Number(process.env.BACKUP_WIPE_CHECK_MS || 20000)).unref();

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    console.error('[server] unhandled error:', err);
    if (!res.headersSent) {
      applySecurityHeaders(res, false);
      sendHtml(
        res,
        500,
        '<!doctype html><meta charset="utf-8"><div style="font-family:system-ui;padding:40px">' +
          '<h1>Something went wrong</h1><p>Please try again, or contact support.</p></div>'
      );
    } else {
      try {
        res.end();
      } catch {
        /* ignore */
      }
    }
  });
});

server.listen(PORT, () => {
  console.log(`\n  🏮 ${SITE_NAME} running at http://localhost:${PORT}`);
  console.log(`     Admin:  http://localhost:${PORT}/admin`);
  console.log(`     Locales: ${LOCALE_CODES.join(', ')}`);
  console.log(
    `     Telegram: ${telegram.isConfigured() ? 'configured' : 'not configured (alerts go to console)'}\n`
  );
});
