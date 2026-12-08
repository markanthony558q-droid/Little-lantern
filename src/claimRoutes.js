'use strict';

const path = require('node:path');
const fs = require('node:fs');

const { db, GIFT_DIR, now, hashToken, addEvent } = require('./db');
const { sendHtml, redirect, readBody, parseForm, sendFile } = require('./http');
const { layout, esc, statusBadge } = require('./templates');
const { LOCALES, LOCALE_CODES } = require('./i18n');
const telegram = require('./telegram');

/* ------------------------------------------------------------------ *
 * Lookup: the shared link uses the short readable code (LL-WWHEUA).
 * The original long token still resolves, so no old link breaks.
 * ------------------------------------------------------------------ */

function findByKey(ctx, key) {
  const raw = String(key || '').trim();
  if (!raw) return null;

  const base = `SELECT c.*, d.country_code, d.flag
                  FROM claims c
             LEFT JOIN destinations d ON d.id = c.destination_id`;

  if (/^trk-[a-z0-9]{6,20}$/i.test(raw)) {
    return db.prepare(`${base} WHERE UPPER(c.tracking_code) = UPPER(?)`).get(raw);
  }
  if (/^ll-[a-z0-9]{4,10}$/i.test(raw)) {
    return db.prepare(`${base} WHERE UPPER(c.ref) = UPPER(?)`).get(raw);
  }
  return db.prepare(`${base} WHERE c.token_hash = ?`).get(hashToken(raw));
}

/** Brute-force guard for short codes: 40 misses per IP per 15 minutes. */
function claimRateLimited(ctx) {
  const since = Date.now() - 15 * 60 * 1000;
  const misses = db
    .prepare('SELECT COUNT(*) AS c FROM login_attempts WHERE key = ? AND ts > ?')
    .get(`claim:${ctx.ip}`, since).c;
  return misses >= 40;
}

function noteClaimMiss(ctx) {
  db.prepare('INSERT INTO login_attempts (key, ts) VALUES (?, ?)').run(`claim:${ctx.ip}`, Date.now());
}

function events(claimId) {
  return db
    .prepare('SELECT status, note, created_at FROM claim_events WHERE claim_id = ? ORDER BY id')
    .all(claimId);
}

function isExpired(claim) {
  if (!claim.expires_at) return false;
  if (claim.status === 'delivered' || claim.status === 'card_ready') return false;
  return new Date(claim.expires_at).getTime() < Date.now();
}

function infoPage(ctx, { title, sub, status = 404, showCodeLink = false }) {
  const { locale, t } = ctx;
  const body = `
<section class="section"><div class="wrap"><div class="panel">
  <h1>${esc(title)}</h1>
  <p>${esc(sub)}</p>
  <p>
    ${showCodeLink ? `<a class="btn" href="/claim">${esc(t(locale, 'claim.enter_title'))}</a> ` : ''}
    <a class="btn btn-ghost" href="/support">${esc(t(locale, 'claim.contact'))}</a>
  </p>
</div></div></section>`;
  sendHtml(ctx.res, status, layout({ locale, t, body, langLinks: ctx.langLinks }));
}

function codeEntryPage(ctx, { error = false } = {}) {
  const { locale, t } = ctx;
  const body = `
<section class="section"><div class="wrap">
  <h1>${esc(t(locale, 'claim.enter_title'))}</h1>
  <p class="lead">${esc(t(locale, 'claim.enter_sub'))}</p>
  <div class="panel">
    ${error ? `<div class="notice notice-error">${esc(t(locale, 'claim.code_invalid'))}</div>` : ''}
    <form method="post" action="/claim">
      <label for="code">${esc(t(locale, 'claim.code_label'))}</label>
      <input id="code" name="code" type="text" required maxlength="16"
             placeholder="LL-XXXXXX" autocapitalize="characters" autocomplete="off"
             class="mono">
      <div class="form-actions">
        <button class="btn" type="submit">${esc(t(locale, 'claim.code_open'))}</button>
      </div>
    </form>
  </div>
</div></section>`;
  sendHtml(ctx.res, error ? 400 : 200, layout({ locale, t, body, langLinks: ctx.langLinks }));
}

