'use strict';

const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');

const {
  db,
  GIFT_DIR,
  now,
  audit,
  newRef,
  newToken,
  hashToken,
  encryptToken,
  decryptToken,
  addEvent
} = require('./db');

const auth = require('./auth');
const { SESSION_COOKIE } = auth;
const { sendHtml, redirect, readBody, parseForm, parseMultipart, cookie } = require('./http');
const { adminPage, esc, statusBadge, flash, stylesHref } = require('./templates');
const { listDestinations } = require('./publicRoutes');
const { LOCALES } = require('./i18n');
const telegram = require('./telegram');
const whatsapp = require('./whatsapp');
const mailer = require('./mailer');
const visitors = require('./visitors');
const hours = require('./hours');
const marketers = require('./marketers');

const BASE_URL = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/+$/, '');
const STATUSES = ['reserved', 'claimed', 'card_ready', 'delivered', 'cancelled'];
const ALLOWED_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.pdf']);

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

function constantEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function maskPhone(phone) {
  if (!phone) return 'â€”';
  const s = String(phone);
  if (s.length <= 4) return 'â€¢'.repeat(s.length);
  return `${s.slice(0, 3)}${'â€¢'.repeat(Math.max(0, s.length - 6))}${s.slice(-3)}`;
}

function claimLink(claim) {
  // Short code is the one to share: easy to read over the phone and works
  // in any browser. The long token still works as a legacy fallback.
  return claim.ref ? `${BASE_URL}/g/${encodeURIComponent(claim.ref)}` : null;
}

function legacyClaimLink(claim) {
  const token = claim.token_enc ? decryptToken(claim.token_enc) : null;
  return token ? `${BASE_URL}/g/${token}` : null;
}

/* ------------------------------------------------------------------ *
 * CSV export helpers
 * ------------------------------------------------------------------ */