function register(router) {
  router.get('/g/:token', async (ctx) => {
    if (claimRateLimited(ctx)) {
      return infoPage(ctx, {
        title: ctx.t(ctx.locale, 'claim.invalid_title'),
        sub: ctx.t(ctx.locale, 'claim.invalid_sub'),
        status: 429,
        showCodeLink: true
      });
    }

    const claim = findByKey(ctx, ctx.params.token);

    if (!claim) {
      noteClaimMiss(ctx);
      return infoPage(ctx, {
        title: ctx.t(ctx.locale, 'claim.invalid_title'),
        sub: ctx.t(ctx.locale, 'claim.invalid_sub'),
        showCodeLink: true
      });
    }

    if (isExpired(claim)) {
      return infoPage(ctx, {
        title: ctx.t(ctx.locale, 'claim.expired_title'),
        sub: ctx.t(ctx.locale, 'claim.expired_sub'),
        status: 410,
        showCodeLink: true
      });
    }

    const { t } = ctx;
    // A reserved card opens in the language it was reserved in, unless the
    // visitor has actively chosen a different one.
    const locale = !ctx.explicitLocale && LOCALE_CODES.includes(claim.locale) ? claim.locale : ctx.locale;
    const saved = ctx.query.saved === '1';
    const editable = claim.status === 'reserved' || claim.status === 'claimed';

    // Notify once when this shared link/code is opened (so admin knows which lead source was clicked).
    try {
      const alreadyOpened = db.prepare(
        "SELECT 1 FROM claim_events WHERE claim_id = ? AND status = 'link_opened' LIMIT 1"
      ).get(claim.id);
      if (!alreadyOpened) {
        addEvent(claim.id, 'link_opened', null);
        const destination = [claim.flag, claim.name_en, claim.country_code].filter(Boolean).join(' ');
        const ref = (claim.ref || '').toUpperCase();
        const link = (process.env.BASE_URL || '').replace(/\/+$/, '') + '/g/' + claim.ref;
        await telegram.notify(
          '<b>Shared link opened</b>\n' +
            'Code: <code>' + telegram.escapeHtml(ref) + '</code>\n' +
            'Destination: ' + telegram.escapeHtml(destination || '-') + '\n' +
            'Link: ' + telegram.escapeHtml(link)
        );
      }
    } catch (e) {
      console.error('[claim] open notify failed:', e.message);
    }

    const localeOptions = LOCALES.map(
      (l) =>
        `<option value="${esc(l.code)}"${claim.locale === l.code ? ' selected' : ''}>${esc(l.label)}</option>`
    ).join('');

    const form = editable
      ? `
      <div class="panel">
        <h2>${esc(t(locale, 'claim.form_title'))}</h2>
        <p class="muted">${esc(t(locale, 'claim.form_sub'))}</p>
        <form method="post" action="/g/${esc(claim.ref)}">
          <label for="family_name">${esc(t(locale, 'claim.name'))}</label>
          <input id="family_name" name="family_name" type="text" maxlength="120"
                 value="${esc(claim.family_name || '')}" autocomplete="name">

          <label for="phone">${esc(t(locale, 'claim.phone'))}</label>
          <input id="phone" name="phone" type="tel" maxlength="40"
                 value="${esc(claim.phone || '')}" autocomplete="tel">

          <label for="email">${esc(t(locale, 'claim.email'))}</label>
          <input id="email" name="email" type="email" maxlength="200"
                 value="${esc(claim.email || '')}" autocomplete="email">

          <label for="city">${esc(t(locale, 'claim.city'))}</label>
          <input id="city" name="city" type="text" maxlength="120"
                 value="${esc(claim.city || '')}" autocomplete="address-level2">

          <label for="locale">${esc(t(locale, 'claim.lang'))}</label>
          <select id="locale" name="locale">${localeOptions}</select>

          <label for="gift_preference">Preferred gift option (where available)</label>
          <select id="gift_preference" name="gift_preference">
            ${['', 'Gift parcel', 'Voucher (where available)', 'Digital card'].map(v => '<option value="'+esc(v)+'"'+(String(claim.gift_preference||'')===v?' selected':'')+'>'+(v||'Select an option')+'</option>').join('')}
          </select>
          <p class="hint">Availability depends on your country and is confirmed by us. We will never ask you for a fee or bank/wallet details on this site.</p>

          <div class="form-actions">
            <button class="btn" type="submit">${esc(t(locale, 'claim.save'))}</button>
          </div>
        </form>
      </div>`
      : '';

    const gift = claim.gift_path
      ? `<div class="panel">
           <h2>${esc(t(locale, 'claim.gift_title'))}</h2>
           ${claim.gift_note ? `<p>${esc(claim.gift_note)}</p>` : ''}
           <p><a class="btn btn-gold" href="/g/${esc(claim.ref)}/card">${esc(t(locale, 'claim.open'))}</a></p>
         </div>`
      : `<div class="panel">
           <h2>${esc(t(locale, 'claim.gift_title'))}</h2>
           <p class="muted">${esc(t(locale, 'claim.gift_pending'))}</p>
         </div>`;

    const timeline = events(claim.id)
      .map(
        (e) =>
          `<li style="margin:0 0 10px 0;"><strong>${esc(t(locale, `status.${e.status}`) || e.status)}</strong> <span class="muted">- ${esc((e.created_at || '').slice(0, 16).replace('T', ' '))}</span>${e.note ? `<br><span class="muted">${esc(e.note)}</span>` : ''}</li>`
      )
      .join('');

    const tracking = `
      <div class="panel">
        <h2>Track your package</h2>
        <p class="muted">Delivery status for this gift. Tracking updates are set by our team.</p>
        <table>
          <tr><th>Tracking code</th><td class="mono">${esc(claim.tracking_code || claim.ref || '-')}</td></tr>
          <tr><th>Status</th><td>${esc(claim.tracking_status || 'Being prepared')}</td></tr>
          <tr><th>Current location</th><td>${esc(claim.tracking_location || 'Not set yet')}</td></tr>
          ${claim.tracking_carrier ? `<tr><th>Carrier</th><td>${esc(claim.tracking_carrier)}</td></tr>` : ''}
          ${claim.tracking_number ? `<tr><th>Carrier tracking number</th><td class="mono">${esc(claim.tracking_number)}</td></tr>` : ''}
          ${claim.tracking_eta ? `<tr><th>Estimated delivery</th><td>${esc(claim.tracking_eta)}</td></tr>` : ''}
          <tr><th>Last updated</th><td>${esc((claim.tracking_updated_at || claim.updated_at || '').slice(0,16).replace('T',' '))}</td></tr>
        </table>
        ${claim.tracking_note ? `<p class="muted"><strong>Update:</strong> ${esc(claim.tracking_note)}</p>` : ''}
        ${claim.tracking_url ? `<p><a class="btn btn-sm" href="${esc(claim.tracking_url)}" target="_blank" rel="noopener">Open carrier tracking</a></p>` : ''}
        <h3 style="margin-top:14px;">Tracking history</h3>
        ${timeline ? `<ul style="list-style:none;padding:0;margin:10px 0 0 0;border-left:2px solid #eadcc5;padding-left:14px;">${timeline}</ul>` : '<p class="muted">No tracking history yet.</p>'}
      </div>`;

    const body = `
<section class="section">
  <div class="wrap">
    <h1>${esc(t(locale, 'claim.reserved_title'))}</h1>
    <p class="lead">${esc(t(locale, 'claim.reserved_sub'))}</p>

    ${saved ? `<div class="notice"><strong>${esc(t(locale, 'claim.saved_title'))}</strong> ${esc(t(locale, 'claim.saved_sub'))}</div>` : ''}

    <div class="panel">
      <p>${esc(t(locale, 'claim.status'))}: ${statusBadge(locale, t, claim.status)}</p>
      <p><strong>${esc(t(locale, 'claim.code_title'))}:</strong>
         <span class="mono">${esc(claim.ref)}</span></p>
      <p class="hint">${esc(t(locale, 'claim.code_help'))}</p>
      ${timeline ? `<ul>${timeline}</ul>` : ''}
    </div>

    ${tracking}
    ${form}
    ${gift}

    <div class="notice">
      <strong>${esc(t(locale, 'footer.nofee'))}</strong>
    </div>

    <p><a href="/support">${esc(t(locale, 'claim.contact'))}</a></p>
  </div>
</section>`;

    sendHtml(ctx.res, 200, layout({ locale, t, body, langLinks: ctx.langLinks }));
  });

  router.post('/g/:token', async (ctx) => {
    const claim = findByKey(ctx, ctx.params.token);
    if (!claim) return redirect(ctx.res, '/claim');

    const form = parseForm(await readBody(ctx.req, 64 * 1024));

    const familyName = String(form.family_name || '').trim().slice(0, 120);
    const phone = String(form.phone || '').trim().slice(0, 40);
    const email = String(form.email || '').trim().slice(0, 200);
    const city = String(form.city || '').trim().slice(0, 120);
    const locale = LOCALE_CODES.includes(form.locale) ? form.locale : claim.locale;
    const giftPreference = String(form.gift_preference || '').trim().slice(0, 60) || null;
    const trackingCode = claim.tracking_code || ('TRK-' + require('node:crypto').randomBytes(4).toString('hex').toUpperCase());

    db.prepare(
      `UPDATE claims
          SET family_name = COALESCE(NULLIF(?, ''), family_name),
              phone       = COALESCE(NULLIF(?, ''), phone),
              email       = COALESCE(NULLIF(?, ''), email),
              city        = COALESCE(NULLIF(?, ''), city),
              locale      = ?,
              gift_preference = ?,
              status      = CASE WHEN status = 'reserved' THEN 'claimed' ELSE status END,
              claimed_at  = COALESCE(claimed_at, ?),
              updated_at  = ?,
              tracking_code = COALESCE(tracking_code, ?),
              tracking_status = COALESCE(NULLIF(tracking_status,''), 'Claim received'),
              tracking_updated_at = COALESCE(tracking_updated_at, ?)
        WHERE id = ?`
    ).run(familyName, phone, email, city, locale, giftPreference, now(), now(), trackingCode, now(), claim.id);

    addEvent(claim.id, 'claimed', null);
    if (!claim.tracking_code) addEvent(claim.id, 'tracking_created', 'Tracking code: ' + trackingCode);

    await telegram.notify(
      `<b>Details confirmed</b> - ${telegram.escapeHtml(claim.ref)}\n` +
        `Name: ${telegram.escapeHtml(familyName || claim.family_name || '-')}\n` +
        `Phone: ${telegram.escapeHtml(phone || claim.phone || '-')}\n` +
        `City: ${telegram.escapeHtml(city || claim.city || '-')}\n` +
        `Language: ${telegram.escapeHtml(locale)}\n` +
        `Preference: ${telegram.escapeHtml(giftPreference || claim.gift_preference || '-')}\n` +
        `Tracking: ${telegram.escapeHtml(trackingCode)}`
    );

    redirect(ctx.res, `/g/${claim.ref}?saved=1`);
  });

  router.get('/g/:token/card', (ctx) => {
    const claim = findByKey(ctx, ctx.params.token);
    if (!claim || !claim.gift_path) return sendFile(ctx.res, '/nonexistent');

    const safe = path.basename(claim.gift_path);
    const full = path.join(GIFT_DIR, safe);
    if (!fs.existsSync(full)) return sendFile(ctx.res, '/nonexistent');

    sendFile(ctx.res, full, { downloadName: safe, cache: 'private, max-age=60' });
  });

  /* ------------------------- code entry ------------------------- */

  router.get('/track', (ctx) => codeEntryPage(ctx));
  router.post('/track', async (ctx) => {
    const form = parseForm(await readBody(ctx.req, 16 * 1024));
    const raw = String(form.code || '').trim().toUpperCase().replace(/\s+/g, '');
    if (!/^(LL|TRK)-[A-Z0-9]{4,20}$/.test(raw)) return codeEntryPage(ctx, { error: true });
    if (claimRateLimited(ctx)) return codeEntryPage(ctx, { error: true });
    const claim = findByKey(ctx, raw);
    if (!claim) { noteClaimMiss(ctx); return codeEntryPage(ctx, { error: true }); }
    redirect(ctx.res, `/g/${claim.ref}`);
  });

  router.get('/claim', (ctx) => codeEntryPage(ctx));

  router.post('/claim', async (ctx) => {
    const form = parseForm(await readBody(ctx.req, 16 * 1024));
    const raw = String(form.code || '').trim().toUpperCase().replace(/\s+/g, '');

    if (!/^(LL|TRK)-[A-Z0-9]{4,20}$/.test(raw)) return codeEntryPage(ctx, { error: true });

    if (claimRateLimited(ctx)) return codeEntryPage(ctx, { error: true });

    const claim = findByKey(ctx, raw);
    if (!claim) {
      noteClaimMiss(ctx);
      return codeEntryPage(ctx, { error: true });
    }

    redirect(ctx.res, `/g/${claim.ref}`);
  });
}

module.exports = { register, findByKey, isExpired, events };