function csvCell(value) {
  const s = value === null || value === undefined ? '' : String(value);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function toCsv(columns, rows) {
  const head = columns.map((c) => csvCell(c.label)).join(',');
  const body = rows.map((row) => columns.map((c) => csvCell(typeof c.get === 'function' ? c.get(row) : row[c.key])).join(','));
  // BOM so Excel opens UTF-8 (Burmese, Thai) correctly.
  return `\uFEFF${[head, ...body].join('\r\n')}\r\n`;
}

function sendCsv(res, filename, csv) {
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="${filename}"`,
    'Cache-Control': 'no-store'
  });
  res.end(csv);
}

/* ------------------------------------------------------------------ *
 * Support threads
 * ------------------------------------------------------------------ */

function threadKeyOf(row) {
  return row.handle ? `h:${row.handle}` : `m:${row.id}`;
}

function threadRows(key) {
  if (!key) return [];
  if (key.startsWith('h:')) {
    return db
      .prepare('SELECT * FROM support_messages WHERE handle = ? ORDER BY id')
      .all(key.slice(2));
  }
  if (key.startsWith('m:')) {
    return db.prepare('SELECT * FROM support_messages WHERE id = ?').all(Number(key.slice(2)));
  }
  return [];
}

function safeFilename(base) {
  return `${base}-${new Date().toISOString().slice(0, 10)}.csv`;
}

function loginPage({ error = null, email = '' } = {}) {
  return `<!doctype html>
<html lang="en-GB">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Admin sign in Â· Little Lantern Gifting Cargo</title>
  <link rel="stylesheet" href="${stylesHref()}">
</head>
<body>
<div class="wrap login-wrap">
  <h1>ðŸ® Little Lantern Gifting Cargo</h1>
  <div class="panel">
    <h2>Admin sign in</h2>
    ${error ? `<div class="notice notice-error">${esc(error)}</div>` : ''}
    <form method="post" action="/admin/login">
      <label for="email">Email</label>
      <input id="email" name="email" type="email" required autocomplete="username" value="${esc(email)}">
      <label for="password">Password</label>
      <input id="password" name="password" type="password" required autocomplete="current-password">
      <div class="form-actions">
        <button class="btn" type="submit">Sign in</button>
      </div>
    </form>
    <p class="hint">Access is rate-limited. Every action is written to the audit log.</p>
  <p class="hint">If you were logged out unexpectedly, the free server may have restarted. Just log in again and refresh.</p>
  </div>
</div>
</body>
</html>`;
}

/* ------------------------------------------------------------------ *
 * Guard helpers
 * ------------------------------------------------------------------ */

async function sessionOf(ctx) {
  return auth.getSession(db, ctx.cookies[SESSION_COOKIE]);
}

async function requireStaff(ctx) {
  const session = await sessionOf(ctx);
  if (!session) {
    redirect(ctx.res, '/admin/login');
    return null;
  }
  return session;
}

function csrfValid(session, form) {
  return Boolean(session && form && constantEqual(session.csrf, form._csrf));
}

function canSeePii(session) {
  return session.role === 'admin' || session.role === 'superadmin';
}

function canManageMarketers(session) {
  return Boolean(session && (session.role === 'admin' || session.role === 'superadmin'));
}

/* ------------------------------------------------------------------ *
 * Routes
 * ------------------------------------------------------------------ */

function register(router) {
  /* ------------------------------ auth ------------------------------ */

  router.get('/admin/login', async (ctx) => {
    if (await sessionOf(ctx)) return redirect(ctx.res, '/admin');
    sendHtml(ctx.res, 200, loginPage());
  });

  router.post('/admin/login', async (ctx) => {
    const form = parseForm(await readBody(ctx.req, 32 * 1024));
    const email = String(form.email || '').trim().toLowerCase();
    const password = String(form.password || '');
    const key = `${ctx.ip}|${email}`;

    const since = Date.now() - 15 * 60 * 1000;
    const attempts = db
      .prepare('SELECT COUNT(*) AS c FROM login_attempts WHERE key = ? AND ts > ?')
      .get(key, since).c;

    if (attempts >= 6) {
      audit({ action: 'login.rate_limited', detail: email, ip: ctx.ip });
      return sendHtml(ctx.res, 429, loginPage({ error: 'Too many attempts. Please wait 15 minutes.', email }));
    }

    const staff = db.prepare('SELECT * FROM staff WHERE email = ?').get(email);
    const ok = staff && auth.verifyPassword(password, staff.salt, staff.password_hash);

    if (!ok) {
      db.prepare('INSERT INTO login_attempts (key, ts) VALUES (?, ?)').run(key, Date.now());
      audit({ action: 'login.failed', detail: email, ip: ctx.ip });
      return sendHtml(ctx.res, 401, loginPage({ error: 'Email or password is incorrect.', email }));
    }

    const session = await auth.createSession(db, staff.id, ctx.ip, ctx.req.headers['user-agent']);
    db.prepare('DELETE FROM login_attempts WHERE key = ?').run(key);
    db.prepare('UPDATE staff SET last_login = ? WHERE id = ?').run(now(), staff.id);

    audit({ staffId: staff.id, action: 'login.success', entity: 'staff', entityId: staff.id, ip: ctx.ip });

    redirect(ctx.res, '/admin', {
      'Set-Cookie': cookie(SESSION_COOKIE, session.id, { maxAge: Math.floor(auth.SESSION_TTL_MS / 1000) })
    });
  });

  router.post('/admin/logout', async (ctx) => {
    const session = await sessionOf(ctx);
    const form = parseForm(await readBody(ctx.req, 16 * 1024));
    if (session) {
      if (csrfValid(session, form)) {
        await auth.destroySession(db, session.id);
        audit({ staffId: session.staff_id, action: 'logout', ip: ctx.ip });
      }
    }
    redirect(ctx.res, '/admin/login', { 'Set-Cookie': cookie(SESSION_COOKIE, '', { maxAge: 0 }) });
  });

  /* ---------------------------- dashboard --------------------------- */

  router.get('/admin', async (ctx) => {
    const session = await requireStaff(ctx);
    if (!session) return;

    const counts = db.prepare('SELECT status, COUNT(*) AS c FROM claims GROUP BY status').all();
    const byStatus = Object.fromEntries(counts.map((r) => [r.status, r.c]));
    const total = counts.reduce((sum, r) => sum + r.c, 0);
    const messages = db.prepare('SELECT COUNT(*) AS c FROM support_messages').get().c;

    const recent = db
      .prepare(
        `SELECT c.id, c.ref, c.family_name, c.phone, c.city, c.status, c.created_at, d.flag
           FROM claims c LEFT JOIN destinations d ON d.id = c.destination_id
          ORDER BY c.id DESC LIMIT 8`
      )
      .all();

    const rows = recent
      .map(
        (c) => `<tr>
          <td class="mono"><a href="/admin/claims/${c.id}">${esc(c.ref)}</a></td>
          <td>${esc(c.family_name || 'â€”')}</td>
          <td class="nowrap">${esc(canSeePii(session) ? c.phone || 'â€”' : maskPhone(c.phone))}</td>
          <td>${esc(c.city || 'â€”')}</td>
          <td>${statusBadge('en', ctx.t, c.status)}</td>
        </tr>`
      )
      .join('');

    const body = `
${flash(ctx.query)}
<h1>Dashboard</h1>
<div class="stat">
  <div class="box"><span class="n">${total}</span><span class="l">Claims total</span></div>
  <div class="box"><span class="n">${byStatus.claimed || 0}</span><span class="l">Details confirmed</span></div>
  <div class="box"><span class="n">${byStatus.card_ready || 0}</span><span class="l">Card ready</span></div>
  <div class="box"><span class="n">${byStatus.delivered || 0}</span><span class="l">Delivered</span></div>
  <div class="box"><span class="n">${messages}</span><span class="l">Support messages</span></div>
</div>

<div class="panel">
  <h2>Recent claims</h2>
  <div class="table-scroll">
    <table>
      <tr><th>Ref</th><th>Family</th><th>Phone</th><th>City</th><th>Status</th></tr>
      ${rows || '<tr><td colspan="5" class="muted">No claims yet.</td></tr>'}
    </table>
  </div>
  <p><a class="btn" href="/admin/claims/new">Create a claim</a></p>
</div>`;

    sendHtml(ctx.res, 200, adminPage({ title: 'Dashboard', staff: session, csrf: session.csrf, body }));
  });

  /* ----------------------------- claims ----------------------------- */

  router.get('/admin/signups', async (ctx) => {
    const session = await requireStaff(ctx); if (!session) return;
    const rows = db.prepare(`SELECT s.*, m.name AS marketer_name, m.code AS marketer_code
                               FROM signups s LEFT JOIN marketers m ON m.id = s.marketer_id
                              ORDER BY s.id DESC LIMIT 200`).all();
    const body = `
      <h1>Signups</h1>
      <p class="muted">Approve/deny in Telegram, or update here. Upload a gift after approval.</p>
      <div class="panel"><table><tr><th>Ref</th><th>Name</th><th>Phone</th><th>Country</th><th>Via</th><th>Status</th><th>Code</th><th></th></tr>
      ${rows.map(r=>`<tr><td class="mono">${esc(r.ref)}</td><td>${esc(r.name||'')}</td><td>${esc(maskPhone(r.phone||''))}</td><td>${esc(r.country||'')}</td><td>${esc(r.marketer_name ? r.marketer_name + ' (' + r.marketer_code + ')' : (r.ref_code||'-'))}</td><td>${esc(r.status)}</td><td class="mono">${esc(r.verify_code||'')}</td><td><a class="btn btn-sm" href="/admin/signups/${r.id}">Open</a></td></tr>`).join('') || '<tr><td colspan="8" class="muted">No signups yet.</td></tr>'}
      </table></div>`;
    sendHtml(ctx.res,200,adminPage({title:'Signups',staff:session,csrf:session.csrf,body}));
  });

  router.get('/admin/signups/:id', async (ctx) => {
    const session = await requireStaff(ctx); if (!session) return;
    const row = db.prepare('SELECT * FROM signups WHERE id=?').get(Number(ctx.params.id));
    if(!row){ ctx.res.statusCode=404; return sendHtml(ctx.res,404,'Not found'); }
    const viaMarketer = row.marketer_id ? marketers.getMarketer(row.marketer_id) : null;
    const body = `
      <h1>Signup ${esc(row.ref)}</h1>
      <div class="panel">
        <p><strong>Name:</strong> ${esc(row.name||'')}</p>
        <p><strong>Phone:</strong> ${esc(row.phone||'')}</p>
        <p><strong>Email:</strong> ${esc(row.email||'')}</p>
        <p><strong>City/Country:</strong> ${esc(row.city||'')} / ${esc(row.country||'')}</p>
        <p><strong>Status:</strong> ${esc(row.status)}</p>
        <p><strong>Verification code:</strong> <span class="mono">${esc(row.verify_code||'-')}</span></p>
        <p><strong>Referral code:</strong> <span class="mono">${esc(row.ref)}</span></p>
        <p><strong>Referred by:</strong> <span class="mono">${esc(row.ref_code||'-')}</span></p>
        <p><strong>Marketer:</strong> ${viaMarketer ? `<a href="/admin/marketers/${viaMarketer.id}">${esc(viaMarketer.name)}</a> <span class="mono">${esc(viaMarketer.code)}</span>` : '<span class="muted">-</span>'}</p>
        <p><strong>People brought:</strong> ${esc(row.referral_type === 'marketer' ? '-' : String((db.prepare("SELECT COUNT(*) AS c FROM signups WHERE UPPER(ref_code)=UPPER(?)").get(row.ref)||{c:0}).c || 0))}</p>
      </div>
      <div class="panel">
        <h2>Member password (admin reset)</h2>
        <p class="muted">If a user forgot their password, set a temporary password after confirming their identity. Passwords are never shown or stored in readable form.</p>
        ${ctx.query.temp ? '<p><strong>Temporary password (show this once, then share it privately):</strong> <span class="mono">'+esc(ctx.query.temp)+'</span></p><p><strong>Tell the member to contact WhatsApp or LINE support to receive this temporary password.</strong> They were logged out and must log in with it, then change it in their dashboard.</p>' : ''}
        ${ctx.query.pwset ? '<p><strong>Password updated.</strong> The member was logged out. <strong>Tell them to contact WhatsApp or LINE support to receive the new password</strong>, then log in and change it in their dashboard.</p>' : ''}
        ${ctx.query.err ? '<p class="notice notice-error"><strong>'+esc(ctx.query.err)+'</strong></p>' : ''}
        ${canManageMarketers(session) ? `
        <form method="post" action="/admin/signups/${row.id}/set-password" style="margin-bottom:12px;">
          <input type="hidden" name="_csrf" value="${esc(session.csrf)}">
          <label for="new_password">Set a specific temporary password</label>
          <input id="new_password" name="new_password" type="text" minlength="6" maxlength="100" placeholder="Type a temporary password" required>
          <div class="form-actions"><button class="btn btn-sm" type="submit">Set password</button></div>
        </form>
        <form method="post" action="/admin/signups/${row.id}/temp-password">
          <input type="hidden" name="_csrf" value="${esc(session.csrf)}">
          <button class="btn btn-sm btn-outline" type="submit">Generate random temporary password</button>
        </form>` : '<p class="muted">Admin access required to reset passwords.</p>'}
      </div>
      <div class="panel">
        <h2>Update status / delivery</h2>
        <form method="post" action="/admin/signups/${row.id}/status">
          <input type="hidden" name="_csrf" value="${esc(session.csrf)}">
          <label>Status</label>
          <select name="status">
            ${['pending','waiting','approved','delivered','denied'].map(v=>`<option value="${v}"${row.status===v?' selected':''}>${v}</option>`).join('')}
          </select>
          <label>Delivery date</label>
          <input name="delivery_date" type="text" value="${esc(row.delivery_date||'')}" placeholder="YYYY-MM-DD">
          <label>Delivery location</label>
          <input name="delivery_location" type="text" value="${esc(row.delivery_location||'')}">
          <label>Delivery / admin note</label>
          <textarea name="delivery_note" rows="3">${esc(row.delivery_note||'')}</textarea>
          <label>Progress label (optional)</label>
          <input name="admin_progress" type="text" value="${esc(row.admin_progress||'')}" placeholder="Beginner / Task collector / Professional">
          <hr><h3>Shipment / tracking (shown to customer)</h3>
          <label>Tracking number</label>
          <input name="tracking_number" type="text" value="${esc(row.tracking_number||'')}">
          <label>Cargo type</label>
          <select name="cargo_type">
            ${['','Air cargo','Sea cargo','Air & Sea','Courier'].map(v=>`<option value="${v}" ${(row.cargo_type||'')===v?'selected':''}>${v||'Select'}</option>`).join('')}
          </select>
          <label>Tracking status</label>
          <input name="tracking_status" type="text" value="${esc(row.tracking_status||'')}" placeholder="e.g. In transit">
          <label>Carrier</label>
          <input name="tracking_carrier" type="text" value="${esc(row.tracking_carrier||'')}">
          <label>Tracking link</label>
          <input name="tracking_link" type="url" value="${esc(row.tracking_link||'')}">
          <label>ETA</label>
          <input name="tracking_eta" type="text" value="${esc(row.tracking_eta||'')}">
          <label>Destination</label>
          <input name="destination" type="text" value="${esc(row.destination||'')}">
          <label>Shipment weight</label>
          <input name="shipment_weight" type="text" value="${esc(row.shipment_weight||'')}">
          <label>Charges</label>
          <input name="charges" type="text" value="${esc(row.charges||'')}">
          <label>Payment status</label>
          <select name="payment_status">
            ${['','Unpaid','Paid','Part paid','Not applicable (free gift)'].map(v=>`<option value="${v}" ${(row.payment_status||'')===v?'selected':''}>${v||'Select'}</option>`).join('')}
          </select>
          <label>Invoice / payment note</label>
          <textarea name="invoice_note" rows="2">${esc(row.invoice_note||'')}</textarea>
          <label>Tracking note</label>
          <textarea name="tracking_note" rows="2">${esc(row.tracking_note||'')}</textarea>
          <div class="form-actions"><button class="btn" type="submit">Save</button></div>
        </form>
      </div>
      <div class="panel">
        <h2>Upload gift / cargo picture</h2>
        ${row.gift_path ? '<p>Current: <span class="mono">'+esc(path.basename(row.gift_path))+'</span></p>' : '<p class="muted">No gift yet.</p>'}
        <form method="post" action="/admin/signups/${row.id}/gift" enctype="multipart/form-data">
          <input type="hidden" name="_csrf" value="${esc(session.csrf)}">
          <input type="file" name="file" accept="image/png,image/jpeg,image/webp,image/gif,application/pdf" required>
          <label for="gift_note">Note</label>
          <input id="gift_note" name="gift_note" type="text" value="${esc(row.gift_note||'')}">
          <div class="form-actions"><button class="btn" type="submit">Upload gift</button></div>
        </form>
      </div>`;
    sendHtml(ctx.res,200,adminPage({title:'Signup '+row.ref,staff:session,csrf:session.csrf,body}));
  });

  router.post('/admin/signups/:id/status', async (ctx) => {
    const session = await requireStaff(ctx); if (!session) return;
    const form = parseForm(await readBody(ctx.req, 16*1024));
    if (!csrfValid(session, form)) return redirect(ctx.res, '/admin/signups?err=CSRF+check+failed');
    const id = Number(ctx.params.id);
    const status = ['pending','waiting','approved','delivered','denied'].includes(form.status) ? form.status : 'pending';
    const row = db.prepare('SELECT * FROM signups WHERE id=?').get(id);
    let code = row && row.verify_code;
    if(status==='approved' && !code) code = String(Math.floor(100000+Math.random()*900000));
    const keep = (name, max) => Object.prototype.hasOwnProperty.call(form, name)
      ? (String(form[name] || '').slice(0, max) || null)
      : (row && row[name] != null ? row[name] : null);
    db.prepare('UPDATE signups SET status=?, verify_code=?, updated_at=?, approved_at=CASE WHEN ?=\'approved\' THEN ? ELSE approved_at END, delivery_date=?, delivery_location=?, delivery_note=?, admin_progress=?, tracking_number=?, tracking_carrier=?, tracking_status=?, tracking_link=?, tracking_note=?, tracking_eta=?, cargo_type=?, shipment_weight=?, destination=?, charges=?, payment_status=?, invoice_note=? WHERE id=?')
      .run(status, code||null, now(), status, now(),
        keep('delivery_date',40), keep('delivery_location',200), keep('delivery_note',1000), keep('admin_progress',60),
        keep('tracking_number',80), keep('tracking_carrier',80), keep('tracking_status',120), keep('tracking_link',500), keep('tracking_note',1000), keep('tracking_eta',60),
        keep('cargo_type',40), keep('shipment_weight',60), keep('destination',120), keep('charges',60), keep('payment_status',60), keep('invoice_note',1000),
        id);
    redirect(ctx.res, '/admin/signups/'+id+'?ok=Saved');
  });

  router.post('/admin/signups/:id/temp-password', async (ctx) => {
    const session = await requireStaff(ctx); if (!session) return;
    if (!canManageMarketers(session)) return redirect(ctx.res, '/admin/signups?err=Admin+access+required');
    const form = parseForm(await readBody(ctx.req, 16*1024));
    if (!csrfValid(session, form)) return redirect(ctx.res, '/admin/signups?err=CSRF+check+failed');
    const id = Number(ctx.params.id);
    const row = db.prepare('SELECT * FROM signups WHERE id=?').get(id);
    if(!row) return redirect(ctx.res, '/admin/signups?err=Not+found');
    const temp = 'LL' + Math.random().toString(36).slice(2,8).toUpperCase() + '!';
    const pw = auth.hashPassword(temp);
    db.prepare('UPDATE signups SET password_salt=?, password_hash=?, session_version=COALESCE(session_version,0)+1, updated_at=? WHERE id=?').run(pw.salt, pw.hash, now(), id);
    audit({ staffId: session.staff_id, action: 'signup.password_reset_generated', entity: 'signup', entityId: id, detail: row.ref, ip: ctx.ip });
    try { require('./backup').sendTelegramBackup('After password reset'); } catch {}
    redirect(ctx.res, '/admin/signups/'+id+'?temp=' + encodeURIComponent(temp));
  });

  router.post('/admin/signups/:id/set-password', async (ctx) => {
    const session = await requireStaff(ctx); if (!session) return;
    if (!canManageMarketers(session)) return redirect(ctx.res, '/admin/signups?err=Admin+access+required');
    const form = parseForm(await readBody(ctx.req, 16*1024));
    if (!csrfValid(session, form)) return redirect(ctx.res, '/admin/signups?err=CSRF+check+failed');
    const id = Number(ctx.params.id);
    const row = db.prepare('SELECT * FROM signups WHERE id=?').get(id);
    if(!row) return redirect(ctx.res, '/admin/signups?err=Not+found');
    const newPass = String(form.new_password || '');
    if (newPass.length < 6) return redirect(ctx.res, '/admin/signups/'+id+'?err=Password+must+be+at+least+6+characters');
    const pw = auth.hashPassword(newPass);
    db.prepare('UPDATE signups SET password_salt=?, password_hash=?, session_version=COALESCE(session_version,0)+1, updated_at=? WHERE id=?').run(pw.salt, pw.hash, now(), id);
    audit({ staffId: session.staff_id, action: 'signup.password_set_by_admin', entity: 'signup', entityId: id, detail: row.ref, ip: ctx.ip });
    try { require('./backup').sendTelegramBackup('After password set'); } catch {}
    redirect(ctx.res, '/admin/signups/'+id+'?pwset=1');
  });

  router.post('/admin/signups/:id/gift', async (ctx) => {
    const session = await requireStaff(ctx); if (!session) return;
    const id = Number(ctx.params.id);
    const row = db.prepare('SELECT * FROM signups WHERE id=?').get(id);
    if(!row) return redirect(ctx.res, '/admin/signups?err=Not+found');

    const contentType = ctx.req.headers['content-type'] || '';
    const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
    if (!boundaryMatch) return redirect(ctx.res, '/admin/signups/'+id+'?err=Not+a+multipart+upload');
    const buffer = await readBody(ctx.req, 8 * 1024 * 1024);
    const { fields, files } = parseMultipart(buffer, boundaryMatch[1] || boundaryMatch[2]);

    if (!csrfValid(session, { _csrf: fields._csrf })) return redirect(ctx.res, '/admin/signups?err=CSRF+check+failed');
    const file = files.find((f) => f.field === 'file') || files[0];
    if(!file || !file.data || !file.data.length) return redirect(ctx.res, '/admin/signups/'+id+'?err=No+file');
    const ext = path.extname(file.filename||'').toLowerCase() || '.png';
    const allowed = new Set(['.png','.jpg','.jpeg','.webp','.gif','.pdf']);
    if(!allowed.has(ext)) return redirect(ctx.res, '/admin/signups/'+id+'?err=Bad+file');
    const safeName = row.ref.replace(/[^A-Za-z0-9-]/g,'') + '-gift-' + Date.now() + ext;
    fs.writeFileSync(path.join(GIFT_DIR, safeName), file.data);
    db.prepare('UPDATE signups SET gift_path=?, gift_note=?, updated_at=? WHERE id=?').run(safeName, String(fields.gift_note||'').slice(0,200)||null, now(), id);
    redirect(ctx.res, '/admin/signups/'+id+'?ok=Gift+uploaded');
  });

  router.get('/admin/claims', async (ctx) => {
    const session = await requireStaff(ctx);
    if (!session) return;

    const filter = STATUSES.includes(ctx.query.status) ? ctx.query.status : null;
    const rows = db
      .prepare(
        `SELECT c.id, c.ref, c.family_name, c.phone, c.city, c.status, c.created_at, c.claimed_at,
                d.flag, d.country_code
           FROM claims c LEFT JOIN destinations d ON d.id = c.destination_id
          ${filter ? 'WHERE c.status = ?' : ''}
          ORDER BY c.id DESC LIMIT 200`
      )
      .all(...(filter ? [filter] : []));

    const filterLinks = ['all', ...STATUSES]
      .map((s) => {
        const active = (s === 'all' && !filter) || s === filter;
        const href = s === 'all' ? '/admin/claims' : `/admin/claims?status=${s}`;
        return `<a class="btn btn-sm ${active ? '' : 'btn-ghost'}" href="${href}">${esc(s)}</a>`;
      })
      .join(' ');

    const table = rows
      .map(
        (c) => `<tr>
          <td class="mono"><a href="/admin/claims/${c.id}">${esc(c.ref)}</a></td>
          <td>${esc(c.flag || '')} ${esc(c.country_code || '')}</td>
          <td>${esc(c.family_name || 'â€”')}</td>
          <td class="nowrap">${esc(canSeePii(session) ? c.phone || 'â€”' : maskPhone(c.phone))}</td>
          <td>${esc(c.city || 'â€”')}</td>
          <td>${statusBadge('en', ctx.t, c.status)}</td>
          <td class="nowrap muted">${esc((c.claimed_at || c.created_at).slice(0, 16).replace('T', ' '))}</td>
        </tr>`
      )
      .join('');

    const body = `
${flash(ctx.query)}
<h1>Claims</h1>
<p><a class="btn" href="/admin/claims/new">+ Generate new share link</a></p>
<p>${filterLinks}</p>
<div class="panel">
  <div class="table-scroll">
    <table>
      <tr><th>Ref</th><th></th><th>Family</th><th>Phone</th><th>City</th><th>Status</th><th>Created</th></tr>
      ${table || '<tr><td colspan="7" class="muted">Nothing here yet.</td></tr>'}
    </table>
  </div>
  <p><a class="btn" href="/admin/claims/new">Create a claim</a></p>
</div>`;

    sendHtml(ctx.res, 200, adminPage({ title: 'Claims', staff: session, csrf: session.csrf, body }));
  });

  router.get('/admin/claims/new', async (ctx) => {
    const session = await requireStaff(ctx);
    if (!session) return;

    const options = listDestinations('en', { onlyEligible: false })
      .map((d) => `<option value="${d.id}">${esc(d.flag)} ${esc(d.name)} (${esc(d.country_code)})</option>`)
      .join('');

    const localeOptions = LOCALES.map(
      (l) => `<option value="${esc(l.code)}">${esc(l.label)} (${esc(l.code)})</option>`
    ).join('');

    const body = `
<h1>Create a claim</h1>
<div class="panel">
  <p class="muted">A single-use private link is generated. Send it to one family only.</p>
  <form method="post" action="/admin/claims">
    <input type="hidden" name="_csrf" value="${esc(session.csrf)}">

    <label for="destination_id">Destination</label>
    <select id="destination_id" name="destination_id" required>${options}</select>

    <label for="locale">Language of the card page</label>
    <select id="locale" name="locale">${localeOptions}</select>

    <label for="family_name">Family name (optional â€” the family can fill this in)</label>
    <input id="family_name" name="family_name" type="text" maxlength="120">

    <label for="city">City (optional)</label>
    <input id="city" name="city" type="text" maxlength="120">

    <label for="note">Internal note (optional)</label>
    <input id="note" name="note" type="text" maxlength="200">

    <div class="form-actions">
      <button class="btn" type="submit">Create claim link</button>
    </div>
  </form>
</div>`;
    sendHtml(ctx.res, 200, adminPage({ title: 'New claim', staff: session, csrf: session.csrf, body }));
  });

  router.post('/admin/claims', async (ctx) => {
    const session = await requireStaff(ctx);
    if (!session) return;

    const form = parseForm(await readBody(ctx.req, 64 * 1024));
    if (!csrfValid(session, form)) return redirect(ctx.res, '/admin/claims?err=CSRF+check+failed');

    const destinationId = Number(form.destination_id) || null;
    const familyName = String(form.family_name || '').trim().slice(0, 120) || null;
    const city = String(form.city || '').trim().slice(0, 120) || null;
    const locale = LOCALES.some((l) => l.code === form.locale) ? form.locale : 'en';

    const ref = newRef();
    const token = newToken();
    const expiresAt = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString();

    const result = db
      .prepare(
        `INSERT INTO claims (ref, token_hash, token_enc, destination_id, family_name, city, locale,
                             status, optout_token, created_at, expires_at, updated_at, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?, ?, ?, ?)`
      )
      .run(
        ref,
        hashToken(token),
        encryptToken(token),
        destinationId,
        familyName,
        city,
        locale,
        mailer.optoutToken(),
        now(),
        expiresAt,
        now(),
        session.staff_id
      );

    const claimId = Number(result.lastInsertRowid);
    addEvent(claimId, 'reserved', null);
    audit({
      staffId: session.staff_id,
      action: 'claim.create',
      entity: 'claim',
      entityId: ref,
      ip: ctx.ip
    });

    redirect(ctx.res, `/admin/claims/${claimId}?ok=${encodeURIComponent('Claim created. Copy the private link below.')}`);
  });

  router.get('/admin/claims/:id', async (ctx) => {
    const session = await requireStaff(ctx);
    if (!session) return;

    const claim = db
      .prepare(
        `SELECT c.*, d.flag, d.country_code,
                (SELECT name FROM destination_translations WHERE destination_id = d.id AND locale = 'en') AS dest_name
           FROM claims c LEFT JOIN destinations d ON d.id = c.destination_id
          WHERE c.id = ?`
      )
      .get(Number(ctx.params.id));

    if (!claim) return redirect(ctx.res, '/admin/claims?err=Claim+not+found');

    const link = claimLink(claim);
    const legacy = legacyClaimLink(claim);

    const timeline = db
      .prepare('SELECT status, note, created_at FROM claim_events WHERE claim_id = ? ORDER BY id')
      .all(claim.id)
      .map(
        (e) =>
          `<li><strong>${esc(e.status)}</strong> <span class="muted">Â· ${esc(
            e.created_at.slice(0, 16).replace('T', ' ')
          )}</span>${e.note ? `<br><span class="muted">${esc(e.note)}</span>` : ''}</li>`
      )
      .join('');

    const statusOptions = STATUSES.map(
      (s) => `<option value="${s}"${claim.status === s ? ' selected' : ''}>${esc(s)}</option>`
    ).join('');

    const body = `
${flash(ctx.query)}
<h1>${esc(claim.ref)} ${statusBadge('en', ctx.t, claim.status)}</h1>

<div class="panel">
  <h2>Private claim link</h2>
  ${link
    ? `<div class="copybox">${esc(link)}</div>
  <p class="hint">Share this short link with one family. It works in any browser, in any country. Anyone with the link can open that family's page, so send it privately.</p>
  <p><a class="btn btn-sm btn-ghost" href="${esc(link)}" target="_blank" rel="noopener">Open claim page</a></p>
  ${legacy ? `<details class="legacy-details muted"><summary>Legacy long link (still works)</summary><div class="copybox">${esc(legacy)}</div></details>` : ''}`
    : '<p class="muted">Link unavailable.</p>'}
</div>

<div class="panel">
  <h2>Family details</h2>
  <table>
    <tr><th>Name</th><td>${esc(claim.family_name || 'â€”')}</td></tr>
    <tr><th>Phone</th><td>${esc(canSeePii(session) ? claim.phone || 'â€”' : maskPhone(claim.phone))}</td></tr>
    <tr><th>Email</th><td>${esc(
      canSeePii(session)
        ? claim.email || 'â€”'
        : claim.email
          ? claim.email.replace(/^(.)(.*)@/, (m, a, b) => `${a}${'â€¢'.repeat(Math.min(6, b.length))}@`)
          : 'â€”'
    )}${
      claim.email_optout
        ? ' <span class="badge">no bulk email</span>'
        : ''
    }</td></tr>
    <tr><th>City</th><td>${esc(claim.city || 'â€”')}</td></tr>
    <tr><th>Destination</th><td>${esc(claim.flag || '')} ${esc(claim.dest_name || 'â€”')} (${esc(claim.country_code || 'â€”')})</td></tr>
    <tr><th>Language</th><td>${esc(claim.locale)}</td></tr>
    <tr><th>Gift preference</th><td>${esc(claim.gift_preference || '?')}</td></tr>
    <tr><th>Created</th><td>${esc(claim.created_at.slice(0, 16).replace('T', ' '))}</td></tr>
    <tr><th>Link expires</th><td>${esc((claim.expires_at || 'â€”').slice(0, 16).replace('T', ' '))}</td></tr>
  </table>
</div>

<div class="panel">
  <h2>Update status</h2>
  <form method="post" action="/admin/claims/${claim.id}">
    <input type="hidden" name="_csrf" value="${esc(session.csrf)}">
    <label for="status">Status</label>
    <select id="status" name="status">${statusOptions}</select>
    <label for="note">Note (visible on the family's page)</label>
    <input id="note" name="note" type="text" maxlength="200">
    <div class="form-actions"><button class="btn" type="submit">Save status</button></div>
  </form>
</div>

<div class="panel">
  <h2>Package tracking (admin)</h2>
  <p class="muted">Set this when a parcel is sent. The family sees this on their private page. Use a real carrier tracking link.</p>
  <form method="post" action="/admin/claims/${claim.id}/tracking">
    <input type="hidden" name="_csrf" value="${esc(session.csrf)}">
    <label for="tracking_code">Tracking code (for recipient)</label>
    <input id="tracking_code" name="tracking_code" type="text" maxlength="40" value="${esc(claim.tracking_code || '')}" placeholder="TRK-XXXXXX">
    <label for="tracking_status">Delivery status</label>
    <select id="tracking_status" name="tracking_status">
      ${['','Claim received','Reserved','Packed','Shipped','In transit','Out for delivery','Delivered','On hold'].map(v => '<option value="'+esc(v)+'"'+(String(claim.tracking_status||'')===v?' selected':'')+'>'+(v||'-- not set --')+'</option>').join('')}
    </select>
    <label for="tracking_location">Current location</label>
    <input id="tracking_location" name="tracking_location" type="text" maxlength="120" value="${esc(claim.tracking_location || '')}" placeholder="e.g. Bangkok sorting center">
    <label for="tracking_eta">Estimated delivery (optional)</label>
    <input id="tracking_eta" name="tracking_eta" type="text" maxlength="60" value="${esc(claim.tracking_eta || '')}" placeholder="YYYY-MM-DD or text">
    <label for="tracking_carrier">Carrier name</label>
    <input id="tracking_carrier" name="tracking_carrier" type="text" maxlength="80" value="${esc(claim.tracking_carrier || '')}" placeholder="DHL / Royal Mail / UPS">
    <label for="tracking_number">Carrier tracking number</label>
    <input id="tracking_number" name="tracking_number" type="text" maxlength="120" value="${esc(claim.tracking_number || '')}">
    <label for="tracking_url">Tracking link (official carrier URL)</label>
    <input id="tracking_url" name="tracking_url" type="url" maxlength="500" value="${esc(claim.tracking_url || '')}" placeholder="https://...">
    <label for="tracking_note">Note for the family (optional)</label>
    <input id="tracking_note" name="tracking_note" type="text" maxlength="200" value="${esc(claim.tracking_note || '')}">
    <div class="form-actions"><button class="btn" type="submit">Save tracking</button></div>
  </form>
</div>

<div class="panel">
  <h2>Gift / cargo picture</h2>
  ${claim.gift_path
    ? `<p>Current file: <span class="mono">${esc(path.basename(claim.gift_path))}</span></p>
       ${claim.gift_note ? `<p class="muted">${esc(claim.gift_note)}</p>` : ''}`
    : '<p class="muted">Nothing uploaded yet.</p>'}
  <form method="post" action="/admin/claims/${claim.id}/gift" enctype="multipart/form-data">
    <input type="hidden" name="_csrf" value="${esc(session.csrf)}">
    <label for="file">Image or PDF (max 8 MB)</label>
    <input id="file" name="file" type="file" accept="image/png,image/jpeg,image/webp,image/gif,application/pdf" required>
    <label for="gift_note">Message for the family (optional)</label>
    <input id="gift_note" name="gift_note" type="text" maxlength="200">
    <div class="form-actions"><button class="btn" type="submit">Upload and publish</button></div>
  </form>
</div>

<div class="panel">
  <h2>History</h2>
  <ul>${timeline || '<li class="muted">No events.</li>'}</ul>
</div>`;

    sendHtml(ctx.res, 200, adminPage({ title: claim.ref, staff: session, csrf: session.csrf, body }));
  });

  router.post('/admin/claims/:id', async (ctx) => {
    const session = await requireStaff(ctx);
    if (!session) return;

    const form = parseForm(await readBody(ctx.req, 32 * 1024));
    if (!csrfValid(session, form)) return redirect(ctx.res, '/admin/claims?err=CSRF+check+failed');

    const id = Number(ctx.params.id);
    const status = STATUSES.includes(form.status) ? form.status : null;
    if (!status) return redirect(ctx.res, `/admin/claims/${id}?err=Unknown+status`);

    const note = String(form.note || '').trim().slice(0, 200) || null;

    db.prepare('UPDATE claims SET status = ?, updated_at = ? WHERE id = ?').run(status, now(), id);
    addEvent(id, status, note);
    audit({ staffId: session.staff_id, action: 'claim.status', entity: 'claim', entityId: id, detail: status, ip: ctx.ip });

    redirect(ctx.res, `/admin/claims/${id}?ok=Status+updated`);
  });

  router.post('/admin/claims/:id/tracking', async (ctx) => {
    const session = await requireStaff(ctx);
    if (!session) return;

    const form = parseForm(await readBody(ctx.req, 32 * 1024));
    if (!csrfValid(session, form)) return redirect(ctx.res, '/admin/claims?err=CSRF+check+failed');

    const id = Number(ctx.params.id);
    const trackingCode = String(form.tracking_code || '').trim().slice(0, 40) || null;
    const trackingStatus = String(form.tracking_status || '').trim().slice(0, 40) || null;
    const trackingLocation = String(form.tracking_location || '').trim().slice(0, 120) || null;
    const trackingEta = String(form.tracking_eta || '').trim().slice(0, 60) || null;
    const trackingCarrier = String(form.tracking_carrier || '').trim().slice(0, 80) || null;
    const trackingNumber = String(form.tracking_number || '').trim().slice(0, 120) || null;
    let trackingUrl = String(form.tracking_url || '').trim().slice(0, 500) || null;
    if (trackingUrl && !/^https?:\/\//i.test(trackingUrl)) trackingUrl = null;
    const trackingNote = String(form.tracking_note || '').trim().slice(0, 200) || null;
    const ts = now();

    db.prepare(
      `UPDATE claims
          SET tracking_code = COALESCE(?, tracking_code),
              tracking_status = ?, tracking_location = ?, tracking_eta = ?,
              tracking_carrier = ?, tracking_number = ?, tracking_url = ?, tracking_note = ?,
              tracking_updated_at = ?, updated_at = ?
        WHERE id = ?`
    ).run(trackingCode, trackingStatus, trackingLocation, trackingEta, trackingCarrier, trackingNumber, trackingUrl, trackingNote, ts, ts, id);

    addEvent(id, 'tracking_update', [trackingStatus, trackingLocation, trackingNote].filter(Boolean).join(' | ') || 'Tracking updated');
    audit({ staffId: session.staff_id, action: 'claim.tracking', entity: 'claim', entityId: id, detail: trackingStatus || trackingNumber || 'updated', ip: ctx.ip });
    redirect(ctx.res, `/admin/claims/${id}?ok=Tracking+updated`);
  });

  router.post('/admin/claims/:id/gift', async (ctx) => {
    const session = await requireStaff(ctx);
    if (!session) return;

    const id = Number(ctx.params.id);
    const claim = db.prepare('SELECT * FROM claims WHERE id = ?').get(id);
    if (!claim) return redirect(ctx.res, '/admin/claims?err=Claim+not+found');

    const contentType = ctx.req.headers['content-type'] || '';
    const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
    if (!boundaryMatch) return redirect(ctx.res, `/admin/claims/${id}?err=Not+a+multipart+upload`);

    const buffer = await readBody(ctx.req, 8 * 1024 * 1024);
    const { fields, files } = parseMultipart(buffer, boundaryMatch[1] || boundaryMatch[2]);

    if (!csrfValid(session, fields)) return redirect(ctx.res, `/admin/claims/${id}?err=CSRF+check+failed`);

    const file = files.find((f) => f.field === 'file');
    if (!file || !file.data || file.data.length === 0) {
      return redirect(ctx.res, `/admin/claims/${id}?err=No+file+received`);
    }

    const ext = path.extname(file.filename || '').toLowerCase();
    if (!ALLOWED_EXT.has(ext)) {
      return redirect(ctx.res, `/admin/claims/${id}?err=Unsupported+file+type`);
    }

    const safeName = `${claim.ref.replace(/[^A-Za-z0-9-]/g, '')}-${Date.now()}${ext}`;
    fs.writeFileSync(path.join(GIFT_DIR, safeName), file.data);

    const note = String(fields.gift_note || '').trim().slice(0, 200) || null;

    db.prepare(
      `UPDATE claims SET gift_path = ?, gift_note = ?, status = 'card_ready', updated_at = ? WHERE id = ?`
    ).run(safeName, note, now(), id);

    addEvent(id, 'card_ready', null);
    audit({ staffId: session.staff_id, action: 'claim.gift', entity: 'claim', entityId: id, detail: safeName, ip: ctx.ip });

    await telegram.notify(
      `<b>Card published</b> Â· ${telegram.escapeHtml(claim.ref)}\n` +
        `Family: ${telegram.escapeHtml(claim.family_name || 'â€”')}\n` +
        `File: ${telegram.escapeHtml(safeName)}`
    );

    redirect(ctx.res, `/admin/claims/${id}?ok=Card+published`);
  });

  /* -------------------------- destinations -------------------------- */

  /* ---------------------------- marketers ---------------------------- */

  router.get('/admin/marketers', async (ctx) => {
    const session = await requireStaff(ctx); if (!session) return;
    if (!canManageMarketers(session)) return redirect(ctx.res, '/admin?err=Not+allowed');
    const q = String(ctx.query.q || '').trim();
    const rows = marketers.listMarketers(q);
    const table = rows.map((m) => `<tr>
      <td>${esc(m.name)}</td>
      <td class="mono">${esc(m.code)}</td>
      <td>${esc(m.country || '-')}</td>
      <td>${esc(String(m.clicks || 0))}</td>
      <td>${esc(String(m.signup_count || 0))}</td>
      <td>${m.active ? '<span class="badge badge-ok">active</span>' : '<span class="badge">paused</span>'}</td>
      <td class="nowrap">
        <a class="btn btn-sm btn-ghost" href="/admin/marketers/${m.id}">Open</a>
        <form class="inline-form" method="post" action="/admin/marketers/${m.id}/toggle">
          <input type="hidden" name="_csrf" value="${esc(session.csrf)}">
          <button class="btn btn-sm" type="submit">${m.active ? 'Pause' : 'Activate'}</button>
        </form>
      </td>
    </tr>`).join('');

    const body = `
${flash(ctx.query)}
<h1>Marketers</h1>
<p class="muted">Create a unique code for each partner, organisation or promoter. Their link is <span class="mono">${esc(BASE_URL)}/m/CODE</span>. Every signup that arrives through that link is listed under their name. Member referral links stay separate.</p>
<div class="panel">
  <h2>Add a marketer</h2>
  <form method="post" action="/admin/marketers">
    <input type="hidden" name="_csrf" value="${esc(session.csrf)}">
    <label>Name *</label><input name="name" type="text" maxlength="120" required>
    <label>Email</label><input name="email" type="email" maxlength="200">
    <label>Phone / WhatsApp</label><input name="phone" type="text" maxlength="60">
    <label>Country</label><input name="country" type="text" maxlength="40" placeholder="TH, MY, MM, ID, VN...">
    <label>Note</label><textarea name="note" rows="2" maxlength="1000" placeholder="Organisation, contact person, campaign..."></textarea>
    <div class="form-actions"><button class="btn" type="submit">Create marketer code</button></div>
  </form>
</div>
<div class="panel">
  <h2>Marketer list</h2>
  <form method="get" action="/admin/marketers" class="inline-form" style="margin-bottom:12px;gap:8px;flex-wrap:wrap;">
    <input name="q" type="search" value="${esc(q)}" placeholder="Search name, code, email or phone">
    <button class="btn btn-sm" type="submit">Search</button>
    <a class="btn btn-sm btn-ghost" href="/admin/marketers.csv">Export CSV</a>
  </form>
  <div class="table-scroll"><table>
    <tr><th>Name</th><th>Code</th><th>Country</th><th>Clicks</th><th>Signups</th><th>Status</th><th>Actions</th></tr>
    ${table || '<tr><td colspan="7" class="muted">No marketers yet.</td></tr>'}
  </table></div>
</div>`;
    sendHtml(ctx.res, 200, adminPage({ title: 'Marketers', staff: session, csrf: session.csrf, body }));
  });

  router.post('/admin/marketers', async (ctx) => {
    const session = await requireStaff(ctx); if (!session) return;
    if (!canManageMarketers(session)) return redirect(ctx.res, '/admin?err=Not+allowed');
    const form = parseForm(await readBody(ctx.req, 32 * 1024));
    if (!csrfValid(session, form)) return redirect(ctx.res, '/admin/marketers?err=CSRF+check+failed');
    try {
      const m = marketers.createMarketer(form);
      audit({ staffId: session.staff_id, action: 'marketer.create', entity: 'marketer', entityId: m.id, detail: m.code, ip: ctx.ip });
      redirect(ctx.res, '/admin/marketers/' + m.id + '?ok=Created');
    } catch (e) {
      redirect(ctx.res, '/admin/marketers?err=' + encodeURIComponent(e.message || 'Could not create marketer'));
    }
  });

  router.get('/admin/marketers.csv', async (ctx) => {
    const session = await requireStaff(ctx); if (!session) return;
    if (!canManageMarketers(session)) return redirect(ctx.res, '/admin?err=Not+allowed');
    const cell = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
    const rows = marketers.listMarketers('');
    const lines = [
      ['code', 'name', 'email', 'phone', 'country', 'active', 'clicks', 'signups', 'created_at']
        .map(cell)
        .join(',')
    ];
    for (const m of rows) {
      lines.push(
        [m.code, m.name, m.email || '', m.phone || '', m.country || '', m.active ? 1 : 0, m.clicks || 0, m.signup_count || 0, m.created_at]
          .map(cell)
          .join(',')
      );
    }
    ctx.res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="marketers.csv"',
      'Cache-Control': 'no-store'
    });
    ctx.res.end(lines.join('\r\n'));
  });

  router.get('/admin/marketers/:id', async (ctx) => {
    const session = await requireStaff(ctx); if (!session) return;
    if (!canManageMarketers(session)) return redirect(ctx.res, '/admin?err=Not+allowed');
    const m = marketers.getMarketer(ctx.params.id);
    if (!m) return redirect(ctx.res, '/admin/marketers?err=Not+found');
    const stats = marketers.statsFor(m.id);
    const signups = marketers.signupsFor(m.id);
    const share = BASE_URL + '/m/' + m.code;
    const signupRows = signups.map((s) => `<tr>
      <td class="mono"><a href="/admin/signups/${s.id}">${esc(s.ref)}</a></td>
      <td>${esc(s.name || '')}</td>
      <td>${esc(canSeePii(session) ? s.phone || '-' : maskPhone(s.phone || ''))}</td>
      <td>${esc(s.city || '')} / ${esc(s.country || '')}</td>
      <td>${esc(s.status)}</td>
      <td class="nowrap">${esc(String(s.created_at || '').slice(0, 10))}</td>
    </tr>`).join('');
    const body = `
${flash(ctx.query)}
<h1>${esc(m.name)}</h1>
<p class="muted">Marketer code <span class="mono">${esc(m.code)}</span> &middot; ${m.active ? '<span class="badge badge-ok">active</span>' : '<span class="badge">paused</span>'}</p>
<div class="panel">
  <h2>Share link</h2>
  <p class="muted">Give this link to the marketer. It is short, free and works on any phone. It opens the signup page with their code already filled in.</p>
  <p><input type="text" value="${esc(share)}" readonly style="width:100%;" aria-label="Marketer share link"></p>
  <p><a class="btn btn-sm" href="${esc(share)}" target="_blank" rel="noopener">Open link</a></p>
  <p class="muted small">QR code:</p>
  <img loading="lazy" src="https://api.qrserver.com/v1/create-qr-code/?size=180x180&data=${encodeURIComponent(share)}" alt="Marketer QR code" width="180" height="180" style="border-radius:12px;border:1px solid #eadcc5;background:#fff;">
</div>
<div class="panel">
  <h2>Results</h2>
  <p><strong>Link clicks:</strong> ${esc(String(m.clicks || 0))} &middot; <strong>Signups:</strong> ${esc(String(stats.total))} &middot; <strong>Approved:</strong> ${esc(String(stats.approved))} &middot; <strong>Delivered:</strong> ${esc(String(stats.delivered))} &middot; <strong>Pending:</strong> ${esc(String(stats.pending))}</p>
  <p class="muted">Clicks are counted once per visit to the marketer link. Signups are counted once per completed registration.</p>
</div>
<div class="panel">
  <h2>Edit marketer</h2>
  <form method="post" action="/admin/marketers/${m.id}">
    <input type="hidden" name="_csrf" value="${esc(session.csrf)}">
    <label>Name *</label><input name="name" type="text" maxlength="120" value="${esc(m.name)}" required>
    <label>Email</label><input name="email" type="email" maxlength="200" value="${esc(m.email || '')}">
    <label>Phone / WhatsApp</label><input name="phone" type="text" maxlength="60" value="${esc(m.phone || '')}">
    <label>Country</label><input name="country" type="text" maxlength="40" value="${esc(m.country || '')}">
    <label>Note</label><textarea name="note" rows="2" maxlength="1000">${esc(m.note || '')}</textarea>
    <label>Status</label>
    <select name="active"><option value="1"${m.active ? ' selected' : ''}>Active (link works)</option><option value="0"${m.active ? '' : ' selected'}>Paused (link stops attributing)</option></select>
    <div class="form-actions"><button class="btn" type="submit">Save marketer</button></div>
  </form>
</div>
<div class="panel">
  <h2>Signups through this marketer</h2>
  <p class="muted">${stats.total ? 'Every family that registered with this marketer code.' : 'No signups through this code yet.'}</p>
  <div class="table-scroll"><table>
    <tr><th>Signup code</th><th>Name</th><th>Phone</th><th>City / country</th><th>Status</th><th>Date</th></tr>
    ${signupRows || '<tr><td colspan="6" class="muted">No signups yet.</td></tr>'}
  </table></div>
</div>
<div class="panel">
  <h2>Remove marketer</h2>
  <p class="muted">This deletes the marketer and their link. Signups are kept, but they will no longer show this marketer's name.</p>
  <form method="post" action="/admin/marketers/${m.id}/delete">
    <input type="hidden" name="_csrf" value="${esc(session.csrf)}">
    <label><input type="checkbox" name="confirm" value="1" required> Yes, remove this marketer</label>
    <button class="btn btn-sm btn-ghost" type="submit">Remove marketer</button>
  </form>
</div>`;
    sendHtml(ctx.res, 200, adminPage({ title: 'Marketer ' + m.code, staff: session, csrf: session.csrf, body }));
  });

  router.post('/admin/marketers/:id', async (ctx) => {
    const session = await requireStaff(ctx); if (!session) return;
    if (!canManageMarketers(session)) return redirect(ctx.res, '/admin?err=Not+allowed');
    const form = parseForm(await readBody(ctx.req, 32 * 1024));
    if (!csrfValid(session, form)) return redirect(ctx.res, '/admin/marketers?err=CSRF+check+failed');
    const m = marketers.updateMarketer(ctx.params.id, form);
    if (!m) return redirect(ctx.res, '/admin/marketers?err=Not+found');
    audit({ staffId: session.staff_id, action: 'marketer.update', entity: 'marketer', entityId: m.id, detail: m.code, ip: ctx.ip });
    redirect(ctx.res, '/admin/marketers/' + m.id + '?ok=Saved');
  });

  router.post('/admin/marketers/:id/toggle', async (ctx) => {
    const session = await requireStaff(ctx); if (!session) return;
    if (!canManageMarketers(session)) return redirect(ctx.res, '/admin?err=Not+allowed');
    const form = parseForm(await readBody(ctx.req, 16 * 1024));
    if (!csrfValid(session, form)) return redirect(ctx.res, '/admin/marketers?err=CSRF+check+failed');
    const m = marketers.getMarketer(ctx.params.id);
    if (!m) return redirect(ctx.res, '/admin/marketers?err=Not+found');
    db.prepare('UPDATE marketers SET active = 1 - active, updated_at = ? WHERE id = ?').run(now(), m.id);
    audit({ staffId: session.staff_id, action: 'marketer.toggle', entity: 'marketer', entityId: m.id, detail: m.code, ip: ctx.ip });
    redirect(ctx.res, '/admin/marketers?ok=Marketer+updated');
  });

  router.post('/admin/marketers/:id/delete', async (ctx) => {
    const session = await requireStaff(ctx); if (!session) return;
    if (!canManageMarketers(session)) return redirect(ctx.res, '/admin?err=Not+allowed');
    const form = parseForm(await readBody(ctx.req, 16 * 1024));
    if (!csrfValid(session, form)) return redirect(ctx.res, '/admin/marketers?err=CSRF+check+failed');
    const m = marketers.getMarketer(ctx.params.id);
    if (!m) return redirect(ctx.res, '/admin/marketers?err=Not+found');
    if (form.confirm !== '1') return redirect(ctx.res, '/admin/marketers/' + m.id + '?err=Tick+the+box+to+confirm');
    db.prepare('UPDATE signups SET marketer_id = NULL WHERE marketer_id = ?').run(m.id);
    db.prepare('DELETE FROM marketers WHERE id = ?').run(m.id);
    audit({ staffId: session.staff_id, action: 'marketer.delete', entity: 'marketer', entityId: m.id, detail: m.code, ip: ctx.ip });
    redirect(ctx.res, '/admin/marketers?ok=Marketer+removed');
  });

  router.get('/admin/destinations', async (ctx) => {
    const session = await requireStaff(ctx);
    if (!session) return;

    const rows = db
      .prepare(
        `SELECT d.id, d.country_code, d.flag, d.eligible,
                (SELECT name FROM destination_translations WHERE destination_id = d.id AND locale = 'en') AS name
           FROM destinations d ORDER BY d.sort_order, d.id`
      )
      .all();

    const table = rows
      .map(
        (d) => `<tr>
          <td>${esc(d.flag)} ${esc(d.country_code)}</td>
          <td>${esc(d.name || 'â€”')}</td>
          <td>${d.eligible ? '<span class="badge badge-ok">live</span>' : '<span class="badge">hidden</span>'}</td>
          <td class="nowrap">
            <a class="btn btn-sm btn-ghost" href="/admin/destinations/${d.id}">Edit</a>
            <form class="inline-form" method="post" action="/admin/destinations/${d.id}/toggle">
              <input type="hidden" name="_csrf" value="${esc(session.csrf)}">
              <button class="btn btn-sm" type="submit">${d.eligible ? 'Hide' : 'Publish'}</button>
            </form>
          </td>
        </tr>`
      )
      .join('');

    const body = `
${flash(ctx.query)}
<h1>Destinations</h1>
<p class="muted">Only "live" countries appear on the public site.</p>
<div class="panel">
  <div class="table-scroll">
    <table>
      <tr><th>Code</th><th>Name (EN)</th><th>Visible</th><th>Actions</th></tr>
      ${table}
    </table>
  </div>
</div>`;
    sendHtml(ctx.res, 200, adminPage({ title: 'Destinations', staff: session, csrf: session.csrf, body }));
  });

  router.post('/admin/destinations/:id/toggle', async (ctx) => {
    const session = await requireStaff(ctx);
    if (!session) return;
    const form = parseForm(await readBody(ctx.req, 16 * 1024));
    if (!csrfValid(session, form)) return redirect(ctx.res, '/admin/destinations?err=CSRF+check+failed');

    const id = Number(ctx.params.id);
    db.prepare('UPDATE destinations SET eligible = 1 - eligible WHERE id = ?').run(id);
    audit({ staffId: session.staff_id, action: 'destination.toggle', entity: 'destination', entityId: id, ip: ctx.ip });
    redirect(ctx.res, '/admin/destinations?ok=Destination+updated');
  });

  router.get('/admin/destinations/:id', async (ctx) => {
    const session = await requireStaff(ctx);
    if (!session) return;

    const id = Number(ctx.params.id);
    const dest = db.prepare('SELECT * FROM destinations WHERE id = ?').get(id);
    if (!dest) return redirect(ctx.res, '/admin/destinations?err=Not+found');

    const translations = db
      .prepare('SELECT locale, name, blurb, cities FROM destination_translations WHERE destination_id = ?')
      .all(id);
    const byLocale = Object.fromEntries(translations.map((r) => [r.locale, r]));

    const groups = LOCALES.map((l) => {
      const row = byLocale[l.code] || { name: '', blurb: '', cities: '' };
      return `
      <div class="panel">
        <h3>${esc(l.label)} <span class="muted mono">${esc(l.code)}</span></h3>
        <label>Name</label>
        <input name="name_${esc(l.code)}" type="text" maxlength="120" value="${esc(row.name)}">
        <label>Blurb</label>
        <textarea name="blurb_${esc(l.code)}" maxlength="600">${esc(row.blurb)}</textarea>
        <label>Cities</label>
        <input name="cities_${esc(l.code)}" type="text" maxlength="200" value="${esc(row.cities)}">
      </div>`;
    }).join('');

    const body = `
<h1>${esc(dest.flag)} ${esc(dest.country_code)}</h1>
<form method="post" action="/admin/destinations/${dest.id}">
  <input type="hidden" name="_csrf" value="${esc(session.csrf)}">
  ${groups}
  <div class="form-actions"><button class="btn" type="submit">Save translations</button></div>
</form>`;

    sendHtml(ctx.res, 200, adminPage({ title: `Destination ${dest.country_code}`, staff: session, csrf: session.csrf, body }));
  });

  router.post('/admin/destinations/:id', async (ctx) => {
    const session = await requireStaff(ctx);
    if (!session) return;

    const id = Number(ctx.params.id);
    const form = parseForm(await readBody(ctx.req, 256 * 1024));
    if (!csrfValid(session, form)) return redirect(ctx.res, `/admin/destinations/${id}?err=CSRF+check+failed`);

    const upsert = db.prepare(
      `INSERT INTO destination_translations (destination_id, locale, name, blurb, cities)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(destination_id, locale)
       DO UPDATE SET name = excluded.name, blurb = excluded.blurb, cities = excluded.cities`
    );

    for (const l of LOCALES) {
      const name = String(form[`name_${l.code}`] || '').trim().slice(0, 120);
      const blurb = String(form[`blurb_${l.code}`] || '').trim().slice(0, 600);
      const cities = String(form[`cities_${l.code}`] || '').trim().slice(0, 200);
      if (!name) continue;
      upsert.run(id, l.code, name, blurb, cities);
    }

    audit({ staffId: session.staff_id, action: 'destination.update', entity: 'destination', entityId: id, ip: ctx.ip });
    redirect(ctx.res, `/admin/destinations/${id}?ok=Translations+saved`);
  });

  /* ---------------------------- messages ---------------------------- */

  const CHANNEL_LABEL = {
    web: 'Web form',
    whatsapp: 'WhatsApp',
    telegram: 'Telegram',
    line: 'LINE',
    email: 'Email'
  };

  const channelBadge = (channel) =>
    `<span class="badge badge-ch">${esc(CHANNEL_LABEL[channel] || channel || 'Web form')}</span>`;

  router.get('/admin/messages', async (ctx) => {
    const session = await requireStaff(ctx);
    if (!session) return;

    const all = db
      .prepare('SELECT * FROM support_messages ORDER BY id DESC LIMIT 500')
      .all();

    const threads = new Map();
    for (const m of all) {
      const key = threadKeyOf(m);
      if (!threads.has(key)) {
        threads.set(key, { key, latest: m, first: m, count: 0, unread: 0 });
      }
      const t = threads.get(key);
      t.count += 1;
      t.first = m; // loop is newest-first, so this ends up the oldest
      if (m.direction === 'in' && m.status === 'new') t.unread += 1;
    }

    const list = [...threads.values()].slice(0, 60);

    const rows = list
      .map((t) => {
        const m = t.latest;
        const who = m.name || (m.handle ? whatsapp.pretty(m.handle) : 'Unknown');
        return `<tr>
          <td class="nowrap muted">${esc(m.created_at.slice(0, 16).replace('T', ' '))}</td>
          <td>${t.unread ? `<span class="badge badge-warn">${t.unread} new</span> ` : ''}
              <a href="/admin/messages/${encodeURIComponent(t.key)}">${esc(who)}</a>
              <br><span class="mono muted">${esc(
                canSeePii(session) ? m.handle || 'â€”' : whatsapp.mask(m.handle)
              )}</span></td>
          <td>${channelBadge(m.channel)}</td>
          <td>${esc(m.locale || 'â€”')}</td>
          <td class="snippet">${esc(String(m.message || '').slice(0, 90))}</td>
          <td class="muted nowrap">${t.count}</td>
        </tr>`;
      })
      .join('');

    const body = `
${flash(ctx.query)}
<h1>Support conversations</h1>
<p class="muted">Each row is one person across every channel. Open a thread to read it and reply.</p>
<div class="panel">
  <div class="table-scroll">
    <table>
      <tr><th>When</th><th>Person</th><th>Channel</th><th>Lang</th><th>Last message</th><th>Msgs</th></tr>
      ${rows || '<tr><td colspan="6" class="muted">No messages yet.</td></tr>'}
    </table>
  </div>
  <p class="hint">Replies go out on WhatsApp (one tap, or automatically if the Cloud API is connected), LINE or email.
  Everything is logged here either way.</p>
</div>`;
    sendHtml(ctx.res, 200, adminPage({ title: 'Messages', staff: session, csrf: session.csrf, body }));
  });

  router.get('/admin/messages/:key', async (ctx) => {
    const session = await requireStaff(ctx);
    if (!session) return;

    const key = String(ctx.params.key || '');
    const thread = threadRows(key);
    if (!thread.length) return redirect(ctx.res, '/admin/messages?err=Conversation+not+found');

    // Opening the thread clears the "new" flag on inbound messages.
    db.prepare(`UPDATE support_messages SET status = 'read' WHERE status = 'new' AND id IN (${thread
      .map(() => '?')
      .join(',')})`).run(...thread.map((m) => m.id));

    const first = thread[0];
    const last = thread[thread.length - 1];
    const channel = first.channel || 'web';
    const handle = first.handle || null;
    const phone = handle && /^[+\d][\d\s()-]{5,}$/.test(handle) ? handle : null;

    const bubbles = thread
      .map(
        (m) => `<div class="bubble ${m.direction === 'out' ? 'out' : 'in'}">
          ${esc(m.message)}
          <div class="bubble-meta">${esc(
            m.created_at.slice(0, 16).replace('T', ' ')
          )}${m.direction === 'out' ? ` Â· ${esc(CHANNEL_LABEL[m.channel] || m.channel)}` : ''}</div>
        </div>`
      )
      .join('');

    const lastOut = [...thread].reverse().find((m) => m.direction === 'out');
    const manualLink =
      channel === 'whatsapp' && phone && lastOut
        ? whatsapp.chatLink(phone, lastOut.message)
        : null;

    const cloud = whatsapp.isCloudReady();

    const body = `
${flash(ctx.query)}
<h1>${esc(first.name || (phone ? whatsapp.pretty(phone) : 'Conversation'))}</h1>
<p class="muted">
  ${channelBadge(channel)}
  ${handle ? `<span class="mono">${esc(canSeePii(session) ? handle : whatsapp.mask(handle))}</span>` : ''}
  Â· ${thread.length} message${thread.length === 1 ? '' : 's'}
</p>

<div class="panel">
  <div class="thread">${bubbles}</div>
</div>

${
  ctx.query.manual === '1' && manualLink
    ? `<div class="notice"><strong>Reply saved.</strong> WhatsApp has no free inbound API without a Meta app,
        so open the chat and send it â€” the text is already typed in.
        <div style="margin-top:10px"><a class="btn btn-wa" href="${esc(manualLink)}" target="_blank" rel="noopener">Open WhatsApp with this reply</a></div>
      </div>`
    : ''
}

<div class="panel">
  <h2>Reply</h2>
  ${cloud ? '' : `<p class="hint">Cloud API not connected â€” the reply is recorded here and you send it with one tap.</p>`}
  <form method="post" action="/admin/messages/${encodeURIComponent(key)}/reply">
    <input type="hidden" name="_csrf" value="${esc(session.csrf)}">
    <label for="reply">Message</label>
    <textarea id="reply" name="reply" required maxlength="4000"></textarea>
    <div class="form-actions"><button class="btn" type="submit">Save &amp; send</button></div>
  </form>
</div>

<p><a class="btn btn-sm btn-ghost" href="/admin/messages">Back to all conversations</a></p>`;

    sendHtml(ctx.res, 200, adminPage({ title: 'Conversation', staff: session, csrf: session.csrf, body }));
  });

  router.post('/admin/messages/:key/reply', async (ctx) => {
    const session = await requireStaff(ctx);
    if (!session) return;

    const key = String(ctx.params.key || '');
    const thread = threadRows(key);
    if (!thread.length) return redirect(ctx.res, '/admin/messages?err=Conversation+not+found');

    const form = parseForm(await readBody(ctx.req, 64 * 1024));
    if (!csrfValid(session, form)) {
      return redirect(ctx.res, `/admin/messages/${encodeURIComponent(key)}?err=CSRF+check+failed`);
    }

    const reply = String(form.reply || '').trim().slice(0, 4000);
    if (!reply) return redirect(ctx.res, `/admin/messages/${encodeURIComponent(key)}?err=Empty+reply`);

    const first = thread[0];
    const channel = first.channel || 'web';
    const handle = first.handle || null;
    const phone = handle && /^[+\d][\d\s()-]{5,}$/.test(handle) ? handle : null;

    let status = 'manual';
    let error = null;

    if (channel === 'whatsapp' && phone && whatsapp.isCloudReady()) {
      const result = await whatsapp.sendText(phone, reply);
      status = result.ok ? 'sent' : 'failed';
      error = result.ok ? null : String(result.reason || 'send failed');
    }

    db.prepare(
      `INSERT INTO support_messages (name, email, message, locale, channel, handle, direction, staff_id, status, created_at)
       VALUES (?, NULL, ?, ?, ?, ?, 'out', ?, ?, ?)`
    ).run(
      first.name || null,
      reply,
      first.locale || 'en',
      channel,
      handle,
      session.staff_id,
      status,
      now()
    );

    audit({
      staffId: session.staff_id,
      action: 'support.reply',
      entity: 'support',
      entityId: handle || key,
      detail: `${channel}:${status}${error ? `:${error}` : ''}`,
      ip: ctx.ip
    });

    const back = `/admin/messages/${encodeURIComponent(key)}`;
    if (channel === 'whatsapp' && !whatsapp.isCloudReady()) {
      return redirect(ctx.res, `${back}?ok=Reply+recorded&manual=1`);
    }
    if (status === 'failed') {
      return redirect(ctx.res, `${back}?err=${encodeURIComponent('WhatsApp send failed: ' + error)}`);
    }
    return redirect(ctx.res, `${back}?ok=Reply+sent`);
  });

  /* ----------------------------- visits ----------------------------- */

  function ipMask(ip) {
    if (!ip) return 'â€”';
    const s = String(ip);
    if (s.includes('.')) {
      const p = s.split('.');
      return `${p[0]}.${p[1]}.â€¢.â€¢`;
    }
    return `${s.slice(0, 8)}â€¦`;
  }

  router.get('/admin/visits', async (ctx) => {
    const session = await requireStaff(ctx);
    if (!session) return;

    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const since = startOfDay.toISOString();

    const today = db.prepare('SELECT COUNT(*) AS c FROM visits WHERE created_at >= ?').get(since).c;
    const unique = db
      .prepare('SELECT COUNT(DISTINCT visitor_id) AS c FROM visits WHERE created_at >= ?')
      .get(since).c;

    const countries = db
      .prepare(
        `SELECT flag, country_name, COUNT(*) AS c FROM visits
          WHERE created_at >= ? GROUP BY country_code ORDER BY c DESC LIMIT 6`
      )
      .all(since);

    const rows = db
      .prepare('SELECT * FROM visits ORDER BY id DESC LIMIT 150')
      .all();

    const chips = countries.length
      ? countries.map((c) => `<span class="chip">${esc(c.flag || 'ðŸŒ')} ${esc(c.country_name || 'Unknown')} <b>${c.c}</b></span>`).join('')
      : '<span class="muted">No visits recorded yet today.</span>';

    const table = rows
      .map(
        (v) => `<tr>
          <td class="nowrap muted">${esc(v.created_at.slice(0, 16).replace('T', ' '))}</td>
          <td>${esc(v.flag || 'ðŸŒ')} ${esc(v.country_name || 'Unknown')}${
            v.city ? `<br><span class="muted">${esc(v.city)}</span>` : ''
          }</td>
          <td class="mono nowrap">${esc(canSeePii(session) ? v.ip || 'â€”' : ipMask(v.ip))}</td>
          <td class="mono">${esc(v.path || 'â€”')}</td>
          <td>${esc(v.locale || 'â€”')}</td>
          <td class="muted">${esc(visitors.deviceOf(v.user_agent))}</td>
        </tr>`
      )
      .join('');

    const body = `
${flash(ctx.query)}
<h1>Visitors</h1>
<p class="muted">Page views, newest first. Country and city come from the IP; a name only appears when the person gives one.</p>

<div class="stat">
  <div class="box"><span class="n">${today}</span><span class="l">Pings today</span></div>
  <div class="box"><span class="n">${unique}</span><span class="l">Unique visitors today</span></div>
  <div class="box"><span class="n">${db.prepare('SELECT COUNT(*) AS c FROM visits').get().c}</span><span class="l">Stored (90 days)</span></div>
</div>

<div class="panel">
  <h2>Where they came from today</h2>
  <p class="chips">${chips}</p>
</div>

<div class="panel">
  <h2>Recent pings</h2>
  <div class="table-scroll">
    <table>
      <tr><th>When</th><th>Location</th><th>IP</th><th>Page</th><th>Lang</th><th>Device</th></tr>
      ${table || '<tr><td colspan="6" class="muted">Nothing yet. Open the public site in a browser.</td></tr>'}
    </table>
  </div>
  <div class="btn-row">
    <a class="btn btn-sm btn-ghost" href="/admin/export/visits.csv">Export CSV</a>
    <form class="inline-form" method="post" action="/admin/visits/clear">
      <input type="hidden" name="_csrf" value="${esc(session.csrf)}">
      <button class="btn btn-sm btn-ghost" type="submit">Clear log</button>
    </form>
  </div>
</div>`;
    sendHtml(ctx.res, 200, adminPage({ title: 'Visitors', staff: session, csrf: session.csrf, body }));
  });

  router.post('/admin/visits/clear', async (ctx) => {
    const session = await requireStaff(ctx);
    if (!session) return;
    const form = parseForm(await readBody(ctx.req, 16 * 1024));
    if (!csrfValid(session, form)) return redirect(ctx.res, '/admin/visits?err=CSRF+check+failed');

    const removed = db.prepare('DELETE FROM visits').run().changes;
    audit({ staffId: session.staff_id, action: 'visits.clear', detail: String(removed), ip: ctx.ip });
    redirect(ctx.res, '/admin/visits?ok=Visitor+log+cleared');
  });

  /* -------------------------- bulk email ---------------------------- */

  const SEGMENTS = {
    all: { label: 'Everyone with an email', sql: '' },
    claimed: { label: 'Confirmed their details', sql: ` AND status IN ('claimed','card_ready','delivered')` },
    card_ready: { label: 'Card ready', sql: ` AND status = 'card_ready'` },
    delivered: { label: 'Delivered', sql: ` AND status = 'delivered'` }
  };

  function recipientsFor(segment, locale) {
    const base = `SELECT * FROM claims
                   WHERE email IS NOT NULL AND TRIM(email) <> '' AND email_optout = 0`;
    const sql = `${base}${SEGMENTS[segment] ? SEGMENTS[segment].sql : ''}${locale ? ' AND locale = ?' : ''} ORDER BY id`;
    return locale ? db.prepare(sql).all(locale) : db.prepare(sql).all();
  }

  router.get('/admin/email', async (ctx) => {
    const session = await requireStaff(ctx);
    if (!session) return;

    const st = mailer.status();
    const counts = Object.entries(SEGMENTS)
      .map(([key, seg]) => {
        const n = recipientsFor(key, null).length;
        return `<option value="${key}"${key === 'all' ? ' selected' : ''}>${esc(seg.label)} â€” ${n}</option>`;
      })
      .join('');

    const localeOptions = [
      `<option value="">Any language</option>`,
      ...LOCALES.map((l) => `<option value="${esc(l.code)}">${esc(l.label)} (${esc(l.code)})</option>`)
    ].join('');

    const body = `
${flash(ctx.query)}
<h1>Email families</h1>

<div class="panel">
  <h2>Sender status</h2>
  <p>
    ${
      st.on
        ? `<span class="badge badge-ok">${esc(st.provider)}</span> sending is on.`
        : `<span class="badge">off</span> ${esc(st.reason)}.`
    }
  </p>
  <p class="muted">
    Free tier cap: ${mailer.DAILY_CAP} per day Â· ${mailer.sentToday()} sent in the last 24h Â·
    ${mailer.remainingToday()} remaining.
  </p>
  ${
    st.on
      ? ''
      : `<p class="hint">Set EMAIL_ENABLED=true and a BREVO_API_KEY (or RESEND_API_KEY) in <span class="mono">.env</span>.
         Brevo's free tier works from a verified sender address, so you don't need a domain. Until then you can
         still use <em>Preview only</em> to check exactly what would be sent.</p>`
  }
</div>

<div class="panel">
  <h2>Compose</h2>
  <form method="post" action="/admin/email">
    <input type="hidden" name="_csrf" value="${esc(session.csrf)}">

    <label for="segment">Who receives this</label>
    <select id="segment" name="segment">${counts}</select>

    <label for="locale">Only this language (optional)</label>
    <select id="locale" name="locale">${localeOptions}</select>

    <label for="subject">Subject</label>
    <input id="subject" name="subject" type="text" maxlength="160" required
           placeholder="Your card is ready, {first_name}">

    <label for="body">Message</label>
    <textarea id="body" name="body" rows="10" required maxlength="4000"
              placeholder="Hello {name},&#10;&#10;Your card is ready to open.&#10;&#10;With warm wishes,"></textarea>
    <p class="hint">
      Personalisation: <span class="mono">{name}</span> <span class="mono">{first_name}</span>
      <span class="mono">{city}</span> <span class="mono">{ref}</span> <span class="mono">{link}</span>.
      Every email carries the no-fee promise, your Reply-To and a one-click opt-out.
    </p>

    <label class="check">
      <input type="checkbox" name="preview" value="1"> Preview only â€” don't contact anyone
    </label>

    <div class="form-actions"><button class="btn" type="submit">Send</button></div>
  </form>
</div>

<div class="panel">
  <h2>Want the list instead?</h2>
  <p class="muted">Export every address with name, phone, city and consent flag.</p>
  <a class="btn btn-sm btn-ghost" href="/admin/export/emails.csv">Download emails CSV</a>
  <a class="btn btn-sm btn-ghost" href="/admin/export/claims.csv">Download full claims CSV</a>
</div>`;

    sendHtml(ctx.res, 200, adminPage({ title: 'Email', staff: session, csrf: session.csrf, body }));
  });

  router.post('/admin/email', async (ctx) => {
    const session = await requireStaff(ctx);
    if (!session) return;

    const form = parseForm(await readBody(ctx.req, 256 * 1024));
    if (!csrfValid(session, form)) return redirect(ctx.res, '/admin/email?err=CSRF+check+failed');

    const subject = String(form.subject || '').trim().slice(0, 160);
    const text = String(form.body || '').trim().slice(0, 4000);
    const segment = SEGMENTS[form.segment] ? form.segment : 'all';
    const locale = LOCALES.some((l) => l.code === form.locale) ? form.locale : null;
    const preview = form.preview === '1';

    if (!subject || !text) return redirect(ctx.res, '/admin/email?err=Subject+and+message+are+required');

    const recipients = recipientsFor(segment, locale);
    if (!recipients.length) return redirect(ctx.res, '/admin/email?err=Nobody+in+that+segment+has+an+email');

    const cap = Math.min(mailer.remainingToday(), 200);
    const batch = preview ? recipients : recipients.slice(0, Math.max(0, cap));

    if (!preview && cap === 0) {
      return redirect(ctx.res, '/admin/email?err=Daily+cap+reached,+try+again+tomorrow');
    }

    const results = [];
    for (const claim of batch) {
      const personalSubject = mailer.fill(subject, claim);
      const personalBody = mailer.fill(text, claim);
      const r = await mailer.sendOne({
        claim,
        to: claim.email,
        subject: personalSubject,
        body: personalBody,
        segment,
        staffId: session.staff_id,
        whatsappLink: whatsapp.chatLink(),
        dryRun: preview
      });
      results.push({ ...r, name: claim.family_name || '', ref: claim.ref });
      if (!preview) await new Promise((resolve) => setTimeout(resolve, 120));
    }

    const sent = results.filter((r) => r.ok && !r.dryRun).length;
    const failed = results.filter((r) => !r.ok && !r.skipped).length;
    const skipped = results.filter((r) => r.skipped).length;
    const remaining = recipients.length - batch.length;

    audit({
      staffId: session.staff_id,
      action: preview ? 'email.preview' : 'email.bulk_send',
      entity: 'email',
      detail: `${segment}${locale ? `/${locale}` : ''} Â· ${batch.length} Â· sent ${sent} Â· failed ${failed} Â· skipped ${skipped}`,
      ip: ctx.ip
    });

    const rows = results.slice(0, 200).map(
      (r) => `<tr>
        <td class="mono">${esc(r.ref || '')}</td>
        <td>${esc(r.name || '')}</td>
        <td class="mono">${esc(r.to || '')}</td>
        <td>${
          r.dryRun
            ? '<span class="badge">preview</span>'
            : r.ok
              ? '<span class="badge badge-ok">sent</span>'
              : r.skipped
                ? '<span class="badge">skipped</span>'
                : '<span class="badge badge-warn">failed</span>'
        }</td>
        <td class="muted">${esc(r.error || '')}</td>
      </tr>`
    ).join('');

    const body = `
<h1>${preview ? 'Preview' : 'Sent'}</h1>
<div class="stat">
  <div class="box"><span class="n">${batch.length}</span><span class="l">${preview ? 'Prepared' : 'Attempted'}</span></div>
  <div class="box"><span class="n">${sent}</span><span class="l">Sent</span></div>
  <div class="box"><span class="n">${failed}</span><span class="l">Failed</span></div>
  <div class="box"><span class="n">${skipped}</span><span class="l">Skipped</span></div>
</div>
${remaining > 0 ? `<div class="notice"><strong>${remaining} more</strong> were left for the next run â€” that keeps us inside the free daily limit.</div>` : ''}
${preview ? `<div class="notice"><strong>Preview only.</strong> Nothing left this server. Untick "Preview only" to send.</div>` : ''}
<div class="panel">
  <div class="table-scroll">
    <table>
      <tr><th>Ref</th><th>Name</th><th>To</th><th>Result</th><th>Note</th></tr>
      ${rows}
    </table>
  </div>
</div>
<p><a class="btn btn-sm btn-ghost" href="/admin/email">Back to compose</a></p>`;

    sendHtml(ctx.res, 200, adminPage({ title: 'Email result', staff: session, csrf: session.csrf, body }));
  });

  /* ----------------------------- exports ---------------------------- */

  router.get('/admin/export/claims.csv', async (ctx) => {
    const session = await requireStaff(ctx);
    if (!session) return;

    // Exporting a customer list is a meaningful act: it gets an audit row.
    audit({
      staffId: session.staff_id,
      action: 'export.claims',
      entity: 'export',
      detail: 'claims.csv',
      ip: ctx.ip
    });

    const rows = db
      .prepare(
        `SELECT c.*, d.country_code, d.flag
           FROM claims c LEFT JOIN destinations d ON d.id = c.destination_id
          ORDER BY c.id`
      )
      .all();

    const pii = canSeePii(session);

    sendCsv(
      ctx.res,
      safeFilename('little-lantern-claims'),
      toCsv(
        [
          { label: 'ref', get: (r) => r.ref },
          { label: 'family_name', get: (r) => r.family_name },
          { label: 'email', get: (r) => (pii ? r.email : r.email ? 'masked' : '') },
          { label: 'phone', get: (r) => (pii ? r.phone : r.phone ? 'masked' : '') },
          { label: 'city', get: (r) => r.city },
          { label: 'country', get: (r) => r.country_code },
          { label: 'locale', get: (r) => r.locale },
          { label: 'status', get: (r) => r.status },
          { label: 'email_optout', get: (r) => (r.email_optout ? 'yes' : 'no') },
          { label: 'created_at', get: (r) => r.created_at },
          { label: 'claimed_at', get: (r) => r.claimed_at },
          { label: 'card', get: (r) => (r.gift_path ? 'yes' : 'no') }
        ],
        rows
      )
    );
  });

  router.get('/admin/export/emails.csv', async (ctx) => {
    const session = await requireStaff(ctx);
    if (!session) return;

    audit({
      staffId: session.staff_id,
      action: 'export.emails',
      entity: 'export',
      detail: 'emails.csv',
      ip: ctx.ip
    });

    const rows = db
      .prepare(
        `SELECT c.ref, c.family_name, c.email, c.phone, c.city, c.locale, c.email_optout, d.country_code
           FROM claims c LEFT JOIN destinations d ON d.id = c.destination_id
          WHERE c.email IS NOT NULL AND TRIM(c.email) <> ''
          ORDER BY c.id`
      )
      .all();

    const pii = canSeePii(session);

    sendCsv(
      ctx.res,
      safeFilename('little-lantern-emails'),
      toCsv(
        [
          { label: 'ref', get: (r) => r.ref },
          { label: 'name', get: (r) => r.family_name },
          { label: 'email', get: (r) => (pii ? r.email : 'masked') },
          { label: 'phone', get: (r) => (pii ? r.phone : r.phone ? 'masked' : '') },
          { label: 'city', get: (r) => r.city },
          { label: 'country', get: (r) => r.country_code },
          { label: 'locale', get: (r) => r.locale },
          { label: 'opt_out', get: (r) => (r.email_optout ? 'yes' : 'no') }
        ],
        rows
      )
    );
  });

  router.get('/admin/export/visits.csv', async (ctx) => {
    const session = await requireStaff(ctx);
    if (!session) return;

    audit({
      staffId: session.staff_id,
      action: 'export.visits',
      entity: 'export',
      detail: 'visits.csv',
      ip: ctx.ip
    });

    const rows = db.prepare('SELECT * FROM visits ORDER BY id').all();
    const pii = canSeePii(session);

    sendCsv(
      ctx.res,
      safeFilename('little-lantern-visits'),
      toCsv(
        [
          { label: 'time', get: (r) => r.created_at },
          { label: 'country', get: (r) => r.country_name },
          { label: 'code', get: (r) => r.country_code },
          { label: 'city', get: (r) => r.city },
          { label: 'ip', get: (r) => (pii ? r.ip : ipMask(r.ip)) },
          { label: 'page', get: (r) => r.path },
          { label: 'language', get: (r) => r.locale },
          { label: 'referrer', get: (r) => r.referrer },
          { label: 'device', get: (r) => r.user_agent }
        ],
        rows
      )
    );
  });

  /* -------------------------- opening hours ------------------------ */

  const DAY_LABEL = {
    mon: 'Monday',
    tue: 'Tuesday',
    wed: 'Wednesday',
    thu: 'Thursday',
    fri: 'Friday',
    sat: 'Saturday',
    sun: 'Sunday'
  };

  router.get('/admin/backup', async (ctx) => {
    const session = await requireStaff(ctx); if (!session) return;
    const backup = require('./backup');
    ctx.res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': 'attachment; filename="little-lantern-backup.json"',
      'Cache-Control': 'no-store'
    });
    ctx.res.end(backup.backupBuffer());
  });

  router.get('/admin/backup/uploads', async (ctx) => {
    const session = await requireStaff(ctx); if (!session) return;
    const backup = require('./backup');
    let zip = null;
    try { zip = backup.uploadsZipBuffer(); } catch (err) { return redirect(ctx.res, '/admin/settings?err=Could+not+build+files+ZIP'); }
    if (!zip) return redirect(ctx.res, '/admin/settings?err=No+uploaded+files+yet');
    ctx.res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': 'attachment; filename="little-lantern-files.zip"',
      'Cache-Control': 'no-store',
      'Content-Length': String(zip.length)
    });
    ctx.res.end(zip);
  });

  router.post('/admin/backup/github', async (ctx) => {
    const session = await requireStaff(ctx); if (!session) return;
    const form = parseForm(await readBody(ctx.req, 1024 * 1024));
    if (!csrfValid(session, form)) return redirect(ctx.res, '/admin/settings?err=CSRF+check+failed');
    const backup = require('./backup');
    if (!backup.githubEnabled()) return redirect(ctx.res, '/admin/settings?err=GitHub+backup+is+not+configured');
    const result = await backup.pushBackupToGitHub('From Admin');
    audit({ staffId: session.staff_id, action: 'backup.github', entity: 'backup', detail: result.ok ? 'saved' : String(result.reason), ip: ctx.ip });
    redirect(ctx.res, result.ok ? '/admin/settings?saved=GitHub+backup+saved' : '/admin/settings?err=GitHub+backup+failed');
  });

  router.post('/admin/backup/github-restore', async (ctx) => {
    const session = await requireStaff(ctx); if (!session) return;
    const form = parseForm(await readBody(ctx.req, 1024 * 1024));
    if (!csrfValid(session, form)) return redirect(ctx.res, '/admin/settings?err=CSRF+check+failed');
    const backup = require('./backup');
    try {
      const rows = await backup.restoreFromGitHub();
      backup.noteRestore({ ok: true, rows, source: 'github', by: 'admin' });
      audit({ staffId: session.staff_id, action: 'restore.github', entity: 'backup', detail: 'rows=' + rows, ip: ctx.ip });
      redirect(ctx.res, '/admin/settings?saved=Restored+' + rows + '+rows+from+GitHub');
    } catch (err) {
      backup.noteRestore({ ok: false, reason: err.message, source: 'github', by: 'admin' });
      redirect(ctx.res, '/admin/settings?err=' + encodeURIComponent('GitHub restore failed: ' + String(err.message || 'unknown').slice(0, 120)));
    }
  });

  router.post('/admin/backup/telegram', async (ctx) => {
    const session = await requireStaff(ctx); if (!session) return;
    const form = parseForm(await readBody(ctx.req, 1024 * 1024));
    if (!csrfValid(session, form)) return redirect(ctx.res, '/admin/settings?err=CSRF+check+failed');
    const telegram = require('./telegram');
    if (!telegram.isConfigured()) return redirect(ctx.res, '/admin/settings?err=Telegram+is+not+configured');
    const backup = require('./backup');
    backup.sendTelegramBackup('From Admin');
    const files = backup.sendTelegramUploads('From Admin');
    audit({ staffId: session.staff_id, action: 'backup.telegram', entity: 'backup', detail: 'files=' + (files.ok ? 'sent' : files.reason), ip: ctx.ip });
    redirect(ctx.res, '/admin/settings?saved=Backup+sent+to+Telegram');
  });

  router.post('/admin/restore', async (ctx) => {
    const session = await requireStaff(ctx); if (!session) return;
    const form = parseForm(await readBody(ctx.req, 5 * 1024 * 1024));
    if (!csrfValid(session, form)) return redirect(ctx.res, '/admin/settings?err=CSRF+check+failed');
    let data;
    try { data = JSON.parse(String(form.backup_json||'')); } catch { return redirect(ctx.res, '/admin/settings?err=Invalid+backup+JSON'); }
    let restored = 0;
    try { restored = require('./backup').restoreFromJson(data); } catch { return redirect(ctx.res, '/admin/settings?err=Invalid+backup+JSON'); }
    audit({ staffId: session.staff_id, action: 'restore', entity: 'backup', detail: 'rows='+restored, ip: ctx.ip });
    redirect(ctx.res, '/admin/settings?saved=Restored+' + restored + '+rows');
  });

  router.get('/admin/settings', async (ctx) => {
    const session = await requireStaff(ctx); if (!session) return;
    const keys = ['site_name','campaign','support_whatsapp','support_line','support_telegram','support_email','signups_open','visitor_pings','home_hero_title','home_hero_sub','home_cta','home_markets_sub','give1_title','give1_img','give2_title','give2_img','give3_title','give3_img'];
    const vals = {};
    for (const k of keys) { const row = db.prepare('SELECT value FROM settings WHERE key=?').get(k); vals[k]=row?row.value:''; }
    if(vals.site_name==='') vals.site_name = process.env.SITE_NAME||'Little Lantern Gifting Cargo';
    if(vals.campaign==='') vals.campaign = process.env.CAMPAIGN||'Chinese New Year 2027';
    if(vals.support_whatsapp==='') vals.support_whatsapp = process.env.SUPPORT_WHATSAPP||'';
    if(vals.support_line==='') vals.support_line = process.env.SUPPORT_LINE||'';
    if(vals.support_telegram==='') vals.support_telegram = process.env.SUPPORT_TELEGRAM||'';
    if(vals.support_email==='') vals.support_email = process.env.SUPPORT_EMAIL||'';
    if(vals.signups_open==='') vals.signups_open = '1';
    if(vals.visitor_pings==='') vals.visitor_pings = process.env.VISITOR_PINGS||'1';
    const body = `
      <h1>Site settings</h1>
      <p class="muted">Free settings you can change from admin.</p>
      <form method="post" action="/admin/settings" class="panel">
        <input type="hidden" name="_csrf" value="${esc(session.csrf)}">
        <label>Site name</label><input name="site_name" value="${esc(vals.site_name)}">
        <label>Campaign</label><input name="campaign" value="${esc(vals.campaign)}">
        <label>Support WhatsApp number</label><input name="support_whatsapp" value="${esc(vals.support_whatsapp)}">
        <label>Support LINE</label><input name="support_line" value="${esc(vals.support_line)}">
        <label>Support Telegram</label><input name="support_telegram" value="${esc(vals.support_telegram)}">
        <label>Support email</label><input name="support_email" value="${esc(vals.support_email)}">
        <label>Signups open</label><select name="signups_open"><option value="1" ${vals.signups_open!=='0'?'selected':''}>Open</option><option value="0" ${vals.signups_open==='0'?'selected':''}>Closed</option></select>
        <label>Visitor pings</label><select name="visitor_pings"><option value="1" ${vals.visitor_pings!=='0'?'selected':''}>On</option><option value="0" ${vals.visitor_pings==='0'?'selected':''}>Off</option></select>
        <hr><h2>Home page text</h2>
        <label>Hero title</label><input name="home_hero_title" value="${esc(vals.home_hero_title||'')}">
        <label>Hero subtitle</label><textarea name="home_hero_sub" rows="3">${esc(vals.home_hero_sub||'')}</textarea>
        <label>Button text</label><input name="home_cta" value="${esc(vals.home_cta||'')}">
        <label>Markets subtitle</label><textarea name="home_markets_sub" rows="2">${esc(vals.home_markets_sub||'')}</textarea>
        <hr><h2>Giveaway posts (3)</h2>
        <label>Post 1 title</label><input name="give1_title" value="${esc(vals.give1_title||'Smart speaker giveaway')}">
        <label>Post 1 image URL</label><input name="give1_img" value="${esc(vals.give1_img||'https://images.unsplash.com/photo-1512446733611-9099a758e0e2?auto=format&fit=crop&w=900&q=80')}">
        <label>Post 2 title</label><input name="give2_title" value="${esc(vals.give2_title||'Checklist event giveaway')}">
        <label>Post 2 image URL</label><input name="give2_img" value="${esc(vals.give2_img||'https://images.unsplash.com/photo-1511578314322-379afb476865?auto=format&fit=crop&w=900&q=80')}">
        <label>Post 3 title</label><input name="give3_title" value="${esc(vals.give3_title||'Little Lantern Gifting Cargo gift package')}">
        <label>Post 3 image URL</label><input name="give3_img" value="${esc(vals.give3_img||'https://images.unsplash.com/photo-1513201099705-a9746e1e201f?auto=format&fit=crop&w=900&q=80')}">
        <div class="form-actions"><button class="btn" type="submit">Save settings</button></div>
      </form>
      <div class="panel" style="margin-top:16px;">
        <h2>Telegram bot</h2>
        <p class="muted">Set webhook and menu commands (needs TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in Render env).</p>
        <form method="post" action="/admin/telegram/setup">
          <input type="hidden" name="_csrf" value="${esc(session.csrf)}">
          <button class="btn" type="submit">Setup Telegram webhook + menu</button>
        </form>
        <p class="muted" style="margin-top:10px;">LINE: set Support LINE in settings above (ID or link). It shows on the support page for Asians in Asia.</p>
      </div>
      <div class="panel" style="margin-top:16px;">
        <h2>Backup / restore (free safety)</h2>
        <p class="muted">Render free storage can reset on redeploy/restart. Download a backup regularly. If data resets, restore it here.</p>
        <p class="muted" style="margin-bottom:6px;">Data backup (signups, marketers, claims, settings, messages):</p>
        <p><a class="btn btn-sm" href="/admin/backup">Download backup JSON</a> <a class="btn btn-sm" href="/admin/backup/uploads">Download uploads ZIP</a></p>
        <form method="post" action="/admin/backup/telegram">
          <input type="hidden" name="_csrf" value="${esc(session.csrf)}">
          <div class="form-actions"><button class="btn btn-sm" type="submit">Send backup to Telegram now</button></div>
        </form>
        <p class="muted">The bot also sends a data backup on the configured schedule and an uploads ZIP once a day Monday to Saturday. Forward any backup file or ZIP back to the bot to restore it automatically.</p>
        <p class="muted">Offsite copy: encrypted, every 15 minutes, into the <b>backups</b> branch of the GitHub repo (free, automatic). Auto-restore reads it after a wipe.</p>
        <p class="muted">Last restore attempt: ${(() => { const b = require('./backup'); const r = b.getLastRestore(); return r ? esc(r.at + ' - ' + (r.ok ? 'OK, ' + r.rows + ' rows from ' + r.source : 'failed: ' + r.reason)) : 'none yet'; })()}</p>
        <form method="post" action="/admin/backup/github-restore">
          <input type="hidden" name="_csrf" value="${esc(session.csrf)}">
          <div class="form-actions"><button class="btn btn-sm" type="submit">Restore from GitHub now</button></div>
        </form>
        <p class="muted">Direct push from the site: ${(() => { const b = require('./backup'); return b.githubEnabled() ? '&#9989; enabled (' + esc(b.githubConfig().repo) + ')' : 'optional - add BACKUP_GH_TOKEN in Render to also push straight away'; })()}</p>
        <form method="post" action="/admin/backup/github">
          <input type="hidden" name="_csrf" value="${esc(session.csrf)}">
          <div class="form-actions"><button class="btn btn-sm" type="submit">Save backup to GitHub now</button></div>
        </form>
        <form method="post" action="/admin/restore">
          <input type="hidden" name="_csrf" value="${esc(session.csrf)}">
          <label>Paste backup JSON to restore</label>
          <textarea name="backup_json" rows="6" placeholder='{"settings":[...],"signups":[...]}'></textarea>
          <div class="form-actions"><button class="btn btn-sm" type="submit">Restore backup</button></div>
        </form>
      </div>`;
    sendHtml(ctx.res,200,adminPage({title:'Settings',staff:session,csrf:session.csrf,body}));
  });

  router.post('/admin/telegram/setup', async (ctx) => {
    const session = await requireStaff(ctx); if (!session) return;
    const form = parseForm(await readBody(ctx.req, 16*1024));
    if (!csrfValid(session, form)) return redirect(ctx.res, '/admin/settings?err=CSRF+check+failed');
    const base = (process.env.BASE_URL || '').replace(/\/+$/,'') || ('https://' + (ctx.req.headers.host||''));
    const wh = await telegram.setWebhook(base);
    const cmds = await telegram.registerCommands();
    const msg = 'Webhook: ' + (wh.ok ? 'ok' : (wh.reason||'failed')) + ' | Commands: ' + (cmds.ok ? 'ok' : (cmds.reason||'failed'));
    redirect(ctx.res, '/admin/settings?ok=' + encodeURIComponent(msg));
  });

  router.post('/admin/settings', async (ctx) => {
    const session = await requireStaff(ctx); if (!session) return;
    const form = parseForm(await readBody(ctx.req, 32*1024));
    if (!csrfValid(session, form)) return redirect(ctx.res, '/admin/settings?err=CSRF+check+failed');
    for (const k of ['site_name','campaign','support_whatsapp','support_line','support_telegram','support_email','signups_open','visitor_pings','home_hero_title','home_hero_sub','home_cta','home_markets_sub','give1_title','give1_img','give2_title','give2_img','give3_title','give3_img']){
      db.prepare("INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(k, String(form[k]||'').trim());
    }
    redirect(ctx.res, '/admin/settings?ok=Saved');
  });

  router.get('/admin/hours', async (ctx) => {
    const session = await requireStaff(ctx);
    if (!session) return;

    const schedule = hours.getSchedule();
    const live = hours.status(new Date(), null);

    const rows = hours.DAYS.map((day) => {
      const window = (schedule.days[day] || [])[0] || null;
      return `<tr>
        <td><strong>${DAY_LABEL[day]}</strong></td>
        <td><label class="check"><input type="checkbox" name="closed_${day}" value="1"${
          window ? '' : ' checked'
        }> Closed</label></td>
        <td><input type="time" name="open_${day}" value="${esc(window ? window.open : '09:00')}"></td>
        <td><input type="time" name="close_${day}" value="${esc(window ? window.close : '18:00')}"></td>
      </tr>`;
    }).join('');

    const zones = [
      'Europe/London', 'Europe/Lisbon', 'Europe/Berlin', 'Europe/Paris', 'Europe/Madrid',
      'Asia/Bangkok', 'Asia/Kuala_Lumpur', 'Asia/Yangon', 'Asia/Jakarta', 'Asia/Makassar',
      'Asia/Singapore', 'Asia/Hong_Kong', 'Asia/Tokyo', 'Asia/Dubai', 'Australia/Sydney',
      'America/New_York', 'America/Los_Angeles', 'UTC'
    ];

    const liveText =
      live.state === 'online'
        ? '<span class="badge badge-ok">Online now</span>'
        : live.state === 'away'
          ? `<span class="badge badge-warn">Away</span> next opening ${esc(live.next.officeLabel)}`
          : '<span class="badge">Offline</span>';

    const body = `
${flash(ctx.query)}
<h1>Customer-care hours</h1>
<p class="muted">The public support page reads this live. Nothing here is a promise we cannot keep â€” it is simply when you are at the desk.</p>

<div class="panel">
  <h2>Right now</h2>
  <p>${liveText}</p>
  <p class="muted">Office clock: ${esc(live.officeTime)} Â· ${esc(schedule.timezone)}</p>
</div>

<form method="post" action="/admin/hours">
  <input type="hidden" name="_csrf" value="${esc(session.csrf)}">

  <div class="panel">
    <h2>Mode</h2>
    <label class="check"><input type="radio" name="mode" value="auto"${
      schedule.mode === 'auto' ? ' checked' : ''
    }> Follow the schedule below</label>
    <label class="check"><input type="radio" name="mode" value="on"${
      schedule.mode === 'on' ? ' checked' : ''
    }> Force online (ignore the schedule)</label>
    <label class="check"><input type="radio" name="mode" value="off"${
      schedule.mode === 'off' ? ' checked' : ''
    }> Force offline (holiday / away)</label>
  </div>

  <div class="panel">
    <h2>Timezone and hours</h2>
    <label for="timezone">Your timezone (IANA name)</label>
    <input id="timezone" name="timezone" type="text" list="tz-list" value="${esc(schedule.timezone)}"
           placeholder="Europe/London" required>
    <datalist id="tz-list">${zones.map((z) => `<option value="${esc(z)}"></option>`).join('')}</datalist>
    <p class="hint">Times below are in this timezone, not the visitor's. Visitors see the conversion on the support page.</p>

    <div class="table-scroll">
      <table class="hours-table">
        <tr><th>Day</th><th>Status</th><th>Opens</th><th>Closes</th></tr>
        ${rows}
      </table>
    </div>
  </div>

  <div class="panel">
    <h2>Short note (optional)</h2>
    <label for="note">Shown under the status, in English</label>
    <input id="note" name="note" type="text" maxlength="300" value="${esc(schedule.note)}"
           placeholder="We are closed for Chinese New Year and back on 8 February.">
  </div>

  <div class="form-actions"><button class="btn" type="submit">Save hours</button></div>
</form>

<p><a class="btn btn-sm btn-ghost" href="/support" target="_blank" rel="noopener">See the public page</a></p>`;

    sendHtml(ctx.res, 200, adminPage({ title: 'Customer-care hours', staff: session, csrf: session.csrf, body }));
  });

  router.post('/admin/hours', async (ctx) => {
    const session = await requireStaff(ctx);
    if (!session) return;

    const form = parseForm(await readBody(ctx.req, 32 * 1024));
    if (!csrfValid(session, form)) return redirect(ctx.res, '/admin/hours?err=CSRF+check+failed');

    const days = {};
    for (const day of hours.DAYS) {
      if (form[`closed_${day}`] === '1') {
        days[day] = [];
        continue;
      }
      const open = String(form[`open_${day}`] || '').trim();
      const close = String(form[`close_${day}`] || '').trim();
      if (hours.minutesOf(open) === null || hours.minutesOf(close) === null) {
        return redirect(ctx.res, `/admin/hours?err=${encodeURIComponent(`Invalid time for ${DAY_LABEL[day]}`)}`);
      }
      if (hours.minutesOf(close) <= hours.minutesOf(open)) {
        return redirect(
          ctx.res,
          `/admin/hours?err=${encodeURIComponent(`${DAY_LABEL[day]}: closing time must be after opening time`)}`
        );
      }
      days[day] = [{ open, close }];
    }

    const tz = String(form.timezone || '').trim();
    if (!hours.isTimezone(tz)) {
      return redirect(ctx.res, `/admin/hours?err=${encodeURIComponent('Unknown timezone: ' + tz)}`);
    }

    const saved = hours.saveSchedule({
      mode: form.mode,
      timezone: tz,
      days,
      note: form.note
    });

    audit({
      staffId: session.staff_id,
      action: 'hours.update',
      entity: 'settings',
      detail: `${saved.mode} ${saved.timezone}`,
      ip: ctx.ip
    });

    redirect(ctx.res, '/admin/hours?ok=Hours+saved');
  });

  /* ---------------------------- email log -------------------------- */

  router.get('/admin/emails', async (ctx) => {
    const session = await requireStaff(ctx);
    if (!session) return;

    const rows = db
      .prepare(
        `SELECT e.*, c.family_name, s.email AS staff_email
           FROM emails e
      LEFT JOIN claims c ON c.id = e.claim_id
      LEFT JOIN staff s ON s.id = e.staff_id
          ORDER BY e.id DESC LIMIT 200`
      )
      .all();

    const table = rows
      .map(
        (e) => `<tr>
          <td class="nowrap muted">${esc(e.created_at.slice(0, 16).replace('T', ' '))}</td>
          <td>${esc(e.family_name || 'â€”')}<br><span class="mono muted">${esc(e.to_email)}</span></td>
          <td>${esc(e.subject)}</td>
          <td><span class="badge${
            e.status === 'sent' ? ' badge-ok' : e.status === 'failed' ? ' badge-warn' : ''
          }">${esc(e.status)}</span></td>
          <td class="muted">${esc(e.provider || '')} ${esc(e.error || '')}</td>
          <td class="muted">${esc(e.staff_email || 'system')}</td>
        </tr>`
      )
      .join('');

    const body = `
<h1>Email log</h1>
<p class="muted">Every attempt, including skipped and failed sends. Nothing disappears silently.</p>
<div class="panel">
  <div class="table-scroll">
    <table>
      <tr><th>When</th><th>To</th><th>Subject</th><th>Status</th><th>Provider / error</th><th>By</th></tr>
      ${table || '<tr><td colspan="6" class="muted">Nothing sent yet.</td></tr>'}
    </table>
  </div>
  <p><a class="btn btn-sm btn-ghost" href="/admin/email">Compose</a></p>
</div>`;
    sendHtml(ctx.res, 200, adminPage({ title: 'Email log', staff: session, csrf: session.csrf, body }));
  });

  /* ------------------------------ audit ----------------------------- */

  router.get('/admin/audit', async (ctx) => {
    const session = await requireStaff(ctx);
    if (!session) return;

    const rows = db
      .prepare(
        `SELECT a.*, s.email FROM audit_log a LEFT JOIN staff s ON s.id = a.staff_id
          ORDER BY a.id DESC LIMIT 200`
      )
      .all();

    const table = rows
      .map(
        (a) => `<tr>
          <td class="nowrap muted">${esc(a.created_at.slice(0, 19).replace('T', ' '))}</td>
          <td>${esc(a.email || 'â€”')}</td>
          <td class="mono">${esc(a.action)}</td>
          <td>${esc(a.entity || '')} ${esc(a.entity_id || '')}</td>
          <td>${esc(a.detail || '')}</td>
          <td class="mono muted">${esc(a.ip || '')}</td>
        </tr>`
      )
      .join('');

    const body = `
<h1>Audit log</h1>
<p class="muted">Every admin action, newest first. This is your answer if anyone ever asks "who did that?".</p>
<div class="panel">
  <div class="table-scroll">
    <table>
      <tr><th>When</th><th>Who</th><th>Action</th><th>Target</th><th>Detail</th><th>IP</th></tr>
      ${table || '<tr><td colspan="6" class="muted">Nothing logged yet.</td></tr>'}
    </table>
  </div>
</div>`;
    sendHtml(ctx.res, 200, adminPage({ title: 'Audit', staff: session, csrf: session.csrf, body }));
  });
}

module.exports = { register, maskPhone, claimLink };

